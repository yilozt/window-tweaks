// Chrome colours derived from the window content.
//
// The sampler (lib/windowColors.js) reduces a window to one average RGB
// colour. This module turns that colour into the titlebar background, its
// foreground and the compact border, and decides whether the chrome is the
// dark or the light variant. It is pure so a plain gjs test can check it.

const DARK_TEXT = '#ffffff';
const LIGHT_TEXT = '#1e1e1e';

// sRGB linear luminance; a content colour above this reads as light, so the
// chrome switches to its light variant (dark text).
const LIGHT_CONTENT_LUMINANCE = 0.30;

// A chrome foreground above this luminance is light text on a dark titlebar,
// so the window controls draw their circles in white.
const LIGHT_FOREGROUND_LUMINANCE = 0.40;

function clamp(value, low, high) {
    return Math.min(Math.max(value, low), high);
}

function normalizeChannel(value) {
    const number = Number(value);
    if (!Number.isFinite(number))
        return 0;
    return clamp(Math.round(number), 0, 255);
}

function srgbToLinear(channel) {
    const value = channel / 255;
    return value <= 0.04045
        ? value / 12.92
        : Math.pow((value + 0.055) / 1.055, 2.4);
}

/** Relative luminance of an 8-bit RGB colour, in 0..1. */
export function luminance({r, g, b}) {
    return 0.2126 * srgbToLinear(normalizeChannel(r)) +
        0.7152 * srgbToLinear(normalizeChannel(g)) +
        0.0722 * srgbToLinear(normalizeChannel(b));
}

export function toHex({r, g, b}) {
    const hex = value => normalizeChannel(value).toString(16).padStart(2, '0');
    return `#${hex(r)}${hex(g)}${hex(b)}`;
}

/** Mix `colour` with `other`; `amount` 0 keeps colour, 1 returns other. */
export function mix(colour, other, amount) {
    const t = clamp(Number(amount) || 0, 0, 1);
    return {
        r: normalizeChannel(colour.r * (1 - t) + other.r * t),
        g: normalizeChannel(colour.g * (1 - t) + other.g * t),
        b: normalizeChannel(colour.b * (1 - t) + other.b * t),
    };
}

/**
 * Parse the CSS colour literals the chrome carries: `#rgb[a]`, `#rrggbb[aa]`,
 * `rgb()`/`rgba()` in the comma form and in GTK's `rgb(r g b / a)` form.
 * A keyword or a `var()`/`@name` reference returns null, so the caller keeps
 * its theme default. The channels and the alpha are returned; the ratio code
 * ignores the alpha where the solid colour is what matters.
 */
export function parseCssColor(value) {
    if (typeof value !== 'string')
        return null;
    const text = value.trim();
    let match = text.match(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
    if (match) {
        const hex = match[1];
        const step = hex.length <= 4 ? 1 : 2;
        const channel = index => {
            const part = hex.slice(index * step, index * step + step);
            return normalizeChannel(parseInt(step === 1 ? part + part : part,
                16));
        };
        const a = (hex.length === 4 || hex.length === 8)
            ? channel(3) / 255 : 1;
        return {r: channel(0), g: channel(1), b: channel(2), a};
    }
    match = text.match(
        /^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*(?:[,/]\s*([\d.]+%?))?\s*\)$/i);
    if (!match)
        return null;
    let alpha = 1;
    if (match[4] !== undefined) {
        alpha = match[4].endsWith('%')
            ? Number(match[4].slice(0, -1)) / 100
            : Number(match[4]);
    }
    return {
        r: normalizeChannel(match[1]),
        g: normalizeChannel(match[2]),
        b: normalizeChannel(match[3]),
        a: clamp(Number.isFinite(alpha) ? alpha : 1, 0, 1),
    };
}

/**
 * The visible shift a theme's outline gives its window background:
 * `composite(outline over background) - background`. A translucent white
 * rim contributes only its alpha share of the difference; an opaque rim
 * contributes the whole difference. Applying that shift to the sampled
 * background keeps the theme's border/background relationship instead of a
 * fixed lighter or darker line.
 */
export function borderShift(background, outline) {
    const bg = parseCssColor(background);
    const line = parseCssColor(outline);
    if (!bg || !line)
        return null;
    const a = line.a ?? 1;
    return {
        r: Math.round((line.r - bg.r) * a),
        g: Math.round((line.g - bg.g) * a),
        b: Math.round((line.b - bg.b) * a),
    };
}

/** Move a colour by a channel shift, clamped to the sRGB range. */
export function shiftColor(colour, shift) {
    const base = parseCssColor(colour);
    if (!base || !shift)
        return null;
    return {
        r: clamp(base.r + shift.r, 0, 255),
        g: clamp(base.g + shift.g, 0, 255),
        b: clamp(base.b + shift.b, 0, 255),
    };
}


/**
 * Recolour the hard ring layers of a parsed box-shadow (no offset, no blur,
 * a positive spread: the window border rings) with the sampled border colour.
 * Blurred drop-shadow layers keep the theme colours, and each ring keeps its
 * original alpha and width.
 *
 * @param {Array<{shape: number[], color: number[]}>} layers
 * @param {string} border - a CSS colour for the sampled border
 * @returns {Array<{shape: number[], color: number[]}>}
 */
export function recolourSampledRings(layers, border) {
    const colour = parseCssColor(border);
    if (!colour || !Array.isArray(layers))
        return layers;
    const rgb = [colour.r / 255, colour.g / 255, colour.b / 255];
    return layers.map(layer => {
        const [dx = 0, dy = 0, spread = 0, sigma = 0] = layer.shape ?? [];
        if (dx !== 0 || dy !== 0 || sigma !== 0 || spread <= 0)
            return layer;
        return {
            ...layer,
            color: [rgb[0], rgb[1], rgb[2], layer.color[3]],
        };
    });
}

/**
 * Which side of the titlebar a foreground colour sits on: `on-dark` for light
 * text, `on-light` for dark text, null when the colour cannot be read and the
 * theme class keeps owning the controls.
 */
export function chromeContrast(foreground) {
    const colour = parseCssColor(foreground);
    if (!colour)
        return null;
    return luminance(colour) > LIGHT_FOREGROUND_LUMINANCE
        ? 'on-dark'
        : 'on-light';
}

/**
 * Derive the chrome palette from the content colour.
 *
 * A dark content colour gets a darker titlebar with white text and a lighter
 * border; a light content colour gets a lighter titlebar with dark text and a
 * darker border. The result is a plain set of CSS colours plus the light/dark
 * choice, so the caller does not need the theme.
 */
export function deriveChromeColors(colour) {
    const base = {
        r: normalizeChannel(colour?.r),
        g: normalizeChannel(colour?.g),
        b: normalizeChannel(colour?.b),
    };
    const dark = luminance(base) <= LIGHT_CONTENT_LUMINANCE;
    const background = dark
        ? mix(base, {r: 0, g: 0, b: 0}, 0.35)
        : mix(base, {r: 255, g: 255, b: 255}, 0.5);
    const border = dark
        ? mix(base, {r: 255, g: 255, b: 255}, 0.55)
        : mix(base, {r: 0, g: 0, b: 0}, 0.4);
    return {
        dark,
        titlebarBg: toHex(background),
        titlebarFg: dark ? DARK_TEXT : LIGHT_TEXT,
        border: toHex(border),
    };
}
