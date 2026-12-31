// Titlebar drag, snapping, double-click and the window menu for one frame.
//
// The controller owns the press/drag grab state machine, the snap preview
// and the Shell's window menu request. Frame supplies the live window state,
// layout callbacks and work-area helpers; the controller never touches the
// frame's layout or actor tree directly.

import {debugLog} from '../infra/log.js';
import {VirtualKeyboard} from '../compat/keyboard.js';
import {beginGrabOp} from '../compat/shell.js';
import {
    isWindowMaximized,
    maximizeWindow,
    unmaximizeWindow,
} from '../compat/window.js';
import {computeTileTarget} from '../core/tileGeometry.js';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const CLICK_DISTANCE = 12;
const DOUBLE_CLICK_MS = 300;
// A press on the compact border's three-dot handle opens the window-actions
// popup on release when the pointer did not move beyond this slop; moving
// past it remains a regular titlebar drag.
const CLICK_SLOP = 4;
// Generous horizontal hit area around the centred three dots.
const DOTS_HIT_HALF_WIDTH = 24;
// Managed frames keep their own grab for every drag; Mutter handoff remains
// available only for CSD frames outside the tile system.
const HANDOFF_DISTANCE = 4;
const SNAP_THRESHOLD = 16;

export class DragController {
    /**
     * @param {object} options
     * @param {Meta.Window} options.win the decorated window
     * @param {() => object} options.getView live FrameView getter
     * @param {() => boolean} options.isDestroyed whether the frame is gone
     * @param {() => boolean} options.isWindowFullActive fullscreen-to-window
     * @param {() => boolean} options.isCompactMode compact strip mode
     * @param {() => boolean} options.isBorderMode compact border strip mode
     * @param {() => void} [options.onCompactMenu] compact dots click hook
     * @param {() => boolean} options.isOverlay overlay geometry flag
     * @param {() => boolean} options.isTitlebarOverlayActive overlay titlebar
     * @param {() => boolean} [options.isTiledTitlebarOverride] tiled hover bar
     * @param {() => number} options.getScale monitor scale getter
     * @param {() => number} options.getHeight titlebar height getter
     * @param {(x: number, y: number) => number} options.monitorAt monitor at
     * @param {() => number} options.monitor clamped window monitor
     * @param {(monitor: number) => ?object} options.workArea work area
     * @param {(x: number, y: number) => void} options.moveFrame move hook
     * @param {() => void} options.markReserved mark the strip reserved
     * @param {() => ?object} options.getTileController tile controller getter
     * @param {VirtualKeyboard} [options.keyboard] shared shortcut injector
     */
    constructor(options = {}) {
        this._win = options.win;
        this._getView = options.getView ?? (() => null);
        this._isDestroyed = options.isDestroyed ?? (() => false);
        this._isWindowFullActive =
            options.isWindowFullActive ?? (() => false);
        this._isCompactMode = options.isCompactMode ?? (() => false);
        this._isBorderMode = options.isBorderMode ?? (() => false);
        this._onCompactMenu = options.onCompactMenu ?? null;
        this._isOverlay = options.isOverlay ?? (() => false);
        this._isTitlebarOverlayActive =
            options.isTitlebarOverlayActive ?? (() => false);
        this._isTiledTitlebarOverride =
            options.isTiledTitlebarOverride ?? (() => false);
        this._getScale = options.getScale ?? (() => 1);
        this._getHeight = options.getHeight ?? (() => 0);
        this._monitorAt = options.monitorAt ?? (() => null);
        this._monitor = options.monitor ?? (() => -1);
        this._workArea = options.workArea ?? (() => null);
        this._moveFrame = options.moveFrame ?? (() => {});
        this._markReserved = options.markReserved ?? (() => {});
        this._getTileController = options.getTileController ?? (() => null);
        this._ownsKeyboard = !options.keyboard;
        this._keyboard = options.keyboard ?? new VirtualKeyboard();
        this._lastPress = null;
        this._drag = null;
        this._dragActor = null;
        this._captureActor = null;
        this._grab = null;
        this._motionId = 0;
        this._releaseId = 0;
        this._snap = null;
        this._preview = null;
        this._tileSourceId = 0;
        this._tileSides = {left: false, right: false};
    }

    _tileController() {
        return this._getTileController?.() ?? null;
    }

