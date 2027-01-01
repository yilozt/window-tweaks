// Start and supervise the X11 decoration helper from inside the Shell.
//
// The bundled ssd-decoration-proxy binary also runs as an X11 helper. It
// connects to Xwayland through the inherited DISPLAY/XAUTHORITY, clears
// Mutter's X11 frame with _MOTIF_WM_HINTS and sets _NET_WM_WINDOW_TAG on
// eligible windows so the Shell draws their frame through the same native
// Meta.Window tag path as Wayland toplevels. On GNOME Shell 46-48, which have
// no native X11 tag property, it also publishes tag entries over an inherited
// channel (FD 3) keyed by the X11 window XID; 49-51 read
// `_NET_WM_WINDOW_TAG` natively.
//
// Unlike the Wayland proxy, stopping the helper closes no clients: it clears
// tags and restores the X11 hints so Mutter decorates the windows again.
// Every disable stops it, including a bypassing disable, and a crashed helper
// is restarted with bounded backoff while enabled. `--exit-with-parent` ends
// the child when GNOME Shell itself exits.
//
// A one-shot `--x11-restore` run follows every stop, even when the helper
// already exited or had to be force-killed. It is idempotent and guarantees
// that windows left behind by a dead helper regain Mutter's decorations. A
// re-enable waits for the restore to exit before a new helper starts, so the
// restore cannot delete a freshly acquired tag. Failed restores stay pending
// and retry with bounded backoff even while re-enabled; a hung restore is
// killed after a timeout and its fallback cleanup keeps the retry path alive.
// A stop-origin restore blocks helper startup until it succeeds, while a
// helper crash while enabled restarts directly and reconciles its backups.

import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';

import {supportsNativeWindowTags} from '../../compat/tags.js';
import {debugLog, isDebugLoggingEnabled} from '../../infra/log.js';
import {
    TAG_FD_ENV,
    TAG_FD_TARGET,
    attachTagChannel,
    closeTagChannelFd,
    createTagChannelPair,
} from '../proxyTags/channel.js';

const RESTART_MIN_MS = 1000;
const RESTART_MAX_MS = 5000;
const STOP_GRACE_MS = 1000;
const RESTORE_FALLBACK_MS = 250;
const RESTORE_TIMEOUT_MS = 5000;
const RESTORE_RETRY_MIN_MS = 1000;
const RESTORE_RETRY_MAX_MS = 5000;
const SIGTERM = 15;
const HELPER_ARGS = ['--x11-decorations', '--exit-with-parent'];
const RESTORE_ARGS = ['--x11-restore', '--exit-with-parent'];
const CONTROL_FD_TARGET = 4;
const CONTROL_FD_ENV = 'SSD_FRAME_CONTROL_FD';
const RENDER_FD_TARGET = 5;
const RENDER_FD_ENV = 'SSD_FRAME_RENDER_FD';
const RENDER_HEADER_SIZE = 20;
const RENDER_HEADER_V2_SIZE = 24;
const RENDER_VERSION = 2;
const MAX_RENDER_PIXELS = 128 * 1024 * 1024;
const MAX_TITLE_BYTES = 1024;
const MIN_TITLE_FONT_SIZE = 4;
const MAX_TITLE_FONT_SIZE = 128;
const MAX_TITLE_RECT = 8192;
const MAX_BUTTONS = 3;
const MAX_CONTROL_PENDING = 256;
const MAX_INPUT_RECTS = 32;
const UTF8_ENCODER = new TextEncoder();

function truncateTitleBytes(text, maxBytes = MAX_TITLE_BYTES) {
    if (!text)
        return '';
    const parts = [];
    let bytes = 0;
    for (const ch of text) {
        const size = UTF8_ENCODER.encode(ch).length;
        if (bytes + size > maxBytes)
            break;
        parts.push(ch);
        bytes += size;
    }
    return parts.join('');
}

function titleHex(text) {
    if (!text)
        return '';
    const bytes = UTF8_ENCODER.encode(text);
    const parts = new Array(bytes.length);
    for (let index = 0; index < bytes.length; index++)
        parts[index] = bytes[index].toString(16).padStart(2, '0');
    return parts.join('');
}

const stateListeners = new Set();
const decorTextureListeners = new Map();
let supervisor = null;
let lastHelperAlive = false;

function notifyX11StateChanged() {
    for (const listener of [...stateListeners]) {
        try {
            listener();
        } catch (e) {
            debugLog(`[window-tweaks] x11 state listener failed: ${e}`);
        }
    }
}

function syncX11HelperAlive() {
    const alive = Boolean(supervisor?.isHelperAlive());
    if (alive === lastHelperAlive)
        return;
    lastHelperAlive = alive;
    notifyX11StateChanged();
}

/**
 * Observe live helper state changes (spawned, stopping, exited). Listeners
 * read `x11HelperAlive()` / `x11DecorationsActive()` to distinguish a live
 * process from a configured but starting/restarting helper.
 */
/** Subscribe to GPU decoration textures for one X11 window. */
export function subscribeX11DecorationTexture(xid, listener) {
    const window = Number(xid);
    if (!Number.isInteger(window) || window <= 0 ||
        typeof listener !== 'function')
        return () => {};
    let listeners = decorTextureListeners.get(window);
    if (!listeners) {
        listeners = new Set();
        decorTextureListeners.set(window, listeners);
    }
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
        if (listeners.size === 0)
            decorTextureListeners.delete(window);
    };
}

