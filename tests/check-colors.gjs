#!/usr/bin/env -S gjs -m
// Checks the content-colour derivation without a Shell.
//
// The sampler needs a compositor, but the palette it feeds is pure: this
// script pins the average colours, the light/dark boundary and the colour
// arithmetic. It prints one "ok"/"fail" line per check and exits non-zero on
// a failure.

import GdkPixbuf from 'gi://GdkPixbuf';

import {
    analyzeStripSummary,
    analyzeTopStrip,
    confirmSampleKind,
    decideSample,
    stripMotion,
    stripVerdict,
} from '../extension/lib/color/colourSample.js';
import {
    DAMAGE_SETTLE_MS,
    GPU_SAMPLE_INTERVAL_MS,
    REALTIME_SAMPLE_MS,
    damageSampleDelay,
} from '../extension/lib/color/sampleCadence.js';
import {
    borderShift,
    chromeContrast,
    deriveChromeColors,
    luminance,
    mix,
    parseCssColor,
    sampledChromePalette,
    shiftColor,
    toHex,
} from '../extension/lib/style/contentColors.js';
import {MAX_STRIP_ROWS} from '../extension/lib/color/topStripShader.js';

let failures = 0;

function check(label, ok) {
    print(`${ok ? 'ok' : 'fail'} ${label}`);
    if (!ok)
        failures++;
}

function same(label, actual, expected) {
    check(`${label} (${actual} = ${expected})`, actual === expected);
}

const dark = deriveChromeColors({r: 36, g: 52, b: 71});
check('a dark window gets the dark chrome', dark.dark === true);
same('the dark titlebar is a shade of the content', dark.titlebarBg, '#17222e');
same('the dark titlebar uses white text', dark.titlebarFg, '#ffffff');

const light = deriveChromeColors({r: 245, g: 245, b: 245});
check('a light window gets the light chrome', light.dark === false);
same('the light titlebar is a shade of the content', light.titlebarBg,
    '#fafafa');
same('the light titlebar uses dark text', light.titlebarFg, '#1e1e1e');

const black = deriveChromeColors({r: 0, g: 0, b: 0});
check('black content is dark chrome', black.dark === true);
same('black content keeps a black titlebar', black.titlebarBg, '#000000');

const fixedPalette = sampledChromePalette({
    color: {r: 36, g: 52, b: 71},
    average: {r: 200, g: 200, b: 200},
    coverage: 0.8,
}, true);
check('a fixed strip uses its leading shade', fixedPalette.titlebarBg === '#243447' &&
    fixedPalette.uniform === true && fixedPalette.dark === true);
const busyPalette = sampledChromePalette({
    color: {r: 0, g: 0, b: 0},
    average: {r: 128, g: 128, b: 128},
    coverage: 0.2,
}, false);
check('a busy strip uses its overall average shade',
    busyPalette.titlebarBg === '#535353' &&
    busyPalette.titlebarFg === '#ffffff' &&
    busyPalette.dark === true && busyPalette.uniform === false);
const lightBusyPalette = sampledChromePalette({
    color: {r: 0, g: 0, b: 0},
    average: {r: 255, g: 204, b: 0},
    coverage: 0.2,
}, false);
check('a light busy strip picks the light palette',
    lightBusyPalette.titlebarBg === '#ffe680' &&
    lightBusyPalette.titlebarFg === '#1e1e1e' &&
    lightBusyPalette.dark === false);
const partitionMarker = {segments: []};
const partitionPalette = sampledChromePalette({
    color: {r: 36, g: 52, b: 71},
    average: {r: 36, g: 52, b: 71},
    coverage: 0.8,
}, true, partitionMarker);
check('a partition palette keeps its partition data',
    partitionPalette.partition === partitionMarker);

const yellow = deriveChromeColors({r: 255, g: 204, b: 0});
check('yellow content is light chrome', yellow.dark === false);
same('yellow content is brightened for the titlebar', yellow.titlebarBg,
    '#ffe680');

const grey = deriveChromeColors({r: 128, g: 128, b: 128});
check('mid grey stays on the dark chrome', grey.dark === true);
same('mid grey is darkened for the titlebar', grey.titlebarBg, '#535353');

check('the luminance order is white > yellow > red > black',
    luminance({r: 255, g: 255, b: 255}) > luminance({r: 255, g: 204, b: 0}) &&
    luminance({r: 255, g: 204, b: 0}) > luminance({r: 255, g: 0, b: 0}) &&
    luminance({r: 255, g: 0, b: 0}) > luminance({r: 0, g: 0, b: 0}));
