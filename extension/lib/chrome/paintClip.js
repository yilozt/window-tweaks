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

export function redrawClip(paintContext, actor, {aligned = true} = {}) {
    try {
        if (!aligned)
            return null;
        if (actor?.is_in_clone_paint?.())
            return null;
        const region = paintContext.get_redraw_clip?.();
        if (!region || region.is_empty?.())
            return null;
        const size = actor.get_transformed_size?.() ??
            [actor.width, actor.height];
        if (!Array.isArray(size) || size.length < 2 ||
            Math.abs(size[0] - actor.width) > 0.5 ||
            Math.abs(size[1] - actor.height) > 0.5)
            return null;
        const [ax, ay] = actor.get_transformed_position();
        if (!Number.isFinite(ax) || !Number.isFinite(ay))
            return null;
        return {region, ox: ax, oy: ay, sx: 1, sy: 1};
    } catch (_e) {
        return null;
    }
}
