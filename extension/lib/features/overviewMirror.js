// Feature wrapper for the overview decoration mirror.
//
// The implementation stays in overviewMirror.js; the feature owns its
// lifecycle and refreshes it from the tracker poll while the overview is up.

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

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

    onPoll() {
        if (Main.overview.visible || Main.overview.closing)
            this._mirror?.sync();
    }

    disable() {
        this._mirror?.destroy();
        this._mirror = null;
        super.disable();
    }
}
