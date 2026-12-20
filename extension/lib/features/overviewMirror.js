// Feature wrapper for the overview decoration mirror.
//
// The implementation stays in overviewMirror.js; the feature owns its
// lifecycle and the mirror follows the overview's showing/shown/hidden
// signals plus preview clone changes instead of polling.

import {Feature} from './feature.js';
import {OverviewMirror} from '../overviewMirror.js';

export class OverviewMirrorFeature extends Feature {
    static id = 'overviewMirror';

    constructor() {
        super();
        this._mirror = null;
    }

    enable(ctx) {
        super.enable(ctx);
        this._mirror = new OverviewMirror(
            actor => ctx.frameForClientActor?.(actor) ?? null);
        this._mirror.enable();
    }

    disable() {
        this._mirror?.destroy();
        this._mirror = null;
        super.disable();
    }
}
