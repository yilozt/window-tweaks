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
export const WINDOWS_NAME = 'ssd-frame-windows.json';
export const WINDOWS_MAX_AGE = 90;
export const TAG_DIR_NAME = 'ssd-frame-tags';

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
 * @param {string|null} [path]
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

/**
 * Where the extension publishes the open windows for the preferences picker.
 * Like the readiness marker, a test Shell keeps it in its own state directory
 * instead of the login runtime.
 *
 * @param {string|null} [runtimeDir]
 * @returns {string|null}
 */
export function windowListFile(runtimeDir = GLib.get_user_runtime_dir()) {
    const override = GLib.getenv('SSD_FRAME_READY_PATH');
    if (override)
        return GLib.build_filenamev([GLib.path_get_dirname(override),
            WINDOWS_NAME]);
    if (!runtimeDir)
        return null;
    return GLib.build_filenamev([runtimeDir, WINDOWS_NAME]);
}

/**
 * Directory where each decoration proxy publishes its runtime tag map for
 * Shell 46-48 (which lacks `xdg_toplevel_tag_manager_v1`). Like the other
 * session files, a test Shell keeps it next to its own readiness marker.
 *
 * @param {string|null} [runtimeDir]
 * @returns {string|null}
 */
export function proxyTagDir(runtimeDir = GLib.get_user_runtime_dir()) {
    const override = GLib.getenv('SSD_FRAME_READY_PATH');
    if (override)
        return GLib.build_filenamev([GLib.path_get_dirname(override),
            TAG_DIR_NAME]);
    if (!runtimeDir)
        return null;
    return GLib.build_filenamev([runtimeDir, TAG_DIR_NAME]);
}

/**
 * The open windows written by the extension, or an empty list when the file is
 * missing, stale or malformed. Entries carry `title`, `app_id`, `wm_class`,
 * `wm_class_instance` and `decorated`.
 *
 * @param {string|null} path
 * @param {number} [nowSeconds]
 * @returns {{title: string, app_id: string, wm_class: string,
 *   wm_class_instance: string, decorated: boolean}[]}
 */
export function readWindowList(path,
    nowSeconds = GLib.get_real_time() / 1_000_000) {
    if (!path)
        return [];
    try {
        const info = Gio.File.new_for_path(path)
            .query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null);
        const age = nowSeconds - info.get_attribute_uint64('time::modified');
        if (age < 0 || age >= WINDOWS_MAX_AGE)
            return [];
        const [ok, contents] = Gio.File.new_for_path(path)
            .load_contents(null);
        if (!ok)
            return [];
        const parsed = JSON.parse(new TextDecoder().decode(contents));
        if (!Array.isArray(parsed))
            return [];
        return parsed
            .filter(entry => entry && typeof entry === 'object')
            .map(entry => ({
                title: String(entry.title ?? ''),
                app_id: String(entry.app_id ?? ''),
                wm_class: String(entry.wm_class ?? ''),
                wm_class_instance: String(entry.wm_class_instance ?? ''),
                decorated: Boolean(entry.decorated),
            }))
            .filter(entry => entry.app_id || entry.wm_class ||
                entry.wm_class_instance);
    } catch (_e) {
        return [];
    }
}
