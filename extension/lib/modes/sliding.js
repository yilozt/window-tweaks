// The sliding titlebar mode: no reserved strip, only a compact outline and a
// titlebar that slides out of the window's top edge while the pointer rests
// there.
//
// The frame actor is the outline around the client while the bar is retracted.
// While the bar is open it becomes the top strip above the client; the
// titlebar is clipped to that strip and translated in from above it. The
// client actor's rounded window mask clips the titlebar corners during the
// slide.

import {debugLog} from '../infra/log.js';
import {ChromeMode, TITLEBAR_BEHAVIOR} from '../core/mode.js';
import {frameBoxGeometry} from '../core/modeGeometry.js';

const SLIDE_OPEN_MS = 140;
const SLIDE_CLOSE_MS = 120;


export class SlidingMode extends ChromeMode {
    static id = 'sliding';
    static reserveStrip = false;
    static policy = Object.freeze({
        ...ChromeMode.policy,
        sliding: true,
        compact: true,
        hoverPoll: true,
        overlayFromTransition: true,
        normalTitlebarBehavior: TITLEBAR_BEHAVIOR.SLIDING,
    });

    constructor(ctx = null) {
        super(ctx);
        this._slidingOpen = false;
        this._slideClosing = false;
        this._destroyed = false;
    }

    /**
     * Compact outline geometry while retracted; the top strip only while the
     * bar is open (the overlay branch). A transparent overlay titlebar follows
     * the whole client rect, like the always mode.
     */
    geometry(state = {}) {
        return frameBoxGeometry(state, {border: true});
    }

    transitionState() {
        return {
            slidingOpen: this._slidingOpen,
            slideClosing: this._slideClosing,
        };
    }

    overlayClass(_overlay) {
        // The open bar keeps its rounded top corners over the content.
        return false;
    }

    build(ctx) {
        const view = ctx?.view;
        if (!view)
            return;
        if (view.actor && !view.actor.clip_to_allocation)
            view.actor.clip_to_allocation = true;
        view.setOverlayClass(false);
    }

    apply(ctx) {
        const view = ctx?.view;
        if (!view)
            return;
        if (view.actor && !view.actor.clip_to_allocation)
            view.actor.clip_to_allocation = true;
        if (view.titlebar) {
            const decision = ctx.decision;
            if (!decision.titlebarOverlayActive) {
                const visible = !ctx.titlebarHidden &&
                    (this._slidingOpen || this._slideClosing);
                if (view.titlebar.visible !== visible)
                    view.titlebar.visible = visible;
            }
        }
    }

    onPointer(ctx, x, y) {
        this._updateSlide(ctx, x, y);
        return true;
    }

    open(ctx, _immediate) {
        this._openSlide(ctx);
    }

    close(ctx, immediate = false) {
        this._closeSlide(ctx, immediate);
    }

    destroy(ctx) {
        this._destroyed = true;
        this._slidingOpen = false;
        this._slideClosing = false;
        const view = ctx?.view;
        if (view?.actor)
            view.actor.clip_to_allocation = false;
    }

    _updateSlide(ctx, x, y) {
        if (this._destroyed || !ctx || ctx.destroyed || ctx.closing ||
            ctx.dragging || this._slideClosing)
            return;
        if (ctx.titlebarHidden) {
            if (this._slidingOpen)
                this._closeSlide(ctx, true);
            return;
        }
        const r = ctx.frameRect ?? ctx.win.get_frame_rect();
        const inside = x >= r.x && x < r.x + Math.max(1, r.width);
        if (this._slidingOpen) {
            const height = ctx.height;
            if (!inside || y < r.y || y >= r.y + height)
                this._closeSlide(ctx);
            return;
        }
        const trigger = Math.max(2, Math.round(8 * ctx.scale));
        if (inside && y >= r.y && y < r.y + trigger)
            this._openSlide(ctx);
    }

    _openSlide(ctx) {
        if (this._destroyed || !ctx || ctx.destroyed ||
            ctx.titlebarHidden || this._slidingOpen || this._slideClosing)
            return;
        const view = ctx.view;
        if (!view?.titlebar)
            return;
        const r = ctx.frameRect ?? ctx.win.get_frame_rect();
        this._slidingOpen = true;
        ctx.relayout(true);
        const animated = ctx.animationsEnabled;
        const titlebar = view.titlebar;
        const partitionBg = view.partitionBg;
        titlebar.translation_y = animated ? -ctx.height : 0;
        if (partitionBg) {
            partitionBg.translation_y = titlebar.translation_y;
            if (animated) {
                partitionBg.ease({
                    translation_y: 0,
                    duration: SLIDE_OPEN_MS,
                    mode: ctx.animationMode.EASE_OUT_QUAD,
                });
            }
        }
        if (animated) {
            titlebar.ease({
                translation_y: 0,
                duration: SLIDE_OPEN_MS,
                mode: ctx.animationMode.EASE_OUT_QUAD,
            });
        }
        debugLog(`[window-tweaks] slide ${ctx.win.get_id()} open` +
            `${animated ? '' : ' instant'} ` +
            `y=${r.y} bar=${Math.max(1, r.width)}x${ctx.height}`);
    }

    /**
     * Retract the bar. The frame stays above the client until the transition
     * ends, so the bar does not disappear behind the content mid-slide.
     */
    _closeSlide(ctx, immediate = false) {
        if (this._destroyed || !ctx || ctx.destroyed ||
            (!this._slidingOpen && !this._slideClosing))
            return;
        this._slidingOpen = false;
        const view = ctx.view;
        if (immediate || !ctx.animationsEnabled) {
            this._slideClosing = false;
            if (view?.titlebar)
                view.titlebar.translation_y = 0;
            if (view?.partitionBg)
                view.partitionBg.translation_y = 0;
            ctx.relayout(true);
            if (!immediate) {
                debugLog(`[window-tweaks] slide ` +
                    `${ctx.win.get_id()} close instant`);
            }
            return;
        }
        if (!view?.titlebar)
            return;
        this._slideClosing = true;
        if (view.partitionBg) {
            view.partitionBg.translation_y = view.titlebar.translation_y;
            view.partitionBg.ease({
                translation_y: -ctx.height,
                duration: SLIDE_CLOSE_MS,
                mode: ctx.animationMode.EASE_IN_QUAD,
            });
        }
        view.titlebar.ease({
            translation_y: -ctx.height,
            duration: SLIDE_CLOSE_MS,
            mode: ctx.animationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this._destroyed || ctx.destroyed ||
                    !ctx.view?.titlebar)
                    return;
                this._slideClosing = false;
                ctx.view.titlebar.translation_y = 0;
                if (ctx.view.partitionBg)
                    ctx.view.partitionBg.translation_y = 0;
                ctx.relayout(true);
                debugLog(`[window-tweaks] slide ` +
                    `${ctx.win.get_id()} close`);
            },
        });
    }
}
