// Pure shader source for one rounded GPU surface (titlebar fill, partition
// bands, hover pills and control chrome).
//
// No GI imports: plain gjs tests load this module to validate every uniform
// declaration against the real shader sources.

import {CORNER_STYLES} from '../core/cornerStyle.js';
import {SHAPE_HELPERS, shadowHelpers} from './windowChromeShader.js';

function buildShader(style) {
    const declarations = `
uniform vec2 actorSize;
uniform vec4 radii;
uniform vec4 fillColor;
uniform vec4 borderColor;
uniform float borderWidth;
uniform vec4 separatorColor;
uniform float separatorHeight;
uniform vec4 shadowColor;
uniform vec4 shadowShape;
uniform float texelScale;
uniform float paintOpacity;
uniform float sampledFillMode;

float coverage(float distance) {
    return clamp(0.5 - distance * texelScale, 0.0, 1.0);
}

float cornerRadius(vec4 corners, vec2 p) {
    vec2 side = p.x < 0.0 ? corners.xw : corners.yz;
    return p.y < 0.0 ? side.x : side.y;
}
float srgbToLinear(float c) {
    return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4);
}
vec4 sampledFill() {
    vec4 sampled = texture2D(cogl_sampler0, vec2(0.5));
    if (sampled.a < 0.5)
        return vec4(0.0);
    vec3 base = clamp(sampled.rgb, 0.0, 1.0);
    if (sampledFillMode > 1.5) {
        float lum = 0.2126 * srgbToLinear(base.r) +
            0.7152 * srgbToLinear(base.g) +
            0.0722 * srgbToLinear(base.b);
        if (lum <= 0.30)
            base = mix(base, vec3(0.0), 0.35);
        else
            base = mix(base, vec3(1.0), 0.5);
    }
    return vec4(base, 1.0);
}
${SHAPE_HELPERS[style]}${shadowHelpers(style)}`;

    const code = `
vec2 actorPixel = cogl_tex_coord0_in.xy * actorSize;
// A top corner radius can be taller than the titlebar strip. Keep the shape
// tall enough for the arc to be mathematically valid, then let the actor's
// allocation clip the unseen lower part (as the CSS backdrop actor did).
float shapeHeight = max(actorSize.y,
    2.0 * max(max(radii.x, radii.y), max(radii.z, radii.w)));
vec2 halfSize = vec2(max(actorSize.x, 1.0), shapeHeight) * 0.5;
vec2 center = vec2(actorSize.x * 0.5, shapeHeight * 0.5);
vec2 p = actorPixel - center;
float r = min(cornerRadius(radii, p), min(halfSize.x, halfSize.y));
float d = cornerDistance(p, halfSize, r);
float inside = coverage(d);

vec4 result = vec4(0.0);
if (shadowColor.a > 0.001 && shadowShape.w >= 0.0) {
    float shadow = shadowLayer(p - shadowShape.xy, halfSize,
        shadowShape.z, shadowShape.w);
    float a = shadowColor.a * shadow;
    result = vec4(shadowColor.rgb * a, a);
}
vec4 fill = vec4(0.0);
if (sampledFillMode > 0.5)
    fill = sampledFill();
if (fill.a < 0.001 && fillColor.a > 0.0)
    fill = fillColor;
if (fill.a > 0.0) {
    float a = fill.a * inside;
    result = vec4(fill.rgb * a, a) + result * (1.0 - a);
}
if (separatorColor.a > 0.001 && separatorHeight > 0.001) {
    float top = actorSize.y - separatorHeight;
    float lineD = max(d, max(top - actorPixel.y, actorPixel.y - actorSize.y));
    float a = separatorColor.a * coverage(lineD);
    result = vec4(separatorColor.rgb * a, a) + result * (1.0 - a);
}
if (borderWidth > 0.001 && borderColor.a > 0.0) {
    float ring = clamp(inside - coverage(d + borderWidth), 0.0, 1.0);
    float a = borderColor.a * ring;
    result = vec4(borderColor.rgb * a, a) + result * (1.0 - a);
}
cogl_color_out = result * paintOpacity;
`;
    return {declarations, code};
}

/** One shader source per corner style. */
export const SURFACE_SHADERS = Object.freeze(Object.fromEntries(
    CORNER_STYLES.map(style => [style, buildShader(style)])));
