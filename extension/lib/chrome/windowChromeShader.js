// Pure shader source for the analytic window chrome.
//
// No GI imports: plain gjs tests load this module to validate every uniform
// declaration and the scalar/direct rewrite against the real shader sources.

import {CONTINUOUS_CORNERS, CORNER_STYLES}
    from '../core/cornerStyle.js';

const {C: CONT_C, C2: CONT_C2, D: CONT_D, E: CONT_E} = CONTINUOUS_CORNERS;

export const MAX_SHADOW_LAYERS = 8;

export const SHAPE_HELPERS = {
    round: `
float cornerDistance(vec2 p, vec2 halfSize, float r) {
    vec2 q = abs(p) - halfSize + r;
    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}
`,
    squircle: `
// Superellipse (squircle) corner inside the same r x r corner box as the
// circular rounding. See decorationShader.js for the distance derivation.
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
`,
    continuous: `
// Degree-6 implicit continuous-corner approximation. sym and prod are the
// symmetric invariants of w=(q/r)^2, keeping the gradient evaluation short.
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
`,
};

const CORNER_ARCS = {
    round: `
        float x = qr * (1.0 - sqrt(max(1.0 - t * t, 0.0)));`,
    squircle: `
        float t2 = t * t;
        float t4 = t2 * t2;
        float x = qr * (1.0 - sqrt(sqrt(max(1.0 - t4, 0.0))));`,
    continuous: `
        float z = t * t;
        float a = 1.0 + z * (${CONT_D} + ${CONT_E} * z);
        float b = z * (${CONT_C} + (${CONT_D}) * z) - 1.0;
        float c0 = z * (z - 1.0);
        float disc = max(b * b - 4.0 * a * c0, 0.0);
        float n = max(sqrt(disc) - b, 0.0);
        float u = n * inversesqrt(max(2.0 * a * n, 1e-20));
        float x = qr * (1.0 - u);`,
};

export function shadowHelpers(style) {
    return `
// GTK's box shadow, from gsk/gpu/shaders/gskgpuboxshadow.glsl (LGPL-2.1-or-later).

// Abramowitz and Stegun 7.1.27.
float erfApprox1(float x) {
    float s = sign(x);
    float a = abs(x);
    x = 1.0 + (0.278393 + (0.230389 + 0.078108 * (a * a)) * a) * a;
    x *= x;
    return s - s / (x * x);
}

// x is pre-scaled by 1 / (sigma * sqrt(2)).
float erfRange(vec2 x) {
    vec2 values = vec2(erfApprox1(x.x), erfApprox1(x.y));
    vec2 fromTo = 0.5 - 0.5 * values;
    return fromTo.y - fromTo.x;
}

const float INV_SQRT_2 = 0.7071067811865476;
const float INV_SQRT_2PI = 0.3989422804014327;

// q is p measured inward from the corner, pre-scaled by 1 / sigma; qr is the
// corner radius in the same units. Pre-scaling once per layer avoids four
// vector and radius divisions per fragment.
float blurCornerInBounds(vec2 q, float qr) {
    if (qr <= 0.0)
        return 0.0;
    if (min(q.x, q.y) <= -2.95 || max(q.x, q.y) - qr >= 2.95)
        return 0.0;
    float invQr = 1.0 / qr;
    float start = max(q.y - 3.0, 0.0);
    float step = (min(q.y + 3.0, qr) - start) / 7.0;
    float lower = 0.5 * erfApprox1(-q.x * INV_SQRT_2);
    float result = 0.0;
    for (int i = 0; i < 8; i++) {
        float y = start + float(i) * step;
        float t = clamp((qr - y) * invQr, 0.0, 1.0);${CORNER_ARCS[style]}
        float upper = 0.5 * erfApprox1((x - q.x) * INV_SQRT_2);
        result -= exp(-0.5 * (q.y - y) * (q.y - y)) * INV_SQRT_2PI * (lower - upper);
    }
    return step * result;
}

// Like GTK, an unblurred layer is a plain shape.
float shadowLayer(vec2 p, vec2 halfSize, float spread, float sigma) {
    vec2 h = halfSize + spread;
    vec4 corners = max(radii + sign(radii) * spread, 0.0);
    if (sigma == 0.0)
        return coverage(cornerDistance(p, h, min(cornerRadius(corners, p), min(h.x, h.y))));

    // The blur support ends a few sigmas outside the spread rectangle. Most
    // ring-strip fragments are beyond this for several of the theme's shadow
    // layers, so skip the erf and corner integrations entirely.
    float reach = 4.0 * sigma;
    if (p.x < -h.x - reach || p.x > h.x + reach ||
        p.y < -h.y - reach || p.y > h.y + reach)
        return 0.0;

    float invSigma = 1.0 / sigma;
    float invScale = invSigma * INV_SQRT_2;
    // Each axis factor is -1 once the point is more than 4 sigma inside both
    // edges; the skipped erf tail is ~1.8e-4 (below 8-bit shadow precision).
    // Straight ring strips would otherwise evaluate both erf pairs per layer.
    float shadowX = -1.0;
    if (p.x <= -h.x + reach || p.x >= h.x - reach)
        shadowX = erfRange(vec2(-h.x - p.x, h.x - p.x) * invScale);
    float shadowY = -1.0;
    if (p.y <= -h.y + reach || p.y >= h.y - reach)
        shadowY = erfRange(vec2(-h.y - p.y, h.y - p.y) * invScale);
    float shadow = shadowX * shadowY;
    vec2 qBase = p * invSigma;
    vec2 qHalf = h * invSigma;
    // Square corners have qr == 0 and need no integration at all.
    if (corners.x > 0.0)
        shadow -= blurCornerInBounds(qBase + qHalf, corners.x * invSigma);
    if (corners.y > 0.0) {
        shadow -= blurCornerInBounds(
            vec2(qHalf.x - qBase.x, qBase.y + qHalf.y),
            corners.y * invSigma);
    }
    if (corners.z > 0.0)
        shadow -= blurCornerInBounds(qHalf - qBase, corners.z * invSigma);
    if (corners.w > 0.0) {
        shadow -= blurCornerInBounds(
            vec2(qBase.x + qHalf.x, qHalf.y - qBase.y),
            corners.w * invSigma);
    }
    return shadow;
}
`;
}

