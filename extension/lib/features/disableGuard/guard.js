// Confirmation before disabling the extension kills connected SSD clients.
//
// Every client launched through the decoration proxy is connected to its
// socket, so a clean disable has to stop the proxy and that closes all those
// clients. GNOME Shell has no synchronous veto in Extension.disable(): the
// enabled/disabled state lives in org.gnome.shell GSettings and Shell's
// ExtensionManager applies it asynchronously on an idle callback. This guard
// catches that setting change while the extension is still running, restores
// it, and shows a modal dialog listing the managed applications. The user can
// cancel, close them and disable, or disable and reopen them as CSD clients.
// Only after confirmation is the pending action handed to the tracker, which
// stops the proxy on disable. A disable path that bypasses the settings
// (session mode, Shell shutdown, another extension's rebase) leaves the
// proxy alive instead of silently killing clients.

import {boxLayout} from '../../compat/layout.js';
import {_} from '../../infra/i18n.js';
import {debugLog} from '../../infra/log.js';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ModalDialog} from 'resource:///org/gnome/shell/ui/modalDialog.js';

export const EXTENSION_UUID = 'window-tweaks@yilozt';
const RELAUNCH_DELAY_MS = 600;

/**
 * How to relaunch a managed window's application once the proxy is gone.
 * Shell resolves window-backed apps (no desktop entry) to a synthetic app;
 * those have no launch command and are left to the close-only path.
 */
export function captureRelaunch(app) {
    const appId = app?.get_id?.() ?? '';
    const appInfo = app?.get_app_info?.() ?? null;
    if (!appInfo || !appId || appId.startsWith('window:'))
        return null;
    return {
        kind: 'desktop',
        id: appId,
        name: app.get_name?.() || appInfo.get_name?.() || appId,
    };
}

function launchDesktop(spec) {
    if (!spec.id)
        return false;
    let info = GioUnix.DesktopAppInfo.new(spec.id);
    if (!info && !spec.id.endsWith('.desktop'))
        info = GioUnix.DesktopAppInfo.new(`${spec.id}.desktop`);
    if (!info)
        return false;
    info.launch([], null);
    return true;
}

/**
 * Relaunch apps after the extension has disabled and its Shell environment
 * has been restored, so the new processes connect to Mutter directly and get
 * their own client-side decorations.
 */
export function scheduleRelaunch(specs) {
    if (!Array.isArray(specs) || specs.length === 0)
        return 0;
    debugLog(`[window-tweaks] scheduling relaunch of ${specs.length} ` +
        `application(s)`);
    return GLib.timeout_add(GLib.PRIORITY_DEFAULT, RELAUNCH_DELAY_MS, () => {
        for (const spec of specs) {
            try {
                if (!launchDesktop(spec)) {
                    debugLog(`[window-tweaks] could not reopen ` +
                        `${spec.name ?? spec.id ?? 'application'}: ` +
                        `desktop entry not found`);
                }
            } catch (e) {
                debugLog(`[window-tweaks] could not reopen ` +
                    `${spec.name ?? spec.id ?? 'application'}: ${e}`);
            }
        }
        return GLib.SOURCE_REMOVE;
    });
}

function relaunchSpecs(apps) {
    const specs = [];
    const seen = new Set();
    for (const app of apps) {
        const spec = app.relaunch;
        if (!spec)
            continue;
        const key = spec.id ?? JSON.stringify(spec);
        if (seen.has(key))
            continue;
        seen.add(key);
        specs.push(spec);
    }
    return specs;
}

export class DisableGuard {
    /**
     * @param {() => {name: string, title: string, path: string,
     *   icon: object|null, relaunch: object|null}[]} getApps managed
     *   applications snapshot
     * @param {(action: {stopProxy: boolean,
     *   relaunch: object[]|null}|null) => void} onPending
     */
    constructor(getApps, onPending) {
        this._getApps = getApps;
        this._onPending = onPending;
        this._shellSettings = null;
        this._settingsIds = [];
        this._dialog = null;
        this._updating = false;
        this._allowDisable = false;
        this._destroyed = false;
        this._manager = null;
        this._originalDisableExtension = null;
    }

