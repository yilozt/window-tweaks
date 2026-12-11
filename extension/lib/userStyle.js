// The small part of ~/.config/gtk-4.0/gtk.css the chrome follows.
//
// A full GTK CSS engine is out of scope (and would not run in the Shell
// process); window decoration needs the window colours, the accent and the
// window radius. Everything else stays with the Shell theme classes.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const COLOR = /^(#[0-9a-f]{3,8}|rgba?\([^)]*\))$/i;
const DEFINE = /@define-color\s+([\w-]+)\s+([^;]+);/g;
const RADIUS = /--window-radius\s*:\s*(\d+(?:\.\d+)?)px/;
const COMMENT = /\/\*[\s\S]*?\*\//g;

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

    if (colors.size === 0 && !radius)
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
    };
}