check('the grey luminance matches sRGB',
    Math.abs(luminance({r: 128, g: 128, b: 128}) - 0.2159) < 0.001);

same('mix at 0 keeps the colour',
    toHex(mix({r: 10, g: 20, b: 30}, {r: 255, g: 255, b: 255}, 0)),
    '#0a141e');
same('mix at 1 returns the other colour',
    toHex(mix({r: 10, g: 20, b: 30}, {r: 255, g: 255, b: 255}, 1)),
    '#ffffff');
same('toHex clamps out-of-range channels',
    toHex({r: -10, g: 300, b: 12.6}), '#00ff0d');
same('missing channels read as black',
    deriveChromeColors({r: 12}).titlebarBg, '#080000');

check('parseCssColor reads a hex colour', (() => {
    const c = parseCssColor('#3584e4');
    return c.r === 0x35 && c.g === 0x84 && c.b === 0xe4;
})());
check('parseCssColor expands a short hex colour', (() => {
    const c = parseCssColor('#abc');
    return c.r === 0xaa && c.g === 0xbb && c.b === 0xcc;
})());
check('parseCssColor reads the RGB of a long hex colour', (() => {
    const c = parseCssColor('#11223344');
    return c.r === 0x11 && c.g === 0x22 && c.b === 0x33;
})());
check('parseCssColor reads the comma rgba form', (() => {
    const c = parseCssColor('rgba(0, 0, 6, 0.5)');
    return c.r === 0 && c.g === 0 && c.b === 6 &&
        Math.abs(c.a - 0.5) < 0.001;
})());
check('parseCssColor reads a percentage alpha', (() => {
    const c = parseCssColor('rgb(0 0 6 / 80%)');
    return Math.abs(c.a - 0.8) < 0.001;
})());
check('a translucent white rim shifts a dark background up', (() => {
    const shift = borderShift('#202020', 'rgba(255, 255, 255, 0.07)');
    return shift.r === 16 && shift.g === 16 && shift.b === 16;
})());
check('the shifted rim follows the sampled background', (() => {
    const shift = borderShift('#202020', 'rgba(255, 255, 255, 0.07)');
    const rim = shiftColor('#243447', shift);
    return rim.r === 52 && rim.g === 68 && rim.b === 87;
})());
check('a translucent black rim darkens a light background', (() => {
    const shift = borderShift('#f0f0f0', 'rgba(0, 0, 0, 0.2)');
    return shift.r === -48 && shift.g === -48 && shift.b === -48;
})());
check('parseCssColor reads GTK rgb with a slash', (() => {
    const c = parseCssColor('rgb(0 0 6 / 80%)');
    return c.r === 0 && c.g === 0 && c.b === 6;
})());
same('parseCssColor drops a keyword', parseCssColor('white'), null);
same('parseCssColor drops a var() reference',
    parseCssColor('var(--headerbar-fg-color)'), null);
same('parseCssColor drops a malformed hex', parseCssColor('#12345'), null);

same('white titlebar text draws on-dark controls',
    chromeContrast('#ffffff'), 'on-dark');
same('dark titlebar text draws on-light controls',
    chromeContrast('#1e1e1e'), 'on-light');
same('an unreadable foreground keeps the theme controls',
    chromeContrast(null), null);

// The sampled titlebar: a solid top edge supplies its exact colour, a
// uniformly translucent one keeps its colour and alpha, and a photo-like
// strip stays a mask.
function strip(r, g, b, a = 255) {
    const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8,
        16, 4);
    pixbuf.fill((((r << 24) | (g << 16) | (b << 8) | a) >>> 0));
    return pixbuf;
}
const solidStrip = analyzeTopStrip(strip(0x24, 0x34, 0x47));
check('a solid top strip is a fixed colour', solidStrip.uniform === true);
check('a solid top strip is unambiguous',
    solidStrip.stable === 'uniform');
check('the fixed colour is the strip colour', (() => {
    const c = solidStrip.color;
    return c.r === 0x24 && c.g === 0x34 && c.b === 0x47;
})());
same('a solid strip is fully covered', solidStrip.coverage, 1);
check('a solid strip is opaque', solidStrip.alpha === 1);
const nearOpaqueStrip = analyzeTopStrip(strip(0x24, 0x34, 0x47, 250));
check('a near-opaque strip is still a fixed colour',
    nearOpaqueStrip.uniform === true);
const translucentStrip = analyzeTopStrip(strip(0x24, 0x34, 0x47, 128));
check('a translucent strip is still a fixed colour',
    translucentStrip.uniform === true);
