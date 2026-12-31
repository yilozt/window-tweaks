// Single owner of the Shell window-menu patch.
//
// The Shell builds a fresh window menu for every right click. Features that
// contribute entries (Window Settings, Fullscreen to Window) register a
// handler here instead of patching WindowMenu.prototype themselves, so the
// prototype is wrapped once and restored once on disable regardless of how
// many contributions exist.

import {debugLog} from '../infra/log.js';
import {WindowMenu} from 'resource:///org/gnome/shell/ui/windowMenu.js';

import {Feature} from './feature.js';

export class WindowMenuFeature extends Feature {
    static id = 'windowMenu';
    static provides = ['windowMenu'];

    constructor() {
        super();
        this._original = null;
        this._handlers = [];
        this._menuWindows = new Map();
        this._openMenus = new Map();
    }

    enable(ctx = this.ctx) {
        super.enable(ctx);
        this._handlers = [];
        this._install();
        if (ctx)
            ctx.provide('windowMenu', this);
    }

    /** Whether a Shell window menu is currently open for this window. */
    isOpenFor(window) {
        if (!window)
            return false;
        for (const menuWindow of this._openMenus.values()) {
            if (menuWindow === window)
                return true;
        }
        return false;
    }

    /** Add a menu contribution called with (menu, window) after the base items. */
    add(handler) {
        if (typeof handler !== 'function' || this._handlers.includes(handler))
            return handler;
        this._handlers.push(handler);
        return handler;
    }

    remove(handler) {
        const index = this._handlers.indexOf(handler);
        if (index >= 0)
            this._handlers.splice(index, 1);
    }

    _install() {
        if (this._original)
            return;
        const original = WindowMenu.prototype._buildMenu;
        if (typeof original !== 'function')
            return;
        this._original = original;
        const feature = this;
        WindowMenu.prototype._buildMenu = function(window) {
            original.call(this, window);
            feature._trackMenu(this, window);
            for (const handler of [...feature._handlers]) {
                try {
                    handler(this, window);
                } catch (e) {
                    debugLog(`[window-tweaks] window menu contribution failed: ${e}`);
                }
            }
        };
    }

    _trackMenu(menu, window) {
        if (!menu || !window || this._menuWindows.has(menu))
            return;
        const actor = menu.actor ?? null;
        const record = {actor, stateId: 0, destroyId: 0, forget: null};
        record.forget = () => {
            if (this._menuWindows.get(menu) !== record)
                return;
            this._menuWindows.delete(menu);
            this._openMenus.delete(menu);
            if (record.stateId) {
                try {
                    menu.disconnect(record.stateId);
                } catch (_e) {
                    // The menu was already destroyed.
                }
                record.stateId = 0;
            }
            if (record.actor && record.destroyId) {
                try {
                    record.actor.disconnect(record.destroyId);
                } catch (_e) {
                    // The actor was already destroyed.
                }
                record.destroyId = 0;
            }
        };
        record.stateId = menu.connect('open-state-changed',
            (_menu, open) => {
                if (open)
                    this._openMenus.set(menu, window);
                else
                    this._openMenus.delete(menu);
            });
        record.destroyId = actor?.connect?.('destroy', record.forget) ?? 0;
        this._menuWindows.set(menu, record);
    }

    _forgetMenus() {
        for (const record of [...this._menuWindows.values()]) {
            record.forget?.();
        }
        this._menuWindows.clear();
        this._openMenus.clear();
    }

    disable() {
        if (this._original && WindowMenu.prototype._buildMenu)
            WindowMenu.prototype._buildMenu = this._original;
        this._original = null;
        this._handlers = [];
        this._forgetMenus();
        if (this.ctx)
            this.ctx.revoke('windowMenu', this);
        super.disable();
    }
}
