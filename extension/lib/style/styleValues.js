// Value grammars for GTK CSS: colours, shadows, radii and control boxes.
//
// Parsed values are shared by the user-style reader (userStyle.js) and the
// decoration cascade (chromeStyle.js). The functions are pure and do not
// touch files or GI.

import {normalizeShadow, shadowLayers} from './adwaitaStyle.js';

export const MAX_REFERENCE_DEPTH = 16;

// The HTML named colours; theme files use them for foregrounds and shades.
// A keyword outside this set stays unresolved, so the Shell theme keeps it.
const NAMED_COLORS = new Map([
    ['transparent', [0, 0, 0, 0]],
    ['white', [255, 255, 255, 1]],
    ['black', [0, 0, 0, 1]],
    ['silver', [192, 192, 192, 1]],
    ['gray', [128, 128, 128, 1]],
    ['grey', [128, 128, 128, 1]],
    ['red', [255, 0, 0, 1]],
    ['maroon', [128, 0, 0, 1]],
    ['yellow', [255, 255, 0, 1]],
    ['olive', [128, 128, 0, 1]],
    ['lime', [0, 255, 0, 1]],
    ['green', [0, 128, 0, 1]],
    ['aqua', [0, 255, 255, 1]],
    ['cyan', [0, 255, 255, 1]],
    ['teal', [0, 128, 128, 1]],
    ['blue', [0, 0, 255, 1]],
    ['navy', [0, 0, 128, 1]],
    ['fuchsia', [255, 0, 255, 1]],
    ['magenta', [255, 0, 255, 1]],
    ['purple', [128, 0, 128, 1]],
    ['orange', [255, 165, 0, 1]],
]);

const COLOR_FUNCTIONS = new Set([
    'rgb', 'rgba', 'hsl', 'hsla', 'color-mix', 'mix', 'alpha', 'shade',
    'lighter', 'darker',
]);

export function clamp(value, low, high) {
    return Math.min(Math.max(value, low), high);
}

function channelValue(value) {
    return Math.round(clamp(Number(value), 0, 255));
}

function alphaValue(value) {
    return Math.round(clamp(Number(value), 0, 1) * 1000) / 1000;
}

export function colorText(r, g, b, a = 1) {
    if (a >= 1)
        return `#${[r, g, b].map(value => channelValue(value).toString(16)
            .padStart(2, '0')).join('')}`;
    return `rgba(${channelValue(r)}, ${channelValue(g)}, ` +
        `${channelValue(b)}, ${alphaValue(a)})`;
}