check('the translucent strip keeps its colour', (() => {
    const c = translucentStrip.color;
    return c.r === 0x24 && c.g === 0x34 && c.b === 0x47 && c.a === 128;
})());
check('the translucent strip alpha is read',
    Math.abs(translucentStrip.alpha - 0.5) < 0.01);
check('a translucent strip is unambiguous',
    translucentStrip.stable === 'uniform');
const mixedAlpha = strip(0x24, 0x34, 0x47);
mixedAlpha.new_subpixbuf(4, 0, 8, 4).fill(0x24344780);
const mixedAlphaStrip = analyzeTopStrip(mixedAlpha);
check('varying alpha splits the colour families',
    mixedAlphaStrip.uniform === false);
check('varying alpha is clearly a mask',
    mixedAlphaStrip.stable === 'pattern');
const split = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8,
    64, 4);
split.fill(0x000000ff);
const right = split.new_subpixbuf(32, 0, 32, 4);
right.fill(0xffffffff);
const splitStrip = analyzeTopStrip(split);
// Two flat colour bands are a sidebar + content layout even at a 50/50
// split: the decision is the flat colour-band count, never a width ratio.
check('a two-tone flat split is a sidebar partition',
    splitStrip.uniform === true && splitStrip.stable === 'uniform');
check('a two-tone flat split has half coverage',
    Math.abs(splitStrip.coverage - 0.5) < 0.01);
check('a two-tone split has no divider band',
    splitStrip.partition?.segments.length === 2 &&
    splitStrip.partition?.border === null);
same('analyzing a fully transparent strip fails',
    analyzeTopStrip(strip(0, 0, 0, 0)), null);

// A flat sidebar + divider + content strip is a fixed application layout,
// not a two-tone photo. The sidebar may sit on either physical side (RTL or
// a right-hand sidebar); the frame carries the sampled divider into the
// titlebar.
function bands(list, width = 64, height = 4) {
    const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8,
        width, height);
    for (const [x1, x2, colour] of list) {
        const part = pixbuf.new_subpixbuf(x1, 0, x2 - x1, height);
        part.fill(colour);
    }
    return pixbuf;
}
const sidebarLtr = analyzeTopStrip(bands([
    [0, 14, 0x1d2329ff],
    [14, 16, 0x3c4650ff],
    [16, 64, 0x252d36ff],
]));
check('a flat sidebar + border + content strip is a fixed colour',
    sidebarLtr.uniform === true && sidebarLtr.stable === 'uniform');
check('the sidebar layout is detected',
    Boolean(sidebarLtr.partition));
check('the LTR sidebar is on the left',
    sidebarLtr.partition?.sidebarOnLeft === true);
check('the sidebar layout has sidebar, border and content segments',
    sidebarLtr.partition?.segments.length === 3 &&
    sidebarLtr.partition.segments[0].role === 'sidebar' &&
    sidebarLtr.partition.segments[1].role === 'border' &&
    sidebarLtr.partition.segments[2].role === 'content');
check('the sampled sidebar colour is kept', (() => {
    const c = sidebarLtr.partition?.sidebar.color;
    return c?.r === 0x1d && c?.g === 0x23 && c?.b === 0x29;
})());
check('the sampled border colour is inherited', (() => {
    const c = sidebarLtr.partition?.border?.color;
    return c?.r === 0x3c && c?.g === 0x46 && c?.b === 0x50;
})());
check('the sampled content colour is kept', (() => {
    const c = sidebarLtr.partition?.content.color;
    return c?.r === 0x25 && c?.g === 0x2d && c?.b === 0x36;
})());
check('the LTR divider column is measured', (() => {
    const b = sidebarLtr.partition?.border;
    return b && Math.abs(b.start - 14 / 64) < 0.001 &&
        Math.abs(b.end - 16 / 64) < 0.001;
})());
const sidebarRtl = analyzeTopStrip(bands([
    [0, 48, 0x252d36ff],
    [48, 50, 0x3c4650ff],
    [50, 64, 0x1d2329ff],
]));
check('a right-hand (RTL) sidebar is detected',
    sidebarRtl.uniform === true &&
    sidebarRtl.partition?.sidebarOnLeft === false);
check('the RTL sidebar keeps the content on the left and sidebar on the right',
    sidebarRtl.partition?.segments[0].role === 'content' &&
    sidebarRtl.partition?.segments[2].role === 'sidebar' &&
    sidebarRtl.partition?.border?.color.r === 0x3c);
const sidebarNoBorder = analyzeTopStrip(bands([
    [0, 14, 0x1d2329ff],
    [14, 64, 0x252d36ff],
]));
check('a two-band sidebar without a divider still partitions',
    sidebarNoBorder.uniform === true &&
    sidebarNoBorder.partition?.segments.length === 2 &&
    sidebarNoBorder.partition?.border === null);
