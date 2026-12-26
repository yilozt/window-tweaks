// Proxy window tag source for GNOME Shell 46-48.
//
// GNOME Shell 46-48 has no native tag protocol. The extension passes a tag
// channel descriptor to the decoration proxy and to the X11 helper on 46-48,
// and receives full/incremental frames from both. Wayland entries match by
// proxy PID (what Mutter reports for proxied surfaces); X11 helper entries
// match by their X11 client PID (`win.get_pid()`, from X-Resource).
// app_id/title and geometry break ties. Matching is push-driven: incremental
// channel frames index only their changed entries, and window changes trigger
// a match for that window's PID. A previously matched client-entry window
// keeps its association across title/WM_CLASS transitions until the helper
// releases or rekeys the entry; tag changes on the associated entry propagate
// through that association immediately.

import {
    matchProxyTagEntries,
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
import {ProxyTagIndex} from './entryIndex.js';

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

function associationKey(ownerPid, key) {
    return `${ownerPid}:${key}`;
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
        this._index = new ProxyTagIndex();
        this._associations = new Map();
        this._unsubscribe = null;
    }

    enable() {
        this._enabled = true;
        this._clear();
        const entries = tagChannelSnapshot();
        if (entries.length)
            this._index.load(entries);
        this._unsubscribe = subscribeTagChannel((proxyPid, change) =>
            this._onProxyChanged(proxyPid, change));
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
        this._index.clear();
        this._associations.clear();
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
        this._associations.delete(win);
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

    _onProxyChanged(proxyPid, change = undefined) {
        if (!this._enabled)
            return;
        const ownerPid = positivePid(proxyPid);
        if (!ownerPid)
            return;
        let affected;
        if (change && Array.isArray(change.entries) &&
            Array.isArray(change.removed)) {
            affected = this._index.applyDelta(ownerPid, change.entries,
                change.removed);
        } else {
            affected = this._index.replaceOwner(ownerPid,
                tagChannelEntriesFor(ownerPid));
        }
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
        const entries = this._index.entriesForMatchPid(proxyPid);
        const windows = Array.from(set);
        const sticky = new Map();
        const reserved = new Set();
        if (entries.length && windows.length) {
            const byAssociation = new Map();
            for (const entry of entries) {
                if (!positivePid(entry?.matchPid))
                    continue;
                const ownerPid = proxyTagEntryOwnerPid(entry);
                if (!ownerPid)
                    continue;
                byAssociation.set(associationKey(ownerPid,
                    proxyTagEntryKey(entry)), entry);
            }
            for (const snapshot of windows) {
                const win = snapshot.key;
                const association = this._associations.get(win);
                if (!association)
                    continue;
                const key = associationKey(association.ownerPid,
                    association.key);
                if (reserved.has(key))
                    continue;
                const entry = byAssociation.get(key);
                if (!entry || proxyTagEntryMatchPid(entry) !== snapshot.pid)
                    continue;
                reserved.add(key);
                sticky.set(win, entry);
            }
        }
        const remainingEntries = entries.filter(entry => {
            if (!positivePid(entry?.matchPid))
                return true;
            const ownerPid = proxyTagEntryOwnerPid(entry);
            if (!ownerPid)
                return true;
            return !reserved.has(associationKey(ownerPid,
                proxyTagEntryKey(entry)));
        });
        const remainingWindows = windows.filter(snapshot =>
            !sticky.has(snapshot.key));
        const matched = remainingEntries.length && remainingWindows.length
            ? matchProxyTagEntries(remainingEntries, remainingWindows)
            : new Map();
        const changed = [];
        for (const snapshot of windows) {
            const win = snapshot.key;
            const entry = sticky.get(win) ?? matched.get(win) ?? null;
            if (entry && positivePid(entry.matchPid)) {
                this._associations.set(win, {
                    ownerPid: proxyTagEntryOwnerPid(entry),
                    key: proxyTagEntryKey(entry),
                });
            } else {
                this._associations.delete(win);
            }
            const previous = this._tags.get(win) ?? null;
            const next = entry?.tag ?? null;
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
