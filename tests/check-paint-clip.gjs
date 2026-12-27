#!/usr/bin/env -S gjs -m
// Checks the shared redraw-clip helper without a Shell.
//
// The chrome and rounded-content effects map partial-redraw clips into actor
// space with redrawClip(). Clone paints use the clone's transform, not the
// source actor's cached stage transform, so the helper must decline them.
// This script prints one "ok"/"fail" line per check and exits non-zero on a
// failure.

import {
    clipTouchesBand,
    redrawClip,
    stageAlignedBasis,
} from '../extension/lib/chrome/paintClip.js';

let failures = 0;

function check(label, ok) {
    print(`${ok ? 'ok' : 'fail'} ${label}`);
    if (!ok)
        failures++;
}

function region(empty = false) {
    return {is_empty: () => empty};
}

function context(clip) {
    return {get_redraw_clip: () => clip};
}

function actor({
    clone = false,
    width = 100,
    height = 50,
    transformedSize = [100, 50],
    position = [20, 30],
    withCloneMethod = true,
} = {}) {
    const stub = {
        width,
        height,
        get_transformed_size: () => transformedSize,
        get_transformed_position: () => position,
    };
    if (withCloneMethod)
        stub.is_in_clone_paint = () => clone;
    return stub;
}

const normalRegion = region();
const normal = redrawClip(context(normalRegion), actor());
check('normal paint returns the stage-space clip',
    normal !== null && normal.region === normalRegion &&
        normal.ox === 20 && normal.oy === 30 &&
        normal.sx === 1 && normal.sy === 1);
check('clone paint declines the clip',
    redrawClip(context(region()), actor({clone: true})) === null);
check('actor without is_in_clone_paint still maps normally',
    redrawClip(context(normalRegion), actor({withCloneMethod: false}))?.ox === 20);
check('missing redraw clip returns null',
    redrawClip({}, actor()) === null &&
        redrawClip(context(null), actor()) === null);
check('empty redraw clip returns null',
    redrawClip(context(region(true)), actor()) === null);
check('transformed size mismatch returns null',
    redrawClip(context(region()), actor({transformedSize: [120, 50]})) === null &&
        redrawClip(context(region()), actor({transformedSize: [100]})) === null);
check('non-finite transformed position returns null',
    redrawClip(context(region()), actor({position: [NaN, 0]})) === null &&
        redrawClip(context(region()), actor({position: [0, Infinity]})) === null);
check('throwing paint context returns null',
    redrawClip({get_redraw_clip: () => { throw new Error('gone'); }}, actor()) ===
        null);
check('un-aligned paint transform declines the clip',
    redrawClip(context(normalRegion), actor(), {aligned: false}) === null);

function touches(result, width = 100, top = 3, height = 4) {
    let probed = null;
    const clip = {
        ox: 20, oy: 30, sx: 1, sy: 1,
        region: {
            is_empty: () => false,
            contains_rectangle: rect => {
                probed = {x: rect.x, y: rect.y,
                    width: rect.width, height: rect.height};
                return result;
            },
        },
    };
    const touched = clipTouchesBand(clip, {x: 0, y: 0, width: 0, height: 0},
        width, top, height);
    return {touched, probed};
}
const outBand = touches(0);
check('a clip outside the sampled band is skipped',
    outBand.touched === false);
check('the band is mapped to stage coordinates',
    outBand.probed.x === 20 && outBand.probed.y === 33 &&
        outBand.probed.width === 100 && outBand.probed.height === 4);
check('a clip overlapping the sampled band is sampled',
    touches(1).touched === true && touches(2).touched === true);
check('an unknown clip is sampled conservatively',
    clipTouchesBand(null, {x: 0, y: 0, width: 0, height: 0},
        100, 3, 4) === true);

check('translated projection is stage-aligned',
    stageAlignedBasis(20, 30, 120, 30, 20, 130));
check('fractional monitor scale is still axis-aligned',
    stageAlignedBasis(20, 30, 145, 30, 20, 155));
check('mirrored projection is not stage-aligned',
    !stageAlignedBasis(20, 30, -80, 30, 20, 130));
check('rotated projection is not stage-aligned',
    !stageAlignedBasis(20, 30, 120, 40, 20, 130) &&
    !stageAlignedBasis(20, 30, 120, 30, 10, 130));
check('sheared projection is not stage-aligned',
    !stageAlignedBasis(20, 30, 120, 31, 21, 130));
check('non-finite projection is not stage-aligned',
    !stageAlignedBasis(NaN, 30, 120, 30, 20, 130) &&
    !stageAlignedBasis(20, 30, 120, 30, 20, Infinity));

if (failures > 0) {
    print(`failures: ${failures}`);
    imports.system.exit(1);
}
