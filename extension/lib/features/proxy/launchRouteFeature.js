// Feature wrapper for the Shell launch-display router.
//
// The route implementation lives in launchRoute.js so its Wayland handshake
// and retry policy stay independently testable; this feature gives it the
// tracker lifecycle and settings-change forwarding.

import {Feature} from '../feature.js';
import {LaunchRoute} from './launchRoute.js';

export class LaunchRouteFeature extends Feature {
    static id = 'launchRoute';

    constructor() {
        super();
        this._route = null;
    }

    enable(ctx) {
        super.enable(ctx);
        // Route new Shell launches at the decoration proxy once it answers.
        this._route = new LaunchRoute(ctx.settings, ctx.extensionPath);
    }

    onSettingsChanged(_config) {
        this._route?.sync();
    }

    disable() {
        this._route?.destroy();
        this._route = null;
        super.disable();
    }
}
