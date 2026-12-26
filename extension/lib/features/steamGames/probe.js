// Process memory-map probes for the Steam game built-in rule.

import Gio from 'gi://Gio';

import {steamGameFromMaps} from './detect.js';

Gio._promisify?.(Gio.File.prototype, 'load_contents_async');

/**
 * Whether a process maps a Steam runtime or game library. A vanished or
 * unreadable process is not a game.
 *
 * @param {number} pid
 * @returns {Promise<boolean>}
 */
export async function probeSteamGame(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        const file = Gio.File.new_for_path(`/proc/${pid}/maps`);
        const [bytes] = await file.load_contents_async(null);
        return steamGameFromMaps(new TextDecoder().decode(bytes));
    } catch (_e) {
        return false;
    }
}
