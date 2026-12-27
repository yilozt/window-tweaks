// Chrome colours derived from the window content.
//
// The sampler (lib/windowColors.js) reduces a window to one average RGB
// colour. This module turns that colour into the titlebar background and
// foreground, decides whether the chrome is the dark or the light variant,
// and provides the colour arithmetic used by the frame styles. It is pure so
// a plain gjs test can check it.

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
 * Derive the fallback chrome palette from the content colour.
 *
 * A dark content colour gets a darker titlebar with white text; a light
 * content colour gets a lighter titlebar with dark text. The result is a plain
 * set of CSS colours plus the light/dark choice, so the caller does not need
 * the theme. The border is computed separately from the theme titlebar-to-
 * border offset.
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
    return {
        dark,
        titlebarBg: toHex(background),
        titlebarFg: dark ? DARK_TEXT : LIGHT_TEXT,
    };
}

/**
 * The titlebar palette for an accepted sample. A fixed strip uses its leading
 * shade directly; a pattern (a photo, video, game or other busy top edge)
 * uses the sample's overall average colour, shaded so the titlebar follows
 * the content's brightness with readable text instead of falling back to a
 * theme palette that may be opposite in brightness.
 *
 * @param {object} sample analysed strip, with `color`, `average`, `coverage`
 * @param {boolean} uniform whether the accepted look is a fixed strip
 * @param {?object} [partition] sidebar partition to paint
 * @returns {object} palette passed to the titlebar styles, `null` on opt-out
 */
export function sampledChromePalette(sample, uniform, partition = null) {
    const overall = sample.average ?? sample.color;
    const base = uniform ? sample.color : overall;
    const derived = deriveChromeColors(base);
    return {
        ...derived,
        titlebarBg: uniform ? toHex(sample.color) : derived.titlebarBg,
        uniform,
        partition,
        coverage: sample.coverage,
        average: sample.average,
    };
}