    _isTileManaged() {
        return Boolean(this._tileController()?.managed);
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
        const titlebarVisible = Boolean(view?.titlebar?.visible);
        for (const button of view?.buttons?.values() ?? []) {
            if (!titlebarVisible || !button.visible)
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
            this._startDrag(event, this._isDotsHandle(x, y));
        } catch (e) {
            debugLog(`[window-tweaks] drag failed: ${e}`);
        }
        return Clutter.EVENT_STOP;
    }

    // Managed frames keep the extension-owned grab; only CSD frames fall
    // back to Mutter's move grab.
    _startDrag(event, dots = false) {
        const [x, y] = event.get_coords();
        const view = this._getView();
        const dragActor = this._ensureCaptureActor();
        let grab = null;
        if (dragActor) {
            const {width, height} = global.stage;
            dragActor.set_position(0, 0);
            dragActor.set_size(Math.max(1, width), Math.max(1, height));
            dragActor.visible = true;
        }
        try {
            grab = dragActor ? global.stage.grab(dragActor) : null;
        } catch (_e) {
            grab = null;
        }
        if (!grab) {
            if (dragActor)
                dragActor.visible = false;
            debugLog(`[window-tweaks] drag grab failed ` +
                `${this._win.get_id()}`);
            return;
        }
        const rect = this._win.get_frame_rect();
        const controller = this._tileController();
        const managed = Boolean(controller?.managed);
        this._grab = grab;
        this._drag = {
            x, y,
            winX: rect.x,
            winY: rect.y,
            winW: rect.width,
            dots,
            // A dots press waits for motion past the click slop before it
            // becomes a drag; other titlebar presses drag immediately.
            dragging: !dots,
            overlay: this._isOverlay(),
            immersive: this._isTitlebarOverlayActive(),
            reserved: !this._isCompactMode() && !this._isOverlay() &&
                !this._isTitlebarOverlayActive() &&
                !this._isTiledTitlebarOverride(),
            tileBreak: managed && controller.state !== 'none',
        };
        this._dragActor = dragActor;
        if (!this._preview && view) {
            this._preview = view.createSnapPreview();
            Main.uiGroup.add_child(this._preview);
        }
        if (managed) {
            this._tileSides = {
                left: controller.canTile('left'),
                right: controller.canTile('right'),
            };
        } else {
            // CSD frames outside the tile system keep Mutter's shortcut path.
            const keyboardReady = Boolean(this._keyboard.prepare());
            this._tileSides = {
                left: keyboardReady &&
                    this._keyboard.canTrigger('toggle-tiled-left'),
                right: keyboardReady &&
                    this._keyboard.canTrigger('toggle-tiled-right'),
            };
        }
        this._motionId = dragActor.connect('motion-event',
            (_actor, motion) => this._onMotion(motion));
        this._releaseId = dragActor.connect('button-release-event',
            () => this.endDrag());
    }

    /**
     * The input grab lives in the UI group rather than the titlebar so it
     * spans every stage view; a titlebar child inside the client actor only
     * receives pointer events while the pointer stays in that monitor view.
     */
    _ensureCaptureActor() {
        if (this._captureActor && !this._captureActor.is_destroyed?.())
            return this._captureActor;
        if (!Main.uiGroup || this._isDestroyed())
            return null;
        try {
            this._captureActor = new St.Widget({
                reactive: true,
                visible: false,
                opacity: 0,
            });
            Main.uiGroup.add_child(this._captureActor);
        } catch (_e) {
            this._captureActor = null;
        }
        return this._captureActor;
    }

    /**
     * Hand a CSD frame's titlebar drag to Mutter's own move grab. Managed
     * frames never take this path.
     */
    _tryNativeMove(event, x, y, dx, dy) {
        const drag = this._drag;
        if (this._isTileManaged() || !drag || drag.reserved ||
            this._isWindowFullActive())
            return false;
        if (Math.abs(dx) < HANDOFF_DISTANCE && Math.abs(dy) < HANDOFF_DISTANCE)
            return false;
        this._moveFrame(Math.round(drag.winX + dx),
            Math.round(drag.winY + dy));
        const moved = this._win.get_frame_rect();
        const target = {x, y};
        // A tiny pre-handoff motion near an edge may have armed a snap; the
        // floating-mode handoff to Mutter supersedes it.
        this._snap = null;
        if (this._preview)
            this._preview.visible = false;
        // Drop our own grab before Mutter starts its move grab: dismissing it
        // afterwards can replay the initiating motion with the old pointer
        // coordinates on older Mutter releases.
        this.endDrag();
        let started = false;
        try {
            started = beginGrabOp(this._win, Meta.GrabOp.MOVING, event, target);
        } catch (e) {
            debugLog(`[window-tweaks] native move failed: ${e}`);
        }
        if (started) {
            debugLog(`[window-tweaks] handoff ${this._win.get_id()} ` +
                `${moved.x},${moved.y}`);
        } else {
            debugLog(`[window-tweaks] native move refused ` +
                `${this._win.get_id()}`);
        }
        return true;
    }

