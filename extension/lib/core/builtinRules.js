// Built-in application rules and their pure matchers.
//
// A built-in rule is a default for a recognized application class. User
// app-rules take precedence when they set an explicit mode or none; a rule
// with `chrome: 'full'` keeps following the default, including these rules.

export const STEAM_GAME_RULE = Object.freeze({
    id: 'steam-game',
    chrome: 'hover-transparent',
});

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
 * or .dll. This is pure so the tracker's detection can be tested without GI.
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
