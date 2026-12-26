// Standalone pure-logic tests for lib/core/geometry.js.
//
// Run with: gjs -m tests/test-geometry.gjs
// No GNOME Shell, GI module or display is touched.

import {
    computeFrameDecision,
    computeOverlayMode,
    halfTileAnchor,
    isBarAbove,
    isBorderMode,
    isCapsuleMode,
    isCompactMode,
    isFlatTitlebar,
    isFloatingBar,
    isFlushBottom,
    isFrameAboveClient,
    isHalfTiledRect,
    isHoverPollMode,
    isQuarterTiledRect,
    isSideTiled,
    isSlidingMode,
    isSquareState,
    isTitlebarHidden,
    isTitlebarOverlayActive,
    isTransparentHoverMode,
    tileResizeEdges,
} from '../extension/lib/core/geometry.js';
import {
    CHROME_MODES,
    modePolicyFor,
    normalizeChromeMode,
} from '../extension/lib/modes/registry.js';

let checks = 0;

function assert(condition, label) {
    checks++;
    if (!condition)
        throw new Error(`FAIL: ${label}`);
}

function check(value, expected, label) {
    assert(Object.is(value, expected),
        `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
}

const WORK_AREA = {x: 0, y: 24, width: 1280, height: 776};
const RECT = {x: 100, y: 100, width: 800, height: 600};

function makeState(overrides = {}) {
    const {window: windowOverrides = {}, settings, ...rest} = overrides;
    const chromeMode = rest.chromeMode ?? settings?.chromeMode ?? 'always';
    const merged = {
        chromeMode,
        modePolicy: rest.modePolicy ?? modePolicyFor(chromeMode),
        windowFullActive: false,
        slidingOpen: false,
        slideClosing: false,
        overlay: false,
        square: false,
        height: 37,
        scale: 1,
        window: {
            minimized: false,
            maximized: false,
            fullscreen: false,
            maximizedHorizontally: false,
            maximizedVertically: false,
            ...windowOverrides,
        },
        rect: RECT,
        workArea: WORK_AREA,
        ...rest,
    };
    merged.modePolicy = rest.modePolicy ?? modePolicyFor(chromeMode);
    merged.settings = {chromeMode: merged.chromeMode};
    return merged;
}

// Default reserved mode.
{
    const s = makeState();
    const d = computeFrameDecision(s);
    check(d.chromeMode, 'always', 'default mode');
    check(d.borderMode, false, 'default borderMode');
    check(d.sliding, false, 'default sliding');
    check(d.capsuleMode, false, 'default capsuleMode');
    check(d.transparentHoverMode, false, 'default transparentHoverMode');
    check(d.titlebarOverlayActive, false, 'default titlebarOverlayActive');
    check(d.floatingBar, false, 'default floatingBar');
    check(d.compactMode, false, 'default compactMode');
    check(d.hoverPollMode, false, 'default hoverPollMode');
    check(d.square, false, 'default square');
    check(d.sideTiled, false, 'default sideTiled');
    check(d.titlebarHidden, false, 'default titlebarHidden');
    check(d.flushBottom, false, 'default flushBottom');
    check(d.barAbove, true, 'default barAbove');
    check(d.flatTitlebar, false, 'default flatTitlebar');
    check(d.overlayMode, false, 'default overlayMode');
    check(d.frameAboveClient, true, 'default frameAboveClient');
}

// The mode policy drives decisions; chromeMode is only a label.
{
    const s = makeState({chromeMode: 'border'});
    check(computeFrameDecision(s).borderMode, true, 'border mode policy');
    check(computeFrameDecision(makeState({
        chromeMode: 'border',
        modePolicy: modePolicyFor('always'),
    })).borderMode, false, 'policy overrides mode label');
    check(normalizeChromeMode(undefined), 'always', 'normalize undefined');
    check(normalizeChromeMode('nope'), 'always', 'normalize unknown');
    for (const mode of CHROME_MODES)
        check(normalizeChromeMode(mode), mode, `normalize ${mode}`);
}

// Border mode keeps the reserved strip with a compact outline but no polling.
{
    const d = computeFrameDecision(makeState({chromeMode: 'border'}));
    check(d.borderMode, true, 'border borderMode');
    check(d.compactMode, false, 'border compactMode');
    check(d.barAbove, true, 'border barAbove');
    check(d.overlayMode, false, 'border overlayMode');
    check(d.hoverPollMode, false, 'border hoverPollMode');
}

// Sliding mode reserves no strip and follows the open/closing transition.
{
    const closed = computeFrameDecision(makeState({chromeMode: 'sliding'}));
    check(closed.sliding, true, 'sliding sliding');
    check(closed.compactMode, true, 'sliding compactMode');
    check(closed.hoverPollMode, true, 'sliding hoverPollMode');
    check(closed.barAbove, false, 'sliding barAbove');
    check(closed.overlayMode, false, 'sliding closed overlayMode');
    check(closed.frameAboveClient, false, 'sliding closed frameAboveClient');

    for (const flags of [{slidingOpen: true}, {slideClosing: true}]) {
        const name = Object.keys(flags)[0];
        const open = computeFrameDecision(makeState({
            chromeMode: 'sliding',
            ...flags,
        }));
        check(open.overlayMode, true, `sliding ${name} overlayMode`);
        check(open.frameAboveClient, false,
            `sliding ${name} frameAboveClient before overlay cache`);
        check(open.titlebarHidden, false, `sliding ${name} titlebarHidden`);
        check(open.flatTitlebar, false, `sliding ${name} flatTitlebar`);

        const laidOut = computeFrameDecision(makeState({
            chromeMode: 'sliding',
            overlay: true,
            ...flags,
        }));
        check(laidOut.frameAboveClient, true,
            `sliding ${name} frameAboveClient after overlay cache`);
    }
}

// Capsule mode always floats its pills and never uses the strip overlay.
{
    for (const overrides of [
        {overlay: false, square: false},
        {overlay: true, square: true},
        {slidingOpen: true, overlay: false},
    ]) {
        const d = computeFrameDecision(makeState({
            chromeMode: 'capsule',
            ...overrides,
        }));
        check(d.capsuleMode, true, 'capsule capsuleMode');
        check(d.floatingBar, true, 'capsule floatingBar');
        check(d.compactMode, true, 'capsule compactMode');
        check(d.hoverPollMode, true, 'capsule hoverPollMode');
        check(d.barAbove, false, 'capsule barAbove');
        check(d.flatTitlebar, false, 'capsule flatTitlebar');
        check(d.overlayMode, false, 'capsule overlayMode');
        check(d.frameAboveClient, true, 'capsule frameAboveClient');
    }
}

// Hover-transparent overlays the full client rect.
{
    const d = computeFrameDecision(makeState({
        chromeMode: 'hover-transparent',
        overlay: true,
    }));
    check(d.transparentHoverMode, true, 'hover transparentHoverMode');
    check(d.titlebarOverlayActive, true, 'hover titlebarOverlayActive');
    check(d.hoverPollMode, true, 'hover hoverPollMode');
    check(d.overlayMode, false, 'hover overlayMode');
    check(d.barAbove, false, 'hover barAbove');
    check(d.flatTitlebar, true, 'hover flatTitlebar');
    check(d.titlebarHidden, false, 'hover overlay does not hide titlebar');
    const alwaysVisible = computeFrameDecision(makeState({
        chromeMode: 'hover-transparent',
        overlay: true,
        autoHide: false,
    }));
    check(alwaysVisible.hoverPollMode, false,
        'hover without auto-hide needs no pointer polling');
    check(computeFrameDecision(makeState({
        chromeMode: 'hover-transparent',
        overlay: true,
        autoHide: true,
    })).hoverPollMode, true, 'hover with auto-hide polls the pointer');
    check(computeFrameDecision(makeState({
        windowFullActive: true,
        window: {fullscreen: true},
        autoHide: false,
    })).hoverPollMode, true,
    'window-fullscreen overlay still polls with autoHide off');
}

// Square and side-tiled flags.
{
    check(isSquareState(makeState({window: {maximized: true}})), true,
        'square maximized');
    check(isSquareState(makeState({window: {fullscreen: true}})), true,
        'square fullscreen');
    check(isSquareState(makeState({
        window: {maximizedHorizontally: true},
    })), true, 'square half-horizontal');
    check(isSquareState(makeState({
        window: {maximizedVertically: true},
    })), true, 'square half-vertical');
    check(isSquareState(makeState({
        windowFullActive: true,
        window: {fullscreen: true, maximized: true},
    })), false, 'window-fullscreen not square');

    // sideTiled follows the rectangle: a half-maximize flag alone is not a
    // side tile, the rectangle has to be a left/right half of the work area.
    check(isSideTiled(makeState({
        window: {maximizedHorizontally: true},
    })), false, 'sideTiled horizontal flag alone');
    const left = {...RECT, x: 0, y: 24, width: 640, height: 776};
    check(isSideTiled(makeState({
        rect: left,
        window: {maximizedHorizontally: true, maximizedVertically: true},
    })), true, 'sideTiled left half rect');
    check(isSideTiled(makeState({
        window: {maximizedVertically: true},
    })), false, 'sideTiled vertical only');
}

// Quarter tiles are another tiler's business: the frame only reports the
// quarter rectangle for the CSD rounder, never as a decorated tile.
{
    const quarter = {...RECT, x: 0, y: 24, width: 640, height: 388};
    check(isQuarterTiledRect(quarter, WORK_AREA), true, 'quarter rect');
    check(isQuarterTiledRect({...quarter, x: 640}, WORK_AREA), true,
        'quarter rect right');
    check(isQuarterTiledRect({...quarter, y: 412}, WORK_AREA), true,
        'quarter rect bottom');
    check(isQuarterTiledRect({...quarter, width: 641}, WORK_AREA), true,
        'quarter rect tolerance');
    check(isQuarterTiledRect({...quarter, x: 10}, WORK_AREA), false,
        'quarter rect floating x');
    check(isQuarterTiledRect({...quarter, width: 800}, WORK_AREA), false,
        'quarter rect not half');
    check(isQuarterTiledRect({...quarter, height: 776}, WORK_AREA), false,
        'quarter rect full height');
    const d = computeFrameDecision(makeState({rect: quarter}));
    check(d.square, false, 'quarter rect without flags is not square');
    check(d.halfTiled, false, 'quarter rect without flags is not tiled');
    check(d.titlebarHidden, false, 'quarter rect without flags keeps titlebar');
}

// Native half tiles: Mutter's private tile mode only has left/right halves and
// reports them through the vertical maximize flag, so the rectangle names the
// anchored side. A top-edge drop is a maximize, not a half.
{
    const left = {...RECT, x: 0, y: 24, width: 640, height: 776};
    const right = {...RECT, x: 640, y: 24, width: 640, height: 776};
    const top = {...RECT, x: 0, y: 24, width: 1280, height: 388};
    const bottom = {...RECT, x: 0, y: 412, width: 1280, height: 388};
    const tiledFlags = {
        left: {maximizedVertically: true},
        right: {maximizedVertically: true},
    };
    check(isHalfTiledRect(left, WORK_AREA), true, 'half rect left');
    check(isHalfTiledRect(right, WORK_AREA), true, 'half rect right');
    check(isHalfTiledRect(top, WORK_AREA), false,
        'a top half is not a Mutter tile rect');
    check(isHalfTiledRect(bottom, WORK_AREA), false,
        'a bottom half is not a Mutter tile rect');
    check(isHalfTiledRect({...left, x: 10}, WORK_AREA), false,
        'half rect floating');
    check(isHalfTiledRect({...left, width: 520}, WORK_AREA), false,
        'half rect resized');
    check(halfTileAnchor(left, WORK_AREA), 'left', 'anchor left');
    check(halfTileAnchor(right, WORK_AREA), 'right', 'anchor right');
    check(halfTileAnchor(top, WORK_AREA), null,
        'a top half is not a native tile anchor');
    check(halfTileAnchor(bottom, WORK_AREA), null,
        'a bottom half is not a native tile anchor');
    check(halfTileAnchor({...left, x: 10}, WORK_AREA), null,
        'anchor floating');
    check(halfTileAnchor({...left, width: 520}, WORK_AREA), null,
        'anchor resized');

    // A plain half-sized rectangle carries no tile flags: it keeps its
    // normal chrome.
    const plainHalf = computeFrameDecision(makeState({rect: left}));
    check(plainHalf.halfTiled, false, 'half rect alone is not a tile');
    check(plainHalf.sideTiled, false, 'half rect alone is not side tiled');
    check(plainHalf.square, false, 'half rect alone is not square');
    check(plainHalf.titlebarHidden, false, 'half rect alone keeps its titlebar');

    for (const [side, rect] of [['left', left], ['right', right]]) {
        const state = makeState({rect, window: tiledFlags[side]});
        const d = computeFrameDecision(state);
        check(d.halfTiled, true, `${side} half flag`);
        check(d.halfAnchor, side, `${side} half anchor`);
        check(d.sideTiled, true, `${side} half sideTiled`);
        check(d.square, true, `${side} half is square`);
        check(d.titlebarHidden, true, `${side} half hides titlebar`);
        check(d.overlayMode, true, `${side} half uses overlay geometry`);
        check(d.barAbove, false, `${side} half bar is not reserved`);
        check(isSquareState(state), true, `${side} half square wrapper`);
        check(isTitlebarHidden(state), true, `${side} half titlebar wrapper`);
    }

    // While Mutter keeps the tile flag through a free-edge resize, the
    // rectangle is no longer a half: the chrome stays tiled and the anchor
    // drops, so the remaining handles stay available.
    const resized = {...left, width: 520, height: 700};
    const resizedState = makeState({rect: resized,
        window: {maximizedVertically: true}});
    const held = computeFrameDecision(resizedState);
    check(held.halfTiled, false, 'resized tile is not a half rect');
    check(held.halfAnchor, null, 'resized tile has no anchor');
    check(held.square, true, 'resized tile stays square');
    check(held.titlebarHidden, true, 'resized tile keeps titlebar hidden');
    check(held.overlayMode, true, 'resized tile keeps overlay geometry');

    check(isTitlebarHidden(makeState({
        windowFullActive: true,
        window: {fullscreen: true},
        rect: left,
    })), false, 'window-fullscreen half not tiled');
}

// Resize handles follow the anchor: a half tile may only move its free side,
// because the other three edges sit on the work-area boundary.
{
    const left = tileResizeEdges('left');
    check(left.left, false, 'left half anchor: left edge locked');
    check(left.right, true, 'left half anchor: right edge free');
    check(left.top, false, 'left half anchor: top edge locked');
    check(left.bottom, false, 'left half anchor: bottom edge locked');
    const right = tileResizeEdges('right');
    check(right.left, true, 'right half anchor: left edge free');
    check(right.right, false, 'right half anchor: right edge locked');
    check(right.top, false, 'right half anchor: top edge locked');
    check(right.bottom, false, 'right half anchor: bottom edge locked');
    check(tileResizeEdges('top'), null, 'a top half keeps every edge');
    check(tileResizeEdges('bottom'), null, 'a bottom half keeps every edge');
    check(tileResizeEdges(null), null, 'no anchor keeps every edge');
}

// A normal window at the work-area top, even at a half-size rectangle, keeps
// each mode's own chrome. Only a Mutter tile flag may hide the titlebar or
// switch to overlay geometry; touching the top edge never does.
{
    const atTop = {...RECT, y: WORK_AREA.y};
    const halfAtTop = {...atTop, x: 0, width: WORK_AREA.width / 2,
        height: WORK_AREA.height};
    for (const chromeMode of CHROME_MODES) {
        const top = computeFrameDecision(makeState({chromeMode, rect: atTop}));
        check(top.titlebarHidden, false, `${chromeMode} top-edge titlebar`);
        check(top.overlayMode, false, `${chromeMode} top-edge overlay`);

        const half = computeFrameDecision(
            makeState({chromeMode, rect: halfAtTop}));
        check(half.titlebarHidden, false,
            `${chromeMode} plain half keeps its titlebar`);
        check(half.overlayMode, false, `${chromeMode} plain half no overlay`);
        check(half.halfTiled, false, `${chromeMode} plain half is not tiled`);
    }
}

// Titlebar hidden rules: only explicit maximize/tile states hide the titlebar.
// A normal window moved to the top edge is not maximized; keep the titlebar so
// the user can drag it back.
{
    for (const window of [
        {maximized: true},
        {maximizedHorizontally: true},
        {maximizedVertically: true},
        {maximizedHorizontally: true, maximizedVertically: true},
    ]) {
        check(isTitlebarHidden(makeState({window})), true,
            `hidden ${JSON.stringify(window)}`);
    }
    check(isTitlebarHidden(makeState({
        overlay: true,
    })), false, 'overlay alone does not hide titlebar');
    check(isTitlebarHidden(makeState({
        chromeMode: 'sliding',
        overlay: true,
    })), false, 'sliding ignores cached overlay');
    check(isTitlebarHidden(makeState({
        rect: {...RECT, y: 24},
    })), false, 'top-edge window keeps titlebar');
    check(isTitlebarHidden(makeState({
        rect: {...RECT, y: 25},
    })), false, 'visible below work-area top');
    check(isTitlebarHidden(makeState({
        workArea: null,
        rect: {...RECT, y: 0},
    })), false, 'visible without workArea');
    check(isTitlebarHidden(makeState({
        windowFullActive: true,
        window: {fullscreen: true, maximizedHorizontally: true},
        rect: {...RECT, y: 0},
    })), false, 'window-fullscreen never hidden');
}

// Flush bottom includes the one-pixel tolerance.
{
    check(isFlushBottom(makeState({
        rect: {...RECT, y: 100, height: 699},
    })), true, 'flush bottom boundary');
    check(isFlushBottom(makeState({
        rect: {...RECT, y: 100, height: 698},
    })), false, 'flush bottom below boundary');
    check(isFlushBottom(makeState({workArea: null})), false,
        'flush bottom no area');
}

// Bar above the client.
{
    check(isBarAbove(makeState()), true, 'barAbove default');
    check(isBarAbove(makeState({overlay: true})), false, 'barAbove overlay');
    check(isBarAbove(makeState({window: {minimized: true}})), false,
        'barAbove minimized');
    check(isBarAbove(makeState({window: {maximized: true}})), false,
        'barAbove maximized');
    check(isBarAbove(makeState({window: {fullscreen: true}})), false,
        'barAbove fullscreen');
    check(isBarAbove(makeState({chromeMode: 'sliding'})), false,
        'barAbove compact');
    check(isBarAbove(makeState({chromeMode: 'hover-transparent'})), false,
        'barAbove titlebar overlay');
    check(isBarAbove(makeState({
        windowFullActive: true,
        window: {fullscreen: true},
    })), false, 'barAbove window-fullscreen');
}

// Flat titlebar uses the cached square plus the cached overlay.
{
    check(isFlatTitlebar(makeState({square: true})), true,
        'flat square');
    check(isFlatTitlebar(makeState({overlay: true})), true,
        'flat overlay');
    check(isFlatTitlebar(makeState({
        chromeMode: 'sliding',
        overlay: true,
    })), false, 'flat sliding overlay');
    check(isFlatTitlebar(makeState({
        chromeMode: 'capsule',
        square: true,
        overlay: true,
    })), false, 'flat capsule');
    const noCachedSquare = makeState({
        window: {maximized: true},
    });
    delete noCachedSquare.square;
    check(isFlatTitlebar(noCachedSquare), true,
        'flat falls back to computed square');
}

// Overlay mode precedence.
{
    check(computeOverlayMode(makeState({
        window: {fullscreen: true},
        rect: {...RECT, y: 0},
    })), false, 'overlay fullscreen wins');
    check(computeOverlayMode(makeState({
        chromeMode: 'hover-transparent',
        rect: {...RECT, y: 0},
    })), false, 'overlay transparent hover wins');
    check(computeOverlayMode(makeState({
        window: {maximized: true},
    })), true, 'overlay maximized');
    check(computeOverlayMode(makeState({
        window: {maximizedHorizontally: true},
    })), true, 'overlay half horizontal');
    check(computeOverlayMode(makeState({
        window: {maximizedVertically: true},
    })), true, 'overlay half vertical');
    check(computeOverlayMode(makeState({
        rect: {...RECT, x: 0, y: 24, width: 640, height: 776},
        window: {maximizedHorizontally: true, maximizedVertically: true},
    })), true, 'overlay native half tile');
    check(computeOverlayMode(makeState({
        rect: {...RECT, y: 60},
        height: 37,
    })), false, 'always top-edge overlap keeps reserved strip');
    check(computeOverlayMode(makeState({
        rect: {...RECT, y: 61},
        height: 37,
    })), false, 'always top-edge stays reserved');
    check(computeOverlayMode(makeState({
        chromeMode: 'border',
        rect: {...RECT, y: 60},
        height: 37,
    })), false, 'border top-edge keeps its own geometry');
    check(computeOverlayMode(makeState({
        chromeMode: 'border',
        rect: {...RECT, y: 61},
        height: 37,
    })), false, 'border below the top edge keeps its own geometry');
    check(computeOverlayMode(makeState({workArea: null, rect: {...RECT, y: 0}})),
        false, 'overlay no workArea');
}

// Frame stacking and mode wrappers agree with computeFrameDecision.
{
    const s = makeState();
    check(isBorderMode(s), false, 'wrapper border');
    check(isSlidingMode(s), false, 'wrapper sliding');
    check(isCapsuleMode(s), false, 'wrapper capsule');
    check(isTransparentHoverMode(s), false, 'wrapper transparent');
    check(isTitlebarOverlayActive(s), false, 'wrapper overlay active');
    check(isFloatingBar(s), false, 'wrapper floating');
    check(isCompactMode(s), false, 'wrapper compact');
    check(isHoverPollMode(s), false, 'wrapper hover poll');
    check(isFrameAboveClient(s), true, 'wrapper frameAboveClient');

    const sliding = makeState({chromeMode: 'sliding'});
    check(isSlidingMode(sliding), true, 'wrapper sliding true');
    check(isCompactMode(sliding), true, 'wrapper compact true');
    check(isFrameAboveClient(sliding), false, 'wrapper frameAboveClient closed');
    check(isFrameAboveClient(makeState({
        chromeMode: 'sliding',
        overlay: true,
    })), true, 'wrapper frameAboveClient overlay');
}

console.log(`geometry: ${checks} checks passed`);
