// Start and supervise the decoration proxy from inside the Shell extension.
//
// The proxy listens on $XDG_RUNTIME_DIR/<display> (wayland-ssd by default)
// and connects to Mutter's original display. It moves out of Mutter's way
// while advertising server-side decorations to its clients.
//
// The proxy is also every connected client's Wayland display: a client is
// connected to the proxy socket, not directly to Mutter. Killing the proxy
// closes every connection and terminates every SSD application. A confirmed
// disable therefore stops the proxy after the user has seen the managed apps
// and confirmed closing them. A disable that bypasses that confirmation (for
// example Shell shutdown, a session-mode change or another extension's
// rebase) only detaches: the supervisor stays alive so connected clients are
// not silently killed, new clients negotiate CSD because the readiness marker
// is gone, and open SSD windows regain their frame on the next enable. A
// crashed proxy is still restarted with bounded backoff.
// `--exit-with-parent` ends the child when GNOME Shell itself exits, which
// ends the Wayland session anyway.
//
// The proxy receives a connected descriptor (`SSD_FRAME_TAG_FD=3`) for its
// window tag channel on every supported Shell. On 46-48 the channel carries
// the decoration tags; on 49+ the native tag protocol carries tags and the
// channel provides the client PID/toplevel metadata that Mutter cannot expose
// through a proxied Wayland surface. The channel and its latest entries live
// in features/proxyTags/channel.js, so they survive a detach/re-enable of the
// extension while the proxy stays alive; a proxy restart rebuilds both.

import {debugLog, isDebugLoggingEnabled} from '../../infra/log.js';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    TAG_FD_ENV,
    TAG_FD_TARGET,
    attachTagChannel,
    closeTagChannelFd,
    createTagChannelPair,
} from '../proxyTags/channel.js';

const DEFAULT_DISPLAY = 'wayland-ssd';
const RESTART_MIN_MS = 1000;
const RESTART_MAX_MS = 5000;
const STOP_GRACE_MS = 1000;
const SIGTERM = 15;

const processListeners = new Set();

function notifyProxyProcessChanged() {
    for (const listener of [...processListeners]) {
        try {
            listener();
        } catch (_e) {
            // A listener must not break proxy supervision.
        }
    }
}

/** Whether the in-process supervisor owns a live proxy child. */
export function supervisedProxyAlive() {
    return Boolean(supervisor?.isAlive?.());
}

/**
 * Observe built-in proxy spawn and exit events. Returns a disconnect callback;
 * external proxies never trigger this and still use the socket probe.
 */
export function onProxyProcessChanged(listener) {
    if (typeof listener !== 'function')
        return () => {};
    processListeners.add(listener);
    return () => processListeners.delete(listener);
}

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

/**
 * One proxy supervisor per Shell process. It is intentionally module state,
 * not an extension instance field: the Wayland connections owned by the
 * proxy outlive any one enable/disable cycle of the extension.
 */
class ProxySupervisor {
    constructor(extensionPath, upstream, display) {
        this._extensionPath = extensionPath;
        this._upstream = upstream;
        this._display = display;
        this._proc = null;
        this._tagChannel = null;
        this._restartId = 0;
        this._restartDelay = RESTART_MIN_MS;
        this._stopping = false;
        this._stopTimerId = 0;
    }

    _socketPath() {
        const runtime = GLib.get_user_runtime_dir();
        return runtime ? GLib.build_filenamev([runtime, this._display]) : null;
    }

    _closeTagChannel() {
        const channel = this._tagChannel;
        this._tagChannel = null;
        channel?.close();
    }

    isAlive() {
        return Boolean(this._proc && !this._stopping);
    }

    ensure() {
        if (this._proc || this._restartId)
            return;
        this._spawn();
    }

