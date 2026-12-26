// Pure helpers for the proxy's tag channel and window matching.
//
// GNOME Shell 49+ attaches tags natively through xdg_toplevel_tag_manager_v1.
// On 46-48 the extension passes a connected descriptor to the decoration
// proxy, which writes newline-delimited JSON frames with the live tag entries.
// The extension keeps a per-proxy cache from those frames and matches entries
// to Meta.Window objects by the proxy PID (what Mutter sees as the Wayland
// client), app_id/title and (as a tie-breaker) window geometry. The X11 helper
// uses the same channel with `matchBy: 'xid'`: entries carry the X11 client
// XID and match a window's undocumented `xwindow` property exactly. A window
// whose XID is unavailable (0) can only fall back to conservative PID/identity
// matching. No GI imports here so plain gjs can test the parser, cache and
// matcher.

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

/**
 * Namespaced match keys of a parsed entry. XID-channel entries match by
 * `xid:<win>` and expose `pid:<pid>` for the XID-unavailable fallback; Wayland
 * proxy entries match by `pid:<proxyPid>` (or `pid:<pid>` for manual entries).
 */
export function proxyTagEntryMatchKeys(entry) {
    const keys = [];
    const matchXid = positiveInteger(entry?.matchXid);
    if (matchXid) {
        keys.push(`xid:${matchXid}`);
        const pid = positiveInteger(entry?.pid);
        if (pid)
            keys.push(`pid:${pid}`);
        return keys;
    }
    const pid = positiveInteger(entry?.proxyPid) ||
        positiveInteger(entry?.pid);
    if (pid)
        keys.push(`pid:${pid}`);
    return keys;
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
    const client = nonNegativeInteger(raw.client);
    const xidMode = matchBy === 'xid';
    const win = xidMode
        ? positiveInteger(raw.win)
        : nonNegativeInteger(raw.win);
    const pid = positiveInteger(raw.pid);
    if (xidMode) {
        if (!win)
            return null;
    } else if (!pid) {
        return null;
    }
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
    // proxied surface under it). An X11 helper frame carries the XID as its
    // authoritative identity; its optional client PID is only a fallback.
    if (xidMode)
        entry.matchXid = win;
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
 * @param {{proxyPid?: number, matchBy?: ('proxy'|'xid')}} [options]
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
 * @param {{proxyPid?: number, matchBy?: ('proxy'|'xid')}} [options]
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
        a.matchXid !== b.matchXid || a.appId !== b.appId ||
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
 * records and every namespaced match key (`xid:…`/`pid:…`) affected by them;
 * unchanged entries contribute nothing.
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
        for (const key of proxyTagEntryMatchKeys(entry))
            affected.add(key);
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
        affectedKeys: [...affected],
    };
}

/** Deterministic ordering of parsed tag entries for matching and snapshots. */
export function compareProxyTagEntries(a, b) {
    const ap = Number(a?.proxyPid) || 0;
    const bp = Number(b?.proxyPid) || 0;
    if (ap !== bp)
        return ap - bp;
    const ac = Number(a?.client);
    const bc = Number(b?.client);
    const aw = Number(a?.win);
    const bw = Number(b?.win);
    if (Number.isFinite(ac) && Number.isFinite(bc) &&
        Number.isFinite(aw) && Number.isFinite(bw)) {
        if (ac !== bc)
            return ac - bc;
        if (aw !== bw)
            return aw - bw;
        const at = String(a?.tag ?? '');
        const bt = String(b?.tag ?? '');
        if (at !== bt)
            return at < bt ? -1 : 1;
    }
    return 0;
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
        return [...entries.values()].sort(compareProxyTagEntries);
    }

    /** Current entries for every proxy, sorted deterministically. */
    snapshot() {
        const all = [];
        for (const entries of this._proxies.values()) {
            for (const entry of entries.values())
                all.push(entry);
        }
        all.sort(compareProxyTagEntries);
        return all;
    }
}

function geometryMatches(geometry, win) {
    const width = Number(geometry[2]);
    const height = Number(geometry[3]);
    return width > 0 && height > 0 &&
        Number(win.width) === width && Number(win.height) === height;
}

