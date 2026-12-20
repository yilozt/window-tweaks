// The "Window Settings" entry in the Shell window menu.
//
// The Shell builds a fresh window menu for every right click. Patch the
// builder once and add the settings item just before the final separator and
// Close entry, the way application menus carry their own settings action.
// Activating it asks the Shell Extensions service to open this extension's
// prefs dialog, so prefs.js stays the single prefs entry point.

import {debugLog} from '../log.js';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {WindowMenu} from 'resource:///org/gnome/shell/ui/windowMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Feature} from './feature.js';

const EXTENSIONS_SERVICE = 'org.gnome.Shell.Extensions';
const EXTENSIONS_PATH = '/org/gnome/Shell/Extensions';

/**
 * Ask the session's extension service to show the preferences window for a
 * UUID. The service owns the dialog and its lifetime; the Shell only sends
 * the request.
 */
export function openExtensionPrefs(uuid) {
    if (!uuid)
        return;
    try {
        Gio.DBus.session.call(
            EXTENSIONS_SERVICE,
            EXTENSIONS_PATH,
            EXTENSIONS_SERVICE,
            'OpenExtensionPrefs',
            new GLib.Variant('(ssa{sv})', [uuid, '', {}]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (connection, result) => {
                try {
                    connection.call_finish(result);
                } catch (e) {
                    debugLog(`[ssd-frame-shell] open prefs failed: ${e}`);
                }
            });
    } catch (e) {
        debugLog(`[ssd-frame-shell] open prefs failed: ${e}`);
    }
}

export class WindowSettingsFeature extends Feature {
    static id = 'windowSettings';

    /**
     * @param {((uuid: string) => void)|null} [openPrefs] - test or alternate
     *   opener; defaults to the extension service request.
     */
    constructor(openPrefs = null) {
        super();
        this._openPrefs = openPrefs;
        this._buildMenu = null;
    }

    enable(ctx = this.ctx) {
        super.enable(ctx);
        this._openPrefs ??= openExtensionPrefs;
        this._patchWindowMenu();
    }

    disable() {
        if (this._buildMenu && WindowMenu.prototype._buildMenu)
            WindowMenu.prototype._buildMenu = this._buildMenu;
        this._buildMenu = null;
        this._openPrefs = null;
        super.disable();
    }

    _patchWindowMenu() {
        if (this._buildMenu)
            return;
        const original = WindowMenu.prototype._buildMenu;
        if (typeof original !== 'function')
            return;
        this._buildMenu = original;
        const feature = this;
        WindowMenu.prototype._buildMenu = function(window) {
            original.call(this, window);
            feature._addItem(this);
        };
    }

    _addItem(menu) {
        const item = new PopupMenu.PopupMenuItem(_('Window Settings'));
        // Match the Shell's window-menu actions: an empty ornament slot
        // keeps the label aligned with the other entries.
        item.setOrnament(PopupMenu.Ornament.NONE);
        item.connect('activate', () => {
            this._openPrefs?.(this.ctx?.uuid ?? '');
        });
        const items = menu._getMenuItems?.() ?? [];
        // The built-in menu ends with a separator and Close; insert the
        // settings entry before that existing separator without adding a
        // second divider of our own.
        const position = items.length >= 2 ? items.length - 2 : items.length;
        menu.addMenuItem(item, position);
    }
}
