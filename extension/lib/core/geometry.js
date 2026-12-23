// Pure frame geometry and mode decisions.
//
// This module deliberately depends on no GI/Shell types: the Frame builds a
// plain WindowState snapshot from Meta.Window and its settings, and every
// predicate below only reads that snapshot. Keeping the decisions pure makes
// mode and edge behaviour testable without a running Shell.

export const CHROME_MODES = Object.freeze([
    'always',
    'border',
    'sliding',
    'capsule',
    'hover-transparent',
]);

/** Resolve an unknown/absent chrome mode to the default reserved mode. */
export function normalizeChromeMode(mode) {
    return CHROME_MODES.includes(mode) ? mode : 'always';
}

function chromeModeOf(state) {
    const mode = state?.chromeMode ?? state?.settings?.chromeMode;
    return mode ?? 'always';
}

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
 * A left/right half tile fills the work area height and half of its width,
 * anchored to the matching vertical edge. Mutter has no top/bottom tile mode,
 * so a top-edge drop is a maximize rather than a half.
 */
export function isHalfTiledRect(rect, workArea, tolerance = 2) {
    if (!rect || !workArea)
        return false;
    const {x, width, height} = rect;
    const aw = Number(workArea.width);
    const ah = Number(workArea.height);
    if (!(width > 0 && height > 0 && aw > 0 && ah > 0))
        return false;
    const near = (a, b) => Math.abs(a - b) <= tolerance;
    const left = near(x, workArea.x);
    const right = near(x + width, workArea.x + aw);
    const fullHeight = near(height, ah);
    const halfWidth = near(width, aw / 2);
    return fullHeight && halfWidth && (left || right);
}

/**
 * The work-area side a native half tile is anchored to, or null. Mutter's
 * private tile mode only has left and right halves (a top-edge drop is a
 * maximize, not a half), and it reports a half tile through the vertical
 * maximize flag. The rectangle names which half it fills. Callers only ask
 * for a window that carries a tile flag, so a plain window resized to the
 * same rectangle keeps its normal chrome.
 */
export function halfTileAnchor(rect, workArea, tolerance = 2) {
    if (!isHalfTiledRect(rect, workArea, tolerance))
        return null;
    const {x, width} = rect;
    const aw = Number(workArea.width);
    const near = (a, b) => Math.abs(a - b) <= tolerance;
    if (near(x, workArea.x))
        return 'left';
    if (near(x + width, workArea.x + aw))
        return 'right';
    return null;
}

/**
 * Edges a half tile may resize. A left/right half is pinned to the work-area
 * edges on three sides, so only the free side keeps a handle: a left half
 * resizes from the right edge only and a right half from the left edge only.
 * Anything else keeps every handle.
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
 *     settings: {chromeMode?},       // config snapshot (chromeMode fallback)
 *     chromeMode,                    // effective per-window chrome mode
 *     windowFullActive,              // "fullscreen to window" is on + active
 *     slidingOpen, slideClosing,     // sliding bar transition flags
 *     overlay,                       // cached overlay flag from the last layout
 *     square,                        // cached square flag (flat titlebar uses it)
 *     height, scale,                 // device-px titlebar height and monitor scale
 *     window: {
 *       minimized, maximized, fullscreen,
 *       maximizedHorizontally, maximizedVertically,
 *     },
 *     rect: {x, y, width, height} | null,
 *     workArea: {x, y, width, height} | null,
 *   }
 */
export function computeFrameDecision(state = {}) {
    const chromeMode = chromeModeOf(state);
    const windowFullActive = Boolean(state.windowFullActive);
    const flags = windowFlags(state);
    const overlay = Boolean(state.overlay);

    const borderMode = chromeMode === 'border';
    const sliding = chromeMode === 'sliding';
    const capsuleMode = chromeMode === 'capsule';
    const transparentHoverMode = chromeMode === 'hover-transparent';
    const titlebarOverlayActive = transparentHoverMode || windowFullActive;
    const floatingBar = capsuleMode;
    const compactMode = sliding || capsuleMode;
    const hoverPollMode = compactMode || titlebarOverlayActive;

    // Mutter owns maximize and edge tiling. A left/right tile sets the
    // vertical maximize flag and the rectangle names which half it fills; a
    // plain window resized to half the work area has no tile flag and keeps
    // its normal chrome.
    const nativeTile = !windowFullActive &&
        (flags.maximizedHorizontally || flags.maximizedVertically);
    const halfAnchor = nativeTile
        ? halfTileAnchor(state.rect, state.workArea) : null;
    const halfTiled = Boolean(halfAnchor);
    const sideTiled = halfAnchor === 'left' || halfAnchor === 'right';
    const tiled = !windowFullActive &&
        (flags.maximized || flags.maximizedHorizontally ||
            flags.maximizedVertically || halfTiled);
    const square = !windowFullActive &&
        (tiled || flags.fullscreen);

    // A tiled or maximized window hides its titlebar and draws square,
    // unclipped content. Touching the work-area top never hides a normal
    // window's titlebar: each chrome mode keeps its own bar there, and only
    // max/tile hides it.
    const titlebarHidden = tiled;

    const flushBottom = Boolean(state.workArea && state.rect &&
        state.rect.y + state.rect.height >=
            state.workArea.y + state.workArea.height - 1);

    let barAbove;
    if (windowFullActive) {
        barAbove = !compactMode && !overlay && !titlebarOverlayActive &&
            !flags.minimized;
    } else {
        barAbove = !compactMode && !overlay && !titlebarOverlayActive &&
            !flags.fullscreen && !flags.minimized && !tiled;
    }

    const cachedSquare = state.square === undefined
        ? square : Boolean(state.square);
    const flatTitlebar = !capsuleMode &&
        (cachedSquare || (overlay && !sliding));

    let overlayMode = false;
    if (!flags.fullscreen && !titlebarOverlayActive) {
        if (sliding) {
            overlayMode = Boolean(state.slidingOpen || state.slideClosing);
        } else if (capsuleMode) {
            overlayMode = false;
        } else if (tiled) {
            overlayMode = true;
        }
        // A normal window keeps its mode geometry at the work-area top; only
        // the always mode reserves the strip by moving the client down, which
        // the frame does while decorating.
    }

    const frameAboveClient = !compactMode || overlay ||
        titlebarOverlayActive || capsuleMode;

    return {
        chromeMode,
        borderMode,
        sliding,
        capsuleMode,
        transparentHoverMode,
        floatingBar,
        compactMode,
        hoverPollMode,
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
        frameAboveClient,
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

export function isFrameAboveClient(state) {
    return computeFrameDecision(state).frameAboveClient;
}
