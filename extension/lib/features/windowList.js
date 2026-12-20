// Readiness marker and published window list for the preferences window.
//
// The extension writes `$XDG_RUNTIME_DIR/ssd-frame-shell-ready` and refreshes
// it every 30 s; the decoration proxy withholds server-side decoration when
// the file is missing or older than 90 s. The prefs window also gets the list
// of open windows from `ssd-frame-windows.json`, debounced so opening several
// windows in a row is one write. Both files use sessionStatus.js paths so a
// devkit test shell keeps its own state directory.

import {debugLog} from '../infra/log.js';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import {Feature} from './feature.js';
import {readyFile, windowListFile} from '../infra/sessionStatus.js';

const READY_REFRESH_SECONDS = 30;
const WINDOWS_WRITE_DELAY_MS = 250;

/**
 * The app id shown in the prefs window and disable dialog. An unassociated
 * window gets a synthetic `window:N` app from the tracker; the window's own
 * ids are more useful for a rule.
 */
export function windowAppId(win) {
    try {
        const app = Shell.WindowTracker.get_default()
            .get_window_app(win);
        const id = app?.get_id?.() ?? '';
        if (id && !id.startsWith('window:'))
            return id;
    } catch (_e) {
        // no tracker or app not resolved
    }
    return win.get_gtk_application_id?.() ||
        win.get_sandboxed_app_id?.() || '';
}

export class WindowListFeature extends Feature {
    static id = 'windowList';

    constructor() {
        super();
        this._readyId = 0;
        this._windowsId = 0;
        this._destroyed = false;
    }

    enable(ctx) {
        super.enable(ctx);
        this._destroyed = false;
        this._windowsId = 0;
        // The decoration proxy only advertises SSD while this file is fresh.
        this._writeReady();
        this._readyId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            READY_REFRESH_SECONDS, () => {
                this._writeReady();
                // Keep the picker's list fresh even when no window changed.
                this._writeWindows();
                return GLib.SOURCE_CONTINUE;
            });
        this._scheduleWindowsWrite();
    }

    _readyPath() {
        return readyFile();
    }

    _writeReady() {
        if (this._destroyed)
            return;
        const path = this._readyPath();
        if (!path)
            return;
        try {
            const file = Gio.File.new_for_path(path);
            file.replace_contents(
                `${Math.floor(GLib.get_monotonic_time() / 1000)}\n`,
                null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            debugLog(`[window-tweaks] could not write ${path}: ${e}`);
        }
    }

    _clearReady() {
        const path = this._readyPath();
        if (!path)
            return;
        try {
            Gio.File.new_for_path(path).delete(null);
        } catch (_e) {
            // already gone
        }
    }

    _scheduleWindowsWrite() {
        if (this._destroyed || this._windowsId)
            return;
        this._windowsId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            WINDOWS_WRITE_DELAY_MS, () => {
                this._windowsId = 0;
                this._writeWindows();
                return GLib.SOURCE_REMOVE;
            });
    }

    _writeWindows() {
        if (this._destroyed)
            return;
        const path = windowListFile();
        if (!path)
            return;
        const windows = [];
        for (const win of this.ctx.watched) {
            try {
                windows.push({
                    title: win.get_title() || '',
                    app_id: windowAppId(win),
                    wm_class: win.get_wm_class?.() || '',
                    wm_class_instance: win.get_wm_class_instance?.() || '',
                    decorated: this.ctx.frames.has(win),
                });
            } catch (_e) {
                // a closing window is not worth publishing
            }
        }
        try {
            Gio.File.new_for_path(path).replace_contents(
                `${JSON.stringify(windows)}\n`, null, false,
                Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            debugLog(`[window-tweaks] could not write ${path}: ${e}`);
        }
    }

    _clearWindows() {
        if (this._windowsId) {
            GLib.source_remove(this._windowsId);
            this._windowsId = 0;
        }
        const path = windowListFile();
        if (!path)
            return;
        try {
            Gio.File.new_for_path(path).delete(null);
        } catch (_e) {
            // already gone
        }
    }

    onWindowAdded(_win, _frame) {
        this._scheduleWindowsWrite();
    }

    onWindowRemoved(_win, _frame) {
        this._scheduleWindowsWrite();
    }

    disable() {
        this._destroyed = true;
        if (this._readyId) {
            GLib.source_remove(this._readyId);
            this._readyId = 0;
        }
        this._clearReady();
        this._clearWindows();
        super.disable();
    }
}
