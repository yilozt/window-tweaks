// Proxy window tag source for GNOME Shell 46-48.
//
// GNOME Shell 46-48 has no native tag protocol. The extension passes a tag
// channel descriptor to the decoration proxy and to the X11 helper on 46-48,
// and receives full/incremental frames from both. Wayland entries match by
// proxy PID (what Mutter reports for proxied surfaces); X11 helper entries
// match by their X11 client PID (`win.get_pid()`, from X-Resource).
// app_id/title and geometry break ties. Matching is push-driven: a channel
// update replaces only that owner's entries, and window changes trigger a
// match for that window's PID.

import {
    diffProxyTagEntries,
    matchProxyTags,
    normalizeAppId,
    proxyTagEntryKey,
    proxyTagEntryMatchPid,
    proxyTagEntryOwnerPid,
} from '../../core/tagMatcher.js';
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

function positivePid(value) {
    const pid = Number(value);
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
}

function ownerEntryKey(ownerPid, entry) {
    return `${ownerPid}:${proxyTagEntryKey(entry)}`;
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
        this._entriesByOwner = new Map();
        this._entriesByMatchPid = new Map();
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
        this._entriesByOwner.clear();
        this._entriesByMatchPid.clear();
    }

    _addEntryToIndex(ownerPid, entry) {
        const pid = proxyTagEntryMatchPid(entry);
        if (!pid)
            return;
        let byKey = this._entriesByMatchPid.get(pid);
        if (!byKey) {
            byKey = new Map();
            this._entriesByMatchPid.set(pid, byKey);
        }
        byKey.set(ownerEntryKey(ownerPid, entry), entry);
    }

    _removeEntryFromIndex(ownerPid, entry) {
        const pid = proxyTagEntryMatchPid(entry);
        if (!pid)
            return;
        const byKey = this._entriesByMatchPid.get(pid);
        if (!byKey)
            return;
        byKey.delete(ownerEntryKey(ownerPid, entry));
        if (byKey.size === 0)
            this._entriesByMatchPid.delete(pid);
    }

    _rebuildEntryIndex() {
        this._entriesByMatchPid.clear();
        for (const [ownerPid, entries] of this._entriesByOwner) {
            for (const entry of entries)
                this._addEntryToIndex(ownerPid, entry);
        }
    }

    _loadEntries(entries) {
        this._entriesByOwner.clear();
        for (const entry of entries) {
            const ownerPid = proxyTagEntryOwnerPid(entry);
            if (!ownerPid)
                continue;
            let list = this._entriesByOwner.get(ownerPid);
            if (!list) {
                list = [];
                this._entriesByOwner.set(ownerPid, list);
            }
            list.push(entry);
        }
        this._rebuildEntryIndex();
    }

    /**
     * Replace one channel owner's cached entries incrementally and return
     * only the match PIDs affected by added, removed or changed entries.
     */
    _replaceOwnerEntries(ownerPid, entries) {
        const previous = this._entriesByOwner.get(ownerPid) ?? [];
        const diff = diffProxyTagEntries(previous, entries);
        if (entries.length > 0)
            this._entriesByOwner.set(ownerPid, entries);
        else
            this._entriesByOwner.delete(ownerPid);
        for (const entry of diff.removed)
            this._removeEntryFromIndex(ownerPid, entry);
        for (const {previous: oldEntry, next: newEntry} of diff.changed) {
            this._removeEntryFromIndex(ownerPid, oldEntry);
            this._addEntryToIndex(ownerPid, newEntry);
        }
        for (const entry of diff.added)
            this._addEntryToIndex(ownerPid, entry);
        return diff.affectedPids;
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
        const ownerPid = positivePid(proxyPid);
        if (!ownerPid)
            return;
        const entries = tagChannelEntriesFor(ownerPid);
        const affected = this._replaceOwnerEntries(ownerPid, entries);
        if (affected.length === 0)
            return;
        for (const pid of affected)
            this._refreshGeometryForProxy(pid);
        const changed = [];
        const seen = new Set();
        for (const pid of affected) {
            for (const win of this._rematchProxy(pid, false)) {
                if (seen.has(win))
                    continue;
                seen.add(win);
                changed.push(win);
            }
        }
        if (changed.length)
            this._onChange?.(changed);
    }

    _rematchProxy(proxyPid, notify = true) {
        const set = this._byPid.get(proxyPid);
        if (!set || set.size === 0)
            return [];
        const byKey = this._entriesByMatchPid.get(proxyPid);
        const entries = byKey ? [...byKey.values()] : [];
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
        if (changed.length && notify)
            this._onChange?.(changed);
        return changed;
    }
}
