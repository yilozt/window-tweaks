// Start and supervise the X11 decoration helper from inside the Shell.
//
// The bundled ssd-decoration-proxy binary also runs as an X11 helper. It
// connects to Xwayland through the inherited DISPLAY/XAUTHORITY, clears
// Mutter's X11 frame with _MOTIF_WM_HINTS and sets _NET_WM_WINDOW_TAG on
// eligible windows so the Shell draws their frame through the same native
// Meta.Window tag path as Wayland toplevels.
//
// Unlike the Wayland proxy, stopping the helper closes no clients: it clears
// tags and restores the X11 hints so Mutter decorates the windows again.
// Every disable stops it, including a bypassing disable, and a crashed helper
// is restarted with bounded backoff while enabled. `--exit-with-parent` ends
// the child when GNOME Shell itself exits.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {debugLog, isDebugLoggingEnabled} from '../../infra/log.js';

const RESTART_MIN_MS = 1000;
const RESTART_MAX_MS = 5000;
const STOP_GRACE_MS = 1000;
const SIGTERM = 15;
const HELPER_ARGS = ['--x11-decorations', '--exit-with-parent'];

class X11DecorationSupervisor {
    constructor(binary) {
        this._binary = binary;
        this._proc = null;
        this._enabled = false;
        this._stopping = false;
        this._spawnAfterStop = false;
        this._restartId = 0;
        this._restartDelay = RESTART_MIN_MS;
        this._stopTimerId = 0;
    }

    start(binary) {
        this._binary = binary;
        this._enabled = true;
        this._restartDelay = RESTART_MIN_MS;
        if (this._restartId) {
            GLib.source_remove(this._restartId);
            this._restartId = 0;
        }
        if (this._proc) {
            // A process from this enable is already running; a process that
            // is still stopping is replaced as soon as it exits.
            if (this._stopping)
                this._spawnAfterStop = true;
            return;
        }
        this._stopping = false;
        this._spawnAfterStop = false;
        this._spawn();
    }

    stop() {
        this._enabled = false;
        this._spawnAfterStop = false;
        if (this._restartId) {
            GLib.source_remove(this._restartId);
            this._restartId = 0;
        }
        this._restartDelay = RESTART_MIN_MS;
        if (this._stopping)
            return;
        const proc = this._proc;
        if (!proc)
            return;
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
                    try {
                        this._proc?.force_exit();
                    } catch (_e) {
                        // already gone
                    }
                    return GLib.SOURCE_REMOVE;
                });
        }
    }

    _spawn() {
        if (this._proc || !this._enabled)
            return;
        let proc = null;
        let launcher = null;
        try {
            launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE |
                    Gio.SubprocessFlags.STDERR_PIPE,
            });
            launcher.setenv('SSD_DECORATION_DEBUG',
                isDebugLoggingEnabled() ? '1' : '0', true);
            proc = launcher.spawnv([this._binary, ...HELPER_ARGS]);
            launcher.run_dispose?.();
            launcher = null;
        } catch (e) {
            try {
                launcher?.run_dispose?.();
            } catch (_e2) {
                // already disposed
            }
            debugLog(`[window-tweaks] could not start x11 decorations: ${e}`);
            this._scheduleRestart();
            return;
        }
        this._proc = proc;
        debugLog(`[window-tweaks] x11 decorations started ${this._binary}`);
        proc.wait_async(null, (_process, result) =>
            this._onExit(proc, result));
        this._readOutput(proc.get_stdout_pipe());
        this._readOutput(proc.get_stderr_pipe());
    }

    /**
     * Drain the helper's output so a quiet debug setting never lets the pipe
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
                        debugLog('[window-tweaks] x11 output read failed: ' +
                            `${e}`);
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
        if (this._proc !== proc)
            return;
        this._proc = null;
        if (this._stopTimerId) {
            GLib.source_remove(this._stopTimerId);
            this._stopTimerId = 0;
        }
        const stopping = this._stopping;
        this._stopping = false;
        if (stopping) {
            if (this._enabled && this._spawnAfterStop) {
                this._spawnAfterStop = false;
                this._spawn();
            } else {
                this._spawnAfterStop = false;
                debugLog('[window-tweaks] x11 decorations stopped');
            }
            return;
        }
        if (!this._enabled)
            return;
        debugLog('[window-tweaks] x11 decorations exited; restarting');
        this._scheduleRestart();
    }

    _scheduleRestart() {
        if (this._restartId || !this._enabled)
            return;
        const delay = this._restartDelay;
        this._restartDelay = Math.min(delay * 2, RESTART_MAX_MS);
        this._restartId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay,
            () => {
                this._restartId = 0;
                if (this._enabled && !this._proc && !this._stopping)
                    this._spawn();
                return GLib.SOURCE_REMOVE;
            });
    }
}

let supervisor = null;

/** Start or reuse the single X11 decoration helper supervisor. */
export function startX11Decorations(binary) {
    if (!supervisor)
        supervisor = new X11DecorationSupervisor(binary);
    supervisor.start(binary);
}

/** Stop the helper so it restores X11 tags and Mutter's decorations. */
export function stopX11Decorations() {
    supervisor?.stop();
}
