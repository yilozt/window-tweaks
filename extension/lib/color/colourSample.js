// Pixel analysis for the window samples.
//
// The compositor paints a texture for windowColors.js; these pure functions
// reduce a pixbuf to the values the chrome uses. Keeping them free of Shell
// imports lets check-colors.gjs pin the sampled-bar decision without a session.

import {debugLog} from '../infra/log.js';
import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';

const SAMPLE_SIZE = 8;
const TOP_GRID_WIDTH = 16;
const TOP_GRID_HEIGHT = 4;
// A titlebar is a few large horizontal bands: a background with an active tab,
// labels and icons on it. A photo or a video has many colours, changes colour
// along x in every row, or has no colour with a meaningful share at all. The
// decision is structural, not a leader ratio: a busy titlebar with a 44 %
// background is fixed, while a 60 % sky with clouds is not.
// UI chrome paints one colour family in several close shades: the titlebar,
// the active tab, the sidebar and the editor background are all teal in a
// Solarized window. Merge shades within this distance into one family, then a
// family with a real share can be picked as the main colour even when no
// single exact shade has 35 %. A photo's sky and clouds or a colourful
// thumbnail stay separate families.
const FAMILY_TOLERANCE = 32;
const MIN_FAMILY_COVERAGE = 0.4;
const MAX_FAMILIES = 4;
const SIGNIFICANT_SHARE = 0.04;
const MAX_TRANSITIONS = 5;
const SPLIT_SHARE = 0.35;
const SPLIT_RATIO = 1.25;
// The deadband verdict needs a little more room than the plain decision.
const STABLE_FAMILY_COVERAGE = 0.4;
const STABLE_FAMILIES = 4;
const STABLE_TRANSITIONS = 4;
const CLEAR_FAMILIES = 6;
const CLEAR_TRANSITIONS = 7;
const CLEAR_FAMILY_COVERAGE = 0.3;
// Pixels merge into one colour when every channel is this close, so a subtle
// gradient or a slightly lighter active tab does not split the background.
const COLOR_TOLERANCE = 12;
// A single frame of a video can look like a fixed band: a night scene, a dark
// toolbar, a mostly black frame. The structure alone cannot tell it from an
// application titlebar, so two samples also compare their cells. A UI bar only
// moves a few cells (a tab, a label, a spinner); a playing picture moves most
// of them. The share keeps a lone animation from turning the bar into a mask.
const MOTION_TOLERANCE = 12;
const MOTION_SHARE = 0.2;
// Sidebar + divider + content: a flat top strip whose left or right end is a
// narrower column band (the sidebar), then an optional thin divider band,
// then the wider content region. To catch a subtle dark-on-dark Adwaita
// sidebar the column tolerance has to be much tighter than COLOR_TOLERANCE;
// rows must agree vertically so text, toolbars and photos do not match.
const PARTITION_TOLERANCE = 3;
const PARTITION_VERTICAL = 8;
const PARTITION_FLAT_SHARE = 0.75;
const PARTITION_MIN_DIFF = 4;
const PARTITION_AGREE = 0.6;
// Pixels within this share of the strongest alpha in a region are content;
// lower pixels are transparent or antialiased padding. At 240/255 this keeps
// the old opaque rule while letting a uniformly translucent window through.
const VISIBLE_ALPHA_SHARE = 240 / 255;
const SAMPLE_DEBUG = GLib.getenv('SSD_FRAME_SAMPLE_DEBUG') === '1';

function channelDiff(first, second) {
    return Math.max(Math.abs(first.r - second.r),
        Math.abs(first.g - second.g), Math.abs(first.b - second.b),
        Math.abs((first.a ?? 255) - (second.a ?? 255)));
}

function alphaThreshold(maxAlpha) {
    return Math.max(1, Math.floor(maxAlpha * VISIBLE_ALPHA_SHARE));
}

