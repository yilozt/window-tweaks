// Hover polling and pointer dispatch for frames.
//
// One shared 50 ms timer watches the pointer while any active frame needs
// hover input. A frame only joins the loop while its chrome mode needs
// hover polling and the window is shown. The timer reads the pointer once
// and skips stationary windows unless a layout/state change marked them
// dirty, so an idle desktop does not repeat expensive per-window work every
// tick. The active mode gets the pointer through onPointer(); otherwise the
// fallback transparent overlay bar opens or closes at the window's top edge.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import {actorStagePosition} from '../core/modeGeometry.js';
import {debugLog} from '../infra/log.js';

const HOVER_POLL_MS = 50;
const FADE_MS = 120;
const TILED_OPEN_MS = 140;
const TILED_CLOSE_MS = 120;

const activeControllers = new Set();
let pollTimerId = 0;
let lastPointerX = null;
let lastPointerY = null;

function ensurePollTimer() {
    if (pollTimerId || activeControllers.size === 0)
        return;
    pollTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOVER_POLL_MS,
        () => {
            if (activeControllers.size === 0) {
                pollTimerId = 0;
                lastPointerX = null;
                lastPointerY = null;
                return GLib.SOURCE_REMOVE;
            }
            const [x, y] = global.get_pointer();
            const moved = lastPointerX !== x || lastPointerY !== y;
            lastPointerX = x;
            lastPointerY = y;
            for (const controller of [...activeControllers]) {
                if (controller._destroyed || controller._isDestroyed()) {
                    controller.stop();
                    continue;
                }
                controller._poll(x, y, moved);
            }
            if (activeControllers.size === 0) {
                pollTimerId = 0;
                lastPointerX = null;
                lastPointerY = null;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
}

function stopPollTimerIfIdle() {
    if (activeControllers.size > 0)
        return;
    if (pollTimerId) {
        GLib.source_remove(pollTimerId);
        pollTimerId = 0;
    }
    lastPointerX = null;
    lastPointerY = null;
}

export class HoverController {
    /**
     * @param {object} options
     * @param {Meta.Window} options.win the decorated window
     * @param {() => object} options.getView live FrameView getter
     * @param {() => object} options.getMode active mode instance getter
     * @param {() => object} options.getModeCtx live mode context getter
     * @param {() => object} options.getRect cached frame rect getter
     * @param {() => boolean} options.isDestroyed whether the frame is gone
     * @param {() => boolean} options.isClosing whether the window is closing
     * @param {() => boolean} options.isVisible whether the window is shown
     * @param {() => boolean} options.isDragging whether a titlebar drag is on
     * @param {() => boolean} options.isHoverPollMode whether polling is needed
     * @param {() => boolean} options.isTitlebarOverlayActive overlay geometry
     * @param {() => boolean} options.isTitlebarHidden titlebar hidden policy
     * @param {() => boolean} options.isTiledTitlebarOverride tiled hover bar
     * @param {(open: boolean, closing: boolean) => void}
     *   options.setTiledTitlebarState tiled bar state hook
     * @param {() => boolean} options.isMenuOpen compact/window menu open
     * @param {() => boolean} options.isFullscreenHandleActive fullscreen pill
     * @param {(x: number, y: number) => void} options.onFullscreenPointer
     * @param {() => number} options.getScale monitor scale getter
     * @param {() => boolean} options.animationsEnabled reduced-motion policy
     * @param {(force: boolean) => void} options.relayout frame relayout hook
     * @param {() => void} options.restack frame restack hook
     */
    constructor(options = {}) {
        this._win = options.win;
        this._getView = options.getView ?? (() => null);
        this._getMode = options.getMode ?? (() => null);
        this._getModeCtx = options.getModeCtx ?? (() => null);
        this._getRect = options.getRect ??
            (() => this._win.get_frame_rect());
        this._isDestroyed = options.isDestroyed ?? (() => false);
        this._isClosing = options.isClosing ?? (() => false);
        this._isVisible = options.isVisible ??
            (() => Boolean(this._getView()?.actor?.visible));
        this._isDragging = options.isDragging ?? (() => false);
        this._isHoverPollMode = options.isHoverPollMode ?? (() => false);
        this._isTitlebarOverlayActive =
            options.isTitlebarOverlayActive ?? (() => false);
        this._isTitlebarHidden = options.isTitlebarHidden ?? (() => false);
        this._isTiledTitlebarOverride = options.isTiledTitlebarOverride ??
            options.isTiledTitlebarSliding ?? (() => false);
        this._setTiledTitlebarState =
            options.setTiledTitlebarState ?? (() => {});
        this._isMenuOpen = options.isMenuOpen ??
            options.isPopupOpen ?? (() => false);
        this._isFullscreenHandleActive =
            options.isFullscreenHandleActive ?? (() => false);
        this._onFullscreenPointer = options.onFullscreenPointer ?? null;
        this._getScale = options.getScale ?? (() => 1);
        this._animationsEnabled =
            options.animationsEnabled ?? (() => true);
        this._relayout = options.relayout ?? (() => {});
        this._restack = options.restack ?? (() => {});
        this._active = false;
        this._dirty = true;
        this._wasDragging = false;
        // Fallback transparent overlay bar for modes that do not consume the
        // pointer themselves (fullscreen to window in the fixed-bar modes).
        this._overlayBarOpen = false;
        this._overlayBarClosing = false;
        this._overlayBarGeometry = null;
        this._tiledTitlebarOpen = false;
        this._tiledTitlebarClosing = false;
        this._destroyed = false;
    }

    /** Start polling when the current mode or fullscreen handle needs it. */
    start() {
        if (this._active || this._destroyed ||
            (!this._isHoverPollMode() &&
                !this._isFullscreenHandleActive()))
            return;
        this._active = true;
        this._dirty = true;
        activeControllers.add(this);
        ensurePollTimer();
    }

    /** Stop participating in the shared pointer poll, if running. */
    stop() {
        if (!this._active)
            return;
        this._active = false;
        activeControllers.delete(this);
        stopPollTimerIfIdle();
    }

    /**
     * The window's layout or state changed, so the next tick has to evaluate
     * the pointer even when it has not moved since the previous tick.
     */
    invalidate() {
        if (this._active)
            this._dirty = true;
    }

    /** One shared-timer tick for this frame. */
    _poll(x, y, moved) {
        if (this._destroyed || this._isDestroyed()) {
            this.stop();
            return;
        }
        const dragging = this._isDragging();
        if (dragging !== this._wasDragging) {
            this._wasDragging = dragging;
            if (!dragging)
                this._dirty = true;
        }
        const fullscreenHandle = this._isFullscreenHandleActive();
        if (!this._active ||
            (!moved && !this._dirty && !fullscreenHandle))
            return;
        if (fullscreenHandle)
            this._onFullscreenPointer?.(x, y);
        if (!this._isHoverPollMode() || !this._isVisible())
            return;
        if (!moved && !this._dirty)
            return;
        this._dirty = false;
        if (this._isTiledTitlebarOverride()) {
            if (this._updateTiledTitlebar(x, y))
                this._dirty = true;
            return;
        }
        if (this.hasTiledTitlebarTransition())
            this.resetTiledTitlebar();
        const consumed = this._getMode()?.onPointer(
            this._getModeCtx(), x, y);
        if (!consumed)
            this._updateOverlayBar(x, y);
    }

    _updateTiledTitlebar(x, y) {
        if (this._destroyed || this._isDestroyed() || this._isClosing() ||
            this._isDragging())
            return false;
        const menuOpen = Boolean(this._isMenuOpen?.());
        if (menuOpen && this._tiledTitlebarOpen) {
            if (this._tiledTitlebarClosing)
                this._openTiledTitlebar();
            return true;
        }
        const rect = this._getRect();
        const inside = x >= rect.x && x < rect.x + Math.max(1, rect.width);
        const height = this._getModeCtx()?.height ??
            this._getView()?.titlebar?.height ?? 0;
        const overBar = inside && y >= rect.y && y < rect.y + height;
        if (this._tiledTitlebarOpen) {
            if (this._tiledTitlebarClosing) {
                if (overBar)
                    this._openTiledTitlebar();
            } else if (!overBar) {
                this._closeTiledTitlebar();
            }
            return Boolean(menuOpen && this._tiledTitlebarOpen);
        }
        const trigger = Math.min(Math.max(1, height),
            Math.max(2, Math.round(8 * this._getScale())));
        if (inside && y >= rect.y && y < rect.y + trigger) {
            this._openTiledTitlebar();
            return Boolean(menuOpen);
        }
        return false;
    }

    _openTiledTitlebar() {
        if (this._destroyed || this._isDestroyed() || this._isClosing())
            return;
        const view = this._getView();
        const titlebar = view?.titlebar;
        if (!titlebar)
            return;
        const restarting = this._tiledTitlebarClosing;
        this._tiledTitlebarOpen = true;
        this._tiledTitlebarClosing = false;
        titlebar.remove_transition('translation-y');
        view.partitionBg?.remove_transition('translation-y');
        this._setTiledTitlebarState(true, false);
        this._relayout(true);
        const height = this._getModeCtx()?.height ?? titlebar.height;
        const partitionBg = view.partitionBg;
        titlebar.opacity = 255;
        if (!this._animationsEnabled()) {
            titlebar.translation_y = 0;
            if (partitionBg)
                partitionBg.translation_y = 0;
            this._restack();
            return;
        }
        if (!restarting)
            titlebar.translation_y = -height;
        if (partitionBg) {
            if (!restarting)
                partitionBg.translation_y = -height;
            partitionBg.ease({
                translation_y: 0,
                duration: TILED_OPEN_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        titlebar.ease({
            translation_y: 0,
            duration: TILED_OPEN_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        this._restack();
    }

    _closeTiledTitlebar() {
        if (!this._tiledTitlebarOpen || this._tiledTitlebarClosing)
            return;
        const view = this._getView();
        const titlebar = view?.titlebar;
        if (!titlebar)
            return;
        const partitionBg = view.partitionBg;
        this._tiledTitlebarClosing = true;
        this._setTiledTitlebarState(true, true);
        this._relayout(true);
        const finish = () => {
            if (this._destroyed || this._isDestroyed() ||
                !this._tiledTitlebarClosing)
                return;
            this._tiledTitlebarOpen = false;
            this._tiledTitlebarClosing = false;
            titlebar.remove_transition('translation-y');
            partitionBg?.remove_transition('translation-y');
            titlebar.translation_y = 0;
            if (partitionBg)
                partitionBg.translation_y = 0;
            this._setTiledTitlebarState(false, false);
            this._relayout(true);
            this._restack();
        };
        if (!this._animationsEnabled()) {
            finish();
            return;
        }
        const height = this._getModeCtx()?.height ?? titlebar.height;
        if (partitionBg) {
            partitionBg.translation_y = titlebar.translation_y;
            partitionBg.ease({
                translation_y: -height,
                duration: TILED_CLOSE_MS,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
            });
        }
        titlebar.ease({
            translation_y: -height,
            duration: TILED_CLOSE_MS,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: finish,
        });
    }

    /** Clear the tiled hover-sliding state and its transforms. */
    resetTiledTitlebar() {
        if (!this._tiledTitlebarOpen && !this._tiledTitlebarClosing)
            return;
        this._tiledTitlebarOpen = false;
        this._tiledTitlebarClosing = false;
        const view = this._getView();
        const titlebar = view?.titlebar;
        const partitionBg = view?.partitionBg;
        titlebar?.remove_transition('translation-y');
        partitionBg?.remove_transition('translation-y');
        if (titlebar) {
            titlebar.translation_y = 0;
            titlebar.opacity = 255;
        }
        if (partitionBg)
            partitionBg.translation_y = 0;
        this._setTiledTitlebarState(false, false);
    }

    hasTiledTitlebarTransition() {
        return this._tiledTitlebarOpen || this._tiledTitlebarClosing;
    }

    /** Close any open mode transition at once, without animation. */
    closeModeImmediate() {
        if (this._destroyed)
            return;
        this._getMode()?.close(this._getModeCtx(), true);
    }

    /**
     * The fallback overlay bar's geometry: it spans the client width at the
     * top of the frame. Returns whether the titlebar should be shown for the
     * open or closing transition.
     */
    layoutFallback(width, height) {
        this._overlayBarGeometry = {x: 0, y: 0, width, height};
        return this._overlayBarOpen || this._overlayBarClosing;
    }

    /**
     * Close the fallback transparent overlay bar, either at once or with the
     * opacity fade. The caller can force immediate for hidden/closing frames.
     */
    closeOverlayBar(immediate = false) {
        if (this._destroyed || this._isDestroyed() ||
            (!this._overlayBarOpen && !this._overlayBarClosing))
            return;
        this._overlayBarOpen = false;
        const view = this._getView();
        view?.titlebar?.remove_transition('opacity');
        if (immediate || !this._animationsEnabled()) {
            this._overlayBarClosing = false;
            if (view?.titlebar) {
                view.titlebar.opacity = 255;
                view.titlebar.visible = false;
            }
            this._relayout(true);
            this._restack();
            if (!immediate) {
                debugLog(`[window-tweaks] transparent ` +
                    `${this._win.get_id()} close instant`);
            }
            return;
        }
        if (!view?.titlebar)
            return;
        this._overlayBarClosing = true;
        view.titlebar.ease({
            opacity: 0,
            duration: FADE_MS,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this._destroyed || this._isDestroyed() ||
                    !this._getView()?.titlebar ||
                    !this._overlayBarClosing)
                    return;
                this._overlayBarClosing = false;
                const current = this._getView();
                current.titlebar.opacity = 255;
                current.titlebar.visible = false;
                this._relayout(true);
                this._restack();
                debugLog(`[window-tweaks] transparent ` +
                    `${this._win.get_id()} close`);
            },
        });
    }

    /**
     * The fallback bar opens when the pointer reaches the window's top edge
     * (or the bar itself) and fades once the pointer leaves both.
     */
    _updateOverlayBar(x, y) {
        if (this._destroyed || this._isDestroyed() || this._isClosing() ||
            this._isDragging() || this._overlayBarClosing)
            return;
        if (!this._isTitlebarOverlayActive())
            return;
        if (this._isTitlebarHidden()) {
            this._closeOverlayBar(true);
            return;
        }
        const r = this._getRect();
        const inside = x >= r.x && x < r.x + Math.max(1, r.width);
        if (this._overlayBarOpen) {
            const g = this._overlayBarGeometry;
            const rects = g ? [g] : [];
            const frameActor = this._getView()?.actor;
            const [frameX, frameY] = frameActor
                ? actorStagePosition(frameActor) : [0, 0];
            const overBar = Boolean(frameActor) && rects.some(rect =>
                x >= frameX + rect.x &&
                x < frameX + rect.x + rect.width &&
                y >= frameY + rect.y &&
                y < frameY + rect.y + rect.height);
            const band = Math.max(3, Math.round(8 * this._getScale()));
            if (!inside || (!overBar && !(y >= r.y && y < r.y + band)))
                this._closeOverlayBar();
            return;
        }
        const trigger = Math.max(3, Math.round(4 * this._getScale()));
        if (inside && y >= r.y && y < r.y + trigger)
            this._openOverlayBar();
    }

    _openOverlayBar() {
        if (this._destroyed || this._isDestroyed() ||
            this._isTitlebarHidden() || this._overlayBarOpen ||
            this._overlayBarClosing)
            return;
        const r = this._getRect();
        this._overlayBarOpen = true;
        this._relayout(true);
        this._restack();
        const titlebar = this._getView()?.titlebar;
        if (!titlebar)
            return;
        titlebar.remove_transition('opacity');
        const animated = this._animationsEnabled();
        titlebar.opacity = animated ? 0 : 255;
        if (animated) {
            titlebar.ease({
                opacity: 255,
                duration: FADE_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        debugLog(`[window-tweaks] transparent ` +
            `${this._win.get_id()} open${animated ? '' : ' instant'} ` +
            `y=${r.y} width=${this._overlayBarGeometry?.width ?? 0}`);
    }

    _closeOverlayBar(immediate = false) {
        this.closeOverlayBar(immediate);
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this.stop();
        this._overlayBarOpen = false;
        this._overlayBarClosing = false;
        this._overlayBarGeometry = null;
        this._tiledTitlebarOpen = false;
        this._tiledTitlebarClosing = false;
        const view = this._getView();
        view?.titlebar?.remove_transition('translation-y');
        view?.partitionBg?.remove_transition('translation-y');
    }
}
