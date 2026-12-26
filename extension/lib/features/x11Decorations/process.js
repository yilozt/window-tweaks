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
//
// A one-shot `--x11-restore` run follows every stop, even when the helper
// already exited or had to be force-killed. It is idempotent and guarantees
// that windows left behind by a dead helper regain Mutter's decorations. A
// re-enable waits for the restore to exit before a new helper starts, so the
// restore cannot delete a freshly acquired tag.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {debugLog, isDebugLoggingEnabled} from '../../infra/log.js';

const RESTART_MIN_MS = 1000;
const RESTART_MAX_MS = 5000;
const STOP_GRACE_MS = 1000;
const RESTORE_FALLBACK_MS = 250;
const SIGTERM = 15;
const HELPER_ARGS = ['--x11-decorations', '--exit-with-parent'];
const RESTORE_ARGS = ['--x11-restore'];

class X11DecorationSupervisor {
    constructor(binary) {
        this._binary = binary;
        this._proc = null;
        this._enabled = false;
        this._stopping = false;
        this._needsRestore = false;
        this._restartId = 0;
        this._restartDelay = RESTART_MIN_MS;
        this._stopTimerId = 0;
        this._restoreFallbackId = 0;
        this._restoreProc = null;
    }

    start(binary) {
        this._binary = binary;
        this._enabled = true;
        this._restartDelay = RESTART_MIN_MS;
        if (this._restartId) {
            GLib.source_remove(this._restartId);
            this._restartId = 0;
        }
        if (this._proc || this._restoreProc)
            return;
        this._stopping = false;
        this._spawn();
    }

    stop() {
        this._enabled = false;
        if (this._restartId) {
            GLib.source_remove(this._restartId);
            this._restartId = 0;
        }
        this._restartDelay = RESTART_MIN_MS;
        const proc = this._proc;
        if (proc) {
            if (this._stopping)
                return;
            this._beginStop(proc);
            return;
        }
        if (this._restoreProc)
            return;
        this._requestRestore();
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
                    this._scheduleRestoreFallback(proc);
                    return GLib.SOURCE_REMOVE;
                });
        }
    }

    _scheduleRestoreFallback(proc) {
        if (this._restoreFallbackId)
            return;
        this._restoreFallbackId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            RESTORE_FALLBACK_MS, () => {
                this._restoreFallbackId = 0;
                this._finishHelperExit(proc);
                return GLib.SOURCE_REMOVE;
            });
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
        if (this._proc || !this._enabled)
            return;
        let proc = null;
        try {
            proc = this._launch(HELPER_ARGS);
        } catch (e) {
            debugLog(`[window-tweaks] could not start x11 decorations: ${e}`);
            this._scheduleRestart();
            return;
        }
        this._proc = proc;
        this._needsRestore = true;
        debugLog(`[window-tweaks] x11 decorations started ${this._binary}`);
        proc.wait_async(null, (_process, result) =>
            this._onExit(proc, result));
        this._readOutput(proc.get_stdout_pipe());
        this._readOutput(proc.get_stderr_pipe());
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
        if (this._stopTimerId) {
            GLib.source_remove(this._stopTimerId);
            this._stopTimerId = 0;
        }
        if (this._restoreFallbackId) {
            GLib.source_remove(this._restoreFallbackId);
            this._restoreFallbackId = 0;
        }
        const stopping = this._stopping;
        this._stopping = false;
        if (stopping) {
            debugLog('[window-tweaks] x11 decorations stopped');
            this._requestRestore();
            this._flushStart();
            return;
        }
        if (!this._enabled) {
            this._requestRestore();
            this._flushStart();
            return;
        }
        debugLog('[window-tweaks] x11 decorations exited; restarting');
        this._scheduleRestart();
    }

    _requestRestore() {
        if (this._restoreProc || !this._needsRestore)
            return;
        this._needsRestore = false;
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
            return;
        }
        this._restoreProc = proc;
        debugLog('[window-tweaks] x11 restore started');
        proc.wait_async(null, (_process, result) =>
            this._onRestoreExit(proc, result));
        this._readOutput(proc.get_stdout_pipe());
        this._readOutput(proc.get_stderr_pipe());
    }

    _onRestoreExit(proc, result) {
        let status = 'finished';
        try {
            proc.wait_finish(result);
            if (!(proc.get_successful?.() ?? true))
                status = 'failed';
        } catch (e) {
            status = `failed: ${e}`;
        }
        if (this._restoreProc !== proc)
            return;
        this._restoreProc = null;
        debugLog(`[window-tweaks] x11 restore ${status}`);
        this._flushStart();
    }

    _flushStart() {
        if (!this._enabled || this._proc || this._stopping ||
            this._restoreProc)
            return;
        this._spawn();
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

/** Stop the helper and guarantee a restore of X11 tags and hints. */
export function stopX11Decorations() {
    supervisor?.stop();
}
