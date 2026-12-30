// Pure resolution checks for rendering proxy titlebar controls.
//
// The proxy draws an analytic circle/pill and glyph per button. A resolved
// theme control is accepted only when its visual result can be reproduced by
// that model; otherwise the button stays on its St actor.

import {parseCssColor} from '../style/contentColors.js';

export function visibleColor(value) {
    const parsed = parseCssColor(value);
    return parsed && (parsed.a ?? 1) > 0 ? parsed : null;
}

export function colorFromCss(value, fallback) {
    if (value !== undefined && value !== null) {
        if (String(value).trim().toLowerCase() === 'transparent')
            return [0, 0, 0, 0];
        const parsed = parseCssColor(value);
        if (parsed) {
            return [parsed.r / 255, parsed.g / 255, parsed.b / 255,
                parsed.a ?? 1];
        }
    }
    return [...fallback];
}

function nonZeroBox(...values) {
    for (const value of values) {
        if (value === undefined || value === null)
            continue;
        for (const part of String(value).trim().split(/\s+/)) {
            const number = Number.parseFloat(part);
            if (Number.isFinite(number) && number !== 0)
                return true;
        }
    }
    return false;
}

function hasPadding(style) {
    return nonZeroBox(style.padding, style.paddingTop, style.paddingRight,
        style.paddingBottom, style.paddingLeft);
}

function hasMargin(style) {
    return nonZeroBox(style.margin, style.marginTop, style.marginRight,
        style.marginBottom, style.marginLeft);
}

function hasSize(style) {
    return style.width !== undefined || style.height !== undefined ||
        style.minWidth !== undefined || style.minHeight !== undefined;
}

export function analyticControlSupported(decls, themed, layers = {}) {
    const b = decls.button ?? {};
    const i = decls.image ?? {};
    const unsupported = style =>
        Boolean(style.backgroundImage || style.iconSource ||
            style.iconSize !== undefined || style.backgroundSize ||
            style.borderWidth || style.borderColor || style.border ||
            style.boxShadow);
    if (unsupported(b) || unsupported(i))
        return false;
    if (!themed)
        return true;
    const buttonFill = Boolean(layers.buttonFill);
    const imageFill = Boolean(layers.imageFill);
    if (!buttonFill && !imageFill)
        return false;
    if (buttonFill && imageFill)
        return false;
    if (hasPadding(b) || hasPadding(i) || hasMargin(i))
        return false;
    // A button background fills the button allocation, which is already the
    // proxy pill. An image background fills the child image allocation, so
    // explicit image dimensions (and explicit button sizes that constrain
    // that child) can make the St circle smaller than the proxy pill.
    if (hasSize(i))
        return false;
    if (imageFill && hasSize(b))
        return false;
    const radius = buttonFill ? b.borderRadius : i.borderRadius;
    return radius === '9999px';
}
