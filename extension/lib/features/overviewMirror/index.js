// Feature wrapper for the overview decoration mirror.
//
// The mirror implementation lives in mirror.js; the feature owns its
// lifecycle and follows the overview's showing/shown/hidden signals plus
// preview clone changes instead of polling.

import {Feature} from '../feature.js';
import {OverviewMirror} from './mirror.js';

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
