// Pure helpers for the proxy's tag channel and window matching.
//
// GNOME Shell 49+ attaches tags natively through xdg_toplevel_tag_manager_v1.
// On 46-48 the extension passes a connected descriptor to the decoration
// proxy, which writes newline-delimited JSON frames with the live tag entries.
// The extension keeps a per-proxy cache from those frames and matches entries
// to Meta.Window objects by the proxy PID (what Mutter sees as the Wayland
// client), app_id/title and (as a tie-breaker) window geometry. The X11 helper
// uses the same channel but matches by the X11 client PID because Mutter sees
// an X11 window as its own client process. No GI imports here so plain gjs can
// test the frame parser, cache and matcher.

export const TAG_VALUES = Object.freeze([
    'ssd-frame:ssd',
    'ssd-frame:csd',
    'ssd-frame:none',
]);

export const PROXY_TAG_FRAME_VERSION = 1;

const KNOWN_TAGS = new Set(TAG_VALUES);
const EMPTY_APP_IDS = Object.freeze([]);

function positiveInteger(value) {
    const number = Number(value);
    return Number.isInteger(number) && number > 0 ? number : 0;
}

function nonNegativeInteger(value) {
    const number = Number(value);
    return Number.isInteger(number) && number >= 0 ? number : 0;
}

/** Normalize an app_id for case-insensitive matching. */
export function normalizeAppId(value) {
    return String(value ?? '').toLowerCase();
}

/** The owner channel PID of a parsed entry (helper/proxy document PID). */
export function proxyTagEntryOwnerPid(entry) {
    return positiveInteger(entry?.proxyPid) || positiveInteger(entry?.pid);
}

/** The PID used to match a parsed entry to a client window. */
export function proxyTagEntryMatchPid(entry) {
    return positiveInteger(entry?.matchPid) ||
        positiveInteger(entry?.proxyPid) ||
        positiveInteger(entry?.pid);
}

/** The stable key of an entry within its owner channel. */
export function proxyTagEntryKey(entry) {
    if (typeof entry?.key === 'string')
        return entry.key;
    return `${entry?.client ?? 0}:${entry?.win ?? 0}`;
}

function parseTagEntry(raw, documentPid, matchBy = 'proxy') {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return null;
    const tag = typeof raw.tag === 'string' ? raw.tag : '';
    if (!KNOWN_TAGS.has(tag))
        return null;
    const pid = positiveInteger(raw.pid);
    if (!pid)
        return null;
    const client = nonNegativeInteger(raw.client);
    const win = nonNegativeInteger(raw.win);
    let geometry = null;
    if (Array.isArray(raw.geometry) && raw.geometry.length === 4 &&
        raw.geometry.every(value => Number.isFinite(Number(value)))) {
        geometry = raw.geometry.map(value => Math.trunc(Number(value)));
    }
    const appId = typeof raw.app_id === 'string' ? raw.app_id : '';
    const entry = {
        key: `${documentPid}:${client}:${win}`,
        proxyPid: documentPid,
        client,
        win,
        pid,
        appId,
        appIdLower: normalizeAppId(appId),
        title: typeof raw.title === 'string' ? raw.title : '',
        geometry,
        tag,
    };
    // A Wayland proxy frame matches by the proxy's PID (Mutter reports every
    // proxied surface under it). An X11 helper frame matches each entry by the
    // X11 client PID; keep the legacy entry shape untouched for the default.
    if (matchBy === 'client')
        entry.matchPid = pid;
    return entry;
}

/**
 * Parse one newline-delimited frame from the proxy tag channel.
 *
 * Returns null for malformed JSON, an unsupported version or a missing proxy
 * PID; a valid frame has `full: true` for a snapshot or `full: false` for a
 * delta with `entries` and `removed`.
 *
 * @param {string} text
 * @param {{proxyPid?: number, matchBy?: string}} [options]
 * @returns {?{version: number, proxyPid: number, full: boolean,
 *   entries: object[], removed: {client: number, win: number}[]}}
 */
