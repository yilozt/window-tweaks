// Radius, window shadow, headerbar palette and headerbar shade from the
// installed libadwaita stylesheet.
//
// libadwaita draws its window shadow in CSS (`window.csd { box-shadow: ... }`),
// its radius in `--window-radius`, its headerbar colours in `@define-color`
// and the line under its headerbar as `headerbar_shade_color`. The Shell must
// not load that stylesheet into its own theme, so a short gjs process prints
// it and this module extracts the values the chrome needs.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const COMMENT = /\/\*[\s\S]*?\*\//g;
// The probe's leading comment names the library file it dumped, so the
// extension can watch it for a package update.
const LIBRARY = /\/\*\s*ssd-frame libadwaita-library:\s*([^*]*?)\s*\*\//;
const RADIUS = /--window-radius\s*:\s*([\d.]+)px/;
const WINDOW_CSD = /window\.csd\s*\{([^}]*)\}/;
const WINDOW_BACKDROP = /window\.csd:backdrop\s*\{([^}]*)\}/;
const BOX_SHADOW = /box-shadow\s*:\s*([^;]+);/;
const CONTRAST = /@media \(prefers-contrast: more\) \{\s*window\.csd\s*\{([^}]*)\}\s*\}/;
const CONTRAST_BACKDROP = /@media \(prefers-contrast: more\) \{\s*window\.csd:backdrop\s*\{([^}]*)\}\s*\}/;
const DIALOG = /window\.csd\.dialog\.message,\s*window\.csd\.messagedialog\s*\{([^}]*)\}/;
// libadwaita draws a 1 px rim outside the window shadow with `outline`, and
// raises it in high contrast. St has no outline property; the chrome adds the
// colour as the top box-shadow layer instead.
const OUTLINE = /outline\s*:\s*[^;]*?(rgba?\([^)]*\))/i;
const OUTLINE_COLOR = /outline-color\s*:\s*([^;]+);/i;
// The headerbar separates itself from the content with a 1 px shade of its
// own. libadwaita keeps the light palette at the top level and repeats the
// window colours in a `prefers-color-scheme: dark` block without nested
// rules, so the first match is the light value and the one inside that block
// is the dark value.
const SHADE = /@define-color\s+headerbar_shade_color\s+([^;]+);/;
const DEFINE = /@define-color\s+([\w-]+)\s+([^;]+);/g;
const DARK_DEFINES = /@media \(prefers-color-scheme: dark\)\s*\{([^{}]*)\}/g;

function splitLayers(value) {
    const layers = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < value.length; i++) {
        const ch = value[i];
        if (ch === '(')
            depth++;
        else if (ch === ')')
            depth--;
        else if (ch === ',' && depth === 0) {
            layers.push(value.slice(start, i));
            start = i + 1;
        }
    }
    layers.push(value.slice(start));
    return layers.map(layer => layer.trim()).filter(Boolean);
}

function normalizeColor(color) {
    const match = color.match(
        /rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*(?:[,/]\s*([\d.]+)(%?))?\s*\)/i);
    if (!match)
        return color.trim();
    const [, r, g, b, alpha, percent] = match;
    const a = alpha === undefined
        ? 1
        : (percent ? Number(alpha) / 100 : Number(alpha));
    return `rgba(${r}, ${g}, ${b}, ${a})`;
}

/** GTK's `RGB(r g b / a%)` to the `rgba()` St's theme parser accepts. */
export function normalizeShadow(value) {
    return splitLayers(value)
        .map(layer => layer.replace(/rgba?\([^)]*\)/gi, normalizeColor))
        .join(', ');
}

/**
 * The individual layers of a GTK `box-shadow`. St understands only one shadow
 * per box-shadow property (extra layers are dropped with a warning), so the
 * chrome paints each libadwaita layer from its own actor.
 */
export function shadowLayers(value) {
    return splitLayers(value ?? '');
}

/**
 * The colour of a GTK `outline`/`outline-color` declaration, normalized for
 * St. A shorthand (`1px solid RGB(255 255 255/7%)`) and a bare colour both
 * work; an unreadable value returns null.
 */
function outlineColor(value) {
    if (!value)
        return null;
    const match = value.match(/rgba?\([^)]*\)/i);
    return match ? normalizeColor(match[0]) : null;
}

/**
 * The named colours of one colour scheme. GTK defines them with
 * `@define-color`; a value that starts with `@` refers to another name in the
 * same map, and libadwaita uses that for `headerbar_backdrop_color`
 * (`@window_bg_color`), so a single pass is not enough.
 */
function collectDefines(text) {
    const defines = new Map();
    for (const match of text.matchAll(DEFINE))
        defines.set(match[1], match[2].trim());
    return defines;
}

