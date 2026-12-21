// Window tag resolution across Shell versions.
//
// GNOME Shell 49+ exposes Meta.Window.get_tag(), set by
// xdg_toplevel_tag_manager_v1. GNOME Shell 46-48 has no tag protocol; the
// proxy publishes the same tags in per-proxy files under
// `ssd-frame-tags/` and this source matches them to watched windows by the
// proxy PID (what Mutter reports for proxied surfaces), app_id/title and
// geometry. The version branch lives here so business code only asks for a
// window's tag.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {CAPS} from './runtime.js';
import {matchProxyTags, parseProxyTagDocument} from './tagsPure.js';
import {proxyTagDir} from '../infra/sessionStatus.js';

function isProcessAlive(pid) {
    return Number.isInteger(pid) && pid > 0 &&
        GLib.file_test(`/proc/${pid}`, GLib.FileTest.EXISTS);
}

function readTagEntries(directory) {
    if (!directory || !GLib.file_test(directory, GLib.FileTest.IS_DIR))
        return [];
    let dir = null;
    try {
        dir = GLib.Dir.open(directory, 0);
    } catch (_e) {
        return [];
    }
    const entries = [];
    try {
        let name;
        while ((name = dir.read_name()) !== null) {
            if (!name.endsWith('.json'))
                continue;
            const path = GLib.build_filenamev([directory, name]);
            let text;
            try {
                const [ok, contents] =
                    Gio.File.new_for_path(path).load_contents(null);
                if (!ok)
                    continue;
                text = new TextDecoder().decode(contents);
            } catch (_e) {
                continue;
            }
            const document = parseProxyTagDocument(text);
            if (!isProcessAlive(document.proxyPid))
                continue;
            entries.push(...document.entries);
        }
    } catch (_e) {
        // A directory can change while we are walking it.
    } finally {
        try {
            dir.close();
        } catch (_e) {
            // already closed
        }
    }
    entries.sort((a, b) =>
        a.proxyPid - b.proxyPid ||
        a.client - b.client ||
        a.win - b.win ||
        (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
    return entries;
}

function windowSnapshot(win, order) {
    let pid = 0;
    let title = '';
    let width = 0;
    let height = 0;
    const appIds = [];
    try {
        pid = Number(win.get_pid?.() ?? 0);
        title = String(win.get_title?.() ?? '');
        const frame = win.get_frame_rect?.();
        if (frame) {
            width = Number(frame.width) || 0;
            height = Number(frame.height) || 0;
        }
        for (const id of [
            win.get_wm_class?.(),
            win.get_wm_class_instance?.(),
            win.get_gtk_application_id?.(),
            win.get_sandboxed_app_id?.(),
        ]) {
            if (id)
                appIds.push(String(id));
        }
    } catch (_e) {
        // A closing window may refuse a property.
    }
    const id = Number(win.get_id?.() ?? order);
    return {
        key: win,
        order: Number.isFinite(id) ? id : order,
        pid,
        appIds,
        title,
        width,
        height,
    };
}

/**
 * Per-tracker tag lookup. On 49+ it reads Meta.Window.get_tag(); on 46-48 it
 * maintains the matched tags from the proxy runtime files and reports the
 * windows whose effective tag changed on each refresh.
 */
export class WindowTagSource {
    constructor({directory = null} = {}) {
        this._directory = directory;
        this._enabled = false;
        this._tags = new Map();
    }

    enable() {
        this._enabled = true;
        this._tags.clear();
    }

    disable() {
        this._enabled = false;
        this._tags.clear();
    }

    tagFor(win) {
        if (CAPS.nativeWindowTags) {
            try {
                return win?.get_tag?.() ?? null;
            } catch (_e) {
                return null;
            }
        }
        return this._tags.get(win) ?? null;
    }

    /**
     * Re-read the runtime tag files and return the watched windows whose tag
     * changed since the previous refresh. Native tag versions are event-driven
     * and need no poll.
     */
    refresh(windows) {
        if (CAPS.nativeWindowTags || !this._enabled)
            return [];
        const list = Array.from(windows ?? []);
        const directory = this._directory ?? proxyTagDir();
        const entries = readTagEntries(directory);
        const snapshots = list.map((win, index) =>
            windowSnapshot(win, index));
        const matched = matchProxyTags(entries, snapshots);
        const changed = [];
        for (const win of list) {
            const previous = this._tags.get(win) ?? null;
            const next = matched.get(win) ?? null;
            if (previous === next)
                continue;
            if (next === null)
                this._tags.delete(win);
            else
                this._tags.set(win, next);
            changed.push(win);
        }
        const watched = new Set(list);
        for (const win of [...this._tags.keys()]) {
            if (!watched.has(win))
                this._tags.delete(win);
        }
        return changed;
    }
}
