// The sliding titlebar mode: no reserved strip, only a compact outline and a
// titlebar that slides out of the window's top edge while the pointer rests
// there.
//
// The frame actor is the outline around the client while the bar is retracted.
// While the bar is open it becomes the top strip above the client; the
// titlebar is clipped to that strip and translated in from above it. A rounded
// mask keeps the visible slice's top corners during the slide.

import {debugLog} from '../log.js';
import {ChromeMode} from '../core/mode.js';

const SLIDE_OPEN_MS = 140;
const SLIDE_CLOSE_MS = 120;

function borderWidthOf(state) {
    if (Number.isFinite(state?.borderWidth))
        return Math.max(1, state.borderWidth);
    const outline = Number.isFinite(state?.outlineWidth)
        ? state.outlineWidth : 1;
    const scale = Number.isFinite(state?.scale) ? state.scale : 1;
    return Math.max(1, Math.round(outline * scale));
}

export class SlidingMode extends ChromeMode {
    static id = 'sliding';
    static reserveStrip = false;

    constructor(ctx = null) {
        super(ctx);
        this._slidingOpen = false;
        this._slideClosing = false;
        this._slideClip = null;
        this._destroyed = false;
    }

    /**
     * Compact outline geometry while retracted; the top strip only while the
     * bar is open (the overlay branch). A transparent overlay titlebar follows
     * the whole client rect, like the always mode.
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
        if (overlayTitlebar) {
            // The frame follows the whole client rect so the bar shows the
            // content underneath.
        } else if (state.overlay) {
            // No room above the client: the revealed bar is the top strip.
            overlay = true;
            height = barHeight;
        } else {
            const border = borderWidthOf(state);
            x = clientX - border;
            y = clientY - border;
            width = clientWidth + 2 * border;
            height = clientHeight + 2 * border;
        }
        return {
            x,
            y,
            width,
            height,
            frame: {x, y, width, height},
            barHeight,
            overlay,
            reserveStrip: false,
            titlebarOverlayActive: overlayTitlebar,
        };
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
        this._syncSlideClip(ctx);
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
        this._destroySlideClip(ctx?.view);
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
        debugLog(`[ssd-frame-shell] slide ${ctx.win.get_id()} open` +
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
                debugLog(`[ssd-frame-shell] slide ` +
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
                debugLog(`[ssd-frame-shell] slide ` +
                    `${ctx.win.get_id()} close`);
            },
        });
    }

    /**
     * The sliding titlebar translates in from above the frame actor's strip,
     * which clips it rectangularly. Mask the strip with the titlebar's top
     * radii so the visible slice keeps rounded top corners during the slide
     * instead of showing square corners at the clip edge.
     */
    _syncSlideClip(ctx) {
        const view = ctx?.view;
        if (!view?.actor || this._destroyed || ctx.destroyed)
            return;
        const source = ctx.radii ?? [0, 0, 0, 0];
        const radii = [Math.max(0, source[0] ?? 0),
            Math.max(0, source[1] ?? 0), 0, 0];
        const active = (this._slidingOpen || this._slideClosing) &&
            !ctx.squareState && (radii[0] > 0 || radii[1] > 0);
        if (!active) {
            if (this._slideClip)
                this._slideClip.enabled = false;
            return;
        }
        if (!this._slideClip) {
            if (typeof ctx.createRoundedEffect !== 'function')
                return;
            this._slideClip = ctx.createRoundedEffect();
            view.actor.add_effect(this._slideClip);
        }
        const texelScale = view.clientActor?.get_resource_scale?.() || 1;
        const width = Math.max(1, Math.round(view.actor.width ?? 1));
        const height = Math.max(1, Math.round(view.actor.height ?? 1));
        this._slideClip.updateWindow(width, height, 0, 0, width, height,
            radii, texelScale);
        this._slideClip.enabled = true;
    }

    _destroySlideClip(view) {
        const clip = this._slideClip;
        this._slideClip = null;
        if (!clip)
            return;
        clip.enabled = false;
        if (!view?.actor)
            return;
        try {
            view.actor.remove_effect(clip);
        } catch (_e) {
            // the actor is already gone
        }
    }
}
