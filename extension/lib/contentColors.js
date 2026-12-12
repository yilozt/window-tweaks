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
 * its theme default. Only the channels are returned; the alpha is not used by
 * the contrast choice.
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
        return {r: channel(0), g: channel(1), b: channel(2)};
    }
    match = text.match(
        /^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)/i);
    if (!match)
        return null;
    return {
        r: normalizeChannel(match[1]),
        g: normalizeChannel(match[2]),
        b: normalizeChannel(match[3]),
    };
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
