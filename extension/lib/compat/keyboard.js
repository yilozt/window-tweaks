// Clutter virtual-keyboard keybinding synthesis.
// Runtime: imports shell.js (Clutter backend lookup) and Clutter, GLib, Meta.
// Accelerator parsing is pure and lives in keyboardPure.js. Mutter owns the
// resulting window state; this module only replays the shortcut so a built-in
// handler runs without a physical key press.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import {getClutterBackend} from './shell.js';
import {parseAccelerator} from './keyboardPure.js';

function keyvalForKeysymName(name) {
    const keyval = Clutter[`KEY_${name}`];
    return Number.isInteger(keyval) && keyval > 0 ? keyval : null;
}

export class VirtualKeyboard {
    constructor() {
        this._device = null;
        this._lastTimeUs = 0;
    }

    /** Create the virtual device ahead of the first keybinding tap. */
    prepare() {
        if (this._device)
            return this._device;
        try {
            const seat = getClutterBackend()?.get_default_seat?.();
            if (!seat)
                return null;
            this._device = seat.create_virtual_device(
                Clutter.InputDeviceType.KEYBOARD_DEVICE);
        } catch (_e) {
            this._device = null;
        }
        return this._device;
    }

    /** Whether the named binding resolves to a replayable accelerator. */
    canTrigger(name) {
        return this._resolve(name) !== null;
    }

    /**
     * Trigger the named Mutter keybinding, e.g. 'toggle-tiled-left'. The
     * current accelerator is read from Meta's live preferences, so a rebound
     * shortcut keeps working. Returns false when the binding is unbound, the
     * accelerator is unsupported or no virtual device is available.
     */
    trigger(name) {
        const resolved = this._resolve(name);
        if (!resolved)
            return false;
        const {modifierKeyvals, keyval} = resolved;
        const device = this.prepare();
        if (!device)
            return false;
        try {
            for (const modifier of modifierKeyvals)
                this._notify(device, modifier, true);
            this._notify(device, keyval, true);
            this._notify(device, keyval, false);
            for (const modifier of [...modifierKeyvals].reverse())
                this._notify(device, modifier, false);
            return true;
        } catch (_e) {
            return false;
        }
    }

    _resolve(name) {
        let label = null;
        try {
            label = Meta.prefs_get_keybinding_label(name);
        } catch (_e) {
            label = null;
        }
        const combo = parseAccelerator(label);
        if (!combo)
            return null;
        const modifierKeyvals = combo.modifiers.map(keyvalForKeysymName);
        const keyval = keyvalForKeysymName(combo.key);
        if (keyval === null || modifierKeyvals.some(value => value === null))
            return null;
        return {modifierKeyvals, keyval};
    }

    /** Drop the virtual device; disposing it releases any pressed keys. */
    destroy() {
        this._device = null;
        this._lastTimeUs = 0;
    }

    _notify(device, keyval, pressed) {
        // Events with non-increasing times can be dropped by the input path.
        const now = GLib.get_monotonic_time();
        this._lastTimeUs = now > this._lastTimeUs
            ? now : this._lastTimeUs + 1;
        device.notify_keyval(this._lastTimeUs, keyval,
            pressed ? Clutter.KeyState.PRESSED : Clutter.KeyState.RELEASED);
    }
}
