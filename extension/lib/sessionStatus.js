// Whether the Shell frame is answering, for the preferences window.
//
// The extension writes `$XDG_RUNTIME_DIR/ssd-frame-shell-ready` and refreshes
// it every 30 s; the decoration proxy withholds server-side decoration when
// the file is missing or older than 90 s. Read the same fact here, with the
// file's modification time rather than the monotonic stamp in its content,
// because the prefs process is not the process that wrote it.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const READY_NAME = 'ssd-frame-shell-ready';
export const READY_MAX_AGE = 90;

/**
 * @param {string|null} runtimeDir
 * @param {number} [nowSeconds]
 * @returns {boolean}
 */
export function shellReadyAt(runtimeDir,
    nowSeconds = GLib.get_real_time() / 1_000_000) {
    if (!runtimeDir)
        return false;
    const path = GLib.build_filenamev([runtimeDir, READY_NAME]);
    try {
        const info = Gio.File.new_for_path(path)
            .query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null);
        const age = nowSeconds - info.get_attribute_uint64('time::modified');
        return age >= 0 && age <= READY_MAX_AGE;
    } catch (_e) {
        return false;
    }
}