function dispatchDecorTexture(xid, pixels, width, height, kind, flags) {
    const listeners = decorTextureListeners.get(xid);
    if (!listeners)
        return;
    for (const listener of [...listeners]) {
        try {
            listener(pixels, width, height, kind, flags);
        } catch (e) {
            debugLog(`[window-tweaks] decoration texture listener failed: ${e}`);
        }
    }
}

export function subscribeX11DecorationsState(listener) {
    if (typeof listener !== 'function')
        return () => {};
    stateListeners.add(listener);
    return () => stateListeners.delete(listener);
}

class X11DecorationSupervisor {
    constructor(binary) {
        this._binary = binary;
        this._proc = null;
        this._tagChannel = null;
        this._controlStream = null;
        this._controlPending = new Map();
        this._controlDeferred = new Map();
        this._controlInFlightKey = null;
        this._controlWriting = false;
        this._renderStream = null;
        this._renderInput = null;
        this._renderClosed = true;
        this._decorRequests = new Map();
        this._decorClears = new Set();
        this._inputShapes = new Map();
        this._inputShapeClears = new Set();
        this._boundingShapes = new Map();
        this._boundingShapeClears = new Set();
        this._enabled = false;
        this._stopping = false;
        this._needsRestore = false;
        this._restorePending = false;
        this._restartId = 0;
        this._restartDelay = RESTART_MIN_MS;
        this._stabilityId = 0;
        this._stopTimerId = 0;
        this._stopFallbackId = 0;
        this._restoreProc = null;
        this._restoreTimeoutId = 0;
        this._restoreExitFallbackId = 0;
        this._restoreRetryId = 0;
        this._restoreRetryDelay = RESTORE_RETRY_MIN_MS;
    }

    isEnabled() {
        return this._enabled;
    }

    isHelperAlive() {
        return Boolean(this._enabled && this._proc && !this._stopping);
    }

    start(binary) {
        this._binary = binary;
        this._enabled = true;
        this._restartDelay = RESTART_MIN_MS;
        if (this._restartId) {
            GLib.source_remove(this._restartId);
            this._restartId = 0;
        }
        this._clearStability();
        syncX11HelperAlive();
        if (this._proc || this._restoreProc)
            return;
        this._stopping = false;
        this._flushStart();
    }

    stop() {
        this._enabled = false;
        this._inputShapes.clear();
        this._inputShapeClears.clear();
        this._decorRequests.clear();
        this._decorClears.clear();
        this._boundingShapes.clear();
        this._boundingShapeClears.clear();
        this._controlPending.clear();
        this._controlDeferred.clear();
        syncX11HelperAlive();
        if (this._restartId) {
            GLib.source_remove(this._restartId);
            this._restartId = 0;
        }
        this._clearStability();
        this._restartDelay = RESTART_MIN_MS;
        const proc = this._proc;
        if (proc) {
            if (this._stopping)
                return;
            this._beginStop(proc);
            return;
        }
        this._closeTagChannel();
        if (this._restoreProc || this._restoreRetryId)
            return;
        this._beginStopRestore();
    }

