// Per-frame tile state and geometry controller.
//
// Managed SSD frames own four tile states (none, maximized, left, right).
// Mutter never keeps its maximize/tile flags for these windows: the controller
// captures the floating client rect, clears native flags, applies the tile
// client rectangle inside the work area, and normalizes native requests back
// into owned state. Geometry is suspended while fullscreen or minimized while
// the state is retained for the return. A window first managed while already
// maximized/tiled has no public pre-tile rect; `_fallbackFloatingRect()`
// supplies the documented centered 70% restore fallback.

import GLib from 'gi://GLib';

import {debugLog} from '../infra/log.js';
import {
    clearMaximizeFlags,
    isWindowMaximized,
    maximizeWindow,
    unmaximizeWindow,
    windowMaximizeFlags,
} from '../compat/window.js';
import {
    computeTileClientRect,
    computeTileTarget,
    deriveTileState,
    normalizeTileState,
} from '../core/tileGeometry.js';

const MAX_GEOMETRY_RETRIES = 3;
const NATIVE_NORMALIZE_RETRY_MS = 16;
const NATIVE_NORMALIZE_DEADLINE_US = 400 * 1000;

function rectEquals(a, b) {
    if (!a || !b)
        return false;
    return Math.round(a.x) === Math.round(b.x) &&
        Math.round(a.y) === Math.round(b.y) &&
        Math.round(a.width) === Math.round(b.width) &&
        Math.round(a.height) === Math.round(b.height);
}

function rectCopy(rect) {
    return {x: rect.x, y: rect.y, width: rect.width, height: rect.height};
}

export class TileController {
    /**
     * @param {object} options
     * @param {Meta.Window} options.win decorated window
     * @param {boolean} [options.managed] whether extension owns tile state
     * @param {() => boolean} options.isDestroyed frame destroyed getter
     * @param {() => boolean} [options.isClosing] frame closing getter
     * @param {() => boolean} [options.isDialog] dialog getter
     * @param {() => ?object} options.getWorkArea window monitor work area
     * @param {(rect: object) => ?object} options.workAreaForRect work area
     * @param {() => boolean} options.getReserveStrip current mode reserves
     * @param {() => boolean} [options.getTiledReserveStrip] tiled reserve
     * @param {() => boolean} [options.getReserved] floating strip is reserved
     * @param {() => number} options.getBarHeight titlebar height
     * @param {() => boolean} [options.getWindowFullActive] window-full flag
     * @param {() => void} [options.invalidateGeometry] drop geometry caches
     * @param {() => void} [options.onChanged] state/geometry changed hook
     */
    constructor(options = {}) {
        this._win = options.win ?? null;
        this._managed = Boolean(options.managed);
        this._isDestroyed = options.isDestroyed ?? (() => false);
        this._isClosing = options.isClosing ?? (() => false);
        this._isDialog = options.isDialog ?? (() => false);
        this._getWorkArea = options.getWorkArea ?? (() => null);
        this._workAreaForRect = options.workAreaForRect ?? (() => null);
        this._getReserveStrip = options.getReserveStrip ?? (() => false);
        this._getTiledReserveStrip =
            options.getTiledReserveStrip ?? this._getReserveStrip;
        this._getReserved = options.getReserved ?? (() => false);
        this._getBarHeight = options.getBarHeight ?? (() => 0);
        this._getWindowFullActive =
            options.getWindowFullActive ?? (() => false);
        this._invalidateGeometry = options.invalidateGeometry ?? (() => {});
        this._onChanged = options.onChanged ?? (() => {});
        this._state = 'none';
        this._floatingRect = null;
        this._target = null;
        this._appliedKey = null;
        this._restorePending = false;
        this._applying = false;
        this._guard = false;
        this._notifying = false;
        this._driftKey = null;
        this._driftRetries = 0;
        this._constraintKey = null;
        this._constraintActual = null;
        this._verifyId = 0;
        this._deferId = 0;
        this._captureId = 0;
        this._deferring = false;
        this._deferDeadline = 0;
        this._destroyed = false;
        this._signals = [];
        this._connect();
    }

