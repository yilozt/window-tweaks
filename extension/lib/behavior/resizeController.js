// Resize handles and window resize grabs for one frame.
//
// Lays out the frame's edge handles from the view they were built in and
// starts either Mutter's own resize grab or, in fullscreen-to-window mode,
// the controller's own pointer-tracked resize so the external constraint
// cannot replace the grabbed size with the monitor.

import {beginGrabOp} from '../compat/shell.js';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';

// Resize grip sizes in logical pixels. The grip extends into the shadow outside
// the frame so it does not swallow content clicks, while the band from the
// layer's outer edge still leaves a comfortable 6 px inside along every edge
// (16 px at the corners) when the shadow is available.
const GRIP_EDGE = 14;
const GRIP_CORNER = 24;
const GRIP_OUTSET = 8;

/** Whether a handle may resize with the given allowed edges. */
function edgeAllowed(kind, edges) {
    if (!edges)
        return true;
    switch (kind) {
    case 'n': return Boolean(edges.top);
    case 's': return Boolean(edges.bottom);
    case 'w': return Boolean(edges.left);
    case 'e': return Boolean(edges.right);
    case 'nw': return Boolean(edges.top && edges.left);
    case 'ne': return Boolean(edges.top && edges.right);
    case 'sw': return Boolean(edges.bottom && edges.left);
    case 'se': return Boolean(edges.bottom && edges.right);
    default: return true;
    }
}

export class ResizeController {
    /**
     * @param {object} options
     * @param {Meta.Window} options.win the decorated window
     * @param {boolean} [options.constraintSupported=true] whether the Shell
     *   has a usable Meta.ExternalConstraint for clamping top-edge resizes
     * @param {() => object} options.getView live FrameView getter
     * @param {() => boolean} options.isDestroyed whether the frame is gone
     * @param {() => boolean} options.isWindowFullActive fullscreen-to-window
     * @param {() => ?object} options.getWindowRect pinned window rect
     * @param {() => number} options.getScale monitor scale getter
     * @param {() => boolean} options.isCompactMode compact strip mode
     * @param {() => boolean} options.isOverlay overlay geometry flag
     * @param {() => boolean} options.isTitlebarOverlayActive overlay titlebar
     * @param {() => number} options.getHeight titlebar height getter
     * @param {() => number} options.getBorderWidth border width getter
     * @param {() => number} [options.getTopBarClearance] stage pixels at the
     *   top of the frame that an interactive bar occupies, so resize grips
     *   stay out of it
     * @param {(x: number, y: number, w: number, h: number) => void}
     *   options.resizeFrame resize hook
     * @param {() => ?object} options.resizeEdges allowed edges, or null for all
     * @param {(rect: object) => ?object} options.workAreaForRect work area
     * @param {() => {width: number, height: number}} options.getMinSize
     *   minimum window size in stage pixels
     */
    constructor(options = {}) {
        this._win = options.win;
        this._constraintSupported = options.constraintSupported ?? true;
        this._getView = options.getView ?? (() => null);
        this._isDestroyed = options.isDestroyed ?? (() => false);
        this._isWindowFullActive =
            options.isWindowFullActive ?? (() => false);
        this._getWindowRect = options.getWindowRect ?? (() => null);
        this._getScale = options.getScale ?? (() => 1);
        this._isCompactMode = options.isCompactMode ?? (() => false);
        this._isOverlay = options.isOverlay ?? (() => false);
        this._isTitlebarOverlayActive =
            options.isTitlebarOverlayActive ?? (() => false);
        this._getHeight = options.getHeight ?? (() => 0);
        this._getBorderWidth = options.getBorderWidth ?? (() => 1);
        this._getTopBarClearance =
            options.getTopBarClearance ?? (() => 0);
        this._resizeFrame = options.resizeFrame ?? (() => {});
        this._resizeEdges = options.resizeEdges ?? (() => null);
        this._workAreaForRect = options.workAreaForRect ?? (() => null);
        this._getMinSize = options.getMinSize ??
            (() => ({width: 200, height: 120}));
        this._resizeDrag = null;
        this._resizeGrab = null;
        this._resizeMotionId = 0;
        this._resizeReleaseId = 0;
    }

    /** A press on one of the edge handles. */
    onResizePress(op, event, handle) {
        if (this._isWindowFullActive() ||
            (!this._constraintSupported && this._needsTopResizeGuard(op)))
            this._startWindowResize(op, event, handle);
        else
            this._beginResize(op, event);
    }

