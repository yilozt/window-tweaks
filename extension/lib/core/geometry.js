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

    const square = !windowFullActive &&
        (flags.maximized || flags.fullscreen ||
            flags.maximizedHorizontally || flags.maximizedVertically);
    const sideTiled = flags.maximizedHorizontally &&
        !flags.maximizedVertically;

    let titlebarHidden = false;
    if (!windowFullActive) {
        if (sideTiled || flags.maximized ||
            flags.maximizedHorizontally || flags.maximizedVertically) {
            titlebarHidden = true;
        } else if (!sliding && overlay) {
            titlebarHidden = true;
        } else if (state.workArea && state.rect) {
            titlebarHidden = state.rect.y <= state.workArea.y;
        }
    }

    const flushBottom = Boolean(state.workArea && state.rect &&
        state.rect.y + state.rect.height >=
            state.workArea.y + state.workArea.height - 1);

    let barAbove;
    if (windowFullActive) {
        barAbove = !compactMode && !overlay && !titlebarOverlayActive &&
            !flags.minimized;
    } else {
        barAbove = !compactMode && !overlay && !titlebarOverlayActive &&
            !flags.maximized && !flags.fullscreen && !flags.minimized;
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
        } else if (flags.maximized) {
            overlayMode = true;
        } else if (flags.maximizedHorizontally ||
            flags.maximizedVertically) {
            overlayMode = true;
        } else if (state.workArea && state.rect) {
            const height = Number.isFinite(state.height) ? state.height : 0;
            overlayMode = state.rect.y - height < state.workArea.y;
        }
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