    enable() {
        try {
            this._shellSettings = new Gio.Settings({
                schema_id: 'org.gnome.shell',
            });
        } catch (e) {
            debugLog(`[window-tweaks] cannot watch Shell extension ` +
                `settings: ${e}`);
            return;
        }
        for (const key of ['enabled-extensions', 'disabled-extensions',
            'disable-user-extensions']) {
            this._settingsIds.push(this._shellSettings.connect(
                `changed::${key}`, () => this._onSettingsChanged()));
        }
        // Older Shells call extension.disable() synchronously from the
        // settings-change handler, before this guard's handler can run.
        // Intercept the ExtensionManager entry point used by the
        // gnome-extensions D-Bus service and the Extensions app.
        const manager = Main.extensionManager;
        if (manager &&
            typeof manager.disableExtension === 'function') {
            const original = manager.disableExtension;
            const guard = this;
            this._manager = manager;
            this._originalDisableExtension = original;
            manager.disableExtension = function (uuid) {
                if (guard._interceptDisableRequest(uuid))
                    return true;
                return original.call(this, uuid);
            };
        }
    }

    /**
     * Catch an explicit disable request before Shell tears the extension
     * down. Returns true when this guard handled it (dialog shown or allowed
     * through), false when the Shell should proceed normally.
     */
    _interceptDisableRequest(uuid) {
        if (uuid !== EXTENSION_UUID || this._destroyed ||
            this._allowDisable)
            return false;
        if (this._dialog) {
            this._onSettingsChanged();
            return true;
        }
        const apps = this._getApps();
        if (apps.length === 0) {
            this._allowDisable = true;
            this._onPending({stopProxy: true, relaunch: null});
            debugLog('[window-tweaks] disabling with no managed SSD apps');
            return false;
        }
        this._showDialog(apps);
        return true;
    }

    _settingsDisabled() {
        if (!this._shellSettings)
            return false;
        if (this._shellSettings.get_boolean('disable-user-extensions'))
            return true;
        const disabled = this._shellSettings.get_strv('disabled-extensions');
        if (disabled.includes(EXTENSION_UUID))
            return true;
        const enabled = this._shellSettings.get_strv('enabled-extensions');
        return !enabled.includes(EXTENSION_UUID);
    }

    _revertSettings() {
        if (!this._shellSettings)
            return;
        this._updating = true;
        try {
            if (this._shellSettings.get_boolean('disable-user-extensions'))
                this._shellSettings.set_boolean('disable-user-extensions', false);
            const disabled = this._shellSettings.get_strv('disabled-extensions');
            if (disabled.includes(EXTENSION_UUID)) {
                this._shellSettings.set_strv('disabled-extensions',
                    disabled.filter(uuid => uuid !== EXTENSION_UUID));
            }
            const enabled = this._shellSettings.get_strv('enabled-extensions');
            if (!enabled.includes(EXTENSION_UUID)) {
                this._shellSettings.set_strv('enabled-extensions',
                    [...enabled, EXTENSION_UUID]);
            }
        } catch (e) {
            debugLog(`[window-tweaks] could not revert disable: ${e}`);
        } finally {
            this._updating = false;
        }
    }

    _onSettingsChanged() {
        if (this._destroyed || this._updating || this._allowDisable)
            return;
        if (!this._settingsDisabled())
            return;
        if (this._dialog) {
            // The disable action may change two keys in a row; keep the
            // extension enabled until the user chooses in the dialog.
            this._revertSettings();
            return;
        }
        const apps = this._getApps();
        if (apps.length === 0) {
            // Nothing is connected to the proxy through an open SSD window:
            // let the disable proceed and stop the proxy cleanly.
            this._allowDisable = true;
            this._onPending({stopProxy: true, relaunch: null});
            debugLog('[window-tweaks] disabling with no managed SSD apps');
            return;
        }
        this._revertSettings();
        this._showDialog(apps);
    }