const wideSidebar = analyzeTopStrip(bands([
    [0, 44, 0x1d2329ff],
    [44, 64, 0x252d36ff],
]));
const padded = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8,
    68, 8);
padded.fill(0x00000000);
padded.new_subpixbuf(2, 2, 14, 4).fill(0x1d2329ff);
padded.new_subpixbuf(16, 2, 2, 4).fill(0x3c4650ff);
padded.new_subpixbuf(18, 2, 48, 4).fill(0x252d36ff);
const paddedStrip = analyzeTopStrip(padded);
check('transparent padding around the top edge does not hide the partition',
    paddedStrip.partition?.segments.length === 3 &&
    paddedStrip.partition?.sidebar.color.r === 0x1d &&
    paddedStrip.partition?.content.color.r === 0x25);
check('the padded partition measures the visible opaque span',
    (() => {
        const b = paddedStrip.partition?.border;
        return b && Math.abs(b.start - 14 / 64) < 0.001 &&
            Math.abs(b.end - 16 / 64) < 0.001;
    })());
check('a sidebar wider than the content still partitions',
    wideSidebar.partition?.segments.length === 2 &&
    wideSidebar.partition?.segments[0].color.r === 0x1d &&
    wideSidebar.partition?.segments[1].color.r === 0x25);
const fourBands = analyzeTopStrip(bands([
    [0, 14, 0x1d2329ff],
    [14, 20, 0x3c4650ff],
    [20, 34, 0x2f3a44ff],
    [34, 64, 0x252d36ff],
]));
check('more than three flat colour bands are not a sidebar partition',
    fourBands.partition === null);
// A 1 px separator can sit inside one flat side too: a code editor's
// activity bar and active tab share a background with a border column
// between them, before the tab strip's colour and its own divider. The wide
// same-colour band belongs to that side, not to the divider.
const internalDivider = analyzeTopStrip(bands([
    [0, 8, 0x212830ff],
    [8, 9, 0x3d444dff],
    [9, 20, 0x21282fff],
    [20, 21, 0x3d444dff],
    [21, 64, 0x151b23ff],
], 64, 4));
check('a side band with an internal separator still partitions',
    Boolean(internalDivider.partition) && internalDivider.uniform === true);
check('the internal separator does not stretch into the divider', (() => {
    const p = internalDivider.partition;
    const b = p?.border;
    return p?.segments.length === 3 &&
        p.segments[0].role === 'sidebar' &&
        p.segments[0].color.r === 0x21 &&
        Math.abs(p.segments[0].end - 20 / 64) < 0.001 &&
        b && Math.abs(b.start - 20 / 64) < 0.001 &&
        Math.abs(b.end - 21 / 64) < 0.001 &&
        b.color.r === 0x3d &&
        p.segments[2].role === 'content' &&
        p.segments[2].color.r === 0x15 &&
        Math.abs(p.segments[2].start - 21 / 64) < 0.001;
})());

// A wide middle band (for example an active tab between an editor's activity
// bar and tab strip) is not a divider: the titlebar keeps two colour blocks
// and folds the band into the side it resembles.
const wideMiddle = analyzeTopStrip(bands([
    [0, 7, 0x333333ff],
    [7, 24, 0x1e1e1eff],
    [24, 64, 0x252526ff],
], 64, 4));
check('a wide middle band still makes a fixed sidebar layout',
    wideMiddle.uniform === true && wideMiddle.stable === 'uniform');
check('a wide middle band renders only two colour blocks',
    wideMiddle.partition?.segments.length === 2 &&
    wideMiddle.partition?.border === null);
check('a wide middle band folds into the closer content block', (() => {
    const p = wideMiddle.partition;
    return p?.segments[0].role === 'sidebar' &&
        p.segments[0].color.r === 0x33 &&
        Math.abs(p.segments[0].end - 7 / 64) < 0.001 &&
        p.segments[1].role === 'content' &&
        p.segments[1].color.r === 0x25 &&
        Math.abs(p.segments[1].start - 7 / 64) < 0.001;
})());

