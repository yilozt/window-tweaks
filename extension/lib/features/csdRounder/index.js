// Feature wrapper for the CSD rounding and chrome tracker.
//
// The rounder implementation lives in rounder.js; this feature owns its
// lifecycle and follows the tracker events for settings, style reloads and
// frame syncs.

import {normalizeCornerStyle} from '../../core/cornerStyle.js';
import {Feature} from '../feature.js';
import {CsdRounder} from './rounder.js';

export class CsdRounderFeature extends Feature {
    static id = 'csdRounder';
    static requires = ['theme'];
    static provides = ['csdRounder'];

    constructor() {
        super();
        this._rounder = null;
        this._theme = null;
    }

    enable(ctx) {
        super.enable(ctx);
        const theme = ctx.require('theme');
        this._theme = theme;
        const rounder = new CsdRounder(ctx.settings);
        rounder.setModeLookup(win => ctx.lookupFrame(win));
        rounder.setTagLookup(win => ctx.tagForWindow(win));
        rounder.setChromeSuppressed(win => ctx.isChromeSuppressed(win));
        rounder.setStyle(theme.userStyle, theme.systemStyle);
        this._rounder = rounder;
        this._syncSettings();
        rounder.enable();
        ctx.provide('csdRounder', rounder);
    }

    /**
     * Radius, shadow and enable switch, including the global radius override.
     * Applies all three through one sync and reports whether anything changed.
     */
    _syncSettings() {
        const settings = this.ctx?.settings;
        const rounder = this._rounder;
        if (!settings || !rounder)
            return false;
        const enabled = Boolean(settings.get_boolean('round-csd-windows') ??
            true);
        const themeShadow = Boolean(settings.get_boolean('csd-theme-shadow') ??
            true);
        // An explicit radius setting overrides the theme CSS; an inherited
        // one leaves the rounder on the style's radii.
        let radius = null;
        if (settings.get_user_value('csd-corner-radius') !== null)
            radius = settings.get_int('csd-corner-radius');
        else if (settings.get_user_value('corner-radius') !== null)
            radius = settings.get_int('corner-radius');
        const cornerStyle = normalizeCornerStyle(
            settings.get_string('corner-shape'));
        return rounder.applySettings({
            enabled, themeShadow, cornerRadius: radius, cornerStyle,
        });
    }

    onWindowAdded(win, _frame) {
        this._rounder?.watchWindow(win);
    }

    onWindowRemoved(win, _frame) {
        // A dropped SSD frame or runtime tag removal keeps the window
        // watched: only forget it when the tracker stops tracking the window.
        if (!this.ctx?.isWatched(win))
            this._rounder?.forgetWindow(win);
    }

    onSettingsChanged(_config) {
        const changed = this._syncSettings();
        // A controlled change already resynced in one pass; unchanged
        // controls still re-evaluate windows, including app-rule chrome
        // suppression changes against the live rule lookup.
        if (!changed)
            this._rounder?.resync();
    }

    onThemeReloaded(_style) {
        const theme = this._theme;
        this._rounder?.setStyle(theme?.userStyle ?? null,
            theme?.systemStyle ?? null);
        this._syncSettings();
    }

    onSync() {
        this._rounder?.syncAll();
    }

    onRestack() {
        this._rounder?.restackAll();
    }

    onFrameModeChanged(_frame) {
        this._rounder?.resync();
    }

    disable() {
        const rounder = this._rounder;
        rounder?.destroy();
        this._rounder = null;
        if (this.ctx && rounder)
            this.ctx.revoke('csdRounder', rounder);
        this._theme = null;
        super.disable();
    }
}
