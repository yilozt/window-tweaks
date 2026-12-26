// Straight interior geometry of the rounded content mask.
//
// Pure math for the fast partial-damage path: the mask is fully opaque away
// from the rounded corners and edges, so a redraw clip entirely inside that
// interior can paint the client actor directly without an offscreen buffer or
// a hard-edged corner clip. All returned rectangles are conservative integer
// bounds in the paint target's pixel space.

const clampRadii = (width, height, radii) => {
    const limit = Math.min(width, height) / 2;
    const result = new Array(4);
    for (let i = 0; i < 4; i++) {
        result[i] = Math.min(Math.max(Number(radii?.[i] ?? 0) || 0, 0),
            limit);
    }
    return result;
};

/**
 * Actor-local integer rectangle where the rounded mask is fully opaque.
 *
 * @param {number} offsetX - window offset inside the actor.
 * @param {number} offsetY - window offset inside the actor.
 * @param {number} width - window width.
 * @param {number} height - window height.
 * @param {number[]} radii - [top-left, top-right, bottom-right, bottom-left].
 * @param {number} texelScale - mask scale in texels per actor pixel.
 * @returns {?{x1: number, y1: number, x2: number, y2: number}}
 */
export function contentInterior(offsetX, offsetY, width, height, radii,
    texelScale) {
    if (!(width > 0) || !(height > 0))
        return null;
    const scale = Number.isFinite(texelScale) && texelScale > 0
        ? texelScale
        : 1;
    // coverage(d) = clamp(0.5 - d * texelScale, 0, 1), and the shader also
    // measures radius in actor pixels, so keep one extra logical pixel.
    const margin = Math.ceil(0.5 / scale) + 1;
    const r = clampRadii(width, height, radii);
    const x0 = Number(offsetX) || 0;
    const y0 = Number(offsetY) || 0;
    const x1 = x0 + width;
    const y1 = y0 + height;
    const interior = {
        x1: Math.ceil(x0 + Math.max(r[0], r[3]) + margin),
        y1: Math.ceil(y0 + Math.max(r[0], r[1]) + margin),
        x2: Math.floor(x1 - Math.max(r[1], r[2]) - margin),
        y2: Math.floor(y1 - Math.max(r[2], r[3]) - margin),
    };
    if (interior.x2 <= interior.x1 || interior.y2 <= interior.y1)
        return null;
    return interior;
}

/**
 * Pixel-space rectangles covering the actor bounds outside the interior.
 * The region lies entirely inside the interior exactly when it does not
 * overlap any of these rectangles.
 *
 * @param {number} originX - actor origin in clip pixel space.
 * @param {number} originY - actor origin in clip pixel space.
 * @param {number} scaleX - actor pixels to clip pixels.
 * @param {number} scaleY - actor pixels to clip pixels.
 * @param {number} actorWidth - actor width.
 * @param {number} actorHeight - actor height.
 * @param {{x1: number, y1: number, x2: number, y2: number}} interior
 * @returns {Array<number[]>} Non-empty [x1, y1, x2, y2] integer rectangles.
 */
export function contentOutsideRects(originX, originY, scaleX, scaleY,
    actorWidth, actorHeight, interior) {
    if (!(actorWidth > 0) || !(actorHeight > 0) ||
        !(scaleX > 0) || !(scaleY > 0) ||
        !Number.isFinite(originX) || !Number.isFinite(originY))
        return [];
    const left = Math.floor(originX);
    const top = Math.floor(originY);
    const right = Math.ceil(originX + scaleX * actorWidth);
    const bottom = Math.ceil(originY + scaleY * actorHeight);
    // Shrink the interior to integer pixel bounds so the outside cover is
    // never smaller than the real exterior.
    const innerLeft = Math.ceil(originX + scaleX * interior.x1);
    const innerTop = Math.ceil(originY + scaleY * interior.y1);
    const innerRight = Math.floor(originX + scaleX * interior.x2);
    const innerBottom = Math.floor(originY + scaleY * interior.y2);
    const rects = [];
    const push = (x1, y1, x2, y2) => {
        if (x2 > x1 && y2 > y1)
            rects.push([x1, y1, x2, y2]);
    };
    if (innerRight <= innerLeft || innerBottom <= innerTop) {
        push(left, top, right, bottom);
        return rects;
    }
    push(left, top, right, innerTop);
    push(left, innerBottom, right, bottom);
    push(left, innerTop, innerLeft, innerBottom);
    push(innerRight, innerTop, right, innerBottom);
    return rects;
}


