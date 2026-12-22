// Feature wrapper for the CSD rounding and chrome tracker.
//
// The rounder implementation lives in rounder.js; this feature owns its
// lifecycle and follows the tracker events for settings, style reloads and
// frame syncs.

import {Feature} from '../feature.js';
import {CsdRounder} from './rounder.js';

export class CsdRounderFeature extends Feature {
    static id = 'csdRounder';

    constructor() {
        super();
        this._rounder = null;
    }

    enable(ctx) {
        super.enable(ctx);
        const rounder = new CsdRounder(ctx.settings);
        rounder.setModeLookup(win => ctx.lookupFrame?.(win) ?? null);
        rounder.setTagLookup(win => ctx.tagForWindow?.(win) ?? null);
        rounder.setStyle(ctx.userStyle, ctx.systemStyle);
        this._rounder = rounder;
        this._syncSettings();
        rounder.enable();
        ctx.csdRounder = rounder;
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
        return rounder.applySettings({enabled, themeShadow, cornerRadius: radius});
    }

    onSettingsChanged(_config) {
        const changed = this._syncSettings();
        // Unchanged controls still re-evaluate windows after any settings
        // reload, but a controlled change already synced in one pass.
        if (!changed)
            this._rounder?.resync();
    }

    onThemeReloaded(_style) {
        this._rounder?.setStyle(this.ctx.userStyle, this.ctx.systemStyle);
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
        this._rounder?.destroy();
        this._rounder = null;
        if (this.ctx)
            this.ctx.csdRounder = null;
        super.disable();
    }
}
