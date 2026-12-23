// Read a process's toolkit from its memory map for CSD rounding.
//
// The pure classifier lives in core/toolkit.js; this module owns the Gio
// file read and promise setup so core logic stays free of GI side effects.

import Gio from 'gi://Gio';

import {toolkitFromMaps} from '../../core/toolkit.js';

Gio._promisify?.(Gio.File.prototype, 'load_contents_async');

/**
 * Read `/proc/<pid>/maps` asynchronously and return the toolkit name.
 * A sandboxed or vanished process returns null.
 *
 * @param {number} pid
 * @returns {Promise<?string>}
 */
export async function probeToolkit(pid) {
    if (!pid || pid <= 0)
        return null;
    try {
        const file = Gio.File.new_for_path(`/proc/${pid}/maps`);
        const [bytes] = await file.load_contents_async(null);
        return toolkitFromMaps(new TextDecoder().decode(bytes));
    } catch (_e) {
        return null;
    }
}