function resolveDefine(defines, name) {
    let value = defines.get(name);
    const seen = new Set();
    while (typeof value === 'string' && value.startsWith('@')) {
        const reference = value.slice(1).trim();
        if (seen.has(reference))
            return null;
        seen.add(reference);
        value = defines.get(reference);
    }
    return value ?? null;
}

function schemePalette(defines) {
    const color = name => {
        const value = resolveDefine(defines, name);
        return value ? normalizeColor(value) : null;
    };
    const windowBg = color('window_bg_color');
    return {
        windowBg,
        windowFg: color('window_fg_color'),
        headerbarBg: color('headerbar_bg_color'),
        headerbarFg: color('headerbar_fg_color'),
        // libadwaita keeps the light reference and points it at the dark
        // window colour inside the dark block.
        headerbarBackdrop: color('headerbar_backdrop_color') ?? windowBg,
    };
}

function parsePalette(text, darkBlocks) {
    const light = collectDefines(text.replace(DARK_DEFINES, ''));
    const darkDefines = new Map(light);
    for (const block of darkBlocks) {
        for (const [name, value] of collectDefines(block))
            darkDefines.set(name, value);
    }
    return {
        light: schemePalette(light),
        dark: schemePalette(darkDefines),
    };
}

export function parseLibadwaitaStyle(css) {
    const text = css.replace(COMMENT, '');
    const darkBlocks = [...text.matchAll(DARK_DEFINES)].map(match => match[1]);
    const palette = parsePalette(text, darkBlocks);
    const radiusValue = text.match(RADIUS)?.[1] ??
        text.match(/window\.csd\s*\{[^}]*border-radius\s*:\s*([\d.]+)px/)?.[1];
    const shadow = text.match(WINDOW_CSD)?.[1]?.match(BOX_SHADOW)?.[1];
    const backdropShadow = text.match(WINDOW_BACKDROP)?.[1]
        ?.match(BOX_SHADOW)?.[1];
    const contrastBlock = text.match(CONTRAST)?.[1];
    const contrastShadow = contrastBlock?.match(BOX_SHADOW)?.[1];
    const contrastBackdrop = text.match(CONTRAST_BACKDROP)?.[1]
        ?.match(BOX_SHADOW)?.[1];
    const dialogShadow = text.match(DIALOG)?.[1]?.match(BOX_SHADOW)?.[1];
    const outlineLayer = text.match(WINDOW_CSD)?.[1]?.match(OUTLINE)?.[1];
    const contrastLayer = contrastBlock?.match(OUTLINE_COLOR)?.[1] ??
        contrastBlock?.match(OUTLINE)?.[1];
    const shade = text.match(SHADE)?.[1];
    const shadeDark = darkBlocks
        .map(block => block.match(SHADE)?.[1])
        .find(Boolean);
    if (!radiusValue && !shadow && !backdropShadow && !contrastShadow && !shade)
        return null;
    return {
        radius: radiusValue ? Number(radiusValue) : null,
        shadow: shadow ? normalizeShadow(shadow) : null,
        backdropShadow: backdropShadow
            ? normalizeShadow(backdropShadow)
            : null,
        contrastShadow: contrastShadow
            ? normalizeShadow(contrastShadow)
            : null,
        contrastBackdropShadow: contrastBackdrop
            ? normalizeShadow(contrastBackdrop)
            : null,
        dialogShadow: dialogShadow ? normalizeShadow(dialogShadow) : null,
        outline: outlineColor(outlineLayer),
        contrastOutline: outlineColor(contrastLayer),
        headerbarShade: shade ? normalizeShadow(shade) : null,
        headerbarShadeDark: shadeDark ? normalizeShadow(shadeDark) : null,
        palette,
        layers: shadow ? splitLayers(shadow).length : 0,
    };
}

/**
 * @param {string} extensionPath
 * @returns {{radius: number|null, shadow: string|null,
 *   outline: string|null, headerbarShade: string|null, layers: number,
 *   library: string|null}|null}
 */
export function readLibadwaitaStyle(extensionPath) {
    const tool = GLib.build_filenamev([
        extensionPath, 'lib', 'probe', 'adw-probe.js',
    ]);
    try {
        const process = Gio.Subprocess.new(
            ['gjs', '-m', tool],
            Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_SILENCE);
        const [, stdout] = process.communicate_utf8(null, null);
        if (!process.get_successful() || !stdout)
            return null;
        const style = parseLibadwaitaStyle(stdout);
        if (style) {
            // The Shell reader parses the same stylesheet for the chrome's
            // window, headerbar and control rules.
            style.css = stdout;
            // Where the sheet lives: the mapped library, or the file the
            // test override read. The tracker watches it for a theme update.
            style.library = stdout.match(LIBRARY)?.[1] || null;
        }
        return style;
    } catch (_e) {
        return null;
    }
}
