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
    isHalfTiledRect,
    isHoverPollMode,
    isQuarterTiledRect,
    isReserveStripForTiled,
    isSideTiled,
    isSlidingMode,
    isSquareState,
    isTiledTitlebarOverride,
    isTitlebarHidden,
    isTitlebarOverlayActive,
    isTransparentHoverMode,
    tileResizeEdges,
} from '../extension/lib/core/geometry.js';
import {TITLEBAR_BEHAVIOR} from '../extension/lib/core/mode.js';
import {computeTileClientRect, computeTileTarget}
    from '../extension/lib/core/tileGeometry.js';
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

function checkRect(rect, expected, label) {
    checks++;
    if (!rect || rect.x !== expected.x || rect.y !== expected.y ||
        rect.width !== expected.width || rect.height !== expected.height) {
        throw new Error(
            `${label}: expected ${JSON.stringify(expected)}, ` +
            `got ${JSON.stringify(rect)}`);
    }
}

const WORK_AREA = {x: 0, y: 24, width: 1280, height: 776};
const RECT = {x: 100, y: 100, width: 800, height: 600};

function makeState(overrides = {}) {
    const {window: windowOverrides = {}, settings, ...rest} = overrides;
    const chromeMode = rest.chromeMode ?? settings?.chromeMode ?? 'always';
    const maximizedTitlebarMode = rest.maximizedTitlebarMode ??
        settings?.maximizedTitlebarMode ?? 'inherit';
    const merged = {
        chromeMode,
        modePolicy: rest.modePolicy ?? modePolicyFor(chromeMode),
        windowFullActive: false,
        slidingOpen: false,
        slideClosing: false,
        tiledTitlebarOpen: false,
        tiledTitlebarClosing: false,
        maximizedTitlebarMode,
        overlay: false,
        square: false,
        height: 37,
        scale: 1,
        tileState: 'none',
        tileManaged: false,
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
    merged.maximizedTitlebarMode = rest.maximizedTitlebarMode ??
        settings?.maximizedTitlebarMode ?? merged.maximizedTitlebarMode;
    merged.settings = {chromeMode: merged.chromeMode,
        maximizedTitlebarMode: merged.maximizedTitlebarMode};
    if (merged.autoHide !== undefined)
        merged.settings.autoHide = merged.autoHide;
    return merged;
}

// Default reserved mode.
{
    const s = makeState();
    const d = computeFrameDecision(s);
    check(d.chromeMode, 'always', 'default mode');
    check(d.maximizedTitlebarMode, 'inherit', 'default maximizedTitlebarMode');
    check(d.normalTitlebarBehavior, TITLEBAR_BEHAVIOR.RESERVED,
        'default normalTitlebarBehavior');
    check(d.tiledTitlebarBehavior, TITLEBAR_BEHAVIOR.RESERVED,
        'default tiledTitlebarBehavior');
    check(d.tiledTitlebarOverride, false, 'default tiledTitlebarOverride');
    check(d.reserveStripForTiled, false, 'default reserveStripForTiled');
    check(d.tiledTitlebarOpen, false, 'default tiledTitlebarOpen');
    check(d.tiledTitlebarClosing, false, 'default tiledTitlebarClosing');
    check(d.borderMode, false, 'default borderMode');
    check(d.sliding, false, 'default sliding');
    check(d.capsuleMode, false, 'default capsuleMode');
    check(d.transparentHoverMode, false, 'default transparentHoverMode');
    check(d.titlebarOverlayActive, false, 'default titlebarOverlayActive');
    check(d.floatingBar, false, 'default floatingBar');
    check(d.compactMode, false, 'default compactMode');
    check(d.hoverPollMode, false, 'default hoverPollMode');
    check(d.square, false, 'default square');
    check(d.tileState, 'none', 'default tileState');
    check(d.tileManaged, false, 'default tileManaged');
    check(d.tiled, false, 'default tiled');
    check(d.sideTiled, false, 'default sideTiled');
    check(d.titlebarHidden, false, 'default titlebarHidden');
    check(d.flushBottom, false, 'default flushBottom');
    check(d.barAbove, true, 'default barAbove');
    check(d.flatTitlebar, false, 'default flatTitlebar');
    check(d.overlayMode, false, 'default overlayMode');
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

    for (const flags of [{slidingOpen: true}, {slideClosing: true}]) {
        const name = Object.keys(flags)[0];
        const open = computeFrameDecision(makeState({
            chromeMode: 'sliding',
            ...flags,
        }));
        check(open.overlayMode, true, `sliding ${name} overlayMode`);
        check(open.titlebarHidden, false, `sliding ${name} titlebarHidden`);
        check(open.flatTitlebar, false, `sliding ${name} flatTitlebar`);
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
        check(d.titlebarHidden, false, `${side} half shows titlebar by default`);
        check(d.overlayMode, false, `${side} half titlebar does not overlay`);
        check(d.barAbove, true, `${side} half titlebar is above the client`);
        check(isSquareState(state), true, `${side} half square wrapper`);
        check(isTitlebarHidden(state), false,
            `${side} half titlebar wrapper uses default mode`);
    }

    // Managed SSD frames own their tile state: the client rectangle and the
    // owned state drive the decisions, with no Mutter maximize/tile flags.
    const maximizedRect = {...WORK_AREA};
    const overlayModes = new Set(['sliding', 'capsule', 'hover-transparent',
        'compact-overlay']);
    for (const chromeMode of CHROME_MODES) {
        const d = computeFrameDecision(makeState({
            chromeMode,
            tileManaged: true,
            tileState: 'maximized',
            rect: maximizedRect,
        }));
        check(d.tileState, 'maximized', `${chromeMode} managed max tileState`);
        check(d.tileManaged, true, `${chromeMode} managed max flag`);
        check(d.tiled, true, `${chromeMode} managed max is tiled`);
        check(d.square, true, `${chromeMode} managed max is square`);
        check(d.sideTiled, false, `${chromeMode} managed max not side tiled`);
        check(d.halfTiled, false, `${chromeMode} managed max no half tile`);
        check(d.halfAnchor, null, `${chromeMode} managed max anchor`);
        check(d.titlebarHidden, false,
            `${chromeMode} managed max follows the mode titlebar`);
        check(d.barAbove, !overlayModes.has(chromeMode),
            `${chromeMode} managed max barAbove`);
    }

    for (const [side, rect] of [['left', left], ['right', right]]) {
        const state = makeState({
            tileManaged: true,
            tileState: side,
            rect,
        });
        const d = computeFrameDecision(state);
        check(d.tileState, side, `managed ${side} tileState`);
        check(d.tileManaged, true, `managed ${side} flag`);
        check(d.tiled, true, `managed ${side} is tiled`);
        check(d.square, true, `managed ${side} is square`);
        check(d.halfTiled, true, `managed ${side} is half tiled`);
        check(d.halfAnchor, side, `managed ${side} half anchor`);
        check(d.sideTiled, true, `managed ${side} sideTiled`);
        check(d.titlebarHidden, false, `managed ${side} keeps titlebar`);
        check(isSquareState(state), true, `managed ${side} square wrapper`);
        check(isTitlebarHidden(state), false,
            `managed ${side} titlebar wrapper`);
    }

    // A managed tile stays square and anchored by its owned state even when
    // a resize changed the client rectangle.
    {
        const resizedState = makeState({
            tileManaged: true,
            tileState: 'left',
            rect: {...left, width: 520, height: 700},
        });
        const d = computeFrameDecision(resizedState);
        check(d.halfTiled, true, 'managed left keeps its half tile');
        check(d.halfAnchor, 'left', 'managed left anchor from owned state');
        check(d.square, true, 'managed left stays square');
        check(d.tiled, true, 'managed left stays tiled');
        check(d.titlebarHidden, false, 'managed left keeps titlebar');
        check(isSideTiled(resizedState), true,
            'managed left sideTiled wrapper');
    }

    // Overlay modes keep their own transition flags on a managed tile.
    {
        const managedSliding = computeFrameDecision(makeState({
            chromeMode: 'sliding',
            tileManaged: true,
            tileState: 'right',
            rect: right,
        }));
        check(managedSliding.sliding, true, 'managed sliding mode active');
        check(managedSliding.square, true, 'managed sliding tile square');
        check(managedSliding.overlayMode, false,
            'closed managed sliding tile is not overlay');
        const managedOpen = computeFrameDecision(makeState({
            chromeMode: 'sliding',
            tileManaged: true,
            tileState: 'right',
            rect: right,
            slidingOpen: true,
        }));
        check(managedOpen.overlayMode, true,
            'open managed sliding tile uses overlay geometry');
        check(managedOpen.titlebarHidden, false,
            'open managed sliding tile keeps titlebar');
    }

    // CSD and untagged windows keep Mutter's native maximize and tiling.
    const always = computeFrameDecision(makeState({
        rect: maximizedRect,
        window: {maximized: true},
    }));
    check(always.tileState, 'none', 'native max has no owned tile state');
    check(always.tileManaged, false, 'native max is not managed');
    check(always.tiled, true, 'native max is tiled');
    check(always.square, true, 'native max is square');
    check(always.halfAnchor, null, 'native max has no half anchor');
    check(always.titlebarHidden, false, 'native max keeps titlebar');
    check(always.barAbove, true, 'native max reserved barAbove');

    for (const chromeMode of CHROME_MODES) {
        const inherited = computeFrameDecision(makeState({
            chromeMode,
            rect: maximizedRect,
            window: {maximized: true},
        }));
        check(inherited.tileState, 'none',
            `${chromeMode} native max tile state`);
        check(inherited.titlebarHidden, false,
            `${chromeMode} native max follows the mode titlebar`);
        check(inherited.barAbove, !overlayModes.has(chromeMode),
            `${chromeMode} native max barAbove`);
    }

    const normalSliding = computeFrameDecision(makeState({
        chromeMode: 'sliding',
        rect: maximizedRect,
        window: {maximized: true},
    }));
    check(normalSliding.titlebarHidden, false,
        'sliding mode keeps its titlebar on native maximize');
    check(normalSliding.hoverPollMode, true,
        'sliding mode keeps hover polling on native maximize');
    const slidingOpen = computeFrameDecision(makeState({
        chromeMode: 'sliding',
        rect: maximizedRect,
        window: {maximized: true},
        slidingOpen: true,
    }));
    check(slidingOpen.overlayMode, true,
        'open sliding bar uses overlay geometry on native maximize');
    check(slidingOpen.titlebarHidden, false,
        'open sliding bar keeps the titlebar visible');

    const normalCapsule = computeFrameDecision(makeState({
        chromeMode: 'capsule',
        rect: maximizedRect,
        window: {maximized: true},
    }));
    check(normalCapsule.titlebarHidden, false,
        'capsule mode keeps its titlebar on native maximize');
    check(normalCapsule.hoverPollMode, true,
        'capsule mode keeps hover polling on native maximize');

    // A native half tile whose rectangle is no longer a half keeps the
    // native tiled chrome and drops the half anchor.
    const resized = {...left, width: 520, height: 700};
    const resizedState = makeState({rect: resized,
        window: {maximizedVertically: true}});
    const held = computeFrameDecision(resizedState);
    check(held.halfTiled, false, 'resized native tile is not a half rect');
    check(held.halfAnchor, null, 'resized native tile has no anchor');
    check(held.square, true, 'resized native tile stays square');
    check(held.titlebarHidden, false,
        'resized native tile keeps default titlebar visible');
    check(held.overlayMode, false,
        'resized native tile keeps non-overlay titlebar geometry');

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
// each mode's own chrome. A tile state, never touching the top edge, decides
// the square/anchored tile geometry, and no mode hides the titlebar.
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

// Tiles never hide the titlebar; each mode keeps its own titlebar visibility
// and a window at the work-area top is never hidden just for touching it.
{
    for (const chromeMode of CHROME_MODES) {
        for (const tileState of ['maximized', 'left', 'right']) {
            check(isTitlebarHidden(makeState({
                chromeMode,
                tileManaged: true,
                tileState,
                rect: tileState === 'maximized'
                    ? {...WORK_AREA}
                    : {...RECT, x: 0, y: 24, width: 640, height: 776},
            })), false,
                `${chromeMode} managed ${tileState} keeps titlebar`);
        }
    }
    for (const window of [
        {maximized: true},
        {maximizedHorizontally: true},
        {maximizedVertically: true},
        {maximizedHorizontally: true, maximizedVertically: true},
    ]) {
        check(isTitlebarHidden(makeState({window})), false,
            `native tile keeps titlebar ${JSON.stringify(window)}`);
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
    check(isBarAbove(makeState({window: {maximized: true}})), true,
        'barAbove native maximized');
    check(isBarAbove(makeState({
        tileManaged: true,
        tileState: 'maximized',
    })), true, 'barAbove managed maximized reserved mode');
    check(isBarAbove(makeState({
        chromeMode: 'border',
        tileManaged: true,
        tileState: 'left',
    })), true, 'barAbove managed border tile');
    check(isBarAbove(makeState({
        chromeMode: 'sliding',
        tileManaged: true,
        tileState: 'left',
    })), false, 'barAbove managed sliding tile');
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
        'flat falls back to computed native square');
    const noCachedTile = makeState({
        tileManaged: true,
        tileState: 'left',
    });
    delete noCachedTile.square;
    check(isFlatTitlebar(noCachedTile), true,
        'flat falls back to owned tile square');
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
    })), false, 'default maximized titlebar stays above client');
    check(computeOverlayMode(makeState({
        window: {maximizedHorizontally: true},
    })), false, 'default horizontal tile titlebar stays above client');
    check(computeOverlayMode(makeState({
        window: {maximizedVertically: true},
    })), false, 'default vertical tile titlebar stays above client');
    check(computeOverlayMode(makeState({
        rect: {...RECT, x: 0, y: 24, width: 640, height: 776},
        window: {maximizedHorizontally: true, maximizedVertically: true},
    })), false, 'default native half tile stays above client');
    check(computeOverlayMode(makeState({
        tileManaged: true,
        tileState: 'maximized',
    })), false, 'closed managed max keeps reserved layout');
    check(computeOverlayMode(makeState({
        chromeMode: 'sliding',
        tileManaged: true,
        tileState: 'left',
        slideClosing: true,
    })), true, 'closing sliding tile uses overlay geometry');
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

