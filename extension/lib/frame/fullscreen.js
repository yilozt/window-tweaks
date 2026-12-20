// Fullscreen-to-window constraint and its constants.
//
// The constraint pins a fullscreen toplevel to a normal window rectangle while
// the client stays fullscreen, and clamps top-edge resizes to the work area so
// the reserved titlebar keeps its room above the client.

import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';

import {debugLog} from '../infra/log.js';

// "Fullscreen to Window": a fullscreen toplevel keeps the window size it had
// before, so the client's fullscreen content fills that window instead of the
// monitor. The rect is clamped to the work area and never smaller than this.
export const WINDOW_FULLSCREEN_MIN_WIDTH = 200;
export const WINDOW_FULLSCREEN_MIN_HEIGHT = 120;
export const WINDOW_FULLSCREEN_SHARE = 0.7;
export const WINDOW_FULLSCREEN_RESTORE_MS = 80;

/**
 * The constraint that keeps a window in "fullscreen to window" mode at its
 * window rectangle while the client is fullscreen. Mutter runs external
 * constraints after the fullscreen constraint, so this is the supported way
 * to give a fullscreen toplevel a size other than the monitor: the client
 * still sees `fullscreen`, the video or page fills the window, and the frame
 * keeps its titlebar and rounded corners.
 *
 * The same constraint keeps a top-edge resize from pushing the reserved
 * titlebar above the work area. Without it the client can be resized under the
 * panel, the frame sees no room above it, switches to the overlay bar and
 * covers the top of the content (an editor tab bar) until it is dragged back
 * down.
 */
export const WindowFullscreenConstraint = GObject.registerClass({
    Implements: [Meta.ExternalConstraint],
}, class WindowFullscreenConstraint extends GObject.Object {
    _init(frame) {
        super._init();
        this._frame = frame;
    }

    vfunc_constrain(_window, info) {
        const frame = this._frame;
        if (!frame || frame._destroyed)
            return true;
        if (frame._windowFullActive()) {
            info.set_rect(frame._constrainWindowRect());
            return true;
        }
        if (!frame._topResizeActive)
            return true;
        const area = frame._workArea();
        const rect = info.new_rect;
        if (!area || !rect) {
            if (!frame._topResizeClamped) {
                frame._topResizeClamped = true;
                debugLog(`[window-tweaks] top-resize ` +
                    `${frame.win.get_id()} no proposed rect`);
            }
            return true;
        }
        const bar = frame._compactMode() ? 0 : frame.height;
        const minY = area.y + bar;
        if (rect.y >= minY)
            return true;
        const bottom = rect.y + rect.height;
        info.set_rect(new Mtk.Rectangle({
            x: rect.x,
            y: minY,
            width: rect.width,
            height: Math.max(1, bottom - minY),
        }));
        if (!frame._topResizeClamped) {
            frame._topResizeClamped = true;
            debugLog(`[window-tweaks] top-resize ` +
                `${frame.win.get_id()} clamp y ${rect.y} -> ${minY}`);
        }
        return true;
    }
});
