// The GTK CSS reader and decoration cascade.
//
// The chrome needs a small subtree of the GTK window tree: the window, its
// headerbar, the window-handle box, the title label and the window-control
// buttons. cssSyntax.js parses the stylesheets, cssSelector.js matches the
// real selectors against that virtual tree, and this module builds the CSS
// cascade: origin, `!important`, specificity and source order, shorthand
// expansion, inherited custom properties and media blocks. It is not a GTK
// renderer: it computes the properties the frame and the control widgets
// consume, and leaves a value it cannot evaluate to the Shell theme instead of
// guessing.
//
// The value layer still parses colours and URLs; those are value grammars,
// not a substitute for parsing the stylesheet structure.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {normalizeShadow, shadowLayers} from './adwaitaStyle.js';
import {parseStylesheet} from './cssSyntax.js';
import {
    matchSelectorList,
    nodeIndexKeys,
    parseSelectorList,
    selectorIndexKeys,
} from './cssSelector.js';

const COMMENT = /\/\*[\s\S]*?\*\//g;
const IMPORT = new RegExp(
    '@import\\s+(?:url\\(\\s*(?:"([^"]*)"|\'([^\']*)\'|([^)]*))\\s*\\)' +
    '|"([^"]*)"|\'([^\']*)\')\\s*([^;]*);', 'gi');
const MAX_IMPORT_DEPTH = 16;
const MAX_REFERENCE_DEPTH = 16;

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

function clamp(value, low, high) {
    return Math.min(Math.max(value, low), high);
}

function channelValue(value) {
    return Math.round(clamp(Number(value), 0, 255));
}

function alphaValue(value) {
    return Math.round(clamp(Number(value), 0, 1) * 1000) / 1000;
}

function colorText(r, g, b, a = 1) {
    if (a >= 1)
        return `#${[r, g, b].map(value => channelValue(value).toString(16)
            .padStart(2, '0')).join('')}`;
    return `rgba(${channelValue(r)}, ${channelValue(g)}, ` +
        `${channelValue(b)}, ${alphaValue(a)})`;
}

