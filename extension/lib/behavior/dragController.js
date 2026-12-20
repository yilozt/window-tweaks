// Titlebar drag, snapping, double-click and the window menu for one frame.
//
// The controller owns the press/drag grab state machine, the snap preview
// and the Shell's window menu request. Frame supplies the live window state,
// layout callbacks and work-area helpers; the controller never touches the
// frame's layout or actor tree directly.

import {debugLog} from '../infra/log.js';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const CLICK_DISTANCE = 12;
const DOUBLE_CLICK_MS = 300;
const SNAP_THRESHOLD = 16;

export class DragController {
    /**
     * @param {object} options
     * @param {Meta.Window} options.win the decorated window
     * @param {() => object} options.getView live FrameView getter
     * @param {() => boolean} options.isDestroyed whether the frame is gone
     * @param {() => boolean} options.isWindowFullActive fullscreen-to-window
     * @param {() => boolean} options.isCompactMode compact strip mode
     * @param {() => boolean} options.isOverlay overlay geometry flag
     * @param {() => boolean} options.isTitlebarOverlayActive overlay titlebar
     * @param {() => boolean} options.isQuarterTiled quarter-tiled state
     * @param {() => ?object} options.getRestoreRect normal rect to restore
     * @param {() => number} options.getScale monitor scale getter
     * @param {() => number} options.getHeight titlebar height getter
     * @param {(x: number, y: number) => number} options.monitorAt monitor at
     * @param {() => number} options.monitor clamped window monitor
     * @param {(monitor: number) => ?object} options.workArea work area
     * @param {(x: number, y: number) => void} options.moveFrame move hook
     * @param {(x: number, y: number, w: number, h: number) => void}
     *   options.resizeFrame resize hook
     * @param {() => void} options.markReserved mark the strip reserved
     * @param {() => void} options.applyPreviewAccent style the preview
     */
    constructor(options = {}) {
        this._win = options.win;
        this._getView = options.getView ?? (() => null);
        this._isDestroyed = options.isDestroyed ?? (() => false);
        this._isWindowFullActive =
            options.isWindowFullActive ?? (() => false);
        this._isCompactMode = options.isCompactMode ?? (() => false);
        this._isOverlay = options.isOverlay ?? (() => false);
        this._isTitlebarOverlayActive =
            options.isTitlebarOverlayActive ?? (() => false);
        this._isQuarterTiled = options.isQuarterTiled ?? (() => false);
        this._getRestoreRect = options.getRestoreRect ?? (() => null);
        this._getScale = options.getScale ?? (() => 1);
        this._getHeight = options.getHeight ?? (() => 0);
        this._monitorAt = options.monitorAt ?? (() => null);
        this._monitor = options.monitor ?? (() => -1);
        this._workArea = options.workArea ?? (() => null);
        this._moveFrame = options.moveFrame ?? (() => {});
        this._resizeFrame = options.resizeFrame ?? (() => {});
        this._markReserved = options.markReserved ?? (() => {});
        this._applyPreviewAccent = options.applyPreviewAccent ?? (() => {});
        this._lastPress = null;
        this._drag = null;
        this._snap = null;
        this._preview = null;
        this._grab = null;
        this._motionId = 0;
        this._releaseId = 0;
    }

    /** Whether the titlebar grab is moving the window. */
    get dragging() {
        return Boolean(this._drag);
    }

    /** The snap preview actor, once a drag has started. */
    get preview() {
        return this._preview;
    }

    /**
     * Shift the grab origin when the titlebar height changes under a drag,
     * so the grabbed point stays on the pointer instead of jumping.
     */
    adjustWinY(delta) {
        if (this._drag)
            this._drag.winY += delta;
    }

    /**
     * A press on the icon, the title or an empty part of the bar starts a
     * move grab; a press on a window control must reach the button instead.
     * A right click opens the Shell's window menu, as on a GTK titlebar.
     */
    onBarPress(event) {
        if (event.get_button() === 3) {
            this._showWindowMenu(event);
            return Clutter.EVENT_STOP;
        }
        const source = event.get_source?.();
        const [x, y] = event.get_coords();
        const view = this._getView();
        for (const button of view?.buttons?.values() ?? []) {
            if (!button.visible)
                continue;
            if (source && (button === source || button.contains(source)))
                return Clutter.EVENT_PROPAGATE;
            // A press whose source is the box but whose point is inside a
            // control must not start a move grab over the button.
            const [bx, by] = button.get_transformed_position();
            const [bw, bh] = button.get_transformed_size();
            if (x >= bx && x < bx + bw && y >= by && y < by + bh)
                return Clutter.EVENT_PROPAGATE;
        }
        return this._onPress(event);
    }

