// Proxy window tag source for GNOME Shell 46-48.
//
// GNOME Shell 46-48 has no native tag protocol. The extension passes a tag
// channel descriptor to the decoration proxy and receives full/incremental
// frames with the live entries. This source matches entries to watched
// windows by the proxy PID (what Mutter reports for proxied surfaces),
// app_id/title and geometry. Matching is push-driven: proxy frames update the
// affected proxy only, and window changes trigger a match for that window's
// proxy PID.

import {matchProxyTags, normalizeAppId} from '../../core/tagMatcher.js';
import {
    subscribeTagChannel,
    tagChannelEntriesFor,
    tagChannelSnapshot,
} from './channel.js';

function snapshotWindow(win, order) {
    let pid = 0;
    let title = '';
    let width = 0;
    let height = 0;
    const appIds = [];
    try {
        pid = Number(win.get_pid?.() ?? 0) || 0;
        title = String(win.get_title?.() ?? '');
        const frame = win.get_frame_rect?.();
        if (frame) {
            width = Number(frame.width) || 0;
            height = Number(frame.height) || 0;
        }
        for (const id of [
            win.get_wm_class?.(),
            win.get_wm_class_instance?.(),
            win.get_gtk_application_id?.(),
            win.get_sandboxed_app_id?.(),
        ]) {
            if (id)
                appIds.push(String(id));
        }
    } catch (_e) {
        // A closing window may refuse a property.
    }
    const id = Number(win.get_id?.() ?? order);
    return {
        key: win,
        order: Number.isFinite(id) ? id : order,
        pid,
        appIds,
        appIdsLower: appIds.map(normalizeAppId),
        title,
        width,
        height,
    };
}

function refreshGeometry(snapshot) {
    try {
        const frame = snapshot.key.get_frame_rect?.();
        if (!frame)
            return;
        snapshot.width = Number(frame.width) || 0;
        snapshot.height = Number(frame.height) || 0;
    } catch (_e) {
        // A closing window may refuse a property.
    }
}

/**
 * Per-tracker proxy tag lookup. The tracker talks to this through the same
 * interface as NativeTagSource; tag changes are delivered through the
 * optional `onChange(changedWindows)` callback.
 */
export class ProxyTagSource {
    constructor({onChange = null} = {}) {
        this._onChange = onChange;
        this._enabled = false;
        this._tags = new Map();
        this._snapshots = new Map();
        this._byPid = new Map();
        this._entriesByPid = new Map();
        this._unsubscribe = null;
    }

    enable() {
        this._enabled = true;
        this._clear();
        const entries = tagChannelSnapshot();
        if (entries.length)
            this._loadEntries(entries);
        this._unsubscribe = subscribeTagChannel(proxyPid =>
            this._onProxyChanged(proxyPid));
    }

    disable() {
        this._enabled = false;
        this._unsubscribe?.();
        this._unsubscribe = null;
        this._clear();
    }

    _clear() {
        this._tags.clear();
        this._snapshots.clear();
        this._byPid.clear();
        this._entriesByPid.clear();
    }

    _loadEntries(entries) {
        this._entriesByPid.clear();
        for (const entry of entries) {
            const ownerPid = Number(entry?.proxyPid || entry?.pid) || 0;
            if (!ownerPid)
                continue;
            let list = this._entriesByPid.get(ownerPid);
            if (!list) {
                list = [];
                this._entriesByPid.set(ownerPid, list);
            }
            list.push(entry);
        }
    }

    tagFor(win) {
        return this._tags.get(win) ?? null;
    }

    _setSnapshot(win, snapshot) {
        const previous = this._snapshots.get(win);
        if (previous) {
            const oldSet = this._byPid.get(previous.pid);
            if (oldSet) {
                oldSet.delete(previous);
                if (oldSet.size === 0)
                    this._byPid.delete(previous.pid);
            }
        }
        this._snapshots.set(win, snapshot);
        let set = this._byPid.get(snapshot.pid);
        if (!set) {
            set = new Set();
            this._byPid.set(snapshot.pid, set);
        }
        set.add(snapshot);
    }

    /** Snapshot a newly watched window and match its proxy's entries. */
    addWindow(win) {
        if (!this._enabled || !win)
            return [];
        const snapshot = snapshotWindow(win, this._snapshots.size);
        this._setSnapshot(win, snapshot);
        return this._rematchProxy(snapshot.pid);
    }

    /** Drop a window and let another window of the same proxy take its slot. */
    removeWindow(win) {
        if (!this._enabled || !win)
            return [];
        const snapshot = this._snapshots.get(win);
        if (!snapshot)
            return [];
        this._snapshots.delete(win);
        const set = this._byPid.get(snapshot.pid);
        if (set) {
            set.delete(snapshot);
            if (set.size === 0)
                this._byPid.delete(snapshot.pid);
        }
        this._tags.delete(win);
        return this._rematchProxy(snapshot.pid);
    }

    /** Re-read a window's identity/geometry (shown, title or class changed). */
    refreshWindow(win) {
        if (!this._enabled || !win)
            return [];
        const previous = this._snapshots.get(win);
        if (!previous)
            return [];
        const snapshot = snapshotWindow(win, previous.order);
        this._setSnapshot(win, snapshot);
        const changed = this._rematchProxy(snapshot.pid);
        if (previous.pid !== snapshot.pid) {
            for (const item of this._rematchProxy(previous.pid)) {
                if (!changed.includes(item))
                    changed.push(item);
            }
        }
        return changed;
    }

    _refreshGeometryForProxy(proxyPid) {
        const set = this._byPid.get(proxyPid);
        if (!set)
            return;
        for (const snapshot of set)
            refreshGeometry(snapshot);
    }

    _onProxyChanged(proxyPid) {
        if (!this._enabled)
            return;
        const pid = Number(proxyPid) || 0;
        if (!pid)
            return;
        const entries = tagChannelEntriesFor(pid);
        if (entries.length)
            this._entriesByPid.set(pid, entries);
        else
            this._entriesByPid.delete(pid);
        this._refreshGeometryForProxy(pid);
        this._rematchProxy(pid);
    }

    _rematchProxy(proxyPid) {
        const set = this._byPid.get(proxyPid);
        if (!set || set.size === 0)
            return [];
        const entries = this._entriesByPid.get(proxyPid) ?? [];
        const windows = Array.from(set);
        const matched = entries.length
            ? matchProxyTags(entries, windows)
            : null;
        const changed = [];
        for (const snapshot of windows) {
            const win = snapshot.key;
            const previous = this._tags.get(win) ?? null;
            const next = matched?.get(win) ?? null;
            if (previous === next)
                continue;
            if (next === null)
                this._tags.delete(win);
            else
                this._tags.set(win, next);
            changed.push(win);
        }
        if (changed.length)
            this._onChange?.(changed);
        return changed;
    }
}
