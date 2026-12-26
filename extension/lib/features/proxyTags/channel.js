// GNOME Shell 46-48 proxy/X11-helper window-tag channel.
//
// The extension passes a connected descriptor (`SSD_FRAME_TAG_FD=3`) to the
// decoration proxy and X11 helper when it starts them. They write
// newline-delimited JSON frames with the live tag entries; this module reads
// them, caches the latest entries per proxy PID and notifies subscribers. The
// channel and its cache live at module scope so they survive an extension
// disable/enable while the proxy/helper stays alive; a restart rebuilds both.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GioUnix from 'gi://GioUnix';

import {ProxyTagCache, parseProxyTagFrame} from '../../core/tagMatcher.js';
import {debugLog} from '../../infra/log.js';

export const TAG_FD_TARGET = 3;
export const TAG_FD_ENV = 'SSD_FRAME_TAG_FD';

const tagChannelListeners = new Set();
const tagChannels = new Set();

function notifyTagChannel(proxyPid, change = undefined) {
    for (const listener of [...tagChannelListeners]) {
        try {
            if (change === undefined)
                listener(proxyPid);
            else
                listener(proxyPid, change);
        } catch (e) {
            debugLog(`[window-tweaks] tag channel listener failed: ${e}`);
        }
    }
}

/**
 * Subscribe to tag channel updates (full or incremental frames, and
 * disconnect cleanup). The callback receives the affected proxy PID and, for
 * incremental frames only, an optional `{entries, removed}` delta. Full frames
 * and disconnects omit the delta; callers read `tagChannelEntriesFor()` then.
 */
export function subscribeTagChannel(listener) {
    if (typeof listener !== 'function')
        return () => {};
    tagChannelListeners.add(listener);
    return () => tagChannelListeners.delete(listener);
}

function compareEntries(a, b) {
    return a.proxyPid - b.proxyPid ||
        a.client - b.client ||
        a.win - b.win ||
        (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0);
}

/** The cached tag entries of every live proxy and helper channel. */
export function tagChannelSnapshot() {
    const entries = [];
    for (const channel of tagChannels)
        entries.push(...channel.snapshot());
    entries.sort(compareEntries);
    return entries;
}

/** The cached tag entries of one proxy PID across every live channel. */
export function tagChannelEntriesFor(proxyPid) {
    const pid = Number(proxyPid);
    if (!Number.isInteger(pid) || pid <= 0)
        return [];
    // Live proxy/helper PIDs are unique, so the normal path touches one
    // channel without allocating and sorting an aggregate array.
    let owner = null;
    let multiple = false;
    for (const channel of tagChannels) {
        if (!channel.ownsProxy(pid))
            continue;
        if (owner) {
            multiple = true;
            break;
        }
        owner = channel;
    }
    if (!multiple)
        return owner ? owner.entriesFor(pid) : [];
    const entries = [];
    for (const channel of tagChannels)
        entries.push(...channel.entriesFor(pid));
    entries.sort(compareEntries);
    return entries;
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
    constructor(readFd, proxyPid, {matchBy = 'proxy'} = {}) {
        this._proxyPid = Number(proxyPid) || 0;
        this._matchBy = matchBy === 'xid' ? 'xid' : 'proxy';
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
        const frame = parseProxyTagFrame(line, {
            proxyPid: this._proxyPid,
            matchBy: this._matchBy,
        });
        if (!frame)
            return;
        const proxyPid = frame.proxyPid;
        this._proxyPids.add(proxyPid);
        if (this._cache.applyFrame(frame)) {
            const change = frame.full ? undefined : {
                entries: frame.entries,
                removed: frame.removed,
            };
            notifyTagChannel(proxyPid, change);
        }
    }

    get closed() {
        return this._closed;
    }

    close() {
        if (this._closed)
            return;
        this._closed = true;
        tagChannels.delete(this);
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
    }

    snapshot() {
        return this._cache.snapshot();
    }

    ownsProxy(proxyPid) {
        const pid = Number(proxyPid);
        if (!Number.isInteger(pid) || pid <= 0)
            return false;
        return this._proxyPid === pid || this._cache.hasProxy(pid);
    }

    entriesFor(proxyPid) {
        return this._cache.entriesFor(proxyPid);
    }
}

/**
 * Attach the read end of a newly spawned proxy or X11 helper tag channel.
 * `matchBy: 'xid'` entries carry their X11 XID as `matchXid`; the default
 * keeps the Wayland proxy's owner-PID matching.
 */
export function attachTagChannel(readFd, proxyPid, {matchBy = 'proxy'} = {}) {
    const channel = new TagChannel(readFd, proxyPid, {matchBy});
    if (!channel.closed)
        tagChannels.add(channel);
    return channel;
}