export function parseProxyTagFrame(text,
    {proxyPid = 0, matchBy = 'proxy'} = {}) {
    let parsed;
    try {
        parsed = JSON.parse(String(text ?? ''));
    } catch (_e) {
        return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return null;
    if (Number(parsed.version) !== PROXY_TAG_FRAME_VERSION)
        return null;
    const documentPid = positiveInteger(parsed.proxy_pid) ||
        positiveInteger(proxyPid);
    if (!documentPid)
        return null;
    const full = parsed.full !== false;
    const rawEntries = Array.isArray(parsed.entries) ? parsed.entries : [];
    const entries = [];
    for (const raw of rawEntries) {
        const entry = parseTagEntry(raw, documentPid, matchBy);
        if (entry)
            entries.push(entry);
    }
    const removed = [];
    if (!full && Array.isArray(parsed.removed)) {
        for (const raw of parsed.removed) {
            let client = null;
            let win = null;
            if (Array.isArray(raw) && raw.length === 2) {
                client = raw[0];
                win = raw[1];
            } else if (raw && typeof raw === 'object') {
                client = raw.client;
                win = raw.win;
            }
            if (!Number.isInteger(Number(client)) ||
                !Number.isInteger(Number(win)))
                continue;
            removed.push({
                client: nonNegativeInteger(client),
                win: nonNegativeInteger(win),
            });
        }
    }
    return {
        version: PROXY_TAG_FRAME_VERSION,
        proxyPid: documentPid,
        full,
        entries,
        removed,
    };
}

/**
 * Parse one legacy full tag document. Kept as a thin wrapper for callers that
 * only need the snapshot shape.
 *
 * @param {string} text
 * @param {{proxyPid?: number, matchBy?: string}} [options]
 * @returns {{proxyPid: number, entries: object[]}}
 */
export function parseProxyTagDocument(text,
    {proxyPid = 0, matchBy = 'proxy'} = {}) {
    const frame = parseProxyTagFrame(text, {proxyPid, matchBy});
    if (!frame)
        return {proxyPid, entries: []};
    return {proxyPid: frame.proxyPid, entries: frame.entries};
}

function entryKey(entry) {
    return `${entry.client}:${entry.win}`;
}

/** Whether two parsed entries describe the same cached tag record. */
export function sameProxyTagEntry(a, b) {
    if (!a || !b)
        return false;
    if (a.client !== b.client || a.win !== b.win || a.pid !== b.pid ||
        a.matchPid !== b.matchPid || a.appId !== b.appId ||
        a.title !== b.title || a.tag !== b.tag)
        return false;
    const ag = a.geometry;
    const bg = b.geometry;
    if (!ag || !bg)
        return ag === bg;
    return ag[0] === bg[0] && ag[1] === bg[1] &&
        ag[2] === bg[2] && ag[3] === bg[3];
}

/**
 * Compare one owner's previous and next entry sets. Return the changed
 * records and every match PID that can be affected by them; unchanged
 * entries contribute nothing.
 */
export function diffProxyTagEntries(previousEntries, nextEntries) {
    const previous = Array.isArray(previousEntries) ? previousEntries : [];
    const next = Array.isArray(nextEntries) ? nextEntries : [];
    const previousByKey = new Map();
    const nextByKey = new Map();
    for (const entry of previous) {
        if (entry)
            previousByKey.set(proxyTagEntryKey(entry), entry);
    }
    for (const entry of next) {
        if (entry)
            nextByKey.set(proxyTagEntryKey(entry), entry);
    }
    const removed = [];
    const added = [];
    const changed = [];
    const affected = new Set();
    const affect = entry => {
        const pid = proxyTagEntryMatchPid(entry);
        if (pid)
            affected.add(pid);
    };
    for (const [key, oldEntry] of previousByKey) {
        const newEntry = nextByKey.get(key);
        if (!newEntry) {
            removed.push(oldEntry);
            affect(oldEntry);
            continue;
        }
        if (!sameProxyTagEntry(oldEntry, newEntry)) {
            changed.push({previous: oldEntry, next: newEntry});
            affect(oldEntry);
            affect(newEntry);
        }
    }
    for (const [key, newEntry] of nextByKey) {
        if (previousByKey.has(key))
            continue;
        added.push(newEntry);
        affect(newEntry);
    }
    return {
        removed,
        added,
        changed,
        affectedPids: [...affected],
    };
}

function compareEntries(a, b) {
    return a.proxyPid - b.proxyPid ||
        a.client - b.client ||
        a.win - b.win ||
        (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0);
}

/**
 * In-memory cache of the latest tag entries per proxy PID.
 *
 * Full frames replace one proxy's map; delta frames set changed entries and
 * remove closed ones. Disconnect cleanup drops the proxy's map.
 */
export class ProxyTagCache {
    constructor() {
        this._proxies = new Map();
    }

    clear() {
        this._proxies.clear();
    }

    hasProxy(proxyPid) {
        return this._proxies.has(positiveInteger(proxyPid));
    }

    /**
     * Apply a parsed frame. Returns whether any cached entry changed.
     */
    applyFrame(frame) {
        if (!frame || !Array.isArray(frame.entries))
            return false;
        const proxyPid = positiveInteger(frame.proxyPid);
        if (!proxyPid)
            return false;
        const previous = this._proxies.get(proxyPid);
        if (frame.full) {
            const next = new Map();
            let changed = false;
            for (const entry of frame.entries) {
                if (!entry)
                    continue;
                const key = entryKey(entry);
                if (!sameProxyTagEntry(previous?.get(key), entry))
                    changed = true;
                next.set(key, entry);
            }
            if (previous) {
                if (previous.size !== next.size)
                    changed = true;
                if (!changed) {
                    for (const key of previous.keys()) {
                        if (!next.has(key)) {
                            changed = true;
                            break;
                        }
                    }
                }
            } else if (next.size > 0) {
                changed = true;
            }
            this._proxies.set(proxyPid, next);
            return changed;
        }

        let entries = previous;
        if (!entries) {
            entries = new Map();
            this._proxies.set(proxyPid, entries);
        }
        let changed = false;
        for (const entry of frame.entries) {
            if (!entry)
                continue;
            const key = entryKey(entry);
            if (!sameProxyTagEntry(entries.get(key), entry)) {
                entries.set(key, entry);
                changed = true;
            }
        }
        for (const item of frame.removed ?? []) {
            if (!item)
                continue;
            if (entries.delete(`${item.client}:${item.win}`))
                changed = true;
        }
        return changed;
    }

    /** Drop every entry for a proxy after its channel disconnects. */
    removeProxy(proxyPid) {
        const pid = positiveInteger(proxyPid);
        if (!pid)
            return false;
        return this._proxies.delete(pid);
    }

    /** Current entries for one proxy, sorted deterministically. */
    entriesFor(proxyPid) {
        const entries = this._proxies.get(positiveInteger(proxyPid));
        if (!entries)
            return [];
        return [...entries.values()].sort(compareEntries);
    }

    /** Current entries for every proxy, sorted deterministically. */
    snapshot() {
        const all = [];
        for (const entries of this._proxies.values()) {
            for (const entry of entries.values())
                all.push(entry);
        }
        all.sort(compareEntries);
        return all;
    }
}

function geometryMatches(geometry, win) {
    const width = Number(geometry[2]);
    const height = Number(geometry[3]);
    return width > 0 && height > 0 &&
        Number(win.width) === width && Number(win.height) === height;
}

/**
 * Match proxy entries to window snapshots.
 *
 * Each entry claims at most one window and each window receives at most one
 * tag. A non-empty app_id or title must match; geometry only improves the
 * ranking of a candidate. Windows not matched receive no tag. Snapshots may
 * carry pre-normalized `appIdsLower` to avoid rebuilding the set on every
 * channel update.
 *
 * @param {object[]} entries parsed proxy entries
 * @param {{key: any, order?: number, pid: number, appIds?: string[],
 *   appIdsLower?: string[], title?: string, width?: number,
 *   height?: number}[]} windows
 * @returns {Map<any, string>} tag keyed by window.key
 */
export function matchProxyTags(entries, windows) {
    const result = new Map();
    if (!Array.isArray(entries) || !Array.isArray(windows) ||
        entries.length === 0 || windows.length === 0)
        return result;

    const byPid = new Map();
    for (let wi = 0; wi < windows.length; wi++) {
        const win = windows[wi];
        if (!win || typeof win !== 'object')
            continue;
        const pid = positiveInteger(win.pid);
        if (!pid)
            continue;
        let appIds;
        if (Array.isArray(win.appIdsLower))
            appIds = win.appIdsLower;
        else if (Array.isArray(win.appIds))
            appIds = win.appIds.map(normalizeAppId);
        else
            appIds = EMPTY_APP_IDS;
        const title = typeof win.title === 'string'
            ? win.title
            : String(win.title ?? '');
        const snapshot = {
            win,
            wi,
            pid,
            appIds,
            title,
            width: Number(win.width) || 0,
            height: Number(win.height) || 0,
            order: Number.isFinite(win.order) ? win.order : wi,
        };
        let list = byPid.get(pid);
        if (!list) {
            list = [];
            byPid.set(pid, list);
        }
        list.push(snapshot);
    }

    const candidates = [];
    for (let entryOrder = 0; entryOrder < entries.length; entryOrder++) {
        const entry = entries[entryOrder];
        if (!entry || typeof entry !== 'object')
            continue;
        const tag = typeof entry.tag === 'string' ? entry.tag : '';
        if (!KNOWN_TAGS.has(tag))
            continue;
        // Wayland proxy entries match by the proxy PID (what Mutter reports);
        // X11 helper entries carry their client PID in matchPid. Manual callers
        // may only supply the client pid, so fall back to it last.
        const ownerPid = positiveInteger(entry.matchPid) ||
            positiveInteger(entry.proxyPid) ||
            positiveInteger(entry.pid);
        if (!ownerPid)
            continue;
        const list = byPid.get(ownerPid);
        if (!list)
            continue;
        const appId = typeof entry.appIdLower === 'string'
            ? entry.appIdLower
            : normalizeAppId(entry.appId);
        const title = typeof entry.title === 'string' ? entry.title : '';
        const titleWanted = title !== '';
        const geometry = entry.geometry;
        for (let i = 0; i < list.length; i++) {
            const win = list[i];
            if (appId && !win.appIds.includes(appId))
                continue;
            if (titleWanted && win.title !== title)
                continue;
            let score = 0;
            if (appId)
                score += 4;
            if (titleWanted)
                score += 4;
            if (geometry && geometryMatches(geometry, win))
                score += 2;
            candidates.push({
                entryOrder,
                wi: win.wi,
                score,
                winOrder: win.order,
            });
        }
    }

    if (candidates.length === 0)
        return result;
    if (candidates.length === 1) {
        const candidate = candidates[0];
        const entry = entries[candidate.entryOrder];
        const win = windows[candidate.wi];
        if (win.key !== undefined)
            result.set(win.key, entry.tag);
        return result;
    }

    candidates.sort((a, b) =>
        b.score - a.score ||
        a.entryOrder - b.entryOrder ||
        a.winOrder - b.winOrder ||
        a.wi - b.wi);

    const usedEntries = new Set();
    const usedWindows = new Set();
    for (const candidate of candidates) {
        if (usedEntries.has(candidate.entryOrder) ||
            usedWindows.has(candidate.wi))
            continue;
        usedEntries.add(candidate.entryOrder);
        usedWindows.add(candidate.wi);
        const entry = entries[candidate.entryOrder];
        const win = windows[candidate.wi];
        if (win.key !== undefined)
            result.set(win.key, entry.tag);
    }
    return result;
}
