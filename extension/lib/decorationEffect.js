// Content clipping for the Shell frame backend.
//
// The client surface is square; libadwaita windows are rounded at the bottom.
// This shader clips the client actor to a rounded rectangle whose top corners
// stay square (the titlebar sits above them) and antialiases the cut with the
// actor's resource scale.
//
// The rounded-rect distance function and the Cogl snippet pattern follow
// Rounded Window Corners Native (GPL-3.0-or-later) by Ahmet Öztürk.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';

const DECLARATIONS = `
uniform vec2 size;
uniform vec4 radii;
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
`;

const CODE = `
vec2 p = (cogl_tex_coord0_in.xy - 0.5) * size;
vec2 halfSize = size * 0.5;
float r = min(cornerRadius(radii, p), min(halfSize.x, halfSize.y));
float d = sdRoundRect(p, halfSize, r);
float alpha = coverage(d);
if (alpha <= 0.0)
    discard;
cogl_color_out *= alpha;
`;

export const RoundedContentEffect = GObject.registerClass(
class RoundedContentEffect extends Clutter.ShaderEffect {
    constructor() {
        super();
        this._uniforms = new Map();
    }

    vfunc_get_static_snippet() {
        return Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, DECLARATIONS, CODE);
    }

    /**
     * @param {number} width - Actor width in stage pixels.
     * @param {number} height - Actor height in stage pixels.
     * @param {number} radius - Bottom corner radius in stage pixels.
     * @param {number} scale - The actor's resource scale.
     */
    update(width, height, radius, scale) {
        this._set('size', [Math.max(1, width), Math.max(1, height)]);
        this._set('radii', [0, 0, radius, radius]);
        this._set('texelScale', [scale > 0 ? scale : 1]);
    }

    _set(name, values) {
        const last = this._uniforms.get(name);
        if (last && last.length === values.length &&
            last.every((value, i) => value === values[i]))
            return;
        this._uniforms.set(name, values);
        this.set_uniform_float(name, values.length, values);
    }
});
