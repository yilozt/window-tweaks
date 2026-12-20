// Point GAppInfo launches from GNOME Shell at the decoration proxy.
//
// Only the Shell process environment changes. gnome-shell's own Wayland
// connection is already established, and D-Bus activated services (portals,
// system services) use the D-Bus/systemd environment, so they stay on Mutter.
//
// A socket path alone is not enough: a leftover socket from a crashed proxy
// looks the same as a live one, and a client launched there would fail. The
// route therefore performs a real Wayland handshake with
// `ssd-decoration-proxy --check --display NAME` before changing the launch
// environment. It retries at a low rate while the socket exists, and restores
// the previous value when the socket goes away or the setting is turned off.

import {debugLog} from './log.js';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {onProxyProcessChanged, proxyBinary, proxyDisplay,
    supervisedProxyAlive} from './proxyProcess.js';

// The settings signal and built-in proxy lifecycle events drive most changes;
// this slow timer remains only as a fallback for external proxy sockets.
const POLL_SECONDS = 5;
const PROBE_INTERVAL_MS = 3000;
const REVALIDATE_MS = 30_000;
const SOCKET_RETRY_MS = 250;
const SOCKET_RETRIES = 8;

export class LaunchRoute {
    constructor(settings, extensionPath) {
        this._settings = settings;
        this._extensionPath = extensionPath;
        this._saved = null;
        this._ready = false;
        this._probing = false;
        this._probeProcess = null;
        this._lastProbe = 0;
        this._alive = true;
        this._retryId = 0;
        this._retryGeneration = 0;
        this._socketRetries = 0;
        this._probeGeneration = 0;
        // The smoke test shortens the liveness re-check; production keeps the
        // probe traffic low while still noticing a stopped proxy.
        const revalidate = Number(
            GLib.getenv('SSD_FRAME_TEST_REVALIDATE_SECONDS') ?? 0);
        this._revalidateMs = revalidate > 0
            ? revalidate * 1000
            : REVALIDATE_MS;
        this._proxyListener = onProxyProcessChanged(
            () => this._onProxyChanged());
        this._timeout = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, POLL_SECONDS, () => {
                this.sync();
                return GLib.SOURCE_CONTINUE;
            });
        this.sync();
    }

    /**
     * The built-in supervisor changed its child. A stopped child restores the
     * previous display immediately; a fresh spawn invalidates any old probe
     * and handshakes with the new socket right away, falling back to short
     * retries instead of waiting for the slow poll.
     */
    _onProxyChanged() {
        if (!this._alive)
            return;
        if (!supervisedProxyAlive()) {
            this._cancelProbe();
            this._cancelRetry();
            this._ready = false;
            this._lastProbe = 0;
            this._socketRetries = 0;
            this._restore();
            return;
        }
        // A new child owns the display: the previous readiness and any
        // in-flight probe against the old socket are stale.
        this._cancelProbe();
        this._cancelRetry();
        this._ready = false;
        this._lastProbe = 0;
        this._socketRetries = 0;
        this.sync();
    }

    _cancelRetry() {
        this._retryGeneration++;
        if (!this._retryId)
            return;
        GLib.source_remove(this._retryId);
        this._retryId = 0;
    }

    _cancelProbe() {
        this._probeGeneration++;
        const process = this._probeProcess;
        this._probeProcess = null;
        this._probing = false;
        if (!process)
            return;
        try {
            process.force_exit();
        } catch (_e) {
            // already gone
        }
    }

    _scheduleSocketRetry() {
        if (this._retryId || !this._alive || this._ready ||
            !supervisedProxyAlive() ||
            this._socketRetries >= SOCKET_RETRIES)
            return;
        this._socketRetries++;
        const generation = this._retryGeneration;
        this._retryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            SOCKET_RETRY_MS, () => {
                if (generation !== this._retryGeneration)
                    return GLib.SOURCE_REMOVE;
                this._retryId = 0;
                if (this._alive && this._enabled())
                    this.sync();
                return GLib.SOURCE_REMOVE;
            });
    }

    _enabled() {
        return this._settings
            ? this._settings.get_boolean('route-launches')
            : true;
    }

    _display() {
        return proxyDisplay();
    }

    _binary() {
        return proxyBinary(this._extensionPath);
    }

    /** Re-evaluate the socket; safe to call on every settings change. */
    sync() {
        if (!this._alive)
            return;
        if (!this._enabled()) {
            this._cancelProbe();
            this._cancelRetry();
            this._socketRetries = 0;
            this._lastProbe = 0;
            this._ready = false;
            this._restore();
            return;
        }

        const runtime = GLib.getenv('XDG_RUNTIME_DIR');
        const display = this._display();
        if (!runtime || !display)
            return;

        const socket = `${runtime}/${display}`;
        if (!GLib.file_test(socket, GLib.FileTest.EXISTS)) {
            // A probe against a socket that just disappeared is stale; its
            // callback must not re-arm the route even if the socket returns.
            this._cancelProbe();
            this._ready = false;
            this._restore();
            this._scheduleSocketRetry();
            return;
        }

        const binary = this._binary();
        if (this._ready) {
            this._setDisplay(display);
            // A live supervised proxy is watched through its child process;
            // only external proxies need the periodic Wayland handshake.
            if (binary && !supervisedProxyAlive())
                this._probeNow(binary, display, socket, this._revalidateMs);
            return;
        }

        if (!binary) {
            // A proxy installed outside the Shell's PATH: trust the socket.
            // The readiness marker still makes the proxy withhold SSD when
            // this extension is not running, but a stale socket cannot be
            // detected without the probe binary.
            this._ready = true;
            this._setDisplay(display);
            return;
        }
        this._probeNow(binary, display, socket, PROBE_INTERVAL_MS);
    }

    _probeNow(binary, display, socket, interval) {
        const now = GLib.get_monotonic_time() / 1000;
        if (this._probing || now - this._lastProbe < interval)
            return;
        this._probing = true;
        this._lastProbe = now;
        this._probeDisplay(binary, display, socket);
    }

    _probeDisplay(binary, display, socket) {
        const generation = ++this._probeGeneration;
        try {
            const process = Gio.Subprocess.new(
                [binary, '--check', '--display', display],
                Gio.SubprocessFlags.STDOUT_SILENCE |
                Gio.SubprocessFlags.STDERR_SILENCE);
            this._probeProcess = process;
            process.wait_check_async(null, (proc, result) => {
                if (generation !== this._probeGeneration)
                    return;
                this._probing = false;
                this._probeProcess = null;
                if (!this._alive)
                    return;
                if (!this._enabled()) {
                    this._ready = false;
                    this._restore();
                    return;
                }
                let ok = false;
                try {
                    ok = proc.wait_check_finish(result);
                } catch (_e) {
                    ok = false;
                }
                if (!ok || !GLib.file_test(socket, GLib.FileTest.EXISTS)) {
                    this._ready = false;
                    this._restore();
                    this._lastProbe = 0;
                    this._scheduleSocketRetry();
                    return;
                }
                this._socketRetries = 0;
                this._ready = true;
                this._setDisplay(display);
            });
        } catch (e) {
            if (generation !== this._probeGeneration)
                return;
            this._probing = false;
            this._probeProcess = null;
            this._ready = false;
            this._lastProbe = 0;
            this._restore();
            debugLog(`[ssd-frame-shell] launch check failed: ${e}`);
            this._scheduleSocketRetry();
        }
    }

    _setDisplay(display) {
        if (GLib.getenv('WAYLAND_DISPLAY') === display)
            return;
        this._saved = GLib.getenv('WAYLAND_DISPLAY') ?? null;
        GLib.setenv('WAYLAND_DISPLAY', display, true);
        debugLog(`[ssd-frame-shell] route launches -> ${display}`);
    }

    _restore() {
        if (!this._saved)
            return;
        if (GLib.getenv('WAYLAND_DISPLAY') === this._display()) {
            GLib.setenv('WAYLAND_DISPLAY', this._saved, true);
            debugLog(`[ssd-frame-shell] restore launches -> ${this._saved}`);
        }
        this._saved = null;
    }

    destroy() {
        this._alive = false;
        this._proxyListener?.();
        this._proxyListener = null;
        this._cancelRetry();
        if (this._timeout) {
            GLib.source_remove(this._timeout);
            this._timeout = 0;
        }
        this._cancelProbe();
        this._restore();
    }
}