    _spawn() {
        if (!this._upstream || this._upstream === this._display) {
            debugLog('[window-tweaks] proxy not started: ' +
                `invalid upstream display "${this._upstream ?? ''}"`);
            return;
        }
        const binary = proxyBinary(this._extensionPath);
        if (!binary) {
            debugLog('[window-tweaks] proxy binary not found; ' +
                'relying on an external proxy if present');
            return;
        }
        let readFd = -1;
        let writeFd = -1;
        let launcher = null;
        try {
            try {
                [readFd, writeFd] = createTagChannelPair();
            } catch (e) {
                debugLog(`[window-tweaks] tag channel unavailable: ${e}`);
                readFd = writeFd = -1;
            }
            launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE |
                    Gio.SubprocessFlags.STDERR_PIPE,
            });
            launcher.setenv('SSD_DECORATION_UPSTREAM', this._upstream, true);
            launcher.setenv('WAYLAND_DISPLAY', this._upstream, true);
            launcher.setenv('SSD_DECORATION_DEBUG',
                isDebugLoggingEnabled() ? '1' : '0', true);
            if (writeFd >= 0) {
                launcher.take_fd(writeFd, TAG_FD_TARGET);
                writeFd = -1;
                launcher.setenv(TAG_FD_ENV, String(TAG_FD_TARGET), true);
            }
            const proc = launcher.spawnv([
                binary, '--listen', this._display, '--exit-with-parent',
            ]);
            launcher.run_dispose?.();
            launcher = null;
            this._proc = proc;
            if (readFd >= 0) {
                this._closeTagChannel();
                const channel = attachTagChannel(readFd,
                    proc.get_identifier());
                readFd = -1;
                this._tagChannel = channel;
            }
            this._readProxyOutput(proc.get_stdout_pipe());
            this._readProxyOutput(proc.get_stderr_pipe());
            debugLog('[window-tweaks] proxy started ' +
                `${binary} (${this._display} -> ${this._upstream})`);
            proc.wait_async(null, (_process, result) =>
                this._onExit(proc, result));
            notifyProxyProcessChanged();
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
            debugLog(`[window-tweaks] could not start proxy: ${e}`);
            this._scheduleRestart();
        }
    }

    /**
     * Drain the proxy's stdout/stderr so a quiet debug setting never lets the
     * pipe fill, and forward its protocol/event diagnostics only while debug
     * logging is enabled in the preferences window.
     */
    _readProxyOutput(stream) {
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
                        debugLog(`[window-tweaks] proxy output read failed: ${e}`);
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
            this._closeTagChannel();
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
                        this._proc?.force_exit();
                    } catch (_e) {
                        // already gone
                    }
                    return GLib.SOURCE_REMOVE;
                });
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
        this._closeTagChannel();
        if (this._stopTimerId) {
            GLib.source_remove(this._stopTimerId);
            this._stopTimerId = 0;
        }
        if (this._stopping) {
            // Remove the stale socket only when no replacement supervisor
            // owns the name; a re-enable may already be starting a new proxy.
            if (!supervisor)
                this._removeSocket();
            notifyProxyProcessChanged();
            return;
        }
        debugLog('[window-tweaks] proxy exited; restarting');
        this._scheduleRestart();
        notifyProxyProcessChanged();
    }

    _scheduleRestart() {
        if (this._restartId)
            return;
        const delay = this._restartDelay;
        this._restartDelay = Math.min(delay * 2, RESTART_MAX_MS);
        this._restartId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._restartId = 0;
            this.ensure();
            return GLib.SOURCE_REMOVE;
        });
    }
}

let supervisor = null;

/**
 * Stop the supervised proxy and close every connected SSD client. Used only
 * after the user confirmed the disable dialog; the clients lose their Wayland
 * display connection by design.
 */
export function stopSessionProxy() {
    const current = supervisor;
    supervisor = null;
    current?.stop();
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
        this._destroyed = false;
    }

    start() {
        if (this._destroyed)
            return;
        if (supervisor) {
            debugLog('[window-tweaks] proxy already running ' +
                `(${this._display} -> ${this._upstream})`);
            supervisor.ensure();
            return;
        }
        supervisor = new ProxySupervisor(this._extensionPath, this._upstream,
            this._display);
        supervisor.ensure();
    }

    /**
     * Detach from the proxy without stopping it when a disable bypassed the
     * confirmation dialog. Connected clients keep their Wayland connection;
     * with the readiness marker removed, clients that connect while the
     * extension is disabled negotiate CSD, and open SSD windows get their
     * Shell frame back on the next enable.
     */
    destroy() {
        this._destroyed = true;
        debugLog('[window-tweaks] proxy kept alive for connected clients');
    }
}
