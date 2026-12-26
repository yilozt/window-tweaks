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
const COLUMN_CODE = `
vec2 outPixel = floor(cogl_tex_coord0_in.xy * outputSize);
int column = int(outPixel.x);
int part = int(outPixel.y);
int rows = int(sourceSize.y);
float columnX = (float(column) + 0.5) / sourceSize.x;

int maxAlpha = 0;
for (int y = 0; y < ${MAX_STRIP_ROWS}; y++) {
    if (y >= rows)
        break;
    vec4 p = texture2D(cogl_sampler0,
        vec2(columnX, (float(y) + 0.5) / sourceSize.y));
    int alpha = int(floor(p.a * 255.0 + 0.5));
    if (alpha > maxAlpha)
        maxAlpha = alpha;
}
int threshold = (maxAlpha * 240) / 255;
if (threshold < 1)
    threshold = 1;

int opaque = 0;
int minY = 0;
int maxY = 0;
int firstOpaque = 1;
for (int y = 0; y < ${MAX_STRIP_ROWS}; y++) {
    if (y >= rows)
        break;
    vec4 p = texture2D(cogl_sampler0,
        vec2(columnX, (float(y) + 0.5) / sourceSize.y));
    int alpha = int(floor(p.a * 255.0 + 0.5));
    if (alpha >= threshold) {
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
float medianAlpha = 0.0;
int agree = 0;
if (opaque > 0) {
    int rank = int(floor(float(opaque) * 0.5));
    float medR = 0.0;
    float medG = 0.0;
    float medB = 0.0;
    float medA = 0.0;
    int foundR = 0;
    int foundG = 0;
    int foundB = 0;
    int foundA = 0;
    for (int i = 0; i < ${MAX_STRIP_ROWS}; i++) {
        if (i >= rows)
            break;
        vec4 pi = texture2D(cogl_sampler0,
            vec2(columnX, (float(i) + 0.5) / sourceSize.y));
        int ai = int(floor(pi.a * 255.0 + 0.5));
        if (ai >= threshold) {
            vec3 straightI = clamp(pi.rgb / max(pi.a, 0.0001), 0.0, 1.0);
            vec3 ci = floor(straightI * 255.0 + 0.5);
            int lessR = 0;
            int leR = 0;
            int lessG = 0;
            int leG = 0;
            int lessB = 0;
            int leB = 0;
            int lessA = 0;
            int leA = 0;
            for (int j = 0; j < ${MAX_STRIP_ROWS}; j++) {
                if (j >= rows)
                    break;
                vec4 pj = texture2D(cogl_sampler0,
                    vec2(columnX, (float(j) + 0.5) / sourceSize.y));
                int aj = int(floor(pj.a * 255.0 + 0.5));
                if (aj >= threshold) {
                    vec3 straightJ = clamp(pj.rgb / max(pj.a, 0.0001),
                        0.0, 1.0);
                    vec3 cj = floor(straightJ * 255.0 + 0.5);
                    if (cj.r < ci.r) lessR++;
                    if (cj.r <= ci.r) leR++;
                    if (cj.g < ci.g) lessG++;
                    if (cj.g <= ci.g) leG++;
                    if (cj.b < ci.b) lessB++;
                    if (cj.b <= ci.b) leB++;
                    if (aj < ai) lessA++;
                    if (aj <= ai) leA++;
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
            if (foundA == 0 && lessA <= rank && rank < leA) {
                medA = float(ai);
                foundA = 1;
            }
        }
    }
    median = vec3(medR, medG, medB);
    medianAlpha = medA;
    if (part == 1) {
        for (int j = 0; j < ${MAX_STRIP_ROWS}; j++) {
            if (j >= rows)
                break;
            vec4 pj = texture2D(cogl_sampler0,
                vec2(columnX, (float(j) + 0.5) / sourceSize.y));
            int aj = int(floor(pj.a * 255.0 + 0.5));
            if (aj >= threshold) {
                vec3 straightJ = clamp(pj.rgb / max(pj.a, 0.0001),
                    0.0, 1.0);
                vec3 cj = floor(straightJ * 255.0 + 0.5);
                if (abs(cj.r - medR) <= 8.0 &&
                    abs(cj.g - medG) <= 8.0 &&
                    abs(cj.b - medB) <= 8.0 &&
                    abs(float(aj) - medA) <= 8.0)
                    agree++;
            }
        }
    }
}

if (part == 0) {
    cogl_color_out = vec4(median / 255.0, 1.0);
} else if (part == 1) {
    int meta = agree + opaque * 64 + minY * 4096 + maxY * 262144;
    int mid = int(floor(float(meta) / 256.0));
    int b0 = meta - mid * 256;
    int high = int(floor(float(mid) / 256.0));
    int b1 = mid - high * 256;
    cogl_color_out = vec4(float(b0) / 255.0, float(b1) / 255.0,
        float(high) / 255.0, 1.0);
} else {
    cogl_color_out = vec4(medianAlpha / 255.0, float(maxAlpha) / 255.0,
        0.0, 1.0);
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
