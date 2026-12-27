// Built-in Steam game rule and its pure process-map matcher.
//
// A game launched through Steam runs under a Steam runtime and maps its
// runtime or game `.so`/`.dll` files. The detector matches those mapped
// libraries so the SSD feature can give the window a transparent overlay
// titlebar that stays visible.

export const STEAM_GAME_RULE = Object.freeze({
    id: 'steam-game',
    chrome: 'hover-transparent',
    compactChrome: 'compact-overlay',
    autoHide: false,
});

/**
 * Effective chrome mode for a built-in game rule. The Steam game keeps its
 * overlay geometry in every user-visible mode; when the user chose the
 * compact titlebar, the overlay uses the compact three-dot titlebar style.
 *
 * @param {object} rule built-in rule
 * @param {string} baseMode user's global chrome mode
 * @returns {?string}
 */
export function builtinChromeMode(rule, baseMode) {
    if (!rule)
        return null;
    if (baseMode === 'border' && rule.compactChrome)
        return rule.compactChrome;
    return rule.chrome ?? null;
}

const MAPPED_LIBRARY = /\.(?:so(?:\.[0-9]+)*|dll)$/i;
const STEAM_DIRECTORY =
    /(?:^|\/)(?:steamapps|steam-runtime[^/]*|SteamLinuxRuntime[^/]*)\//i;

/**
 * Whether a mapped file is a library from a Steam runtime or game tree.
 * Steam's own client libraries are deliberately not matched.
 *
 * @param {string} path mapped file path from /proc/<pid>/maps
 * @returns {boolean}
 */
export function isSteamRuntimeLibrary(path) {
    if (typeof path !== 'string' || !path)
        return false;
    const clean = path.replace(/ \(deleted\)$/, '');
    return MAPPED_LIBRARY.test(clean) && STEAM_DIRECTORY.test(clean);
}

function mapsLinePath(line) {
    const match = /^\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(.*)$/.exec(line);
    return match ? match[1] : '';
}

/**
 * Whether a process memory map contains a mapped Steam runtime or game .so
 * or .dll. This is pure so the detection can be tested without GI.
 *
 * @param {string} maps contents of /proc/<pid>/maps
 * @returns {boolean}
 */
export function steamGameFromMaps(maps) {
    if (typeof maps !== 'string' || !maps)
        return false;
    for (const line of maps.split('\n')) {
        if (isSteamRuntimeLibrary(mapsLinePath(line)))
            return true;
    }
    return false;
}