    get managed() {
        return this._managed;
    }

    get state() {
        return this._state;
    }

    get target() {
        if (!this._managed || this._destroyed || this._state === 'none')
            return null;
        const area = this._currentWorkArea();
        const target = computeTileTarget(this._state, area);
        if (target)
            this._target = target;
        return this._target ? {...this._target} : null;
    }

    get suspended() {
        return this._isSuspended();
    }

    /** Connect to native maximize/tile and geometry signals. */
    _connect() {
        if (!this._managed || !this._win)
            return;
        const connect = (signal, handler) => {
            try {
                const id = this._win.connect(signal, () => {
                    if (!this._destroyed)
                        handler();
                });
                this._signals.push([this._win, id]);
            } catch (_e) {
                // A torn-down window refuses new connections.
            }
        };
        connect('notify::maximized-horizontally',
            () => this._onNativeFlagSignal());
        connect('notify::maximized-vertically',
            () => this._onNativeFlagSignal());
        connect('position-changed', () => this._onGeometrySignal());
        connect('size-changed', () => this._onGeometrySignal());
    }

    _hasNativeFlags() {
        return windowMaximizeFlags(this._win).any;
    }

    _clearNativeFlags() {
        if (!this._managed || !this._win || !this._hasNativeFlags())
            return false;
        this._guard = true;
        try {
            return clearMaximizeFlags(this._win);
        } finally {
            this._guard = false;
        }
    }

    _isSuspended() {
        if (!this._win)
            return true;
        try {
            if (this._win.minimized || this._win.is_fullscreen?.())
                return true;
        } catch (_e) {
            // A closing window can refuse state queries.
        }
        return Boolean(this._getWindowFullActive?.());
    }

    _currentWorkArea() {
        try {
            const area = this._getWorkArea?.() ?? null;
            if (area && Number(area.width) > 0 && Number(area.height) > 0)
                return area;
        } catch (_e) {
            // Fall back to the monitor under the client rectangle.
        }
        try {
            return this._workAreaForRect?.(this._win.get_frame_rect()) ?? null;
        } catch (_e) {
            return null;
        }
    }

    _currentRect() {
        try {
            return this._win?.get_frame_rect?.() ?? null;
        } catch (_e) {
            return null;
        }
    }

    _captureFloatingRect(rect = null, {ignoreFlags = false} = {}) {
        if (!this._managed || this._state !== 'none' || !this._win)
            return false;
        if (!ignoreFlags &&
            (this._isSuspended() || this._hasNativeFlags()))
            return false;
        const current = rect ?? this._currentRect();
        if (!current ||
            !(current.width > 0 && current.height > 0))
            return false;
        this._floatingRect = rectCopy(current);
        return true;
    }

    /** Refresh the floating rect after Frame's initial reservation move. */
    captureFloatingRect() {
        return this._captureFloatingRect();
    }

    _looksLikeTileRect(rect, area) {
        if (!rect || !area)
            return false;
        const barHeight = this._getBarHeight();
        const reserveStrip = this._getTiledReserveStrip();
        for (const state of ['maximized', 'left', 'right']) {
            const target = computeTileTarget(state, area);
            if (target && rectEquals(rect, target))
                return true;
            const client = computeTileClientRect(state, area, {
                barHeight,
                reserveStrip,
            });
            if (client && rectEquals(rect, client))
                return true;
        }
        return false;
    }

    _resetDrift() {
        this._driftKey = null;
        this._driftRetries = 0;
        this._constraintKey = null;
        this._constraintActual = null;
    }

