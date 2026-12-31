// The default chrome mode: a titlebar strip reserved above the client.
//
// The client is moved down by the titlebar height for normal and, by default,
// tiled windows. The maximized-titlebar setting can switch tiled windows to
// the shared hover-sliding bar that overlays the full tile target. There are
// no mode transitions of its own, so open/close only reset transforms when
// another mode hands the window back to the fixed bar.

import {ChromeMode, TITLEBAR_BEHAVIOR} from '../core/mode.js';
import {frameBoxGeometry} from '../core/modeGeometry.js';

export class AlwaysMode extends ChromeMode {
    static id = 'always';
    static reserveStrip = true;
    static policy = Object.freeze({
        ...ChromeMode.policy,
        reserveStrip: true,
        normalTitlebarBehavior: TITLEBAR_BEHAVIOR.RESERVED,
        tiledTitlebarBehavior: 'configurable',
    });

    static barHeight(settings) {
        return settings?.height ?? 0;
    }

    /**
     * Reserved strip geometry. The overlay and "fullscreen to window" cases
     * follow the same actor rectangles as the frame layout branches so the
     * mode stays a drop-in geometry strategy.
     */
    geometry(state = {}) {
        return frameBoxGeometry(state, {reserveStrip: true});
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
        const hoverSliding =
            Boolean(ctx?.decision?.tiledTitlebarOverride);
        if (view.actor)
            view.actor.clip_to_allocation = hoverSliding;
        if (view.titlebar) {
            if (!hoverSliding)
                view.titlebar.translation_y = 0;
            view.titlebar.opacity = 255;
        }
        if (view.partitionBg && !hoverSliding)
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
