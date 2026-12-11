// The small part of ~/.config/gtk-4.0/gtk.css the chrome follows.
//
// A full GTK CSS engine is out of scope (and would not run in the Shell
// process); window decoration needs the window colours, the accent and the
// window radius. Everything else stays with the Shell theme classes.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {normalizeShadow} from './adwaitaStyle.js';

const COLOR = /^(#[0-9a-f]{3,8}|rgba?\([^)]*\))$/i;
const DEFINE = /@define-color\s+([\w-]+)\s+([^;]+);/g;
const RADIUS = /--window-radius\s*:\s*(\d+(?:\.\d+)?)px/;
const COMMENT = /\/\*[\s\S]*?\*\//g;
const WINDOW_CSD = /window\.csd\s*\{([^}]*)\}/;
const WINDOW_BACKDROP = /window\.csd:backdrop\s*\{([^}]*)\}/;
const BOX_SHADOW = /box-shadow\s*:\s*([^;]+);/;
const BORDER_RADIUS = /border-radius\s*:\s*([^;]+);/;

function parseRadii(value) {
    if (!value || /var\(|@|color-mix/.test(value))
        return null;
    const parts = value.trim().split(/\s+/);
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

export function readUserStyle() {
    const path = GLib.build_filenamev([
        GLib.get_user_config_dir(), 'gtk-4.0', 'gtk.css',
    ]);
    let text;
    try {
        const file = Gio.File.new_for_path(path);
        const [, bytes] = file.load_contents(null);
        text = new TextDecoder().decode(bytes);
    } catch (_e) {
        return null;
    }

    const colors = new Map();
    for (const match of text.replace(COMMENT, '').matchAll(DEFINE)) {
        const value = match[2].trim();
        // Named references (@theme_bg_color) and other expressions are left
        // to the Shell theme.
        if (COLOR.test(value))
            colors.set(match[1], value);
    }
    const radius = text.match(RADIUS);
    const rule = text.match(WINDOW_CSD)?.[1] ?? '';
    const radii = parseRadii(rule.match(BORDER_RADIUS)?.[1]);
    const shadowValue = rule.match(BOX_SHADOW)?.[1];
    const backdropValue = text.match(WINDOW_BACKDROP)?.[1]?.match(BOX_SHADOW)?.[1];
    // A user shadow with var()/@/color-mix() references is left to the Shell
    // theme; only the plain colour syntax can be forwarded to St.
    const shadow = shadowValue && !/var\(|@|color-mix/.test(shadowValue)
        ? normalizeShadow(shadowValue)
        : null;
    const backdropShadow = backdropValue &&
        !/var\(|@|color-mix/.test(backdropValue)
        ? normalizeShadow(backdropValue)
        : null;

    if (colors.size === 0 && !radius && !shadow && !backdropShadow && !radii)
        return null;

    return {
        windowBg: colors.get('window_bg_color') ?? null,
        windowFg: colors.get('window_fg_color') ?? null,
        headerbarBg: colors.get('headerbar_bg_color') ??
            colors.get('window_bg_color') ?? null,
        headerbarFg: colors.get('headerbar_fg_color') ??
            colors.get('window_fg_color') ?? null,
        accent: colors.get('accent_bg_color') ??
            colors.get('accent_color') ?? null,
        radius: radius ? Number(radius[1]) : null,
        radii,
        shadow,
        backdropShadow,
    };
}