    /**
     * Bounded reapply when the actual rect drifts from the tile target. After
     * three failed attempts the actual rect is accepted as a client
     * constraint so min/max rejections cannot cause a geometry loop.
     */
    _reapplyDrift(key, desired, actual) {
        if (!actual)
            return false;
        if (this._constraintKey === key) {
            if (rectEquals(actual, this._constraintActual))
                return false;
            this._constraintKey = null;
            this._constraintActual = null;
        }
        if (this._driftKey !== key) {
            this._driftKey = key;
            this._driftRetries = 0;
        }
        if (this._driftRetries >= MAX_GEOMETRY_RETRIES) {
            this._constraintKey = key;
            this._constraintActual = rectCopy(actual);
            this._driftKey = null;
            this._driftRetries = 0;
            debugLog(`[window-tweaks] tile constrained ` +
                `${this._win?.get_id?.() ?? 0} ${this._state} ` +
                `actual=${Math.round(actual.x)},${Math.round(actual.y)} ` +
                `${Math.round(actual.width)}x${Math.round(actual.height)}`);
            return false;
        }
        this._driftRetries++;
        const moved = this._moveResize(desired);
        if (moved) {
            const after = this._currentRect();
            if (after && rectEquals(after, desired)) {
                this._driftKey = null;
                this._driftRetries = 0;
            }
        }
        return moved;
    }

    /**
     * Explicit restore fallback for a window first managed while already
     * maximized/tiled. Mutter exposes no public pre-maximize rect (`saved_rect`
     * is window-private), and Frame._start never observed a floating rect, so
     * use a centered 70% work-area rect. `_clampedFloatingRect()` then applies
     * the active chrome mode's reserved-strip inset and work-area clamp.
     */
    _fallbackFloatingRect(area) {
        const width = Math.max(1, Math.round(area.width * 0.7));
        const height = Math.max(1, Math.round(area.height * 0.7));
        return {
            x: area.x + Math.round((area.width - width) / 2),
            y: area.y + Math.round((area.height - height) / 2),
            width,
            height,
        };
    }

    _clampedFloatingRect(area) {
        if (!area || !(area.width > 0 && area.height > 0))
            return null;
        const base = this._floatingRect ?? this._fallbackFloatingRect(area);
        const reserve = Boolean(this._getReserveStrip());
        const bar = reserve
            ? Math.max(0, Number(this._getBarHeight()) || 0) : 0;
        const reserved = reserve && Boolean(this._getReserved());
        const width = Math.min(Math.max(1, Math.round(base.width)),
            Math.round(area.width));
        const maxHeight = Math.max(1,
            Math.round(area.height) - bar);
        const height = Math.min(Math.max(1, Math.round(base.height)),
            maxHeight);
        const minX = area.x;
        const maxX = area.x + area.width - width;
        const minY = area.y + (reserved ? bar : 0);
        // Without the reserved flag the strip has not been moved into place
        // yet; leave `bar` of slack at the bottom so FrameReservation.reserve()
        // can shift the client down by one bar and still keep its frame inside
        // the work area. Once reserved, the client already sits below the bar.
        const maxY = reserved
            ? area.y + area.height - height
            : area.y + area.height - bar - height;
        return {
            x: Math.min(Math.max(Math.round(base.x), minX),
                Math.max(minX, maxX)),
            y: Math.min(Math.max(Math.round(base.y), minY),
                Math.max(minY, maxY)),
            width,
            height,
        };
    }

    _rectKey(state, area, rect) {
        return `${state}:${Math.round(rect.x)},${Math.round(rect.y)},` +
            `${Math.round(rect.width)},${Math.round(rect.height)}:` +
            `${Math.round(area.x)},${Math.round(area.y)},` +
            `${Math.round(area.width)},${Math.round(area.height)}`;
    }

    _moveResize(rect, {force = false} = {}) {
        if (!this._win || !rect)
            return false;
        if (!force && this._isSuspended())
            return false;
        const x = Math.round(rect.x);
        const y = Math.round(rect.y);
        const width = Math.max(1, Math.round(rect.width));
        const height = Math.max(1, Math.round(rect.height));
        this._applying = true;
        try {
            this._invalidateGeometry();
            // Programmatic placement: `user_op` makes Mutter's size-hint
            // constraints resize with user-drag gravity, which discards the
            // requested tile origin whenever a client minimum size clamps.
            this._win.move_resize_frame(false, x, y, width, height);
            this._invalidateGeometry();
            return true;
        } catch (e) {
            debugLog(`[window-tweaks] tile move failed: ${e}`);
            return false;
        } finally {
            this._applying = false;
        }
    }

