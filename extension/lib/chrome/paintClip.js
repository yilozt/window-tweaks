// Shared redraw-clip mapping for the chrome and rounded-content effects.
//
// The redraw clip is in Stage logical coordinates. Mapping an actor-local box
// into that space needs the paint transform: the actor's cached stage
// position and size only describe where the actor is laid out, not where a
// Clutter.Clone paints it. During clone paints (overview previews, workspace
// slides) the paint transform comes from the clone, so callers should paint
// everything: return null.
//
// Pure helper: no GI imports, so the effects and unit tests can share it.

/**
 * Whether the framebuffer projection maps actor X/Y axes to positive,
 * horizontal/vertical axes without rotation, mirroring or shear. The
 * projection uses points 100 actor pixels apart; `epsilon` is measured in
 * projected pixels. Stage scale is checked separately against the allocation.
 */
export function stageAlignedBasis(ox, oy, rx, ry, dx, dy, epsilon = 1e-3) {
    if (![ox, oy, rx, ry, dx, dy].every(Number.isFinite) ||
        !(epsilon > 0))
        return false;
    return Math.abs(ry - oy) <= epsilon &&
        Math.abs(dx - ox) <= epsilon &&
        rx > ox && dy > oy;
}

export function redrawClip(paintContext, actor, {
    aligned = true, inClone = undefined, position = null, size = null,
} = {}) {
    try {
        if (!aligned)
            return null;
        const clone = inClone === undefined
            ? actor?.is_in_clone_paint?.()
            : inClone;
        if (clone)
            return null;
        const region = paintContext.get_redraw_clip?.();
        if (!region || region.is_empty?.())
            return null;
        const transformedSize = size ??
            actor.get_transformed_size?.() ?? [actor.width, actor.height];
        if (!Array.isArray(transformedSize) || transformedSize.length < 2 ||
            Math.abs(transformedSize[0] - actor.width) > 0.5 ||
            Math.abs(transformedSize[1] - actor.height) > 0.5)
            return null;
        const [ax, ay] = position ?? actor.get_transformed_position();
        if (!Number.isFinite(ax) || !Number.isFinite(ay))
            return null;
        return {region, ox: ax, oy: ay, sx: 1, sy: 1};
    } catch (_e) {
        return null;
    }
}

/**
 * Whether a redraw clip touches an actor-local horizontal band. A null or
 * unmeasurable clip stays conservative and counts as touched.
 *
 * @param {?object} clip result of redrawClip()
 * @param {object} probe reusable rectangle with x/y/width/height fields
 * @param {number} width band width in actor pixels
 * @param {number} top band top in actor pixels
 * @param {number} height band height in actor pixels
 * @returns {boolean} whether the clip may cover the band
 */
export function clipTouchesBand(clip, probe, width, top, height) {
    if (!clip)
        return true;
    const overlap = clipRectangleOverlap(clip, probe, 0, top,
        Math.max(1, width), top + height);
    // Unknown geometry stays conservative; only an explicit OUT skips work.
    return overlap === null || overlap !== 0;
}

/**
 * Probe whether an actor-local rectangle is inside, overlapping or outside
 * the redraw clip. The caller supplies a reusable rectangle result so paint
 * paths do not allocate one per strip. Returns null for invalid bounds.
 *
 * @param {object} clip result of redrawClip()
 * @param {object} probe reusable rectangle with x/y/width/height fields
 * @param {number} x1 actor-local left edge
 * @param {number} y1 actor-local top edge
 * @param {number} x2 actor-local right edge
 * @param {number} y2 actor-local bottom edge
 * @returns {?number} Mtk.RegionOverlap value, or null when invalid
 */
export function clipRectangleOverlap(clip, probe, x1, y1, x2, y2) {
    try {
        const left = clip.ox + clip.sx * x1;
        const top = clip.oy + clip.sy * y1;
        const right = clip.ox + clip.sx * x2;
        const bottom = clip.oy + clip.sy * y2;
        if (!Number.isFinite(left) || !Number.isFinite(top) ||
            !Number.isFinite(right) || !Number.isFinite(bottom) ||
            right <= left || bottom <= top)
            return null;
        const x = Math.floor(left);
        const y = Math.floor(top);
        probe.x = x;
        probe.y = y;
        probe.width = Math.max(1, Math.ceil(right) - x);
        probe.height = Math.max(1, Math.ceil(bottom) - y);
        return clip.region.contains_rectangle(probe);
    } catch (_e) {
        return null;
    }
}
