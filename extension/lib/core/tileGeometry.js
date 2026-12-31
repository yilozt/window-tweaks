// Pure geometry and state transitions for extension-owned window tiling.
//
// A managed frame owns one of four tile states. The target outer rectangle
// always lies inside the window's work area; reserved chrome modes then place
// the client below the titlebar strip while overlay modes keep the client on
// the target. No GI types or Shell actors are touched here.

export const TILE_STATE = Object.freeze({
    NONE: 'none',
    MAXIMIZED: 'maximized',
    LEFT: 'left',
    RIGHT: 'right',
});
export const TILE_STATES = Object.freeze(Object.values(TILE_STATE));

export function normalizeTileState(state) {
    return TILE_STATES.includes(state) ? state : 'none';
}

export function isTiledState(state) {
    return normalizeTileState(state) !== 'none';
}

export function isTileMaximized(state) {
    return normalizeTileState(state) === 'maximized';
}

export function tileSideFor(state) {
    const normalized = normalizeTileState(state);
    return normalized === 'left' || normalized === 'right'
        ? normalized : null;
}

function rectOf(workArea) {
    if (!workArea)
        return null;
    const x = Number(workArea.x);
    const y = Number(workArea.y);
    const width = Number(workArea.width);
    const height = Number(workArea.height);
    if (![x, y, width, height].every(Number.isFinite) ||
        width <= 0 || height <= 0)
        return null;
    return {x, y, width, height};
}

/**
 * Target outer tile rect T for a state on a monitor work area.
 *
 * The left half takes floor(width / 2); the right half takes the remaining
 * width, so an odd work area has no gap and no overlap.
 */
export function computeTileTarget(stateOrOptions, workAreaMaybe) {
    const options = stateOrOptions && typeof stateOrOptions === 'object' &&
        !Array.isArray(stateOrOptions) && 'workArea' in stateOrOptions
        ? stateOrOptions : null;
    const state = options ? options.state : stateOrOptions;
    const normalized = normalizeTileState(state);
    const area = rectOf(options ? options.workArea : workAreaMaybe);
    if (normalized === 'none' || !area)
        return null;
    if (normalized === 'maximized')
        return {...area};
    const leftWidth = Math.floor(area.width / 2);
    if (normalized === 'left')
        return {x: area.x, y: area.y, width: leftWidth, height: area.height};
    return {
        x: area.x + leftWidth,
        y: area.y,
        width: area.width - leftWidth,
        height: area.height,
    };
}

/**
 * Client rect inside the tile target. Reserved chrome modes move the client
 * below the titlebar strip; overlay modes keep it at the target.
 */
export function computeTileClientRect(stateOrOptions, workAreaMaybe,
    options = {}) {
    const overloaded = stateOrOptions && typeof stateOrOptions === 'object' &&
        !Array.isArray(stateOrOptions) && 'workArea' in stateOrOptions;
    const state = overloaded ? stateOrOptions.state : stateOrOptions;
    const workArea = overloaded ? stateOrOptions.workArea : workAreaMaybe;
    const {barHeight = 0, reserveStrip = false} =
        overloaded ? stateOrOptions : options;
    const target = computeTileTarget(state, workArea);
    if (!target)
        return null;
    if (!reserveStrip)
        return target;
    const height = Math.max(0, Number.isFinite(barHeight) ? barHeight : 0);
    return {
        x: target.x,
        y: target.y + height,
        width: target.width,
        height: Math.max(1, target.height - height),
    };
}

/** A left/right half tile anchored to the matching work-area edge. */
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
    return near(height, ah) && near(width, aw / 2) && (left || right);
}

/** The work-area side a native half tile is anchored to, or null. */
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
 * Translate a native maximize/tile flag state and rectangle into the owned
 * tile state. An anchored half-width rectangle wins first, whether Mutter
 * reports it with both maximize flags or only the vertical flag; otherwise
 * both axes mean maximized and anything else restores.
 */
export function deriveTileState(input = {}) {
    const data = input ?? {};
    const flags = data.flags ?? {};
    const win = data.window ?? {};
    const h = Boolean(data.horizontal || data.maximizedHorizontally ||
        flags.horizontal || flags.maximizedHorizontally ||
        win.maximizedHorizontally);
    const v = Boolean(data.vertical || data.maximizedVertically ||
        flags.vertical || flags.maximizedVertically ||
        win.maximizedVertically);
    const maximized = Boolean(data.maximized || flags.maximized ||
        win.maximized);
    if (v) {
        const anchor = halfTileAnchor(data.rect, data.workArea,
            data.tolerance ?? 2);
        if (anchor)
            return anchor;
    }
    if (maximized || (h && v))
        return 'maximized';
    return 'none';
}

export function deriveTileStateFromNative(input = {}) {
    return deriveTileState(input);
}

/** Apply a toggle action to the current tile state. */
export function nextTileState(state, action) {
    const current = normalizeTileState(state);
    switch (action) {
    case 'maximize':
        return current === 'maximized' ? 'none' : 'maximized';
    case 'left':
        return current === 'left' ? 'none' : 'left';
    case 'right':
        return current === 'right' ? 'none' : 'right';
    default:
        return current;
    }
}
