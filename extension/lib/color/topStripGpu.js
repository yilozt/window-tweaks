// GPU reduction of the window's top strip.
//
// The clipped top-strip texture is rendered through two tiny Cogl passes
// instead of reading the full strip back and scaling it in GdkPixbuf:
//
//   1. a column summary (strip width x 3): per-column median colour and
//      alpha, visible row count, agreement count, row bounds and maximum
//      alpha. This supplies the alpha-relative transparent-border trim and
//      the sidebar partition without the sampler having to see every pixel;
//   2. the 16 x 4 grid used by the structural decision and motion check,
//      bilinearly sampled from the trimmed strip.
//
// Both outputs are small enough to read back with composite_to_stream. A
// shader or readback failure returns null so windowColors.js can fall back to
// the pixbuf path on the already-clipped strip.

import {debugLog} from '../infra/log.js';
import Gio from 'gi://Gio';
import Cogl from 'gi://Cogl';
import Shell from 'gi://Shell';

import {createSnippet} from '../compat/render.js';
import {getCoglContext} from '../compat/shell.js';
import {analyzeStripSummary, analyzeTopStripGrid} from './colourSample.js';
import {
    MAX_STRIP_ROWS,
    STRIP_GRID_HEIGHT,
    STRIP_GRID_WIDTH,
    TOP_STRIP_COLUMN_SHADER,
    TOP_STRIP_GRID_SHADER,
} from './topStripShader.js';

export {MAX_STRIP_ROWS, STRIP_GRID_HEIGHT, STRIP_GRID_WIDTH};

export function compositeTextureToPixbuf(texture, width = -1, height = -1) {
    return new Promise((resolve, reject) => {
        const stream = Gio.MemoryOutputStream.new_resizable();
        try {
            Shell.Screenshot.composite_to_stream(
                texture, 0, 0, width, height, 1, null, 0, 0, 1, stream,
                (_source, result) => {
                    try {
                        resolve(Shell.Screenshot
                            .composite_to_stream_finish(result));
                    } catch (e) {
                        reject(e);
                    }
                });
        } catch (e) {
            reject(e);
        }
    });
}

let cache = null;
let errorLogged = false;
let readyLogged = false;
// The cached targets and their uniform arrays are shared by every window,
// and each readback is asynchronous: a second sample drawing a target would
// overwrite the first before its readback finishes. Run the GPU section one
// sample at a time; settle the chain on failure so it cannot wedge.
let gpuQueue = Promise.resolve();

function exclusiveGpu(task) {
    const result = gpuQueue.then(task);
    gpuQueue = result.then(() => {}, () => {});
    return result;
}

function logFailure(message, error) {
    if (errorLogged)
        return;
    errorLogged = true;
    debugLog(`[window-tweaks] strip shader: ${message}: ${error}`);
}

