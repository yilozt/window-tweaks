// Geometry cache, monitor/work-area queries and FrameDecision access for one
// window frame.
//
// Frame supplies a plain state snapshot callback; this module owns the
// per-pass caches, the last spatial decision and the monitor geometry read.
// Pointer polling and layout passes share one synchronous cache round, so a
// frame never asks Mutter for the same rect, work area or decision twice.

import {computeFrameDecision, tileResizeEdges} from '../core/geometry.js';

export class FrameLayout {
    /**
     * @param {object} options
     * @param {object} options.win Meta.Window
     * @param {(extra?: object) => object} options.getState plain state provider
     */
    constructor({win, getState}) {
        this.win = win;
        this._getState = getState ?? (() => ({}));
        this._cache = null;
        this._cachedDecision = null;
        this._layoutRect = null;
    }

    /** Whether a synchronous layout pass cache is active. */
    hasCache() {
        return this._cache !== null;
    }

    /** Run one synchronous state/layout pass with a shared geometry cache. */
    withCache(fn) {
        if (this._cache)
            return fn();
        this._cache = {
            rect: null,
            bufferRect: null,
            monitor: undefined,
            scale: null,
            workAreas: new Map(),
            monitorAt: new Map(),
            decision: null,
        };
        try {
            return fn();
        } finally {
            this._cache = null;
        }
    }

    /** The window rect moved/resized or a monitor changed. */
    invalidateCache() {
        this._cachedDecision = null;
        const cache = this._cache;
        if (!cache)
            return;
        cache.rect = null;
        cache.bufferRect = null;
        cache.monitor = undefined;
        cache.scale = null;
        cache.workAreas.clear();
        cache.monitorAt.clear();
        cache.decision = null;
    }

    /** Only a decision input (overlay, square, scale, mode) changed. */
    invalidateDecision() {
        if (this._cache)
            this._cache.decision = null;
        this._cachedDecision = null;
    }

    /** Store the rectangle committed by the last layout pass. */
    setLayoutRect(rect) {
        this._layoutRect = rect;
    }

    frameRect() {
        const cache = this._cache;
        if (!cache)
            return this.win.get_frame_rect();
        if (!cache.rect)
            cache.rect = this.win.get_frame_rect();
        return cache.rect;
    }

    /**
     * The frame rectangle as of the last layout. Pointer polling uses this
     * snapshot; only a frame that has never laid out falls back to Mutter.
     */
    cachedFrameRect() {
        if (this._layoutRect)
            return this._layoutRect;
        const cache = this._cache;
        if (cache?.rect)
            return cache.rect;
        return this.win.get_frame_rect();
    }

    bufferRect() {
        const cache = this._cache;
        if (!cache)
            return this.win.get_buffer_rect();
        if (!cache.bufferRect)
            cache.bufferRect = this.win.get_buffer_rect();
        return cache.bufferRect;
    }

    /** Current spatial decision without recomputing it on every pointer tick. */
    currentDecision() {
        return this._cachedDecision ?? this.decision(true);
    }

    /**
     * The FrameDecision for the current state. Inside a cache round the full
     * spatial decision is computed once and shared by every helper (the
     * non-spatial fields are identical). Outside a round a caller that only
     * needs spatial-independent flags keeps the cheap snapshot without
     * touching the work area.
     */
    decision(spatial = false) {
        const cache = this._cache;
        if (cache) {
            if (!cache.decision) {
                cache.decision = computeFrameDecision(
                    this._spatialState());
                this._cachedDecision = cache.decision;
            }
            return cache.decision;
        }
        const decision = computeFrameDecision(spatial
            ? this._spatialState()
            : this._getState());
        if (spatial)
            this._cachedDecision = decision;
        return decision;
    }

    _spatialState() {
        return this._getState({
            rect: this.frameRect(),
            workArea: this.workArea(),
        });
    }

    flatTitlebar() {
        return this.decision().flatTitlebar;
    }

    squareState() {
        return this.decision(true).square;
    }

    resizeEdges() {
        const decision = this.decision(true);
        if (decision.tileState !== 'none')
            return {left: false, right: false, top: false, bottom: false};
        return tileResizeEdges(decision.halfAnchor);
    }

