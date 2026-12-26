// X11 decoration helper lifecycle feature.
//
// On GNOME Shell 46-51 the decoration proxy binary can also manage Xwayland
// windows: it clears Mutter's X11 frame and sets the same decoration tag the
// Shell tracks for Wayland toplevels. On 49-51 that tag is the native
// _NET_WM_WINDOW_TAG property; on 46-48 the helper publishes it over its tag
// channel instead. The helper always stops on disable so X11 windows regain
// Mutter's decorations, whether the disable was confirmed or bypassed the
// confirmation dialog.

import GLib from 'gi://GLib';

import {debugLog} from '../../infra/log.js';
import {Feature} from '../feature.js';
import {proxyBinary} from '../proxy/process.js';
import {x11SkipReason} from './gating.js';
import {startX11Decorations, stopX11Decorations} from './process.js';

export class X11DecorationsFeature extends Feature {
    static id = 'x11Decorations';

    constructor() {
        super();
        this._active = false;
        this._settingEnabled = null;
    }

    enable(ctx) {
        super.enable(ctx);
        this._active = false;
        this._settingEnabled = null;
        this._applySetting();
    }

    onSettingsChanged(_config) {
        if (!this.enabled)
            return;
        const enabled = Boolean(
            this.ctx.settings?.get_boolean('x11-decorations'));
        if (enabled === this._settingEnabled)
            return;
        this._applySetting();
    }

    _applySetting() {
        const enabled = Boolean(
            this.ctx.settings?.get_boolean('x11-decorations'));
        this._settingEnabled = enabled;
        const binary = proxyBinary(this.ctx.extensionPath);
        const available = Boolean(binary) &&
            GLib.file_test(binary, GLib.FileTest.IS_REGULAR) &&
            GLib.file_test(binary, GLib.FileTest.IS_EXECUTABLE);
        const reason = x11SkipReason({
            enabled,
            display: GLib.getenv('DISPLAY'),
            binary: available,
        });
        if (reason) {
            if (this._active) {
                this._active = false;
                stopX11Decorations();
            }
            debugLog(`[window-tweaks] x11 decorations skipped: ${reason}`);
            return;
        }
        startX11Decorations(binary);
        this._active = true;
    }

    disable() {
        this._active = false;
        this._settingEnabled = null;
        stopX11Decorations();
        super.disable();
    }
}