    /**
     * Shells without a usable Meta.ExternalConstraint rectangle setter (46-50)
     * cannot clamp a Mutter top-edge resize above the reserved titlebar, so
     * track the top edge from the handle itself instead.
     */
    _needsTopResizeGuard(op) {
        if (this._isOverlay() || this._isCompactMode() ||
            this._isTitlebarOverlayActive())
            return false;
        return op === Meta.GrabOp.RESIZING_N ||
            op === Meta.GrabOp.RESIZING_NW ||
            op === Meta.GrabOp.RESIZING_NE;
    }

    _beginResize(op, event) {
        beginGrabOp(this._win, op, event);
    }

    /**
     * Resize a window that is fullscreen into its own rect. Mutter's resize
     * grab cannot be used: the fullscreen constraint would replace the
     * grabbed size with the monitor before the external constraint runs.
     * The controller tracks the pointer itself and moves the window, exactly
     * as the titlebar drag does.
     */
    _startWindowResize(op, event, handle) {
        const fullWindow = this._isWindowFullActive();
        const windowRect = fullWindow
            ? this._getWindowRect() : this._win.get_frame_rect();
        if (!windowRect || this._resizeDrag)
            return;
        const [x, y] = event.get_coords();
        const reserveTop = !fullWindow && !this._isOverlay() &&
            !this._isCompactMode() && !this._isTitlebarOverlayActive();
        this._resizeDrag = {op, x, y, handle, reserveTop,
            rect: {
                x: windowRect.x,
                y: windowRect.y,
                width: windowRect.width,
                height: windowRect.height,
            }};
        this._resizeGrab = null;
        try {
            this._resizeGrab = global.stage.grab(handle);
        } catch (_e) {
            this._resizeGrab = null;
        }
        if (!this._resizeGrab) {
            this._resizeDrag = null;
            return;
        }
        this._resizeMotionId = handle.connect('motion-event',
            (_actor, motion) => this._onWindowResizeMotion(motion));
        this._resizeReleaseId = handle.connect('button-release-event',
            () => this.endWindowResize());
    }

    _onWindowResizeMotion(event) {
        const drag = this._resizeDrag;
        if (!drag || this._isDestroyed())
            return Clutter.EVENT_PROPAGATE;
        const [px, py] = event.get_coords();
        const dx = Math.round(px - drag.x);
        const dy = Math.round(py - drag.y);
        const op = drag.op;
        const west = op === Meta.GrabOp.RESIZING_W ||
            op === Meta.GrabOp.RESIZING_NW || op === Meta.GrabOp.RESIZING_SW;
        const east = op === Meta.GrabOp.RESIZING_E ||
            op === Meta.GrabOp.RESIZING_NE || op === Meta.GrabOp.RESIZING_SE;
        const north = op === Meta.GrabOp.RESIZING_N ||
            op === Meta.GrabOp.RESIZING_NW || op === Meta.GrabOp.RESIZING_NE;
        const south = op === Meta.GrabOp.RESIZING_S ||
            op === Meta.GrabOp.RESIZING_SW || op === Meta.GrabOp.RESIZING_SE;
        const {width: minWidth, height: minHeight} = this._getMinSize();
        const start = drag.rect;
        let x = start.x;
        let y = start.y;
        let width = start.width;
        let height = start.height;
        if (west) {
            const left = Math.min(start.x + dx,
                start.x + start.width - minWidth);
            width = start.width + (start.x - left);
            x = left;
        } else if (east) {
            width = Math.max(minWidth, start.width + dx);
        }
        if (north) {
            const top = Math.min(start.y + dy,
                start.y + start.height - minHeight);
            height = start.height + (start.y - top);
            y = top;
        } else if (south) {
            height = Math.max(minHeight, start.height + dy);
        }
        // Keep the grown window inside the monitor it is resized on without
        // moving the edge the pointer is not dragging.
        const area = this._workAreaForRect({x, y, width, height});
        if (area) {
            const minY = area.y + (drag.reserveTop ? this._getHeight() : 0);
            if (x < area.x) {
                width += x - area.x;
                x = area.x;
            }
            if (y < minY) {
                height += y - minY;
                y = minY;
            }
            width = Math.min(width, area.x + area.width - x);
            height = Math.min(height, area.y + area.height - y);
        }
        this._resizeFrame(x, y, Math.max(minWidth, width),
            Math.max(minHeight, height));
        return Clutter.EVENT_STOP;
    }

