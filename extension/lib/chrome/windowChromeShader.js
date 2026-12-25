// Pure shader source for the analytic window chrome.
//
// No GI imports: plain gjs tests load this module to validate every uniform
// declaration and the scalar/direct rewrite against the real shader sources.

export const MAX_SHADOW_LAYERS = 8;

const SHADOW_HELPERS = `
// GTK's box shadow, from gsk/gpu/shaders/gskgpuboxshadow.glsl (LGPL-2.1-or-later).

// Abramowitz and Stegun 7.1.27.
vec2 erfApprox(vec2 x) {
    vec2 s = sign(x);
    vec2 a = abs(x);
    x = 1.0 + (0.278393 + (0.230389 + 0.078108 * (a * a)) * a) * a;
    x *= x;
    return s - s / (x * x);
}

// x is pre-scaled by 1 / (sigma * sqrt(2)).
float erfRange(vec2 x) {
    vec2 fromTo = 0.5 - 0.5 * erfApprox(x);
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
    float start = max(q.y - 3.0, 0.0);
    float step = (min(q.y + 3.0, qr) - start) / 7.0;
    float result = 0.0;
    for (int i = 0; i < 8; i++) {
        float y = start + float(i) * step;
        float t = (qr - y) / qr;
        float x = qr - qr * sqrt(max(1.0 - t * t, 0.0));
        result -= exp(-0.5 * (q.y - y) * (q.y - y)) * INV_SQRT_2PI * erfRange(vec2(-q.x, x - q.x) * INV_SQRT_2);
    }
    return step * result;
}

// Like GTK, an unblurred layer is a plain shape.
float shadowLayer(vec2 p, vec2 halfSize, float spread, float sigma) {
    vec2 h = halfSize + spread;
    vec4 corners = max(radii + sign(radii) * spread, 0.0);
    if (sigma == 0.0)
        return coverage(sdRoundRect(p, h, min(cornerRadius(corners, p), min(h.x, h.y))));

    // The blur support ends a few sigmas outside the spread rectangle. Most
    // ring-strip fragments are beyond this for several of the theme's shadow
    // layers, so skip the erf and corner integrations entirely.
    float reach = 4.0 * sigma;
    if (p.x < -h.x - reach || p.x > h.x + reach ||
        p.y < -h.y - reach || p.y > h.y + reach)
        return 0.0;

    float invSigma = 1.0 / sigma;
    float invScale = invSigma * INV_SQRT_2;
    float shadow = erfRange(vec2(-h.x - p.x, h.x - p.x) * invScale) *
        erfRange(vec2(-h.y - p.y, h.y - p.y) * invScale);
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

function buildShadowFunction(layerCount) {
    const layers = [];
    for (let i = 0; i < layerCount; i++) {
        layers.push(`    {
        vec4 shape${i} = shadowShape${i};
        vec4 color${i} = shadowColor${i};
        if (color${i}.a == 0.0)
            return result;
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

function buildShader(layerCount) {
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

float sdRoundRect(vec2 p, vec2 halfSize, float r) {
    vec2 q = abs(p) - halfSize + r;
    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}
${layerCount > 0 ? SHADOW_HELPERS + buildShadowFunction(layerCount) : ''}`;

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
float d = sdRoundRect(p, halfSize, r);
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
/** One compiled source per shadow layer count, 0 through MAX_SHADOW_LAYERS. */
export const WINDOW_CHROME_SHADERS = Array.from(
    {length: MAX_SHADOW_LAYERS + 1},
    (_, count) => buildShader(count));