// Maximized/tiled titlebar behavior across every mode, state and setting.
{
    const managedStates = ['maximized', 'left', 'right'];
    const overlayModes = new Set(['sliding', 'capsule', 'hover-transparent',
        'compact-overlay']);
    const configurableModes = new Set(['always', 'border']);
    const normalBehavior = {
        always: TITLEBAR_BEHAVIOR.RESERVED,
        border: TITLEBAR_BEHAVIOR.RESERVED,
        sliding: TITLEBAR_BEHAVIOR.SLIDING,
        capsule: TITLEBAR_BEHAVIOR.CAPSULE,
        'hover-transparent': TITLEBAR_BEHAVIOR.OVERLAY,
        'compact-overlay': TITLEBAR_BEHAVIOR.COMPACT_OVERLAY,
    };
    const tiledRect = state => {
        if (state === 'maximized')
            return {...WORK_AREA};
        return state === 'left'
            ? {x: 0, y: 24, width: 640, height: 776}
            : {x: 640, y: 24, width: 640, height: 776};
    };
    const comparedKeys = [
        'normalTitlebarBehavior', 'tiledTitlebarBehavior',
        'tiledTitlebarOverride', 'reserveStripForTiled', 'titlebarHidden',
        'hoverPollMode', 'barAbove', 'titlebarOverlayActive', 'square',
        'flatTitlebar', 'overlayMode', 'tileState', 'tiled',
    ];

    for (const chromeMode of CHROME_MODES) {
        const barHeight = chromeMode === 'border' ? 16 : 37;
        const configurable = configurableModes.has(chromeMode);
        for (const tileState of managedStates) {
            const base = {
                chromeMode,
                tileManaged: true,
                tileState,
                rect: tiledRect(tileState),
            };
            const inherit = computeFrameDecision(makeState({
                ...base,
                maximizedTitlebarMode: 'inherit',
            }));
            const label = `${chromeMode} ${tileState} inherit`;
            const target = computeTileTarget(tileState, WORK_AREA);
            check(inherit.maximizedTitlebarMode, 'inherit',
                `${label} setting mode`);
            check(inherit.normalTitlebarBehavior, normalBehavior[chromeMode],
                `${label} normal behavior`);
            check(inherit.tiledTitlebarBehavior, normalBehavior[chromeMode],
                `${label} tiled behavior equals normal`);
            check(inherit.tiledTitlebarOverride, false,
                `${label} no override`);
            check(inherit.reserveStripForTiled,
                configurableModes.has(chromeMode),
                `${label} reserve strip`);
            check(inherit.titlebarHidden, false, `${label} titlebar visible`);
            check(inherit.hoverPollMode, overlayModes.has(chromeMode),
                `${label} hover poll`);
            check(inherit.barAbove, !overlayModes.has(chromeMode),
                `${label} bar above`);
            check(inherit.square, true, `${label} square`);
            check(inherit.tiled, true, `${label} tiled`);
            checkRect(computeTileClientRect(tileState, WORK_AREA, {
                barHeight,
                reserveStrip: inherit.reserveStripForTiled,
            }), configurable
                ? {x: target.x, y: target.y + barHeight,
                    width: target.width, height: target.height - barHeight}
                : target, `${label} client rect`);

            const sliding = computeFrameDecision(makeState({
                ...base,
                maximizedTitlebarMode: 'sliding',
            }));
            const slidingLabel = `${chromeMode} ${tileState} sliding`;
            check(sliding.maximizedTitlebarMode, 'sliding',
                `${slidingLabel} setting mode`);
            check(sliding.normalTitlebarBehavior, normalBehavior[chromeMode],
                `${slidingLabel} normal behavior`);
            check(sliding.square, true, `${slidingLabel} square`);
            check(sliding.tiled, true, `${slidingLabel} tiled`);
            if (configurable) {
                check(sliding.tiledTitlebarBehavior,
                    TITLEBAR_BEHAVIOR.SLIDING,
                    `${slidingLabel} tiled behavior`);
                check(sliding.tiledTitlebarOverride, true,
                    `${slidingLabel} override`);
                check(sliding.reserveStripForTiled, false,
                    `${slidingLabel} drops reserved strip`);
                check(sliding.titlebarHidden, true,
                    `${slidingLabel} starts hidden`);
                check(sliding.hoverPollMode, true,
                    `${slidingLabel} polls pointer`);
                check(sliding.barAbove, false,
                    `${slidingLabel} bar is not reserved above`);
                check(sliding.overlayMode, false,
                    `${slidingLabel} keeps frame overlay transition local`);
                check(sliding.tiledTitlebarOpen, false,
                    `${slidingLabel} starts closed`);
                check(sliding.tiledTitlebarClosing, false,
                    `${slidingLabel} not closing`);
                checkRect(computeTileClientRect(tileState, WORK_AREA, {
                    barHeight,
                    reserveStrip: sliding.reserveStripForTiled,
                }), target, `${slidingLabel} client fills T`);

                for (const [name, flags, open, closing] of [
                    ['open', {tiledTitlebarOpen: true}, true, false],
                    ['closing', {tiledTitlebarClosing: true}, false, true],
                ]) {
                    const transition = computeFrameDecision(makeState({
                        ...base,
                        maximizedTitlebarMode: 'sliding',
                        ...flags,
                    }));
                    const tlabel = `${chromeMode} ${tileState} ${name}`;
                    check(transition.tiledTitlebarOverride, true,
                        `${tlabel} override`);
                    check(transition.reserveStripForTiled, false,
                        `${tlabel} reserve strip`);
                    check(transition.titlebarHidden, false,
                        `${tlabel} titlebar visible`);
                    check(transition.tiledTitlebarOpen, open,
                        `${tlabel} open flag`);
                    check(transition.tiledTitlebarClosing, closing,
                        `${tlabel} closing flag`);
                    check(transition.hoverPollMode, true,
                        `${tlabel} hover poll`);
                    check(transition.barAbove, false,
                        `${tlabel} bar above`);
                    check(transition.square, true, `${tlabel} square`);
                }
            } else {
                check(sliding.tiledTitlebarBehavior,
                    normalBehavior[chromeMode],
                    `${slidingLabel} tiled behavior equals normal`);
                check(sliding.tiledTitlebarOverride, false,
                    `${slidingLabel} ignores override`);
                check(sliding.reserveStripForTiled, false,
                    `${slidingLabel} reserve strip`);
                check(sliding.titlebarHidden, false,
                    `${slidingLabel} keeps normal titlebar`);
                for (const key of comparedKeys) {
                    check(sliding[key], inherit[key],
                        `${slidingLabel} ignores setting (${key})`);
                }
            }
        }
    }

    // Floating always/border keep their normal behaviour regardless of the
    // maximized-titlebar setting; other floating modes ignore it as well.
    // The resolved tiledTitlebarBehavior field still describes the derived
    // tiled behavior, but no floating decision uses it.
    const floatingKeys = comparedKeys.filter(key =>
        key !== 'tiledTitlebarBehavior');
    for (const chromeMode of CHROME_MODES) {
        const inherited = computeFrameDecision(makeState({
            chromeMode,
            maximizedTitlebarMode: 'inherit',
        }));
        const sliding = computeFrameDecision(makeState({
            chromeMode,
            maximizedTitlebarMode: 'sliding',
        }));
        for (const key of floatingKeys) {
            check(sliding[key], inherited[key],
                `${chromeMode} floating ignores setting (${key})`);
        }
        check(inherited.tiledTitlebarOverride, false,
            `${chromeMode} floating has no override`);
        check(inherited.reserveStripForTiled, false,
            `${chromeMode} floating has no tiled reserve`);
        check(inherited.titlebarHidden, false,
            `${chromeMode} floating keeps its titlebar`);
    }

    // Native maximize and half tiles derive the same behavior; untagged/CSD
    // windows keep the mode's normal or configured behavior without owned
    // tile state.
    for (const chromeMode of CHROME_MODES) {
        const configurable = configurableModes.has(chromeMode);
        const maxState = makeState({
            chromeMode,
            rect: {...WORK_AREA},
            window: {maximized: true},
            maximizedTitlebarMode: 'sliding',
        });
        const nativeMax = computeFrameDecision(maxState);
        check(nativeMax.tiled, true, `${chromeMode} native max is tiled`);
        check(nativeMax.tileManaged, false,
            `${chromeMode} native max is not managed`);
        check(nativeMax.tiledTitlebarOverride, configurable,
            `${chromeMode} native max override follows configurability`);
        check(nativeMax.reserveStripForTiled,
            configurableModes.has(chromeMode) && !configurable,
            `${chromeMode} native max reserve follows configurability`);
        check(nativeMax.titlebarHidden, configurable,
            `${chromeMode} native max hidden follows configurability`);
        const halfState = makeState({
            chromeMode,
            rect: {x: 0, y: 24, width: 640, height: 776},
            window: {maximizedVertically: true},
            maximizedTitlebarMode: 'sliding',
        });
        const nativeHalf = computeFrameDecision(halfState);
        check(nativeHalf.halfTiled, true, `${chromeMode} native half tiled`);
        check(nativeHalf.tiledTitlebarOverride, configurable,
            `${chromeMode} native half override follows configurability`);
    }

    // Window-fullscreen-to-window is not a tile and ignores the setting.
    for (const chromeMode of CHROME_MODES) {
        const full = computeFrameDecision(makeState({
            chromeMode,
            windowFullActive: true,
            window: {fullscreen: true},
            maximizedTitlebarMode: 'sliding',
        }));
        check(full.tiledTitlebarOverride, false,
            `${chromeMode} window-fullscreen ignores setting`);
        check(full.reserveStripForTiled, false,
            `${chromeMode} window-fullscreen no tiled reserve`);
        check(full.titlebarHidden, false,
            `${chromeMode} window-fullscreen titlebar visible`);
    }

    // Wrapper predicates match the decision fields.
    const alwaysOverride = makeState({
        tileManaged: true,
        tileState: 'left',
        maximizedTitlebarMode: 'sliding',
    });
    check(isTiledTitlebarOverride(alwaysOverride), true,
        'wrapper tiled titlebar override');
    check(isReserveStripForTiled(alwaysOverride), false,
        'wrapper tiled reserve strip off');
    check(isTitlebarHidden(alwaysOverride), true,
        'wrapper hidden sliding override');
    check(isBarAbove(alwaysOverride), false,
        'wrapper sliding override not barAbove');
    const alwaysInherit = makeState({
        tileManaged: true,
        tileState: 'left',
        maximizedTitlebarMode: 'inherit',
    });
    check(isTiledTitlebarOverride(alwaysInherit), false,
        'wrapper inherit no override');
    check(isReserveStripForTiled(alwaysInherit), true,
        'wrapper inherit reserve strip');
    check(isTitlebarHidden(alwaysInherit), false,
        'wrapper inherit titlebar visible');
    check(isBarAbove(alwaysInherit), true,
        'wrapper inherit barAbove');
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

    const sliding = makeState({chromeMode: 'sliding'});
    check(isSlidingMode(sliding), true, 'wrapper sliding true');
    check(isCompactMode(sliding), true, 'wrapper compact true');
}

console.log(`geometry: ${checks} checks passed`);
