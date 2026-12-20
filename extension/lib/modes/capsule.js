// The hover capsule mode: no reserved strip, two floating pills over the
// content.
//
// The left pill carries the application icon and the two-line title/app stack;
// the right pill carries the window controls. Both float inside the frame's
// top edge and fade in when the pointer reaches the window's top edge (or one
// of the pills) and fade out once it leaves both. They never change the client
// geometry, so the compact outline stays around the client like sliding mode.

import {debugLog} from '../infra/log.js';
import {ChromeMode} from '../core/mode.js';

export const CAPSULE_GAP = 6;
export const CAPSULE_SIDE_MARGIN = 10;
const CAPSULE_PAD_X = 12;
const CAPSULE_PAD_Y = 6;
const CAPSULE_CONTENT_GAP = 6;
// Maximum logical width of the title label inside its hover-capsule pill.
const CAPSULE_TITLE_MAX_WIDTH = 280;
const FADE_MS = 120;

function borderWidthOf(state) {
    if (Number.isFinite(state?.borderWidth))
        return Math.max(1, state.borderWidth);
    const outline = Number.isFinite(state?.outlineWidth)
        ? state.outlineWidth : 1;
    const scale = Number.isFinite(state?.scale) ? state.scale : 1;
    return Math.max(1, Math.round(outline * scale));
}

export class CapsuleMode extends ChromeMode {
    static id = 'capsule';
    static reserveStrip = false;

    constructor(ctx = null) {
        super(ctx);
        this._capsuleOpen = false;
        this._capsuleClosing = false;
        this._capsuleGeometry = null;
        this._capsuleHitRects = null;
        this._capsuleMetrics = null;
        this._capsuleMetricsKey = null;
        this._destroyed = false;
    }

    /**
     * Compact outline geometry while the pills float over the content. A
     * transparent overlay titlebar (fullscreen to window) follows the whole
     * client rect, like the always mode.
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
            // No room above the client: draw the bar over the content.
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
            capsuleOpen: this._capsuleOpen,
            capsuleClosing: this._capsuleClosing,
        };
    }

    overlayClass(_overlay) {
        // The two pills are always rounded over the content.
        return false;
    }

    build(ctx) {
        const view = ctx?.view;
        if (!view)
            return;
        view.ensureCapsule?.();
        if (view.actor)
            view.actor.clip_to_allocation = false;
        view.setOverlayClass?.(false);
        this.arrangeControls(ctx);
        if (view.controlsPill) {
            view.setControlsClass?.(view.controlsPill);
            view.controls = view.controlsPill;
        }
        this.apply(ctx);
    }

    /**
     * Split the titlebar children into the two pills: window controls go to
     * the controls pill, the icon and the title/app stack to the title pill.
     * Called on every decoration-layout rebuild, so it is idempotent.
     */
    arrangeControls(ctx) {
        const view = ctx?.view;
        view?.ensureCapsule?.();
        if (!view?.titlePill || !view?.controlsPill || !view?.capsuleText)
            return false;
        const controls = new Set(view.buttons?.values?.() ?? []);
        for (const box of [view.startBox, view.endBox]) {
            for (const child of [...(box?.get_children?.() ?? [])]) {
                if (!controls.has(child))
                    continue;
                if (typeof view.controlsPill.add_child !== 'function')
                    continue;
                if (child.get_parent?.())
                    child.get_parent().remove_child(child);
                view.controlsPill.add_child(child);
            }
        }
        const move = (actor, parent) => {
            if (!actor || !parent)
                return;
            if (actor.get_parent?.() === parent ||
                typeof parent.add_child !== 'function')
                return;
            if (actor.get_parent?.())
                actor.get_parent().remove_child(actor);
            parent.add_child(actor);
        };
        move(view.icon, view.titlePill);
        move(view.title, view.capsuleText);
        if (view.appLabel?.text) {
            move(view.appLabel, view.capsuleText);
        } else if (view.appLabel?.get_parent?.() === view.capsuleText) {
            view.capsuleText.remove_child(view.appLabel);
        }
        move(view.capsuleText, view.titlePill);
        return true;
    }

    controlsBox(ctx) {
        return ctx?.view?.controlsPill ?? null;
    }

    pillName() {
        return 'capsule';
    }

