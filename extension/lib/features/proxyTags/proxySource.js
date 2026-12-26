// Proxy window tag source for GNOME Shell 46-48.
//
// GNOME Shell 46-48 has no native tag protocol. The extension passes a tag
// channel descriptor to the decoration proxy and to the X11 helper on 46-48,
// and receives full/incremental frames from both. Wayland entries match by
// proxy PID (what Mutter reports for proxied surfaces); X11 helper entries
// carry the client XID (`matchXid`) and match `win.xwindow` exactly, so a
// title/WM_CLASS change never affects the tag. X11 windows with a positive
// XID are indexed only by `xid:<id>`; non-X11 and XID-unavailable windows by
// `pid:<id>`. XID helper entries never match by PID, so incremental XID
// updates touch only their XID window. This requires the undocumented
// `MetaWindowX11.xwindow` property; if it is unavailable (`xid === 0`), XID
// entries do not match that window.

import {isX11Window} from '../../compat/window.js';
import {
    matchProxyTagEntries,
    normalizeAppId,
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
    let isX11 = false;
    try {
        isX11 = isX11Window(win);
    } catch (_e) {
        // Keep the conservative non-X11 snapshot.
    }
    let xid = 0;
    if (isX11) {
        // Undocumented MetaWindowX11 property required for XID matching; if
        // it is missing or invalid, XID helper entries cannot match this window.
        try {
            const raw = win.xwindow;
            if (raw !== undefined && raw !== null) {
                const value = Number(raw);
                if (Number.isFinite(value) && Number.isInteger(value) &&
                    value > 0)
                    xid = value;
            }
        } catch (_e) {
            // MetaWindowX11 may be unavailable while the window closes.
        }
    }
    const id = Number(win.get_id?.() ?? order);
    return {
        key: win,
        order: Number.isFinite(id) ? id : order,
        pid,
        xid,
        isX11,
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

function snapshotKeys(snapshot) {
    const xid = positivePid(snapshot.xid);
    if (snapshot.isX11 && xid)
        return [`xid:${xid}`];
    const pid = positivePid(snapshot.pid);
    return pid ? [`pid:${pid}`] : [];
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
        this._entries = new Map();
        this._snapshots = new Map();
        this._byKey = new Map();
        this._index = new ProxyTagIndex();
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
        this._entries.clear();
        this._snapshots.clear();
        this._byKey.clear();
        this._index.clear();
    }

    tagFor(win) {
        return this._tags.get(win) ?? null;
    }

    /** The matched client PID for a proxied Wayland window, or 0. */
    clientPidFor(win) {
        return positivePid(this._entries.get(win)?.pid);
    }

    _setSnapshot(win, snapshot) {
        const previous = this._snapshots.get(win);
        if (previous) {
            for (const key of snapshotKeys(previous)) {
                const set = this._byKey.get(key);
                if (!set)
                    continue;
                set.delete(previous);
                if (set.size === 0)
                    this._byKey.delete(key);
            }
        }
        this._snapshots.set(win, snapshot);
        for (const key of snapshotKeys(snapshot)) {
            let set = this._byKey.get(key);
            if (!set) {
                set = new Set();
                this._byKey.set(key, set);
            }
            set.add(snapshot);
        }
    }

    /** Snapshot a newly watched window and match its entries. */
    addWindow(win) {
        if (!this._enabled || !win)
            return [];
        const snapshot = snapshotWindow(win, this._snapshots.size);
        this._setSnapshot(win, snapshot);
        return this._rematchKeys(snapshotKeys(snapshot), true);
    }

    /** Drop a window and let another window sharing its keys take a slot. */
    removeWindow(win) {
        if (!this._enabled || !win)
            return [];
        const snapshot = this._snapshots.get(win);
        if (!snapshot)
            return [];
        const keys = snapshotKeys(snapshot);
        this._snapshots.delete(win);
        for (const key of keys) {
            const set = this._byKey.get(key);
            if (!set)
                continue;
            set.delete(snapshot);
            if (set.size === 0)
                this._byKey.delete(key);
        }
        this._tags.delete(win);
        this._entries.delete(win);
        return this._rematchKeys(keys, true);
    }

    /** Re-read a window's identity/geometry/XID when it can affect matching. */
    refreshWindow(win) {
        if (!this._enabled || !win)
            return [];
        const previous = this._snapshots.get(win);
        if (!previous)
            return [];
        // An X11 window with a positive XID matches solely by `xid:<id>`;
        // title/WM_CLASS/geometry refreshes cannot change its tag.
        if (previous.isX11 && positivePid(previous.xid))
            return [];
        const snapshot = snapshotWindow(win, previous.order);
        const previousKeys = snapshotKeys(previous);
        const nextKeys = snapshotKeys(snapshot);
        this._setSnapshot(win, snapshot);
        if (nextKeys.length === 0) {
            // The refreshed snapshot is no longer in any bucket, so rematch
            // the remaining windows in its old buckets and clear its tag.
            const changed = this._rematchKeys(previousKeys, false);
            if (this._tags.delete(win))
                changed.push(win);
            this._entries.delete(win);
            if (changed.length)
                this._onChange?.(changed);
            return changed;
        }
        const keys = [...new Set([...previousKeys, ...nextKeys])];
        return this._rematchKeys(keys, true);
    }

    _refreshGeometryForKeys(keys) {
        const seen = new Set();
        for (const key of keys) {
            const set = this._byKey.get(key);
            if (!set)
                continue;
            for (const snapshot of set) {
                if (seen.has(snapshot.key))
                    continue;
                seen.add(snapshot.key);
                refreshGeometry(snapshot);
            }
        }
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
        this._refreshGeometryForKeys(affected);
        const changed = this._rematchKeys(affected, false);
        if (changed.length)
            this._onChange?.(changed);
    }

    /**
     * Rematch every window sharing one of the affected namespaced keys. XID
     * windows are indexed only under `xid:<id>` and non-X11/XID-unavailable
     * windows only under `pid:<id>`, so no sibling keys are expanded.
     */
    _rematchKeys(keys, notify = true) {
        const windows = new Set();
        const entries = new Set();
        for (const key of new Set(keys)) {
            const set = this._byKey.get(key);
            if (set) {
                for (const snapshot of set)
                    windows.add(snapshot);
            }
            for (const entry of this._index.entriesForMatchKey(key))
                entries.add(entry);
        }
        if (windows.size === 0)
            return [];
        const windowList = [...windows];
        const entryList = [...entries];
        const matched = entryList.length
            ? matchProxyTagEntries(entryList, windowList)
            : new Map();
        const changed = [];
        for (const snapshot of windowList) {
            const win = snapshot.key;
            const entry = matched.get(win) ?? null;
            if (entry)
                this._entries.set(win, entry);
            else
                this._entries.delete(win);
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
