// GNOME Shell 46-48 proxy window-tag channel.
//
// The extension passes a connected descriptor (`SSD_FRAME_TAG_FD=3`) to the
// decoration proxy when it starts it. The proxy writes newline-delimited JSON
// frames with the live tag entries; this module reads them, caches the latest
// entries per proxy PID and notifies subscribers. The channel and its cache
// live at module scope so they survive an extension disable/enable while the
// proxy stays alive; a proxy restart rebuilds both.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GioUnix from 'gi://GioUnix';

import {ProxyTagCache, parseProxyTagFrame} from '../../core/tagMatcher.js';
import {debugLog} from '../../infra/log.js';

export const TAG_FD_TARGET = 3;
export const TAG_FD_ENV = 'SSD_FRAME_TAG_FD';

const tagChannelListeners = new Set();
let tagChannel = null;

function notifyTagChannel(proxyPid) {
    for (const listener of [...tagChannelListeners]) {
        try {
            listener(proxyPid);
        } catch (e) {
            debugLog(`[window-tweaks] tag channel listener failed: ${e}`);
        }
    }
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

/** Close a tag-channel descriptor. */
export function closeTagChannelFd(fd) {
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
export function createTagChannelPair() {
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
            closeTagChannelFd(readFd);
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
                closeTagChannelFd(readFd);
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

/** Attach the read end of a newly spawned proxy's tag channel. */
export function attachTagChannel(readFd, proxyPid) {
    const channel = new TagChannel(readFd, proxyPid);
    tagChannel = channel;
    return channel;
}