    _notifyChanged() {
        if (this._destroyed || this._isDestroyed())
            return;
        const previous = this._notifying;
        this._notifying = true;
        try {
            this._onChanged();
        } catch (e) {
            debugLog(`[window-tweaks] tile change hook failed: ${e}`);
        } finally {
            this._notifying = previous;
        }
    }

    /**
     * Apply the client rectangle for the active state. A native flag missed
     * while guarded/applying is derived before clearing; only flags first
     * normalized by `_normalizeNative` (or known owned) reach the clear.
     */
    _applyStateGeometry({force = false, allowDrift = false,
        normalized = false} = {}) {
        if (!this._managed || this._state === 'none')
            return false;
        if (!normalized && this._hasNativeFlags())
            return this._normalizeNative({notify: false, verify: false,
                allowDefer: true});
        this._clearNativeFlags();
        const area = this._currentWorkArea();
        if (!area)
            return false;
        const target = computeTileTarget(this._state, area);
        this._target = target;
        if (!target)
            return false;
        if (this._isSuspended()) {
            this._appliedKey = null;
            this._resetDrift();
            return false;
        }
        const rect = computeTileClientRect(this._state, area, {
            barHeight: this._getBarHeight(),
            reserveStrip: this._getTiledReserveStrip(),
        });
        if (!rect)
            return false;
        const key = this._rectKey(this._state, area, rect);
        const actual = this._currentRect();
        if (!force && key === this._appliedKey) {
            if (!actual)
                return false;
            if (rectEquals(actual, rect)) {
                this._resetDrift();
                return false;
            }
            if (!allowDrift)
                return false;
            return this._reapplyDrift(key, rect, actual);
        }
        this._appliedKey = key;
        this._resetDrift();
        const moved = this._moveResize(rect);
        if (moved) {
            const after = this._currentRect();
            if (after && rectEquals(after, rect))
                this._resetDrift();
        }
        return moved;
    }

    _restoreFloatingGeometry({force = false, normalized = false} = {}) {
        if (!normalized && this._hasNativeFlags()) {
            this._normalizeNative({notify: false, verify: false,
                allowDefer: true});
            return false;
        }
        this._clearNativeFlags();
        if (!force && this._isSuspended()) {
            this._restorePending = true;
            return false;
        }
        const area = this._currentWorkArea();
        if (!area)
            return false;
        const rect = this._clampedFloatingRect(area);
        if (!rect)
            return false;
        const moved = this._moveResize(rect, {force});
        if (moved) {
            this._floatingRect = {...rect};
            this._appliedKey = null;
            this._restorePending = false;
            this._resetDrift();
        }
        return moved;
    }

