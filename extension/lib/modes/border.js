// The compact titlebar mode: a slim reserved strip with a three-dot drag
// handle.
//
// The strip keeps the reserved-strip geometry of the fixed titlebar mode, but
// its height is fixed in logical pixels and its content is only the centred
// drag dots. The title, icon, window controls and decoration boxes stay hidden
// for as long as the mode is active; switching back to another mode restores
// them through the frame's generic bar-content pass.

import {ChromeMode, TITLEBAR_BEHAVIOR} from '../core/mode.js';
import {frameBoxGeometry} from '../core/modeGeometry.js';

export const COMPACT_TITLEBAR_HEIGHT = 16;

export class BorderMode extends ChromeMode {
    static id = 'border';
    static reserveStrip = true;
    static policy = Object.freeze({
        ...ChromeMode.policy,
        border: true,
        reserveStrip: true,
        normalTitlebarBehavior: TITLEBAR_BEHAVIOR.RESERVED,
        tiledTitlebarBehavior: 'configurable',
    });

    static barHeight(_settings) {
        return COMPACT_TITLEBAR_HEIGHT;
    }

    /** Reserved slim-strip geometry; tiles default to the strip inside T. */
    geometry(state = {}) {
        return frameBoxGeometry(state, {
            defaultBarHeight: COMPACT_TITLEBAR_HEIGHT,
            reserveStrip: true,
        });
    }

    build(ctx) {
        this.apply(ctx);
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
