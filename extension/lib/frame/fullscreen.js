// Fullscreen-to-window controller, constraint and constants.
//
// The controller owns the "Fullscreen to Window" state: the remembered normal
// window rect, the rect the fullscreen toplevel is pinned to, the external
// constraint and the top-edge resize guard. The shell frame keeps only the
// public getter/setter and the signal wiring.
//
// The capability is resolved once at construction by
// createFullscreenController(). Unsupported Shells get a no-op controller that
// still tracks the remembered normal rect for drag restore but never registers
// a Meta.ExternalConstraint class or grab handlers.

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';

import {isQuarterTiledRect} from '../core/geometry.js';
import {
    addExternalConstraint,
    createExternalConstraintClass,
    isWindowMaximized,
    removeExternalConstraint,
    supportsExternalConstraint,
} from '../compat/window.js';
import {debugLog} from '../infra/log.js';

// A fullscreen toplevel keeps the window size it had before, so the client's
// fullscreen content fills that window instead of the monitor. The rect is
// clamped to the work area and never smaller than this.
export const WINDOW_FULLSCREEN_MIN_WIDTH = 200;
export const WINDOW_FULLSCREEN_MIN_HEIGHT = 120;
export const WINDOW_FULLSCREEN_SHARE = 0.7;
export const WINDOW_FULLSCREEN_RESTORE_MS = 80;