    _beginStop(proc) {
        this._stopping = true;
        try {
            proc.send_signal(SIGTERM);
        } catch (_e) {
            try {
                proc.force_exit();
            } catch (_e2) {
                // already gone
            }
        }
        if (!this._stopTimerId) {
            this._stopTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
                STOP_GRACE_MS, () => {
                    this._stopTimerId = 0;
                    if (this._proc !== proc)
                        return GLib.SOURCE_REMOVE;
                    try {
                        proc.force_exit();
                    } catch (_e) {
                        // already gone
                    }
                    this._scheduleStopFallback(proc);
                    return GLib.SOURCE_REMOVE;
                });
        }
    }

    _scheduleStopFallback(proc) {
        if (this._stopFallbackId)
            return;
        this._stopFallbackId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            RESTORE_FALLBACK_MS, () => {
                this._stopFallbackId = 0;
                this._finishHelperExit(proc);
                return GLib.SOURCE_REMOVE;
            });
    }

    _closeTagChannel() {
        const channel = this._tagChannel;
        this._tagChannel = null;
        channel?.close();
    }

    _closeControlStream() {
        const stream = this._controlStream;
        this._controlStream = null;
        this._controlPending.clear();
        this._controlDeferred.clear();
        this._controlInFlightKey = null;
        this._controlWriting = false;
        try {
            stream?.close(null);
        } catch (_e) {
            // already closed
        }
    }

    _closeRenderStream() {
        const wasOpen = !this._renderClosed ||
            Boolean(this._renderInput) || Boolean(this._renderStream);
        this._renderClosed = true;
        const input = this._renderInput;
        const stream = this._renderStream;
        this._renderInput = null;
        this._renderStream = null;
        try {
            input?.close(null);
        } catch (_e) {
            // already closed
        }
        try {
            stream?.close(null);
        } catch (_e) {
            // already closed
        }
        if (wasOpen) {
            for (const xid of [...decorTextureListeners.keys()])
                dispatchDecorTexture(xid, new Uint8Array(0), 0, 0, 3, 0);
        }
    }

    _handleRenderFailure(proc) {
        this._closeRenderStream();
        if (this._proc !== proc)
            return;
        try {
            proc.force_exit();
        } catch (_e) {
            // already gone
        }
    }

    _queueControl(kind, window) {
        const key = `${kind}:${window}`;
        this._controlPending.delete(key);
        this._controlDeferred.delete(key);
        this._controlPending.set(key, {kind, window});
        this._spillControlPending();
        this._pumpControl();
    }

    _spillControlPending() {
        if (this._controlPending.size <= MAX_CONTROL_PENDING)
            return;
        for (const [key, entry] of [...this._controlPending]) {
            if (this._controlPending.size <= MAX_CONTROL_PENDING)
                break;
            if (key === this._controlInFlightKey)
                continue;
            this._controlPending.delete(key);
            this._controlDeferred.set(key, entry);
        }
    }

    _restoreControlPending() {
        if (this._controlPending.size >= MAX_CONTROL_PENDING ||
            this._controlDeferred.size === 0)
            return;
        for (const [key, entry] of [...this._controlDeferred]) {
            if (this._controlPending.size >= MAX_CONTROL_PENDING)
                break;
            this._controlDeferred.delete(key);
            if (!this._controlPending.has(key))
                this._controlPending.set(key, entry);
        }
    }

    _clearControlMarker(kind, window) {
        if (kind === 'shape') {
            if (!(this._inputShapes.get(window)?.length))
                this._inputShapeClears.delete(window);
            return;
        }
        if (kind === 'bounds') {
            if (!this._boundingShapes.has(window))
                this._boundingShapeClears.delete(window);
            return;
        }
        if (!this._decorRequests.has(window))
            this._decorClears.delete(window);
    }

    _failControlStream(stream) {
        if (stream !== this._controlStream)
            return;
        this._closeControlStream();
        const proc = this._proc;
        if (proc && this._enabled && !this._stopping) {
            try {
                proc.force_exit();
            } catch (_e) {
                // already gone
            }
        }
    }

    _controlLine(kind, window) {
        if (kind === 'shape') {
            const rects = this._inputShapes.get(window) ?? [];
            let line = `shape ${window} ${rects.length}`;
            for (const [x, y, width, height] of rects)
                line += ` ${x} ${y} ${width} ${height}`;
            return {line: `${line}\n`, clear: rects.length === 0};
        }
        if (kind === 'bounds') {
            const spec = this._boundingShapes.get(window);
            if (!spec)
                return {line: `bounds ${window} clear\n`, clear: true};
            const {x, y, width, height, radii, style} = spec;
            return {
                line: `bounds ${window} ${x} ${y} ${width} ${height} ` +
                    `${radii.join(' ')} ${style}\n`,
                clear: false,
            };
        }
        const spec = this._decorRequests.get(window);
        if (!spec)
            return {line: `decor ${window} clear\n`, clear: true};
        const f = value => Number(value).toFixed(4);
        const parts = [
            `decor ${window}`,
            f(spec.actorWidth), f(spec.actorHeight),
            f(spec.offsetX), f(spec.offsetY),
            f(spec.windowWidth), f(spec.windowHeight),
            ...spec.radii.map(f), spec.style, f(spec.texelScale),
            ...spec.outlineColor.map(f), f(spec.outlineWidth),
            f(spec.shadowOpacity), String(spec.layers.length),
        ];
        for (const layer of spec.layers)
            parts.push(...layer.shape.map(f), ...layer.color.map(f));
        const text = spec.titlebar.text;
        parts.push(
            spec.titlebar.visible ? '1' : '0',
            f(spec.titlebar.height),
            ...spec.titlebar.fillColor.map(f),
            ...spec.titlebar.separatorColor.map(f),
            f(spec.titlebar.separatorHeight),
            text.visible ? '1' : '0',
            f(text.x),
            f(text.y),
            f(text.width),
            f(text.height),
            ...text.color.map(f),
            f(text.fontSize),
            String(text.fontWeight),
            titleHex(text.title) || '00',
            String(spec.titlebar.buttons.length));
        for (const button of spec.titlebar.buttons) {
            parts.push(
                String(button.glyph),
                String(button.state),
                f(button.x), f(button.y), f(button.width), f(button.height),
                ...button.circle.map(f),
                ...button.glyphColor.map(f));
        }
        return {line: `${parts.join(' ')}\n`, clear: false};
    }

    _pumpControl() {
        if (this._controlWriting)
            return;
        if (this._controlPending.size === 0)
            this._restoreControlPending();
        if (this._controlPending.size === 0)
            return;
        const stream = this._controlStream;
        if (!stream)
            return;
        const next = this._controlPending.entries().next();
        if (next.done)
            return;
        const [key, entry] = next.value;
        this._controlInFlightKey = key;
        const {line, clear} = this._controlLine(entry.kind, entry.window);
        this._controlWriting = true;
        try {
            stream.write_all_async(UTF8_ENCODER.encode(line),
                GLib.PRIORITY_DEFAULT, null, (source, result) => {
                    if (stream !== this._controlStream)
                        return;
                    this._controlWriting = false;
                    this._controlInFlightKey = null;
                    try {
                        source.write_all_finish(result);
                    } catch (e) {
                        debugLog(
                            `[window-tweaks] x11 control write failed: ${e}`);
                        this._failControlStream(stream);
                        return;
                    }
                    if (this._controlPending.get(key) === entry)
                        this._controlPending.delete(key);
                    if (clear)
                        this._clearControlMarker(entry.kind, entry.window);
                    this._restoreControlPending();
                    this._pumpControl();
                });
        } catch (e) {
            this._controlWriting = false;
            this._controlInFlightKey = null;
            debugLog(`[window-tweaks] x11 control write failed: ${e}`);
            this._failControlStream(stream);
        }
    }

    /**
     * Exclude rectangles from an X11 client's ShapeInput region. Coordinates
     * are relative to the client window, and an empty list releases the
     * helper-owned shape.
     */
    setInputShape(xid, rects) {
        const window = Number(xid);
        if (!Number.isInteger(window) || window <= 0)
            return;
        if (!this._enabled)
            return;
        const normalized = [];
        for (const rect of Array.isArray(rects) ? rects : []) {
            if (!Array.isArray(rect) || rect.length !== 4)
                continue;
            const [x, y, width, height] = rect.map(value => Math.round(Number(value)));
            if (!Number.isFinite(x) || !Number.isFinite(y) ||
                !Number.isFinite(width) || !Number.isFinite(height) ||
                width <= 0 || height <= 0)
                continue;
            normalized.push([x, y, width, height]);
            if (normalized.length >= MAX_INPUT_RECTS)
                break;
        }
        if (normalized.length > 0) {
            this._inputShapes.set(window, normalized);
            this._inputShapeClears.delete(window);
        } else {
            this._inputShapes.delete(window);
            this._inputShapeClears.add(window);
        }
        this._queueControl('shape', window);
    }

    _flushInputShapes() {
        const windows = new Set([
            ...this._inputShapeClears,
            ...this._inputShapes.keys(),
        ]);
        for (const window of windows)
            this._queueControl('shape', window);
    }

    /**
     * Set the straight-edge ShapeBounding cross for one X11 client.
     * Corner coverage is rendered by the proxy.
     * `spec` is null to restore the client's original bounding shape.
     */
    setBoundingShape(xid, spec) {
        const window = Number(xid);
        if (!Number.isInteger(window) || window <= 0)
            return;
        if (!this._enabled)
            return;
        if (!spec) {
            this._boundingShapes.delete(window);
            this._boundingShapeClears.add(window);
            this._queueControl('bounds', window);
            return;
        }
        const x = Math.round(Number(spec.x) || 0);
        const y = Math.round(Number(spec.y) || 0);
        const width = Math.round(Number(spec.width) || 0);
        const height = Math.round(Number(spec.height) || 0);
        const radii = Array.isArray(spec.radii)
            ? spec.radii.slice(0, 4).map(value => {
                const radius = Math.round(Number(value) || 0);
                return radius >= 0 && radius <= 64 ? radius : -1;
            })
            : [];
        const style = spec.cornerStyle === 'squircle' ||
            spec.cornerStyle === 'continuous' ? spec.cornerStyle : 'round';
        if (width <= 0 || height <= 0 || width > 32767 ||
            height > 32767 || radii.length !== 4 ||
            radii.some(radius => radius < 0))
            return;
        this._boundingShapes.set(window,
            {x, y, width, height, radii, style});
        this._boundingShapeClears.delete(window);
        this._queueControl('bounds', window);
    }

    _flushBoundingShapes() {
        const windows = new Set([
            ...this._boundingShapeClears,
            ...this._boundingShapes.keys(),
        ]);
        for (const window of windows)
            this._queueControl('bounds', window);
    }

    setDecoration(xid, spec) {
        const window = Number(xid);
        if (!Number.isInteger(window) || window <= 0)
            return;
        if (!this._enabled)
            return;
        if (!spec) {
            this._decorRequests.delete(window);
            this._decorClears.add(window);
            this._queueControl('decor', window);
            return;
        }
        const f = value => {
            const number = Number(value);
            if (!Number.isFinite(number))
                return 0;
            return Math.round(number * 1000) / 1000;
        };
        const clamp = (value, minimum, maximum) =>
            Math.min(maximum, Math.max(minimum, value));
        const radii = Array.isArray(spec.radii)
            ? spec.radii.slice(0, 4).map(value => Math.max(0, f(value)))
            : [];
        const outline = Array.isArray(spec.outlineColor)
            ? spec.outlineColor.slice(0, 4).map(value => Math.max(0, f(value)))
            : [];
        const layers = Array.isArray(spec.layers) ? spec.layers.slice(0, 8) : [];
        const titlebarInput = spec.titlebar;
        const titlebarColor = (value, fallback = [0, 0, 0, 0]) => {
            const result = [...fallback];
            if (!Array.isArray(value))
                return result;
            for (let index = 0; index < 4; index++) {
                if (value[index] !== undefined)
                    result[index] = Math.max(0, Math.min(1, f(value[index])));
            }
            return result;
        };
        const titlebarTextInput = titlebarInput?.text;
        const titleTextColor = titlebarColor(titlebarTextInput?.color,
            [1, 1, 1, 1]);
        const rawButtons = Array.isArray(titlebarInput?.buttons)
            ? titlebarInput.buttons.slice(0, MAX_BUTTONS) : [];
        const buttons = rawButtons.map(button => {
            const width = clamp(f(button?.width ?? 0), 0, MAX_TITLE_RECT);
            const height = clamp(f(button?.height ?? 0), 0, MAX_TITLE_RECT);
            return {
                glyph: clamp(Math.round(Number(button?.glyph) || 0), 0, 4),
                state: clamp(Math.round(Number(button?.state) || 0), 0, 2),
                x: clamp(f(button?.x ?? 0), -MAX_TITLE_RECT, MAX_TITLE_RECT),
                y: clamp(f(button?.y ?? 0), -MAX_TITLE_RECT, MAX_TITLE_RECT),
                width,
                height,
                circle: titlebarColor(button?.circle, [0, 0, 0, 0]),
                glyphColor: titlebarColor(button?.glyphColor,
                    [1, 1, 1, 1]),
            };
        }).filter(button => button.width > 0 && button.height > 0);
        const titlebarTitle = Boolean(titlebarInput?.visible) &&
            Boolean(titlebarTextInput?.visible) &&
            typeof titlebarTextInput?.title === 'string'
            ? truncateTitleBytes(titlebarTextInput.title) : '';
        const titlebar = {
            visible: Boolean(titlebarInput?.visible) &&
                Number(titlebarInput?.height) > 0,
            height: f(titlebarInput?.height ?? 0),
            fillColor: titlebarColor(titlebarInput?.fill),
            separatorColor: titlebarColor(titlebarInput?.separator),
            separatorHeight: Math.max(0,
                f(titlebarInput?.separatorHeight ?? 0)),
            text: {
                visible: titlebarTitle.length > 0,
                x: clamp(f(titlebarTextInput?.x ?? 0), 0, MAX_TITLE_RECT),
                y: clamp(f(titlebarTextInput?.y ?? 0), 0, MAX_TITLE_RECT),
                width: clamp(f(titlebarTextInput?.width ?? 0), 0,
                    MAX_TITLE_RECT),
                height: clamp(f(titlebarTextInput?.height ?? 0), 0,
                    MAX_TITLE_RECT),
                color: titleTextColor,
                fontSize: clamp(f(titlebarTextInput?.fontSize ?? 0),
                    MIN_TITLE_FONT_SIZE, MAX_TITLE_FONT_SIZE),
                fontWeight: clamp(Math.round(
                    Number(titlebarTextInput?.fontWeight) || 600), 0, 1000),
                title: titlebarTitle,
            },
            buttons,
        };
        if (titlebar.fillColor.length !== 4)
            titlebar.fillColor = [0, 0, 0, 0];
        if (titlebar.separatorColor.length !== 4)
            titlebar.separatorColor = [0, 0, 0, 0];
        const normalized = {
            actorWidth: f(spec.actorWidth),
            actorHeight: f(spec.actorHeight),
            offsetX: f(spec.offsetX),
            offsetY: f(spec.offsetY),
            windowWidth: f(spec.windowWidth),
            windowHeight: f(spec.windowHeight),
            radii,
            style: spec.cornerStyle === 'squircle' ||
                spec.cornerStyle === 'continuous' ? spec.cornerStyle : 'round',
            texelScale: Math.max(0.5, f(spec.texelScale) || 1),
            outlineColor: outline,
            outlineWidth: Math.max(0, f(spec.outlineWidth)),
            shadowOpacity: Math.max(0, Math.min(1, f(spec.shadowOpacity))),
            layers: layers.map(layer => ({
                shape: Array.isArray(layer?.shape)
                    ? layer.shape.slice(0, 4).map(f) : [0, 0, 0, 0],
                color: Array.isArray(layer?.color)
                    ? layer.color.slice(0, 4).map(f) : [0, 0, 0, 0],
            })),
            titlebar,
        };
        if (!(normalized.actorWidth > 0) || !(normalized.actorHeight > 0) ||
            !(normalized.windowWidth > 0) || !(normalized.windowHeight > 0) ||
            radii.length !== 4 || outline.length !== 4)
            return;
        this._decorRequests.set(window, normalized);
        this._decorClears.delete(window);
        this._queueControl('decor', window);
    }

    _flushDecorRequests() {
        const windows = new Set([
            ...this._decorClears,
            ...this._decorRequests.keys(),
        ]);
        for (const window of windows)
            this._queueControl('decor', window);
    }

    _readExact(input, count, callback) {
        const chunks = [];
        let total = 0;
        const step = () => {
            input.read_bytes_async(count - total, GLib.PRIORITY_DEFAULT,
                null, (source, result) => {
                    let bytes = null;
                    try {
                        bytes = source.read_bytes_finish(result);
                    } catch (e) {
                        debugLog(`[window-tweaks] render channel read failed: ${e}`);
                        callback(null);
                        return;
                    }
                    const chunk = bytes ? new Uint8Array(bytes.get_data()) : null;
                    if (!chunk || chunk.length === 0) {
                        callback(null);
                        return;
                    }
                    chunks.push(chunk.slice());
                    total += chunk.length;
                    if (total < count) {
                        step();
                        return;
                    }
                    const out = new Uint8Array(count);
                    let offset = 0;
                    for (const part of chunks) {
                        out.set(part, offset);
                        offset += part.length;
                    }
                    callback(out);
                });
        };
        if (count <= 0) {
            callback(new Uint8Array(0));
            return;
        }
        step();
    }

    _readDecorFrames(proc, input) {
        this._renderClosed = false;
        const readHeader = () => {
            if (this._renderClosed || this._proc !== proc)
                return;
            this._readExact(input, RENDER_HEADER_SIZE, header => {
                if (this._renderClosed || this._proc !== proc)
                    return;
                if (!header) {
                    this._handleRenderFailure(proc);
                    return;
                }
                const view = new DataView(header.buffer, header.byteOffset,
                    header.byteLength);
                const version = view.getUint16(4, true);
                if (header[0] !== 0x57 || header[1] !== 0x54 ||
                    header[2] !== 0x52 || header[3] !== 0x44 ||
                    (version !== 1 && version !== RENDER_VERSION)) {
                    debugLog('[window-tweaks] invalid decoration texture header');
                    this._handleRenderFailure(proc);
                    return;
                }
                const finish = flags => {
                    if (this._renderClosed || this._proc !== proc)
                        return;
                    const kind = view.getUint16(6, true);
                    const xid = view.getUint32(8, true);
                    const width = view.getUint32(12, true);
                    const height = view.getUint32(16, true);
                    if (kind === 2) {
                        dispatchDecorTexture(xid, new Uint8Array(0), 0, 0,
                            kind, flags);
                        readHeader();
                        return;
                    }
                    const length = width * height * 4;
                    if (width <= 0 || height <= 0 ||
                        length <= 0 || length > MAX_RENDER_PIXELS) {
                        debugLog('[window-tweaks] invalid decoration texture size');
                        this._handleRenderFailure(proc);
                        return;
                    }
                    this._readExact(input, length, data => {
                        if (this._renderClosed || this._proc !== proc)
                            return;
                        if (!data) {
                            this._handleRenderFailure(proc);
                            return;
                        }
                        dispatchDecorTexture(xid, data, width, height,
                            kind, flags);
                        readHeader();
                    });
                };
                if (version === 1) {
                    finish(0);
                    return;
                }
                this._readExact(input, RENDER_HEADER_V2_SIZE -
                    RENDER_HEADER_SIZE, extra => {
                    if (this._renderClosed || this._proc !== proc)
                        return;
                    if (!extra) {
                        this._handleRenderFailure(proc);
                        return;
                    }
                    finish(new DataView(extra.buffer, extra.byteOffset,
                        extra.byteLength).getUint32(0, true));
                });
            });
        };
        readHeader();
    }

    _beginStopRestore() {
        if (!this._needsRestore) {
            this._restorePending = false;
            return;
        }
        this._restorePending = true;
        this._requestRestore();
    }

    _launch(args) {
        let launcher = null;
        try {
            launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE |
                    Gio.SubprocessFlags.STDERR_PIPE,
            });
            launcher.setenv('SSD_DECORATION_DEBUG',
                isDebugLoggingEnabled() ? '1' : '0', true);
            const proc = launcher.spawnv([this._binary, ...args]);
            launcher.run_dispose?.();
            return proc;
        } catch (e) {
            try {
                launcher?.run_dispose?.();
            } catch (_e2) {
                // already disposed
            }
            throw e;
        }
    }

    _spawn() {
        if (this._proc || !this._enabled || this._restoreProc ||
            this._restorePending)
            return;
        let readFd = -1;
        let writeFd = -1;
        if (!supportsNativeWindowTags) {
            try {
                [readFd, writeFd] = createTagChannelPair();
            } catch (e) {
                debugLog(`[window-tweaks] x11 tag channel unavailable: ${e}`);
                this._scheduleRestart();
                return;
            }
        }
        let controlReadFd = -1;
        let controlWriteFd = -1;
        try {
            [controlReadFd, controlWriteFd] = createTagChannelPair();
        } catch (e) {
            debugLog(`[window-tweaks] x11 control channel unavailable: ${e}`);
        }
        let renderReadFd = -1;
        let renderWriteFd = -1;
        try {
            [renderReadFd, renderWriteFd] = createTagChannelPair();
        } catch (e) {
            debugLog(`[window-tweaks] x11 render channel unavailable: ${e}`);
        }
        let proc = null;
        let launcher = null;
        try {
            launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE |
                    Gio.SubprocessFlags.STDERR_PIPE,
            });
            launcher.setenv('SSD_DECORATION_DEBUG',
                isDebugLoggingEnabled() ? '1' : '0', true);
            if (writeFd >= 0) {
                launcher.take_fd(writeFd, TAG_FD_TARGET);
                writeFd = -1;
                launcher.setenv(TAG_FD_ENV, String(TAG_FD_TARGET), true);
            }
            if (controlReadFd >= 0) {
                launcher.take_fd(controlReadFd, CONTROL_FD_TARGET);
                controlReadFd = -1;
                launcher.setenv(CONTROL_FD_ENV,
                    String(CONTROL_FD_TARGET), true);
            }
            if (renderWriteFd >= 0) {
                launcher.take_fd(renderWriteFd, RENDER_FD_TARGET);
                renderWriteFd = -1;
                launcher.setenv(RENDER_FD_ENV,
                    String(RENDER_FD_TARGET), true);
            }
            proc = launcher.spawnv([this._binary, ...HELPER_ARGS]);
            launcher.run_dispose?.();
            launcher = null;
        } catch (e) {
            try {
                launcher?.run_dispose?.();
            } catch (_e2) {
                // already disposed
            }
            if (writeFd >= 0)
                closeTagChannelFd(writeFd);
            if (readFd >= 0)
                closeTagChannelFd(readFd);
            if (controlReadFd >= 0)
                closeTagChannelFd(controlReadFd);
            if (controlWriteFd >= 0)
                closeTagChannelFd(controlWriteFd);
            if (renderReadFd >= 0)
                closeTagChannelFd(renderReadFd);
            if (renderWriteFd >= 0)
                closeTagChannelFd(renderWriteFd);
            debugLog(`[window-tweaks] could not start x11 decorations: ${e}`);
            this._scheduleRestart();
            return;
        }
        this._proc = proc;
        this._closeControlStream();
        if (controlWriteFd >= 0) {
            try {
                this._controlStream =
                    GioUnix.OutputStream.new(controlWriteFd, true);
                controlWriteFd = -1;
            } catch (e) {
                debugLog(`[window-tweaks] x11 control stream failed: ${e}`);
                closeTagChannelFd(controlWriteFd);
                controlWriteFd = -1;
            }
        }
        this._closeRenderStream();
        if (renderReadFd >= 0) {
            try {
                const stream = GioUnix.InputStream.new(renderReadFd, true);
                renderReadFd = -1;
                this._renderStream = stream;
                this._renderInput = new Gio.DataInputStream({
                    base_stream: stream,
                });
                this._readDecorFrames(proc, this._renderInput);
            } catch (e) {
                debugLog(`[window-tweaks] x11 render stream failed: ${e}`);
                if (renderReadFd >= 0) {
                    closeTagChannelFd(renderReadFd);
                    renderReadFd = -1;
                }
            }
        }
        if (renderWriteFd >= 0) {
            closeTagChannelFd(renderWriteFd);
            renderWriteFd = -1;
        }
        this._flushInputShapes();
        this._flushBoundingShapes();
        this._flushDecorRequests();
        this._needsRestore = true;
        this._armStability(proc);
        if (readFd >= 0) {
            this._closeTagChannel();
            let channel = null;
            try {
                channel = attachTagChannel(readFd, proc.get_identifier(),
                    {matchBy: 'xid'});
                readFd = -1;
                this._tagChannel = channel;
            } catch (e) {
                debugLog(`[window-tweaks] x11 tag channel attach failed: ` +
                    `${e}`);
                if (readFd >= 0) {
                    closeTagChannelFd(readFd);
                    readFd = -1;
                }
            }
            if (!channel || channel.closed) {
                debugLog('[window-tweaks] x11 tag channel unavailable; ' +
                    'stopping helper');
                try {
                    proc.force_exit();
                } catch (_e) {
                    // already gone
                }
            }
        }
        debugLog(`[window-tweaks] x11 decorations started ${this._binary}`);
        proc.wait_async(null, (_process, result) =>
            this._onExit(proc, result));
        this._readOutput(proc.get_stdout_pipe());
        this._readOutput(proc.get_stderr_pipe());
        syncX11HelperAlive();
    }

    /**
     * Drain a child's output so a quiet debug setting never lets the pipe
     * fill, and forward its diagnostics only while debug logging is enabled.
     */
    _readOutput(stream) {
        if (!stream)
            return;
        const input = new Gio.DataInputStream({base_stream: stream});
        const readNext = () => {
            input.read_line_async(GLib.PRIORITY_DEFAULT, null,
                (source, result) => {
                    let line = null;
                    try {
                        [line] = source.read_line_finish_utf8(result);
                    } catch (e) {
                        debugLog(`[window-tweaks] x11 output read failed: ${e}`);
                        try {
                            source.close(null);
                        } catch (_e2) {
                            // already closed
                        }
                        return;
                    }
                    if (line === null || line === undefined) {
                        try {
                            source.close(null);
                        } catch (_e2) {
                            // already closed
                        }
                        return;
                    }
                    debugLog(line);
                    readNext();
                });
        };
        readNext();
    }

    _onExit(proc, result) {
        try {
            proc.wait_finish(result);
        } catch (_e) {
            // killed or already reaped
        }
        this._finishHelperExit(proc);
    }

    _finishHelperExit(proc) {
        if (this._proc !== proc)
            return;
        this._proc = null;
        this._closeTagChannel();
        this._closeControlStream();
        this._closeRenderStream();
        this._clearStability();
        if (this._stopTimerId) {
            GLib.source_remove(this._stopTimerId);
            this._stopTimerId = 0;
        }
        if (this._stopFallbackId) {
            GLib.source_remove(this._stopFallbackId);
            this._stopFallbackId = 0;
        }
        const stopping = this._stopping;
        this._stopping = false;
        syncX11HelperAlive();
        if (stopping || !this._enabled) {
            if (stopping)
                debugLog('[window-tweaks] x11 decorations stopped');
            this._beginStopRestore();
            this._flushStart();
            return;
        }
        debugLog('[window-tweaks] x11 decorations exited; restarting');
        this._scheduleRestart();
    }

    _requestRestore() {
        if (this._restoreProc || !this._restorePending || !this._needsRestore ||
            this._restoreRetryId)
            return;
        if (!GLib.getenv('DISPLAY') || !this._binary) {
            debugLog('[window-tweaks] x11 restore skipped: ' +
                'no DISPLAY or proxy binary');
            return;
        }
        let proc = null;
        try {
            proc = this._launch(RESTORE_ARGS);
        } catch (e) {
            debugLog(`[window-tweaks] could not start x11 restore: ${e}`);
            this._scheduleRestoreRetry();
            return;
        }
        this._restoreProc = proc;
        debugLog('[window-tweaks] x11 restore started');
        this._armRestoreTimeout(proc);
        proc.wait_async(null, (_process, result) =>
            this._onRestoreExit(proc, result));
        this._readOutput(proc.get_stdout_pipe());
        this._readOutput(proc.get_stderr_pipe());
    }

    _armRestoreTimeout(proc) {
        if (this._restoreTimeoutId) {
            GLib.source_remove(this._restoreTimeoutId);
            this._restoreTimeoutId = 0;
        }
        this._restoreTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            RESTORE_TIMEOUT_MS, () => {
                this._restoreTimeoutId = 0;
                if (this._restoreProc !== proc)
                    return GLib.SOURCE_REMOVE;
                debugLog('[window-tweaks] x11 restore timed out; killing');
                try {
                    proc.force_exit();
                } catch (_e) {
                    // already gone
                }
                this._scheduleRestoreExitFallback(proc);
                return GLib.SOURCE_REMOVE;
            });
    }

    _scheduleRestoreExitFallback(proc) {
        if (this._restoreExitFallbackId)
            return;
        this._restoreExitFallbackId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, RESTORE_FALLBACK_MS, () => {
                this._restoreExitFallbackId = 0;
                this._finishRestoreExit(proc, false, 'timed out');
                return GLib.SOURCE_REMOVE;
            });
    }

    _onRestoreExit(proc, result) {
        let successful = false;
        let status = 'failed';
        try {
            proc.wait_finish(result);
            successful = Boolean(proc.get_successful?.() ?? true);
            status = successful ? 'finished' : 'failed';
        } catch (e) {
            status = `failed: ${e}`;
        }
        this._finishRestoreExit(proc, successful, status);
    }

    _finishRestoreExit(proc, successful, status) {
        if (this._restoreProc !== proc)
            return;
        this._restoreProc = null;
        if (this._restoreTimeoutId) {
            GLib.source_remove(this._restoreTimeoutId);
            this._restoreTimeoutId = 0;
        }
        if (this._restoreExitFallbackId) {
            GLib.source_remove(this._restoreExitFallbackId);
            this._restoreExitFallbackId = 0;
        }
        debugLog(`[window-tweaks] x11 restore ${status}`);
        if (successful) {
            this._needsRestore = false;
            this._restorePending = false;
            this._restoreRetryDelay = RESTORE_RETRY_MIN_MS;
        } else {
            this._scheduleRestoreRetry();
        }
        this._flushStart();
    }

    _scheduleRestoreRetry() {
        if (this._restoreRetryId || !this._restorePending ||
            !this._needsRestore)
            return;
        const delay = this._restoreRetryDelay;
        this._restoreRetryDelay = Math.min(delay * 2,
            RESTORE_RETRY_MAX_MS);
        this._restoreRetryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            delay, () => {
                this._restoreRetryId = 0;
                if (!this._restorePending || !this._needsRestore ||
                    this._restoreProc || this._proc)
                    return GLib.SOURCE_REMOVE;
                // The retry runs even when the setting was re-enabled while
                // the helper is still held back behind the pending restore.
                this._requestRestore();
                return GLib.SOURCE_REMOVE;
            });
    }

    _flushStart() {
        if (!this._enabled || this._proc || this._stopping ||
            this._restoreProc)
            return;
        if (this._restorePending) {
            if (!this._restoreRetryId)
                this._requestRestore();
            return;
        }
        this._spawn();
    }

    /**
     * After a helper stays alive for RESTART_MAX_MS, treat it as healthy and
     * reset crash-loop backoff so a much later crash restarts promptly.
     */
    _armStability(proc) {
        this._clearStability();
        this._stabilityId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            RESTART_MAX_MS, () => {
                this._stabilityId = 0;
                if (this._proc === proc && !this._stopping && this._enabled)
                    this._restartDelay = RESTART_MIN_MS;
                return GLib.SOURCE_REMOVE;
            });
    }

    _clearStability() {
        if (!this._stabilityId)
            return;
        GLib.source_remove(this._stabilityId);
        this._stabilityId = 0;
    }

    _scheduleRestart() {
        if (this._restartId || !this._enabled)
            return;
        const delay = this._restartDelay;
        this._restartDelay = Math.min(delay * 2, RESTART_MAX_MS);
        this._restartId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay,
            () => {
                this._restartId = 0;
                if (this._enabled && !this._proc && !this._stopping &&
                    !this._restorePending && !this._restoreProc)
                    this._spawn();
                return GLib.SOURCE_REMOVE;
            });
    }
}

