// The hover-transparent mode: no reserved strip, a transparent full-width
// titlebar painted over the client.
//
// The titlebar covers the whole client width at the top edge and starts
// hidden. It fades in when the pointer reaches the window's top edge (or the
// bar itself) and fades away once the pointer leaves both. The frame follows
// the whole client rect, so the titlebar shows the content underneath.

import {debugLog} from '../infra/log.js';
import {ChromeMode, TITLEBAR_BEHAVIOR} from '../core/mode.js';
import {actorStagePosition, frameBoxGeometry}
    from '../core/modeGeometry.js';

const FADE_MS = 120;

export class HoverTransparentMode extends ChromeMode {
    static id = 'hover-transparent';
    static reserveStrip = false;
    static policy = Object.freeze({
        ...ChromeMode.policy,
        hoverTransparent: true,
        hoverPoll: true,
        normalTitlebarBehavior: TITLEBAR_BEHAVIOR.OVERLAY,
    });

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
        return frameBoxGeometry(state, {overlayTitlebar: true});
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
        const open = !this._autoHide(ctx) ||
            this._overlayBarOpen || this._overlayBarClosing;
        view.titlebar.visible = !titlebarHidden && open;
        view.titlebar.set_position(0, 0);
        view.titlebar.set_size(width, barHeight);
    }

    apply(ctx) {
        const view = ctx?.view;
        if (!view || this._destroyed)
            return;
        if (view.actor)
            view.actor.clip_to_allocation = false;
        if (!this._autoHide(ctx)) {
            this._overlayBarOpen = false;
            this._overlayBarClosing = false;
            const titlebar = view.titlebar;
            if (titlebar) {
                titlebar.remove_transition?.('opacity');
                titlebar.opacity = 255;
                const visible = !Boolean(ctx.titlebarHidden);
                if (titlebar.visible !== visible)
                    titlebar.visible = visible;
            }
            return;
        }
        if (view.titlebar) {
            const hidden = Boolean(ctx.titlebarHidden);
            const visible = !hidden &&
                (this._overlayBarOpen || this._overlayBarClosing);
            if (view.titlebar.visible !== visible)
                view.titlebar.visible = visible;
        }
    }

    onPointer(ctx, x, y) {
        if (!this._autoHide(ctx))
            return true;
        this._update(ctx, x, y);
        return true;
    }

    open(ctx, _immediate) {
        if (!this._autoHide(ctx))
            return;
        this._open(ctx);
    }

    close(ctx, immediate = false) {
        if (!this._autoHide(ctx))
            return;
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

    _autoHide(ctx) {
        return ctx?.config?.autoHide !== false;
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
            const [frameX, frameY] = frameActor
                ? actorStagePosition(frameActor) : [0, 0];
            const overBar = Boolean(frameActor) && rects.some(rect =>
                x >= frameX + rect.x &&
                x < frameX + rect.x + rect.width &&
                y >= frameY + rect.y &&
                y < frameY + rect.y + rect.height);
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
