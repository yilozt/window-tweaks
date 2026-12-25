// Pure ring-strip layout for the analytic window chrome.
//
// The actor is larger than the decorated window by the shadow pads. Only the
// shadow reach and the inner outline band need fragments; the window interior
// must stay untouched. The top and bottom bands are split horizontally so a
// rounded corner's deep square only overdraws the corner width, while the
// straight edge between corners stays as thin as the outline band.

/**
 * @param {number} width - Actor width in device pixels.
 * @param {number} height - Actor height in device pixels.
 * @param {{left: number, right: number, top: number, bottom: number}} pads
 * @param {number[]} radii - [top-left, top-right, bottom-right, bottom-left].
 * @param {number} outlineWidth - Theme outline width in logical pixels.
 * @returns {Array<number[]>} Non-overlapping [x1, y1, x2, y2] rectangles.
 */
export function buildChromeStrips(width, height, pads, radii, outlineWidth) {
    if (!(width > 0) || !(height > 0))
        return [];
    const pad = side => Math.max(0, Number(pads?.[side]) || 0);
    const left = pad('left');
    const right = pad('right');
    const top = pad('top');
    const bottom = pad('bottom');
    // Match the shader: corner radii clamp to half the decorated window, so
    // the top corner square can never consume the whole actor height.
    const radiusLimit = Math.max(0,
        Math.min(width - left - right, height - top - bottom)) / 2;
    const radius = index => Math.min(
        Math.max(0, Number(radii?.[index]) || 0), radiusLimit);
    const r0 = radius(0);
    const r1 = radius(1);
    const r2 = radius(2);
    const r3 = radius(3);

    const outline = Math.ceil(Math.max(0, Number(outlineWidth) || 0)) + 1;
    const topInside = Math.max(outline, r0, r1);
    const bottomInside = Math.max(outline, r2, r3);
    const topH = Math.min(height, top + topInside);
    const bottomH = Math.min(height - topH, bottom + bottomInside);
    const middleTop = topH;
    const middleBottom = height - bottomH;
    const middleHeight = middleBottom - middleTop;
    const leftW = Math.min(width, left + outline);
    const rightW = Math.min(width - leftW, right + outline);

    const rects = [];
    const push = (x1, y1, x2, y2) => {
        if (x2 > x1 && y2 > y1)
            rects.push([x1, y1, x2, y2]);
    };

    // Top band. A rounded corner's cutout lies in its corner square; the
    // straight span between the corner squares only needs the outline depth.
    const topMidH = Math.min(topH, top + outline);
    if (topH > 0) {
        if (topMidH >= topH) {
            push(0, 0, width, topH);
        } else {
            const ltW = Math.min(width, left + Math.max(outline, r0));
            const rtW = Math.min(width - ltW, right + Math.max(outline, r1));
            push(0, 0, ltW, topH);
            push(ltW, 0, width - rtW, topMidH);
            push(width - rtW, 0, width, topH);
        }
    }

    // Bottom band, mirrored.
    const bottomMidH = Math.min(bottomH, bottom + outline);
    if (bottomH > 0) {
        const y0 = height - bottomH;
        if (bottomMidH >= bottomH) {
            push(0, y0, width, height);
        } else {
            const lbW = Math.min(width, left + Math.max(outline, r3));
            const rbW = Math.min(width - lbW, right + Math.max(outline, r2));
            push(0, y0, lbW, height);
            push(lbW, height - bottomMidH, width - rbW, height);
            push(width - rbW, y0, width, height);
        }
    }

    if (middleHeight > 0 && leftW > 0)
        push(0, middleTop, leftW, middleBottom);
    if (middleHeight > 0 && rightW > 0)
        push(width - rightW, middleTop, width, middleBottom);
    return rects;
}