/** Start or reuse the single X11 decoration helper supervisor. */
export function startX11Decorations(binary) {
    if (!supervisor)
        supervisor = new X11DecorationSupervisor(binary);
    supervisor.start(binary);
}

/** Stop the helper and guarantee a restore of X11 tags and hints. */
export function stopX11Decorations() {
    supervisor?.stop();
}

/** Exclude Shell-owned rectangles from an X11 client's input shape. */
export function setX11InputExclusion(xid, rects) {
    supervisor?.setInputShape(xid, rects);
}

/** Set or clear the straight-edge ShapeBounding cross for one X11 window. */
export function setX11BoundingShape(xid, spec) {
    supervisor?.setBoundingShape(xid, spec);
}

/** Request a GPU decoration texture for one X11 window, or clear it. */
export function setX11Decoration(xid, spec) {
    supervisor?.setDecoration(xid, spec);
}

/**
 * Whether the X11 decoration feature is configured and enabled for the
 * current setting, DISPLAY and binary. A configured helper may still be
 * starting, restarting or held behind a pending restore.
 */
export function x11DecorationsActive() {
    return Boolean(supervisor?.isEnabled());
}

/**
 * Whether a live helper process is currently running (enabled, spawned and
 * not stopping) and can own X11 windows. Dialog watch and hint flicker
 * suppression use this liveness signal rather than the configured state.
 */
export function x11HelperAlive() {
    return Boolean(supervisor?.isHelperAlive());
}
