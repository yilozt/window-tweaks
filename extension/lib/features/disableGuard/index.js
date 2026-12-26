// Disable confirmation feature.
//
// Watches the Shell extension settings, lists the applications currently
// connected through the decoration proxy before a manual disable, and hands
// the pending stop/relaunch action to the proxy session feature. A disable
// that bypasses the settings guard leaves the proxy alive; a confirmed disable
// stops it and schedules the requested relaunches after the disable.

import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Feature} from '../feature.js';
import {DisableHandoff} from '../contracts.js';
import {isX11Window} from '../../compat/window.js';
import {TAG_CSD, TAG_NONE, TAG_SSD} from '../../core/tags.js';
import {DisableGuard, captureRelaunch, scheduleRelaunch}
    from './guard.js';
import {windowAppId} from '../windowList.js';

export class DisableGuardFeature extends Feature {
    static id = 'disableGuard';
    static provides = ['disableIntent'];

    constructor() {
        super();
        this._guard = null;
        this._handoff = new DisableHandoff();
    }

    enable(ctx) {
        super.enable(ctx);
        this._handoff.clear();
        ctx.provide('disableIntent', this._handoff);
        // Intercept a manual disable and list the managed apps before the
        // proxy (and every client connected to it) is stopped.
        this._guard = new DisableGuard(
            () => this._managedApps(),
            action => {
                this._handoff.request(action);
            });
        this._guard.enable();
    }

    /**
     * Applications currently connected through the decoration proxy, grouped
     * for the disable confirmation dialog. Every proxy toplevel carries an
     * `ssd-frame:` tag; SSDs get the Shell frame, CSD/frameless ones keep
     * their own chrome but still lose their Wayland connection on stop.
     * X11 windows are restyled in place by the helper and regain Mutter's
     * decorations on disable, so they stay open and are not listed.
     */
    _managedApps() {
        const groups = new Map();
        for (const win of this.ctx.watchedWindows()) {
            if (isX11Window(win))
                continue;
            let tag;
            try {
                tag = this.ctx.tagForWindow(win) ?? null;
            } catch (_e) {
                continue;
            }
            if (tag !== TAG_SSD && tag !== TAG_CSD && tag !== TAG_NONE)
                continue;
            let title = '';
            let wmClass = '';
            let app = null;
            try {
                title = win.get_title() || '';
                wmClass = win.get_wm_class?.() || '';
                app = Shell.WindowTracker.get_default()
                    .get_window_app(win);
            } catch (_e) {
                // a closing window may refuse a property
            }
            const appId = windowAppId(win);
            const pid = win.get_pid?.() ?? 0;
            const relaunch = captureRelaunch(app);
            const key = relaunch
                ? (relaunch.kind === 'desktop'
                    ? `desktop:${relaunch.id}`
                    : `pid:${pid}`)
                : (appId || wmClass || title || `window:${win.get_id()}`);
            let group = groups.get(key);
            if (!group) {
                const appInfo = app?.get_app_info?.() ?? null;
                let path = '';
                try {
                    path = appInfo?.get_executable?.() ?? '';
                } catch (_e) {
                    // no executable in the desktop entry
                }
                if (path && !path.startsWith('/')) {
                    try {
                        path = GLib.find_program_in_path(path) ?? path;
                    } catch (_e) {
                        // keep the Exec name when PATH lookup fails
                    }
                }
                try {
                    const desktop = appInfo?.get_filename?.() ?? '';
                    const executable = GLib.path_get_basename(path || '');
                    if ((!path || executable === 'env' ||
                        executable === 'flatpak') && desktop)
                        path = desktop;
                } catch (_e) {
                    // keep the executable path
                }
                let icon = null;
                try {
                    icon = app?.create_icon_texture?.(32) ?? null;
                } catch (_e) {
                    // fall through to the generic icon below
                }
                if (!icon) {
                    icon = new St.Icon({
                        icon_name: 'application-x-executable-symbolic',
                        icon_size: 32,
                    });
                }
                group = {
                    key,
                    name: app?.get_name?.() || wmClass || appId ||
                        relaunch?.name || title || 'Application',
                    path: path || appId || wmClass || '',
                    icon,
                    titles: [],
                    relaunch,
                };
                groups.set(key, group);
            }
            if (title && !group.titles.includes(title))
                group.titles.push(title);
            if (!group.relaunch && relaunch)
                group.relaunch = relaunch;
        }
        return [...groups.values()].map(group => ({
            name: group.name,
            title: group.titles.length
                ? group.titles.join(' · ')
                : group.name,
            path: group.path,
            icon: group.icon,
            relaunch: group.relaunch,
        }));
    }

    disable() {
        const handoff = this._handoff;
        const relaunch = handoff?.relaunch ?? null;
        this._guard?.destroy();
        this._guard = null;
        handoff?.clear();
        if (this.ctx)
            this.ctx.revoke('disableIntent', handoff);
        if (relaunch?.length)
            scheduleRelaunch(relaunch);
        super.disable();
    }
}
