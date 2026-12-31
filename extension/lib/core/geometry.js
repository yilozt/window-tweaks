// Pure frame geometry and mode decisions.
//
// This module deliberately depends on no GI/Shell types: the Frame builds a
// plain WindowState snapshot from Meta.Window and its settings, and every
// predicate below only reads that snapshot. Keeping the decisions pure makes
// mode and edge behaviour testable without a running Shell.
//
// The concrete mode id and flags arrive through state.modePolicy; this module
// never branches on mode names.

import {ChromeMode, resolveTitlebarBehaviors} from './mode.js';
import {halfTileAnchor, normalizeTileState} from './tileGeometry.js';

export {halfTileAnchor, isHalfTiledRect} from './tileGeometry.js';

function windowFlags(state) {
    const win = state?.window ?? {};
    return {
        minimized: Boolean(win.minimized),
        maximized: Boolean(win.maximized),
        fullscreen: Boolean(win.fullscreen),
        maximizedHorizontally: Boolean(win.maximizedHorizontally),
        maximizedVertically: Boolean(win.maximizedVertically),
    };
}

/**
 * A quarter-tiled window fills half the work area in each direction and is
 * anchored to one of its corners. Mutter does not report quarter tiling, so
 * another tiler's quarter snap (and the CSD rounder) has to recognize it from
 * the rectangle. A small tolerance covers rounding on odd work-area dimensions
 * and fractional monitor scales.
 */
export function isQuarterTiledRect(rect, workArea, tolerance = 2) {
    if (!rect || !workArea)
        return false;
    const width = Number(rect.width);
    const height = Number(rect.height);
    const areaWidth = Number(workArea.width);
    const areaHeight = Number(workArea.height);
    if (!(width > 0 && height > 0 && areaWidth > 0 && areaHeight > 0))
        return false;
    if (Math.abs(width - areaWidth / 2) > tolerance ||
        Math.abs(height - areaHeight / 2) > tolerance)
        return false;
    const left = Math.abs(rect.x - workArea.x) <= tolerance;
    const right = Math.abs(rect.x + width -
        (workArea.x + areaWidth)) <= tolerance;
    const top = Math.abs(rect.y - workArea.y) <= tolerance;
    const bottom = Math.abs(rect.y + height -
        (workArea.y + areaHeight)) <= tolerance;
    return (left || right) && (top || bottom);
}

/**
 * Edges a native CSD half tile may resize. Extension-owned tiles hide every
 * handle; this stays for CSD windows outside the tile system.
 */
export function tileResizeEdges(anchor) {
    switch (anchor) {
    case 'left':
        return {left: false, right: true, top: false, bottom: false};
    case 'right':
        return {left: true, right: false, top: false, bottom: false};
    default:
        return null;
    }
}

/**
 * Compute the full FrameDecision from a plain WindowState:
 *
 *   {
 *     modePolicy,                    // ChromeMode policy flags
 *     chromeMode,                    // id used for logging/tests only
 *     tileState,                     // none | maximized | left | right
 *     tileManaged,                   // extension owns tile state
 *     windowFullActive,              // "fullscreen to window" is on + active
 *     slidingOpen, slideClosing,     // sliding bar transition flags
 *     tiledTitlebarOpen, tiledTitlebarClosing, // tiled hover-sliding state
 *     maximizedTitlebarMode,         // inherited maximized-titlebar setting
 *     overlay,                       // cached overlay flag from the last layout
 *     square,                        // cached square flag (flat titlebar uses it)
 *     height, scale,                 // titlebar height and monitor scale
 *     window: {
 *       minimized, maximized, fullscreen,
 *       maximizedHorizontally, maximizedVertically,
 *     },
 *     rect: {x, y, width, height} | null,
 *     workArea: {x, y, width, height} | null,
 *   }
 */
