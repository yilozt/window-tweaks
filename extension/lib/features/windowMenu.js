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
    }

    enable(ctx = this.ctx) {
        super.enable(ctx);
        this._handlers = [];
        this._install();
        if (ctx)
            ctx.provide('windowMenu', this);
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
            for (const handler of [...feature._handlers]) {
                try {
                    handler(this, window);
                } catch (e) {
                    debugLog(`[window-tweaks] window menu contribution failed: ${e}`);
                }
            }
        };
    }

    disable() {
        if (this._original && WindowMenu.prototype._buildMenu)
            WindowMenu.prototype._buildMenu = this._original;
        this._original = null;
        this._handlers = [];
        if (this.ctx)
            this.ctx.revoke('windowMenu', this);
        super.disable();
    }
}
