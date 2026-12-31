// Owned Maximize/Restore and half-tile entries in the Shell window menu.
//
// The Shell builds a fresh window menu for every right click. Managed SSD
// frames own their tile state, so their Maximize/Restore entry is replaced
// with one that follows that state; CSD and untagged windows keep the native
// menu untouched. Contribution goes through the WindowMenuFeature service.

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Feature} from './feature.js';

function itemLabel(item) {
    return item?.label?.text ?? item?.label?.clutter_text?.text ??
        item?.get_label?.() ?? '';
}

export class TileMenuFeature extends Feature {
    static id = 'tileMenu';
    static requires = ['windowMenu'];

    constructor() {
        super();
        this._menu = null;
        this._handler = null;
    }

    enable(ctx = this.ctx) {
        super.enable(ctx);
        this._menu = ctx ? ctx.require('windowMenu') : null;
        this._handler = (menu, window) => this._contribute(menu, window);
        this._menu?.add(this._handler);
    }

    disable() {
        if (this._handler) {
            this._menu?.remove(this._handler);
            this._handler = null;
        }
        this._menu = null;
        super.disable();
    }

    _contribute(menu, window) {
        const frame = this.ctx?.lookupFrame(window) ?? null;
        if (!frame || frame.destroyed || !frame.tileManaged || frame.dialog)
            return;
        const controller = frame.tileController;
        if (!controller)
            return;
        const items = menu._getMenuItems?.() ?? [];
        const labels = new Set([_('Maximize'), _('Restore')]);
        let base = menu._maximizeItem ?? null;
        if (!base || !items.includes(base)) {
            base = items.find(item => labels.has(itemLabel(item))) ?? null;
        }
        const index = base ? items.indexOf(base) : -1;
        if (base)
            this._removeItem(menu, base);

        const label = frame.maximized ? _('Restore') : _('Maximize');
        const maximizeItem = new PopupMenu.PopupMenuItem(label);
        maximizeItem.setOrnament(PopupMenu.Ornament.NONE);
        maximizeItem.connect('activate', () => {
            if (!frame.destroyed)
                controller.toggleMaximize();
        });
        const position = index >= 0 ? index : undefined;
        menu.addMenuItem(maximizeItem, position);
        menu._maximizeItem = maximizeItem;
        menu._updateMaximizeItem = () => {
            if (!maximizeItem.is_destroyed?.())
                maximizeItem.label.text = frame.maximized
                    ? _('Restore') : _('Maximize');
        };

        let insertAt = position === undefined
            ? (menu._getMenuItems?.()?.length ?? 0) : position + 1;
        for (const side of ['left', 'right']) {
            // An active half must stay undoable even if client hints no
            // longer permit entering a tile.
            if (!controller.canTile(side) && controller.state !== side)
                continue;
            const labelSide = side === 'left' ? _('Tile Left') : _('Tile Right');
            const item = new PopupMenu.PopupMenuItem(labelSide);
            item.setOrnament(controller.state === side
                ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            item.connect('activate', () => {
                if (!frame.destroyed)
                    controller.toggle(side);
            });
            menu.addMenuItem(item, insertAt++);
        }
    }

    _removeItem(menu, item) {
        try {
            if (typeof menu.removeMenuItem === 'function') {
                menu.removeMenuItem(item);
                if (typeof item.is_destroyed === 'function' &&
                    !item.is_destroyed())
                    item.destroy?.();
            } else {
                item.destroy?.();
            }
        } catch (_e) {
            // The menu teardown may already own the item.
        }
    }
}