    /**
     * Normalize a native maximize/tile request into owned tile state. Flags
     * are cleared under the guard before the owned geometry is applied. While
     * Mutter has not yet landed the destination rect (a half tile starts with
     * only the vertical flag and a floating rect; a two-axis maximize can
     * notify flags before its rect catches up), keep the flags and retry on a
     * bounded deadline before restoring the captured floating rect.
     */
    _normalizeNative({notify = true, verify = true, allowDefer = false} = {}) {
        if (!this._managed || !this._win || this._destroyed)
            return false;
        const flags = windowMaximizeFlags(this._win);
        if (!flags.any) {
            this._clearDeferredNormalize();
            return false;
        }
        const rect = this._currentRect();
        const area = (rect
            ? this._workAreaForRect?.(rect) : null) ?? this._currentWorkArea();
        const derived = deriveTileState({
            maximizedHorizontally: flags.horizontal,
            maximizedVertically: flags.vertical,
            rect,
            workArea: area,
        });
        const requested = this._isDialog?.() ? 'none' : derived;
        const previous = this._state;
        if (previous === 'none' && rect && !this._isSuspended() &&
            !this._looksLikeTileRect(rect, area) &&
            (!this._floatingRect || !this._deferring))
            this._captureFloatingRect(rect, {ignoreFlags: true});
        const rectLagging = derived === 'maximized' &&
            !this._looksLikeTileRect(rect, area);
        const halfFlagLagging = Boolean(flags.horizontal &&
            flags.vertical) &&
            (previous === 'left' || previous === 'right') &&
            derived === previous &&
            Boolean(rect && this._looksLikeTileRect(rect, area));
        if (allowDefer && (derived === 'none' || rectLagging ||
            halfFlagLagging)) {
            // A native tile moves the rectangle after setting its flag, a
            // two-axis maximize may notify one property at a time, and its
            // rect can trail the flags. Retain flags until the rect arrives or
            // the bounded deadline expires.
            if (!this._deferring) {
                this._deferring = true;
                this._deferDeadline = GLib.get_monotonic_time() +
                    NATIVE_NORMALIZE_DEADLINE_US;
            }
            this._scheduleDeferredNormalize();
            return false;
        }
        this._clearDeferredNormalize();
        this._clearNativeFlags();
        let moved = false;
        if (requested === 'none') {
            this._state = 'none';
            this._target = null;
            this._appliedKey = null;
            this._resetDrift();
            moved = this._restoreFloatingGeometry({normalized: true});
        } else {
            this._state = requested;
            this._appliedKey = null;
            this._resetDrift();
            moved = this._applyStateGeometry({force: true, normalized: true});
        }
        debugLog(`[window-tweaks] native-tile ${this._win.get_id()} ` +
            `${flags.horizontal ? 'h' : '-'}${flags.vertical ? 'v' : '-'} ` +
            `-> ${this._state}`);
        if (notify && (moved || previous !== this._state ||
            this._state !== 'none'))
            this._notifyChanged();
        if (verify)
            this._scheduleVerify();
        return true;
    }

