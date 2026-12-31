// Window/frame state synchronization for one Frame.
//
// FrameSyncPass owns the steady-state sync signature, visibility cache and
// overlay-titlebar state. It reads window, overview and geometry state, then
// applies visibility, square/tile style, resize handles and hover polling to
// the frame's actors through the public Frame facade.

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {debugLog} from '../infra/log.js';
import {isWindowMaximized} from '../compat/window.js';
import {damageActor} from '../chrome/redraw.js';
import {snapshotEquals} from '../core/stateKey.js';

export class FrameSyncPass {
    constructor(frame) {
        this._frame = frame;
        this._syncInput = null;
        this._inputScratch = [];
        this._overlayTitlebar = false;
        this._visible = false;
        this._overviewActive = false;
    }

    reset() {
        this._syncInput = null;
    }

    /** Whether the frame is logically shown on the active desktop view. */
    get visible() {
        return this._visible;
    }

    sync() {
        const frame = this._frame;
        if (frame.destroyed || frame.closing)
            return;
        const view = frame.view;
        if (!view)
            return;
        if (frame.dormant) {
            if (view.actor) {
                damageActor(view.actor);
                view.actor.visible = false;
                frame.clientActor?.invalidate_paint_volume?.();
            }
            frame.surface.setChromeVisible(false);
            if (view.resizeLayer)
                view.resizeLayer.visible = false;
            frame.syncInputShape();
            this._visible = false;
            return;
        }
        frame.geometry.withCache(() => {
            const input = this._fillInputSnapshot(this._inputScratch, view);
            if (this._syncInput &&
                snapshotEquals(input, this._syncInput) &&
                frame.layoutPass.hasLayout) {
                return;
            }
            this._syncState(view);
            this._fillInputSnapshot(input, view);
            const previous = this._syncInput;
            this._syncInput = input;
            this._inputScratch = previous ?? [];
        });
    }

    /**
     * Every input _syncState() and the layout it may run depend on. A steady
     * frame keeps the same snapshot, so sync() skips the whole pass instead
     * of re-reading window state, rebuilding styles or re-running a layout.
     */
    _fillInputSnapshot(out, view) {
        const frame = this._frame;
        const win = frame.win;
        const geometry = frame.geometry;
        const r = geometry.frameRect();
        const width = Math.max(1, r.width);
        const height = Math.max(1, r.height);
        const buffer = geometry.bufferRect();
        const decision = geometry.decision();
        const onScreen = Boolean(frame.clientActor?.visible);
        const visible = !win.minimized &&
            (!win.is_fullscreen() || frame.fullscreen.enabled) &&
            !Main.overview.visible && onScreen;
        const focusWindow = win === global.display.focus_window;
        const tileTarget = frame.tileTarget;
        out.length = 0;
        out.push(
            frame.layoutPass.inputSignature({rect: r, width, height, buffer,
                decision}),
            frame.chromeOnly ? 1 : 0,
            frame.chromeActive ? 1 : 0,
            this._visible ? 1 : 0,
            visible ? 1 : 0,
            onScreen ? 1 : 0,
            Main.overview.visible ? 1 : 0,
            Main.overview.closing ? 1 : 0,
            win.minimized ? 1 : 0,
            isWindowMaximized(win) ? 1 : 0,
            win.is_fullscreen() ? 1 : 0,
            win.maximized_horizontally ? 1 : 0,
            win.maximized_vertically ? 1 : 0,
            frame.fullscreen.enabled ? 1 : 0,
            win.appears_focused ? 1 : 0,
            focusWindow ? 1 : 0,
            this._overlayTitlebar ? 1 : 0,
            frame.square ? 1 : 0,
            frame.reserved ? 1 : 0,
            frame.overlay ? 1 : 0,
            frame.mutterMove ? 1 : 0,
            view.actor?.visible ? 1 : 0,
            view.chrome?.active ? 1 : 0,
            view.resizeLayer?.visible ? 1 : 0,
            frame.autoColors ? 1 : 0,
            frame.showIcon ? 1 : 0,
            frame.showTitle ? 1 : 0,
            frame.baseHeight,
            frame.appearance.settingsRadius,
            ...frame.appearance.radii,
            frame.decorationLayout,
            frame.mode?.id ?? '',
            decision.square ? 1 : 0,
            decision.overlayMode ? 1 : 0,
            decision.titlebarOverlayActive ? 1 : 0,
            decision.titlebarHidden ? 1 : 0,
            frame.maximizedTitlebarMode,
            decision.maximizedTitlebarMode,
            decision.normalTitlebarBehavior,
            decision.tiledTitlebarBehavior,
            decision.tiledTitlebarOverride ? 1 : 0,
            decision.reserveStripForTiled ? 1 : 0,
            decision.tiledTitlebarOpen ? 1 : 0,
            decision.tiledTitlebarClosing ? 1 : 0,
            decision.halfAnchor ?? '',
            decision.tileState,
            frame.tileState,
            tileTarget?.x ?? null,
            tileTarget?.y ?? null,
            tileTarget?.width ?? null,
            tileTarget?.height ?? null,
            frame.maximized ? 1 : 0,
        );
        return out;
    }

