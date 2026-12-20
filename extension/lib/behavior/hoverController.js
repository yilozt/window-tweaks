// Hover polling and pointer dispatch for one frame.
//
// Watches the pointer on a 50 ms timer while the active chrome mode needs
// hover input. The active mode gets the first chance to consume the pointer
// through onPointer(); otherwise the fallback transparent overlay bar (used
// by fixed-bar modes when the window is fullscreen into its own rect) opens
// or closes at the window's top edge. The mode files keep the open/close
// state transitions themselves.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

const HOVER_POLL_MS = 50;
const FADE_MS = 120;

export class HoverController {
    /**
     * @param {object} options
     * @param {Meta.Window} options.win the decorated window
     * @param {() => object} options.getView live FrameView getter
     * @param {() => object} options.getMode active mode instance getter
     * @param {() => object} options.getModeCtx live mode context getter
     * @param {() => boolean} options.isDestroyed whether the frame is gone
     * @param {() => boolean} options.isClosing whether the window is closing
     * @param {() => boolean} options.isDragging whether a titlebar drag is on
     * @param {() => boolean} options.isHoverPollMode whether polling is needed
     * @param {() => boolean} options.isTitlebarOverlayActive overlay geometry
     * @param {() => boolean} options.isTitlebarHidden titlebar hidden policy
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
        this._isDestroyed = options.isDestroyed ?? (() => false);
        this._isClosing = options.isClosing ?? (() => false);
        this._isDragging = options.isDragging ?? (() => false);
        this._isHoverPollMode = options.isHoverPollMode ?? (() => false);
        this._isTitlebarOverlayActive =
            options.isTitlebarOverlayActive ?? (() => false);
        this._isTitlebarHidden = options.isTitlebarHidden ?? (() => false);
        this._getScale = options.getScale ?? (() => 1);
        this._animationsEnabled =
            options.animationsEnabled ?? (() => true);
        this._relayout = options.relayout ?? (() => {});
        this._restack = options.restack ?? (() => {});
        this._timerId = 0;
        // Fallback transparent overlay bar for modes that do not consume the
        // pointer themselves (fullscreen to window in the fixed-bar modes).
        this._overlayBarOpen = false;
        this._overlayBarClosing = false;
        this._overlayBarGeometry = null;
        this._destroyed = false;
    }

    /** Start the 50 ms pointer poll when the current mode wants it. */
    start() {
        if (this._timerId || this._destroyed || !this._isHoverPollMode())
            return;
        this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            HOVER_POLL_MS, () => {
                if (this._destroyed || this._isDestroyed()) {
                    this._timerId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                if (this._isHoverPollMode() &&
                    this._getView()?.actor?.visible) {
                    const [x, y] = global.get_pointer();
                    const consumed = this._getMode()?.onPointer(
                        this._getModeCtx(), x, y);
                    if (!consumed)
                        this._updateOverlayBar(x, y);
                }
                return GLib.SOURCE_CONTINUE;
            });
    }

    /** Stop the pointer poll, if running. */
    stop() {
        if (!this._timerId)
            return;
        GLib.source_remove(this._timerId);
        this._timerId = 0;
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
                console.log(`[ssd-frame-shell] transparent ` +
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
                console.log(`[ssd-frame-shell] transparent ` +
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
        const r = this._win.get_frame_rect();
        const inside = x >= r.x && x < r.x + Math.max(1, r.width);
        if (this._overlayBarOpen) {
            const g = this._overlayBarGeometry;
            const rects = g ? [g] : [];
            const frameActor = this._getView()?.actor;
            const overBar = Boolean(frameActor) && rects.some(rect =>
                x >= frameActor.x + rect.x &&
                x < frameActor.x + rect.x + rect.width &&
                y >= frameActor.y + rect.y &&
                y < frameActor.y + rect.y + rect.height);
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
        const r = this._win.get_frame_rect();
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
        console.log(`[ssd-frame-shell] transparent ` +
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
    }
}