/** Split on a top-level separator, ignoring separators inside functions. */
function splitTop(text, separator = ',') {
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

function mediaMatches(prelude, dark, contrast) {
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
function expandReferences(value, colors, vars) {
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
function color(value, colors, vars) {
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
function colorizeShadow(value, colors, vars) {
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

function parseRadii(value, colors, vars) {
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

function parseRadius(value, colors, vars) {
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

const CONTROL_NAMES = ['close', 'minimize', 'maximize'];
const CONTROL_VARIANTS = ['normal', 'maximized'];

/** A length or a 1-4 length shorthand, in px, after references resolve. */
function lengthValue(value, colors, vars, {multiple = false} = {}) {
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
function pxNumber(value, colors, vars) {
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
function firstColor(value, colors, vars) {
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
function parseBackgroundImage(value) {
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

function parseControlDeclarations(decls, colors, vars) {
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
function boxValues(value, colors, vars) {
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

function addBox(first, second) {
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

function boxText(box) {
    if (!box)
        return null;
    const value = number => number === 0 ? '0' : `${number}px`;
    return `${value(box.top)} ${value(box.right)} ${value(box.bottom)} ` +
        `${value(box.left)}`;
}

/**
 * @param {string} text raw gtk.css (imports already expanded)
 * @param {{scheme?: string}|string} [options] `light`, `dark` or `hc`
 */
export function parseUserStyle(text, options = {}) {
    const scheme = typeof options === 'string'
        ? options
        : (options.scheme ?? 'light');
    return computeChromeStyle({userCss: text, scheme});
}

/**
 * Layer a user's gtk.css over libadwaita's stylesheet. GTK gives the user
 * stylesheet a higher priority than the theme, so a value the user sets wins
 * even when the base selector is more specific; a value the user leaves alone
 * keeps the base. Control declarations merge property by property, which is
 * what the CSS cascade does for those small buttons too.
 */
export function mergeChromeStyles(base, user) {
    if (!base)
        return user ?? null;
    if (!user)
        return base;
    const pick = name => user[name] ?? base[name];
    return {
        windowBg: pick('windowBg'),
        windowFg: pick('windowFg'),
        headerbarBg: pick('headerbarBg'),
        headerbarFg: pick('headerbarFg'),
        headerbarBackdrop: pick('headerbarBackdrop'),
        headerbarShade: pick('headerbarShade'),
        accent: pick('accent'),
        radius: pick('radius'),
        radii: pick('radii'),
        shadow: pick('shadow'),
        backdropShadow: pick('backdropShadow'),
        outline: pick('outline'),
        outlineWidth: pick('outlineWidth'),
        borderColor: pick('borderColor'),
        contentOpacity: pick('contentOpacity'),
        controlsSpacing: pick('controlsSpacing'),
        borders: pick('borders'),
        controls: mergeControlStyles(base.controls, user.controls),
        title: {...(base.title ?? {}), ...(user.title ?? {})},
        metrics: mergeMetrics(base.metrics, user.metrics),
        files: user.files ?? base.files ?? [],
    };
}

/**
 * The theme layers contribute different pieces of the titlebar geometry: a
 * user file usually sets the `headerbar` padding while libadwaita supplies the
 * `windowhandle > box` inset. Merge those pieces, not the flattened sum.
 */
function mergeMetrics(base, user) {
    const headerbarPadding = user?.headerbarPadding ??
        base?.headerbarPadding ?? null;
    const contentPadding = user?.contentPadding ?? base?.contentPadding ?? null;
    const windowPadding = user?.windowPadding ?? base?.windowPadding ?? null;
    const windowSidePadding = windowPadding
        ? {top: 0, right: windowPadding.right, bottom: 0,
            left: windowPadding.left} : null;
    const controlsPadding = user?.controlsPaddingBox ??
        base?.controlsPaddingBox ?? null;
    const controlsMargin = user?.controlsMarginBox ??
        base?.controlsMarginBox ?? null;
    return {
        titlebarHeight: user?.titlebarHeight ?? base?.titlebarHeight ?? null,
        headerbarPadding,
        contentPadding,
        windowPadding,
        titlebarPadding: boxText(addBox(
            addBox(headerbarPadding, contentPadding), windowSidePadding)),
        titlebarRadii: user?.titlebarRadii ?? base?.titlebarRadii ?? null,
        controlsPadding: boxText(controlsPadding),
        controlsMargin: boxText(controlsMargin),
        controlsPaddingBox: controlsPadding,
        controlsMarginBox: controlsMargin,
    };
}

function mergeControlState(baseState, userState) {
    return {
        button: {...(baseState?.button ?? {}),
            ...(userState?.button ?? {})},
        image: {...(baseState?.image ?? {}),
            ...(userState?.image ?? {})},
    };
}

export function mergeControlStyles(base, user) {
    const merged = {};
    for (const name of CONTROL_NAMES) {
        merged[name] = {sides: {start: {}, end: {}}};
        for (const variant of CONTROL_VARIANTS) {
            merged[name][variant] = {};
            merged[name].sides.start[variant] = {};
            merged[name].sides.end[variant] = {};
            for (const state of Object.keys(CONTROL_STATE_KEYS)) {
                merged[name][variant][state] = mergeControlState(
                    base?.[name]?.[variant]?.[state],
                    user?.[name]?.[variant]?.[state]);
                for (const side of ['start', 'end']) {
                    merged[name].sides[side][variant][state] = mergeControlState(
                        base?.[name]?.sides?.[side]?.[variant]?.[state],
                        user?.[name]?.sides?.[side]?.[variant]?.[state]);
                }
            }
        }
    }
    return merged;
}

function readFile(path) {
    try {
        const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
        return new TextDecoder().decode(bytes);
    } catch (_e) {
        return null;
    }
}

/**
 * A theme writes its control assets relative to its own CSS file. Resolve
 * every url() now, so the merged text does not lose the base directory of an
 * imported file. data:, resource: and file: URLs stay as they are.
 */
function absolutizeUrls(text, baseDir) {
    return text.replace(
        /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi,
        (match, double, single, bare) => {
            const raw = (double ?? single ?? bare ?? '').trim();
            if (!raw)
                return match;
            if (/^(?:data|resource|https?|file):/i.test(raw))
                return match;
            try {
                const path = raw.startsWith('/')
                    ? raw
                    : GLib.canonicalize_filename(raw, baseDir);
                return `url("${Gio.File.new_for_path(path).get_uri()}")`;
            } catch (_e) {
                return match;
            }
        });
}

function importedPath(url, baseDir) {
    const value = url.trim();
    if (!value || /^(https?|resource|data):/i.test(value))
        return null;
    if (value.startsWith('file://')) {
        try {
            return Gio.File.new_for_uri(value).get_path();
        } catch (_e) {
            return null;
        }
    }
    const expanded = value.startsWith('~/')
        ? GLib.build_filenamev([GLib.get_home_dir(), value.slice(2)])
        : value;
    return GLib.canonicalize_filename(expanded, baseDir);
}

function expandImports(text, baseDir, files, depth, dark, contrast) {
    if (depth > MAX_IMPORT_DEPTH)
        return text;
    // A commented-out import must stay commented; strip comments before the
    // import scan so an editor's disabled line is not loaded.
    return text.replace(COMMENT, '').replace(IMPORT,
        (_match, quoted, single, bare, quoted2, single2, media) => {
            const url = quoted ?? single ?? bare ?? quoted2 ?? single2;
            const path = url ? importedPath(url, baseDir) : null;
            if (!path || files.has(path))
                return '';
            if (media && !mediaMatches(media.toLowerCase(), dark, contrast))
                return '';
            files.add(path);
            const imported = readFile(path);
            if (imported === null)
                return '';
            return expandImports(
                absolutizeUrls(imported, GLib.path_get_dirname(path)),
                GLib.path_get_dirname(path), files, depth + 1, dark, contrast);
        });
}

/**
 * Read the user's gtk.css and its imports. `options.path` is for tests; the
 * extension always reads its own config path. `options.scheme` selects the
 * light, dark or high-contrast palette. The returned style carries the files
 * that were read so the caller can watch them.
 */
/**
 * Read the user's gtk.css and its imports. Returns the expanded text and the
 * files it came from, so the caller can cascade it over libadwaita's
 * stylesheet and watch every source file.
 */
export function readUserCss(options = {}) {
    const path = options.path ?? GLib.build_filenamev([
        GLib.get_user_config_dir(), 'gtk-4.0', 'gtk.css',
    ]);
    const main = readFile(path);
    if (main === null)
        return null;
    const files = new Set([path]);
    const scheme = typeof options === 'string'
        ? options
        : (options.scheme ?? 'light');
    const baseDir = GLib.path_get_dirname(path);
    const dark = scheme !== 'light';
    let text = expandImports(absolutizeUrls(main, baseDir), baseDir, files, 0,
        dark, scheme === 'hc');
    // GTK4 loads gtk-dark.css after gtk.css in a dark session. Themes that
    // keep the dark overrides there otherwise lose them in the chrome.
    if (dark) {
        const darkPath = GLib.build_filenamev([baseDir, 'gtk-dark.css']);
        const darkMain = readFile(darkPath);
        if (darkMain !== null) {
            files.add(darkPath);
            text += '\n' + expandImports(
                absolutizeUrls(darkMain, baseDir), baseDir, files, 0, true,
                scheme === 'hc');
        }
    }
    return {text, files: [...files]};
}

export function readUserStyle(options = {}) {
    const loaded = readUserCss(options);
    if (!loaded)
        return null;
    const style = parseUserStyle(loaded.text, options);
    if (!style)
        return null;
    style.files = loaded.files;
    return style;
}

// ---------------------------------------------------------------------------
// The decoration cascade
//
// The reader above used to scan the text with regular expressions and a fixed
// selector heuristic. The following is the real path: cssSyntax.js parses the
// rules, cssSelector.js matches them against a small virtual GTK tree, and
// this section applies the CSS cascade (importance, origin, specificity,
// order), expands shorthands, inherits custom properties and computes the
// values the frame and the control widgets consume.

const CONTROL_STATE_KEYS = {
    normal: {hover: false, active: false, backdrop: false},
    hover: {hover: true, active: false, backdrop: false},
    active: {hover: true, active: true, backdrop: false},
    backdrop: {hover: false, active: false, backdrop: true},
    backdropHover: {hover: true, active: false, backdrop: true},
    backdropActive: {hover: true, active: true, backdrop: true},
};

function mediaListMatches(media, scheme) {
    if (!media || media.length === 0)
        return true;
    return media.every(prelude => {
        const text = String(prelude ?? '').trim();
        if (!text)
            return true;
        return splitTop(text, ',').some(query => {
            let body = query.trim().toLowerCase();
            let negate = false;
            if (body.startsWith('not ')) {
                negate = true;
                body = body.slice(4).trim();
            }
            if (body.startsWith('only '))
                body = body.slice(5).trim();
            const parts = body.split(/\s+and\s+/);
            const matched = parts.every(part => {
                const match = part.trim().match(/^\((.*)\)$/);
                if (!match)
                    return true;
                const feature = match[1].trim();
                const colon = feature.indexOf(':');
                const name = (colon < 0 ? feature : feature.slice(0, colon))
                    .trim();
                const value = colon < 0 ? '' :
                    feature.slice(colon + 1).trim();
                switch (name) {
                case 'prefers-color-scheme':
                    if (value === 'dark')
                        return scheme === 'dark' || scheme === 'hc';
                    if (value === 'light')
                        return scheme === 'light';
                    return true;
                case 'prefers-contrast':
                    if (value === 'more')
                        return scheme === 'hc';
                    if (value === 'less' || value === 'no-preference')
                        return scheme !== 'hc';
                    return true;
                default:
                    // Viewport and motion features do not change the window
                    // decoration; keep their rules instead of guessing.
                    return true;
                }
            });
            return negate ? !matched : matched;
        });
    });
}

const BASE_SHEET_CACHE_LIMIT = 4;
// The installed libadwaita sheet is ~450 KB and the same text is parsed on
// every reload and scheme change. Keep its syntax tree and per-scheme prepared
// rules keyed by the source text; the user sheet is still prepared per call.
const BASE_SHEET_CACHE = new Map();

function prepareSheetFromAst(ast, origin, scheme, fallbackDefines = null,
    selectorCache = null) {
    const defines = new Map(fallbackDefines ?? []);
    for (const define of ast.defines) {
        if (mediaListMatches(define.media, scheme))
            defines.set(define.name, define.value);
    }
    const rules = [];
    for (const rule of ast.rules) {
        if (!mediaListMatches(rule.media, scheme))
            continue;
        let selectors;
        if (selectorCache) {
            if (selectorCache.has(rule)) {
                selectors = selectorCache.get(rule);
            } else {
                selectors = parseSelectorList(rule.selector);
                selectorCache.set(rule, selectors);
            }
        } else {
            selectors = parseSelectorList(rule.selector);
        }
        if (selectors.length === 0)
            continue;
        rules.push({
            origin,
            order: rule.order,
            selectors,
            declarations: rule.declarations,
            defines,
        });
    }
    return {defines, rules};
}

function prepareSheet(css, origin, scheme, fallbackDefines = null) {
    if (!css)
        return {defines: new Map(fallbackDefines ?? []), rules: []};
    return prepareSheetFromAst(parseStylesheet(css), origin, scheme,
        fallbackDefines);
}

function prepareBaseSheet(css, scheme) {
    if (!css)
        return {defines: new Map(), rules: []};
    let entry = BASE_SHEET_CACHE.get(css);
    if (entry) {
        BASE_SHEET_CACHE.delete(css);
        BASE_SHEET_CACHE.set(css, entry);
    } else {
        entry = {
            ast: parseStylesheet(css),
            selectors: new Map(),
            schemes: new Map(),
        };
        BASE_SHEET_CACHE.set(css, entry);
        while (BASE_SHEET_CACHE.size > BASE_SHEET_CACHE_LIMIT) {
            const oldest = BASE_SHEET_CACHE.keys().next().value;
            BASE_SHEET_CACHE.delete(oldest);
        }
    }
    let prepared = entry.schemes.get(scheme);
    if (!prepared) {
        prepared = prepareSheetFromAst(entry.ast, 0, scheme, null,
            entry.selectors);
        entry.schemes.set(scheme, prepared);
    }
    return prepared;
}

/** Expand @name references, but leave var() for the per-node custom map. */
function expandDefines(value, defines, depth = 0) {
    if (typeof value !== 'string' || depth > MAX_REFERENCE_DEPTH)
        return value;
    let out = '';
    let i = 0;
    while (i < value.length) {
        const ch = value[i];
        if (ch === '"' || ch === '\'') {
            const quote = ch;
            out += ch;
            i++;
            while (i < value.length) {
                out += value[i];
                if (value[i] === '\\') {
                    i++;
                    if (i < value.length)
                        out += value[i];
                } else if (value[i] === quote) {
                    i++;
                    break;
                }
                i++;
            }
            continue;
        }
        if (ch === '@' && /[\w-]/.test(value[i + 1] ?? '')) {
            let name = '';
            i++;
            while (i < value.length && /[\w-]/.test(value[i])) {
                name += value[i];
                i++;
            }
            const raw = defines.get(name);
            out += raw !== undefined
                ? expandDefines(raw, defines, depth + 1) : `@${name}`;
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

function splitSpaceTop(value) {
    const parts = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < value.length; i++) {
        const ch = value[i];
        if (ch === '"' || ch === '\'') {
            const quote = ch;
            i++;
            while (i < value.length) {
                if (value[i] === '\\')
                    i++;
                else if (value[i] === quote)
                    break;
                i++;
            }
            continue;
        }
        if (ch === '(' || ch === '[')
            depth++;
        else if (ch === ')' || ch === ']')
            depth--;
        else if (/\s/.test(ch) && depth === 0) {
            if (value.slice(start, i).trim())
                parts.push(value.slice(start, i).trim());
            start = i + 1;
        }
    }
    if (value.slice(start).trim())
        parts.push(value.slice(start).trim());
    return parts;
}

function boxFromParts(parts) {
    if (parts.length === 0 || parts.length > 4)
        return null;
    const [top, right = top, bottom = top, left = right] = parts;
    return {top, right, bottom, left};
}

function compactBox(box) {
    if (!box)
        return null;
    if (box.top === box.right && box.top === box.bottom &&
        box.top === box.left)
        return box.top;
    if (box.top === box.bottom && box.right === box.left)
        return `${box.top} ${box.right}`;
    if (box.right === box.left)
        return `${box.top} ${box.right} ${box.bottom}`;
    return `${box.top} ${box.right} ${box.bottom} ${box.left}`;
}

function borderParts(value) {
    const parts = splitSpaceTop(value);
    let width = null;
    let style = null;
    let color = [];
    for (const part of parts) {
        if (/^(?:\d+(?:\.\d+)?px|0|thin|medium|thick)$/i.test(part) &&
            width === null) {
            width = part;
        } else if (/^(?:none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)$/i.test(part) &&
            style === null) {
            style = part;
        } else {
            color.push(part);
        }
    }
    return {width, style, color: color.join(' ')};
}

/**
 * Turn one declaration into the longhands the cascade compares. Shorthands
 * are a CSS feature, not a theme special case: expanding them here is what
 * makes a later `padding-right` override an earlier `padding`, for example.
 */
function expandDeclaration(name, value) {
    const lower = name.toLowerCase();
    const out = [];
    const box = (prefix, sides) => {
        const parts = splitSpaceTop(value);
        const parsed = boxFromParts(parts);
        if (!parsed)
            return false;
        out.push({name: `${prefix}-top`, value: parsed.top});
        out.push({name: `${prefix}-right`, value: parsed.right});
        out.push({name: `${prefix}-bottom`, value: parsed.bottom});
        out.push({name: `${prefix}-left`, value: parsed.left});
        return true;
    };
    if (lower === 'padding' || lower === 'margin') {
        if (box(lower))
            return out;
    }
    if (lower === 'border' || lower === 'border-top' ||
        lower === 'border-right' || lower === 'border-bottom' ||
        lower === 'border-left') {
        const parts = borderParts(value);
        if (parts.width !== null || parts.style !== null || parts.color) {
            const sides = lower === 'border'
                ? ['top', 'right', 'bottom', 'left']
                : [lower.slice('border-'.length)];
            for (const side of sides) {
                if (parts.width !== null)
                    out.push({name: `border-${side}-width`,
                        value: parts.width});
                if (parts.style !== null)
                    out.push({name: `border-${side}-style`,
                        value: parts.style});
                if (parts.color)
                    out.push({name: `border-${side}-color`,
                        value: parts.color});
            }
            return out;
        }
    }
    if (lower === 'outline') {
        const parts = borderParts(value);
        if (parts.width !== null)
            out.push({name: 'outline-width', value: parts.width});
        if (parts.style !== null)
            out.push({name: 'outline-style', value: parts.style});
        if (parts.color)
            out.push({name: 'outline-color', value: parts.color});
        return out;
    }
    if (lower === 'border-radius') {
        const [horizontal] = String(value).split('/');
        const parts = splitSpaceTop(horizontal.trim());
        if (parts.length >= 1 && parts.length <= 4) {
            const [tl, tr = tl, br = tl, bl = tr] = parts;
            out.push({name: 'border-top-left-radius', value: tl});
            out.push({name: 'border-top-right-radius', value: tr});
            out.push({name: 'border-bottom-right-radius', value: br});
            out.push({name: 'border-bottom-left-radius', value: bl});
            return out;
        }
    }
    if (lower === 'background') {
        out.push({name: 'background-color', value});
        out.push({name: 'background-image', value});
        return out;
    }
    if (lower === 'font') {
        for (const part of splitSpaceTop(value)) {
            if (/^(?:\d+(?:\.\d+)?)(?:px|pt|em|rem|%)$/i.test(part)) {
                out.push({name: 'font-size', value: part});
                break;
            }
        }
        for (const part of splitSpaceTop(value)) {
            if (/^(?:normal|bold|bolder|lighter|[1-9]00)$/i.test(part)) {
                out.push({name: 'font-weight', value: part});
                break;
            }
        }
        return out;
    }
    out.push({name: lower, value});
    return out;
}

class CssNode {
    constructor(tag, {classes = [], id = null, parent = null, states = [],
        attrs = {}} = {}) {
        this.tag = tag;
        this.classes = new Set(classes);
        this.id = id;
        this.parent = parent;
        this.states = new Set(states);
        this.attrs = attrs;
        this.children = [];
        this.isRoot = false;
        if (parent)
            parent.children.push(this);
    }

    child(tag, options = {}) {
        return new CssNode(tag, {...options, parent: this});
    }
}

function buildTree({side = 'end', control = null, maximized = false,
    state = 'normal', direction = 'ltr', ssdFrame = true} = {}) {
    const flags = CONTROL_STATE_KEYS[state] ?? CONTROL_STATE_KEYS.normal;
    const states = [];
    if (flags.backdrop)
        states.push('backdrop');
    const window = new CssNode('window', {
        classes: ['background', 'csd', ...(ssdFrame ? ['ssd-frame'] : []),
            ...(maximized ? ['maximized'] : [])],
        states,
    });
    window.isRoot = true;
    const header = window.child('headerbar', {
        classes: ['titlebar', 'default-decoration'],
        states,
    });
    const handle = header.child('windowhandle', {states});
    const box = handle.child('box', {
        classes: ['horizontal'],
        states,
    });
    const title = box.child('label', {
        classes: ['title'],
        states,
    });
    const sideBox = box.child('box', {
        classes: [side, 'horizontal'],
        states,
    });
    const controls = sideBox.child('windowcontrols', {
        classes: [side],
        states,
    });
    let button = null;
    let image = null;
    if (control) {
        const buttonStates = [...states];
        if (flags.hover)
            buttonStates.push('hover');
        if (flags.active)
            buttonStates.push('active');
        // GTK4's GtkWindowControls makes `button.image-button.<control>`;
        // the `titlebutton` class is a GTK3 convention that GTK4 never adds.
        // A theme keeps its old GTK3 rules in gtk.css (Tahoe-Dark colours the
        // traffic lights in a `button.titlebutton.close` block, whose hover
        // padding would otherwise grow and break the GTK4 control), so
        // matching them would paint a state the real window never has.
        button = controls.child('button', {
            classes: ['image-button', control],
            states: buttonStates,
        });
        image = button.child('image', {
            states: buttonStates,
        });
    }
    return {window, header, handle, box, title, sideBox, controls, button,
        image, direction};
}

function ruleIndex(rules) {
    const index = new Map();
    for (const rule of rules) {
        for (const selector of rule.selectors) {
            for (const key of selectorIndexKeys(selector)) {
                let list = index.get(key);
                if (!list) {
                    list = [];
                    index.set(key, list);
                }
                list.push(rule);
            }
        }
    }
    return index;
}

function comparePriority(left, right) {
    if (left.important !== right.important)
        return left.important ? 1 : -1;
    if (left.origin !== right.origin)
        return left.origin - right.origin;
    if (left.score !== right.score)
        return left.score - right.score;
    return left.order - right.order;
}

function cascadeNode(node, index, context) {
    const winners = new Map();
    const seen = new Set();
    for (const key of nodeIndexKeys(node)) {
        for (const rule of index.get(key) ?? []) {
            if (seen.has(rule))
                continue;
            seen.add(rule);
            const score = matchSelectorList(node, rule.selectors, context);
            if (score < 0)
                continue;
            for (const declaration of rule.declarations) {
                // @define-color is global: a user stylesheet's definition
                // replaces the theme's for every declaration that references
                // it, including rules from the theme origin. Resolve against
                // the merged names, not the names of the rule's own file.
                const raw = expandDefines(declaration.value,
                    context.defines ?? rule.defines);
                for (const item of expandDeclaration(declaration.name, raw)) {
                    const entry = {
                        value: item.value,
                        important: declaration.important,
                        origin: rule.origin,
                        score,
                        order: rule.order,
                    };
                    const previous = winners.get(item.name);
                    if (!previous || comparePriority(entry, previous) >= 0)
                        winners.set(item.name, entry);
                }
            }
        }
    }
    return winners;
}

function computeNodeMaps(node, index, context, inherited = new Map()) {
    const winners = cascadeNode(node, index, context);
    const vars = new Map(inherited);
    for (const [name, entry] of winners) {
        if (name.startsWith('--'))
            vars.set(name, entry.value);
    }
    node.winners = winners;
    node.vars = vars;
    for (const child of node.children)
        computeNodeMaps(child, index, context, vars);
}

function rawValue(node, property) {
    const entry = node?.winners?.get(property);
    if (!entry)
        return null;
    const raw = expandReferences(entry.value, new Map(), node.vars);
    return raw ?? entry.value;
}

function nodeColor(node, property) {
    const raw = rawValue(node, property);
    if (!raw)
        return null;
    return color(raw, new Map(), node.vars) ??
        firstColor(raw, new Map(), node.vars);
}

function nodeLength(node, property, options = {}) {
    const raw = rawValue(node, property);
    return raw ? lengthValue(raw, new Map(), node.vars, options) : null;
}

function nodeNumber(node, property) {
    const raw = rawValue(node, property);
    return raw ? pxNumber(raw, new Map(), node.vars) : null;
}

function nodeBox(node, property) {
    const raw = rawValue(node, property);
    return raw ? boxValues(raw, new Map(), node.vars) : null;
}

function nodeShadow(node, property) {
    const raw = rawValue(node, property);
    return raw ? colorizeShadow(raw, new Map(), node.vars) : null;
}

function nodeBackgroundImage(node, property = 'background-image') {
    const raw = rawValue(node, property);
    return raw ? parseBackgroundImage(raw) : null;
}

function nodeBackgroundColor(node, property = 'background-color') {
    const raw = rawValue(node, property);
    if (!raw)
        return null;
    const parsed = color(raw, new Map(), node.vars) ??
        firstColor(raw, new Map(), node.vars);
    return parsed;
}

function propertyMap(node, {currentColor = false} = {}) {
    const map = new Map();
    for (const name of node.winners.keys()) {
        if (name.startsWith('--'))
            continue;
        map.set(name, rawValue(node, name));
    }
    // background shorthand fallbacks
    if (!map.has('background-color') || !nodeColor(node, 'background-color')) {
        const background = rawValue(node, 'background');
        if (background) {
            const parsed = color(background, new Map(), node.vars) ??
                firstColor(background, new Map(), node.vars);
            if (parsed)
                map.set('background-color', parsed);
        }
    }
    if (!map.has('background-image')) {
        const background = rawValue(node, 'background');
        if (background)
            map.set('background-image', background);
    }
    // padding/margin longhands -> shorthand for the widget style. A single
    // side declaration leaves the CSS initial value (0) on the other sides.
    for (const prefix of ['padding', 'margin']) {
        const parts = ['top', 'right', 'bottom', 'left']
            .map(side => map.get(`${prefix}-${side}`));
        if (parts.some(value => value !== undefined)) {
            const box = boxFromParts(parts.map(value => value ?? '0'));
            if (box)
                map.set(prefix, compactBox(box));
        }
    }
    // per-corner radii -> shorthand
    if (!map.has('border-radius')) {
        const corners = ['top-left', 'top-right', 'bottom-right',
            'bottom-left'].map(corner => map.get(`border-${corner}-radius`));
        if (corners.every(value => value !== undefined))
            map.set('border-radius', `${corners[0]} ${corners[1]} ` +
                `${corners[2]} ${corners[3]}`);
    }
    // A single border value for the control widgets; keep the top side when
    // the theme draws different sides.
    if (!map.has('border')) {
        const width = map.get('border-top-width') ??
            map.get('border-width');
        const style = map.get('border-top-style') ??
            map.get('border-style');
        const colorText = map.get('border-top-color') ??
            map.get('border-color');
        if (width && style && colorText)
            map.set('border', `${width} ${style} ${colorText}`);
        else if (colorText)
            map.set('border-color', colorText);
    }
    if (currentColor) {
        const raw = rawValue(node, 'background-color');
        if (raw && /currentcolor/i.test(raw))
            map.set('background-color', raw);
    }
    return map;
}

function readControlStyle(tree) {
    const button = propertyMap(tree.button);
    const image = propertyMap(tree.image, {currentColor: true});
    return {
        button: parseControlDeclarations(button, new Map(), tree.button.vars),
        image: parseControlDeclarations(image, new Map(), tree.image.vars),
    };
}

function controlSideStyle(control, variant, state, side, index, direction,
    defines) {
    const tree = buildTree({side, control, maximized: variant ===
        'maximized', state, direction});
    computeNodeMaps(tree.window, index, {direction, defines});
    return readControlStyle(tree);
}

/** Define an enumerable property that computes its value on first access. */
function lazyProperty(target, key, compute) {
    Object.defineProperty(target, key, {
        enumerable: true,
        configurable: true,
        get() {
            const value = compute();
            Object.defineProperty(target, key, {
                enumerable: true,
                configurable: true,
                writable: true,
                value,
            });
            return value;
        },
    });
}

/**
 * Compute the chrome style from the libadwaita base and the user's gtk.css.
 * Both sheets go through one cascade: a user normal declaration wins over a
 * theme normal declaration, an important declaration wins over a normal one,
 * and specificity/order decide inside one origin.
 */
export function computeChromeStyle({baseCss = null, userCss = null,
    scheme = 'light', direction = 'ltr'} = {}) {
    const base = prepareBaseSheet(baseCss, scheme);
    const user = prepareSheet(userCss, 1, scheme, base.defines);
    const rules = [...base.rules, ...user.rules];
    if (rules.length === 0 && user.defines.size === 0)
        return null;
    const defines = new Map(base.defines);
    for (const [name, value] of user.defines)
        defines.set(name, value);
    const index = ruleIndex(rules);

    const context = {direction, defines};
    const windowTree = buildTree({direction, ssdFrame: false});
    computeNodeMaps(windowTree.window, index, context);
    const windowBackdropTree = buildTree({state: 'backdrop', direction,
        ssdFrame: false});
    computeNodeMaps(windowBackdropTree.window, index, context);
    const normalTree = buildTree({direction});
    computeNodeMaps(normalTree.window, index, context);
    const backdropTree = buildTree({state: 'backdrop', direction});
    computeNodeMaps(backdropTree.window, index, context);
    const startTree = buildTree({side: 'start', direction});
    computeNodeMaps(startTree.window, index, context);
    const endTree = buildTree({side: 'end', direction});
    computeNodeMaps(endTree.window, index, context);

    const defineColor = name => {
        const raw = defines.get(name);
        if (raw)
            return color(raw, defines, windowTree.window.vars);
        // A theme can carry the palette only as --window-bg-color etc.
        const custom = windowTree.window.vars.get(
            `--${name.replace(/_/g, '-')}`);
        return custom ? color(custom, defines, windowTree.window.vars) : null;
    };

    const windowMap = propertyMap(windowTree.window);
    const backdropWindowMap = propertyMap(windowBackdropTree.window);
    const radii = windowMap.get('border-radius')
        ? parseRadii(windowMap.get('border-radius'), new Map(),
            windowTree.window.vars) : null;
    const variableRadius = parseRadius(
        windowTree.window.vars.get('--window-radius'), new Map(),
        windowTree.window.vars);
    let radius = variableRadius;
    if (radii && radii.every(value => value === radii[0]))
        radius = radii[0];
    if (radius === null)
        radius = radii?.[0] ?? null;

    const outlineValue = windowMap.get('outline') ??
        windowMap.get('outline-color');
    const outlineWidthText = windowMap.get('outline-width');
    const outline = outlineValue
        ? firstColor(outlineValue, new Map(), windowTree.window.vars) : null;
    const shorthandWidth = value => {
        const match = String(value ?? '').trim().match(
            /^(\d+(?:\.\d+)?)px\b/);
        return match ? Number(match[1]) : null;
    };
    const outlineWidth = outlineWidthText
        ? pxNumber(outlineWidthText, new Map(), windowTree.window.vars)
        : (shorthandWidth(outlineValue) ?? shorthandWidth(
            windowMap.get('border')));
    const borderColor = firstColor(windowMap.get('border') ??
        windowMap.get('border-color'), new Map(), windowTree.window.vars);
    const shadow = colorizeShadow(windowMap.get('box-shadow'), new Map(),
        windowTree.window.vars);
    const backdropShadow = colorizeShadow(
        backdropWindowMap.get('box-shadow'), new Map(),
        windowBackdropTree.window.vars);

    const headerMap = propertyMap(normalTree.header);
    const headerBackdropMap = propertyMap(backdropTree.header);
    const contentMap = propertyMap(normalTree.box);
    const startControlsMap = propertyMap(startTree.controls);
    const endControlsMap = propertyMap(endTree.controls);
    const titleMap = propertyMap(normalTree.title);

    const headerbarPadding = headerMap.get('padding')
        ? boxValues(headerMap.get('padding'), new Map(),
            normalTree.header.vars) : null;
    const contentPadding = contentMap.get('padding')
        ? boxValues(contentMap.get('padding'), new Map(),
            normalTree.box.vars) : null;
    // The window's own padding insets its content; the titlebar is that
    // content's top edge, so its left and right inset must match. The top and
    // bottom are already the headerbar's and must not be counted twice.
    const windowPadding = windowMap.get('padding')
        ? boxValues(windowMap.get('padding'), new Map(),
            windowTree.window.vars) : null;
    const windowSidePadding = windowPadding
        ? {top: 0, right: windowPadding.right, bottom: 0,
            left: windowPadding.left} : null;
    const titlebarPadding = addBox(addBox(headerbarPadding, contentPadding),
        windowSidePadding);
    const topLeft = nodeNumber(normalTree.header,
        'border-top-left-radius');
    const topRight = nodeNumber(normalTree.header,
        'border-top-right-radius');
    const headerRadius = topLeft !== null || topRight !== null
        ? [topLeft ?? topRight, topRight ?? topLeft] : null;

    const title = {};
    const titlePadding = titleMap.get('padding');
    if (titlePadding)
        title.padding = titlePadding;
    for (const side of ['left', 'right', 'top', 'bottom']) {
        const value = titleMap.get(`padding-${side}`);
        if (value)
            title[`padding${side[0].toUpperCase()}${side.slice(1)}`] =
                value;
    }
    if (titleMap.get('font-size'))
        title.fontSize = titleMap.get('font-size');
    if (titleMap.get('font-weight'))
        title.fontWeight = titleMap.get('font-weight');
    if (titleMap.get('color'))
        title.color = titleMap.get('color');

    const metrics = {
        titlebarHeight: nodeNumber(normalTree.header, 'min-height'),
        headerbarPadding,
        contentPadding,
        windowPadding,
        titlebarPadding: boxText(titlebarPadding),
        titlebarRadii: headerRadius,
        controlsPadding: endControlsMap.get('padding') ?? null,
        controlsMargin: endControlsMap.get('margin') ?? null,
        controlsPaddingBox: endControlsMap.get('padding')
            ? boxValues(endControlsMap.get('padding'), new Map(),
                endTree.controls.vars) : null,
        controlsMarginBox: endControlsMap.get('margin')
            ? boxValues(endControlsMap.get('margin'), new Map(),
                endTree.controls.vars) : null,
    };

    const headerbarBg = nodeColor(normalTree.header, 'background-color') ??
        defineColor('headerbar_bg_color') ?? defineColor('window_bg_color');
    const headerbarFg = nodeColor(normalTree.header, 'color') ??
        defineColor('headerbar_fg_color') ?? defineColor('window_fg_color');
    const headerbarBackdrop = nodeColor(backdropTree.header,
        'background-color') ?? defineColor('headerbar_backdrop_color') ??
        defineColor('window_bg_color');
    const headerbarShade = firstColor(
        rawValue(normalTree.header, 'border-bottom-color') ??
        rawValue(normalTree.header, 'border-color') ??
        rawValue(normalTree.header, 'box-shadow'), new Map(),
        normalTree.header.vars) ?? defineColor('headerbar_shade_color');

    let contentOpacity = null;
    const contentFilter = rawValue(backdropTree.handle, 'filter');
    if (contentFilter) {
        const match = contentFilter.match(/opacity\(\s*([\d.]+)(%?)\s*\)/i);
        if (match)
            contentOpacity = clamp(match[2] ? Number(match[1]) / 100
                : Number(match[1]), 0, 1);
    }

    // Controls are read one button/state/side at a time by the stylist and
    // by hover changes. Build each cascade tree only when its state is asked
    // for, then remember the result for this style. The top-level
    // `controls[name][variant][state]` mirrors the end side as before.
    const controls = {};
    for (const control of CONTROL_NAMES) {
        const computed = {
            start: {normal: {}, maximized: {}},
            end: {normal: {}, maximized: {}},
        };
        const sideStyle = (side, variant, stateName) => {
            if (!(stateName in computed[side][variant])) {
                computed[side][variant][stateName] =
                    controlSideStyle(control, variant, stateName, side, index,
                        direction, defines);
            }
            return computed[side][variant][stateName];
        };
        const entry = {
            sides: {
                start: {normal: {}, maximized: {}},
                end: {normal: {}, maximized: {}},
            },
            normal: {},
            maximized: {},
        };
        for (const side of ['start', 'end']) {
            for (const variant of CONTROL_VARIANTS) {
                for (const stateName of Object.keys(CONTROL_STATE_KEYS)) {
                    lazyProperty(entry.sides[side][variant], stateName,
                        () => sideStyle(side, variant, stateName));
                }
            }
        }
        for (const variant of CONTROL_VARIANTS) {
            for (const stateName of Object.keys(CONTROL_STATE_KEYS)) {
                lazyProperty(entry[variant], stateName,
                    () => sideStyle('end', variant, stateName));
            }
        }
        controls[control] = entry;
    }

    const style = {
        windowBg: nodeBackgroundColor(windowTree.window) ??
            defineColor('window_bg_color'),
        windowFg: nodeColor(windowTree.window, 'color') ??
            defineColor('window_fg_color'),
        headerbarBg,
        headerbarFg,
        headerbarBackdrop,
        headerbarShade,
        accent: defineColor('accent_bg_color') ?? defineColor('accent_color'),
        radius,
        radii,
        shadow,
        backdropShadow,
        outline,
        outlineWidth,
        borderColor,
        contentOpacity,
        controls,
        controlsSpacing: endControlsMap.get('border-spacing')
            ? pxNumber(endControlsMap.get('border-spacing'), new Map(),
                endTree.controls.vars) : null,
        title,
        metrics,
    };
    return style;
}
