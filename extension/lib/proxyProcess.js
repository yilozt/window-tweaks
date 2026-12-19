// Start and supervise the decoration proxy from inside the Shell extension.
//
// The extension owns the proxy process for the whole time it is enabled:
// the proxy listens on $XDG_RUNTIME_DIR/<display> (wayland-ssd by default),
// connects to Mutter's original display, and exits when this extension is
// disabled or the Shell process dies. No systemd user unit or login autostart
// entry is involved.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const DEFAULT_DISPLAY = 'wayland-ssd';
const RESTART_MIN_MS = 1000;
const RESTART_MAX_MS = 5000;
const STOP_GRACE_MS = 1000;
const SIGTERM = 15;

/** The client-facing display name the extension's proxy listens on. */
export function proxyDisplay() {
    return GLib.getenv('SSD_FRAME_SESSION_DISPLAY') || DEFAULT_DISPLAY;
}

/**
 * The proxy executable. Tests and manual runs can point SSD_DECORATION_BIN
 * at a build; installed extensions carry it in bin/ssd-decoration-proxy.
 */
export function proxyBinary(extensionPath) {
    const configured = GLib.getenv('SSD_DECORATION_BIN');
    if (configured && configured.length)
        return configured;
    if (!extensionPath)
        return null;
    const path = GLib.build_filenamev([
        extensionPath, 'bin', 'ssd-decoration-proxy',
    ]);
    if (GLib.file_test(path, GLib.FileTest.IS_REGULAR) &&
        GLib.file_test(path, GLib.FileTest.IS_EXECUTABLE))
        return path;
    return null;
}

export class SessionProxy {
    /**
     * @param {string} extensionPath extension directory containing bin/
     * @param {string|null} upstream Mutter's WAYLAND_DISPLAY before routing
     */
    constructor(extensionPath, upstream) {
        this._extensionPath = extensionPath;
        this._upstream = upstream;
        this._display = proxyDisplay();
        this._proc = null;
        this._stopping = false;
        this._destroyed = false;
        this._restartId = 0;
        this._restartDelay = RESTART_MIN_MS;
        this._stopTimerId = 0;
    }

    _socketPath() {
        const runtime = GLib.get_user_runtime_dir();
        return runtime ? GLib.build_filenamev([runtime, this._display]) : null;
    }

    start() {
        if (this._destroyed || this._proc || this._stopping)
            return;
        if (!this._upstream || this._upstream === this._display) {
            console.log('[ssd-frame-shell] proxy not started: ' +
                `invalid upstream display "${this._upstream ?? ''}"`);
            return;
        }
        const binary = proxyBinary(this._extensionPath);
        if (!binary) {
            console.log('[ssd-frame-shell] proxy binary not found; ' +
                'relying on an external proxy if present');
            return;
        }
        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.NONE,
            });
            launcher.setenv('SSD_DECORATION_UPSTREAM', this._upstream, true);
            launcher.setenv('WAYLAND_DISPLAY', this._upstream, true);
            const proc = launcher.spawnv([
                binary, '--listen', this._display, '--exit-with-parent',
            ]);
            this._proc = proc;
            console.log('[ssd-frame-shell] proxy started ' +
                `${binary} (${this._display} -> ${this._upstream})`);
            proc.wait_async(null, (_process, result) =>
                this._onExit(proc, result));
        } catch (e) {
            console.log(`[ssd-frame-shell] could not start proxy: ${e}`);
            this._scheduleRestart();
        }
    }

    _onExit(proc, result) {
        try {
            proc.wait_finish(result);
        } catch (_e) {
            // killed or already reaped
        }
        if (this._proc !== proc)
            return;
        this._proc = null;
        if (this._stopTimerId) {
            GLib.source_remove(this._stopTimerId);
            this._stopTimerId = 0;
        }
        if (this._destroyed || this._stopping) {
            this._removeSocket();
            return;
        }
        console.log('[ssd-frame-shell] proxy exited; restarting');
        this._scheduleRestart();
    }

    _scheduleRestart() {
        if (this._destroyed || this._stopping || this._restartId)
            return;
        const delay = this._restartDelay;
        this._restartDelay = Math.min(delay * 2, RESTART_MAX_MS);
        this._restartId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._restartId = 0;
            this.start();
            return GLib.SOURCE_REMOVE;
        });
    }

    _removeSocket() {
        const path = this._socketPath();
        if (!path)
            return;
        try {
            Gio.File.new_for_path(path).delete(null);
        } catch (_e) {
            // already gone
        }
    }

    stop() {
        if (this._stopping)
            return;
        this._stopping = true;
        if (this._restartId) {
            GLib.source_remove(this._restartId);
            this._restartId = 0;
        }
        const proc = this._proc;
        if (!proc) {
            this._removeSocket();
            return;
        }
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
                    try {
                        proc.force_exit();
                    } catch (_e) {
                        // already gone
                    }
                    return GLib.SOURCE_REMOVE;
                });
        }
    }

    destroy() {
        this._destroyed = true;
        this.stop();
    }
}
