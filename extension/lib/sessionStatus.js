// Whether the Shell frame is answering, for the preferences window.
//
// The extension writes `$XDG_RUNTIME_DIR/ssd-frame-shell-ready` and refreshes
// it every 30 s; the decoration proxy withholds server-side decoration when
// the file is missing or older than 90 s. A devkit test shell points
// `SSD_FRAME_READY_PATH` at its own state so it does not make the login
// session's proxy believe the real extension loaded. Read the same fact here,
// with the file's modification time rather than the monotonic stamp in its
// content, because the prefs process is not the process that wrote it.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const READY_NAME = 'ssd-frame-shell-ready';
export const READY_MAX_AGE = 90;

/**
 * The marker path. A devkit Shell shares the login runtime, so its test
 * harness points this at its own state directory; a normal Shell leaves it
 * unset.
 *
 * @param {string|null} [runtimeDir]
 * @returns {string|null}
 */
export function readyFile(runtimeDir = GLib.get_user_runtime_dir()) {
    const override = GLib.getenv('SSD_FRAME_READY_PATH');
    if (override)
        return override;
    if (!runtimeDir)
        return null;
    return GLib.build_filenamev([runtimeDir, READY_NAME]);
}

/**
 * @param {string|null} path
 * @param {number} [nowSeconds]
 * @returns {boolean}
 */
export function shellReadyAt(path,
    nowSeconds = GLib.get_real_time() / 1_000_000) {
    if (!path)
        return false;
    try {
        const info = Gio.File.new_for_path(path)
            .query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null);
        const age = nowSeconds - info.get_attribute_uint64('time::modified');
        return age >= 0 && age < READY_MAX_AGE;
    } catch (_e) {
        return false;
    }
}