/** Split on a top-level separator, ignoring separators inside functions. */
export function splitTop(text, separator = ',') {
    const parts = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '(')
            depth++;
        else if (ch === ')')
            depth--;
        else if (ch === separator && depth === 0) {
            parts.push(text.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(text.slice(start));
    return parts;
}

export function mediaMatches(prelude, dark, contrast) {
    let result = true;
    if (prelude.includes('prefers-color-scheme')) {
        const wantsDark = prelude.includes('dark');
        const wantsLight = prelude.includes('light');
        if (wantsDark && !wantsLight)
            result = result && dark;
        else if (wantsLight && !wantsDark)
            result = result && !dark;
        else if (prelude.includes('no-preference'))
            result = result && !dark;
        else
            result = false;
    }
    if (prelude.includes('prefers-contrast')) {
        if (prelude.includes('no-preference') || prelude.includes('less'))
            result = result && !contrast;
        else
            result = result && contrast;
    }
    return result;
}

/**
 * Replace `@name` and `var(--name[, fallback])` references by their raw
 * values. A reference the file does not define (for example
 * `@theme_bg_color`) leaves the whole value unresolved, so the Shell theme
 * keeps ownership of it.
 */
export function expandReferences(value, colors, vars) {
    let text = value.trim();
    for (let i = 0; i < MAX_REFERENCE_DEPTH; i++) {
        const next = text
            .replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/g,
                (match, name, fallback) => {
                    const raw = vars.get(name);
                    if (raw !== undefined)
                        return raw;
                    return fallback !== undefined ? fallback : match;
                })
            .replace(/@([\w-]+)/g, (match, name) => {
                const raw = colors.get(name);
                return raw !== undefined ? raw : match;
            });
        if (next === text)
            return /var\(|@[\w-]/.test(text) ? null : text;
        text = next;
    }
    return null;
}

function parseHex(text) {
    const match = text.match(/^#([0-9a-f]{3,8})$/i);
    if (!match || ![3, 4, 6, 8].includes(match[1].length))
        return null;
    const hex = match[1];
    const step = hex.length <= 4 ? 1 : 2;
    const part = index => hex.slice(index * step, index * step + step);
    const value = index => {
        const digits = part(index);
        return parseInt(step === 1 ? digits + digits : digits, 16);
    };
    return {
        r: value(0),
        g: value(1),
        b: value(2),
        a: hex.length === 4 || hex.length === 8 ? value(3) / 255 : 1,
    };
}

function parseNumber(text, base = 1) {
    const match = String(text).trim().match(/^(-?[\d.]+)(%)?$/);
    if (!match)
        return null;
    const number = Number(match[1]);
    if (!Number.isFinite(number))
        return null;
    return match[2] ? number * base / 100 : number;
}

function parseRgbFunction(args) {
    let channels;
    let alphaPart = null;
    if (args.includes(',')) {
        const parts = splitTop(args).map(part => part.trim());
        if (parts.length !== 3 && parts.length !== 4)
            return null;
        channels = parts.slice(0, 3);
        if (parts.length === 4)
            alphaPart = parts[3];
    } else {
        const slash = splitTop(args, '/');
        channels = slash[0].trim().split(/\s+/);
        if (channels.length !== 3 || channels.some(part => part === ''))
            return null;
        if (slash.length > 1)
            alphaPart = slash.slice(1).join('/').trim();
    }
    const values = channels.map(part => parseNumber(part, 255));
    if (values.some(value => value === null))
        return null;
    let a = 1;
    if (alphaPart !== null) {
        a = parseNumber(alphaPart);
        if (a === null)
            return null;
    }
    return {r: values[0], g: values[1], b: values[2], a};
}

function parseHslFunction(args) {
    let parts;
    let alphaPart = null;
    if (args.includes(',')) {
        parts = splitTop(args).map(part => part.trim());
        if (parts.length !== 3 && parts.length !== 4)
            return null;
        if (parts.length === 4)
            alphaPart = parts[3];
    } else {
        const slash = splitTop(args, '/');
        parts = slash[0].trim().split(/\s+/);
        if (parts.length !== 3 || parts.some(part => part === ''))
            return null;
        if (slash.length > 1)
            alphaPart = slash.slice(1).join('/').trim();
    }
    const hueText = parts[0].match(/^(-?[\d.]+)(deg|turn|rad|grad)?$/i);
    if (!hueText)
        return null;
    let hue = Number(hueText[1]);
    const unit = (hueText[2] ?? 'deg').toLowerCase();
    if (unit === 'turn')
        hue *= 360;
    else if (unit === 'rad')
        hue *= 180 / Math.PI;
    else if (unit === 'grad')
        hue *= 0.9;
    const saturation = parseNumber(parts[1], 1);
    const lightness = parseNumber(parts[2], 1);
    if (saturation === null || lightness === null)
        return null;
    let a = 1;
    if (alphaPart !== null) {
        a = parseNumber(alphaPart);
        if (a === null)
            return null;
    }
    const s = clamp(saturation, 0, 1);
    const l = clamp(lightness, 0, 1);
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const h = ((hue % 360) + 360) % 360 / 60;
    const x = c * (1 - Math.abs((h % 2) - 1));
    let r = 0;
    let g = 0;
    let b = 0;
    if (h < 1)
        [r, g, b] = [c, x, 0];
    else if (h < 2)
        [r, g, b] = [x, c, 0];
    else if (h < 3)
        [r, g, b] = [0, c, x];
    else if (h < 4)
        [r, g, b] = [0, x, c];
    else if (h < 5)
        [r, g, b] = [x, 0, c];
    else
        [r, g, b] = [c, 0, x];
    const m = l - c / 2;
    return {r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255, a};
}

function mixColors(first, second) {
    let w1 = first.weight;
    let w2 = second.weight;
    if (w1 === null && w2 === null) {
        w1 = 0.5;
        w2 = 0.5;
    } else if (w1 === null) {
        w1 = 1 - w2;
    } else if (w2 === null) {
        w2 = 1 - w1;
    }
    const total = w1 + w2;
    if (total <= 0)
        return null;
    const scale = total > 1 ? 1 / total : 1;
    const a1 = first.a * w1;
    const a2 = second.a * w2;
    const weight = a1 + a2;
    return {
        r: weight > 0 ? (first.r * a1 + second.r * a2) / weight : 0,
        g: weight > 0 ? (first.g * a1 + second.g * a2) / weight : 0,
        b: weight > 0 ? (first.b * a1 + second.b * a2) / weight : 0,
        a: (a1 + a2) * scale,
    };
}

function weightedColor(part, colors, vars) {
    const text = part.trim();
    const match = text.match(/^(.*?)(?:\s+([\d.]+)%)?$/s);
    if (!match || !match[1].trim())
        return null;
    const value = colorValue(match[1].trim(), colors, vars);
    if (!value)
        return null;
    return {...value, weight: match[2] !== undefined
        ? Number(match[2]) / 100
        : null};
}

function parseColorFunction(name, args, colors, vars) {
    switch (name) {
    case 'rgb':
    case 'rgba':
        return parseRgbFunction(args);
    case 'hsl':
    case 'hsla':
        return parseHslFunction(args);
    case 'color-mix': {
        const parts = splitTop(args).map(part => part.trim());
        if (parts.length !== 3 ||
            parts[0].toLowerCase().replace(/\s+/g, ' ') !== 'in srgb')
            return null;
        const first = weightedColor(parts[1], colors, vars);
        const second = weightedColor(parts[2], colors, vars);
        return first && second ? mixColors(first, second) : null;
    }
    case 'mix': {
        const parts = splitTop(args).map(part => part.trim());
        if (parts.length !== 3)
            return null;
        const first = colorValue(parts[0], colors, vars);
        const second = colorValue(parts[1], colors, vars);
        const factor = parseNumber(parts[2]);
        if (!first || !second || factor === null)
            return null;
        const t = clamp(factor, 0, 1);
        return {
            r: first.r + (second.r - first.r) * t,
            g: first.g + (second.g - first.g) * t,
            b: first.b + (second.b - first.b) * t,
            a: first.a + (second.a - first.a) * t,
        };
    }
    case 'alpha': {
        const parts = splitTop(args).map(part => part.trim());
        if (parts.length !== 2)
            return null;
        const base = colorValue(parts[0], colors, vars);
        const factor = parseNumber(parts[1]);
        return base && factor !== null ? {...base, a: base.a * factor} : null;
    }
    case 'shade':
    case 'darker':
    case 'lighter': {
        const parts = splitTop(args).map(part => part.trim());
        if (parts.length !== (name === 'shade' ? 2 : 1))
            return null;
        const base = colorValue(parts[0], colors, vars);
        if (!base)
            return null;
        const factor = name === 'shade'
            ? parseNumber(parts[1])
            : (name === 'lighter' ? 1.3 : 0.7);
        if (factor === null)
            return null;
        return {
            r: clamp(base.r * factor, 0, 255),
            g: clamp(base.g * factor, 0, 255),
            b: clamp(base.b * factor, 0, 255),
            a: base.a,
        };
    }
    default:
        return null;
    }
}

/**
 * Parse one CSS colour: a named colour, a hex literal, `rgb()`/`rgba()` in
 * either syntax, or the GTK colour functions themes use. Returns
 * `{r, g, b, a}` or null when the value is an expression this reader cannot
 * evaluate (for example `oklab(from ...)` or `currentColor`).
 */
function colorValue(value, colors, vars) {
    if (typeof value !== 'string')
        return null;
    const expanded = expandReferences(value, colors, vars);
    if (!expanded)
        return null;
    const text = expanded.trim();
    const named = NAMED_COLORS.get(text.toLowerCase());
    if (named)
        return {r: named[0], g: named[1], b: named[2], a: named[3]};
    const hex = parseHex(text);
    if (hex)
        return hex;
    const fn = text.match(/^([a-z-]+)\(([\s\S]*)\)$/i);
    if (!fn || !COLOR_FUNCTIONS.has(fn[1].toLowerCase()))
        return null;
    return parseColorFunction(fn[1].toLowerCase(), fn[2], colors, vars);
}

/** Parse a colour and return the CSS literal St's theme parser accepts. */
export function color(value, colors, vars) {
    const parsed = colorValue(value, colors, vars);
    return parsed ? colorText(parsed.r, parsed.g, parsed.b, parsed.a) : null;
}

/**
 * Replace every colour expression inside a shadow value. A reference or
 * expression this reader cannot evaluate leaves the shadow to the Shell
 * theme, because St would drop the declaration with a warning.
 *
 * The scan restarts after every rewrite so an outer expression can resolve a
 * colour that was just normalized, but a literal it produced itself (`rgba()`
 * still matches the pattern) must not be rewritten again: the cursor moves
 * past it. Without that, the first already normalized layer pins the scan
 * forever and a later `alpha()` layer reaches St unresolved, where the shadow
 * parser paints it opaque black instead of dropping it.
 */
export function colorizeShadow(value, colors, vars) {
    if (!value || /^\s*none\s*$/i.test(value))
        return null;
    const pattern =
        /(color-mix|rgba?|hsla?|mix|alpha|shade|lighter|darker)\(/gi;
    let text = value;
    let cursor = 0;
    for (let guard = 0; ; guard++) {
        if (guard > 256)
            return null;
        pattern.lastIndex = cursor;
        const match = pattern.exec(text);
        if (!match)
            break;
        const open = match.index + match[0].length - 1;
        let depth = 0;
        let end = -1;
        for (let j = open; j < text.length; j++) {
            if (text[j] === '(')
                depth++;
            else if (text[j] === ')' && --depth === 0) {
                end = j;
                break;
            }
        }
        if (end < 0)
            return null;
        const expression = text.slice(match.index, end + 1);
        const normalized = color(expression, colors, vars);
        if (!normalized)
            return null;
        if (normalized === expression) {
            cursor = end + 1;
            continue;
        }
        text = text.slice(0, match.index) + normalized + text.slice(end + 1);
        cursor = 0;
    }
    const expanded = expandReferences(text, colors, vars);
    if (!expanded || /var\(|@[\w-]|currentcolor/i.test(expanded))
        return null;
    // Every colour function this reader knows is resolved by now, and a fully
    // opaque colour became a hex literal; only the `rgba()` form is left.
    // Any other function (an oklab() relative colour, a helper this module
    // does not know) would reach St as an unrecognized colour term, and St
    // keeps its default shadow colour for it: opaque black.
    for (const match of expanded.matchAll(/([a-z-]+)\(/gi)) {
        if (match[1].toLowerCase() !== 'rgba')
            return null;
    }
    return normalizeShadow(expanded);
}

export function parseRadii(value, colors, vars) {
    if (!value)
        return null;
    const expanded = expandReferences(value, colors, vars);
    if (!expanded)
        return null;
    const parts = expanded.trim().split(/\s+/);
    if (parts.length === 0 || parts.length > 4)
        return null;
    if (parts.some(part => part !== '0' && !/^\d+(?:\.\d+)?px$/.test(part)))
        return null;
    const n = parts.map(part => part === '0' ? 0 : Number(part.slice(0, -2)));
    if (n.length === 1)
        return [n[0], n[0], n[0], n[0]];
    if (n.length === 2)
        return [n[0], n[1], n[0], n[1]];
    if (n.length === 3)
        return [n[0], n[1], n[2], n[1]];
    return n;
}

export function parseRadius(value, colors, vars) {
    if (!value)
        return null;
    const expanded = expandReferences(value, colors, vars);
    if (!expanded)
        return null;
    const match = expanded.trim().match(/^(\d+(?:\.\d+)?)px$/);
    if (match)
        return Number(match[1]);
    return expanded.trim() === '0' ? 0 : null;
}

// ---------------------------------------------------------------------------
// Window decoration rules
//
// libadwaita and a user's gtk.css draw the window frame, the headerbar and the
// title buttons with ordinary CSS rules. The Shell cannot run that stylesheet,
// so this reader keeps the rules the chrome needs: the window radius, rim and
// shadow, the headerbar colours and separator, and every state of the close,
// minimize and maximize buttons (including their images). Origin order is
// resolved by the caller: libadwaita's stylesheet is the base, the user's
// gtk.css overrides it.

export const CONTROL_NAMES = ['close', 'minimize', 'maximize'];
export const CONTROL_VARIANTS = ['normal', 'maximized'];

/** A length or a 1-4 length shorthand, in px, after references resolve. */
export function lengthValue(value, colors, vars, {multiple = false} = {}) {
    if (value === undefined)
        return null;
    const expanded = expandReferences(value, colors, vars);
    if (!expanded)
        return null;
    const parts = expanded.trim().split(/\s+/);
    if (parts.length === 0 || parts.length > (multiple ? 4 : 1))
        return null;
    const length = /^(?:\d+(?:\.\d+)?|\.\d+)px$/;
    if (parts.some(part => part !== '0' && !length.test(part)))
        return null;
    return parts.join(' ');
}

/** A single px number, as used by spacing, opacity and icon sizes. */
export function pxNumber(value, colors, vars) {
    if (value === undefined)
        return null;
    const expanded = expandReferences(value, colors, vars);
    if (!expanded)
        return null;
    const match = expanded.trim().match(/^(-?\d+(?:\.\d+)?)px$/);
    return match ? Number(match[1]) : null;
}

function backgroundSize(value, colors, vars) {
    if (value === undefined)
        return null;
    const expanded = expandReferences(value, colors, vars);
    if (!expanded)
        return null;
    const parts = expanded.trim().split(/\s+/);
    if (parts.length === 0 || parts.length > 2)
        return null;
    const size = parts.map(part => {
        if (part === 'auto')
            return null;
        const match = part.match(/^(\d+(?:\.\d+)?)px$/);
        return match ? Number(match[1]) : NaN;
    });
    if (size.some(Number.isNaN))
        return null;
    return {width: size[0], height: size[1] ?? size[0]};
}

/**
 * The first colour in a shorthand (`1px solid mix(...)`) or in one layer of a
 * box shadow. `colorizeShadow` resolves GTK's helpers, which are the common
 * way a theme writes an outline, a border and a separator.
 */
export function firstColor(value, colors, vars) {
    if (!value)
        return null;
    const direct = color(value, colors, vars);
    if (direct)
        return direct;
    const normalized = colorizeShadow(value, colors, vars);
    const text = normalized ?? value;
    const match = text.match(/rgba?\([^)]*\)|#[0-9a-f]{3,8}\b/i);
    return match ? color(match[0], colors, vars) : null;
}

function imageUrls(value) {
    return [...value.matchAll(
        /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)]
        .map(match => (match[1] ?? match[2] ?? match[3] ?? '').trim())
        .filter(Boolean);
}

/**
 * A CSS background image. -gtk-scaled() carries the 1x and 2x asset; keep
 * both so the frame can pick the one matching the monitor scale.
 */
export function parseBackgroundImage(value) {
    if (typeof value !== 'string')
        return undefined;
    const text = value.trim();
    if (/^none$/i.test(text))
        return null;
    const urls = imageUrls(text);
    if (urls.length === 0)
        return undefined;
    return {small: urls[0], large: urls[1] ?? urls[0]};
}

/** -gtk-icon-source is the GTK property that replaces a symbolic glyph. */
function parseIconSource(value) {
    if (typeof value !== 'string')
        return undefined;
    const text = value.trim();
    if (/^none$/i.test(text))
        return null;
    const image = parseBackgroundImage(text);
    if (image)
        return {image};
    const themed = text.match(/-gtk-icontheme\(\s*["']?([^"')]+)["']?\s*\)/i);
    if (themed)
        return {iconName: themed[1]};
    return undefined;
}

/** `color-mix(in srgb, currentColor 10%, transparent)` as an alpha. */
function currentColorMix(value) {
    if (typeof value !== 'string' || !/currentcolor/i.test(value))
        return null;
    const call = value.match(/color-mix\(([\s\S]*)\)/i);
    if (!call)
        return null;
    const parts = splitTop(call[1]).map(part => part.trim());
    if (parts.length !== 3 ||
        parts[0].toLowerCase().replace(/\s+/g, ' ') !== 'in srgb')
        return null;
    const parse = text => {
        const match = text.match(
            /^(currentcolor|transparent)(?:\s+([\d.]+)%)?$/i);
        if (!match)
            return null;
        return {
            name: match[1].toLowerCase(),
            weight: match[2] === undefined ? null : Number(match[2]) / 100,
        };
    };
    const first = parse(parts[1]);
    const second = parse(parts[2]);
    if (!first || !second)
        return null;
    const current = first.name === 'currentcolor' ? first
        : (second.name === 'currentcolor' ? second : null);
    const clear = first.name === 'transparent' ? first
        : (second.name === 'transparent' ? second : null);
    if (!current || !clear)
        return null;
    const alpha = current.weight ?? (clear.weight === null
        ? 0.5 : 1 - clear.weight);
    return clamp(alpha, 0, 1);
}

// St has no percentage lengths, so a theme's `border-radius: 100%` (the
// circle behind a window-control glyph) would be dropped and the grey
// background would paint as a square. At 50 % the radius already reaches the
// middle of the box; every larger percentage is the same pill, which St can
// take as a length.
const FULL_RADIUS = '9999px';

/** A control corner radius, accepting the percentage GTK themes use. */
function controlRadius(value, colors, vars) {
    if (value === undefined)
        return null;
    const expanded = expandReferences(value, colors, vars);
    if (!expanded)
        return null;
    const parts = expanded.trim().split(/\s+/);
    if (parts.length === 0 || parts.length > 4)
        return null;
    const out = [];
    for (const part of parts) {
        if (part === '0') {
            out.push(part);
            continue;
        }
        if (/^(?:\d+(?:\.\d+)?|\.\d+)px$/.test(part)) {
            out.push(part);
            continue;
        }
        const percent = part.match(/^(\d+(?:\.\d+)?)%$/);
        if (!percent || Number(percent[1]) < 50)
            return null;
        out.push(FULL_RADIUS);
    }
    if (out.length === 4 && out.every(part => part === out[0]))
        return out[0];
    return out.join(' ');
}

export function parseControlDeclarations(decls, colors, vars) {
    const out = {};
    const setLength = (key, name, options) => {
        if (!decls.has(name))
            return;
        const value = lengthValue(decls.get(name), colors, vars, options);
        if (value !== null)
            out[key] = value;
    };
    setLength('minWidth', 'min-width');
    setLength('minHeight', 'min-height');
    setLength('width', 'width');
    setLength('height', 'height');
    setLength('padding', 'padding', {multiple: true});
    setLength('paddingTop', 'padding-top');
    setLength('paddingRight', 'padding-right');
    setLength('paddingBottom', 'padding-bottom');
    setLength('paddingLeft', 'padding-left');
    // St's box layout has no negative margins: a control that carries one
    // reports an overflowed preferred height (2^33) and every control in the
    // cluster stretches to the titlebar. GTK uses a negative margin to let a
    // hovered control grow over its slot, so keep the padding that draws the
    // larger circle and drop the margin; the control stays centred instead of
    // overflowing (windowControl.js aligns it).
    setLength('margin', 'margin', {multiple: true});
    setLength('marginTop', 'margin-top');
    setLength('marginRight', 'margin-right');
    setLength('marginBottom', 'margin-bottom');
    setLength('marginLeft', 'margin-left');
    const radius = controlRadius(decls.get('border-radius'), colors, vars);
    if (radius !== null)
        out.borderRadius = radius;
    if (decls.has('background-color')) {
        const value = decls.get('background-color');
        const normal = color(value, colors, vars);
        if (normal)
            out.backgroundColor = normal;
        else if (/^transparent$/i.test(value.trim()))
            out.backgroundColor = 'transparent';
        else {
            const alpha = currentColorMix(value);
            if (alpha !== null)
                out.backgroundColorCurrent = alpha;
        }
    }
    if (decls.has('background-image'))
        out.backgroundImage = parseBackgroundImage(decls.get('background-image'));
    if (decls.has('background-size')) {
        const size = backgroundSize(decls.get('background-size'), colors, vars);
        if (size)
            out.backgroundSize = size;
    }
    if (decls.has('-gtk-icon-source')) {
        const source = parseIconSource(decls.get('-gtk-icon-source'));
        if (source !== undefined)
            out.iconSource = source;
    }
    if (decls.has('-gtk-icon-size')) {
        const size = pxNumber(decls.get('-gtk-icon-size'), colors, vars);
        if (size !== null && size > 0)
            out.iconSize = size;
    }
    if (decls.has('color')) {
        const value = color(decls.get('color'), colors, vars);
        if (value)
            out.color = value;
    }
    if (decls.has('opacity')) {
        const value = parseNumber(decls.get('opacity'));
        if (value !== null)
            out.opacity = clamp(value, 0, 1);
    }
    if (decls.has('box-shadow')) {
        const shadow = colorizeShadow(decls.get('box-shadow'), colors, vars);
        if (shadow)
            out.boxShadow = shadowLayers(shadow)[0] ?? null;
        else if (/^none$/i.test(decls.get('box-shadow').trim()))
            out.boxShadow = null;
    }
    if (decls.has('border')) {
        const value = decls.get('border').trim();
        if (/^none$/i.test(value)) {
            out.border = null;
        } else {
            const match = value.match(
                /^(\d+(?:\.\d+)?px)\s+(solid|none|dashed|dotted|double|groove|ridge|inset|outset)\s+([\s\S]+)$/i);
            if (match) {
                out.borderWidth = match[1];
                out.borderStyle = match[2].toLowerCase();
                const borderColor = firstColor(match[3], colors, vars);
                if (borderColor)
                    out.borderColor = borderColor;
            } else {
                const borderColor = firstColor(value, colors, vars);
                if (borderColor)
                    out.borderColor = borderColor;
            }
        }
    }
    if (decls.has('border-color')) {
        const borderColor = firstColor(decls.get('border-color'), colors, vars);
        if (borderColor)
            out.borderColor = borderColor;
    }
    return out;
}

/** A 1-4 value box (padding/margin) as top/right/bottom/left px strings. */
export function boxValues(value, colors, vars) {
    if (value === undefined)
        return null;
    const expanded = expandReferences(value, colors, vars);
    if (!expanded)
        return null;
    const parts = expanded.trim().split(/\s+/);
    if (parts.length === 0 || parts.length > 4)
        return null;
    if (parts.some(part => part !== '0' &&
        !/^-?(?:\d+(?:\.\d+)?|\.\d+)px$/.test(part)))
        return null;
    const values = parts.map(part => part === '0' ? 0
        : Number(part.slice(0, -2)));
    const [top, right = top, bottom = top, left = right] = values;
    return {top, right, bottom, left};
}

export function addBox(first, second) {
    if (!first)
        return second;
    if (!second)
        return first;
    return {
        top: first.top + second.top,
        right: first.right + second.right,
        bottom: first.bottom + second.bottom,
        left: first.left + second.left,
    };
}

export function boxText(box) {
    if (!box)
        return null;
    const value = number => number === 0 ? '0' : `${number}px`;
    return `${value(box.top)} ${value(box.right)} ${value(box.bottom)} ` +
        `${value(box.left)}`;
}
