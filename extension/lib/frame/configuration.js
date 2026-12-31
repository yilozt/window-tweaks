// Configuration, chrome-mode and colour-sampling transitions for one Frame.
//
// FrameConfiguration applies settings/style inputs in one pass and switches
// chrome modes without leaving partial height, reserve or style updates in
// Frame. The frame facade supplies current state and collaborator accessors.

import {debugLog} from '../infra/log.js';
import {getMode, normalizeChromeMode, normalizeMaximizedTitlebarMode}
    from '../modes/registry.js';

export class FrameConfiguration {
    constructor(frame) {
        this._frame = frame;
    }

    /**
     * Update the logical titlebar height and move a reserved strip by the
     * delta. Returns whether the height changed; the caller decides whether
     * to relayout as part of a wider update.
     */
    applyHeightChange(height) {
        const frame = this._frame;
        if (height === undefined || height === frame.baseHeight)
            return false;
        const newHeight = Math.round(frame.logicalBarHeight(height));
        const delta = newHeight - frame.height;
        debugLog(`[window-tweaks] height ${frame.win.get_id()} ` +
            `${frame.baseHeight} -> ${height} delta=${delta}`);
        frame.baseHeight = height;
        frame.height = newHeight;
        frame.geometry.invalidateDecision();
        if (frame.tileState !== 'none') {
            if (frame.mode?.reserveStrip) {
                if (frame.reserved)
                    frame.tileController?.adjustFloatingRectY(delta);
                frame.reserved = true;
            }
            frame.syncTileGeometry();
        } else if (frame.geometry.barAbove() &&
            !frame.geometry.squareState() && delta !== 0) {
            const r = frame.geometry.frameRect();
            // A drag keeps its grab point on the bar, so its baseline moves
            // with the strip as well.
            frame.dragController.adjustWinY(delta);
            frame.moveFrame(r.x, r.y + delta);
        }
        frame.appearance.invalidateTitlebar();
        frame.layoutPass.invalidate();
        return true;
    }

    /** Store the show-icon/show-title switches for the bar content. */
    updateBarContentSettings({showIcon, showTitle} = {}) {
        const frame = this._frame;
        let changed = false;
        if (showIcon !== undefined && showIcon !== frame.showIcon) {
            frame.showIcon = showIcon;
            changed = true;
        }
        if (showTitle !== undefined && showTitle !== frame.showTitle) {
            frame.showTitle = showTitle;
            changed = true;
        }
        return changed;
    }

    /** Refresh the visible bar after a show-icon/show-title change. */
    syncBarContentChange(changed) {
        if (!changed)
            return false;
        const frame = this._frame;
        frame.titlebar.syncBarContent();
        frame.layoutPass.invalidate();
        return true;
    }

    /**
     * Apply a stylesheet reload (base/user style, system shadow palette and
     * radius/height) in one pass. Storing every input first avoids the
     * repeated style parse, stylist pass and layout that separate setter calls
     * would run on each open frame.
     */
    applyStyleUpdate({systemStyle, baseStyle, userStyle, settings = {}} = {}) {
        const frame = this._frame;
        if (frame.destroyed)
            return;
        const {height, radius, radiusOverride, cornerStyle, showIcon,
            showTitle} = settings;
        const styleDirty = frame.appearance.applyStyleUpdateInputs({
            systemStyle, baseStyle, userStyle, radius, radiusOverride,
            cornerStyle,
        });
        const barContentChanged =
            this.updateBarContentSettings({showIcon, showTitle});
        const heightChanged = this.applyHeightChange(height);
        this.syncBarContentChange(barContentChanged);
        if (styleDirty)
            frame.appearance.applyUserStyleNow();
        else if (barContentChanged || heightChanged)
            frame.requestLayout();
    }