function buildShadowFunction(layerCount) {
    const layers = [];
    for (let i = 0; i < layerCount; i++) {
        layers.push(`    {
        vec4 shape${i} = shadowShape${i};
        vec4 color${i} = shadowColor${i};
        float a${i} = color${i}.a * shadowLayer(p - shape${i}.xy, halfSize, shape${i}.z, shape${i}.w);
        result = vec4(color${i}.rgb * a${i}, a${i}) + result * (1.0 - a${i});
    }`);
    }
    return `
// Premultiplied. As in GTK, each layer is drawn over the ones before it.
vec4 shadow(vec2 p, vec2 halfSize) {
    vec4 result = vec4(0.0);
${layers.join('\n')}
    return result;
}
`;
}

function buildShader(layerCount, style) {
    const uniforms = [];
    for (let i = 0; i < layerCount; i++) {
        uniforms.push(`uniform vec4 shadowShape${i};`);
        uniforms.push(`uniform vec4 shadowColor${i};`);
    }
    const declarations = `
uniform vec2 actorSize;
uniform vec2 windowOffset;
uniform vec2 windowSize;
uniform vec4 radii;
uniform float texelScale;
uniform float paintOpacity;
uniform float shadowOpacity;
uniform vec4 outlineColor;
uniform float outlineWidth;
${uniforms.length ? `${uniforms.join('\n')}\n` : ''}
const float PI = 3.14159265;

float coverage(float distance) {
    return clamp(0.5 - distance * texelScale, 0.0, 1.0);
}

float cornerRadius(vec4 corners, vec2 p) {
    vec2 side = p.x < 0.0 ? corners.xw : corners.yz;
    return p.y < 0.0 ? side.x : side.y;
}
${SHAPE_HELPERS[style]}${layerCount > 0 ? shadowHelpers(style) + buildShadowFunction(layerCount) : ''}`;

    const shadowPass = layerCount > 0 ? `if (shadowOpacity > 0.0 && inside < 1.0) {
    // Shadow only outside the rounded window; fully interior fragments skip
    // the analytic pass entirely.
    result = shadow(p, halfSize) * shadowOpacity * (1.0 - inside);
}
` : '';
    const code = `
// The strip texture coordinates carry actor-local pixels: a 1x1 white
// texture is sampled across each ring strip with uv = pixel / actorSize.
vec2 actorPixel = cogl_tex_coord0_in.xy * actorSize;
vec2 p = actorPixel - windowOffset - windowSize * 0.5;
vec2 halfSize = windowSize * 0.5;
float r = min(cornerRadius(radii, p), min(halfSize.x, halfSize.y));
float d = cornerDistance(p, halfSize, r);
float inside = clamp(coverage(d), 0.0, 1.0);

vec4 result = vec4(0.0);
${shadowPass}if (outlineWidth > 0.001 && outlineColor.a > 0.0) {
    // Inner outline band: inside the edge, preserving the outline semantics.
    float ring = clamp(inside - coverage(d + outlineWidth), 0.0, 1.0);
    result += vec4(outlineColor.rgb, 1.0) * (outlineColor.a * ring);
}
cogl_color_out = result * paintOpacity;
`;
    return {declarations, code};
}

// One shader source per active layer count; count == 0 has no shadow
// uniforms or shadow function at all, and count == N only samples N slots.
/** One compiled source per (corner style, shadow layer count). */
export const WINDOW_CHROME_SHADERS = Object.freeze(Object.fromEntries(
    CORNER_STYLES.map(style => [style, Object.freeze(Array.from(
        {length: MAX_SHADOW_LAYERS + 1},
        (_, count) => buildShader(count, style)))])));