// The GPU path replaces the full strip pixbuf with a two-row column summary
// and a 16x4 grid. Build the summary the shader would emit and pin the trim
// and partition decoding.
function columnSummary(columns) {
    const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8,
        columns.length, 3);
    pixbuf.fill(0x000000ff);
    for (let x = 0; x < columns.length; x++) {
        const column = columns[x];
        if (!column)
            continue;
        const {r, g, b, a = 255, maxAlpha = a} = column;
        pixbuf.new_subpixbuf(x, 0, 1, 1).fill(
            (((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0));
        const meta = column.agree + column.opaque * 64 +
            column.minY * 4096 + column.maxY * 262144;
        const b0 = meta & 0xff;
        const b1 = (meta >> 8) & 0xff;
        const b2 = (meta >> 16) & 0xff;
        pixbuf.new_subpixbuf(x, 1, 1, 1).fill(
            (((b0 << 24) | (b1 << 16) | (b2 << 8) | 0xff) >>> 0));
        pixbuf.new_subpixbuf(x, 2, 1, 1).fill(
            (((a << 24) | (maxAlpha << 16) | 0xff) >>> 0));
    }
    return pixbuf;
}
function summaryColumn(colour, agree, opaque, minY, maxY, alpha = 255,
    maxAlpha = alpha) {
    return {
        r: (colour >> 24) & 0xff,
        g: (colour >> 16) & 0xff,
        b: (colour >> 8) & 0xff,
        a: alpha,
        maxAlpha,
        agree,
        opaque,
        minY,
        maxY,
    };
}
const summaryColumns = [];
for (let x = 0; x < 64; x++) {
    const colour = x < 14 ? 0x1d2329ff
        : (x < 16 ? 0x3c4650ff : 0x252d36ff);
    summaryColumns.push(summaryColumn(colour, 4, 4, 0, 3));
}
const summaryStrip = analyzeStripSummary(columnSummary(summaryColumns));
check('a column summary keeps the sidebar partition', (() => {
    const p = summaryStrip?.partition;
    return p?.segments.length === 3 &&
        p.segments[0].role === 'sidebar' &&
        p.segments[0].color.r === 0x1d &&
        Math.abs(p.segments[1].start - 14 / 64) < 0.001 &&
        Math.abs(p.segments[1].end - 16 / 64) < 0.001 &&
        p.segments[1].color.r === 0x3c &&
        p.segments[2].role === 'content' &&
        p.segments[2].color.r === 0x25;
})());
check('a column summary keeps the full trim rectangle',
    summaryStrip?.trim.x === 0 && summaryStrip?.trim.y === 0 &&
    summaryStrip?.trim.width === 64 && summaryStrip?.trim.height === 4);
const paddedColumns = [];
for (let x = 0; x < 68; x++) {
    if (x < 2 || x >= 66) {
        paddedColumns.push(null);
        continue;
    }
    const local = x - 2;
    const colour = local < 14 ? 0x1d2329ff
        : (local < 16 ? 0x3c4650ff : 0x252d36ff);
    paddedColumns.push(summaryColumn(colour, 13, 19, 5, 23));
}
const paddedSummary = analyzeStripSummary(columnSummary(paddedColumns));
check('a column summary trims transparent padding', (() => {
    const t = paddedSummary?.trim;
    return t && t.x === 2 && t.y === 5 && t.width === 64 && t.height === 19;
})());
check('the packed summary metadata round-trips large counts', (() => {
    const p = paddedSummary?.partition;
    return p?.segments.length === 3 &&
        p.segments[0].role === 'sidebar' &&
        Math.abs(p.segments[1].start - 14 / 64) < 0.001 &&
        Math.abs(p.segments[1].end - 16 / 64) < 0.001;
})());
const translucentColumns = [];
for (let x = 0; x < 66; x++) {
    if (x === 0 || x === 65) {
        translucentColumns.push(summaryColumn(0x1d2329ff, 4, 4, 0, 3,
            20, 20));
        continue;
    }
    const local = x - 1;
    const colour = local < 14 ? 0x1d2329ff
        : (local < 16 ? 0x3c4650ff : 0x252d36ff);
    translucentColumns.push(summaryColumn(colour, 4, 4, 0, 3, 128, 128));
}
const translucentSummary = analyzeStripSummary(
    columnSummary(translucentColumns));
check('a column summary trims alpha-relative padding', (() => {
    const t = translucentSummary?.trim;
    return t && t.x === 1 && t.width === 64;
})());
check('a translucent column summary keeps its partition alpha', (() => {
    const p = translucentSummary?.partition;
    return p?.segments.length === 3 &&
        p.segments[0].color.a === 128 &&
        p.segments[2].color.a === 128;
})());
same('the column summary keeps the 32-row strip cap',
    MAX_STRIP_ROWS, 32);
const fullColumns = [];
for (let x = 0; x < 64; x++) {
    const colour = x < 16 ? 0x1d2329ff : 0x252d36ff;
    fullColumns.push(summaryColumn(colour, MAX_STRIP_ROWS, MAX_STRIP_ROWS,
        0, MAX_STRIP_ROWS - 1));
}
const fullSummary = analyzeStripSummary(columnSummary(fullColumns));
check('a full 32-row column summary round-trips medians and bounds', (() => {
    const p = fullSummary?.partition;
    const t = fullSummary?.trim;
    return t && t.height === MAX_STRIP_ROWS &&
        p?.segments.length === 2 &&
        p.segments[0].color.r === 0x1d &&
        p.segments[1].color.r === 0x25;
})());
function agreementSummary(agree, opaque) {
    const columns = [];
    for (let x = 0; x < 64; x++) {
        const colour = x < 16 ? 0x1d2329ff : 0x252d36ff;
        columns.push(summaryColumn(colour, agree, opaque, 0, 3));
    }
    return analyzeStripSummary(columnSummary(columns));
}
check('a column summary rejects non-flat agreement',
    agreementSummary(2, 4)?.partition == null);
check('a column summary keeps a 60% flat partition',
    Boolean(agreementSummary(3, 4)?.partition));

// A titlebar is mostly one background with a lighter active tab, tab labels
// and a couple of icons on it. The background must still count as the main
// colour; a photo has several similar shares and no leader.
function tiled(base, patches) {
    const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8,
        16, 4);
    pixbuf.fill(base);
    for (const [x, y, width, height, color] of patches) {
        const patch = pixbuf.new_subpixbuf(x, y, width, height);
        patch.fill(color);
    }
    return pixbuf;
}
const tab = analyzeTopStrip(tiled(0x181818ff, [
    [0, 0, 3, 4, 0x252525ff],
    [15, 0, 1, 1, 0x0b4877ff],
    [15, 1, 1, 1, 0x0f3756ff],
]));
check('a tab bar with a lighter active tab is a fixed colour',
    tab.uniform === true);