    setSettings({height, radius, radiusOverride, cornerStyle, showIcon,
        showTitle, chromeMode, autoColors, autoHide,
        maximizedTitlebarMode}) {
        const frame = this._frame;
        if (frame.destroyed)
            return;
        let maximizedTitlebarChanged = false;
        if (maximizedTitlebarMode !== undefined) {
            const next = normalizeMaximizedTitlebarMode(maximizedTitlebarMode);
            if (next !== frame.maximizedTitlebarMode) {
                frame.maximizedTitlebarMode = next;
                maximizedTitlebarChanged = true;
            }
        }
        let autoHideChanged = false;
        if (autoHide !== undefined && Boolean(autoHide) !== frame.autoHide) {
            frame.autoHide = Boolean(autoHide);
            autoHideChanged = true;
        }
        if (chromeMode !== undefined && chromeMode !== frame.chromeMode)
            this.setChromeMode(chromeMode);
        if (autoColors !== undefined && autoColors !== frame.autoColors)
            this.setAutoColors(autoColors);
        const appearance = frame.appearance;
        const currentRadius = appearance.settingsRadius;
        const currentOverride = appearance.radiusOverride;
        const nextOverride = radiusOverride === undefined
            ? currentOverride : Boolean(radiusOverride);
        let appearanceDirty = false;
        if ((radius !== undefined && radius !== currentRadius) ||
            nextOverride !== currentOverride) {
            appearance.setRadiusSettings(radius ?? currentRadius, nextOverride);
            appearanceDirty = true;
        }
        if (cornerStyle !== undefined &&
            appearance.setCornerStyle(cornerStyle))
            appearanceDirty = true;
        if (appearanceDirty)
            appearance.applyUserStyle(appearance.userStyle);
        const barContentChanged =
            this.updateBarContentSettings({showIcon, showTitle});
        if (this.syncBarContentChange(barContentChanged))
            frame.requestLayout();
        if (this.applyHeightChange(height))
            frame.requestLayout();
        if (autoHideChanged) {
            frame.requestLayout();
            frame.syncHoverPolling();
        }
        if (maximizedTitlebarChanged) {
            frame.hoverController.resetTiledTitlebar();
            frame.geometry.invalidateDecision();
            frame.layoutPass.invalidate();
            frame.sync();
            frame.requestLayout();
            frame.syncHoverPolling();
        }
    }

