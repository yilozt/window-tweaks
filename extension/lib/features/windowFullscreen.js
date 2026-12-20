// "Fullscreen to Window", the window menu entry and its panel companion.
//
// The frame implements the mode with a Meta.ExternalConstraint (see
// frame.js): the client stays a fullscreen toplevel, but its rectangle is
// pinned to a normal window and the frame keeps its titlebar and corners.
//
// The Shell hides the top panel whenever a monitor has a fullscreen window.
// A window fullscreened into its own rect does not cover the monitor, so the
// guard re-shows the panel when the only fullscreen window there is one of
// ours. Both hooks are installed for the extension's lifetime and restored
// on disable.

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {WindowMenu} from 'resource:///org/gnome/shell/ui/windowMenu.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Feature} from './feature.js';

// The menu lists screenshot, hide and maximize before move; the new entry
// joins that group, directly after maximize/restore.
const ITEM_POSITION = 3;

export class WindowFullscreenFeature extends Feature {
    static id = 'windowFullscreen';

    /**
     * Optional callbacks keep the old direct-construction API working; when
     * registered through TrackerContext they default to the context helpers.
     * @param {(win: Meta.Window) => object|null} [frameForWindow] - creates
     *   the dormant CSD mode frame when the menu is built.
     * @param {(win: Meta.Window) => object|null} [lookupFrame] - pure lookup,
     *   for the panel guard.
     */
    constructor(frameForWindow = null, lookupFrame = null) {
        super();
        this._frameForWindow = frameForWindow;
        this._lookupFrame = lookupFrame;
        this._buildMenu = null;
        this._layout = null;
        this._updateActorVisibility = null;
    }

    enable(ctx = this.ctx) {
        super.enable(ctx);
        this._frameForWindow ??= ctx?.frameForWindow ?? null;
        this._lookupFrame ??= ctx?.lookupFrame ?? this._frameForWindow;
        this._patchWindowMenu();
        this._patchPanelVisibility();
    }

    disable() {
        if (this._buildMenu && WindowMenu.prototype._buildMenu)
            WindowMenu.prototype._buildMenu = this._buildMenu;
        this._buildMenu = null;
        if (this._layout && this._updateActorVisibility) {
            try {
                delete this._layout._updateActorVisibility;
            } catch (_e) {
                this._layout._updateActorVisibility =
                    this._updateActorVisibility;
            }
        }
        this._layout = null;
        this._updateActorVisibility = null;
        super.disable();
    }

    _patchWindowMenu() {
        if (this._buildMenu)
            return;
        const original = WindowMenu.prototype._buildMenu;
        if (typeof original !== 'function')
            return;
        this._buildMenu = original;
        // The Shell builds a fresh menu for every right click and only the
        // build step sees the window, so the entry is added here.
        const feature = this;
        WindowMenu.prototype._buildMenu = function(window) {
            original.call(this, window);
            feature._addItem(this, window);
        };
    }

    _addItem(menu, window) {
        const frame = this._frameForWindow?.(window) ?? null;
        if (!frame)
            return;
        const item = new PopupMenu.PopupMenuItem(_('Fullscreen to Window'));
        item.setOrnament(frame.windowFullscreen
            ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
        item.connect('activate', () => {
            if (frame._destroyed)
                return;
            frame.setWindowFullscreen(!frame.windowFullscreen);
            this._refreshPanel();
        });
        menu.addMenuItem(item, ITEM_POSITION);
    }

    _patchPanelVisibility() {
        const layout = Main.layoutManager;
        const original = layout._updateActorVisibility;
        if (typeof original !== 'function')
            return;
        this._layout = layout;
        this._updateActorVisibility = original;
        const feature = this;
        layout._updateActorVisibility = function(actorData) {
            original.call(layout, actorData);
            feature._keepPanel(this, actorData);
        };
    }

    /** Re-show the panel when no real fullscreen window covers it. */
    _keepPanel(layout, actorData) {
        if (!actorData?.trackFullscreen || actorData.actor !== layout.panelBox)
            return;
        if (!this._onlyWindowFullscreenOn(actorData.actor))
            return;
        actorData.actor.visible = global.window_group.visible;
    }

    _onlyWindowFullscreenOn(actor) {
        const layout = this._layout;
        const monitor = layout?.findMonitorForActor(actor);
        if (!monitor)
            return false;
        let ours = false;
        for (const win of global.display.list_all_windows()) {
            if (win.minimized || !win.is_fullscreen())
                continue;
            const r = win.get_frame_rect();
            if (r.x >= monitor.x + monitor.width ||
                r.x + r.width <= monitor.x ||
                r.y >= monitor.y + monitor.height ||
                r.y + r.height <= monitor.y)
                continue;
            if (this._lookupFrame?.(win)?.windowFullscreen)
                ours = true;
            else
                return false;
        }
        return ours;
    }

    _refreshPanel() {
        try {
            this._layout?._updateVisibility();
        } catch (_e) {
            // the Shell is tearing down
        }
    }
}
