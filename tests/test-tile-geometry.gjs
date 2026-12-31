// Standalone pure-logic tests for lib/core/tileGeometry.js.
//
// Run with: gjs -m tests/test-tile-geometry.gjs
// No GNOME Shell, GI module or display is touched.

import {
    computeTileClientRect,
    computeTileTarget,
    deriveTileState,
    deriveTileStateFromNative,
    isHalfTiledRect,
    isTiledState,
    isTileMaximized,
    nextTileState,
    normalizeTileState,
    tileSideFor,
} from '../extension/lib/core/tileGeometry.js';

let checks = 0;

function assert(condition, label) {
    checks++;
    if (!condition)
        throw new Error(`FAIL: ${label}`);
}

function check(value, expected, label) {
    assert(value === expected,
        `${label}: expected ${JSON.stringify(expected)}, ` +
        `got ${JSON.stringify(value)}`);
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
const ODD_AREA = {x: 10, y: 20, width: 1279, height: 700};

// Tile targets cover the work area or exact halves with floor/remainder split.
{
    checkRect(computeTileTarget('maximized', WORK_AREA), WORK_AREA,
        'maximized target is the work area');
    checkRect(computeTileTarget('left', WORK_AREA),
        {x: 0, y: 24, width: 640, height: 776}, 'left half target');
    checkRect(computeTileTarget('right', WORK_AREA),
        {x: 640, y: 24, width: 640, height: 776}, 'right half target');

    checkRect(computeTileTarget('maximized', ODD_AREA), ODD_AREA,
        'odd max target');
    const oddLeft = computeTileTarget('left', ODD_AREA);
    const oddRight = computeTileTarget('right', ODD_AREA);
    checkRect(oddLeft, {x: 10, y: 20, width: 639, height: 700},
        'odd left half floors width');
    checkRect(oddRight, {x: 649, y: 20, width: 640, height: 700},
        'odd right half takes the remainder');
    check(oddLeft.x + oddLeft.width, oddRight.x,
        'odd halves have no gap or overlap');
    check(oddRight.x + oddRight.width, ODD_AREA.x + ODD_AREA.width,
        'right half ends on the work-area edge');

    // Named option object overload.
    checkRect(computeTileTarget({state: 'left', workArea: ODD_AREA}),
        oddLeft, 'left target option object');
    checkRect(computeTileTarget({state: 'maximized', workArea: WORK_AREA}),
        WORK_AREA, 'maximized target option object');

    // Invalid states and work areas produce no target.
    check(computeTileTarget('none', WORK_AREA), null, 'none has no target');
    check(computeTileTarget('bogus', WORK_AREA), null,
        'unknown state has no target');
    check(computeTileTarget('maximized', null), null, 'no work area');
    check(computeTileTarget('maximized', undefined), null,
        'missing work area');
    check(computeTileTarget('left', {x: 0, y: 0, width: 0, height: 500}),
        null, 'zero width work area');
    check(computeTileTarget('left', {x: 0, y: 0, width: 500, height: -1}),
        null, 'negative height work area');
    check(computeTileTarget('maximized',
        {x: NaN, y: 0, width: 500, height: 500}), null,
        'non-finite work area');
    check(computeTileTarget('maximized',
        {x: 0, y: 0, width: Infinity, height: 500}), null,
        'infinite work area');
}

// Reserved modes inset the client below the bar strip inside the target;
// overlay modes keep the client on the target.
{
    checkRect(computeTileClientRect('maximized', WORK_AREA, {
        barHeight: 37,
        reserveStrip: true,
    }), {x: 0, y: 61, width: 1280, height: 739},
    'reserved maximized client inset by bar height');
    checkRect(computeTileClientRect('left', WORK_AREA, {
        barHeight: 37,
        reserveStrip: true,
    }), {x: 0, y: 61, width: 640, height: 739},
    'reserved left client inset by bar height');
    checkRect(computeTileClientRect('right', ODD_AREA, {
        barHeight: 16,
        reserveStrip: true,
    }), {x: 649, y: 36, width: 640, height: 684},
    'reserved right client uses its own bar height');
    checkRect(computeTileClientRect('maximized', WORK_AREA,
        {reserveStrip: true}), WORK_AREA,
        'reserved client without a bar height equals target');

    checkRect(computeTileClientRect('maximized', WORK_AREA, {
        barHeight: 37,
        reserveStrip: false,
    }), WORK_AREA, 'overlay max client equals target');
    checkRect(computeTileClientRect('left', WORK_AREA, {
        barHeight: 37,
        reserveStrip: false,
    }), computeTileTarget('left', WORK_AREA),
    'overlay left client equals target');
    checkRect(computeTileClientRect('right', ODD_AREA, {
        barHeight: 16,
        reserveStrip: false,
    }), computeTileTarget('right', ODD_AREA),
    'overlay right client equals target');

    checkRect(computeTileClientRect('left', WORK_AREA, {
        barHeight: -10,
        reserveStrip: true,
    }), computeTileTarget('left', WORK_AREA),
    'negative bar height is clamped to zero');
    const nearEqualTarget = {x: 0, y: 0, width: 400, height: 38};
    const nearEqualClient = computeTileClientRect('maximized',
        nearEqualTarget, {barHeight: 37, reserveStrip: true});
    checkRect(nearEqualClient, {x: 0, y: 37, width: 400, height: 1},
        'a nearly equal bar leaves the last pixel inside the target');
    check(nearEqualClient.x >= nearEqualTarget.x &&
        nearEqualClient.y >= nearEqualTarget.y &&
        nearEqualClient.x + nearEqualClient.width <=
            nearEqualTarget.x + nearEqualTarget.width &&
        nearEqualClient.y + nearEqualClient.height <=
            nearEqualTarget.y + nearEqualTarget.height,
    true, 'the near-equal reserved client stays inside the target');
    // Reserved clients stay within T for every valid bar height below T.
    for (const barHeight of [0, 16, 37, 100]) {
        for (const state of ['maximized', 'left', 'right']) {
            const target = computeTileTarget(state, WORK_AREA);
            const client = computeTileClientRect(state, WORK_AREA,
                {barHeight, reserveStrip: true});
            check(client.x >= target.x &&
                client.y >= target.y &&
                client.x + client.width <= target.x + target.width &&
                client.y + client.height <= target.y + target.height,
            true, `reserved ${state} client with bar ${barHeight} is in T`);
        }
    }

    // Named option object overload.
    checkRect(computeTileClientRect({
        state: 'left',
        workArea: WORK_AREA,
        barHeight: 37,
        reserveStrip: true,
    }), {x: 0, y: 61, width: 640, height: 739},
    'client rect option object');
    check(computeTileClientRect('none', WORK_AREA), null,
        'none has no client rect');
    check(computeTileClientRect('left', null, {barHeight: 37}), null,
        'no work area has no client rect');
}

// deriveTileState translates native flags and rectangles into owned state.
{
    const left = computeTileTarget('left', WORK_AREA);
    const right = computeTileTarget('right', WORK_AREA);
    const oddLeft = computeTileTarget('left', ODD_AREA);
    const oddRight = computeTileTarget('right', ODD_AREA);

    check(deriveTileState({
        flags: {horizontal: true, vertical: true},
        rect: left,
        workArea: WORK_AREA,
    }), 'left', 'left half with both flags');
    check(deriveTileState({
        flags: {maximizedVertically: true},
        rect: left,
        workArea: WORK_AREA,
    }), 'left', 'left half with vertical flag only');
    check(deriveTileState({
        rect: right,
        maximizedVertically: true,
        workArea: WORK_AREA,
    }), 'right', 'right half with vertical field only');
    check(deriveTileState({
        flags: {horizontal: true, vertical: true},
        rect: right,
        workArea: WORK_AREA,
    }), 'right', 'right half with both flags');
    check(deriveTileState({
        flags: {vertical: true},
        rect: oddLeft,
        workArea: ODD_AREA,
    }), 'left', 'odd left half anchors left');
    check(deriveTileState({
        flags: {vertical: true},
        rect: oddRight,
        workArea: ODD_AREA,
    }), 'right', 'odd right half anchors right');

    check(deriveTileState({
        flags: {maximizedHorizontally: true, maximizedVertically: true},
        rect: {...WORK_AREA},
        workArea: WORK_AREA,
    }), 'maximized', 'both flags on the work area maximize');
    check(deriveTileState({
        maximized: true,
        rect: {x: 100, y: 100, width: 400, height: 300},
        workArea: WORK_AREA,
    }), 'maximized', 'maximized flag wins over rect');
    check(deriveTileState({
        flags: {horizontal: true, vertical: true},
    }), 'maximized', 'both flags without a rect maximize');
    check(deriveTileState({
        window: {maximizedHorizontally: true, maximizedVertically: true},
    }), 'maximized', 'window flags maximize');

    // Half anchors require the vertical flag; horizontal or no flags restore.
    check(deriveTileState({
        flags: {maximizedHorizontally: true},
        rect: left,
        workArea: WORK_AREA,
    }), 'none', 'horizontal flag alone restores');
    check(deriveTileState({
        rect: left,
        workArea: WORK_AREA,
    }), 'none', 'half rect without flags restores');
    check(deriveTileState({
        flags: {maximizedVertically: true},
        rect: {...WORK_AREA},
        workArea: WORK_AREA,
    }), 'none', 'vertical flag on full area restores');
    check(deriveTileState({
        flags: {maximizedVertically: true},
        rect: left,
        workArea: null,
    }), 'none', 'vertical flag without work area restores');
    check(deriveTileState({}), 'none', 'empty input restores');
    check(deriveTileState(), 'none', 'missing input restores');

    // Zero tolerance rejects an odd half that is half a pixel off.
    check(deriveTileState({
        flags: {vertical: true},
        rect: oddLeft,
        workArea: ODD_AREA,
        tolerance: 0,
    }), 'none', 'strict tolerance rejects odd half');

    check(deriveTileStateFromNative({
        flags: {vertical: true},
        rect: right,
        workArea: WORK_AREA,
    }), 'right', 'native alias derives the same state');
}

// State helpers and toggle transitions.
{
    check(normalizeTileState('maximized'), 'maximized', 'normalize max');
    check(normalizeTileState('left'), 'left', 'normalize left');
    check(normalizeTileState('right'), 'right', 'normalize right');
    check(normalizeTileState('none'), 'none', 'normalize none');
    check(normalizeTileState('bogus'), 'none', 'normalize unknown');
    check(normalizeTileState(undefined), 'none', 'normalize undefined');

    check(isTiledState('none'), false, 'none is not tiled');
    check(isTiledState('maximized'), true, 'maximized is tiled');
    check(isTiledState('left'), true, 'left is tiled');
    check(isTiledState('bogus'), false, 'unknown is not tiled');
    check(isTileMaximized('maximized'), true, 'maximized helper');
    check(isTileMaximized('left'), false, 'left is not maximized');
    check(tileSideFor('left'), 'left', 'left side');
    check(tileSideFor('right'), 'right', 'right side');
    check(tileSideFor('maximized'), null, 'maximized has no side');
    check(tileSideFor('none'), null, 'none has no side');

    check(nextTileState('none', 'maximize'), 'maximized',
        'maximize from none');
    check(nextTileState('maximized', 'maximize'), 'none',
        'maximize toggles back to none');
    check(nextTileState('left', 'left'), 'none', 'left toggles back');
    check(nextTileState('right', 'right'), 'none', 'right toggles back');
    check(nextTileState('none', 'left'), 'left', 'left from none');
    check(nextTileState('none', 'right'), 'right', 'right from none');
    check(nextTileState('left', 'right'), 'right', 'left switches right');
    check(nextTileState('right', 'left'), 'left', 'right switches left');
    check(nextTileState('maximized', 'left'), 'left',
        'maximize switches to left');
    check(nextTileState('left', 'maximize'), 'maximized',
        'left switches to maximized');
    check(nextTileState('left', 'bogus'), 'left', 'unknown action keeps');
    check(nextTileState('bogus', 'maximize'), 'maximized',
        'unknown state normalizes before toggle');
    check(nextTileState('bogus', 'bogus'), 'none',
        'unknown state and action normalize to none');
}

// Half-rect helpers share the same anchor tolerance.
{
    check(isHalfTiledRect({x: 0, y: 24, width: 640, height: 776},
        WORK_AREA), true, 'even left half rect');
    check(isHalfTiledRect({x: 640, y: 24, width: 640, height: 776},
        WORK_AREA), true, 'even right half rect');
    check(isHalfTiledRect({x: 10, y: 20, width: 639, height: 700},
        ODD_AREA), true, 'odd left half rect');
    check(isHalfTiledRect({x: 649, y: 20, width: 640, height: 700},
        ODD_AREA), true, 'odd right half rect');
}

console.log(`tile-geometry: ${checks} checks passed`);