check('the tab bar keeps its background colour',
    tab.color.r === 0x18 && tab.color.g === 0x18 && tab.color.b === 0x18);
check('the tab bar has a clear colour leader',
    tab.coverage > 0.7 && tab.runnerUp < 0.25);

// The same shape at the borderline coverage seen on a live Code window: a
// 44 % background, a 20 % second shade and text. The leader still wins.
const busy = analyzeTopStrip(tiled(0xf9efc5ff, [
    [0, 0, 13, 1, 0xd0c8a0ff],
    [0, 1, 12, 1, 0x202020ff],
    [0, 2, 11, 1, 0x2a5a8aff],
]));
check('a busy titlebar with a 44 % background is a fixed colour',
    busy.uniform === true);
check('the busy titlebar keeps the background colour',
    busy.color.r === 0xf9 && busy.color.g === 0xef && busy.color.b === 0xc5);
check('a busy titlebar is unambiguous',
    busy.stable === 'uniform');
// Structural, not a leader ratio: a photo can have a 75 % sky and still be a
// mask because the clouds change the colour along x in every row.
const photo = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, 16, 4);
photo.fill(0x5a8fbfff);
for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 16; x++) {
        if ((x + y * 3) % 4 === 0) {
            const cell = photo.new_subpixbuf(x, y, 1, 1);
            cell.fill(x % 8 < 4 ? 0xdfe8f0ff : 0x8899aaff);
        }
    }
}
const photoStrip = analyzeTopStrip(photo);
check('a dominant sky with clouds is not a fixed colour',
    photoStrip.uniform === false);
check('a photo-like top is clearly a mask',
    photoStrip.stable === 'pattern');
check('the photo has many transitions along x',
    photoStrip.transitions >= 6);

// Every colour has a low share: no background to tint.
const confetti = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8,
    16, 4);
// Clearly different colours: no shade family can cover them.
const palette = [0xe01b24ff, 0x2ec27eff, 0x3584e4ff, 0xf6d32dff,
    0x9141acff, 0x00ffffff, 0x000000ff, 0xff7800ff];
for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 16; x++) {
        const cell = confetti.new_subpixbuf(x, y, 1, 1);
        cell.fill(palette[(x + y) % palette.length]);
    }
}
const confettiStrip = analyzeTopStrip(confetti);
check('a strip with only low shares is not a fixed colour',
    confettiStrip.uniform === false);
check('a low-share strip has many colours', confettiStrip.colors >= 6);
check('a low-share strip is clearly a mask',
    confettiStrip.stable === 'pattern');
// A UI paints one colour family in several close teal shades. They merge, the
// leading shade becomes the bar colour, and the strip is not a photo.
const shades = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8,
    16, 4);