    apply(ctx) {
        const view = ctx?.view;
        if (!view?.titlebar)
            return;
        view.ensureCapsule?.();
        if (view.actor)
            view.actor.clip_to_allocation = false;
        if (view.startBox)
            view.startBox.visible = false;
        if (view.endBox)
            view.endBox.visible = false;
        if (view.dragBox)
            view.dragBox.visible = false;
        if (view.capsuleLayer)
            view.capsuleLayer.visible = true;
        if (view.titlePill)
            view.titlePill.visible = true;
        if (view.controlsPill)
            view.controlsPill.visible = true;
        if (view.capsuleText)
            view.capsuleText.visible = true;
        if (view.appLabel)
            view.appLabel.visible = Boolean(view.appLabel.text);
        if (view.icon)
            view.icon.visible = ctx.config?.showIcon ?? true;
        if (view.title) {
            view.title.visible = ctx.config?.showTitle ?? true;
            if (ctx.actorAlign)
                view.title.x_align = ctx.actorAlign.START;
        }
        if (view.appLabel && ctx.actorAlign)
            view.appLabel.x_align = ctx.actorAlign.START;
        for (const button of view.buttons?.values() ?? [])
            button.visible = true;
        if (view.dragDots)
            view.dragDots.visible = false;
    }

    /**
     * Place the two pills over the top of the client and record their hit
     * rectangles. The frame calls this after the generic titlebar layout and
     * before apply().
     */
    layoutTitlebar(ctx, geometry = {}) {
        if (this._destroyed)
            return;
        const view = ctx?.view;
        view?.ensureCapsule?.();
        if (!view?.titlebar)
            return;
        const scale = Number.isFinite(ctx.scale) ? ctx.scale : 1;
        const frameRect = ctx.frameRect ?? ctx.win?.get_frame_rect?.();
        const width = Number.isFinite(geometry.width) ? geometry.width :
            Math.max(1, frameRect?.width ?? 1);
        const height = Number.isFinite(geometry.height) ? geometry.height :
            Math.max(1, frameRect?.height ?? 1);
        const titlebarHidden = geometry.titlebarHidden ?? ctx.titlebarHidden;
        const barHeight = Number.isFinite(ctx.height) ? ctx.height : 0;
        if (ctx.decision?.titlebarOverlayActive) {
            this._capsuleMetrics = null;
            this._capsuleMetricsKey = null;
            this._capsuleGeometry = {x: 0, y: 0, width, height: barHeight};
            this._capsuleHitRects = null;
            view.titlebar.visible = !titlebarHidden &&
                (this._capsuleOpen || this._capsuleClosing);
            view.titlebar.set_position(0, 0);
            view.titlebar.set_size(width, barHeight);
            return;
        }
        const border = borderWidthOf({
            borderWidth: ctx.borderWidth,
            outlineWidth: ctx.style?.themeStyle?.outlineWidth,
            scale,
        });
        const margin = Math.max(2,
            Math.round(CAPSULE_SIDE_MARGIN * scale));
        const key = this._capsuleInputKey(ctx, view);
        const cacheHit = Boolean(this._capsuleMetrics) &&
            this._sameCapsuleKey(key, this._capsuleMetricsKey);
        if (!cacheHit)
            ctx.applyTitlebarStyle?.();
        const metrics = this._capsuleWidths(ctx, view, key);
        const pillHeight = metrics.height;
        const available = Math.max(1, width - 2 * margin);
        const gap = Math.round(CAPSULE_GAP * scale);
        const titleNatural = metrics.titleWidth;
        const controlsNatural = metrics.controlsWidth;
        const controlsWidth = Math.min(controlsNatural,
            Math.max(1, available));
        const titleLimit = Math.max(1,
            available - controlsWidth - gap);
        let titleWidth = Math.max(1,
            Math.min(titleNatural, titleLimit));
        if (titleWidth + controlsWidth > available)
            titleWidth = Math.max(1, available - controlsWidth);
        const x = border + margin;
        const y = border + margin;
        const rtl = Boolean(ctx.rtl);
        const titleX = rtl ? available - titleWidth : 0;
        const controlsX = rtl ? 0 : available - controlsWidth;
        this._capsuleGeometry = {x, y, width: available,
            height: pillHeight};
        this._capsuleHitRects = [
            {x: x + titleX, y, width: titleWidth, height: pillHeight},
            {x: x + controlsX, y, width: controlsWidth,
                height: pillHeight},
        ];
        view.titlebar.visible = !titlebarHidden &&
            (this._capsuleOpen || this._capsuleClosing);
        // The outer bar is the whole top trigger strip down to the pill
        // bottom, not only the pill row: pressing that strip drags the window
        // and right-click opens the window menu just like the other bars.
        view.titlebar.set_position(border, 0);
        view.titlebar.set_size(width, y + pillHeight);
        view.titlePill.set_position(margin + titleX, y);
        view.titlePill.set_size(titleWidth, pillHeight);
        view.controlsPill.set_position(margin + controlsX, y);
        view.controlsPill.set_size(controlsWidth, pillHeight);
    }

