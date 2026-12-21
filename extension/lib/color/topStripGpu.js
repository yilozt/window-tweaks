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

export const MAX_STRIP_ROWS = 32;
export const STRIP_GRID_WIDTH = 16;
export const STRIP_GRID_HEIGHT = 4;

const COLUMN_DECLARATIONS = `
uniform vec2 sourceSize;
uniform vec2 outputSize;
`;

// One fragment per column and output row. Row 0 is the median colour, row 1
// packs agreeCount + opaqueCount * 64 + minY * 4096 + maxY * 262144 into
// three bytes. Alpha is 1 on both rows so the readback never unpremultiplies
// metadata as a colour.
const COLUMN_CODE = `
vec2 outPixel = floor(cogl_tex_coord0_in.xy * outputSize);
int column = int(outPixel.x);
int part = int(outPixel.y);
int rows = int(sourceSize.y);
float columnX = (float(column) + 0.5) / sourceSize.x;

int opaque = 0;
int minY = 0;
int maxY = 0;
int firstOpaque = 1;
for (int y = 0; y < ${MAX_STRIP_ROWS}; y++) {
    if (y >= rows)
        break;
    vec4 p = texture2D(cogl_sampler0,
        vec2(columnX, (float(y) + 0.5) / sourceSize.y));
    if (floor(p.a * 255.0 + 0.5) >= 240.0) {
        opaque++;
        if (firstOpaque == 1) {
            minY = y;
            maxY = y;
            firstOpaque = 0;
        } else {
            maxY = y;
        }
    }
}

vec3 median = vec3(0.0);
int agree = 0;
if (opaque > 0) {
    int rank = int(floor(float(opaque) * 0.5));
    float medR = 0.0;
    float medG = 0.0;
    float medB = 0.0;
    int foundR = 0;
    int foundG = 0;
    int foundB = 0;
    for (int i = 0; i < ${MAX_STRIP_ROWS}; i++) {
        if (i >= rows)
            break;
        vec4 pi = texture2D(cogl_sampler0,
            vec2(columnX, (float(i) + 0.5) / sourceSize.y));
        if (floor(pi.a * 255.0 + 0.5) >= 240.0) {
            vec3 ci = floor(pi.rgb * 255.0 + 0.5);
            int lessR = 0;
            int leR = 0;
            int lessG = 0;
            int leG = 0;
            int lessB = 0;
            int leB = 0;
            for (int j = 0; j < ${MAX_STRIP_ROWS}; j++) {
                if (j >= rows)
                    break;
                vec4 pj = texture2D(cogl_sampler0,
                    vec2(columnX, (float(j) + 0.5) / sourceSize.y));
                if (floor(pj.a * 255.0 + 0.5) >= 240.0) {
                    vec3 cj = floor(pj.rgb * 255.0 + 0.5);
                    if (cj.r < ci.r) lessR++;
                    if (cj.r <= ci.r) leR++;
                    if (cj.g < ci.g) lessG++;
                    if (cj.g <= ci.g) leG++;
                    if (cj.b < ci.b) lessB++;
                    if (cj.b <= ci.b) leB++;
                }
            }
            if (foundR == 0 && lessR <= rank && rank < leR) {
                medR = ci.r;
                foundR = 1;
            }
            if (foundG == 0 && lessG <= rank && rank < leG) {
                medG = ci.g;
                foundG = 1;
            }
            if (foundB == 0 && lessB <= rank && rank < leB) {
                medB = ci.b;
                foundB = 1;
            }
        }
    }
    median = vec3(medR, medG, medB);
    if (part == 1) {
        for (int j = 0; j < ${MAX_STRIP_ROWS}; j++) {
            if (j >= rows)
                break;
            vec4 pj = texture2D(cogl_sampler0,
                vec2(columnX, (float(j) + 0.5) / sourceSize.y));
            if (floor(pj.a * 255.0 + 0.5) >= 240.0) {
                vec3 cj = floor(pj.rgb * 255.0 + 0.5);
                if (abs(cj.r - medR) <= 8.0 &&
                    abs(cj.g - medG) <= 8.0 &&
                    abs(cj.b - medB) <= 8.0)
                    agree++;
            }
        }
    }
}

if (part == 0) {
    cogl_color_out = vec4(median / 255.0, 1.0);
} else {
    int meta = agree + opaque * 64 + minY * 4096 + maxY * 262144;
    int mid = int(floor(float(meta) / 256.0));
    int b0 = meta - mid * 256;
    int high = int(floor(float(mid) / 256.0));
    int b1 = mid - high * 256;
    cogl_color_out = vec4(float(b0) / 255.0, float(b1) / 255.0,
        float(high) / 255.0, 1.0);
}
`;

const GRID_DECLARATIONS = `
uniform vec2 sourceSize;
uniform vec4 trimRect;
uniform vec2 gridSize;
`;

const GRID_CODE = `
vec2 outPixel = floor(cogl_tex_coord0_in.xy * gridSize);
float u = (outPixel.x + 0.5) * trimRect.z / gridSize.x - 0.5;
float v = (outPixel.y + 0.5) * trimRect.w / gridSize.y - 0.5;
float maxU = trimRect.z - 1.0;
float maxV = trimRect.w - 1.0;
u = clamp(u, 0.0, maxU);
v = clamp(v, 0.0, maxV);
float x0 = floor(u);
float y0 = floor(v);
float x1 = min(x0 + 1.0, maxU);
float y1 = min(y0 + 1.0, maxV);
float fx = u - x0;
float fy = v - y0;
vec2 base = trimRect.xy;
vec4 p00 = texture2D(cogl_sampler0,
    (base + vec2(x0 + 0.5, y0 + 0.5)) / sourceSize);
vec4 p10 = texture2D(cogl_sampler0,
    (base + vec2(x1 + 0.5, y0 + 0.5)) / sourceSize);
vec4 p01 = texture2D(cogl_sampler0,
    (base + vec2(x0 + 0.5, y1 + 0.5)) / sourceSize);
vec4 p11 = texture2D(cogl_sampler0,
    (base + vec2(x1 + 0.5, y1 + 0.5)) / sourceSize);
vec4 top = mix(p00, p10, fx);
vec4 bottom = mix(p01, p11, fx);
cogl_color_out = mix(top, bottom, fy);
`;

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
        columnTemplate: newPipeline(context, COLUMN_DECLARATIONS,
            COLUMN_CODE),
        gridTemplate: newPipeline(context, GRID_DECLARATIONS, GRID_CODE),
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
