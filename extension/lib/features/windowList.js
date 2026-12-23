// Readiness marker and published window list for the preferences window.
//
// The extension writes `$XDG_RUNTIME_DIR/ssd-frame-shell-ready` and refreshes
// it every 30 s; the decoration proxy withholds server-side decoration when
// the file is missing or older than 90 s. The prefs window also gets the list
// of open windows from `ssd-frame-windows.json`, debounced so opening several
// windows in a row is one write. The list is only rewritten when its content
// changes; the 30 s refresh keeps the file's age valid for the prefs reader
// without replacing unchanged JSON. Both files use sessionStatus.js paths so
// a devkit test shell keeps its own state directory.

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
        this._watchedSignals = new Map();
        this._lastWindowsJson = null;
    }

    enable(ctx) {
        super.enable(ctx);
        this._destroyed = false;
        this._windowsId = 0;
        this._watchedSignals.clear();
        this._lastWindowsJson = null;
        // The decoration proxy only advertises SSD while this file is fresh.
        this._writeReady();
        this._readyId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            READY_REFRESH_SECONDS, () => {
                this._writeReady();
                // Catch a missed window signal without rewriting identical
                // content; otherwise only refresh the file age.
                if (!this._writeWindows())
                    this._refreshWindowsAge();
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
            return false;
        const path = windowListFile();
        if (!path)
            return false;
        const windows = [];
        for (const win of this.ctx.watchedWindows()) {
            try {
                windows.push({
                    title: win.get_title() || '',
                    app_id: windowAppId(win),
                    wm_class: win.get_wm_class?.() || '',
                    wm_class_instance: win.get_wm_class_instance?.() || '',
                    decorated: this.ctx.isDecorated(win),
                });
            } catch (_e) {
                // a closing window is not worth publishing
            }
        }
        const json = `${JSON.stringify(windows)}\n`;
        if (json === this._lastWindowsJson)
            return false;
        try {
            Gio.File.new_for_path(path).replace_contents(
                json, null, false,
                Gio.FileCreateFlags.REPLACE_DESTINATION, null);
            this._lastWindowsJson = json;
            return true;
        } catch (e) {
            debugLog(`[window-tweaks] could not write ${path}: ${e}`);
            return false;
        }
    }

    /**
     * Keep the window list's mtime fresh so the prefs reader's 90 s age check
     * does not reject an unchanged list. The JSON content is not rewritten.
     */
    _refreshWindowsAge() {
        if (this._destroyed)
            return;
        const path = windowListFile();
        if (!path)
            return;
        try {
            const file = Gio.File.new_for_path(path);
            if (!file.query_exists(null))
                return;
            file.set_attribute_uint64('time::modified',
                Math.floor(GLib.get_real_time() / 1_000_000),
                Gio.FileQueryInfoFlags.NONE, null);
        } catch (_e) {
            // A missing or read-only state directory is not worth logging
            // every 30 s; the next content change will try again.
        }
    }

    _clearWindows() {
        if (this._windowsId) {
            GLib.source_remove(this._windowsId);
            this._windowsId = 0;
        }
        this._lastWindowsJson = null;
        const path = windowListFile();
        if (!path)
            return;
        try {
            Gio.File.new_for_path(path).delete(null);
        } catch (_e) {
            // already gone
        }
    }

    _connectWindow(win) {
        if (this._watchedSignals.has(win))
            return;
        this._watchedSignals.set(win, true);
        try {
            win.connectObject(
                'notify::title', () => this._scheduleWindowsWrite(),
                'notify::wm-class', () => this._scheduleWindowsWrite(),
                'notify::gtk-application-id',
                () => this._scheduleWindowsWrite(),
                this);
        } catch (_e) {
            // A closing window can refuse new handlers.
        }
    }

    _disconnectWindow(win) {
        if (!this._watchedSignals.delete(win))
            return;
        try {
            win.disconnectObject(this);
        } catch (_e) {
            // already gone
        }
    }

    onWindowAdded(win, _frame) {
        this._connectWindow(win);
        this._scheduleWindowsWrite();
    }

    onWindowRemoved(win, _frame) {
        if (!this.ctx.isWatched(win))
            this._disconnectWindow(win);
        this._scheduleWindowsWrite();
    }

    disable() {
        this._destroyed = true;
        for (const win of [...this._watchedSignals.keys()])
            this._disconnectWindow(win);
        this._watchedSignals.clear();
        if (this._readyId) {
            GLib.source_remove(this._readyId);
            this._readyId = 0;
        }
        this._clearReady();
        this._clearWindows();
        super.disable();
    }
}
