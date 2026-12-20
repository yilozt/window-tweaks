// Standalone pure-logic tests for lib/core/geometry.js.
//
// Run with: gjs -m tests/test-geometry.gjs
// No GNOME Shell, GI module or display is touched.

import {
    CHROME_MODES,
    computeFrameDecision,
    computeOverlayMode,
    isBarAbove,
    isBorderMode,
    isCapsuleMode,
    isCompactMode,
    isFlatTitlebar,
    isFloatingBar,
    isFlushBottom,
    isFrameAboveClient,
    isHoverPollMode,
    isQuarterTiled,
    isQuarterTiledRect,
    isSideTiled,
    isSlidingMode,
    isSquareState,
    isTitlebarHidden,
    isTitlebarOverlayActive,
    isTransparentHoverMode,
    normalizeChromeMode,
} from '../extension/lib/core/geometry.js';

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
    const {window: windowOverrides = {}, ...rest} = overrides;
    const merged = {
        chromeMode: 'always',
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

// Settings chromeMode is used when state.chromeMode is absent.
{
    const s = makeState({chromeMode: undefined});
    s.settings = {chromeMode: 'border'};
    check(computeFrameDecision(s).borderMode, true, 'settings chromeMode');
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
    check(d.titlebarHidden, true, 'hover cached overlay hidden');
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

    check(isSideTiled(makeState({
        window: {maximizedHorizontally: true},
    })), true, 'sideTiled horizontal only');
    check(isSideTiled(makeState({
        window: {maximizedHorizontally: true, maximizedVertically: true},
    })), false, 'sideTiled both halves');
    check(isSideTiled(makeState({
        window: {maximizedVertically: true},
    })), false, 'sideTiled vertical only');
}

// Quarter tiles: square corners, no content effect and an overlay titlebar
// that stays draggable to leave the tiled state.
{
    const quarter = {...RECT, x: 0, y: 24, width: 640, height: 388};
    const state = makeState({rect: quarter});
    const d = computeFrameDecision(state);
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
    check(isQuarterTiledRect({...quarter, x: 100}, WORK_AREA), false,
        'quarter rect not anchored');
    check(isQuarterTiled(state), true, 'quarter decision flag');
    check(d.square, true, 'quarter is square');
    check(d.quarterTiled, true, 'quarter flag');
    check(d.sideTiled, false, 'quarter is not side tiled');
    check(d.titlebarHidden, false, 'quarter keeps titlebar');
    check(d.overlayMode, true, 'quarter overlays the titlebar');
    check(d.barAbove, false, 'quarter bar is not reserved');
    check(isSquareState(state), true, 'quarter square wrapper');
    check(isTitlebarHidden(state), false, 'quarter titlebar wrapper');
    check(isTitlebarHidden(makeState({
        chromeMode: 'hover-transparent',
        rect: quarter,
    })), false, 'quarter hover titlebar wrapper');
    check(isTitlebarHidden(makeState({
        windowFullActive: true,
        window: {fullscreen: true},
        rect: quarter,
    })), false, 'window-fullscreen quarter not tiled');
}

// Titlebar hidden rules: tiled/maximized/edge-snapped/overlay, but not
// fullscreen-to-window.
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
    })), true, 'hidden cached overlay');
    check(isTitlebarHidden(makeState({
        chromeMode: 'sliding',
        overlay: true,
    })), false, 'sliding ignores cached overlay');
    check(isTitlebarHidden(makeState({
        rect: {...RECT, y: 24},
    })), true, 'hidden at work-area top');
    check(isTitlebarHidden(makeState({
        rect: {...RECT, y: 25},
    })), false, 'visible below work-area top');
    check(isTitlebarHidden(makeState({
        workArea: null,
        rect: {...RECT, y: 0},
    })), false, 'hidden without workArea');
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
        rect: {...RECT, y: 60},
        height: 37,
    })), true, 'overlay top edge overlap');
    check(computeOverlayMode(makeState({
        rect: {...RECT, y: 61},
        height: 37,
    })), false, 'overlay exactly at work-area top');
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
