// Reserved-titlebar strip movement for one Frame.
//
// Reserved modes move the client down by the titlebar height and keep it
// within the work area without fighting Mutter's own move/tile grabs. The
// re-entrancy flag and the reserve/clamp decisions live here; Frame exposes
// the window, geometry and move operations through its public facade.

import {debugLog} from '../infra/log.js';

export class FrameReservation {
    constructor(frame) {
        this._frame = frame;
        this._moving = false;
    }

    reserve() {
        const frame = this._frame;
        if (frame.reserved || (frame.mode && !frame.mode.reserveStrip) ||
            frame.geometry.compactMode() ||
            frame.geometry.titlebarOverlayActive() ||
            frame.windowFullActive())
            return;
        // A maximized, fullscreen or half-tiled window owns the rect Mutter
        // gave it; its chrome must not move it out of that rect.
        if (frame.geometry.squareState() || frame.win.minimized)
            return;
        // A tiled or top-edge window has no room above it; keep the content
        // where Mutter put it and draw the bar over the first strip instead.
        if (frame.geometry.overlayMode())
            return;
        const r = frame.geometry.frameRect();
        // Mark the strip reserved before moving: the move emits
        // position-changed synchronously, and the nested reserve check must
        // not move the client a second time.
        const nested = this._moving;
        this._moving = true;
        try {
            frame.reserved = true;
            frame.moveFrame(r.x, r.y + frame.height);
        } finally {
            this._moving = nested;
        }
        debugLog(`[window-tweaks] reserve ${frame.win.get_id()} ` +
            `y ${r.y} -> ${r.y + frame.height}`);
    }

    /**
     * Give a normal window in a reserved mode its strip back, or clamp a
     * reserved window that an external move put above the work area. A window
     * that just left a tiled state is skipped for this pass because Mutter
     * clears the maximize flags before it restores the normal rectangle.
     */
    sync({leavingTile = false, allowReserve = true} = {}) {
        const frame = this._frame;
        if (frame.destroyed || frame.closing || this._moving ||
            frame.mutterMove || !frame.mode?.reserveStrip ||
            frame.square || frame.win.minimized ||
            frame.geometry.titlebarOverlayActive() || frame.overlay ||
            frame.windowFullActive())
            return;
        this._moving = true;
        try {
            if (!frame.reserved) {
                if (!allowReserve)
                    return;
                const before = frame.geometry.frameRect();
                this.reserve();
                // A reserve during a drag moves the window; keep the grab
                // baseline on the moved frame so the next motion does not undo
                // it.
                const drag = frame.dragController;
                if (drag?.dragging) {
                    const after = frame.geometry.frameRect();
                    drag.adjustWinY(after.y - before.y);
                }
                return;
            }
            const drag = frame.dragController;
            if (leavingTile || drag?.dragging)
                return;
            // An external move (transient placement, a tiling round trip) can
            // put the reserved strip above the work area. Clamp the client
            // back down so the full titlebar and shadow stay visible; the
            // reserved modes promise that for every normal window, wherever
            // Mutter moved it.
            const area = frame.geometry.workArea();
            if (!area)
                return;
            const r = frame.geometry.frameRect();
            const minY = area.y + frame.height;
            if (r.y >= minY)
                return;
            frame.moveFrame(r.x, minY);
            if (drag?.dragging)
                drag.adjustWinY(minY - r.y);
        } finally {
            this._moving = false;
        }
    }

    /** Undo our own reserved-strip move before the frame is destroyed. */
    releaseStrip() {
        const frame = this._frame;
        // An overlay window (tiled or at the work-area top) keeps the rect
        // Mutter gave it, even when an earlier reserved state set the flag:
        // only a client we moved down ourselves may be moved back up.
        if (!frame.reserved || frame.overlay ||
            frame.geometry.squareState() || frame.win.minimized ||
            frame.win.is_fullscreen())
            return;
        this._moving = true;
        const r = frame.geometry.frameRect();
        frame.moveFrame(r.x, r.y - frame.height);
        debugLog(`[window-tweaks] release ${frame.win.get_id()} ` +
            `y ${r.y} -> ${r.y - frame.height}`);
    }
}