function maximumAlpha(pixels, stride, channels, width, height) {
    if (channels !== 4)
        return 255;
    let max = 0;
    for (let y = 0; y < height; y++) {
        const row = y * stride;
        for (let x = 0; x < width; x++) {
            const alpha = pixels[row + x * channels + 3];
            if (alpha > max)
                max = alpha;
        }
    }
    return max;
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

/**
 * A column of flat pixels: its median colour and how many rows agree with
 * that colour. A horizontal border or one row of text leaves the median
 * colour in place; a photo or a toolbar does not.
 */
function columnSample(pixels, stride, channels, x, height, threshold) {
    const reds = [];
    const greens = [];
    const blues = [];
    const alphas = [];
    for (let y = 0; y < height; y++) {
        const offset = y * stride + x * channels;
        const alpha = channels === 4 ? pixels[offset + 3] : 255;
        if (alpha < threshold)
            continue;
        reds.push(pixels[offset]);
        greens.push(pixels[offset + 1]);
        blues.push(pixels[offset + 2]);
        alphas.push(alpha);
    }
    // A subpixel-padded edge column has too few visible rows; the layout
    // columns must be mostly visible.
    if (reds.length < Math.max(1, Math.ceil(height * 0.5)))
        return null;
    const colour = {
        r: median(reds),
        g: median(greens),
        b: median(blues),
        a: median(alphas),
    };
    let agree = 0;
    for (let y = 0; y < height; y++) {
        const offset = y * stride + x * channels;
        const alpha = channels === 4 ? pixels[offset + 3] : 255;
        if (alpha < threshold)
            continue;
        if (Math.abs(pixels[offset] - colour.r) <= PARTITION_VERTICAL &&
            Math.abs(pixels[offset + 1] - colour.g) <= PARTITION_VERTICAL &&
            Math.abs(pixels[offset + 2] - colour.b) <= PARTITION_VERTICAL &&
            Math.abs(alpha - colour.a) <= PARTITION_VERTICAL)
            agree++;
    }
    return {...colour, agreement: agree / reds.length};
}

/**
 * Drop transparent or antialiased padding around a sampled texture. Clutter
 * paints a fractional-scale window actor at ceil(size * resource scale) with
 * an edge column/row when the allocation does not land on a whole texel; the
 * row/column is not window content and must not decide the layout. Visibility
 * follows the strip's strongest alpha, so a uniformly translucent window
 * keeps its whole strip instead of being cropped as padding.
 */
export function trimTransparentBorder(pixbuf) {
    const width = pixbuf.get_width();
    const height = pixbuf.get_height();
    if (width < 1 || height < 1 || pixbuf.get_n_channels() !== 4)
        return pixbuf;
    const pixels = pixbuf.get_pixels();
    const stride = pixbuf.get_rowstride();
    const channels = pixbuf.get_n_channels();
    const threshold = alphaThreshold(
        maximumAlpha(pixels, stride, channels, width, height));
    const visibleColumn = x => {
        for (let y = 0; y < height; y++) {
            if (pixels[y * stride + x * channels + 3] >= threshold)
                return true;
        }
        return false;
    };
    const visibleRow = y => {
        for (let x = 0; x < width; x++) {
            if (pixels[y * stride + x * channels + 3] >= threshold)
                return true;
        }
        return false;
    };
    let x1 = 0;
    let x2 = width - 1;
    let y1 = 0;
    let y2 = height - 1;
    while (x1 <= x2 && !visibleColumn(x1))
        x1++;
    while (x2 >= x1 && !visibleColumn(x2))
        x2--;
    while (y1 <= y2 && !visibleRow(y1))
        y1++;
    while (y2 >= y1 && !visibleRow(y2))
        y2--;
    if (x1 > x2 || y1 > y2)
        return pixbuf;
    if (x1 === 0 && y1 === 0 && x2 === width - 1 && y2 === height - 1)
        return pixbuf;
    return pixbuf.new_subpixbuf(x1, y1, x2 - x1 + 1, y2 - y1 + 1);
}

/**
 * Detect a sidebar + optional divider + content top edge. The sampler only
 * needs the colours and the column boundaries: the frame then tints the
 * titlebar in the same bands and carries the divider up through it. Both
 * physical orientations are handled (a sidebar on the right is the RTL
 * layout, or any app with a right-hand sidebar).
 *
 * @returns {?{sidebarOnLeft: boolean,
 *   sidebar: {color: {r: number, g: number, b: number}},
 *   content: {color: {r: number, g: number, b: number}},
 *   border: ?{start: number, end: number,
 *     color: {r: number, g: number, b: number}},
 *   segments: Array<{role: string, start: number, end: number,
 *     color: {r: number, g: number, b: number}}>}}
 */
export function detectSidebarPartition(pixbuf) {
    const width = pixbuf.get_width();
    const height = pixbuf.get_height();
    if (width < 24 || height < 1)
        return null;
    const pixels = pixbuf.get_pixels();
    const stride = pixbuf.get_rowstride();
    const channels = pixbuf.get_n_channels();
    const threshold = alphaThreshold(
        maximumAlpha(pixels, stride, channels, width, height));
    const sampled = [];
    for (let x = 0; x < width; x++) {
        sampled.push(columnSample(pixels, stride, channels, x, height,
            threshold));
    }
    return detectSidebarPartitionFromColumns(sampled, height);
}

/**
 * The sidebar partition decision from per-column medians, as produced by
 * columnSample() or by the strip shader's column summary. `sampled` is one
 * entry per visible column, each null for a non-opaque column.
 */
export function detectSidebarPartitionFromColumns(sampled, height) {
    const debug = message => {
        if (SAMPLE_DEBUG)
            debugLog(`[window-tweaks] partition ${message}`);
    };
    const width = sampled.length;
    if (width < 24 || height < 1)
        return null;
    let firstColumn = -1;
    let lastColumn = -1;
    for (let x = 0; x < width; x++) {
        const column = sampled[x];
        if (column) {
            if (firstColumn < 0)
                firstColumn = x;
            lastColumn = x;
        }
    }
    if (firstColumn < 0 || lastColumn - firstColumn + 1 < 24) {
        debug(`no opaque span width=${width} height=${height}`);
        return null;
    }
    for (let x = firstColumn; x <= lastColumn; x++) {
        if (!sampled[x]) {
            debug(`non-opaque column inside layout at ${x} ` +
                `width=${width} height=${height}`);
            return null;
        }
    }
    // Work on the visible opaque span; the outer padding columns are not
    // part of the layout and must not shift the sidebar percentage.
    const columns = sampled.slice(firstColumn, lastColumn + 1);
    const viewWidth = columns.length;
    // Runs of adjacent columns of one flat colour, seed-based so a slow
    // photo gradient cannot chain into one run.
    const runs = [];
    for (let x = 0; x < viewWidth; x++) {
        const column = columns[x];
        const last = runs[runs.length - 1];
        if (last && channelDiff(column, last.seed) <= PARTITION_TOLERANCE) {
            last.x2 = x + 1;
            last.count++;
            last.sumR += column.r;
            last.sumG += column.g;
            last.sumB += column.b;
            last.sumA += column.a ?? 255;
            last.flat += column.agreement >= PARTITION_AGREE ? 1 : 0;
        } else {
            runs.push({
                x1: x, x2: x + 1, count: 1, seed: column,
                sumR: column.r, sumG: column.g, sumB: column.b,
                sumA: column.a ?? 255,
                flat: column.agreement >= PARTITION_AGREE ? 1 : 0,
            });
        }
    }
    if (runs.length < 2 || runs.length > 14) {
        debug(`runs=${runs.length} width=${viewWidth} height=${height}`);
        return null;
    }
    for (const run of runs) {
        run.color = {
            r: Math.round(run.sumR / run.count),
            g: Math.round(run.sumG / run.count),
            b: Math.round(run.sumB / run.count),
            a: Math.round(run.sumA / run.count),
        };
    }
    // A compositor or GTK window edge can leave a 1-2 px hairline of a
    // different colour at the very outer column; drop such a stub so it is
    // not mistaken for one whole side of the layout.
    const edgeMax = Math.max(2, Math.min(8,
        Math.round(viewWidth * 0.006)));
    let firstRun = 0;
    let lastRun = runs.length - 1;
    while (lastRun - firstRun >= 2 && runs[lastRun].count <= edgeMax)
        lastRun--;
    while (lastRun - firstRun >= 2 && runs[firstRun].count <= edgeMax)
        firstRun++;
    const outer = runs.slice(firstRun, lastRun + 1);
    if (outer.length < 2 || outer.length > 10) {
        debug(`outer runs=${outer.length} width=${viewWidth} height=${height}`);
        return null;
    }
    // An application can draw a 1 px separator inside one flat side: a code
    // editor's activity bar and active tab share a background colour with a
    // border column between them, before the tab strip's own divider and
    // colour. Runs matching the left or right anchor fold into that side, so
    // the wide same-colour band is painted as part of the side instead of
    // stretching the separator across the whole titlebar.
    const leftAnchor = outer[0];
    const rightAnchor = outer[outer.length - 1];
    const belongsToSide = (run, side, other) => {
        const sideDiff = channelDiff(run.color, side.color);
        const otherDiff = channelDiff(run.color, other.color);
        return sideDiff <= PARTITION_TOLERANCE && sideDiff < otherDiff;
    };
    let leftEnd = 0;
    for (let i = 1; i < outer.length; i++) {
        if (belongsToSide(outer[i], leftAnchor, rightAnchor))
            leftEnd = i;
        else if (belongsToSide(outer[i], rightAnchor, leftAnchor))
            break;
    }
    let rightStart = outer.length - 1;
    for (let i = outer.length - 2; i > leftEnd; i--) {
        if (belongsToSide(outer[i], rightAnchor, leftAnchor))
            rightStart = i;
        else if (belongsToSide(outer[i], leftAnchor, rightAnchor))
            break;
    }
    const left = {...leftAnchor, x2: outer[leftEnd].x2};
    const right = {...rightAnchor, x1: outer[rightStart].x1};
    const middle = outer.slice(leftEnd + 1, rightStart);
    const leftWidth = left.x2;
    const rightWidth = viewWidth - right.x1;
    const middleWidth = right.x1 - left.x2;
    const leftShare = leftWidth / viewWidth;
    const rightShare = rightWidth / viewWidth;
    if (middleWidth < 0) {
        debug(`middle=${middleWidth} runs=` +
            outer.map(run => `${run.x1}-${run.x2}:${run.flat}/${run.count}`)
                .join(','));
        return null;
    }
    // Two flat colour blocks (sidebar and content), with at most a thin
    // divider between them. A wide middle band is another UI region, such as
    // an active tab between a code editor's activity bar and tab strip, not a
    // divider: fold it into the side it resembles so the titlebar still has
    // only the two colour blocks of the surrounding layout.
    const middleSolid = middle.filter(run => run.count >= 2);
    if (middleSolid.length > 1) {
        debug(`middle bands=${middleSolid.length} runs=` +
            outer.map(run => `${run.x1}-${run.x2}:${run.count}`).join(','));
        return null;
    }
    const maxBorder = Math.max(6, Math.min(18,
        Math.round(viewWidth * 0.012)));
    const wideMiddle = middleWidth > maxBorder;
    if (wideMiddle) {
        const core = middle.reduce((best, run) =>
            !best || run.count > best.count ? run : best, null);
        const leftDiff = core
            ? channelDiff(core.color, left.color) : Number.POSITIVE_INFINITY;
        const rightDiff = core
            ? channelDiff(core.color, right.color) : Number.POSITIVE_INFINITY;
        let foldRight;
        if (leftDiff !== rightDiff)
            foldRight = rightDiff < leftDiff;
        else
            foldRight = rightWidth >= leftWidth;
        if (foldRight)
            right.x1 = left.x2;
        else
            left.x2 = right.x1;
        debug(`wide middle=${middleWidth} max=${maxBorder} ` +
            `fold=${foldRight ? 'content' : 'sidebar'} ` +
            `runs=${outer.map(run => `${run.x1}-${run.x2}:${run.count}`)
                .join(',')}`);
    }
    const effectiveMiddleWidth = right.x1 - left.x2;
    if (!wideMiddle && effectiveMiddleWidth < 0)
        return null;
    if (left.flat / left.count < PARTITION_FLAT_SHARE ||
        right.flat / right.count < PARTITION_FLAT_SHARE) {
        debug(`flat left=${left.flat}/${left.count} ` +
            `right=${right.flat}/${right.count} runs=` +
            runs.map(run => `${run.x1}-${run.x2}:${run.flat}/${run.count}`)
                .join(','));
        return null;
    }
    if (channelDiff(left.color, right.color) < PARTITION_MIN_DIFF) {
        debug(`left/right too close ${JSON.stringify(left.color)} ` +
            `${JSON.stringify(right.color)}`);
        return null;
    }
    // Any sidebar/content width split is valid: only the flat colour bands
    // (two colours, or three with a divider between) decide whether this is
    // the layout. The narrower side is only labelled the sidebar for logging
    // and tests; the painting itself uses the physical left/right bands.
    const sidebarOnLeft = leftShare <= rightShare;
    let border = null;
    const segments = [];
    const sidebarColor = sidebarOnLeft ? left.color : right.color;
    const contentColor = sidebarOnLeft ? right.color : left.color;
    segments.push({
        role: sidebarOnLeft ? 'sidebar' : 'content',
        start: 0,
        end: left.x2 / viewWidth,
        color: left.color,
    });
    if (!wideMiddle && effectiveMiddleWidth > 0) {
        // The middle band can include an antialiased transition column on
        // either side of a 1 px divider. Keep the colour furthest from both
        // neighbouring bands as the inherited divider colour.
        let core = null;
        let coreScore = -1;
        for (const run of middle) {
            const score = Math.min(
                channelDiff(run.color, sidebarColor),
                channelDiff(run.color, contentColor));
            if (score > coreScore ||
                (score === coreScore && core && run.count > core.count)) {
                core = run;
                coreScore = score;
            }
        }
        const borderColor = core?.color ?? middle[0].color;
        if (coreScore < 2 &&
            middle.every(run =>
                channelDiff(run.color, sidebarColor) < 2 ||
                channelDiff(run.color, contentColor) < 2)) {
            debug(`border blends with both sides ${JSON.stringify(borderColor)}`);
            return null;
        }
        border = {
            start: left.x2 / viewWidth,
            end: right.x1 / viewWidth,
            color: borderColor,
        };
        segments.push({
            role: 'border',
            start: border.start,
            end: border.end,
            color: borderColor,
        });
    }
    segments.push({
        role: sidebarOnLeft ? 'content' : 'sidebar',
        start: right.x1 / viewWidth,
        end: 1,
        color: right.color,
    });
    return {
        sidebarOnLeft,
        sidebar: {color: sidebarColor},
        content: {color: contentColor},
        border,
        segments,
    };
}

/** Average the visible pixels of a pixbuf, or null when it has none. */
export function averagePixbuf(pixbuf) {
    const scaled = pixbuf.scale_simple(SAMPLE_SIZE, SAMPLE_SIZE,
        GdkPixbuf.InterpType.BILINEAR);
    if (!scaled)
        return null;
    const pixels = scaled.get_pixels();
    const stride = scaled.get_rowstride();
    const channels = scaled.get_n_channels();
    let r = 0;
    let g = 0;
    let b = 0;
    let weight = 0;
    for (let y = 0; y < SAMPLE_SIZE; y++) {
        for (let x = 0; x < SAMPLE_SIZE; x++) {
            const offset = y * stride + x * channels;
            const alpha = channels === 4 ? pixels[offset + 3] : 255;
            if (alpha === 0)
                continue;
            r += pixels[offset] * alpha;
            g += pixels[offset + 1] * alpha;
            b += pixels[offset + 2] * alpha;
            weight += alpha;
        }
    }
    if (weight === 0)
        return null;
    return {
        r: Math.round(r / weight),
        g: Math.round(g / weight),
        b: Math.round(b / weight),
    };
}

/**
 * Read the strip shader's column summary. The summary texture has one column
 * per source strip column and three rows: the first is the column's median
 * colour, the second packs the visible-row count, agreement count and row
 * bounds, the third carries the median and maximum alpha (see
 * topStripGpu.js). Return the transparent-border trim rectangle and the
 * sidebar partition so the caller can scale the trimmed strip on the GPU.
 *
 * @returns {?{trim: {x: number, y: number, width: number, height: number},
 *   partition: ?object}}
 */
export function analyzeStripSummary(summary) {
    if (!summary)
        return null;
    const columns = summary.get_width();
    const height = summary.get_height();
    if (columns < 1 || height < 3)
        return null;
    const pixels = summary.get_pixels();
    const stride = summary.get_rowstride();
    const channels = summary.get_n_channels();
    const read = (x, y, channel) => {
        const offset = y * stride + x * channels;
        return pixels[offset + channel];
    };
    const samples = [];
    let maxAlpha = 0;
    for (let x = 0; x < columns; x++) {
        const packed = read(x, 1, 0) + read(x, 1, 1) * 256 +
            read(x, 1, 2) * 65536;
        const agree = packed % 64;
        const opaque = Math.floor(packed / 64) % 64;
        const minY = Math.floor(packed / 64 / 64) % 64;
        const maxY = Math.floor(packed / 64 / 64 / 64) % 64;
        const sample = {
            r: read(x, 0, 0),
            g: read(x, 0, 1),
            b: read(x, 0, 2),
            a: read(x, 2, 0),
            maxAlpha: read(x, 2, 1),
            agree,
            opaque,
            minY,
            maxY,
        };
        maxAlpha = Math.max(maxAlpha, sample.maxAlpha);
        samples.push(sample);
    }
    const threshold = alphaThreshold(maxAlpha);
    let first = -1;
    let last = -1;
    let top = Number.POSITIVE_INFINITY;
    let bottom = -1;
    for (let x = 0; x < columns; x++) {
        const sample = samples[x];
        if (sample.maxAlpha < threshold || sample.opaque === 0)
            continue;
        if (first < 0)
            first = x;
        last = x;
        top = Math.min(top, sample.minY);
        bottom = Math.max(bottom, sample.maxY);
    }
    if (first < 0 || bottom < top)
        return null;
    const trimHeight = bottom - top + 1;
    const minOpaque = Math.max(1, Math.ceil(trimHeight * 0.5));
    const columnsSample = samples.slice(first, last + 1).map(sample => {
        if (sample.maxAlpha < threshold || sample.opaque < minOpaque)
            return null;
        return {
            r: sample.r,
            g: sample.g,
            b: sample.b,
            a: sample.a,
            agreement: sample.agree / sample.opaque,
        };
    });
    return {
        trim: {
            x: first,
            y: top,
            width: last - first + 1,
            height: trimHeight,
        },
        partition: detectSidebarPartitionFromColumns(columnsSample,
            trimHeight),
    };
}

/**
 * The dominant colour of a small strip. A titlebar is a horizontal band in
 * one colour family: the titlebar, active tab and sidebar are close shades of
 * one colour, so shades within FAMILY_TOLERANCE join a family and the leading
 * exact shade becomes the bar colour. The family must cover at least 40 % of
 * the strip, at most four families may have a meaningful share, the family
 * must change along x in only a few columns, and the strip must not be a near
 * 50/50 split of two different families. A photo or a video changes colour
 * along x, has many different families, no family with a meaningful share,
 * or is a split; it reports uniform: false. Alpha is part of the colour:
 * transparent padding is ignored, while a uniformly translucent strip keeps
 * one colour and varying opacity splits the families instead of masking it.
 */
export function analyzeTopStrip(pixbuf) {
    const trimmed = trimTransparentBorder(pixbuf);
    const partition = detectSidebarPartition(trimmed);
    const scaled = trimmed.scale_simple(TOP_GRID_WIDTH, TOP_GRID_HEIGHT,
        GdkPixbuf.InterpType.BILINEAR);
    if (!scaled)
        return null;
    return analyzeTopStripGrid(scaled, partition);
}

/**
 * The 16 x 4 strip grid sampled from the window texture, plus the sidebar
 * partition detected from the column summary. Keeping this separate lets the
 * runtime consume the grids rendered by the GPU shader while the pure pixbuf
 * path above stays the reference and the test fallback.
 */
export function analyzeTopStripGrid(grid, partition = null) {
    if (!grid)
        return null;
    const pixels = grid.get_pixels();
    const stride = grid.get_rowstride();
    const channels = grid.get_n_channels();
    const clusters = [];
    const colors = new Array(TOP_GRID_WIDTH * TOP_GRID_HEIGHT).fill(null);
    let totalR = 0;
    let totalG = 0;
    let totalB = 0;
    let totalA = 0;
    let opaque = 0;
    for (let y = 0; y < TOP_GRID_HEIGHT; y++) {
        for (let x = 0; x < TOP_GRID_WIDTH; x++) {
            const offset = y * stride + x * channels;
            const alpha = channels === 4 ? pixels[offset + 3] : 255;
            if (alpha === 0)
                continue;
            const r = pixels[offset];
            const g = pixels[offset + 1];
            const b = pixels[offset + 2];
            totalR += r * alpha;
            totalG += g * alpha;
            totalB += b * alpha;
            totalA += alpha;
            opaque++;
            // Compare with the cluster's seed, not its running average: a
            // smooth photo gradient must not chain one cluster across the
            // whole strip. Alpha is a channel too, so a translucent region
            // does not merge with an opaque one.
            let cluster = clusters.find(item =>
                Math.abs(r - item.seedR) <= COLOR_TOLERANCE &&
                Math.abs(g - item.seedG) <= COLOR_TOLERANCE &&
                Math.abs(b - item.seedB) <= COLOR_TOLERANCE &&
                Math.abs(alpha - item.seedA) <= COLOR_TOLERANCE);
            if (!cluster) {
                cluster = {seedR: r, seedG: g, seedB: b, seedA: alpha,
                    count: 0, r: 0, g: 0, b: 0, a: 0};
                clusters.push(cluster);
            }
            cluster.count++;
            cluster.r += r;
            cluster.g += g;
            cluster.b += b;
            cluster.a += alpha;
            colors[y * TOP_GRID_WIDTH + x] = {r, g, b, a: alpha};
        }
    }
    if (opaque === 0)
        return null;
    const ranked = [...clusters].sort((a, b) => b.count - a.count);
    const dominant = ranked[0];
    const coverage = dominant.count / opaque;
    const runnerUp = (ranked[1]?.count ?? 0) / opaque;
    const alpha = totalA / opaque / 255;
    // Group close shades into colour families. The exact dominant colour is
    // still the bar colour; the family decides whether the strip has a real
    // background at all.
    const families = [];
    for (const cluster of ranked) {
        const color = {
            r: cluster.r / cluster.count,
            g: cluster.g / cluster.count,
            b: cluster.b / cluster.count,
            a: cluster.a / cluster.count,
        };
        let family = families.find(item =>
            channelDiff(color, item.seed) <= FAMILY_TOLERANCE);
        if (!family) {
            family = {seed: color, count: 0, r: 0, g: 0, b: 0};
            families.push(family);
        }
        family.count += cluster.count;
        family.r += cluster.r;
        family.g += cluster.g;
        family.b += cluster.b;
    }
    families.sort((a, b) => b.count - a.count);
    const mainFamily = families[0];
    const familyCoverage = mainFamily.count / opaque;
    const familyRunner = (families[1]?.count ?? 0) / opaque;
    const familyCount = families.filter(family =>
        family.count / opaque >= SIGNIFICANT_SHARE).length;
    // A near 50/50 split of two clearly different families has no background
    // to pick; two close shades were merged above and keep one colour.
    const split = familyRunner >= SPLIT_SHARE &&
        familyCoverage < familyRunner * SPLIT_RATIO;
    // How often the colour family changes along x. A titlebar has long
    // horizontal runs (the background, a tab); a photo changes every few
    // columns. Use the second-smallest row, so one calm row (a sky above a
    // cloudy one) or one busy row (text over the background) cannot decide on
    // its own.
    const transitions = [];
    for (let y = 0; y < TOP_GRID_HEIGHT; y++) {
        let changes = 0;
        let previous = null;
        for (let x = 0; x < TOP_GRID_WIDTH; x++) {
            const color = colors[y * TOP_GRID_WIDTH + x];
            if (!color)
                continue;
            if (previous && channelDiff(color, previous) > FAMILY_TOLERANCE)
                changes++;
            previous = color;
        }
        transitions.push(changes);
    }
    transitions.sort((a, b) => a - b);
    const stableTransitions = transitions[Math.min(1, transitions.length - 1)];
    if (SAMPLE_DEBUG) {
        const top = families.slice(0, 6)
            .map(family => {
                const count = Math.round(family.count / opaque * 100);
                return `${Math.round(family.r / family.count)},` +
                    `${Math.round(family.g / family.count)},` +
                    `${Math.round(family.b / family.count)}:${count}%`;
            });
        debugLog(`[window-tweaks] sample families ${top.join(' ')} ` +
            `coverage=${familyCoverage.toFixed(2)} ` +
            `runner=${familyRunner.toFixed(2)} ` +
            `colors=${familyCount} ` +
            `transitions=${stableTransitions} ` +
            `split=${split ? 'yes' : 'no'} ` +
            `alpha=${alpha.toFixed(2)}` +
            (partition
                ? ` partition=${partition.sidebarOnLeft ? 'left' : 'right'}` +
                  ` border=${partition.border ? 'yes' : 'no'}`
                : ''));
    }
    let uniform = familyCoverage >= MIN_FAMILY_COVERAGE &&
        familyCount <= MAX_FAMILIES &&
        stableTransitions <= MAX_TRANSITIONS && !split;
    // Only a clearly structured strip or a clearly busy one changes the
    // reserved/floating geometry; anything close to the edges keeps the
    // accepted look and only refreshes its colour.
    let stable = 'unclear';
    if (uniform && familyCoverage >= STABLE_FAMILY_COVERAGE &&
        familyCount <= STABLE_FAMILIES &&
        stableTransitions <= STABLE_TRANSITIONS)
        stable = 'uniform';
    else if (!uniform && (familyCount >= CLEAR_FAMILIES ||
        stableTransitions >= CLEAR_TRANSITIONS ||
        familyCoverage < CLEAR_FAMILY_COVERAGE || split))
        stable = 'pattern';
    // A flat sidebar + border + content strip is a fixed application layout,
    // not a photo, even when its sidebar and content are two colour families.
    if (partition) {
        uniform = true;
        stable = 'uniform';
    }
    return {
        color: {
            r: Math.round(dominant.r / dominant.count),
            g: Math.round(dominant.g / dominant.count),
            b: Math.round(dominant.b / dominant.count),
            a: Math.round(dominant.a / dominant.count),
        },
        average: {
            r: Math.round(totalR / totalA),
            g: Math.round(totalG / totalA),
            b: Math.round(totalB / totalA),
            a: Math.round(totalA / opaque),
        },
        alpha,
        uniform,
        stable,
        coverage,
        runnerUp,
        familyCoverage,
        colors: familyCount,
        transitions: stableTransitions,
        // The scaled grid, for the next sample's motion check. It is what the
        // structural decision above was made from.
        cells: colors,
        partition,
    };
}

/**
 * The share of the grid that changed since the previous sample.
 *
 * The sample is taken on a timer, so a playing video is a new picture every
 * time while an application titlebar is the same band with at most a label, a
 * tab or a spinner moving. Cells that were transparent in one of the samples
 * are not compared, and the first sample has nothing to compare with.
 */
export function stripMotion(previous, current) {
    if (!Array.isArray(previous) || !Array.isArray(current) ||
        previous.length !== current.length || current.length === 0)
        return 0;
    let changed = 0;
    let compared = 0;
    for (let i = 0; i < current.length; i++) {
        const before = previous[i];
        const after = current[i];
        if (!before || !after)
            continue;
        compared++;
        if (channelDiff(before, after) > MOTION_TOLERANCE)
            changed++;
    }
    return compared === 0 ? 0 : changed / compared;
}

/**
 * The sample's verdict with motion taken into account.
 *
 * `stable` from analyzeTopStrip only looks at one frame. A video whose top
 * edge happens to be a dark, nearly uniform band is structurally a fixed
 * colour, yet it is a picture: the bar would tint to a frame that has already
 * gone and push the video down by a strip. A strip that moved since the last
 * sample is treated like a photo, so the bar floats over it; the two-sample
 * confirmation in confirmSampleKind still absorbs a one-off animation.
 */
export function stripVerdict(sample, previousCells) {
    const motion = stripMotion(previousCells, sample?.cells);
    return {
        motion,
        stable: motion >= MOTION_SHARE && sample?.stable !== 'pattern'
            ? 'pattern' : sample?.stable,
    };
}

/**
 * Keep the accepted look until the same different look arrives twice in a
 * row. One sample can catch a menu, a tooltip, a blink or a window in the
 * middle of a repaint; flipping the titlebar on that single frame makes a
 * window with a steady main colour jump between a reserved and a floating
 * bar.
 */
export const SAMPLE_CONFIRM = 2;

export function confirmSampleKind(accepted, votes, uniform, stable = null) {
    const kind = uniform ? 'uniform' : 'pattern';
    // `stable` is the deadband verdict from analyzeTopStrip: 'uniform',
    // 'pattern' or 'unclear'. An unclear sample keeps the accepted geometry
    // and only refreshes its colour; an old caller without the verdict uses
    // the raw kind and keeps the two-sample confirmation.
    const verdict = stable ?? kind;
    if (verdict === 'unclear')
        return {kind: accepted, votes: 0, accept: true};
    if (verdict === accepted)
        return {kind: accepted, votes: 0, accept: true};
    const next = votes + 1;
    if (next >= SAMPLE_CONFIRM)
        return {kind: verdict, votes: 0, accept: true};
    return {kind: accepted, votes: next, accept: false};
}

/**
 * Decide the accepted look for one sample by combining the motion-aware
 * strip verdict, the two-sample confirmation and the settled damage fast
 * path.
 *
 * A damage-driven sample whose burst has settled is a headerbar or tab
 * colour refresh: a different uniform strip follows the bar in one readback.
 * A cadence-forced sample during continuous damage, a periodic sample and a
 * manual resample keep the normal stripVerdict and confirmSampleKind rules,
 * so a moving picture that happens to be flat in one frame is held and then
 * flips the bar to the pattern look.
 *
 * `pendingCells` are the cells of the previous held sample. A structurally
 * uniform strip that repeats that held strip is a new fixed top edge (a page
 * or game screen switch), not motion, so it confirms the sampled look in two
 * samples instead of flipping the bar to the theme pattern in between. A
 * moving picture's next frame changes those cells and still confirms as a
 * pattern.
 */
export function decideSample(accepted, votes, sample, previousCells,
    fromDamage = false, settled = false, pendingCells = null) {
    const raw = stripVerdict(sample, previousCells);
    const holdsFlat = sample?.stable === 'uniform' && pendingCells &&
        sample.cells &&
        stripMotion(pendingCells, sample.cells) < MOTION_SHARE;
    const verdict = holdsFlat ? {...raw, stable: 'uniform'} : raw;
    let confirmed = confirmSampleKind(accepted, votes, sample.uniform,
        verdict.stable);
    if (fromDamage && settled && sample.uniform && accepted === 'uniform')
        confirmed = {kind: 'uniform', votes: 0, accept: true};
    return {verdict, confirmed};
}
