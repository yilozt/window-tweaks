// GPU reduction of the window's top strip.
//
// The clipped top-strip texture is rendered through two tiny Cogl passes
// instead of reading the full strip back and scaling it in GdkPixbuf:
//
//   1. a column summary (strip width x 2): per-column median colour, opaque
//      row count, agreement count and opaque row bounds. This supplies the
//      transparent-border trim and the sidebar partition without the sampler
//      having to see every pixel;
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
    const summarySource = [0, 0];
    const summaryOutput = [0, 0];
    const gridSource = [0, 0];
    const gridTrim = [0, 0, 0, 0];
    const gridSize = [STRIP_GRID_WIDTH, STRIP_GRID_HEIGHT];
    cache = {
        context,
        columnTemplate: newPipeline(context,
            TOP_STRIP_COLUMN_SHADER.declarations,
            TOP_STRIP_COLUMN_SHADER.code),
        gridTemplate: newPipeline(context,
            TOP_STRIP_GRID_SHADER.declarations,
            TOP_STRIP_GRID_SHADER.code),
        summary: null,
        grid: null,
        summarySource,
        summaryOutput,
        summaryUniforms: [
            ['sourceSize', summarySource],
            ['outputSize', summaryOutput],
        ],
        gridSource,
        gridTrim,
        gridSize,
        gridUniforms: [
            ['sourceSize', gridSource],
            ['trimRect', gridTrim],
            ['gridSize', gridSize],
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
    // Reuse the template pipeline: each pass draws synchronously before the
    // caller awaits the readback, and only the bound texture changes.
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
 * @param {Cogl.Texture} texture the clipped client top-strip texture
 * @param {Meta.WindowActor} actor the window actor owning the texture
 */
export async function sampleTopStripGpu(texture, actor) {
    if (!texture || !actor || actor.is_destroyed?.())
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
    try {
        const summaryTarget = ensureTarget(state, 'summary', sourceWidth, 2,
            state.context);
        state.summarySource[0] = sourceWidth;
        state.summarySource[1] = sourceHeight;
        state.summaryOutput[0] = sourceWidth;
        state.summaryOutput[1] = 2;
        drawPass(summaryTarget, state.columnTemplate, texture,
            state.summaryUniforms);
        const summary = await compositeTextureToPixbuf(summaryTarget.texture,
            sourceWidth, 2);
        const analyzed = analyzeStripSummary(summary);
        if (!analyzed)
            return null;
        const gridTarget = ensureTarget(state, 'grid', STRIP_GRID_WIDTH,
            STRIP_GRID_HEIGHT, state.context);
        state.gridSource[0] = sourceWidth;
        state.gridSource[1] = sourceHeight;
        state.gridTrim[0] = analyzed.trim.x;
        state.gridTrim[1] = analyzed.trim.y;
        state.gridTrim[2] = analyzed.trim.width;
        state.gridTrim[3] = analyzed.trim.height;
        drawPass(gridTarget, state.gridTemplate, texture, state.gridUniforms);
        const grid = await compositeTextureToPixbuf(gridTarget.texture,
            STRIP_GRID_WIDTH, STRIP_GRID_HEIGHT);
        const sample = analyzeTopStripGrid(grid, analyzed.partition);
        if (sample && !readyLogged) {
            readyLogged = true;
            debugLog('[window-tweaks] strip shader ready');
        }
        return sample;
    } catch (e) {
        logFailure('readback failed', e);
        return null;
    }
}
