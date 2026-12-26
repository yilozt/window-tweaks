// Pure shader source for the rounded client content mask.
//
// No GI imports: plain gjs tests load this module to validate declarations and
// the scalar/direct uniform rewrite against the real shader sources.

import {CONTINUOUS_CORNERS, CORNER_STYLES}
    from '../core/cornerStyle.js';

const {C: CONT_C, C2: CONT_C2, D: CONT_D, E: CONT_E} = CONTINUOUS_CORNERS;

const DECLARATIONS = `
uniform vec2 actorSize;
uniform vec2 windowOffset;
uniform vec2 windowSize;
uniform vec4 radii;
uniform vec4 fboMap;
uniform float texelScale;

float coverage(float distance) {
    return clamp(0.5 - distance * texelScale, 0.0, 1.0);
}

float cornerRadius(vec4 corners, vec2 p) {
    vec2 side = p.x < 0.0 ? corners.xw : corners.yz;
    return p.y < 0.0 ? side.x : side.y;
}
`;

const ROUND_SHAPE = `
float cornerDistance(vec2 p, vec2 halfSize, float r) {
    vec2 q = abs(p) - halfSize + r;
    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}
`;

// Superellipse (squircle) corner inside the same r x r corner box as the
// circular rounding. |q/r|^4 + |q/r|^4 = 1 replaces the quarter circle; the
// first-order implicit distance is accurate inside the antialias band.
const SQUIRCLE_SHAPE = `
float cornerDistance(vec2 p, vec2 halfSize, float r) {
    vec2 q = abs(p) - halfSize + r;
    if (r <= 0.0 || q.x <= 0.0 || q.y <= 0.0)
        return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
    vec2 u = q / r;
    vec2 u2 = u * u;
    vec2 u4 = u2 * u2;
    float sum = u4.x + u4.y;
    float root2 = sqrt(sum);
    float root4 = sqrt(root2);
    vec2 u6 = u4 * u2;
    float invG = inversesqrt(max(u6.x + u6.y, 1e-12));
    return r * (root4 - 1.0) * root4 * root2 * invG;
}
`;

// Apple-like continuous corner fitted by a degree-6 implicit curve in w=u.x^2,
// z=u.y^2. sym = w+z and prod = wz keep the distance and gradient short.
const CONTINUOUS_SHAPE = `
float cornerDistance(vec2 p, vec2 halfSize, float r) {
    vec2 q = abs(p) - halfSize + r;
    if (r <= 0.0 || q.x <= 0.0 || q.y <= 0.0)
        return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
    vec2 u = q / r;
    vec2 w = u * u;
    float sym = w.x + w.y;
    float prod = w.x * w.y;
    float k = ${CONT_C2} + (${CONT_D}) * sym + ${CONT_E} * prod;
    float f = sym * (sym - 1.0) + prod * k;
    float g0 = 2.0 * sym - 1.0 + (${CONT_D}) * prod;
    float g1 = k + ${CONT_E} * prod;
    vec2 g = vec2(
        u.x * (g0 + w.y * g1),
        u.y * (g0 + w.x * g1));
    return r * 0.5 * f * inversesqrt(max(dot(g, g), 1e-12));
}
`;

const SHAPES = {
    round: ROUND_SHAPE,
    squircle: SQUIRCLE_SHAPE,
    continuous: CONTINUOUS_SHAPE,
};

const CODE = `
// fboMap is the shader buffer in actor coordinates:
// actorPixel = fboMap.xy + texCoord * fboMap.zw.
vec2 actorPixel = fboMap.xy + cogl_tex_coord0_in.xy * fboMap.zw;
vec2 p = actorPixel - windowOffset - windowSize * 0.5;
vec2 halfSize = windowSize * 0.5;
float r = min(cornerRadius(radii, p), min(halfSize.x, halfSize.y));
float d = cornerDistance(p, halfSize, r);
cogl_color_out *= coverage(d);
`;

function buildShader(style) {
    return Object.freeze({
        declarations: DECLARATIONS + SHAPES[style],
        code: CODE,
    });
}

export const DECORATION_SHADERS = Object.freeze(Object.fromEntries(
    CORNER_STYLES.map(style => [style, buildShader(style)])));