    _syncState(view) {
        const frame = this._frame;
        const geometry = frame.geometry;
        const appearance = frame.appearance;
        const hover = frame.hoverController;
        // A CSD mode frame is dormant until its menu entry turns the mode
        // on: no actor, no effects, no geometry.
        if (frame.chromeOnly && !frame.chromeActive) {
            if (view.actor) {
                damageActor(view.actor);
                view.actor.visible = false;
                frame.clientActor?.invalidate_paint_volume?.();
            }
            frame.surface.setChromeVisible(false);
            if (view.resizeLayer)
                view.resizeLayer.visible = false;
            frame.syncInputShape();
            this._visible = false;
            hover.closeModeImmediate();
            hover.closeOverlayBar(true);
            return;
        }
        const overlayTitlebar = geometry.titlebarOverlayActive();
        if (overlayTitlebar !== this._overlayTitlebar) {
            this._overlayTitlebar = overlayTitlebar;
            hover.closeOverlayBar(true);
            hover.closeModeImmediate();
            appearance.invalidateTitlebar();
            appearance.invalidateShadow();
            appearance.applyTitlebar();
            appearance.applyFrame();
            frame.restack();
        }
        const win = frame.win;
        // Do not call showing_on_its_workspace(): Mutter asserts when the
        // window is being unmanaged and its workspace list is already gone.
        // The client actor is hidden for windows on other workspaces, which
        // is the same signal without touching that state.
        const onScreen = frame.clientActor && frame.clientActor.visible;
        const overviewVisible = Boolean(Main.overview.visible);
        const overviewActive = overviewVisible ||
            Boolean(Main.overview.closing);
        const overviewClosed = this._overviewActive && !overviewActive;
        this._overviewActive = overviewActive;
        // A maximized window keeps an overlay strip; the titlebar is never
        // moved into the top panel. The embedded frame child stays visible
        // for window-actor clones while overview or another workspace hides
        // the actual window actor; the parent actor and window_group own
        // desktop visibility.
        const windowVisible = !win.minimized &&
            (!win.is_fullscreen() || frame.fullscreen.enabled);
        const visible = windowVisible && !overviewVisible && onScreen;
        const decision = geometry.currentDecision();
        if (decision.tiledTitlebarOverride) {
            hover.closeModeImmediate();
            hover.closeOverlayBar(true);
        } else if (hover.hasTiledTitlebarTransition()) {
            hover.resetTiledTitlebar();
        }
        // The compact titlebar modes (reserved border and overlay compact)
        // own the three-dot popup and its native-fullscreen escape pill.
        const borderMode = geometry.currentDecision().borderMode;
        const fullscreenHandle = !visible && win.is_fullscreen() &&
            !win.minimized && !frame.windowFullActive &&
            borderMode && onScreen && !overviewVisible;
        // The compact popup belongs to the visible border strip or its
        // fullscreen handle; hide it when neither owns the window.
        if ((!visible && !fullscreenHandle) ||
            (!fullscreenHandle && geometry.titlebarHidden()) ||
            !borderMode)
            frame.closeCompactPopup();
        frame.syncFullscreenHandle(fullscreenHandle,
            fullscreenHandle ? geometry.monitorRect() : null, frame.scale);
        // Hidden, minimized and workspace-offscreen windows, and the stale
        // overview buffers once the overview closes, keep only the buffer
        // still needed for display.
        frame.surface.syncBuffers({
            overviewActive,
            overviewClosed,
            visible,
            minimized: win.minimized,
        });
        if (!visible) {
            hover.closeModeImmediate();
            hover.closeOverlayBar(true);
            hover.resetTiledTitlebar();
        }
        const visibilityChanged = visible !== this._visible;
        if (visibilityChanged && !visible)
            damageActor(view.actor);
        if (visibilityChanged) {
            debugLog(`[window-tweaks] state ${frame.win.get_id()} ` +
                `visible=${visible} overview=${Main.overview.visible} ` +
                `actor=${onScreen} ` +
                `max=${frame.maximized} full=${win.is_fullscreen()} ` +
                `min=${win.minimized}`);
        }
        this._visible = visible;
        if (view.actor.visible !== windowVisible) {
            view.actor.visible = windowVisible;
            frame.clientActor?.invalidate_paint_volume?.();
        }
        frame.syncSamplerDamage();
        if (!visible)
            frame.sampler.suspend();
        frame.surface.setChromeVisible(visible &&
            Boolean(view.chrome?.active));
        if (visibilityChanged && !Main.overview.visible)
            frame.restack();
        if (view.maximizeButton) {
            view.maximizeButton.setFallbackIcon(frame.maximizeIcon);
            view.maximizeButton.setMaximized(frame.maximized);
            view.maximizeButton.accessible_name =
                frame.maximized ? 'Restore' : 'Maximize';
        }
        // Extension tiles and fullscreen windows are square and drop the
        // content effect; the frame style follows the change in one pass.
        const square = geometry.squareState();
        const squareChanged = frame.setSquare(square);
        if (geometry.titlebarHidden()) {
            hover.closeModeImmediate();
            hover.closeOverlayBar(true);
            hover.resetTiledTitlebar();
        }
        frame.requestLayout();
        frame.syncReserved();
        if (squareChanged) {
            if (!Main.overview.visible)
                frame.restack();
            appearance.invalidateTitlebar();
            appearance.applyTitlebar();
            appearance.invalidateShadow();
            appearance.applyFrame();
        }
        if (view.resizeLayer) {
            // Fullscreen normally has no chrome to resize; window-fullscreen
            // keeps edge strips usable. Extension tiles hide every handle.
            const resizeVisible = visible &&
                win === global.display.focus_window &&
                frame.tileState === 'none' &&
                (frame.windowFullActive ||
                    (!isWindowMaximized(win) && !win.is_fullscreen())) &&
                !Main.overview.visible;
            view.resizeLayer.visible = resizeVisible;
        }
        frame.syncInputShape();
        if (visible)
            frame.sampler.ensureSample();
        frame.syncHoverPolling();
    }
}
