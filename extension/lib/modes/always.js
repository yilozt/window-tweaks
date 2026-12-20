// The default chrome mode: a titlebar strip reserved above the client.
//
// The client is moved down by the titlebar height, while a maximized or
// edge-aligned window draws the bar over its content. There are no hover
// transitions, so open/close are only the transform reset needed when another
// mode hands the window back to the fixed bar.

import {ChromeMode} from '../core/mode.js';

export class AlwaysMode extends ChromeMode {
    static id = 'always';
    static reserveStrip = true;

    static barHeight(settings) {
        return settings?.height ?? 0;
    }

    /**
     * Reserved strip geometry. The overlay and "fullscreen to window" cases
     * follow the same actor rectangles as the frame layout branches so the
     * mode stays a drop-in geometry strategy.
     */
    geometry(state = {}) {
        const rect = state.rect ?? {x: 0, y: 0, width: 1, height: 1};
        const clientX = Number.isFinite(rect?.x) ? rect.x : 0;
        const clientY = Number.isFinite(rect?.y) ? rect.y : 0;
        const clientWidth = Math.max(1,
            Number.isFinite(rect?.width) ? rect.width : 1);
        const clientHeight = Math.max(1,
            Number.isFinite(rect?.height) ? rect.height : 1);
        let barHeight = 0;
        if (Number.isFinite(state.height))
            barHeight = state.height;
        else if (Number.isFinite(state.barHeight))
            barHeight = state.barHeight;
        barHeight = Math.max(0, barHeight);

        const overlayTitlebar = Boolean(state.titlebarOverlayActive ??
            state.windowFullActive);
        let x = clientX;
        let y = clientY;
        let width = clientWidth;
        let height = clientHeight;
        let overlay = false;
        let reserveStrip = false;
        if (overlayTitlebar) {
            // The frame follows the whole client rect so the bar shows the
            // content underneath.
        } else if (state.overlay) {
            // No room above the client: draw the bar over the content.
            overlay = true;
            height = barHeight;
        } else {
            reserveStrip = !state.square;
            y = clientY - barHeight;
            height = clientHeight + barHeight;
        }
        return {
            x,
            y,
            width,
            height,
            frame: {x, y, width, height},
            barHeight,
            overlay,
            reserveStrip,
            titlebarOverlayActive: overlayTitlebar,
        };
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