    _showDialog(apps) {
        const canReopen = apps.some(app => app.relaunch);
        const content = new Dialog.MessageDialogContent({
            title: _('Disable Window Tweaks?'),
            description: canReopen
                ? _('Save your work first. These apps will close; Reopen and ' +
                    'Disable relaunches them with client-side decorations.')
                : _('Save your work first. These apps will close and not ' +
                    'reopen.'),
        });

        const heading = new St.Label({
            text: _('Applications using the Shell frame'),
            style_class: 'wt-disable-apps-heading',
            x_align: Clutter.ActorAlign.START,
        });
        const list = new St.BoxLayout(boxLayout({
            style_class: 'wt-disable-list',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        }));
        for (const app of apps) {
            const row = new St.BoxLayout(boxLayout({
                style_class: 'wt-disable-app-row',
                orientation: Clutter.Orientation.HORIZONTAL,
                x_expand: true,
            }));
            const iconBin = new St.Bin({
                style_class: 'wt-disable-app-icon',
                child: app.icon ?? null,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const text = new St.BoxLayout(boxLayout({
                style_class: 'wt-disable-app-text',
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const title = new St.Label({
                text: app.title || app.name || _('Application'),
                style_class: 'wt-disable-app-title',
                x_expand: true,
            });
            title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            title.clutter_text.line_wrap = false;
            const path = new St.Label({
                text: app.path || '',
                style_class: 'wt-disable-app-path',
                x_expand: true,
            });
            path.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
            path.clutter_text.line_wrap = false;
            path.visible = Boolean(app.path);
            text.add_child(title);
            text.add_child(path);
            row.add_child(iconBin);
            row.add_child(text);
            list.add_child(row);
        }
        const scroll = new St.ScrollView({
            style_class: 'wt-disable-list-scroll',
            child: list,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
        });
        const listWrap = new St.BoxLayout(boxLayout({
            style_class: 'wt-disable-apps',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        }));
        listWrap.add_child(heading);
        listWrap.add_child(scroll);
        content.add_child(listWrap);

        const dialog = new ModalDialog({
            styleClass: 'window-tweaks-disable-dialog',
        });
        this._dialog = dialog;
        dialog.connect('closed', () => {
            if (this._dialog === dialog)
                this._dialog = null;
        });
        dialog.contentLayout.add_child(content);
        const cancel = dialog.addButton({
            label: _('Cancel'),
            action: () => this._cancelDialog(),
            default: true,
            key: Clutter.KEY_Escape,
        });
        if (canReopen) {
            dialog.addButton({
                label: _('Reopen and Disable'),
                action: () => this._confirm(true, apps),
            });
        }
        const closeButton = dialog.addButton({
            label: _('Close and Disable'),
            action: () => this._confirm(false, apps),
        });
        closeButton.add_style_class_name('wt-disable-danger');
        dialog.setInitialKeyFocus(cancel);
        debugLog(`[window-tweaks] disable confirmation: ` +
            `${apps.map(app => app.name).join(', ')}`);
        if (!dialog.open())
            this._cancelDialog();
    }

    _closeDialog() {
        const dialog = this._dialog;
        this._dialog = null;
        if (!dialog)
            return;
        try {
            dialog.close();
        } catch (_e) {
            try {
                dialog.destroy();
            } catch (_e2) {
                // already gone
            }
        }
    }

    _cancelDialog() {
        if (this._destroyed || !this._dialog)
            return;
        this._closeDialog();
        debugLog('[window-tweaks] disable cancelled');
    }

    _confirm(reopen, apps) {
        if (this._destroyed)
            return;
        const specs = reopen ? relaunchSpecs(apps) : null;
        this._allowDisable = true;
        this._closeDialog();
        this._onPending({stopProxy: true, relaunch: specs});
        debugLog(`[window-tweaks] disable confirmed ` +
            `(reopen=${Boolean(specs?.length)})`);
        try {
            Gio.DBus.session.call(
                'org.gnome.Shell.Extensions',
                '/org/gnome/Shell/Extensions',
                'org.gnome.Shell.Extensions', 'DisableExtension',
                new GLib.Variant('(s)', [EXTENSION_UUID]),
                null, Gio.DBusCallFlags.NONE, -1, null,
                (connection, result) => {
                    try {
                        const [ok] = connection.call_finish(result)
                            .deep_unpack();
                        if (!ok)
                            throw new Error('the Shell refused the request');
                    } catch (e) {
                        debugLog(`[window-tweaks] disable request ` +
                            `failed: ${e}`);
                        if (!this._destroyed) {
                            this._allowDisable = false;
                            this._onPending(null);
                        }
                    }
                });
        } catch (e) {
            debugLog(`[window-tweaks] disable request failed: ${e}`);
            this._allowDisable = false;
            this._onPending(null);
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._manager && this._originalDisableExtension) {
            this._manager.disableExtension = this._originalDisableExtension;
        }
        this._manager = null;
        this._originalDisableExtension = null;
        this._closeDialog();
        if (this._shellSettings) {
            for (const id of this._settingsIds)
                this._shellSettings.disconnect(id);
        }
        this._settingsIds = [];
        this._shellSettings = null;
    }
}
