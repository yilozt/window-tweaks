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

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const DEFAULT_DISPLAY = 'wayland-ssd';
const POLL_SECONDS = 1;
const PROBE_INTERVAL_MS = 3000;
const REVALIDATE_MS = 30_000;

export class LaunchRoute {
    constructor(settings) {
        this._settings = settings;
        this._saved = null;
        this._ready = false;
        this._probing = false;
        this._probeProcess = null;
        this._lastProbe = 0;
        this._alive = true;
        // The smoke test shortens the liveness re-check; production keeps the
        // probe traffic low while still noticing a stopped proxy.
        const revalidate = Number(
            GLib.getenv('SSD_FRAME_TEST_REVALIDATE_SECONDS') ?? 0);
        this._revalidateMs = revalidate > 0
            ? revalidate * 1000
            : REVALIDATE_MS;
        this._timeout = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, POLL_SECONDS, () => {
                this.sync();
                return GLib.SOURCE_CONTINUE;
            });
        this.sync();
    }

    _enabled() {
        return this._settings
            ? this._settings.get_boolean('route-launches')
            : true;
    }

    _display() {
        return GLib.getenv('SSD_FRAME_SESSION_DISPLAY') || DEFAULT_DISPLAY;
    }

    _binary() {
        const configured = GLib.getenv('SSD_DECORATION_BIN');
        if (configured && configured.length)
            return configured;
        return GLib.find_program_in_path('ssd-decoration-proxy');
    }

    /** Re-evaluate the socket; safe to call on every settings change. */
    sync() {
        if (!this._alive)
            return;
        if (!this._enabled()) {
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
            this._ready = false;
            this._restore();
            return;
        }

        const binary = this._binary();
        if (this._ready) {
            this._setDisplay(display);
            if (binary)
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
        try {
            this._probeProcess = Gio.Subprocess.new(
                [binary, '--check', '--display', display],
                Gio.SubprocessFlags.STDOUT_SILENCE |
                Gio.SubprocessFlags.STDERR_SILENCE);
            this._probeProcess.wait_check_async(null, (process, result) => {
                this._probing = false;
                this._probeProcess = null;
                if (!this._alive)
                    return;
                let ok = false;
                try {
                    ok = process.wait_check_finish(result);
                } catch (_e) {
                    ok = false;
                }
                if (!ok || !GLib.file_test(socket, GLib.FileTest.EXISTS)) {
                    this._ready = false;
                    this._restore();
                    return;
                }
                this._ready = true;
                this._setDisplay(display);
            });
        } catch (e) {
            this._probing = false;
            this._probeProcess = null;
            this._ready = false;
            this._restore();
            console.log(`[ssd-frame-shell] launch check failed: ${e}`);
        }
    }

    _setDisplay(display) {
        if (GLib.getenv('WAYLAND_DISPLAY') === display)
            return;
        this._saved = GLib.getenv('WAYLAND_DISPLAY') ?? null;
        GLib.setenv('WAYLAND_DISPLAY', display, true);
        console.log(`[ssd-frame-shell] route launches -> ${display}`);
    }

    _restore() {
        if (!this._saved)
            return;
        if (GLib.getenv('WAYLAND_DISPLAY') === this._display()) {
            GLib.setenv('WAYLAND_DISPLAY', this._saved, true);
            console.log(`[ssd-frame-shell] restore launches -> ${this._saved}`);
        }
        this._saved = null;
    }

    destroy() {
        this._alive = false;
        if (this._timeout) {
            GLib.source_remove(this._timeout);
            this._timeout = 0;
        }
        if (this._probeProcess) {
            this._probeProcess.force_exit();
            this._probeProcess = null;
        }
        this._probing = false;
        this._restore();
    }
}
