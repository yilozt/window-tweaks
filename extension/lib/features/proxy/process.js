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
// On GNOME Shell 46-48 the proxy also receives a connected descriptor
// (`SSD_FRAME_TAG_FD=3`) for its window tag channel. The channel and its
// latest entries live here at module scope, so they survive a detach/re-enable
// of the extension while the proxy stays alive; a proxy restart rebuilds both.

import {debugLog, isDebugLoggingEnabled} from '../../infra/log.js';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GioUnix from 'gi://GioUnix';

import {CAPS} from '../../compat/runtime.js';
import {ProxyTagCache, parseProxyTagFrame} from '../../compat/tagsPure.js';

const DEFAULT_DISPLAY = 'wayland-ssd';
const RESTART_MIN_MS = 1000;
const RESTART_MAX_MS = 5000;
const STOP_GRACE_MS = 1000;
const SIGTERM = 15;
const TAG_FD_TARGET = 3;
const TAG_FD_ENV = 'SSD_FRAME_TAG_FD';

const processListeners = new Set();
const tagChannelListeners = new Set();
let tagChannel = null;

function notifyProxyProcessChanged() {
    for (const listener of [...processListeners]) {
        try {
            listener();
        } catch (_e) {
            // A listener must not break proxy supervision.
        }
    }
}

function notifyTagChannel(proxyPid) {
    for (const listener of [...tagChannelListeners]) {
        try {
            listener(proxyPid);
        } catch (e) {
            debugLog(`[window-tweaks] tag channel listener failed: ${e}`);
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

/**
 * Subscribe to tag channel updates (full or incremental frames, and
 * disconnect cleanup). The callback receives the affected proxy PID; the
 * latest entries are read through `tagChannelEntriesFor()`.
 */
export function subscribeTagChannel(listener) {
    if (typeof listener !== 'function')
        return () => {};
    tagChannelListeners.add(listener);
    return () => tagChannelListeners.delete(listener);
}

/** The cached tag entries of every live proxy. */
export function tagChannelSnapshot() {
    return tagChannel?.snapshot() ?? [];
}

/** The cached tag entries of one proxy PID. */
export function tagChannelEntriesFor(proxyPid) {
    return tagChannel?.entriesFor(proxyPid) ?? [];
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

function closeFd(fd) {
    if (fd === undefined || fd === null || fd < 0)
        return;
    try {
        GioUnix.InputStream.new(fd, true).close(null);
    } catch (_e) {
        // already closed
    }
}

function dupFd(fd) {
    const list = new Gio.UnixFDList();
    list.append(fd);
    const [duplicate] = list.steal_fds();
    if (duplicate === undefined || duplicate < 0)
        throw new Error('could not duplicate a descriptor');
    return duplicate;
}

/**
 * Create a connected AF_UNIX socket pair without a filesystem name. The
 * descriptors are close-on-exec duplicates owned by the caller; the original
 * Gio.Socket wrappers are closed immediately.
 */
function createTagChannelPair() {
    const name = `wt-tag-${GLib.get_monotonic_time()}-` +
        `${Math.floor(Math.random() * 0x100000000).toString(36)}`;
    const address = Gio.UnixSocketAddress.new_with_type(name,
        Gio.UnixSocketAddressType.ABSTRACT);
    const server = Gio.Socket.new(Gio.SocketFamily.UNIX,
        Gio.SocketType.STREAM, Gio.SocketProtocol.DEFAULT);
    const client = Gio.Socket.new(Gio.SocketFamily.UNIX,
        Gio.SocketType.STREAM, Gio.SocketProtocol.DEFAULT);
    let accepted = null;
    try {
        server.bind(address, false);
        server.listen();
        client.connect(address, null);
        accepted = server.accept(null);
        const readFd = dupFd(client.get_fd());
        let writeFd = -1;
        try {
            writeFd = dupFd(accepted.get_fd());
        } catch (e) {
            closeFd(readFd);
            throw e;
        }
        return [readFd, writeFd];
    } finally {
        try {
            accepted?.close();
        } catch (_e) {
            // already closed
        }
        try {
            client.close();
        } catch (_e) {
            // already closed
        }
        try {
            server.close();
        } catch (_e) {
            // already closed
        }
    }
}

/**
 * Reads newline-delimited tag frames from one proxy child, caches the latest
 * entries and notifies subscribers when a proxy's entries change or its
 * channel disconnects.
 */
class TagChannel {
    constructor(readFd, proxyPid) {
        this._proxyPid = Number(proxyPid) || 0;
        this._proxyPids = new Set();
        this._cache = new ProxyTagCache();
        this._stream = null;
        this._input = null;
        this._closed = false;
        try {
            this._stream = GioUnix.InputStream.new(readFd, true);
            this._input = new Gio.DataInputStream({
                base_stream: this._stream,
            });
        } catch (e) {
            debugLog(`[window-tweaks] tag channel setup failed: ${e}`);
            if (!this._stream)
                closeFd(readFd);
            this.close();
            return;
        }
        this._readLine();
    }

    _readLine() {
        if (this._closed || !this._input)
            return;
        this._input.read_line_async(GLib.PRIORITY_DEFAULT, null,
            (source, result) => {
                if (this._closed)
                    return;
                let line = null;
                try {
                    [line] = source.read_line_finish_utf8(result);
                } catch (e) {
                    debugLog(`[window-tweaks] tag channel read failed: ${e}`);
                    this.close();
                    return;
                }
                if (line === null || line === undefined) {
                    this.close();
                    return;
                }
                this._onLine(line);
                this._readLine();
            });
    }

    _onLine(line) {
        const frame = parseProxyTagFrame(line, {proxyPid: this._proxyPid});
        if (!frame)
            return;
        const proxyPid = frame.proxyPid;
        this._proxyPids.add(proxyPid);
        if (this._cache.applyFrame(frame))
            notifyTagChannel(proxyPid);
    }

    close() {
        if (this._closed)
            return;
        this._closed = true;
        try {
            this._input?.close(null);
        } catch (_e) {
            // already closed
        }
        try {
            this._stream?.close(null);
        } catch (_e) {
            // already closed
        }
        const pids = new Set(this._proxyPids);
        if (this._proxyPid > 0)
            pids.add(this._proxyPid);
        this._proxyPids.clear();
        for (const proxyPid of pids) {
            if (this._cache.removeProxy(proxyPid))
                notifyTagChannel(proxyPid);
        }
        this._cache.clear();
        if (tagChannel === this)
            tagChannel = null;
    }

    snapshot() {
        return this._cache.snapshot();
    }

    entriesFor(proxyPid) {
        return this._cache.entriesFor(proxyPid);
    }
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
            if (!CAPS.nativeWindowTags) {
                try {
                    [readFd, writeFd] = createTagChannelPair();
                } catch (e) {
                    debugLog(`[window-tweaks] tag channel unavailable: ${e}`);
                    readFd = writeFd = -1;
                }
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
                const channel = new TagChannel(readFd,
                    proc.get_identifier());
                readFd = -1;
                this._tagChannel = channel;
                tagChannel = channel;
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
                closeFd(writeFd);
            if (readFd >= 0)
                closeFd(readFd);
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
