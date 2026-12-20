// The hover-transparent mode: no reserved strip, a transparent full-width
// titlebar painted over the client.
//
// The titlebar covers the whole client width at the top edge and starts
// hidden. It fades in when the pointer reaches the window's top edge (or the
// bar itself) and fades away once the pointer leaves both. The frame follows
// the whole client rect, so the titlebar shows the content underneath.

import {debugLog} from '../infra/log.js';
import {ChromeMode} from '../core/mode.js';

const FADE_MS = 120;

export class HoverTransparentMode extends ChromeMode {
    static id = 'hover-transparent';
    static reserveStrip = false;

    constructor(ctx = null) {
        super(ctx);
        this._overlayBarOpen = false;
        this._overlayBarClosing = false;
        this._overlayBarGeometry = null;
        this._destroyed = false;
    }

    /**
     * A transparent overlay titlebar follows the whole client rect so the bar
     * shows the content underneath.
     */
    geometry(state = {}) {
        const rect = state.rect ?? {x: 0, y: 0, width: 1, height: 1};
        const x = Number.isFinite(rect?.x) ? rect.x : 0;
        const y = Number.isFinite(rect?.y) ? rect.y : 0;
        const width = Math.max(1,
            Number.isFinite(rect?.width) ? rect.width : 1);
        const height = Math.max(1,
            Number.isFinite(rect?.height) ? rect.height : 1);
        let barHeight = 0;
        if (Number.isFinite(state.height))
            barHeight = state.height;
        else if (Number.isFinite(state.barHeight))
            barHeight = state.barHeight;
        barHeight = Math.max(0, barHeight);
        return {
            x,
            y,
            width,
            height,
            frame: {x, y, width, height},
            barHeight,
            overlay: false,
            reserveStrip: false,
            titlebarOverlayActive: true,
        };
    }

    build(ctx) {
        const view = ctx?.view;
        if (!view)
            return;
        if (view.actor)
            view.actor.clip_to_allocation = false;
        view.setBorderClass?.(false);
        view.setOverlayClass?.(false);
    }

    layoutTitlebar(ctx, geometry = {}) {
        if (this._destroyed)
            return;
        const view = ctx?.view;
        if (!view?.titlebar)
            return;
        const width = Number.isFinite(geometry.width) ? geometry.width :
            Math.max(1, (ctx.frameRect ??
                ctx.win?.get_frame_rect?.())?.width ?? 1);
        const barHeight = Number.isFinite(ctx.height) ? ctx.height : 0;
        const titlebarHidden = geometry.titlebarHidden ?? ctx.titlebarHidden;
        this._overlayBarGeometry = {x: 0, y: 0, width, height: barHeight};
        view.titlebar.visible = !titlebarHidden &&
            (this._overlayBarOpen || this._overlayBarClosing);
        view.titlebar.set_position(0, 0);
        view.titlebar.set_size(width, barHeight);
    }

    apply(ctx) {
        const view = ctx?.view;
        if (!view || this._destroyed)
            return;
        if (view.actor)
            view.actor.clip_to_allocation = false;
        if (view.titlebar) {
            const hidden = Boolean(ctx.titlebarHidden);
            const visible = !hidden &&
                (this._overlayBarOpen || this._overlayBarClosing);
            if (view.titlebar.visible !== visible)
                view.titlebar.visible = visible;
        }
    }

    onPointer(ctx, x, y) {
        this._update(ctx, x, y);
        return true;
    }

    open(ctx, _immediate) {
        this._open(ctx);
    }

    close(ctx, immediate = false) {
        this._close(ctx, immediate ?? false);
    }

    destroy(ctx) {
        this._destroyed = true;
        this._overlayBarOpen = false;
        this._overlayBarClosing = false;
        this._overlayBarGeometry = null;
        try {
            ctx?.view?.titlebar?.remove_transition?.('opacity');
        } catch (_e) {
            // the actor is already gone
        }
    }

    /**
     * The bar opens when the pointer reaches the window's top edge and fades
     * away once it leaves both the bar and the top band.
     */
    _update(ctx, x, y) {
        if (this._destroyed || !ctx || ctx.destroyed || ctx.closing ||
            ctx.dragging || this._overlayBarClosing)
            return;
        if (!ctx.decision?.titlebarOverlayActive)
            return;
        if (ctx.titlebarHidden) {
            this._close(ctx, true);
            return;
        }
        const r = ctx.frameRect ?? ctx.win.get_frame_rect();
        const inside = x >= r.x && x < r.x + Math.max(1, r.width);
        if (this._overlayBarOpen) {
            const g = this._overlayBarGeometry;
            const rects = g ? [g] : [];
            const frameActor = ctx.view?.actor;
            const overBar = Boolean(frameActor) && rects.some(rect =>
                x >= frameActor.x + rect.x &&
                x < frameActor.x + rect.x + rect.width &&
                y >= frameActor.y + rect.y &&
                y < frameActor.y + rect.y + rect.height);
            const band = Math.max(3, Math.round(8 * ctx.scale));
            if (!inside || (!overBar && !(y >= r.y && y < r.y + band)))
                this._close(ctx);
            return;
        }
        const trigger = Math.max(3, Math.round(4 * ctx.scale));
        if (inside && y >= r.y && y < r.y + trigger)
            this._open(ctx);
    }

    _open(ctx) {
        if (this._destroyed || !ctx || ctx.destroyed || ctx.closing ||
            ctx.titlebarHidden || this._overlayBarOpen ||
            this._overlayBarClosing)
            return;
        const r = ctx.frameRect ?? ctx.win.get_frame_rect();
        this._overlayBarOpen = true;
        ctx.relayout(true);
        ctx.restack?.();
        const titlebar = ctx.view?.titlebar;
        if (!titlebar)
            return;
        titlebar.remove_transition('opacity');
        const animated = ctx.animationsEnabled;
        titlebar.opacity = animated ? 0 : 255;
        if (animated) {
            titlebar.ease({
                opacity: 255,
                duration: FADE_MS,
                mode: ctx.animationMode.EASE_OUT_QUAD,
            });
        }
        debugLog(`[window-tweaks] transparent ` +
            `${ctx.win.get_id()} open${animated ? '' : ' instant'} ` +
            `y=${r.y} width=${this._overlayBarGeometry?.width ?? 0}`);
    }

    _close(ctx, immediate = false) {
        if (this._destroyed || !ctx || ctx.destroyed ||
            (!this._overlayBarOpen && !this._overlayBarClosing))
            return;
        this._overlayBarOpen = false;
        const view = ctx.view;
        view?.titlebar?.remove_transition('opacity');
        if (immediate || !ctx.animationsEnabled) {
            this._overlayBarClosing = false;
            if (view?.titlebar) {
                view.titlebar.opacity = 255;
                view.titlebar.visible = false;
            }
            ctx.relayout(true);
            ctx.restack?.();
            if (!immediate) {
                debugLog(`[window-tweaks] transparent ` +
                    `${ctx.win.get_id()} close instant`);
            }
            return;
        }
        if (!view?.titlebar)
            return;
        this._overlayBarClosing = true;
        view.titlebar.ease({
            opacity: 0,
            duration: FADE_MS,
            mode: ctx.animationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this._destroyed || ctx.destroyed ||
                    !ctx.view?.titlebar || !this._overlayBarClosing)
                    return;
                this._overlayBarClosing = false;
                ctx.view.titlebar.opacity = 255;
                ctx.view.titlebar.visible = false;
                ctx.relayout(true);
                ctx.restack?.();
                debugLog(`[window-tweaks] transparent ` +
                    `${ctx.win.get_id()} close`);
            },
        });
    }
}
