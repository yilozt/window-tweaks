// Pure owner/entry index for proxy tag channel updates.
//
// Full channel frames replace one owner's entry set; incremental frames apply
// only their changed entries and removals, touching only the affected
// namespaced match-key buckets (`xid:<id>` / `pid:<id>`) without scanning the
// owner. XID helper entries populate only `xid:<id>`; Wayland proxy entries
// populate only `pid:<id>`. This module has no GI imports so contract tests
// can exercise incremental updates, replacement and disconnect directly.

import {
    compareProxyTagEntries,
    diffProxyTagEntries,
    proxyTagEntryMatchKeys,
    proxyTagEntryOwnerPid,
    sameProxyTagEntry,
} from '../../core/tagMatcher.js';

function localEntryKey(entry) {
    return `${entry?.client ?? 0}:${entry?.win ?? 0}`;
}

function removalKey(item) {
    return `${item?.client ?? 0}:${item?.win ?? 0}`;
}

function globalEntryKey(ownerPid, entry) {
    return `${ownerPid}:${localEntryKey(entry)}`;
}

export class ProxyTagIndex {
    constructor() {
        this._owners = new Map();
        this._byMatchKey = new Map();
    }

    clear() {
        this._owners.clear();
        this._byMatchKey.clear();
    }

    _addEntry(ownerPid, entry) {
        const keys = proxyTagEntryMatchKeys(entry);
        const globalKey = globalEntryKey(ownerPid, entry);
        for (const key of keys) {
            let byKey = this._byMatchKey.get(key);
            if (!byKey) {
                byKey = new Map();
                this._byMatchKey.set(key, byKey);
            }
            byKey.set(globalKey, entry);
        }
        return keys;
    }

    _removeEntry(ownerPid, entry) {
        const keys = proxyTagEntryMatchKeys(entry);
        const globalKey = globalEntryKey(ownerPid, entry);
        for (const key of keys) {
            const byKey = this._byMatchKey.get(key);
            if (!byKey)
                continue;
            byKey.delete(globalKey);
            if (byKey.size === 0)
                this._byMatchKey.delete(key);
        }
        return keys;
    }

    /** Load a full snapshot of every owner's entries. */
    load(entries) {
        this.clear();
        const list = Array.isArray(entries) ? entries : [];
        for (const entry of list) {
            if (!entry)
                continue;
            const ownerPid = proxyTagEntryOwnerPid(entry);
            if (!ownerPid)
                continue;
            let ownerMap = this._owners.get(ownerPid);
            if (!ownerMap) {
                ownerMap = new Map();
                this._owners.set(ownerPid, ownerMap);
            }
            ownerMap.set(localEntryKey(entry), entry);
        }
        for (const [ownerPid, ownerMap] of this._owners) {
            for (const entry of ownerMap.values())
                this._addEntry(ownerPid, entry);
        }
    }

    /**
     * Apply an incremental frame's entries/removals for one owner. Entries
     * apply before removals, matching ProxyTagCache overlap semantics (a key
     * present in both ends removed). Returns only the namespaced match keys
     * whose indexed entries changed.
     */
    applyDelta(ownerPid, entries = [], removed = []) {
        const affected = new Set();
        const affect = entry => {
            for (const key of proxyTagEntryMatchKeys(entry))
                affected.add(key);
        };
        let ownerMap = this._owners.get(ownerPid);
        for (const entry of Array.isArray(entries) ? entries : []) {
            if (!entry)
                continue;
            const key = localEntryKey(entry);
            if (!ownerMap) {
                ownerMap = new Map();
                this._owners.set(ownerPid, ownerMap);
            }
            const previous = ownerMap.get(key);
            if (previous && sameProxyTagEntry(previous, entry))
                continue;
            if (previous) {
                affect(previous);
                this._removeEntry(ownerPid, previous);
            }
            for (const matchKey of this._addEntry(ownerPid, entry))
                affected.add(matchKey);
            ownerMap.set(key, entry);
        }
        for (const item of Array.isArray(removed) ? removed : []) {
            if (!item || !ownerMap)
                continue;
            const key = removalKey(item);
            const previous = ownerMap.get(key);
            if (!previous)
                continue;
            affect(previous);
            this._removeEntry(ownerPid, previous);
            ownerMap.delete(key);
        }
        if (ownerMap && ownerMap.size === 0)
            this._owners.delete(ownerPid);
        return [...affected];
    }

    /**
     * Replace one owner's full entry set (full frame or disconnect with an
     * empty list). Returns the namespaced match keys affected by
     * added/removed/changed entries.
     */
    replaceOwner(ownerPid, entries = []) {
        const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
        const ownerMap = this._owners.get(ownerPid);
        const previous = ownerMap ? [...ownerMap.values()] : [];
        const diff = diffProxyTagEntries(previous, list);
        const nextMap = new Map();
        for (const entry of list)
            nextMap.set(localEntryKey(entry), entry);
        if (nextMap.size > 0)
            this._owners.set(ownerPid, nextMap);
        else
            this._owners.delete(ownerPid);
        for (const entry of diff.removed)
            this._removeEntry(ownerPid, entry);
        for (const {previous: oldEntry, next: newEntry} of diff.changed) {
            this._removeEntry(ownerPid, oldEntry);
            this._addEntry(ownerPid, newEntry);
        }
        for (const entry of diff.added)
            this._addEntry(ownerPid, entry);
        return diff.affectedKeys;
    }

    /** Drop every entry owned by a disconnected channel. */
    removeOwner(ownerPid) {
        return this.replaceOwner(ownerPid, []);
    }

    /** Entries for one namespaced match key in deterministic order. */
    entriesForMatchKey(matchKey) {
        const byKey = this._byMatchKey.get(matchKey);
        if (!byKey || byKey.size === 0)
            return [];
        return [...byKey.values()].sort(compareProxyTagEntries);
    }
}