export function computeFrameDecision(state = {}) {
    const chromeMode = state.chromeMode ??
        state.settings?.chromeMode ?? 'always';
    const policy = state.modePolicy ?? ChromeMode.policy;
    const windowFullActive = Boolean(state.windowFullActive);
    const flags = windowFlags(state);
    const overlay = Boolean(state.overlay);

    const borderMode = Boolean(policy.border);
    const sliding = Boolean(policy.sliding);
    const capsuleMode = Boolean(policy.capsule);
    const transparentHoverMode = Boolean(policy.hoverTransparent);
    const floatingBar = Boolean(policy.floating);
    const compactMode = Boolean(policy.compact);
    const autoHide = state.autoHide ?? state.settings?.autoHide;
    const tileState = normalizeTileState(state.tileState);
    const tileActive = tileState !== 'none';
    const tileManaged = Boolean(state.tileManaged);

    // A managed frame's chrome follows only its owned tile state. CSD frames
    // outside the tile system still mirror Mutter's native flags.
    const nativeTile = !tileManaged && !tileActive && !windowFullActive &&
        (flags.maximized || flags.maximizedHorizontally ||
            flags.maximizedVertically);
    const halfAnchor = tileActive
        ? (tileState === 'left' || tileState === 'right' ? tileState : null)
        : (nativeTile ? halfTileAnchor(state.rect, state.workArea) : null);
    const halfTiled = Boolean(halfAnchor);
    const sideTiled = halfAnchor === 'left' || halfAnchor === 'right';
    const tiled = !windowFullActive && (tileActive || nativeTile || halfTiled);
    const square = !windowFullActive &&
        (tileActive || nativeTile || halfTiled || flags.fullscreen);

    const titlebarBehaviors = resolveTitlebarBehaviors(policy,
        state.maximizedTitlebarMode ??
            state.settings?.maximizedTitlebarMode ?? 'inherit');
    const tiledTitlebarOverride = tiled && titlebarBehaviors.override;
    const reserveStripForTiled = tiled && Boolean(policy.reserveStrip) &&
        !tiledTitlebarOverride;
    const tiledTitlebarOpen = Boolean(state.tiledTitlebarOpen);
    const tiledTitlebarClosing = Boolean(state.tiledTitlebarClosing);

    const titlebarOverlayActive = transparentHoverMode || windowFullActive;
    const hoverPollMode = tiledTitlebarOverride || (transparentHoverMode
        ? autoHide !== false
        : Boolean(policy.hoverPoll) || titlebarOverlayActive);
    // Only a tiled hover-sliding override hides its bar by default; every
    // other mode keeps its normal behavior at max/tile.
    const titlebarHidden = tiledTitlebarOverride &&
        !tiledTitlebarOpen && !tiledTitlebarClosing;

    const flushBottom = Boolean(state.workArea && state.rect &&
        state.rect.y + state.rect.height >=
            state.workArea.y + state.workArea.height - 1);

    let barAbove;
    if (windowFullActive) {
        barAbove = !compactMode && !overlay && !titlebarOverlayActive &&
            !tiledTitlebarOverride && !flags.minimized;
    } else {
        barAbove = !compactMode && !overlay && !titlebarOverlayActive &&
            !tiledTitlebarOverride && !flags.fullscreen && !flags.minimized;
    }

    const cachedSquare = state.square === undefined
        ? square : Boolean(state.square);
    const flatTitlebar = !capsuleMode &&
        (cachedSquare || (overlay && !sliding));

    let overlayMode = false;
    if (!flags.fullscreen && !titlebarOverlayActive &&
        policy.overlayFromTransition)
        overlayMode = Boolean(state.slidingOpen || state.slideClosing);

    return {
        chromeMode,
        maximizedTitlebarMode: titlebarBehaviors.mode,
        normalTitlebarBehavior: titlebarBehaviors.normal,
        tiledTitlebarBehavior: titlebarBehaviors.tiled,
        tiledTitlebarOverride,
        reserveStripForTiled,
        tiledTitlebarOpen,
        tiledTitlebarClosing,
        borderMode,
        sliding,
        capsuleMode,
        transparentHoverMode,
        floatingBar,
        compactMode,
        hoverPollMode,
        tileState,
        tileManaged,
        tiled,
        windowFullActive,
        titlebarOverlayActive,
        square,
        sideTiled,
        halfTiled,
        halfAnchor,
        titlebarHidden,
        flushBottom,
        barAbove,
        flatTitlebar,
        overlayMode,
    };
}

export function isBorderMode(state) {
    return computeFrameDecision(state).borderMode;
}

export function isSlidingMode(state) {
    return computeFrameDecision(state).sliding;
}

export function isCapsuleMode(state) {
    return computeFrameDecision(state).capsuleMode;
}

export function isTransparentHoverMode(state) {
    return computeFrameDecision(state).transparentHoverMode;
}

export function isTitlebarOverlayActive(state) {
    return computeFrameDecision(state).titlebarOverlayActive;
}

export function isFloatingBar(state) {
    return computeFrameDecision(state).floatingBar;
}

export function isCompactMode(state) {
    return computeFrameDecision(state).compactMode;
}

export function isHoverPollMode(state) {
    return computeFrameDecision(state).hoverPollMode;
}

export function isSquareState(state) {
    return computeFrameDecision(state).square;
}

export function isSideTiled(state) {
    return computeFrameDecision(state).sideTiled;
}

export function isTitlebarHidden(state) {
    return computeFrameDecision(state).titlebarHidden;
}

export function isTiledTitlebarOverride(state) {
    return computeFrameDecision(state).tiledTitlebarOverride;
}

export function isReserveStripForTiled(state) {
    return computeFrameDecision(state).reserveStripForTiled;
}

export function isFlushBottom(state) {
    return computeFrameDecision(state).flushBottom;
}

export function isBarAbove(state) {
    return computeFrameDecision(state).barAbove;
}

export function isFlatTitlebar(state) {
    return computeFrameDecision(state).flatTitlebar;
}

export function computeOverlayMode(state) {
    return computeFrameDecision(state).overlayMode;
}