    /**
     * Switch the chrome mode live. Sliding and capsule give the reserved
     * strip back to the client; compact border reserves a slim strip and
     * always reserves the full height. A tiled frame recomputes its client
     * rect for the new mode after the switch.
     */
    setChromeMode(mode) {
        const frame = this._frame;
        const next = normalizeChromeMode(mode);
        if (next === frame.chromeMode)
            return;
        // A drag or snap owning the hidden titlebar must not outlive the mode.
        frame.dragController.endDrag();
        frame.closeCompactPopup();
        frame.resizeController.endWindowResize();
        frame.hoverController.closeOverlayBar(true);
        frame.hoverController.resetTiledTitlebar();
        const oldHeight = frame.height;
        const oldReserve = Boolean(frame.mode?.reserveStrip);
        if (frame.mode) {
            frame.hoverController.closeModeImmediate();
            frame.mode.destroy(frame.modeContext);
        }
        frame.setModeState(next, getMode(next).create(frame.modeContext));
        const newReserve = Boolean(frame.mode?.reserveStrip);
        const view = frame.view;
        const viewTitlebar = view?.titlebar;
        if (view)
            frame.mode.build(frame.modeContext);
        const newHeight = Math.round(frame.logicalBarHeight());
        const deltaHeight = newHeight - oldHeight;
        const tiled = frame.tileState !== 'none';
        frame.height = newHeight;
        frame.geometry.invalidateDecision();
        frame.titlebar.applyControlLayout();
        const noStrip = frame.geometry.compactMode() ||
            frame.geometry.titlebarOverlayActive();
        view?.setBorderClass(frame.geometry.compactMode());
        if (noStrip) {
            if (viewTitlebar)
                viewTitlebar.visible = false;
            if (!tiled && frame.reserved && !frame.overlay &&
                !frame.geometry.squareState() &&
                !frame.windowFullActive && !frame.win.minimized) {
                const r = frame.geometry.frameRect();
                frame.moveFrame(r.x, r.y - oldHeight);
            } else if (tiled && oldReserve && frame.reserved) {
                frame.tileController?.adjustFloatingRectY(-oldHeight);
            }
            frame.reserved = false;
        } else if (tiled) {
            if (viewTitlebar)
                viewTitlebar.visible = !frame.geometry.titlebarHidden();
            if (!oldReserve && newReserve)
                frame.tileController?.adjustFloatingRectY(newHeight);
            else if (oldReserve && newReserve && frame.reserved &&
                deltaHeight)
                frame.tileController?.adjustFloatingRectY(deltaHeight);
            frame.reserved = newReserve;
        } else {
            if (viewTitlebar)
                viewTitlebar.visible = !frame.geometry.titlebarHidden();
            if (frame.reserved) {
                if (deltaHeight !== 0 && frame.geometry.barAbove() &&
                    !frame.geometry.squareState() &&
                    !frame.win.minimized) {
                    const r = frame.geometry.frameRect();
                    frame.moveFrame(r.x, r.y + deltaHeight);
                }
            } else {
                frame.reservation.reserve();
            }
        }
        if (tiled)
            frame.syncTileGeometry();
        if (viewTitlebar) {
            viewTitlebar.translation_y = 0;
            viewTitlebar.opacity = 255;
        }
        if (view?.partitionBg)
            view.partitionBg.translation_y = 0;
        frame.appearance.invalidateTitlebar();
        frame.appearance.applyTitlebar();
        frame.layoutPass.invalidate();
        frame.appearance.invalidateShadow();
        frame.appearance.applyFrame();
        frame.requestLayout();
        frame.restack();
        frame.sync();
        frame.syncHoverPolling();
        debugLog(`[window-tweaks] chrome ${frame.win.get_id()} ` +
            `${frame.chromeMode} reserved=${frame.reserved}`);
    }

    setAutoColors(enabled) {
        const frame = this._frame;
        if (frame.destroyed || enabled === frame.autoColors)
            return;
        frame.autoColors = enabled;
        frame.syncSamplerDamage();
        debugLog(`[window-tweaks] sampling ${frame.win.get_id()} ` +
            `${enabled ? 'on' : 'off'}`);
        if (enabled) {
            frame.reservation.reserve();
            frame.appearance.invalidateTitlebar();
            frame.appearance.invalidateShadow();
            frame.layoutPass.invalidate();
            frame.appearance.applyTitlebar();
            frame.appearance.applyFrame();
            frame.requestLayout();
            frame.restack();
            frame.sampler.enable(0);
            return;
        }
        frame.sampler.disable();
        frame.appearance.clearContentColors();
        debugLog(`[window-tweaks] colours ${frame.win.get_id()} off`);
        frame.appearance.invalidateTitlebar();
        frame.appearance.invalidateShadow();
        frame.appearance.applyTitlebar();
        frame.appearance.applyFrame();
        frame.reservation.reserve();
        frame.layoutPass.invalidate();
        frame.requestLayout();
        frame.restack();
    }

    resampleColors() {
        const frame = this._frame;
        if (frame.destroyed || !frame.autoColors)
            return;
        frame.sampler.resample();
    }

    /**
     * Drop cached offscreen buffers and repaint after the screen unlocks.
     * The frame stays alive across the lock screen session mode.
     */
    refreshEffects() {
        const frame = this._frame;
        if (frame.destroyed || frame.closing)
            return;
        if (frame.surface.hasEffect)
            frame.layoutPass.reset();
        frame.surface.reset();
        if (!frame.dormant)
            frame.requestLayout();
    }
}