function fallbackScore(info, win) {
    const hasIdentity = info.appId !== '' || info.title !== '';
    let identityMatch = false;
    let score = 0;
    if (info.appId && win.appIds.includes(info.appId)) {
        identityMatch = true;
        score += 4;
    }
    if (info.title && win.title === info.title) {
        identityMatch = true;
        score += 4;
    }
    if (info.geometry && geometryMatches(info.geometry, win))
        score += 2;
    // A titled/named entry must still share at least app_id or title in the
    // fallback; geometry only breaks ties. Entries with neither identity keep
    // geometry-only matching, still gated by mutual uniqueness.
    if (hasIdentity && !identityMatch)
        return 0;
    return score;
}

/**
 * Match proxy entries to window snapshots, returning the matched entry for
 * each window key.
 *
 * Each entry claims at most one window and each window receives at most one
 * tag. X11 XID entries match first by exact `matchXid === win.xid` with no
 * metadata requirements; an exact XID match always takes precedence. Wayland
 * proxy entries then match by proxy PID with app_id/title and geometry
 * tie-breaks. Finally, XID entries carrying a client PID may conservatively
 * match an unmatched window whose XID is unavailable (`xid === 0`): only a
 * mutual unique best by app_id/title/geometry is accepted, and geometry alone
 * never matches a titled/named entry. Entries are sorted deterministically
 * before matching so incremental cache updates never alter tie-breaks.
 *
 * @param {object[]} entries parsed proxy entries
 * @param {{key: any, order?: number, pid?: number, xid?: number,
 *   isX11?: boolean, appIds?: string[], appIdsLower?: string[],
 *   title?: string, width?: number, height?: number}[]} windows
 * @returns {Map<any, object>} matched entry keyed by window.key
 */