    /**
     * The Shell's window menu for this window, at the pointer. The Shell
     * builds the same menu for a GTK headerbar's right click: the Frame
     * (mutter) asks the compositor for `show-window-menu`, and the Shell's
     * `WindowMenuManager` owns the popup, its grab and its item states. The
     * zero-sized rectangle is the anchor Mutter hands the Shell for a
     * client-requested menu, so the popup opens under the pointer.
     */
    _showWindowMenu(event) {
        if (this._isDestroyed() || !this._win)
            return;
        try {
            this._win.activate(global.get_current_time());
        } catch (_e) {
            // A closing window can refuse the activation.
        }
        const [x, y] = event.get_coords();
        const rect = new Mtk.Rectangle({x: Math.round(x), y: Math.round(y),
            width: 0, height: 0});
        try {
            global.window_manager.emit('show-window-menu', this._win,
                Meta.WindowMenuType.WM, rect);
        } catch (e) {
            debugLog(`[window-tweaks] menu failed: ${e}`);
            return;
        }
        debugLog(`[window-tweaks] menu ${this._win.get_id()} ` +
            `x=${rect.x} y=${rect.y}`);
    }

    _onPress(event) {
        if (this._isDestroyed() || event.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        const time = event.get_time();
        if (this._lastPress &&
            time - this._lastPress.time < DOUBLE_CLICK_MS &&
            Math.abs(x - this._lastPress.x) < CLICK_DISTANCE &&
            Math.abs(y - this._lastPress.y) < CLICK_DISTANCE) {
            this._lastPress = null;
            this.toggleMaximize();
            return Clutter.EVENT_STOP;
        }
        this._lastPress = {time, x, y};

        try {
            this._win.activate(global.get_current_time());
            this._startDrag(event);
        } catch (e) {
            debugLog(`[window-tweaks] drag failed: ${e}`);
        }
        return Clutter.EVENT_STOP;
    }

    // A Mutter move grab anchors the pointer inside the client's frame, and
    // the titlebar is outside that rectangle; the first motion would pull the
    // content top to the pointer. Move the window ourselves instead, keeping
    // the pointer where it was grabbed.
    _startDrag(event) {
        const [x, y] = event.get_coords();
        const rect = this._win.get_frame_rect();
        const view = this._getView();
        const dragBox = view?.dragBox;
        const compact = this._isCompactMode();
        const immersive = this._isTitlebarOverlayActive();
        const overlay = this._isOverlay();
        const barTop = overlay || compact || immersive
            ? rect.y : rect.y - this._getHeight();
        this._drag = {x, y, winX: rect.x, winY: rect.y, winW: rect.width,
            overlay,
            immersive,
            compact,
            quarterTiled: this._isQuarterTiled(),
            barLocalY: y - barTop};
        if (!this._preview && view) {
            this._preview = view.createSnapPreview();
            Main.uiGroup.add_child(this._preview);
            this._applyPreviewAccent();
        }
        try {
            this._grab = dragBox ? global.stage.grab(dragBox) : null;
        } catch (_e) {
            this._grab = null;
        }
        if (!this._grab) {
            // Last resort: let Mutter move the window, accepting the offset.
            let sprite = null;
            try {
                const backend = global.stage.get_context().get_backend();
                sprite = backend.get_sprite(global.stage, event);
            } catch (_e) {
                // null sprite
            }
            this._win.begin_grab_op(Meta.GrabOp.MOVING, sprite,
                event.get_time(), null);
            return;
        }
        this._motionId = dragBox.connect('motion-event',
            (_actor, motion) => this._onMotion(motion));
        this._releaseId = dragBox.connect('button-release-event',
            () => this.endDrag());
    }

    _onMotion(event) {
        if (!this._drag || this._isDestroyed())
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        if (this._drag.quarterTiled && !this._restoreQuarterDrag(x, y))
            return Clutter.EVENT_STOP;
        let winX = Math.round(this._drag.winX + x - this._drag.x);
        let winY = Math.round(this._drag.winY + y - this._drag.y);

        // Keep the grab area reachable: at least 120 px of the window and its
        // top strip stay on the monitor under the pointer.
        const monitor = this._monitorAt(x, y) ?? this._monitor();
        const area = this._workArea(monitor);
        if (!area)
            return Clutter.EVENT_PROPAGATE;
        const height = this._getHeight();
        const keepVisible = Math.min(120, this._drag.winW);
        winX = Math.min(Math.max(winX, area.x - this._drag.winW + keepVisible),
            area.x + area.width - keepVisible);
        // The grabbed bar keeps its top edge in the work area. A reserved bar
        // sits above the client rect and a top-edge overlay bar over the
        // content, so the client clamp differs by the bar height. The compact
        // modes draw their bar over the content and keep the plain clamp.
        const barOffset = this._isCompactMode() ||
            this._drag.overlay || this._drag.immersive
            ? 0 : height;
        winY = Math.min(Math.max(winY, area.y + barOffset),
            area.y + area.height - height * 2);

        // Leaving the top edge: the bar has to move above the content. Move
        // the client down by the same amount in this motion, otherwise the bar
        // jumps up out from under the pointer and the client keeps no strip.
        if (this._drag.overlay && !this._isCompactMode() &&
            !this._win.is_maximized() && !this._win.is_fullscreen() &&
            winY >= area.y + height) {
            const oldY = winY;
            winY += height;
            this._drag.winY += height;
            this._drag.overlay = false;
            this._markReserved();
            debugLog(`[window-tweaks] reserve ${this._win.get_id()} ` +
                `y ${oldY} -> ${winY} drag`);
        }
        this._moveFrame(winX, winY);

        // Snapping a window that is fullscreen into its own rect would fight
        // the window rect every pointer motion, so it stays a plain move.
        this._snap = this._isWindowFullActive() ? null
            : this._snapTarget(x, y);
        if (this._snap) {
            this._preview.set_position(this._snap.rect.x, this._snap.rect.y);
            this._preview.set_size(this._snap.rect.width,
                this._snap.rect.height);
            this._preview.visible = true;
        } else {
            this._preview.visible = false;
        }
        return Clutter.EVENT_STOP;
    }

    /**
     * A quarter-tiled window has no Mutter tile flag to clear, so dragging its
     * titlebar restores the last normal size and keeps the pointer on the bar.
     * The restored window is moved under the pointer on the first motion.
     */
    _restoreQuarterDrag(x, y) {
        const drag = this._drag;
        const target = this._getRestoreRect();
        if (!target)
            return false;
        const area = this._workArea(this._monitorAt(x, y) ?? this._monitor());
        const height = this._getHeight();
        const width = Math.max(1, Math.round(target.width));
        const winHeight = Math.max(1, Math.round(target.height));
        const oldWidth = Math.max(1, drag.winW);
        const ratio = Math.min(Math.max((drag.x - drag.winX) / oldWidth, 0), 1);
        let winX = Math.round(x - ratio * width);
        const barTop = Math.round(y - drag.barLocalY);
        const noStrip = drag.compact || drag.immersive;
        let winY = noStrip ? barTop : barTop + height;
        if (area) {
            const keepVisible = Math.min(120, width);
            winX = Math.min(Math.max(winX, area.x - width + keepVisible),
                area.x + area.width - keepVisible);
            const minY = area.y + (noStrip ? 0 : height);
            winY = Math.min(Math.max(winY, minY),
                area.y + area.height - height * 2);
        }
        drag.quarterTiled = false;
        drag.x = x;
        drag.y = y;
        drag.winX = winX;
        drag.winY = winY;
        drag.winW = width;
        drag.overlay = false;
        if (!noStrip)
            this._markReserved();
        this._resizeFrame(winX, winY, width, winHeight);
        return true;
    }

    _snapTarget(x, y) {
        const monitor = this._monitorAt(x, y);
        if (monitor === null)
            return null;
        const area = this._workArea(monitor);
        if (!area)
            return null;
        const threshold = Math.round(SNAP_THRESHOLD * this._getScale());
        const nearLeft = x <= area.x + threshold;
        const nearRight = x >= area.x + area.width - threshold;
        const nearTop = y <= area.y + threshold;
        if (!nearLeft && !nearRight && !nearTop)
            return null;

        const halfWidth = Math.round(area.width / 2);
        const halfHeight = Math.round(area.height / 2);
        if (nearTop && !nearLeft && !nearRight)
            return {kind: 'maximize', rect: area};
        if (nearTop && nearLeft)
            return {kind: 'top-left', rect: {x: area.x, y: area.y,
                width: halfWidth, height: halfHeight}};
        if (nearTop && nearRight)
            return {kind: 'top-right', rect: {x: area.x + halfWidth, y: area.y,
                width: halfWidth, height: halfHeight}};
        if (nearLeft)
            return {kind: 'left', rect: {x: area.x, y: area.y,
                width: halfWidth, height: area.height}};
        return {kind: 'right', rect: {x: area.x + halfWidth, y: area.y,
            width: halfWidth, height: area.height}};
    }

    /** Finish the current drag, applying a pending snap and releasing input. */
    endDrag() {
        if (this._snap) {
            const {kind, rect} = this._snap;
            if (kind === 'maximize') {
                this._win.maximize();
            } else {
                this._resizeFrame(rect.x, rect.y, rect.width, rect.height);
            }
            debugLog(`[window-tweaks] snap ${kind} ` +
                `${rect.x},${rect.y} ${rect.width}x${rect.height}`);
            this._snap = null;
        }
        if (this._preview)
            this._preview.visible = false;
        const dragBox = this._getView()?.dragBox;
        if (this._motionId) {
            dragBox?.disconnect(this._motionId);
            this._motionId = 0;
        }
        if (this._releaseId) {
            dragBox?.disconnect(this._releaseId);
            this._releaseId = 0;
        }
        this._grab?.dismiss();
        this._grab = null;
        this._drag = null;
    }

    toggleMaximize() {
        // A fullscreen window cannot be maximized; window mode is the way to
        // size it, so a double click leaves it alone until it is unfullscreened.
        if (this._isWindowFullActive())
            return;
        if (this._win.is_maximized())
            this._win.unmaximize();
        else
            this._win.maximize();
    }

    /** Release input and destroy the snap preview actor. */
    destroy() {
        this.endDrag();
        if (this._preview) {
            this._preview.destroy();
            this._preview = null;
        }
        this._snap = null;
        this._lastPress = null;
    }
}