/** Apply a constrained rectangle to Meta.ExternalConstraintInfo. */
function setConstraintRect(info, rect) {
    if (typeof info?.set_rect !== 'function')
        return false;
    info.set_rect(rect);
    return true;
}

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
function constrainWindow(controller, info) {
    if (!controller)
        return true;
    const frame = controller.frame;
    if (!frame || frame._destroyed)
        return true;
    if (controller.windowFullActive()) {
        setConstraintRect(info, controller.constrainWindowRect());
        return true;
    }
    if (!controller.topResizeActive)
        return true;
    const area = frame._workArea();
    const rect = info.new_rect;
    if (!area || !rect) {
        if (!controller.topResizeClamped) {
            controller.topResizeClamped = true;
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
    setConstraintRect(info, new Mtk.Rectangle({
        x: rect.x,
        y: minY,
        width: rect.width,
        height: Math.max(1, bottom - minY),
    }));
    if (!controller.topResizeClamped) {
        controller.topResizeClamped = true;
        debugLog(`[window-tweaks] top-resize ` +
            `${frame.win.get_id()} clamp y ${rect.y} -> ${minY}`);
    }
    return true;
}

let WindowFullscreenConstraintClass = null;

function windowFullscreenConstraintClass() {
    if (!WindowFullscreenConstraintClass) {
        WindowFullscreenConstraintClass = createExternalConstraintClass({
            name: 'WindowFullscreenConstraint',
            init(controller) {
                this._controller = controller;
            },
            constrain(_window, info) {
                return constrainWindow(this._controller, info);
            },
        });
    }
    return WindowFullscreenConstraintClass;
}

/**
 * Geometry and normal-rect tracking shared by both controller variants. The
 * drag controller uses constrainWindowRect() for quarter-tile restore even
 * when Fullscreen to Window is unavailable, so this part always exists.
 */
class FullscreenControllerBase {
    constructor(frame) {
        this.frame = frame;
        this.enabled = false;
        this.windowRect = null;
        this.normalRect = null;
        this.windowRectDirty = false;
        this.constraint = null;
        this.topResizeActive = false;
        this.topResizeClamped = false;
        this.restoreId = 0;
    }

    /** Whether the mode is on and the client is actually fullscreen. */
    windowFullActive() {
        const frame = this.frame;
        if (!this.enabled || frame._destroyed || frame._closing)
            return false;
        return Boolean(frame.win?.is_fullscreen?.());
    }

    /** Unsupported controllers keep the mode off; supported ones override. */
    setEnabled(_enabled) {}

    registerConstraint() {}

    unregisterConstraint() {}

    onGrabOpBegin(_op) {}

    onGrabOpEnd() {}

    applyWindowRect() {}

    /** A fallback window rect for a window that never had a normal one. */
    defaultWindowRect() {
        const frame = this.frame;
        const area = frame._workArea();
        if (!area)
            return {x: 0, y: 0, width: 800, height: 600};
        const width = Math.max(
            Math.round(WINDOW_FULLSCREEN_MIN_WIDTH * frame._scale),
            Math.round(area.width * WINDOW_FULLSCREEN_SHARE));
        const height = Math.max(
            Math.round(WINDOW_FULLSCREEN_MIN_HEIGHT * frame._scale),
            Math.round(area.height * WINDOW_FULLSCREEN_SHARE));
        return {
            x: area.x + Math.round((area.width - width) / 2),
            y: area.y + Math.round((area.height - height) / 2),
            width,
            height,
        };
    }

    /** The rect the constraint enforces, clamped to the window's work area. */
    constrainWindowRect() {
        const frame = this.frame;
        const source = this.windowRect ?? this.normalRect ??
            this.defaultWindowRect();
        const area = frame._workAreaForRect(source);
        const minWidth = Math.round(WINDOW_FULLSCREEN_MIN_WIDTH * frame._scale);
        const minHeight =
            Math.round(WINDOW_FULLSCREEN_MIN_HEIGHT * frame._scale);
        let width = Math.max(minWidth, Math.round(source.width));
        let height = Math.max(minHeight, Math.round(source.height));
        if (!area) {
            return new Mtk.Rectangle({x: Math.round(source.x),
                y: Math.round(source.y), width, height});
        }
        // The reserved titlebar lies above the client and has to stay on the
        // work area too; a compact or transparent-overlay chrome floats over
        // the client and needs no room above it.
        const bar = frame._compactMode() || frame._titlebarOverlayActive()
            ? 0 : frame.height;
        width = Math.min(width, area.width);
        height = Math.min(height, Math.max(minHeight, area.height - bar));
        const x = Math.min(Math.max(Math.round(source.x), area.x),
            area.x + area.width - width);
        const y = Math.min(Math.max(Math.round(source.y), area.y + bar),
            area.y + area.height - height);
        return new Mtk.Rectangle({x, y, width, height});
    }

    /** A fullscreen state change still needs the frame sync on every Shell. */
    onFullscreenChanged() {
        this.frame.sync();
    }

    /** Track a manual move before the client rect changes. */
    onMove(x, y) {
        if (this.windowFullActive() && this.windowRect) {
            this.windowRect.x = x;
            this.windowRect.y = y;
            this.windowRectDirty = true;
        }
    }

    /** Track a manual resize before the client rect changes. */
    onResize(x, y, width, height) {
        if (this.windowFullActive()) {
            this.windowRect = {x, y, width, height};
            this.windowRectDirty = true;
        }
    }

    /**
     * Remember the last normal rect; it is the window a later fullscreen is
     * pinned to. A dormant CSD frame still tracks it without building a view.
     */
    rememberNormalRect(r, width = Math.max(1, r.width),
        height = Math.max(1, r.height)) {
        const frame = this.frame;
        if (frame.win.is_fullscreen() || frame.win.minimized ||
            isWindowMaximized(frame.win) ||
            frame.win.maximized_horizontally ||
            frame.win.maximized_vertically ||
            isQuarterTiledRect(r, frame._workArea()))
            return;
        this.normalRect = {x: r.x, y: r.y, width, height};
        if (this.enabled)
            this.windowRect = {...this.normalRect};
    }

    destroy() {}
}

/** Full implementation for Shells with a usable Meta.ExternalConstraint. */
class ConstraintFullscreenController extends FullscreenControllerBase {
    constructor(frame) {
        super(frame);
        this._grabBeginId = global.display.connect('grab-op-begin',
            (_display, win, op) => {
                if (win === frame.win)
                    this.onGrabOpBegin(op);
            });
        this._grabEndId = global.display.connect('grab-op-end',
            (_display, win) => {
                if (win === frame.win)
                    this.onGrabOpEnd();
            });
    }

    /**
     * Switch "fullscreen to window" for this window. The client is not
     * unfullscreened: the mode only decides whether the fullscreen rectangle
     * is the monitor or the window. Enabling it while the window is already
     * fullscreen shrinks the window immediately; disabling it expands the
     * fullscreen window to the monitor again.
     */
    setEnabled(enabled) {
        const frame = this.frame;
        if (frame._destroyed || Boolean(enabled) === this.enabled)
            return;
        this.enabled = Boolean(enabled);
        frame._invalidateDecision();
        if (frame._chromeOnly && frame._chromeActive !== this.enabled) {
            frame._chromeActive = this.enabled;
            if (frame._chromeActive)
                frame._activateChromeView();
            if (frame._chromeActive && frame._hoverPollMode() &&
                frame._view?.actor?.visible) {
                frame._hoverController.start();
            } else {
                frame._hoverController.closeOverlayBar(true);
                frame._hoverController.stop();
            }
        }
        if (this.enabled) {
            this.windowRect = {...(this.normalRect ?
                this.normalRect : this.defaultWindowRect())};
            this.windowRectDirty = false;
            this.registerConstraint();
            if (frame.win.is_fullscreen())
                this.applyWindowRect();
        } else {
            this.unregisterConstraint();
        }
        frame._square = frame._squareState();
        frame._stylist.invalidateTitlebar();
        frame._stylist.invalidateShadow();
        frame._lastLayout = null;
        frame.sync();
        frame._applyTitlebarStyle();
        frame._applyFrameStyle();
        frame._layout();
        frame.restack();
        frame._onModeChanged?.();
        debugLog(`[window-tweaks] window-fullscreen ` +
            `${frame.win.get_id()} ${this.enabled ? 'on' : 'off'}`);
    }

    registerConstraint() {
        const frame = this.frame;
        // Defensive: the controller is assembled only on supported Shells, and
        // addExternalConstraint still checks the per-window method exists.
        if (this.constraint || !frame.win)
            return;
        const ConstraintClass = windowFullscreenConstraintClass();
        const constraint = new ConstraintClass(this);
        if (addExternalConstraint(frame.win, constraint))
            this.constraint = constraint;
        else
            debugLog('[window-tweaks] constraint failed');
    }

    unregisterConstraint() {
        const frame = this.frame;
        const constraint = this.constraint;
        if (!constraint)
            return;
        this.constraint = null;
        removeExternalConstraint(frame.win, constraint);
        // Without the constraint, fullscreen owns the monitor again; the next
        // move applies that, so the client is not left at the old window rect.
        if (!frame._destroyed && !frame._closing && frame.win.is_fullscreen())
            this.applyWindowRect();
    }

    /**
     * A top-edge resize of a reserved window must stop where the titlebar
     * reaches the work area. Mutter only knows the client rectangle, so
     * without the constraint it resizes the client under the panel; the frame
     * then has no room above it, switches to the overlay bar and covers the
     * top of the content (a tab bar) until the window is dragged down again.
     */
    onGrabOpBegin(op) {
        const frame = this.frame;
        if (!frame.reserved ||
            frame._overlay || frame._compactMode() ||
            frame._titlebarOverlayActive() || frame._squareState())
            return;
        if (op !== Meta.GrabOp.RESIZING_N &&
            op !== Meta.GrabOp.RESIZING_NW &&
            op !== Meta.GrabOp.RESIZING_NE)
            return;
        this.topResizeActive = true;
        this.topResizeClamped = false;
        this.registerConstraint();
        debugLog(`[window-tweaks] top-resize ` +
            `${frame.win.get_id()} begin`);
    }

    onGrabOpEnd() {
        const frame = this.frame;
        frame._hoverController?.invalidate();
        if (!this.topResizeActive)
            return;
        this.topResizeActive = false;
        this.topResizeClamped = false;
        if (!this.windowFullActive())
            this.unregisterConstraint();
    }

    applyWindowRect() {
        const frame = this.frame;
        const rect = this.windowRect;
        if (!rect || frame._destroyed || frame._closing)
            return;
        frame._invalidateGeometryCache();
        frame.win.move_resize_frame(true, rect.x, rect.y,
            rect.width, rect.height);
        frame._invalidateGeometryCache();
    }

    /**
     * The fullscreen state changed. Entering the state with the mode on
     * needs the window rect the constraint pins; leaving it gives the window
     * back to Mutter, which restores the rect it saved when fullscreen
     * began. A user move or resize during window mode is restored after that.
     */
    onFullscreenChanged() {
        const frame = this.frame;
        if (frame._destroyed)
            return;
        if (frame.win.is_fullscreen()) {
            if (this.enabled && !this.windowRect) {
                this.windowRect = {...(this.normalRect ?
                    this.normalRect : this.defaultWindowRect())};
                this.windowRectDirty = false;
            }
        } else if (this.enabled) {
            const target = this.windowRectDirty && this.windowRect
                ? {...this.windowRect} : null;
            this.windowRect = null;
            this.windowRectDirty = false;
            if (target)
                this.scheduleWindowRestore(target);
        }
        frame.sync();
    }

    scheduleWindowRestore(rect) {
        const frame = this.frame;
        if (this.restoreId)
            GLib.source_remove(this.restoreId);
        this.restoreId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            WINDOW_FULLSCREEN_RESTORE_MS, () => {
                this.restoreId = 0;
                if (frame._destroyed || frame._closing ||
                    frame.win.is_fullscreen() || frame.win.minimized)
                    return GLib.SOURCE_REMOVE;
                this.normalRect = {...rect};
                frame.win.move_resize_frame(true, rect.x, rect.y,
                    rect.width, rect.height);
                return GLib.SOURCE_REMOVE;
            });
    }

    destroy() {
        const frame = this.frame;
        if (this.restoreId) {
            GLib.source_remove(this.restoreId);
            this.restoreId = 0;
        }
        if (this.constraint) {
            removeExternalConstraint(frame.win, this.constraint);
            this.constraint = null;
        }
        if (this._grabBeginId) {
            global.display.disconnect(this._grabBeginId);
            this._grabBeginId = 0;
        }
        if (this._grabEndId) {
            global.display.disconnect(this._grabEndId);
            this._grabEndId = 0;
        }
    }
}

/** No-op variant for Shells without Meta.ExternalConstraintInfo.set_rect. */
class UnsupportedFullscreenController extends FullscreenControllerBase {}

/** Choose the controller implementation once at the composition point. */
export function createFullscreenController(frame) {
    return supportsExternalConstraint
        ? new ConstraintFullscreenController(frame)
        : new UnsupportedFullscreenController(frame);
}