    /**
     * All inputs that affect the pill's natural size or the titlebar style.
     * Object references cover parsed theme/system styles and sampled colours;
     * primitives cover text, actor visibility, icon size, scale, controls,
     * window flags and theme/style revisions. Two equal keys mean the cached
     * measurement and style pass are still current.
     */
    _capsuleInputKey(ctx, view) {
        const style = ctx?.style ?? {};
        const windowState = ctx?.window ?? {};
        const config = ctx?.config ?? {};
        const decision = ctx?.decision;
        const icon = view?.icon;
        const iconSize = icon?.icon_size ?? icon?.get_icon_size?.() ?? 0;
        const buttons = [];
        for (const [name, button] of view?.buttons ?? []) {
            buttons.push(`${name}:${button?.visible ? 1 : 0}:` +
                `${button?._control ?? ''}:` +
                `${button?._decorationSide ?? ''}:` +
                `${button?._hover ? 1 : 0}:` +
                `${button?._active ? 1 : 0}:` +
                `${button?._backdrop ? 1 : 0}:` +
                `${button?._maximized ? 1 : 0}`);
        }
        return [
            style.themeStyle ?? null,
            style.systemStyle ?? null,
            style.contentColors ?? null,
            style.themeMode ?? '',
            style.shadow ?? null,
            style.backdropShadow ?? null,
            style.contrastShadow ?? null,
            style.contrastBackdropShadow ?? null,
            Number.isFinite(ctx?.styleVersion) ? ctx.styleVersion : -1,
            Number.isFinite(ctx?.themeVersion) ? ctx.themeVersion : -1,
            Number.isFinite(ctx?.colorVersion) ? ctx.colorVersion : -1,
            Number.isFinite(ctx?.scale) ? ctx.scale : 1,
            this._themeScale(ctx),
            this._controlSpacing(ctx),
            Number.isFinite(ctx?.height) ? ctx.height : 0,
            Number.isFinite(ctx?.borderWidth) ? ctx.borderWidth : -1,
            ctx?.overlay ? 1 : 0,
            ctx?.titlebarHidden ? 1 : 0,
            ctx?.win?.appears_focused ? 1 : 0,
            windowState.maximized ? 1 : 0,
            windowState.minimized ? 1 : 0,
            windowState.fullscreen ? 1 : 0,
            windowState.maximizedHorizontally ? 1 : 0,
            windowState.maximizedVertically ? 1 : 0,
            decision?.floatingBar ? 1 : 0,
            decision?.titlebarOverlayActive ? 1 : 0,
            decision?.compactMode ? 1 : 0,
            decision?.square ? 1 : 0,
            decision?.flatTitlebar ? 1 : 0,
            (config.showIcon ?? true) ? 1 : 0,
            (config.showTitle ?? true) ? 1 : 0,
            (config.autoColors ?? false) ? 1 : 0,
            view?.titlebar?.get_text_direction?.() ?? '',
            String(view?.title?.text ??
                view?.title?.clutter_text?.text ?? ''),
            view?.title?.visible ? 1 : 0,
            String(view?.appLabel?.text ?? ''),
            view?.appLabel?.visible ? 1 : 0,
            icon?.visible ? 1 : 0,
            iconSize,
            Array.isArray(ctx?.radii) ? ctx.radii.join(',') : '',
            ctx?.rtl ? 1 : 0,
            buttons.join(','),
        ];
    }