    tileState() {
        return this.decision(true).tileState;
    }

    sideTiled() {
        return this.decision(true).sideTiled;
    }

    titlebarHidden() {
        return this.decision(true).titlebarHidden;
    }

    tiledTitlebarOverride() {
        return this.decision().tiledTitlebarOverride;
    }

    tiledReserveStrip() {
        return this.decision(true).reserveStripForTiled;
    }

    flushBottom() {
        return this.decision(true).flushBottom;
    }

    barAbove() {
        return this.decision().barAbove;
    }

    titlebarOverlayActive() {
        return this.decision().titlebarOverlayActive;
    }

    floatingBar() {
        return this.decision().floatingBar;
    }

    compactMode() {
        return this.decision().compactMode;
    }

    hoverPollMode() {
        return this.decision().hoverPollMode;
    }

    overlayMode() {
        return this.decision(true).overlayMode;
    }

    // A window keeps its old monitor number for a moment when a monitor is
    // unplugged, until Mutter moves it onto one that is left. Asking Mutter
    // for the scale or the work area of that stale index trips its own
    // assertions, so clamp it to a monitor that exists.
    monitor() {
        const cache = this._cache;
        if (cache && cache.monitor !== undefined)
            return cache.monitor;
        const count = global.display.get_n_monitors();
        let result = -1;
        if (count > 0) {
            const monitor = this.win.get_monitor();
            result = monitor >= 0 && monitor < count
                ? monitor
                : Math.min(Math.max(monitor, 0), count - 1);
        }
        if (cache)
            cache.monitor = result;
        return result;
    }

    workArea(monitor) {
        const target = monitor === undefined ? this.monitor() : monitor;
        const count = global.display.get_n_monitors();
        if (target < 0 || count <= 0)
            return null;
        // Query the display, not the window: the window-based work area getter
        // walks the window's workspace list, which Mutter has already torn
        // down when a closing window emits its last state signals.
        const index = Math.min(target, count - 1);
        const cache = this._cache;
        if (cache) {
            if (cache.workAreas.has(index))
                return cache.workAreas.get(index);
            const area = global.workspace_manager
                .get_active_workspace()
                .get_work_area_for_monitor(index);
            cache.workAreas.set(index, area);
            return area;
        }
        return global.workspace_manager.get_active_workspace()
            .get_work_area_for_monitor(index);
    }

    /** The work area for the monitor containing the middle of a rect. */
    workAreaForRect(rect) {
        const monitor = this.monitorAt(
            rect.x + Math.round(rect.width / 2),
            rect.y + Math.round(rect.height / 2));
        return monitor === null ? this.workArea() : this.workArea(monitor);
    }

    /** The full monitor rectangle for the fullscreen handle. */
    monitorRect(monitor = this.monitor()) {
        const count = global.display.get_n_monitors();
        if (monitor < 0 || count <= 0)
            return null;
        try {
            return global.display.get_monitor_geometry(
                Math.min(monitor, count - 1));
        } catch (_e) {
            return null;
        }
    }

    monitorScale() {
        const cache = this._cache;
        if (cache && cache.scale !== null)
            return cache.scale;
        const monitor = this.monitor();
        let scale = 1;
        if (monitor >= 0) {
            try {
                scale = Math.max(1,
                    global.display.get_monitor_scale(monitor));
            } catch (_e) {
                scale = 1;
            }
        }
        if (cache)
            cache.scale = scale;
        return scale;
    }

    monitorAt(x, y) {
        const cache = this._cache;
        const key = cache ? `${x},${y}` : null;
        if (cache && cache.monitorAt.has(key))
            return cache.monitorAt.get(key);
        let result = null;
        for (let i = 0; i < global.display.get_n_monitors(); i++) {
            const g = global.display.get_monitor_geometry(i);
            if (x >= g.x && x < g.x + g.width &&
                y >= g.y && y < g.y + g.height) {
                result = i;
                break;
            }
        }
        if (cache)
            cache.monitorAt.set(key, result);
        return result;
    }
}
