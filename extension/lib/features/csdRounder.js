// Feature wrapper for the CSD rounding and chrome tracker.
//
// The implementation stays in csdRounder.js; this feature owns its lifecycle
// and follows the tracker events for settings, style reloads and frame syncs.

import {Feature} from './feature.js';
import {CsdRounder} from '../csdRounder.js';

export class CsdRounderFeature extends Feature {
    static id = 'csdRounder';

    constructor() {
        super();
        this._rounder = null;
    }

    enable(ctx) {
        super.enable(ctx);
        const rounder = new CsdRounder(ctx.settings);
        rounder.setEnabled(
            ctx.settings?.get_boolean('round-csd-windows') ?? true);
        rounder.setModeLookup(win => ctx.lookupFrame?.(win) ?? null);
        rounder.setStyle(ctx.userStyle, ctx.systemStyle);
        rounder.enable();
        this._rounder = rounder;
        ctx.csdRounder = rounder;
    }

    onSettingsChanged(_config) {
        this._rounder?.setEnabled(
            this.ctx.settings?.get_boolean('round-csd-windows') ?? true);
        this._rounder?.resync();
    }

    onThemeReloaded(_style) {
        this._rounder?.setStyle(this.ctx.userStyle, this.ctx.systemStyle);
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