export function matchProxyTagEntries(entries, windows) {
    const result = new Map();
    if (!Array.isArray(entries) || !Array.isArray(windows) ||
        entries.length === 0 || windows.length === 0)
        return result;

    const sorted = entries.map((entry, index) => ({entry, index}));
    sorted.sort((a, b) => compareProxyTagEntries(a.entry, b.entry) ||
        a.index - b.index);
    const orderedEntries = sorted.map(item => item.entry);

    const windowsByPid = new Map();
    const windowsByXid = new Map();
    for (let wi = 0; wi < windows.length; wi++) {
        const win = windows[wi];
        if (!win || typeof win !== 'object')
            continue;
        const pid = positiveInteger(win.pid);
        const xid = positiveInteger(win.xid);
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
            xid,
            x11: win.isX11 !== false,
            appIds,
            title,
            width: Number(win.width) || 0,
            height: Number(win.height) || 0,
            order: Number.isFinite(win.order) ? win.order : wi,
        };
        if (pid) {
            let list = windowsByPid.get(pid);
            if (!list) {
                list = [];
                windowsByPid.set(pid, list);
            }
            list.push(snapshot);
        }
        if (xid) {
            let list = windowsByXid.get(xid);
            if (!list) {
                list = [];
                windowsByXid.set(xid, list);
            }
            list.push(snapshot);
        }
    }

    const candidates = [];
    const entryInfos = [];
    for (let entryOrder = 0; entryOrder < orderedEntries.length;
        entryOrder++) {
        const entry = orderedEntries[entryOrder];
        if (!entry || typeof entry !== 'object')
            continue;
        const tag = typeof entry.tag === 'string' ? entry.tag : '';
        if (!KNOWN_TAGS.has(tag))
            continue;
        const appId = typeof entry.appIdLower === 'string'
            ? entry.appIdLower
            : normalizeAppId(entry.appId);
        const title = typeof entry.title === 'string' ? entry.title : '';
        const geometry = entry.geometry;
        const matchXid = positiveInteger(entry.matchXid);
        const pid = positiveInteger(entry.pid);
        entryInfos[entryOrder] = {
            kind: matchXid ? 'xid' : 'proxy',
            matchXid,
            pid,
            appId,
            title,
            geometry,
        };
        if (matchXid)
            continue;
        // Wayland proxy entries match by the proxy PID (or the manual client
        // pid fallback). XID entries never enter the PID proxy pass.
        const ownerPid = positiveInteger(entry.proxyPid) || pid;
        if (!ownerPid)
            continue;
        const list = windowsByPid.get(ownerPid);
        if (!list)
            continue;
        const titleWanted = title !== '';
        for (const win of list) {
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

    const assignments = [];
    const usedEntries = new Set();
    const usedWindows = new Set();
    const take = (entryOrder, wi) => {
        if (usedEntries.has(entryOrder) || usedWindows.has(wi))
            return;
        usedEntries.add(entryOrder);
        usedWindows.add(wi);
        assignments.push({wi, entry: orderedEntries[entryOrder]});
    };

    // Authoritative XID match first; a matching XID wins over any PID proxy
    // entry that also happens to reference the window.
    for (let entryOrder = 0; entryOrder < orderedEntries.length;
        entryOrder++) {
        if (usedEntries.has(entryOrder))
            continue;
        const info = entryInfos[entryOrder];
        if (info?.kind !== 'xid')
            continue;
        const list = windowsByXid.get(info.matchXid);
        if (!list)
            continue;
        for (const win of list) {
            if (usedWindows.has(win.wi))
                continue;
            take(entryOrder, win.wi);
            break;
        }
    }

    if (candidates.length === 1) {
        take(candidates[0].entryOrder, candidates[0].wi);
    } else if (candidates.length > 1) {
        candidates.sort((a, b) =>
            b.score - a.score ||
            a.entryOrder - b.entryOrder ||
            a.winOrder - b.winOrder ||
            a.wi - b.wi);
        for (const candidate of candidates)
            take(candidate.entryOrder, candidate.wi);
    }

    // Fallback only when a window has no XID and the helper entry has a client
    // PID. Normal XID windows never fall back by PID, so same-PID siblings can
    // not steal a tag after a release or XID mismatch.
    const fallbackByPid = new Map();
    for (let entryOrder = 0; entryOrder < orderedEntries.length;
        entryOrder++) {
        if (usedEntries.has(entryOrder))
            continue;
        const info = entryInfos[entryOrder];
        if (info?.kind !== 'xid' || !info.pid)
            continue;
        let list = fallbackByPid.get(info.pid);
        if (!list) {
            list = [];
            fallbackByPid.set(info.pid, list);
        }
        list.push({entryOrder, ...info});
    }
    for (const [pid, infos] of fallbackByPid) {
        const winList = (windowsByPid.get(pid) ?? []).filter(win =>
            !usedWindows.has(win.wi) && win.xid === 0 && win.x11);
        if (winList.length === 0)
            continue;
        const entryBest = new Map();
        for (const info of infos) {
            let best = null;
            let bestScore = 0;
            let ambiguous = false;
            for (const win of winList) {
                const score = fallbackScore(info, win);
                if (score <= 0)
                    continue;
                if (score > bestScore) {
                    best = win;
                    bestScore = score;
                    ambiguous = false;
                } else if (score === bestScore) {
                    ambiguous = true;
                }
            }
            if (best && !ambiguous)
                entryBest.set(info.entryOrder, best);
        }
        if (entryBest.size === 0)
            continue;
        const windowBest = new Map();
        for (const win of winList) {
            let bestOrder = -1;
            let bestScore = 0;
            let ambiguous = false;
            for (const info of infos) {
                const score = fallbackScore(info, win);
                if (score <= 0)
                    continue;
                if (score > bestScore) {
                    bestOrder = info.entryOrder;
                    bestScore = score;
                    ambiguous = false;
                } else if (score === bestScore) {
                    ambiguous = true;
                }
            }
            if (bestOrder >= 0 && !ambiguous)
                windowBest.set(win.wi, bestOrder);
        }
        for (const [entryOrder, win] of entryBest) {
            if (windowBest.get(win.wi) !== entryOrder)
                continue;
            take(entryOrder, win.wi);
        }
    }

    for (const {wi, entry} of assignments) {
        const win = windows[wi];
        if (win && win.key !== undefined)
            result.set(win.key, entry);
    }
    return result;
}

/**
 * Match proxy entries to window snapshots.
 *
 * @param {object[]} entries parsed proxy entries
 * @param {{key: any, order?: number, pid: number, appIds?: string[],
 *   appIdsLower?: string[], title?: string, width?: number,
 *   height?: number}[]} windows
 * @returns {Map<any, string>} tag keyed by window.key
 */
export function matchProxyTags(entries, windows) {
    const result = new Map();
    for (const [key, entry] of matchProxyTagEntries(entries, windows))
        result.set(key, entry.tag);
    return result;
}