    _onMotion(event) {
        if (!this._drag || this._isDestroyed())
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        const dx = x - this._drag.x;
        const dy = y - this._drag.y;
        if (!this._drag.dragging) {
            if (Math.abs(dx) < CLICK_SLOP && Math.abs(dy) < CLICK_SLOP)
                return Clutter.EVENT_STOP;
            this._drag.dragging = true;
        }
        if (this._drag.tileBreak) {
            if (Math.abs(dx) < CLICK_SLOP && Math.abs(dy) < CLICK_SLOP)
                return Clutter.EVENT_STOP;
            const restored = this._tileController()?.breakForDrag({
                x: this._drag.x,
                y: this._drag.y,
                dx,
                dy,
            }) ?? null;
            this._drag.tileBreak = false;
            if (restored) {
                // Use the controller's clamped restore rect. Mutter may not
                // have committed the move yet, so `get_frame_rect()` here can
                // still report the old tiled origin.
                this._drag.winX = restored.x;
                this._drag.winY = restored.y;
                this._drag.winW = restored.width;
            }
        }
        if (this._tryNativeMove(event, x, y, dx, dy))
            return Clutter.EVENT_STOP;
        let winX = Math.round(this._drag.winX + dx);
        let winY = Math.round(this._drag.winY + dy);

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
            this._isTiledTitlebarOverride() ||
            this._drag.overlay || this._drag.immersive
            ? 0 : height;
        winY = Math.min(Math.max(winY, area.y + barOffset),
            area.y + area.height - height * 2);

        // Leaving the top edge: the bar has to move above the content. Move
        // the client down by the same amount in this motion, otherwise the bar
        // jumps up out from under the pointer and the client keeps no strip.
        if (this._drag.overlay && !this._isCompactMode() &&
            !isWindowMaximized(this._win) && !this._win.is_fullscreen() &&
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

        this._snap = this._isWindowFullActive() ? null
            : this._snapTarget(x, y);
        if (this._preview) {
            if (this._snap) {
                this._preview.set_position(this._snap.rect.x,
                    this._snap.rect.y);
                this._preview.set_size(this._snap.rect.width,
                    this._snap.rect.height);
                this._preview.visible = true;
            } else {
                this._preview.visible = false;
            }
        }
        return Clutter.EVENT_STOP;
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

        if (nearTop) {
            const controller = this._tileController();
            if (controller?.managed && !controller.canMaximize())
                return null;
            return {kind: 'maximize',
                rect: computeTileTarget('maximized', area)};
        }
        const kind = nearLeft ? 'left' : nearRight ? 'right' : null;
        if (!kind || !this._tileSides[kind])
            return null;
        return {kind, rect: computeTileTarget(kind, area)};
    }

    /** Finish the current drag, applying a pending snap and releasing input. */
    endDrag() {
        const snap = this._snap;
        const clickDots = Boolean(!this._isDestroyed() &&
            this._drag?.dots && !this._drag.dragging);
        this._snap = null;
        if (this._preview)
            this._preview.visible = false;
        const dragActor = this._dragActor;
        if (this._motionId) {
            dragActor?.disconnect(this._motionId);
            this._motionId = 0;
        }
        if (this._releaseId) {
            dragActor?.disconnect(this._releaseId);
            this._releaseId = 0;
        }
        this._grab?.dismiss();
        this._grab = null;
        this._drag = null;
        this._dragActor = null;
        if (this._captureActor)
            this._captureActor.visible = false;
        if (snap)
            this._applySnap(snap);
        else if (clickDots)
            this._onCompactMenu?.();
    }

    _applySnap({kind, rect}) {
        if (this._isDestroyed())
            return;
        const controller = this._tileController();
        const target = `${rect.x},${rect.y} ${rect.width}x${rect.height}`;
        if (controller?.managed) {
            controller.setState(kind === 'maximize' ? 'maximized' : kind);
            debugLog(`[window-tweaks] snap ${kind} ${target}`);
            return;
        }
        if (kind === 'maximize') {
            maximizeWindow(this._win);
            debugLog(`[window-tweaks] snap maximize ${target}`);
        } else if (kind === 'left' || kind === 'right') {
            this._scheduleTileSnap(kind, rect);
        }
    }

    // Leave tiling to Mutter: after our grab is gone, replay its
    // toggle-tiled shortcut through the virtual keyboard so the keybinding
    // handler owns the tile mode, constraints and saved rectangle.
    _scheduleTileSnap(kind, rect, action = 'snap') {
        const name = kind === 'left'
            ? 'toggle-tiled-left' : 'toggle-tiled-right';
        this._cancelTileSnap();
        this._tileSourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._tileSourceId = 0;
            if (this._isDestroyed())
                return GLib.SOURCE_REMOVE;
            try {
                this._win.activate(global.get_current_time());
            } catch (_e) {
                // A closing window can refuse the activation.
            }
            let triggered = false;
            if (global.display.focus_window === this._win)
                triggered = this._keyboard.trigger(name);
            const target = rect
                ? ` ${rect.x},${rect.y} ${rect.width}x${rect.height}` : '';
            debugLog(`[window-tweaks] ${action} ${kind}${target}` +
                (triggered ? ' keybinding' : ' keybinding failed'));
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelTileSnap() {
        if (!this._tileSourceId)
            return;
        GLib.source_remove(this._tileSourceId);
        this._tileSourceId = 0;
    }

    toggleMaximize() {
        const controller = this._tileController();
        if (controller?.managed) {
            controller.toggleMaximize();
            return;
        }
        // A fullscreen window cannot be maximized; window mode is the way to
        // size it, so a double click leaves it alone until it is unfullscreened.
        if (this._isWindowFullActive())
            return;
        if (isWindowMaximized(this._win))
            unmaximizeWindow(this._win);
        else
            maximizeWindow(this._win);
    }

    /** Whether a half-tile action is available for this window. */
    canTile(side) {
        if (this._isDestroyed() || !this._win ||
            (side !== 'left' && side !== 'right') ||
            this._isWindowFullActive() || this._win.is_fullscreen())
            return false;
        const controller = this._tileController();
        if (controller?.managed)
            return controller.canTile(side);
        const name = side === 'left'
            ? 'toggle-tiled-left' : 'toggle-tiled-right';
        return Boolean(this._keyboard?.canTrigger(name));
    }

    /** Toggle a screen half; managed frames update their owned tile state. */
    toggleTile(side) {
        const controller = this._tileController();
        if (controller?.managed) {
            // Leaving the current half must remain possible even when client
            // hints now reject entering a tile.
            if (controller.state !== side && !this.canTile(side))
                return false;
            return controller.toggle(side);
        }
        if (!this.canTile(side))
            return false;
        this._scheduleTileSnap(side, null, 'tile');
        return true;
    }

    /** Whether a bar press at stage coordinates hits the compact dots handle. */
    _isDotsHandle(x, y) {
        if (this._isDestroyed() || !this._isBorderMode() || !this._win)
            return false;
        const view = this._getView();
        if (!view?.dragDots?.visible || !view.titlebar?.visible)
            return false;
        let left = null;
        let top = null;
        let width = 0;
        let height = 0;
        try {
            const titlebar = view.titlebar;
            const [tx, ty] = titlebar.get_transformed_position();
            const [tw, th] = titlebar.get_transformed_size();
            if (tw > 0 && th > 0) {
                left = tx;
                top = ty;
                width = tw;
                height = th;
            }
        } catch (_e) {
            // Fall back to the geometric strip rect below.
        }
        if (left === null) {
            const rect = this._win.get_frame_rect();
            height = this._getHeight();
            width = rect.width;
            left = rect.x;
            top = rect.y - height;
        }
        if (!(height > 0) || !(width > 0))
            return false;
        if (y < top || y >= top + height)
            return false;
        const half = Math.min(width / 2,
            DOTS_HIT_HALF_WIDTH * (height / 16));
        const center = left + width / 2;
        return x >= center - half && x <= center + half;
    }

    /** Release input and destroy the snap preview actor. */
    destroy() {
        this._cancelTileSnap();
        this._snap = null;
        this.endDrag();
        if (this._preview) {
            this._preview.destroy();
            this._preview = null;
        }
        if (this._captureActor) {
            this._captureActor.destroy();
            this._captureActor = null;
        }
        if (this._ownsKeyboard)
            this._keyboard?.destroy();
        this._keyboard = null;
        this._lastPress = null;
        this._onCompactMenu = null;
    }
}
