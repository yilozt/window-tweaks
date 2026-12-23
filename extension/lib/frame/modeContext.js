// The host interface passed to a chrome mode.
//
// Modes read frame state through getters and trigger frame work through a few
// explicit callbacks instead of importing Frame or reaching into its fields.
// Keeping the contract in one place makes adding a mode hook visible.

import Clutter from 'gi://Clutter';

import {isWindowMaximized} from '../compat/window.js';
import {RoundedContentEffect} from '../chrome/sharpContentEffect.js';

export function createModeContext(frame) {
    return {
        get view() {
            return frame.view;
        },
        get win() {
            return frame.win;
        },
        get config() {
            return frame.getConfigSnapshot();
        },
        get window() {
            const win = frame.win;
            return {
                minimized: Boolean(win?.minimized),
                maximized: Boolean(isWindowMaximized(win)),
                fullscreen: Boolean(win?.is_fullscreen?.()),
                maximizedHorizontally: Boolean(win?.maximized_horizontally),
                maximizedVertically: Boolean(win?.maximized_vertically),
            };
        },
        get style() {
            return frame.getStyleSnapshot();
        },
        get scale() {
            return frame.scale;
        },
        get height() {
            return frame.height;
        },
        get state() {
            return frame.getGeometryState();
        },
        get decision() {
            return frame.getDecision();
        },
        get frameRect() {
            return frame.getCachedFrameRect();
        },
        get styleVersion() {
            return frame.styleVersion;
        },
        get themeVersion() {
            return frame.themeVersion;
        },
        get colorVersion() {
            return frame.colorVersion;
        },
        get destroyed() {
            return frame.destroyed;
        },
        get closing() {
            return frame.closing;
        },
        get dragging() {
            return frame.isDragging();
        },
        get titlebarHidden() {
            return frame.isTitlebarHidden();
        },
        get squareState() {
            return frame.isSquareState();
        },
        get radii() {
            return frame.radii;
        },
        get animationsEnabled() {
            return frame.areAnimationsEnabled();
        },
        get animationMode() {
            return Clutter.AnimationMode;
        },
        get actorAlign() {
            return Clutter.ActorAlign;
        },
        get rtl() {
            return frame.isRtl();
        },
        get borderWidth() {
            return frame.getBorderWidth();
        },
        get themeScale() {
            return frame.getThemeScale();
        },
        createRoundedEffect() {
            return new RoundedContentEffect();
        },
        applyTitlebarStyle() {
            if (!frame.destroyed)
                frame.refreshTitlebarStyle();
        },
        relayout(force = false) {
            frame.relayout(force);
        },
        restack() {
            if (!frame.destroyed)
                frame.restack();
        },
    };
}
