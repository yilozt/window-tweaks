// Radius and window shadow from the installed libadwaita stylesheet.
//
// libadwaita draws its window shadow in CSS (`window.csd { box-shadow: ... }`)
// and its radius in `--window-radius`. The Shell must not load that
// stylesheet into its own theme, so a short gjs process prints it and this
// module extracts the two values the chrome needs.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const COMMENT = /\/\*[\s\S]*?\*\//g;
const RADIUS = /--window-radius\s*:\s*([\d.]+)px/;
const WINDOW_CSD = /window\.csd\s*\{([^}]*)\}/;
const WINDOW_BACKDROP = /window\.csd:backdrop\s*\{([^}]*)\}/;
const BOX_SHADOW = /box-shadow\s*:\s*([^;]+);/;
const CONTRAST = /@media \(prefers-contrast: more\) \{\s*window\.csd\s*\{([^}]*)\}\s*\}/;
const CONTRAST_BACKDROP = /@media \(prefers-contrast: more\) \{\s*window\.csd:backdrop\s*\{([^}]*)\}\s*\}/;
const DIALOG = /window\.csd\.dialog\.message,\s*window\.csd\.messagedialog\s*\{([^}]*)\}/;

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

export function parseLibadwaitaStyle(css) {
    const text = css.replace(COMMENT, '');
    const radius = text.match(RADIUS);
    const shadow = text.match(WINDOW_CSD)?.[1]?.match(BOX_SHADOW)?.[1];
    const backdropShadow = text.match(WINDOW_BACKDROP)?.[1]
        ?.match(BOX_SHADOW)?.[1];
    const contrastShadow = text.match(CONTRAST)?.[1]?.match(BOX_SHADOW)?.[1];
    const contrastBackdrop = text.match(CONTRAST_BACKDROP)?.[1]
        ?.match(BOX_SHADOW)?.[1];
    const dialogShadow = text.match(DIALOG)?.[1]?.match(BOX_SHADOW)?.[1];
    if (!radius && !shadow && !backdropShadow && !contrastShadow)
        return null;
    return {
        radius: radius ? Number(radius[1]) : null,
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
        layers: shadow ? splitLayers(shadow).length : 0,
    };
}

/**
 * @param {string} extensionPath
 * @returns {{radius: number|null, shadow: string|null, layers: number}|null}
 */
export function readLibadwaitaStyle(extensionPath) {
    const tool = GLib.build_filenamev([
        extensionPath, 'tools', 'adw-probe.js',
    ]);
    try {
        const process = Gio.Subprocess.new(
            ['gjs', '-m', tool],
            Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_SILENCE);
        const [, stdout] = process.communicate_utf8(null, null);
        if (!process.get_successful() || !stdout)
            return null;
        return parseLibadwaitaStyle(stdout);
    } catch (_e) {
        return null;
    }
}
