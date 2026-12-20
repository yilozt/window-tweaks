// Feature wrapper for the workspace animation decoration mirror.
//
// The implementation stays in workspaceAnimation.js; the feature owns its
// lifetime through the TrackerContext.

import {Feature} from './feature.js';
import {WorkspaceAnimationMirror} from '../workspaceAnimation.js';

export class WorkspaceAnimationFeature extends Feature {
    static id = 'workspaceAnimation';

    constructor() {
        super();
        this._mirror = null;
    }

    enable(ctx) {
        super.enable(ctx);
        this._mirror = new WorkspaceAnimationMirror(
            actor => ctx.frameForClientActor?.(actor) ?? null);
        this._mirror.enable();
    }

    disable() {
        this._mirror?.destroy();
        this._mirror = null;
        super.disable();
    }
}