function newPipeline(context, declarations, code) {
    const snippet = createSnippet({declarations, code});
    const pipeline = snippet.createPipeline(context);
    pipeline.set_layer_filters(0, Cogl.PipelineFilter.NEAREST,
        Cogl.PipelineFilter.NEAREST);
    pipeline.set_layer_wrap_mode(0, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
    return {pipeline, snippet};
}

function newTarget(context, width, height) {
    const texture = Cogl.Texture2D.new_with_size(context, width, height);
    const framebuffer = Cogl.Offscreen.new_with_texture(texture);
    if (!framebuffer.allocate())
        throw new Error(`could not allocate ${width}x${height} target`);
    framebuffer.orthographic(0, 0, width, height, -1, 1);
    return {texture, framebuffer, width, height};
}

function ensureCache(actor) {
    const context = getCoglContext(actor);
    if (cache?.context === context)
        return cache;
    const sourceSize = [0, 0];
    const summaryOutput = [0, 3];
    const gridTrim = [0, 0, 0, 0];
    const columnTemplate = newPipeline(context,
        TOP_STRIP_COLUMN_SHADER.declarations,
        TOP_STRIP_COLUMN_SHADER.code);
    const gridTemplate = newPipeline(context,
        TOP_STRIP_GRID_SHADER.declarations,
        TOP_STRIP_GRID_SHADER.code);
    // The grid resolution never changes, so upload it once per pipeline.
    gridTemplate.snippet.setUniform(gridTemplate.pipeline, 'gridSize',
        [STRIP_GRID_WIDTH, STRIP_GRID_HEIGHT]);
    cache = {
        context,
        columnTemplate,
        gridTemplate,
        summary: null,
        grid: null,
        sourceSize,
        summaryOutput,
        summaryUniforms: [
            ['sourceSize', sourceSize],
            ['outputSize', summaryOutput],
        ],
        gridTrim,
        gridUniforms: [
            ['sourceSize', sourceSize],
            ['trimRect', gridTrim],
        ],
    };
    return cache;
}

function ensureTarget(state, kind, width, height, context) {
    const current = state[kind];
    if (current?.width === width && current?.height === height)
        return current;
    state[kind] = newTarget(context, width, height);
    return state[kind];
}

function drawPass(target, template, source, uniforms) {
    // Reuse the template pipeline: the GPU section is serialized, so only the
    // bound texture and uniforms change between passes.
    const pipeline = template.pipeline;
    pipeline.set_layer_texture(0, source);
    for (let i = 0; i < uniforms.length; i++) {
        const pair = uniforms[i];
        template.snippet.setUniform(pipeline, pair[0], pair[1]);
    }
    const {framebuffer, width, height} = target;
    framebuffer.clear4f(Cogl.BufferBit.COLOR, 0.0, 0.0, 0.0, 0.0);
    framebuffer.draw_textured_rectangle(pipeline, 0, 0, width, height,
        0, 0, 1, 1);
    framebuffer.flush();
}

/**
 * Reduce a clipped top-strip texture to the sample object used by the
 * colour controller, or null when the GPU path is unavailable or fails.
 *
 * The full path reads a per-column summary to trim transparent padding and
 * detect a sidebar partition, then reads the 16 x 4 grid. Continuous-damage
 * updates pass `fast` with the previous accepted `trim` and `partition` so
 * only the grid is drawn and read back once; a moving top edge then costs
 * one small readback instead of two.
 *
 * @param {Cogl.Texture} texture the clipped client top-strip texture
 * @param {Meta.WindowActor} actor the window actor owning the texture
 * @param {?{trim: object, partition: ?object}} [fast] cached full-sample
 *   trim and partition for a one-readback update
 */
export async function sampleTopStripGpu(texture, actor, fast = null) {
    if (!texture || !actor || actor.is_destroyed?.())
        return null;
    return exclusiveGpu(async () => {
        try {
            if (actor.is_destroyed?.())
                return null;
            const sourceWidth = texture.get_width();
            const sourceHeight = texture.get_height();
            if (sourceWidth < 1 || sourceHeight < 1 ||
                sourceHeight > MAX_STRIP_ROWS)
                return null;
            let state;
            try {
                state = ensureCache(actor);
            } catch (e) {
                logFailure('pipeline setup failed', e);
                return null;
            }
            state.sourceSize[0] = sourceWidth;
            state.sourceSize[1] = sourceHeight;
            const readGrid = async (trim, partition) => {
                const gridTarget = ensureTarget(state, 'grid',
                    STRIP_GRID_WIDTH, STRIP_GRID_HEIGHT, state.context);
                state.gridTrim[0] = trim.x;
                state.gridTrim[1] = trim.y;
                state.gridTrim[2] = trim.width;
                state.gridTrim[3] = trim.height;
                drawPass(gridTarget, state.gridTemplate, texture,
                    state.gridUniforms);
                const grid = await compositeTextureToPixbuf(
                    gridTarget.texture, STRIP_GRID_WIDTH, STRIP_GRID_HEIGHT);
                return analyzeTopStripGrid(grid, partition);
            };
            let sample = null;
            let trim = null;
            if (fast?.trim) {
                const cached = fast.trim;
                const valid = Number.isFinite(cached.x) &&
                    Number.isFinite(cached.y) &&
                    Number.isFinite(cached.width) &&
                    Number.isFinite(cached.height) &&
                    cached.x >= 0 && cached.y >= 0 &&
                    cached.width > 0 && cached.height > 0 &&
                    cached.x + cached.width <= sourceWidth &&
                    cached.y + cached.height <= sourceHeight;
                if (valid) {
                    trim = {...cached};
                    sample = await readGrid(trim, fast.partition ?? null);
                    if (sample) {
                        sample.trim = trim;
                        sample.fast = true;
                    }
                }
            }
            if (!sample) {
                const summaryTarget = ensureTarget(state, 'summary',
                    sourceWidth, 3, state.context);
                state.summaryOutput[0] = sourceWidth;
                drawPass(summaryTarget, state.columnTemplate, texture,
                    state.summaryUniforms);
                const summary = await compositeTextureToPixbuf(
                    summaryTarget.texture, sourceWidth, 3);
                const analyzed = analyzeStripSummary(summary);
                if (!analyzed)
                    return null;
                trim = {...analyzed.trim};
                sample = await readGrid(trim, analyzed.partition);
                if (sample)
                    sample.trim = trim;
            }
            if (sample && !readyLogged) {
                readyLogged = true;
                debugLog('[window-tweaks] strip shader ready');
            }
            return sample;
        } catch (e) {
            logFailure('readback failed', e);
            return null;
        }
    });
}
