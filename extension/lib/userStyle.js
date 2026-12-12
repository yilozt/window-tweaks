// The part of ~/.config/gtk-4.0/gtk.css the chrome follows.
//
// A full GTK CSS engine is out of scope (and would not run in the Shell
// process); window decoration needs the window colours, the accent, the
// window radius and the window shadow. The reader follows @import, resolves
// @define-color and the custom properties libadwaita keeps its palette in,
// and understands the colour syntax themes use (named colours, GTK's
// `rgb(r g b / a)`, `mix()`, `alpha()`, `shade()` and a plain `color-mix()`).
// Everything else stays with the Shell theme classes: a value this reader
// cannot evaluate leaves the theme in charge instead of guessing.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {normalizeShadow} from './adwaitaStyle.js';

const COMMENT = /\/\*[\s\S]*?\*\//g;
const DEFINE = /@define-color\s+([\w-]+)\s+([^;]+);/g;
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

/** The closing brace of one balanced `{ ... }` block. */
function blockEnd(text, open) {
    let depth = 0;
    for (let i = open; i < text.length; i++) {
        const ch = text[i];
        if (ch === '"' || ch === '\'') {
            const quote = ch;
            for (i++; i < text.length && text[i] !== quote; i++) {
                if (text[i] === '\\')
                    i++;
            }
        } else if (ch === '{') {
            depth++;
        } else if (ch === '}' && --depth === 0) {
            return i;
        }
    }
    return -1;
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
 * Keep the media blocks the current Shell scheme matches and unwrap them, so
 * the rules inside are read like top-level rules. Without this a light
 * session would take the dark palette a user theme defines last.
 */
function filterMedia(text, dark, contrast) {
    let out = '';
    let index = 0;
    while (index < text.length) {
        const at = text.indexOf('@media', index);
        if (at < 0) {
            out += text.slice(index);
            break;
        }
        out += text.slice(index, at);
        const open = text.indexOf('{', at);
        const end = open < 0 ? -1 : blockEnd(text, open);
        if (end < 0) {
            out += text.slice(at);
            break;
        }
        const prelude = text.slice(at + 6, open).trim().toLowerCase();
        const body = text.slice(open + 1, end);
        if (mediaMatches(prelude, dark, contrast))
            out += filterMedia(body, dark, contrast);
        index = end + 1;
    }
    return out;
}

/** The declarations of one rule body; later declarations win. */
function declarations(body) {
    const values = new Map();
    let depth = 0;
    let start = 0;
    for (let i = 0; i <= body.length; i++) {
        const ch = body[i];
        if (ch === '(')
            depth++;
        else if (ch === ')')
            depth--;
        else if ((ch === ';' || i === body.length) && depth === 0) {
            const declaration = body.slice(start, i);
            const colon = declaration.indexOf(':');
            if (colon > 0) {
                const name = declaration.slice(0, colon).trim();
                const value = declaration.slice(colon + 1).trim();
                if (name && value)
                    values.set(name, value);
            }
            start = i + 1;
        }
    }
    return values;
}

/** True when the selector of a rule can set a window-level property. */
function windowSelector(selector) {
    return selector.split(',').some(part => {
        const rule = part.trim();
        return rule === ':root' || rule === '*' || rule === 'window' ||
            rule.startsWith('window.') || rule.startsWith('window:') ||
            rule.startsWith('window ');
    });
}

/** The custom properties of the rules that apply to a window. */
function collectVariables(text) {
    const vars = new Map();
    let index = 0;
    while (index < text.length) {
        const open = text.indexOf('{', index);
        if (open < 0)
            break;
        const start = Math.max(text.lastIndexOf('}', open - 1),
            text.lastIndexOf(';', open - 1)) + 1;
        const selector = text.slice(start, open).trim();
        const end = blockEnd(text, open);
        if (end < 0)
            break;
        if (!selector.startsWith('@') && windowSelector(selector)) {
            for (const [name, value] of declarations(text.slice(open + 1,
                end))) {
                if (name.startsWith('--'))
                    vars.set(name, value);
            }
        }
        index = end + 1;
    }
    return vars;
}

/** The custom properties of the rules that define the global palette. */
function collectGlobalVariables(text) {
    const vars = new Map();
    let index = 0;
    while (index < text.length) {
        const open = text.indexOf('{', index);
        if (open < 0)
            break;
        const start = Math.max(text.lastIndexOf('}', open - 1),
            text.lastIndexOf(';', open - 1)) + 1;
        const selectors = text.slice(start, open).trim();
        const end = blockEnd(text, open);
        if (end < 0)
            break;
        if (!selectors.startsWith('@')) {
            const global = selectors.split(',').some(part => {
                const rule = part.trim();
                return rule === ':root' || rule === '*' || rule === 'window';
            });
            if (global) {
                for (const [name, value] of declarations(text.slice(open + 1,
                    end))) {
                    if (name.startsWith('--'))
                        vars.set(name, value);
                }
            }
        }
        index = end + 1;
    }
    return vars;
}

/** The body of the last rule whose selector list contains `selector`. */
function ruleBody(text, selector) {
    let body = null;
    let index = 0;
    while (index < text.length) {
        const open = text.indexOf('{', index);
        if (open < 0)
            break;
        const start = Math.max(text.lastIndexOf('}', open - 1),
            text.lastIndexOf(';', open - 1)) + 1;
        const selectors = text.slice(start, open).trim();
        const end = blockEnd(text, open);
        if (end < 0)
            break;
        if (!selectors.startsWith('@') &&
            selectors.split(',').some(part => part.trim() === selector)) {
            body = text.slice(open + 1, end);
        }
        index = end + 1;
    }
    return body;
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
 */
function colorizeShadow(value, colors, vars) {
    if (!value || /^\s*none\s*$/i.test(value))
        return null;
    let text = value;
    for (let i = 0; i < 32; i++) {
        const match = text.match(
            /(color-mix|rgba?|hsla?|mix|alpha|shade|lighter|darker)\(/i);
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
        text = text.slice(0, match.index) + normalized + text.slice(end + 1);
    }
    const expanded = expandReferences(text, colors, vars);
    if (!expanded || /var\(|@[\w-]|currentcolor/i.test(expanded))
        return null;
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

/**
 * @param {string} text raw gtk.css (imports already expanded)
 * @param {{scheme?: string}|string} [options] `light`, `dark` or `hc`
 */
export function parseUserStyle(text, options = {}) {
    const scheme = typeof options === 'string'
        ? options
        : (options.scheme ?? 'light');
    const dark = scheme !== 'light';
    const contrast = scheme === 'hc';
    const css = filterMedia(text.replace(COMMENT, ''), dark, contrast);
    const colors = new Map();
    for (const match of css.matchAll(DEFINE))
        colors.set(match[1], match[2].trim());
    const globals = collectGlobalVariables(css);
    const vars = collectVariables(css);
    const colorOf = name => {
        const define = colors.get(name);
        if (define) {
            const value = color(define, colors, vars);
            if (value)
                return value;
        }
        const variable = globals.get(`--${name.replace(/_/g, '-')}`) ??
            vars.get(`--${name.replace(/_/g, '-')}`);
        return variable ? color(variable, colors, vars) : null;
    };

    const windowBody = ruleBody(css, 'window.csd') ?? '';
    const windowDeclarations = declarations(windowBody);
    const radius = parseRadius(globals.get('--window-radius'), colors, vars) ??
        parseRadius(windowDeclarations.get('--window-radius'), colors, vars);
    const radii = parseRadii(windowDeclarations.get('border-radius'), colors,
        vars);
    const shadow = colorizeShadow(windowDeclarations.get('box-shadow'),
        colors, vars);
    const backdropBody = ruleBody(css, 'window.csd:backdrop') ?? '';
    const backdropShadow = colorizeShadow(
        declarations(backdropBody).get('box-shadow'), colors, vars);

    const style = {
        windowBg: colorOf('window_bg_color'),
        windowFg: colorOf('window_fg_color'),
        headerbarBg: colorOf('headerbar_bg_color') ??
            colorOf('window_bg_color'),
        headerbarFg: colorOf('headerbar_fg_color') ??
            colorOf('window_fg_color'),
        headerbarBackdrop: colorOf('headerbar_backdrop_color') ??
            colorOf('window_bg_color'),
        accent: colorOf('accent_bg_color') ?? colorOf('accent_color'),
        radius,
        radii,
        shadow,
        backdropShadow,
    };
    if (colors.size === 0 && radius === null && !radii && !shadow &&
        !backdropShadow && !style.windowBg && !style.headerbarBg &&
        !style.accent)
        return null;
    return style;
}

function readFile(path) {
    try {
        const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
        return new TextDecoder().decode(bytes);
    } catch (_e) {
        return null;
    }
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
            return expandImports(imported, GLib.path_get_dirname(path), files,
                depth + 1, dark, contrast);
        });
}

/**
 * Read the user's gtk.css and its imports. `options.path` is for tests; the
 * extension always reads its own config path. `options.scheme` selects the
 * light, dark or high-contrast palette. The returned style carries the files
 * that were read so the caller can watch them.
 */
export function readUserStyle(options = {}) {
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
    const text = expandImports(main, GLib.path_get_dirname(path), files, 0,
        scheme !== 'light', scheme === 'hc');
    const style = parseUserStyle(text, options);
    if (!style)
        return null;
    style.files = [...files];
    return style;
}