    /** One idle pass over the owned geometry after an external request. */
    _scheduleVerify() {
        if (this._verifyId || this._destroyed || !this._managed)
            return;
        this._verifyId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._verifyId = 0;
            if (this._destroyed || !this._managed ||
                this._guard || this._applying)
                return GLib.SOURCE_REMOVE;
            if (this._hasNativeFlags()) {
                this._normalizeNative({notify: true, verify: false,
                    allowDefer: true});
                return GLib.SOURCE_REMOVE;
            }
            if (this._state === 'none' || this._isSuspended())
                return GLib.SOURCE_REMOVE;
            if (this._applyStateGeometry({allowDrift: true}))
                this._notifyChanged();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearDeferredNormalize() {
        if (this._deferId) {
            GLib.source_remove(this._deferId);
            this._deferId = 0;
        }
        this._deferring = false;
        this._deferDeadline = 0;
    }

    _scheduleDeferredNormalize() {
        if (this._deferId || this._destroyed || !this._managed)
            return;
        if (!this._deferring || !this._deferDeadline) {
            this._deferring = true;
            this._deferDeadline = GLib.get_monotonic_time() +
                NATIVE_NORMALIZE_DEADLINE_US;
        }
        const remainingUs = this._deferDeadline - GLib.get_monotonic_time();
        const delayMs = Math.max(1, Math.min(NATIVE_NORMALIZE_RETRY_MS,
            Math.ceil(remainingUs / 1000)));
        this._deferId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._deferId = 0;
            if (this._destroyed || !this._managed) {
                this._deferring = false;
                this._deferDeadline = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (this._guard || this._applying) {
                this._scheduleDeferredNormalize();
                return GLib.SOURCE_REMOVE;
            }
            if (!this._hasNativeFlags()) {
                this._deferring = false;
                this._deferDeadline = 0;
                return GLib.SOURCE_REMOVE;
            }
            const expired = !this._deferDeadline ||
                GLib.get_monotonic_time() >= this._deferDeadline;
            this._normalizeNative({notify: true, verify: true,
                allowDefer: !expired});
            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleFloatingCapture() {
        if (this._captureId || this._destroyed || !this._managed)
            return;
        this._captureId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._captureId = 0;
            if (!this._destroyed && this._state === 'none')
                this._captureFloatingRect();
            return GLib.SOURCE_REMOVE;
        });
    }

    _onNativeFlagSignal() {
        if (this._destroyed || !this._managed ||
            this._guard || this._applying)
            return;
        if (!this._hasNativeFlags())
            return;
        this._normalizeNative({notify: true, allowDefer: true});
    }

    _onGeometrySignal() {
        if (this._destroyed || !this._managed ||
            this._guard || this._applying)
            return;
        if (this._hasNativeFlags()) {
            this._normalizeNative({notify: true, allowDefer: true});
            return;
        }
        if (this._state === 'none') {
            this._scheduleFloatingCapture();
            return;
        }
        const changed = this._applyStateGeometry({allowDrift: true});
        if (changed)
            this._notifyChanged();
    }

    /** Recompute target/geometry after monitor, mode or height changes. */
    sync() {
        if (!this._managed || this._destroyed || !this._win)
            return false;
        if (this._guard || this._applying)
            return false;
        if (this._hasNativeFlags())
            return this._normalizeNative({notify: false, allowDefer: true});
        if (this._isSuspended()) {
            if (this._state !== 'none') {
                this._target = computeTileTarget(this._state,
                    this._currentWorkArea());
                this._appliedKey = null;
                this._resetDrift();
            }
            return false;
        }
        if (this._state === 'none') {
            this._target = null;
            this._appliedKey = null;
            this._resetDrift();
            if (this._restorePending) {
                if (this._restoreFloatingGeometry())
                    return true;
            }
            this._captureFloatingRect();
            return false;
        }
        return this._applyStateGeometry({
            allowDrift: !this._notifying,
        });
    }

    /** Enter gate for a floating window: dialog, size hints and suspension. */
    _canTile() {
        if (!this._managed || this._destroyed || !this._win)
            return false;
        if (this._isSuspended())
            return false;
        if (this._isDialog?.())
            return false;
        if (this._getWindowFullActive?.())
            return false;
        try {
            if (this._win.is_fullscreen?.())
                return false;
            if (this._win.can_maximize?.() === false)
                return false;
        } catch (_e) {
            // Closing windows can refuse the query.
        }
        return true;
    }

    /**
     * Leave/restore gate for an already-owned tile. Client size hints and
     * dialog classification must not trap an existing tile; only window death,
     * closing, fullscreen or minimize suspension blocks leaving it.
     */
    _canLeaveTile() {
        if (!this._managed || this._destroyed || !this._win)
            return false;
        if (this._isDestroyed() || this._isClosing?.())
            return false;
        return !this._isSuspended();
    }

    canMaximize() {
        return this._canTile();
    }

    /** Maximize a managed frame or delegate a CSD frame to Mutter. */
    maximize() {
        if (!this._managed) {
            if (!this._win || this._getWindowFullActive?.() ||
                this._win.can_maximize?.() === false)
                return false;
            return maximizeWindow(this._win);
        }
        if (!this._canTile())
            return false;
        return this.setState('maximized');
    }

    /** Restore a managed tile or delegate a CSD frame to Mutter. */
    unmaximize() {
        if (!this._managed) {
            if (!this._win || !windowMaximizeFlags(this._win).any)
                return false;
            return unmaximizeWindow(this._win);
        }
        if (this._state === 'none' || !this._canLeaveTile())
            return false;
        return this.restore();
    }

    canTile(side) {
        if (side !== 'left' && side !== 'right')
            return false;
        return this._canTile();
    }

    /** Maximize/restore for managed frames; native fallback for CSD frames. */
    toggleMaximize() {
        if (!this._managed) {
            if (this._getWindowFullActive?.() || !this._win)
                return false;
            return isWindowMaximized(this._win)
                ? unmaximizeWindow(this._win)
                : maximizeWindow(this._win);
        }
        if (this._state !== 'none') {
            if (!this._canLeaveTile())
                return false;
            if (this._state === 'maximized')
                return this.restore();
            if (this._canTile())
                return this.setState('maximized');
            // A tiled half whose size hints now refuse maximize still leaves
            // the tile instead of trapping the window in toggle/restore.
            return this.restore();
        }
        if (!this._canTile())
            return false;
        return this.setState('maximized');
    }

    toggle(side) {
        if (!this._managed || (side !== 'left' && side !== 'right'))
            return false;
        if (this._state === side)
            return this._canLeaveTile() ? this.restore() : false;
        if (!this._canTile())
            return false;
        return this.setState(side);
    }

    setState(next, {notify = true} = {}) {
        if (!this._managed || this._destroyed || !this._win)
            return false;
        const state = normalizeTileState(next);
        if (state === 'none') {
            if (this._state !== 'none' && !this._canLeaveTile())
                return false;
        } else if (state === this._state) {
            if (!this._canLeaveTile())
                return false;
        } else if (!this._canTile()) {
            return false;
        }
        if (this._hasNativeFlags()) {
            // A missed native maximize/tile request wins over an owned state
            // change; normalize it before geometry can clear its flags.
            this._normalizeNative({notify, verify: false, allowDefer: true});
            return false;
        }
        if (state === this._state) {
            if (state === 'none')
                return false;
            const changed = this._applyStateGeometry({force: true});
            if (changed && notify)
                this._notifyChanged();
            return false;
        }
        const previous = this._state;
        if (previous === 'none' && state !== 'none')
            this._captureFloatingRect();
        this._restorePending = false;
        this._state = state;
        this._appliedKey = null;
        this._resetDrift();
        if (state === 'none') {
            this._target = null;
            this._restoreFloatingGeometry();
        } else {
            this._applyStateGeometry();
        }
        debugLog(`[window-tweaks] tile ${this._win.get_id()} ` +
            `${previous} -> ${state}`);
        if (notify)
            this._notifyChanged();
        return true;
    }

    /** Keep the captured floating client rect aligned with strip height changes. */
    adjustFloatingRectY(delta) {
        if (!Number.isFinite(delta) || delta === 0 || !this._floatingRect)
            return;
        this._floatingRect = {...this._floatingRect,
            y: this._floatingRect.y + delta};
    }

    /** Restore the floating client rectangle and drop the tile state. */
    restore({notify = true} = {}) {
        if (!this._managed || this._destroyed || !this._win ||
            this._state === 'none' || !this._canLeaveTile())
            return false;
        if (this._hasNativeFlags()) {
            this._normalizeNative({notify, verify: false, allowDefer: true});
            return false;
        }
        const previous = this._state;
        this._state = 'none';
        this._target = null;
        this._appliedKey = null;
        this._resetDrift();
        this._restoreFloatingGeometry();
        debugLog(`[window-tweaks] untile ${this._win.get_id()} ` +
            `${previous} -> none`);
        if (notify)
            this._notifyChanged();
        return true;
    }

    /**
     * Break a tile when a titlebar drag starts, keeping the pointer at the
     * same titlebar offset inside the restored floating window. The first
     * motion offset is folded into the restore move so the asynchronous
     * move-resize cannot overwrite it on the next frame; the returned rect is
     * still the press-anchored baseline for subsequent drag motions.
     */
    breakForDrag({x, y, dx = 0, dy = 0}) {
        if (!this._managed || this._destroyed || !this._win ||
            this._state === 'none' || !this._canLeaveTile())
            return null;
        if (this._hasNativeFlags()) {
            this._normalizeNative({notify: true, verify: false,
                allowDefer: true});
            return null;
        }
        const current = this._currentRect();
        if (!current)
            return null;
        const area = this._currentWorkArea();
        const base = this._floatingRect ??
            (area ? this._fallbackFloatingRect(area) : null);
        if (!base)
            return null;
        const floatingReserve = Boolean(this._getReserveStrip());
        const bar = floatingReserve
            ? Math.max(0, Number(this._getBarHeight()) || 0) : 0;
        // A tiled hover-sliding override keeps its client at the target top;
        // restoring a reserved floating window moves the client down by the
        // bar so the grabbed bar keeps its offset under the pointer.
        const tileTop = area
            ? computeTileTarget(this._state, area)?.y ?? area.y
            : current.y;
        const tiledInset = floatingReserve
            ? Math.min(bar, Math.max(0, Math.round(current.y - tileTop)))
            : 0;
        const restoreBar = Math.max(0, bar - tiledInset);
        const width = area
            ? Math.min(Math.max(1, Math.round(base.width)),
                Math.round(area.width))
            : Math.max(1, Math.round(base.width));
        const height = area
            ? Math.min(Math.max(1, Math.round(base.height)),
                Math.max(1, Math.round(area.height) - bar))
            : Math.max(1, Math.round(base.height));
        const anchorX = Math.min(Math.max(x - current.x, 0),
            Math.max(0, width - 1));
        const anchorY = y - current.y;
        const rawX = Math.round(x - anchorX);
        const minX = area ? Math.round(area.x) : rawX;
        const maxX = area
            ? Math.max(minX, Math.round(area.x + area.width - width)) : rawX;
        const target = {
            x: Math.min(Math.max(rawX, minX), maxX),
            y: Math.round(y - anchorY) + restoreBar,
            width,
            height,
        };
        const first = {...target};
        if (area) {
            const keepVisible = Math.min(120, width);
            const dragX = target.x + Math.round(dx);
            const dragY = target.y + Math.round(dy);
            const dragHeight = Math.max(0,
                Number(this._getBarHeight()) || 0);
            first.x = Math.min(Math.max(dragX,
                Math.round(area.x) - width + keepVisible),
                Math.round(area.x + area.width) - keepVisible);
            first.y = Math.min(Math.max(dragY,
                Math.round(area.y) + (floatingReserve ? bar : 0)),
                Math.round(area.y + area.height) - dragHeight * 2);
        } else {
            first.x = target.x + Math.round(dx);
            first.y = target.y + Math.round(dy);
        }
        const previous = this._state;
        this._state = 'none';
        this._target = null;
        this._appliedKey = null;
        this._restorePending = false;
        this._resetDrift();
        this._clearNativeFlags();
        this._moveResize(first);
        debugLog(`[window-tweaks] untile ${this._win.get_id()} ` +
            `${previous} -> none drag`);
        this._notifyChanged();
        // `get_frame_rect()` can still report the old tiled rect until the
        // compositor commits the move. Keep the clamped first-motion rect as
        // the authoritative floating target for the next restore.
        this._floatingRect = {...first};
        return {...target};
    }

    _canRestoreOnRelease() {
        if (!this._win || this._isDestroyed() || this._isClosing?.())
            return false;
        return !this._isSuspended();
    }

    /**
     * Release on disable/tag loss/destroy. Geometry is restored only when the
     * window is still floating-eligible; fullscreen/minimized/closing windows
     * just drop owned tile state and native flags.
     */
    release({restore = true} = {}) {
        if (!this._managed || this._destroyed)
            return false;
        for (const id of [this._verifyId, this._deferId, this._captureId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._verifyId = 0;
        this._deferId = 0;
        this._captureId = 0;
        this._deferring = false;
        this._deferDeadline = 0;
        const active = this._state !== 'none' || this._restorePending;
        if (!active) {
            this._clearNativeFlags();
            return false;
        }
        this._state = 'none';
        this._target = null;
        this._appliedKey = null;
        this._restorePending = false;
        this._resetDrift();
        // Release drops owned state regardless of any missed native request;
        // clear flags as cleanup and never let restore normalize back to a
        // tile state.
        this._clearNativeFlags();
        if (restore && this._canRestoreOnRelease())
            this._restoreFloatingGeometry({force: true, normalized: true});
        return true;
    }

    destroy() {
        if (this._destroyed)
            return;
        try {
            this.release({restore: false});
        } catch (e) {
            debugLog(`[window-tweaks] tile release failed: ${e}`);
        }
        if (this._verifyId) {
            GLib.source_remove(this._verifyId);
            this._verifyId = 0;
        }
        this._destroyed = true;
        for (const [win, id] of this._signals) {
            try {
                win.disconnect(id);
            } catch (_e) {
                // the window is already gone
            }
        }
        this._signals = [];
        this._win = null;
        this._target = null;
        this._floatingRect = null;
        this._onChanged = null;
        this._invalidateGeometry = null;
    }
}