    _sameCapsuleKey(a, b) {
        if (!a || !b || a.length !== b.length)
            return false;
        for (let i = 0; i < a.length; i++) {
            if (!Object.is(a[i], b[i]))
                return false;
        }
        return true;
    }

    /**
     * Natural metrics of the two hover-capsule pills. Measure the children
     * rather than the pills: a pill already given a manual size reports that
     * size back from get_preferred_width(), which would freeze a stale width.
     * The title pill is icon + title over application name, with the text
     * stack capped at CAPSULE_TITLE_MAX_WIDTH and its own fixed padding.
     */
    _capsuleWidths(ctx, view, key = null) {
        const inputKey = key ?? this._capsuleInputKey(ctx, view);
        if (this._capsuleMetrics &&
            this._sameCapsuleKey(inputKey, this._capsuleMetricsKey))
            return this._capsuleMetrics;
        const padH = CAPSULE_PAD_X * 2;
        const padV = CAPSULE_PAD_Y * 2;
        const buttonGap = this._controlSpacing(ctx);
        const prefScale = this._themeScale(ctx);

        let controls = padH + 1;
        let controlsH = 0;
        let buttonCount = 0;
        for (const button of view?.buttons?.values() ?? []) {
            if (!button.visible)
                continue;
            const [, natural] = button.get_preferred_width(-1);
            const [, height] = button.get_preferred_height(-1);
            controls += Math.max(0, natural) / prefScale;
            controlsH = Math.max(controlsH,
                Math.max(0, height) / prefScale);
            buttonCount++;
        }
        if (buttonCount > 1)
            controls += (buttonCount - 1) * buttonGap;

        let titleContent = 0;
        let parts = 0;
        let iconH = 0;
        if (view?.icon?.visible) {
            const [, width] = view.icon.get_preferred_width(-1);
            const [, height] = view.icon.get_preferred_height(-1);
            titleContent += Math.max(0, width) / prefScale;
            iconH = Math.max(0, height) / prefScale;
            parts++;
        }
        let label = 0;
        let stackH = 0;
        if (view?.title?.visible) {
            const [, natural] = view.title.get_preferred_width(-1);
            const [, height] = view.title.get_preferred_height(-1);
            label = Math.max(label, Math.max(0, natural) / prefScale);
            stackH += Math.max(0, height) / prefScale;
        }
        if (view?.appLabel?.visible && view.appLabel.text) {
            const [, natural] = view.appLabel.get_preferred_width(-1);
            const [, height] = view.appLabel.get_preferred_height(-1);
            label = Math.max(label, Math.max(0, natural) / prefScale);
            stackH += Math.max(0, height) / prefScale;
        }
        if (label > 0) {
            if (parts)
                titleContent += CAPSULE_CONTENT_GAP;
            titleContent += Math.min(label, CAPSULE_TITLE_MAX_WIDTH);
            parts++;
        }
        const title = padH + titleContent + 2;
        const contentH = Math.max(stackH, controlsH, iconH);
        const desiredH = padV + contentH;
        // Hover capsules size their height from their own content and padding,
        // independent of the theme's titlebar strip height.
        const height = Math.ceil(Math.max(1, desiredH) * prefScale);

        this._capsuleMetricsKey = inputKey;
        this._capsuleMetrics = {
            titleWidth: Math.ceil(Math.max(1, title) * prefScale),
            controlsWidth: Math.ceil(Math.max(1, controls) * prefScale),
            height,
        };
        return this._capsuleMetrics;
    }

    _controlSpacing(ctx) {
        const spacing = ctx?.style?.themeStyle?.controlsSpacing;
        return Number.isFinite(spacing)
            ? Math.max(0, Math.round(spacing)) : 3;
    }

    _themeScale(ctx) {
        const scale = Number.isFinite(ctx?.themeScale)
            ? ctx.themeScale : 1;
        return Number.isFinite(scale) && scale > 0 ? scale : 1;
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
        this._capsuleOpen = false;
        this._capsuleClosing = false;
        this._capsuleGeometry = null;
        this._capsuleHitRects = null;
        this._capsuleMetrics = null;
        this._capsuleMetricsKey = null;
        try {
            ctx?.view?.titlebar?.remove_transition?.('opacity');
        } catch (_e) {
            // the actor is already gone
        }
    }

