// The default chrome mode: a titlebar strip reserved above the client.
//
// The client is moved down by the titlebar height, while a maximized or
// edge-aligned window draws the bar over its content. There are no hover
// transitions, so open/close are only the transform reset needed when another
// mode hands the window back to the fixed bar.

import {ChromeMode} from '../core/mode.js';
import {frameBoxGeometry} from '../core/modeGeometry.js';

export class AlwaysMode extends ChromeMode {
    static id = 'always';
    static reserveStrip = true;
    static policy = ChromeMode.policy;

    static barHeight(settings) {
        return settings?.height ?? 0;
    }

    /**
     * Reserved strip geometry. The overlay and "fullscreen to window" cases
     * follow the same actor rectangles as the frame layout branches so the
     * mode stays a drop-in geometry strategy.
     */
    geometry(state = {}) {
        return frameBoxGeometry(state);
    }

    build(ctx) {
        const view = ctx?.view;
        if (!view)
            return;
        // The fixed titlebar has no slide clip and no compact outline.
        if (view.actor)
            view.actor.clip_to_allocation = false;
        view.setBorderClass(false);
        view.setOverlayClass(false);
    }

    apply(ctx) {
        const view = ctx?.view;
        if (!view)
            return;
        if (view.actor)
            view.actor.clip_to_allocation = false;
        if (view.titlebar) {
            view.titlebar.translation_y = 0;
            view.titlebar.opacity = 255;
        }
        if (view.partitionBg)
            view.partitionBg.translation_y = 0;
    }

    onPointer(_ctx, _x, _y) {
        return false;
    }

    open(ctx, _immediate) {
        this.apply(ctx);
    }

    close(ctx, _immediate) {
        this.apply(ctx);
    }

    destroy(_ctx) {
    }
}
