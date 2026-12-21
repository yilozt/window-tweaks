// Pure helpers for the proxy's runtime window tag map.
//
// GNOME Shell 49+ attaches tags natively through xdg_toplevel_tag_manager_v1.
// On 46-48 the proxy publishes the same decisions in a per-proxy JSON file
// and the extension matches them to Meta.Window objects by the proxy PID
// (what Mutter sees as the Wayland client), app_id/title and (as a
// tie-breaker) window geometry. No GI imports here so plain gjs can test the
// parser and matcher.

export const TAG_VALUES = Object.freeze([
    'ssd-frame:ssd',
    'ssd-frame:csd',
    'ssd-frame:none',
]);

const KNOWN_TAGS = new Set(TAG_VALUES);

function positiveInteger(value) {
    const number = Number(value);
    return Number.isInteger(number) && number > 0 ? number : 0;
}

function nonNegativeInteger(value) {
    const number = Number(value);
    return Number.isInteger(number) && number >= 0 ? number : 0;
}

/**
 * Parse one proxy state file.
 *
 * @param {string} text
 * @param {{proxyPid?: number}} [options]
 * @returns {{proxyPid: number,
 *   entries: {key: string, proxyPid: number, client: number, win: number,
 *     pid: number, appId: string, title: string,
 *     geometry: number[]|null, tag: string}[]}}
 */
export function parseProxyTagDocument(text, {proxyPid = 0} = {}) {
    let parsed;
    try {
        parsed = JSON.parse(String(text ?? ''));
    } catch (_e) {
        return {proxyPid, entries: []};
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return {proxyPid, entries: []};
    const documentPid = positiveInteger(parsed.proxy_pid) || proxyPid;
    const rawEntries = Array.isArray(parsed.entries) ? parsed.entries : [];
    const entries = [];
    for (const raw of rawEntries) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
            continue;
        const tag = typeof raw.tag === 'string' ? raw.tag : '';
        if (!KNOWN_TAGS.has(tag))
            continue;
        const pid = positiveInteger(raw.pid);
        if (!pid)
            continue;
        const client = nonNegativeInteger(raw.client);
        const win = nonNegativeInteger(raw.win);
        let geometry = null;
        if (Array.isArray(raw.geometry) && raw.geometry.length === 4 &&
            raw.geometry.every(value => Number.isFinite(Number(value)))) {
            geometry = raw.geometry.map(value => Math.trunc(Number(value)));
        }
        entries.push({
            key: `${documentPid}:${client}:${win}`,
            proxyPid: documentPid,
            client,
            win,
            pid,
            appId: typeof raw.app_id === 'string' ? raw.app_id : '',
            title: typeof raw.title === 'string' ? raw.title : '',
            geometry,
            tag,
        });
    }
    return {proxyPid: documentPid, entries};
}

function normalizeAppId(value) {
    return String(value ?? '').toLowerCase();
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
 * ranking of a candidate. Windows not matched receive no tag.
 *
 * @param {object[]} entries parsed proxy entries
 * @param {{key: any, order?: number, pid: number, appIds?: string[],
 *   title?: string, width?: number, height?: number}[]} windows
 * @returns {Map<any, string>} tag keyed by window.key
 */
export function matchProxyTags(entries, windows) {
    const result = new Map();
    if (!Array.isArray(entries) || !Array.isArray(windows) ||
        entries.length === 0 || windows.length === 0)
        return result;

    const candidates = [];
    for (let entryOrder = 0; entryOrder < entries.length; entryOrder++) {
        const entry = entries[entryOrder];
        if (!entry || typeof entry !== 'object')
            continue;
        const tag = typeof entry.tag === 'string' ? entry.tag : '';
        if (!KNOWN_TAGS.has(tag))
            continue;
        // Mutter sees every proxied surface as belonging to the proxy process.
        // Parse documents carry proxy_pid; manual callers may only supply if
        // client pid, so fall back to it when proxyPid is absent.
        const ownerPid = positiveInteger(entry.proxyPid) ||
            positiveInteger(entry.pid);
        if (!ownerPid)
            continue;
        const appId = normalizeAppId(entry.appId);
        const title = typeof entry.title === 'string' ? entry.title : '';
        const titleWanted = title !== '';
        for (let wi = 0; wi < windows.length; wi++) {
            const win = windows[wi];
            if (!win || positiveInteger(win.pid) !== ownerPid)
                continue;
            if (appId) {
                const ids = Array.isArray(win.appIds) ? win.appIds : [];
                if (!ids.some(id => normalizeAppId(id) === appId))
                    continue;
            }
            if (titleWanted && String(win.title ?? '') !== title)
                continue;
            let score = 0;
            if (appId)
                score += 4;
            if (titleWanted)
                score += 4;
            if (entry.geometry && geometryMatches(entry.geometry, win))
                score += 2;
            const winOrder = Number.isFinite(win.order) ? win.order : wi;
            candidates.push({entryOrder, wi, score, winOrder});
        }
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
