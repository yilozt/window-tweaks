// Pure owner/entry index for proxy tag channel updates.
//
// Full channel frames replace one owner's entry set; incremental frames apply
// only their changed entries and removals, touching only the affected
// match-PID index buckets. This module has no GI imports so contract tests can
// exercise incremental updates, full replacement and owner disconnect directly.

import {
    compareProxyTagEntries,
    diffProxyTagEntries,
    proxyTagEntryMatchPid,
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
        this._byMatchPid = new Map();
    }

    clear() {
        this._owners.clear();
        this._byMatchPid.clear();
    }

    _addEntry(ownerPid, entry) {
        const pid = proxyTagEntryMatchPid(entry);
        if (!pid)
            return 0;
        let byKey = this._byMatchPid.get(pid);
        if (!byKey) {
            byKey = new Map();
            this._byMatchPid.set(pid, byKey);
        }
        byKey.set(globalEntryKey(ownerPid, entry), entry);
        return pid;
    }

    _removeEntry(ownerPid, entry) {
        const pid = proxyTagEntryMatchPid(entry);
        if (!pid)
            return 0;
        const byKey = this._byMatchPid.get(pid);
        if (!byKey)
            return pid;
        byKey.delete(globalEntryKey(ownerPid, entry));
        if (byKey.size === 0)
            this._byMatchPid.delete(pid);
        return pid;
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
     * present in both ends removed). Returns only the match PIDs whose
     * indexed entries changed.
     */
    applyDelta(ownerPid, entries = [], removed = []) {
        const affected = new Set();
        const affect = entry => {
            const pid = proxyTagEntryMatchPid(entry);
            if (pid)
                affected.add(pid);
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
                const oldPid = proxyTagEntryMatchPid(previous);
                const newPid = proxyTagEntryMatchPid(entry);
                if (oldPid !== newPid) {
                    if (oldPid) {
                        affect(previous);
                        this._removeEntry(ownerPid, previous);
                    }
                    if (newPid) {
                        affect(entry);
                        this._addEntry(ownerPid, entry);
                    }
                } else if (newPid) {
                    affect(entry);
                    this._addEntry(ownerPid, entry);
                }
            } else {
                const pid = this._addEntry(ownerPid, entry);
                if (pid)
                    affected.add(pid);
            }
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
     * empty list). Returns the match PIDs affected by added/removed/changed
     * entries.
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
            const oldPid = proxyTagEntryMatchPid(oldEntry);
            const newPid = proxyTagEntryMatchPid(newEntry);
            if (oldPid !== newPid) {
                if (oldPid)
                    this._removeEntry(ownerPid, oldEntry);
                if (newPid)
                    this._addEntry(ownerPid, newEntry);
            } else if (newPid) {
                this._addEntry(ownerPid, newEntry);
            }
        }
        for (const entry of diff.added)
            this._addEntry(ownerPid, entry);
        return diff.affectedPids;
    }

    /** Drop every entry owned by a disconnected channel. */
    removeOwner(ownerPid) {
        return this.replaceOwner(ownerPid, []);
    }

    /** Entries for one match PID in deterministic tie-break order. */
    entriesForMatchPid(pid) {
        const byKey = this._byMatchPid.get(pid);
        if (!byKey || byKey.size === 0)
            return [];
        return [...byKey.values()].sort(compareProxyTagEntries);
    }
}