    /** Release the custom resize grab and its pointer handlers. */
    endWindowResize() {
        const drag = this._resizeDrag;
        if (!drag)
            return;
        this._resizeDrag = null;
        if (this._resizeMotionId) {
            drag.handle?.disconnect(this._resizeMotionId);
            this._resizeMotionId = 0;
        }
        if (this._resizeReleaseId) {
            drag.handle?.disconnect(this._resizeReleaseId);
            this._resizeReleaseId = 0;
        }
        this._resizeGrab?.dismiss();
        this._resizeGrab = null;
    }

    /** Position the edge handles around the decorated frame rectangle. */
    layout() {
        const view = this._getView();
        const layer = view?.resizeLayer;
        if (!layer || this._isDestroyed())
            return;
        const r = this._win.get_frame_rect();
        const border = this._isCompactMode() ? this._getBorderWidth() : 0;
        const floating = this._isOverlay() || this._isTitlebarOverlayActive();
        const barHeight = this._getHeight();
        const scale = this._getScale();
        const top = floating
            ? r.y
            : (this._isCompactMode() ? r.y - border : r.y - barHeight);
        const height = floating
            ? r.height
            : (this._isCompactMode() ? r.height + 2 * border
                : r.height + barHeight);
        const x0 = r.x - border;
        const width = Math.max(1, r.width + 2 * border);
        const edge = Math.max(2, Math.round(GRIP_EDGE * scale));
        const corner = Math.max(3, Math.round(GRIP_CORNER * scale));
        const outset = Math.max(1, Math.round(GRIP_OUTSET * scale));
        // Let the layer grow into the shadow, but never over the panel or a
        // dock: clamping keeps the invisible strips from stealing clicks
        // outside the work area.
        const area = this._workAreaForRect({x: x0, y: top, width, height});
        let growLeft = outset;
        let growTop = outset;
        let growRight = outset;
        let growBottom = outset;
        if (area) {
            growLeft = Math.min(growLeft, Math.max(0, x0 - area.x));
            growTop = Math.min(growTop, Math.max(0, top - area.y));
            growRight = Math.min(growRight,
                Math.max(0, area.x + area.width - (x0 + width)));
            growBottom = Math.min(growBottom,
                Math.max(0, area.y + area.height - (top + height)));
        }
        const layerWidth = width + growLeft + growRight;
        const layerHeight = height + growTop + growBottom;
        layer.set_position(x0 - growLeft, top - growTop);
        layer.set_size(layerWidth, layerHeight);
        const rects = {
            nw: [0, 0, corner, corner],
            n: [corner, 0, Math.max(1, layerWidth - 2 * corner), edge],
            ne: [layerWidth - corner, 0, corner, corner],
            w: [0, corner, edge,
                Math.max(1, layerHeight - 2 * corner)],
            e: [layerWidth - edge, corner, edge,
                Math.max(1, layerHeight - 2 * corner)],
            sw: [0, layerHeight - corner, corner, corner],
            s: [corner, layerHeight - edge,
                Math.max(1, layerWidth - 2 * corner), edge],
            se: [layerWidth - corner, layerHeight - corner, corner, corner],
        };
        const clearance = floating
            ? Math.max(0, Math.round(this._getTopBarClearance())) : 0;
        if (clearance > 0) {
            // The open bar (or its closing slide) owns the top band. Keep top
            // grips in the shadow above the frame and start the side grips
            // below the bar, otherwise a press on the revealed bar resizes
            // the window instead of dragging it.
            const topGrip = Math.max(0, growTop);
            const sideTop = Math.max(corner, growTop + clearance);
            for (const kind of ['nw', 'n', 'ne'])
                rects[kind][3] = topGrip;
            for (const kind of ['w', 'e']) {
                rects[kind][1] = sideTop;
                rects[kind][3] = Math.max(0,
                    layerHeight - sideTop - corner);
            }
        }
        const edges = this._resizeEdges();
        for (const [kind, handle] of view.resizeHandles) {
            const [x, y, w, h] = rects[kind];
            handle.set_position(x, y);
            handle.set_size(Math.max(1, w), Math.max(1, h));
            // A native half tile is anchored on three sides: hide the handles
            // that would break that anchor instead of letting the resize move
            // it.
            handle.visible = edgeAllowed(kind, edges) && w > 0 && h > 0;
        }
    }

    /** Release any active resize grab. */
    destroy() {
        this.endWindowResize();
    }
}
