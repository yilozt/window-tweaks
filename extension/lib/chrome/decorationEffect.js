// Window clipping for the Shell frame backend and CSD windows.
//
// The client surface is square; libadwaita windows are rounded at the
// bottom (or all four corners for compact/sampled CSD chrome). This shader
// clips the client actor to a rounded rectangle. It takes a window rectangle
// inside the actor, so a CSD window's own shadow margins are cut away while
// the visible window is rounded.
//
// The shadow and outline are not drawn here anymore: ChromeEffect paints
// them analytically in one ring pass for both SSD and CSD windows. This
// effect only masks the client content and lets RoundedMaskMap clip its
// paint volume to the visible window, so the offscreen buffer never covers a
// CSD application's own square shadow margin.
//
// The rounded-rect distance function, the Cogl snippet pattern, the
// framebuffer mapping and the sharp buffer effect are ported from Rounded
// Window Corners Native (GPL-3.0-or-later) by Ahmet Öztürk.

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';

import {createSnippet} from '../compat/render.js';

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

float sdRoundRect(vec2 p, vec2 halfSize, float r) {
    vec2 q = abs(p) - halfSize + r;
    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}
`;

const CODE = `
// fboMap is the shader buffer in actor coordinates:
// actorPixel = fboMap.xy + texCoord * fboMap.zw.
vec2 actorPixel = fboMap.xy + cogl_tex_coord0_in.xy * fboMap.zw;
vec2 p = actorPixel - windowOffset - windowSize * 0.5;
vec2 halfSize = windowSize * 0.5;
float r = min(cornerRadius(radii, p), min(halfSize.x, halfSize.y));
float d = sdRoundRect(p, halfSize, r);
cogl_color_out *= coverage(d);
`;

/** The fragment snippet the rounded content mask draws with. */
export function newContentSnippet() {
    return createSnippet({declarations: DECLARATIONS, code: CODE});
}

/**
 * Restricts the actor's paint volume to the visible window rect, so an
 * offscreen buffer (and the shader work feeding it) covers only the window
 * rather than a CSD client's square shadow margin.
 */
export const RoundedMaskMap = GObject.registerClass(
class RoundedMaskMap extends Clutter.Effect {
    constructor() {
        super();
        this._clip = null;
    }

    /**
     * @param {?number[]} box - [x1, y1, x2, y2] in actor coordinates.
     * @returns {boolean} whether the box changed.
     */
    setClip(box) {
        if (!box) {
            if (!this._clip)
                return false;
            this._clip = null;
            this.queue_repaint();
            return true;
        }
        if (this._clip && this._clip[0] === box[0] &&
            this._clip[1] === box[1] && this._clip[2] === box[2] &&
            this._clip[3] === box[3])
            return false;
        this._clip = box;
        this.queue_repaint();
        return true;
    }

    vfunc_modify_paint_volume(volume) {
        if (!this._clip)
            return false;
        const [x1, y1, x2, y2] = this._clip;
        const origin = new Graphene.Point3D({x: x1, y: y1, z: 0});
        try {
            volume.set_origin(origin);
            volume.set_width(Math.max(1, x2 - x1));
            volume.set_height(Math.max(1, y2 - y1));
        } catch (_e) {
            // Older bindings: leave the actor's own volume intact.
            return false;
        }
        return true;
    }
});
