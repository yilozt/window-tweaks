// The compact titlebar mode: a slim reserved strip with a three-dot drag
// handle.
//
// The strip keeps the reserved-strip geometry of the fixed titlebar mode, but
// its height is fixed in logical pixels and its content is only the centred
// drag dots. The title, icon, window controls and decoration boxes stay hidden
// for as long as the mode is active; switching back to another mode restores
// them through the frame's generic bar-content pass.

import {ChromeMode} from '../core/mode.js';

export const COMPACT_TITLEBAR_HEIGHT = 16;

export class BorderMode extends ChromeMode {
    static id = 'border';
    static reserveStrip = true;

    static barHeight(_settings) {
        return COMPACT_TITLEBAR_HEIGHT;
    }

    /**
     * Reserved slim-strip geometry. Like the fixed titlebar, a maximized or
     * edge-aligned window draws the strip over its content and a fullscreen
     * window in "fullscreen to window" mode follows the whole client rect.
     */
    geometry(state = {}) {
        const rect = state.rect ?? {x: 0, y: 0, width: 1, height: 1};
        const clientX = Number.isFinite(rect?.x) ? rect.x : 0;
        const clientY = Number.isFinite(rect?.y) ? rect.y : 0;
        const clientWidth = Math.max(1,
            Number.isFinite(rect?.width) ? rect.width : 1);
        const clientHeight = Math.max(1,
            Number.isFinite(rect?.height) ? rect.height : 1);
        let barHeight = COMPACT_TITLEBAR_HEIGHT;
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
            // No room above the client: draw the slim strip over the content.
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
        this.apply(ctx);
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
        // Only the three-dot drag handle is visible in the slim strip.
        if (view.startBox)
            view.startBox.visible = false;
        if (view.endBox)
            view.endBox.visible = false;
        if (view.dragBox)
            view.dragBox.visible = true;
        if (view.icon)
            view.icon.visible = false;
        if (view.title)
            view.title.visible = false;
        for (const button of view.buttons?.values() ?? [])
            button.visible = false;
        view.ensureDragDots?.();
        if (view.dragDots)
            view.dragDots.visible = true;
        view.sizeDragDots?.(ctx.scale ?? 1);
    }

    pillName() {
        return 'cluster';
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