/**
 * Partition the rounded mask area into cached corner tiles, edge strips and
 * direct rectangles, in actor-local coordinates and on the paint target's
 * pixel grid.
 *
 * The cached strips hold only the rounded corners and the antialias rim along
 * the four straight edges; the rest of the opaque area is returned as direct
 * rectangles for a hard ClipNode without a mask seam. Square-cornered
 * fractional windows fall back to the band layout and tiny windows to a single
 * strip.
 *
 * @param {object} options
 * @param {number} options.offsetX - window offset inside the actor.
 * @param {number} options.offsetY - window offset inside the actor.
 * @param {number} options.width - window width.
 * @param {number} options.height - window height.
 * @param {number[]} options.radii - [top-left, top-right, bottom-right, bottom-left].
 * @param {number} options.texelScale - mask scale in texels per actor pixel.
 * @param {number} options.densityX - actor pixels to paint-target pixels.
 * @param {number} options.densityY - actor pixels to paint-target pixels.
 * @param {number} options.baseLeft - actor-local x of paint-target pixel 0.
 * @param {number} options.baseTop - actor-local y of paint-target pixel 0.
 * @param {boolean} [options.pixelAligned] - window edges land on target pixels.
 * @returns {?{strips: Array<{id: string, x1: number, y1: number,
 *   x2: number, y2: number, widthPx: number, heightPx: number}>,
 *   middle: ?{x1: number, y1: number, x2: number, y2: number},
 *   direct: Array<{x1: number, y1: number, x2: number, y2: number}>}}
 */
