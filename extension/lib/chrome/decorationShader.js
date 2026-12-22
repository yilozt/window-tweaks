// Pure shader source for the rounded client content mask.
//
// No GI imports: plain gjs tests load this module to validate declarations and
// the scalar/direct uniform rewrite against the real shader source.

export const DECORATION_SHADER = Object.freeze({
    declarations: `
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

float sdRoundRect(vec2 p, vec2 halfSize, float r) {
    vec2 q = abs(p) - halfSize + r;
    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}
`,
    code: `
// fboMap is the shader buffer in actor coordinates:
// actorPixel = fboMap.xy + texCoord * fboMap.zw.
vec2 actorPixel = fboMap.xy + cogl_tex_coord0_in.xy * fboMap.zw;
vec2 p = actorPixel - windowOffset - windowSize * 0.5;
vec2 halfSize = windowSize * 0.5;
float r = min(cornerRadius(radii, p), min(halfSize.x, halfSize.y));
float d = sdRoundRect(p, halfSize, r);
cogl_color_out *= coverage(d);
`,
});
