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
            return frame.configSnapshot;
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
            return frame.styleSnapshot;
        },
        get scale() {
            return frame.scale;
        },
        get height() {
            return frame.height;
        },
        get state() {
            return frame.geometryState();
        },
        get decision() {
            return frame.decision;
        },
        get frameRect() {
            return frame.cachedFrameRect;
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
            return frame.dragging;
        },
        get titlebarHidden() {
            return frame.titlebarHidden;
        },
        get squareState() {
            return frame.geometry.squareState();
        },
        get radii() {
            return frame.radii;
        },
        get cornerStyle() {
            return frame.cornerStyle;
        },
        get animationsEnabled() {
            return frame.animationsEnabled;
        },
        get animationMode() {
            return Clutter.AnimationMode;
        },
        get actorAlign() {
            return Clutter.ActorAlign;
        },
        get rtl() {
            return frame.rtl;
        },
        get borderWidth() {
            return frame.borderWidth;
        },
        get themeScale() {
            return frame.themeScale;
        },
        createRoundedEffect() {
            return new RoundedContentEffect(frame.cornerStyle);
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