export function contentStripLayout({
    offsetX = 0,
    offsetY = 0,
    width = 0,
    height = 0,
    radii = [0, 0, 0, 0],
    texelScale = 1,
    densityX = 0,
    densityY = 0,
    baseLeft = 0,
    baseTop = 0,
    pixelAligned = false,
} = {}) {
    if (!(width > 0) || !(height > 0) ||
        !(densityX > 0) || !(densityY > 0) ||
        !Number.isFinite(densityX) || !Number.isFinite(densityY) ||
        !Number.isFinite(baseLeft) || !Number.isFinite(baseTop))
        return null;
    const px = value => (value - baseLeft) * densityX;
    const py = value => (value - baseTop) * densityY;
    const outerX0 = Math.floor(px(offsetX)) - 1;
    const outerY0 = Math.floor(py(offsetY)) - 1;
    const outerX1 = Math.ceil(px(offsetX + width)) + 1;
    const outerY1 = Math.ceil(py(offsetY + height)) + 1;
    if (outerX1 <= outerX0 || outerY1 <= outerY0)
        return null;

    const actorX = value => baseLeft + value / densityX;
    const actorY = value => baseTop + value / densityY;
    const rects = [];
    const push = (id, x0, y0, x1, y1) => {
        if (x1 > x0 && y1 > y0)
            rects.push([id, x0, y0, x1, y1]);
    };

    if (pixelAligned) {
        const clamped = clampRadii(width, height, radii);
        const [r0, r1, r2, r3] = clamped;
        const leftReach = Math.max(r0, r3);
        const rightReach = Math.max(r1, r2);
        const topH = Math.max(r0, r1);
        const bottomH = Math.max(r2, r3);
        const hasLeft = leftReach > 0.01;
        const hasRight = rightReach > 0.01;
        const hasTop = topH > 0.01;
        const hasBottom = bottomH > 0.01;
        const winX0 = px(offsetX);
        const winX1 = px(offsetX + width);
        const winY0 = py(offsetY);
        const winY1 = py(offsetY + height);
        // At pixel alignment with at least one texel per actor pixel the
        // straight edges need no mask: only the four rounded corners are
        // buffered, and the straight spans paint the client directly. Narrow
        // or short windows where the corners meet keep the band layout.
        if (texelScale >= 1) {
            const leftEnd = hasLeft
                ? Math.min(winX1, Math.ceil(px(offsetX + leftReach)) + 1)
                : winX0;
            const rightStart = hasRight
                ? Math.max(winX0,
                    Math.floor(px(offsetX + width - rightReach)) - 1)
                : winX1;
            const topEnd = hasTop
                ? Math.min(winY1, Math.ceil(py(offsetY + topH)) + 1)
                : winY0;
            const bottomStart = hasBottom
                ? Math.max(winY0,
                    Math.floor(py(offsetY + height - bottomH)) - 1)
                : winY1;
            if ((!hasLeft || !hasRight || leftEnd < rightStart) &&
                (!hasTop || !hasBottom || topEnd < bottomStart)) {
                if (r0 > 0.01)
                    push('top-left', outerX0, outerY0, leftEnd, topEnd);
                if (r1 > 0.01)
                    push('top-right', rightStart, outerY0, outerX1, topEnd);
                if (r3 > 0.01)
                    push('bottom-left', outerX0, bottomStart, leftEnd,
                        outerY1);
                if (r2 > 0.01)
                    push('bottom-right', rightStart, bottomStart, outerX1,
                        outerY1);
                const direct = [];
                const pushDirect = (x0, y0, x1, y1) => {
                    if (x1 <= x0 || y1 <= y0)
                        return;
                    direct.push({
                        x1: actorX(x0),
                        y1: actorY(y0),
                        x2: actorX(x1),
                        y2: actorY(y1),
                    });
                };
                pushDirect(r0 > 0.01 ? leftEnd : winX0, winY0,
                    r1 > 0.01 ? rightStart : winX1, topEnd);
                const midTop = hasTop ? topEnd : winY0;
                const midBottom = hasBottom ? bottomStart : winY1;
                pushDirect(winX0, midTop, winX1, midBottom);
                pushDirect(r3 > 0.01 ? leftEnd : winX0, bottomStart,
                    r2 > 0.01 ? rightStart : winX1, winY1);
                const middle = midBottom > midTop ? {
                    x1: actorX(winX0),
                    y1: actorY(midTop),
                    x2: actorX(winX1),
                    y2: actorY(midBottom),
                } : null;
                const strips = rects.map(([id, x0, y0, x1, y1]) => ({
                    id,
                    x1: actorX(x0),
                    y1: actorY(y0),
                    x2: actorX(x1),
                    y2: actorY(y1),
                    widthPx: x1 - x0,
                    heightPx: y1 - y0,
                }));
                if (!middle && strips.length === 0)
                    return null;
                return {strips, middle, direct};
            }
        }
        let topEnd = hasTop
            ? Math.ceil(py(offsetY + topH)) + 1
            : null;
        let bottomStart = hasBottom
            ? Math.floor(py(offsetY + height - bottomH)) - 1
            : null;
        if (hasTop && hasBottom && topEnd > bottomStart) {
            // Clamped radii can bring the corner bands together, and their
            // target-pixel padding can then overlap. Collapse both onto one
            // shared split so rows are composited exactly once.
            const split = Math.min(outerY1, Math.max(outerY0,
                Math.floor((topEnd + bottomStart) / 2)));
            topEnd = split;
            bottomStart = split;
        }
        let midTop = py(offsetY);
        let midBottom = py(offsetY + height);
        if (hasTop) {
            push('top', outerX0, outerY0, outerX1, topEnd);
            midTop = Math.max(midTop, topEnd);
        }
        if (hasBottom) {
            push('bottom', outerX0, bottomStart, outerX1, outerY1);
            midBottom = Math.min(midBottom, bottomStart);
        }
        const middle = midBottom > midTop ? {
            x1: offsetX,
            y1: actorY(midTop),
            x2: offsetX + width,
            y2: actorY(midBottom),
        } : null;
        const strips = rects.map(([id, x0, y0, x1, y1]) => ({
            id,
            x1: actorX(x0),
            y1: actorY(y0),
            x2: actorX(x1),
            y2: actorY(y1),
            widthPx: x1 - x0,
            heightPx: y1 - y0,
        }));
        if (!middle && strips.length === 0)
            return null;
        const direct = middle ? [middle] : [];
        return {strips, middle, direct};
    }

    const interior = contentInterior(offsetX, offsetY, width, height,
        radii, texelScale);
    let inner = null;
    if (interior) {
        const x0 = Math.max(outerX0, Math.ceil(px(interior.x1)));
        const y0 = Math.max(outerY0, Math.ceil(py(interior.y1)));
        const x1 = Math.min(outerX1, Math.floor(px(interior.x2)));
        const y1 = Math.min(outerY1, Math.floor(py(interior.y2)));
        if (x1 > x0 && y1 > y0)
            inner = {x0, y0, x1, y1};
    }
    const direct = [];
    const pushDirect = (x0, y0, x1, y1) => {
        if (x1 <= x0 || y1 <= y0)
            return;
        direct.push({
            x1: actorX(x0),
            y1: actorY(y0),
            x2: actorX(x1),
            y2: actorY(y1),
        });
    };
    if (!inner) {
        push('all', outerX0, outerY0, outerX1, outerY1);
    } else if (!clampRadii(width, height, radii)
        .some(radius => radius > 0.01)) {
        push('top', outerX0, outerY0, outerX1, inner.y0);
        push('bottom', outerX0, inner.y1, outerX1, outerY1);
        push('left', outerX0, inner.y0, inner.x0, inner.y1);
        push('right', inner.x1, inner.y0, outerX1, inner.y1);
        pushDirect(inner.x0, inner.y0, inner.x1, inner.y1);
    } else {
        // Keep only the corner squares and the thin antialias rim on the
        // four straight edges; the rest of the straight spans paint directly.
        const scale = Number.isFinite(texelScale) && texelScale > 0
            ? texelScale
            : 1;
        const margin = Math.ceil(0.5 / scale) + 1;
        const clampPx = (value, low, high) =>
            Math.min(high, Math.max(low, value));
        const edgeX0 = clampPx(Math.ceil(px(offsetX + margin)),
            outerX0, inner.x0);
        const edgeX1 = clampPx(Math.floor(px(offsetX + width - margin)),
            inner.x1, outerX1);
        const edgeY0 = clampPx(Math.ceil(py(offsetY + margin)),
            outerY0, inner.y0);
        const edgeY1 = clampPx(Math.floor(py(offsetY + height - margin)),
            inner.y1, outerY1);
        push('top-left', outerX0, outerY0, inner.x0, inner.y0);
        push('top-right', inner.x1, outerY0, outerX1, inner.y0);
        push('top-edge', inner.x0, outerY0, inner.x1, edgeY0);
        push('bottom-left', outerX0, inner.y1, inner.x0, outerY1);
        push('bottom-right', inner.x1, inner.y1, outerX1, outerY1);
        push('bottom-edge', inner.x0, edgeY1, inner.x1, outerY1);
        push('left-edge', outerX0, inner.y0, edgeX0, inner.y1);
        push('right-edge', edgeX1, inner.y0, outerX1, inner.y1);
        pushDirect(inner.x0, edgeY0, inner.x1, edgeY1);
        pushDirect(edgeX0, inner.y0, inner.x0, inner.y1);
        pushDirect(inner.x1, inner.y0, edgeX1, inner.y1);
    }
    const strips = rects.map(([id, x0, y0, x1, y1]) => {
        const ax1 = actorX(x0);
        const ay1 = actorY(y0);
        return {
            id,
            x1: ax1,
            y1: ay1,
            x2: actorX(x1),
            y2: actorY(y1),
            widthPx: x1 - x0,
            heightPx: y1 - y0,
        };
    });
    const middle = inner ? {
        x1: actorX(inner.x0),
        y1: actorY(inner.y0),
        x2: actorX(inner.x1),
        y2: actorY(inner.y1),
    } : null;
    return {strips, middle, direct};
}

/**
 * Decide which strips of a cached content buffer need a new offscreen read.
 *
 * Missing strips are always refreshed; valid strips only when the current
 * damage intersects them. Returning `all` lets the caller render the actor
 * once without a clip instead of a clipped subset.
 *
 * @param {Array<{id: string}>} strips - layout strips.
 * @param {?Set<string>} validIds - strip ids already valid in the buffer.
 * @param {(strip: object) => boolean} intersects - whether damage touches it.
 * @returns {{ids: string[], all: boolean}}
 */
export function stripRefreshPlan(strips, validIds, intersects) {
    if (!Array.isArray(strips) || strips.length === 0)
        return {ids: [], all: false};
    const refresh = [];
    for (const strip of strips) {
        if (validIds?.has?.(strip.id) && !intersects(strip))
            continue;
        refresh.push(strip.id);
    }
    return {ids: refresh, all: refresh.length === strips.length};
}