    /**
     * The pills open when the pointer reaches the window's top edge and fade
     * away once it leaves both the pills and the top band.
     */
    _update(ctx, x, y) {
        if (this._destroyed || !ctx || ctx.destroyed || ctx.closing ||
            ctx.dragging || this._capsuleClosing)
            return;
        const decision = ctx.decision;
        if (!decision?.floatingBar && !decision?.titlebarOverlayActive)
            return;
        if (ctx.titlebarHidden) {
            this._close(ctx, true);
            return;
        }
        const r = ctx.frameRect ?? ctx.win.get_frame_rect();
        const inside = x >= r.x && x < r.x + Math.max(1, r.width);
        const frameActor = ctx.view?.actor;
        const g = this._capsuleGeometry;
        const rects = this._capsuleHitRects?.length
            ? this._capsuleHitRects : (g ? [g] : []);
        const relX = frameActor ? x - frameActor.x : 0;
        const relY = frameActor ? y - frameActor.y : 0;
        if (this._capsuleOpen) {
            const overCapsule = Boolean(frameActor) && rects.some(rect =>
                relX >= rect.x &&
                relX < rect.x + rect.width &&
                relY >= rect.y &&
                relY < rect.y + rect.height);
            // The active top strip reaches the bottom of the pills. The
            // pills float a side margin below the top edge, so without this
            // bridge a pointer travelling from the edge toward a button
            // crosses a dead gap and closes the capsule midway.
            const scale = Number.isFinite(ctx.scale) ? ctx.scale : 1;
            const pillBottom = rects.reduce((bottom, rect) =>
                Math.max(bottom, rect.y + rect.height), 0);
            const topBand = Math.max(3, Math.round(8 * scale), pillBottom);
            const inTopBand = Boolean(frameActor) &&
                relY >= 0 && relY < topBand;
            if (!inside || (!overCapsule && !inTopBand))
                this._close(ctx);
            return;
        }
        const trigger = Math.max(3, Math.round(6 * ctx.scale));
        if (inside && y >= r.y && y < r.y + trigger)
            this._open(ctx);
    }

    _open(ctx) {
        if (this._destroyed || !ctx || ctx.destroyed ||
            ctx.titlebarHidden || this._capsuleOpen || this._capsuleClosing)
            return;
        const r = ctx.frameRect ?? ctx.win.get_frame_rect();
        this._capsuleOpen = true;
        ctx.relayout(true);
        // The compact frame sits under the client while its pills are hidden;
        // raise it so the pills are clickable.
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
        debugLog(`[window-tweaks] ${this.pillName()} ` +
            `${ctx.win.get_id()} open${animated ? '' : ' instant'} ` +
            `y=${r.y} width=${this._capsuleGeometry?.width ?? 0}`);
    }

    _close(ctx, immediate = false) {
        if (this._destroyed || !ctx || ctx.destroyed ||
            (!this._capsuleOpen && !this._capsuleClosing))
            return;
        this._capsuleOpen = false;
        const view = ctx.view;
        view?.titlebar?.remove_transition('opacity');
        if (immediate || !ctx.animationsEnabled) {
            this._capsuleClosing = false;
            if (view?.titlebar) {
                view.titlebar.opacity = 255;
                view.titlebar.visible = false;
            }
            ctx.relayout(true);
            ctx.restack?.();
            if (!immediate) {
                debugLog(`[window-tweaks] ${this.pillName()} ` +
                    `${ctx.win.get_id()} close instant`);
            }
            return;
        }
        if (!view?.titlebar)
            return;
        this._capsuleClosing = true;
        view.titlebar.ease({
            opacity: 0,
            duration: FADE_MS,
            mode: ctx.animationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this._destroyed || ctx.destroyed ||
                    !ctx.view?.titlebar || !this._capsuleClosing)
                    return;
                this._capsuleClosing = false;
                ctx.view.titlebar.opacity = 255;
                ctx.view.titlebar.visible = false;
                ctx.relayout(true);
                ctx.restack?.();
                debugLog(`[window-tweaks] ${this.pillName()} ` +
                    `${ctx.win.get_id()} close`);
            },
        });
    }
}
