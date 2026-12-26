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

import {normalizeCornerStyle} from '../core/cornerStyle.js';
import {createSnippet} from '../compat/render.js';

import {DECORATION_SHADERS} from './decorationShader.js';

/** The fragment snippet the rounded content mask draws with. */
export function newContentSnippet(cornerStyle) {
    return createSnippet(
        DECORATION_SHADERS[normalizeCornerStyle(cornerStyle)]);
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
