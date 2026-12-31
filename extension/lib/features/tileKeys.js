// Keyboard maximize/restore/tile shortcuts for managed SSD frames.
//
// Mutter's built-in window keybindings normally own these keys, which cannot
// toggle an extension-owned tile because its native flags are clear. This
// feature overrides them only while a managed frame has focus; focusing any
// CSD/untagged window removes the overrides so Mutter's native handlers run
// untouched. Native max/unmax are delegated through Meta.Window methods, and
// native tile actions temporarily restore the built-in handler and replay the
// live accelerator through the shared virtual keyboard.

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {VirtualKeyboard} from '../compat/keyboard.js';
import {
    isWindowMaximized,
    maximizeWindow,
    unmaximizeWindow,
    windowMaximizeFlags,
} from '../compat/window.js';
import {debugLog} from '../infra/log.js';
import {Feature} from './feature.js';

const KEY_ACTIONS = Object.freeze([
    'maximize',
    'unmaximize',
    'toggle-maximized',
    'toggle-tiled-left',
    'toggle-tiled-right',
]);
const REPLAY_SETTLE_MS = 10;

export class TileKeysFeature extends Feature {
    static id = 'tileKeys';

    constructor() {
        super();
        this._installed = false;
        this._replaying = false;
        this._handlers = new Map();
        this._focusId = 0;
        this._resyncId = 0;
        this._keyboard = null;
    }

    enable(ctx = this.ctx) {
        super.enable(ctx);
        for (const name of KEY_ACTIONS) {
            this._handlers.set(name, (display, window) =>
                this._onKey(name, display, window));
        }
        this._keyboard?.destroy();
        this._keyboard = new VirtualKeyboard();
        this._keyboard.prepare();
        this._installed = false;
        this._replaying = false;
        this._focusId = global.display.connect('notify::focus-window',
            () => this._onFocusChanged());
        this._syncHandlers();
    }

    disable() {
        if (this._focusId) {
            try {
                global.display.disconnect(this._focusId);
            } catch (_e) {
                // The display is already gone.
            }
            this._focusId = 0;
        }
        if (this._resyncId) {
            GLib.source_remove(this._resyncId);
            this._resyncId = 0;
        }
        this._replaying = false;
        if (this._installed)
            this._setInstalled(false);
        this._handlers.clear();
        this._keyboard?.destroy();
        this._keyboard = null;
        super.disable();
    }

    onWindowAdded(_win, _frame) {
        this._syncHandlers();
    }

    onWindowRemoved(_win, _frame) {
        this._syncHandlers();
    }

    onFrameModeChanged(_frame) {
        this._syncHandlers();
    }

    _managedFrameFor(win) {
        if (!win)
            return null;
        const frame = this.ctx?.lookupFrame(win) ?? null;
        if (!frame || frame.destroyed || frame.closing ||
            !frame.tileManaged || frame.dialog || !frame.tileController)
            return null;
        return frame;
    }

    _onFocusChanged() {
        if (!this.enabled)
            return;
        if (this._replaying) {
            this._scheduleResync();
            return;
        }
        this._syncHandlers();
    }

    _syncHandlers() {
        if (!this.enabled || this._replaying)
            return;
        const want = Boolean(
            this._managedFrameFor(global.display.focus_window));
        if (want === this._installed)
            return;
        this._setInstalled(want);
    }

    _setInstalled(installed) {
        this._installed = installed;
        for (const name of KEY_ACTIONS) {
            const handler = installed ? this._handlers.get(name) : null;
            this._setHandler(name, handler);
        }
        debugLog(`[window-tweaks] tile keys ` +
            `${installed ? 'installed' : 'restored'}`);
    }

    _setHandler(name, handler) {
        try {
            if (typeof Main.wm?.setCustomKeybindingHandler === 'function')
                Main.wm.setCustomKeybindingHandler(name,
                    Shell.ActionMode.NORMAL, handler);
            else
                Meta.keybindings_set_custom_handler(name, handler);
        } catch (e) {
            debugLog(`[window-tweaks] key binding ${name} failed: ${e}`);
        }
    }

    _onKey(name, display, window) {
        const target = window ?? display?.focus_window ??
            global.display.focus_window;
        const frame = this._managedFrameFor(target);
        if (!frame) {
            this._delegateNative(name, target);
            return;
        }
        const controller = frame.tileController;
        switch (name) {
        case 'maximize':
            controller.maximize();
            break;
        case 'unmaximize':
            controller.unmaximize();
            break;
        case 'toggle-maximized':
            controller.toggleMaximize();
            break;
        case 'toggle-tiled-left':
            controller.toggle('left');
            break;
        case 'toggle-tiled-right':
            controller.toggle('right');
            break;
        default:
            return;
        }
        debugLog(`[window-tweaks] key ${name} ` +
            `${target?.get_id?.() ?? 0} -> ${controller.state}`);
    }

    _delegateNative(name, win) {
        if (!win)
            return;
        try {
            if (name === 'maximize') {
                if (win.can_maximize?.() !== false)
                    maximizeWindow(win);
                return;
            }
            if (name === 'unmaximize') {
                if (windowMaximizeFlags(win).any)
                    unmaximizeWindow(win);
                return;
            }
            if (name === 'toggle-maximized') {
                if (isWindowMaximized(win))
                    unmaximizeWindow(win);
                else if (win.can_maximize?.() !== false)
                    maximizeWindow(win);
                return;
            }
            this._replayNativeTileShortcut(name);
        } catch (e) {
            debugLog(`[window-tweaks] key ${name} native failed: ${e}`);
        }
    }

    _replayNativeTileShortcut(name) {
        this._replaying = true;
        if (this._installed)
            this._setInstalled(false);
        if (!this._keyboard) {
            this._keyboard = new VirtualKeyboard();
            this._keyboard.prepare();
        }
        const triggered = Boolean(this._keyboard.trigger(name));
        debugLog(`[window-tweaks] key ${name} native` +
            `${triggered ? '' : ' replay failed'}`);
        this._scheduleResync();
    }

    _scheduleResync() {
        if (this._resyncId)
            return;
        // Let the synthetic key event drain before reinstalling handlers; a
        // focus change during replay also waits for this settle callback.
        this._resyncId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE,
            REPLAY_SETTLE_MS, () => {
                this._resyncId = 0;
                this._replaying = false;
                if (this.enabled)
                    this._syncHandlers();
                return GLib.SOURCE_REMOVE;
            });
    }
}