const teal = [0x00232dff, 0x002b36ff, 0x073642ff, 0x00212bff,
    0x0a3a42ff, 0x0d4550ff, 0x00252ffff, 0x082e38ff];
for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 16; x++) {
        const cell = shades.new_subpixbuf(x, y, 1, 1);
        cell.fill(teal[(x + y * 3) % teal.length]);
    }
}
const shadeStrip = analyzeTopStrip(shades);
check('close UI shades join one colour family', shadeStrip.colors <= 4);
check('a family of close shades is a fixed colour',
    shadeStrip.uniform === true);
check('a family of close shades is unambiguous',
    shadeStrip.stable === 'uniform');

const steadyTop = analyzeTopStrip(strip(0x24, 0x34, 0x47));
const steadyAgain = analyzeTopStrip(strip(0x24, 0x34, 0x47));
check('a steady strip has no motion between samples',
    stripMotion(steadyTop.cells, steadyAgain.cells) === 0);
check('a steady fixed colour keeps the reserved look',
    stripVerdict(steadyAgain, steadyTop.cells).stable === 'uniform');

// A video's top edge can be one dark band in a single frame. The next sample
// is another frame: most cells changed, so the bar floats like a photo.
const videoFrame = analyzeTopStrip(strip(0x18, 0x20, 0x30));
const nextFrame = analyzeTopStrip(strip(0x30, 0x40, 0x58));
const videoVerdict = stripVerdict(nextFrame, videoFrame.cells);
check('a moving strip is measured between samples',
    Math.abs(videoVerdict.motion - 1) < 0.001);
check('a moving fixed-looking strip is a picture',
    videoVerdict.stable === 'pattern');
check('the first sample has no motion to compare',
    stripVerdict(videoFrame, null).stable === 'uniform');
const opacityBefore = analyzeTopStrip(strip(0x24, 0x34, 0x47));
const opacityAfter = analyzeTopStrip(strip(0x24, 0x34, 0x47, 128));
check('an opacity change counts as motion',
    stripMotion(opacityBefore.cells, opacityAfter.cells) === 1);

// A titlebar changes a label or a tab between samples, not the whole band.
const labelBefore = analyzeTopStrip(tiled(0x181818ff, [
    [15, 0, 1, 1, 0x0b4877ff],
]));
const labelAfter = analyzeTopStrip(tiled(0x181818ff, [
    [15, 0, 1, 1, 0xffffffff],
]));
const labelVerdict = stripVerdict(labelAfter, labelBefore.cells);
check('a changed titlebar label is not motion',
    labelVerdict.motion < 0.2 && labelVerdict.stable === 'uniform');

// A strip whose leader and runner-up sit just around the 40 %/1.5x rule is
// not allowed to vote; the accepted geometry stays put. The same sample can
// alternate sides from frame to frame without moving the bar.
check('an unclear sample keeps the reserved look',
    (() => {
        const r = confirmSampleKind('uniform', 0, false, 'unclear');
        return r.accept === true && r.kind === 'uniform';
    })());
check('an unclear sample keeps the floating look',
    (() => {
        const r = confirmSampleKind('pattern', 0, true, 'unclear');
        return r.accept === true && r.kind === 'pattern';
    })());
const clearPattern = confirmSampleKind('uniform', 0, false, 'pattern');
check('a clearly patterned sample still needs confirmation',
    clearPattern.accept === false && clearPattern.votes === 1);
check('a second clearly patterned sample switches',
    confirmSampleKind(clearPattern.kind, clearPattern.votes, false,
        'pattern').accept === true);

// A single different sample must not flip the bar; the next agreeing sample
// does.
const held = confirmSampleKind('uniform', 0, false);
check('a lone pattern sample is held',
    held.accept === false && held.kind === 'uniform' && held.votes === 1);
const flipped = confirmSampleKind(held.kind, held.votes, false);
check('a second pattern sample switches the bar',
    flipped.accept === true && flipped.kind === 'pattern');
const backHeld = confirmSampleKind('pattern', 0, true);
check('a lone solid sample is held on the floating bar',
    backHeld.accept === false && backHeld.kind === 'pattern');
const back = confirmSampleKind(backHeld.kind, backHeld.votes, true);
check('a second solid sample reserves the strip again',
    back.accept === true && back.kind === 'uniform');
const steady = confirmSampleKind('uniform', 1, true);
check('the accepted look resets the vote count',
    steady.accept === true && steady.votes === 0);

