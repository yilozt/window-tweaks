// Pure shader sources for the GPU top-strip reduction.
//
// No GI imports: plain gjs tests load this module to validate declarations and
// the scalar/direct uniform rewrite against the real shader sources.

export const MAX_STRIP_ROWS = 32;
export const STRIP_GRID_WIDTH = 16;
export const STRIP_GRID_HEIGHT = 4;

const COLUMN_DECLARATIONS = `
uniform vec2 sourceSize;
uniform vec2 outputSize;
`;

// One fragment per column and output row. Row 0 is the median colour, row 1
// packs agreeCount + opaqueCount * 64 + minY * 4096 + maxY * 262144 into
// three bytes, row 2 carries the median alpha and the column's maximum alpha.
// Alpha is 1 on all rows so the readback never unpremultiplies metadata as a
// colour; the median RGB is stored unpremultiplied for the same reason.
//
// Each column reads the source strip once into local arrays, then the
// per-channel medians bisect the quantized 0..255 values over those cached
// rows. Row 0 only needs RGB, row 1 needs every summary field and agreement,
// row 2 only needs alpha; the shared preload keeps every part's semantics
// identical while avoiding the old O(rows^2) texture reads and
// unpremultiply/quantize passes.
function medianSearch(channel) {
    return `    {
        int lo = 0;
        int hi = 255;
        for (int step = 0; step < 8; step++) {
            int mid = (lo + hi) / 2;
            int count = 0;
            for (int y = 0; y < ${MAX_STRIP_ROWS}; y++) {
                if (y >= rows)
                    break;
                if (samples[y].a >= threshold &&
                    samples[y].${channel} <= float(mid))
                    count++;
            }
            if (count > rank)
                hi = mid;
            else
                lo = mid + 1;
        }
        med${channel.toUpperCase()} = float(hi);
    }
`;
}

const COLUMN_CODE = `
vec2 outPixel = floor(cogl_tex_coord0_in.xy * outputSize);
int column = int(outPixel.x);
int part = int(outPixel.y);
int rows = int(sourceSize.y);
float columnX = (float(column) + 0.5) / sourceSize.x;

vec4 samples[${MAX_STRIP_ROWS}];
float maxAlpha = 0.0;
for (int y = 0; y < ${MAX_STRIP_ROWS}; y++) {
    if (y >= rows)
        break;
    vec4 p = texture2D(cogl_sampler0,
        vec2(columnX, (float(y) + 0.5) / sourceSize.y));
    float alpha = floor(p.a * 255.0 + 0.5);
    if (alpha > maxAlpha)
        maxAlpha = alpha;
    vec3 colour = vec3(0.0);
    if (part != 2) {
        vec3 straight = clamp(p.rgb / max(p.a, 0.0001), 0.0, 1.0);
        colour = floor(straight * 255.0 + 0.5);
    }
    samples[y] = vec4(colour, alpha);
}
float threshold = max(1.0, floor(maxAlpha * 240.0 / 255.0));

int opaque = 0;
int minY = 0;
int maxY = 0;
int firstOpaque = 1;
for (int y = 0; y < ${MAX_STRIP_ROWS}; y++) {
    if (y >= rows)
        break;
    if (samples[y].a >= threshold) {
        opaque++;
        if (part == 1) {
            if (firstOpaque == 1) {
                minY = y;
                maxY = y;
                firstOpaque = 0;
            } else {
                maxY = y;
            }
        }
    }
}

float medR = 0.0;
float medG = 0.0;
float medB = 0.0;
float medA = 0.0;
int agree = 0;
if (opaque > 0) {
    int rank = int(floor(float(opaque) * 0.5));
    if (part != 2) {
${medianSearch('r')}${medianSearch('g')}${medianSearch('b')}    }
    if (part != 0) {
${medianSearch('a')}    }
    if (part == 1) {
        for (int y = 0; y < ${MAX_STRIP_ROWS}; y++) {
            if (y >= rows)
                break;
            if (samples[y].a >= threshold &&
                abs(samples[y].r - medR) <= 8.0 &&
                abs(samples[y].g - medG) <= 8.0 &&
                abs(samples[y].b - medB) <= 8.0 &&
                abs(samples[y].a - medA) <= 8.0)
                agree++;
        }
    }
}

if (part == 0) {
    cogl_color_out = vec4(vec3(medR, medG, medB) / 255.0, 1.0);
} else if (part == 1) {
    int meta = agree + opaque * 64 + minY * 4096 + maxY * 262144;
    int mid = int(floor(float(meta) / 256.0));
    int b0 = meta - mid * 256;
    int high = int(floor(float(mid) / 256.0));
    int b1 = mid - high * 256;
    cogl_color_out = vec4(float(b0) / 255.0, float(b1) / 255.0,
        float(high) / 255.0, 1.0);
} else {
    cogl_color_out = vec4(medA / 255.0, maxAlpha / 255.0, 0.0, 1.0);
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

export const TOP_STRIP_COLUMN_SHADER = Object.freeze({
    declarations: COLUMN_DECLARATIONS,
    code: COLUMN_CODE,
});

export const TOP_STRIP_GRID_SHADER = Object.freeze({
    declarations: GRID_DECLARATIONS,
    code: GRID_CODE,
});
