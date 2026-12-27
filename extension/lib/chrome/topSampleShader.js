// Pure shader source for the GPU top-band average reduction.
//
// The capture texture holds the client's sampled middle band at the window's
// resource scale. One fragment samples a 16 x 4 grid over it (the same grid
// the CPU strip sampler used) and outputs the alpha-weighted average as a
// premultiplied 1 x 1 texture. Alpha 1 replaces the previous colour copied
// into the target; alpha 0 leaves that copy under Cogl's default
// premultiplied-over blend. Without Clutter.BlitNode the fallback sampler
// reads the published front texture directly when the capture is empty.
// No readback happens here: the titlebar surface samples that texture directly.

const DECLARATIONS = `
uniform vec2 captureSize;
uniform float hasPrevious;
`;

const CODE = `
vec2 grid = captureSize;
vec3 sumColor = vec3(0.0);
float sumWeight = 0.0;
for (int y = 0; y < 4; y++) {
    for (int x = 0; x < 16; x++) {
        vec2 uv = (vec2(float(x), float(y)) + 0.5) / grid;
        vec4 sample = texture2D(cogl_sampler0, uv);
        float alpha = sample.a;
        if (alpha > 0.002) {
            vec3 straight = clamp(sample.rgb / max(alpha, 0.0001),
                0.0, 1.0);
            sumColor += straight * alpha;
            sumWeight += alpha;
        }
    }
}
vec3 average = vec3(0.0);
float present = 0.0;
if (sumWeight > 0.0) {
    average = clamp(sumColor / sumWeight, 0.0, 1.0);
    present = 1.0;
} else if (hasPrevious > 0.5) {
    average = clamp(
        texture2D(cogl_sampler1, vec2(0.5)).rgb, 0.0, 1.0);
    present = 1.0;
}
cogl_color_out = vec4(average * present, present);
`;

export const TOP_SAMPLE_REDUCE_SHADER = Object.freeze({
    declarations: DECLARATIONS,
    code: CODE,
});