// A cadence-forced sample during continuous damage must still pass motion
// detection and two-sample confirmation; only a settled damage burst may
// fast-accept a uniform strip in one readback.
const forcedMoving = decideSample('uniform', 0, nextFrame, videoFrame.cells,
    true, false);
check('a forced cadence moving uniform frame is held, not fast-accepted',
    forcedMoving.verdict.stable === 'pattern' &&
    forcedMoving.confirmed.accept === false &&
    forcedMoving.confirmed.kind === 'uniform' &&
    forcedMoving.confirmed.votes === 1);
const thirdFrame = analyzeTopStrip(strip(0x48, 0x34, 0x20));
const forcedFlip = decideSample(forcedMoving.confirmed.kind,
    forcedMoving.confirmed.votes, thirdFrame, videoFrame.cells, true, false,
    nextFrame.cells);
check('a second forced cadence different flat frame flips to pattern',
    forcedFlip.verdict.stable === 'pattern' &&
    forcedFlip.confirmed.accept === true &&
    forcedFlip.confirmed.kind === 'pattern');
// A window switching from one flat top strip to another (a game screen or
// page switch) keeps repainting while the new strip stays flat. The held
// sample must not turn that persistent flat strip into the theme pattern.
const persistentFlat = decideSample(forcedMoving.confirmed.kind,
    forcedMoving.confirmed.votes, nextFrame, videoFrame.cells, true, false,
    nextFrame.cells);
check('a persistent flat strip confirms as fixed in two samples',
    persistentFlat.verdict.stable === 'uniform' &&
    persistentFlat.confirmed.accept === true &&
    persistentFlat.confirmed.kind === 'uniform' &&
    persistentFlat.confirmed.votes === 0);
// An odd flat animation frame followed by the previous normal strip keeps
// that look instead of confirming motion.
const oddFlat = decideSample('uniform', 0, nextFrame, videoFrame.cells,
    true, false);
const backFromOdd = decideSample(oddFlat.confirmed.kind,
    oddFlat.confirmed.votes, videoFrame, videoFrame.cells, true, false,
    nextFrame.cells);
check('a held flat frame then the previous strip keeps the fixed look',
    backFromOdd.verdict.stable === 'uniform' &&
    backFromOdd.confirmed.accept === true &&
    backFromOdd.confirmed.kind === 'uniform');
const settledUniform = decideSample('uniform', 0, nextFrame,
    videoFrame.cells, true, true);
check('a settled damage uniform frame fast-accepts in one readback',
    settledUniform.confirmed.accept === true &&
    settledUniform.confirmed.kind === 'uniform' &&
    settledUniform.confirmed.votes === 0);

// Damage cadence: sampling is event driven. A burst coalesces for the settle
// window; continuous damage is paced at the fast realtime interval after its
// first sample, and a quiet burst is read immediately.
same('the settle window coalesces a fresh burst',
    damageSampleDelay(1000, 1000, 0, 1000), DAMAGE_SETTLE_MS);
same('a still-arriving burst waits for its settle window',
    damageSampleDelay(1030, 1020, 0, 1000), 20);
same('a continuous burst is first sampled once it has lasted settle',
    damageSampleDelay(1050, 1040, 0, 1000), 0);
same('a quiet burst is sampled immediately',
    damageSampleDelay(1100, 1040, 0, 1000), 0);
same('continuous damage is paced from the previous sample',
    damageSampleDelay(1070, 1060, 1052, 1000),
    REALTIME_SAMPLE_MS - 18);
same('a paced continuous sample is due after the interval',
    damageSampleDelay(1052 + REALTIME_SAMPLE_MS,
        1052 + REALTIME_SAMPLE_MS - 10, 1052, 1000), 0);
same('GPU fill backs continuous samples off to the slower interval',
    damageSampleDelay(1070, 1060, 1052, 1000,
        DAMAGE_SETTLE_MS, GPU_SAMPLE_INTERVAL_MS),
    GPU_SAMPLE_INTERVAL_MS - 18);
same('a paced GPU-backed CPU sample is due after its interval',
    damageSampleDelay(1052 + GPU_SAMPLE_INTERVAL_MS,
        1052 + GPU_SAMPLE_INTERVAL_MS - 10, 1052, 1000,
        DAMAGE_SETTLE_MS, GPU_SAMPLE_INTERVAL_MS), 0);
same('a new burst after an idle gap waits to settle again',
    damageSampleDelay(2050, 2050, 1052, 2050), DAMAGE_SETTLE_MS);
same('a draw with no damage schedules no sample',
    damageSampleDelay(5000, 0, 1052, 0), 0);

if (failures > 0) {
    print(`failures: ${failures}`);
    imports.system.exit(1);
}
