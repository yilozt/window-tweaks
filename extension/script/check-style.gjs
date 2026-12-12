#!/usr/bin/env -S gjs -m
// Checks the libadwaita window-style parsing without a Shell.
//
// The Shell reads the installed stylesheet through a short gjs probe; the
// parser that turns it into the chrome values is pure, so this script pins it
// against a fixture: the radius, the shadow layers and variants, the
// headerbar shade in both colour schemes. It prints one "ok"/"fail" line per
// check and exits non-zero on a failure.

import GLib from 'gi://GLib';

import {
    normalizeShadow,
    parseLibadwaitaStyle,
    shadowLayers,
} from '../lib/adwaitaStyle.js';
import {parseUserStyle, readUserStyle} from '../lib/userStyle.js';

let failures = 0;

function check(label, ok) {
    print(`${ok ? 'ok' : 'fail'} ${label}`);
    if (!ok)
        failures++;
}

function same(label, actual, expected) {
    check(`${label} (${actual} = ${expected})`, actual === expected);
}

// The shape of libadwaita's gtk.css: the light palette at the top level, the
// dark palette in one `prefers-color-scheme: dark` block, the window rules in
// `window.csd` and its contrast and dialog variants.
const CSS = `
@define-color window_bg_color #fafafb;
@define-color window_fg_color RGB(0 0 6 / 80%);
@define-color headerbar_bg_color #ffffff;
@define-color headerbar_fg_color @window_fg_color;
@define-color headerbar_backdrop_color @window_bg_color;
@define-color headerbar_shade_color RGB(0 0 6 / 12%);
@media (prefers-color-scheme: dark) { @define-color window_bg_color #222226; @define-color window_fg_color white; @define-color headerbar_bg_color #2e2e32; @define-color headerbar_fg_color white; @define-color headerbar_shade_color RGB(0 0 6 / 36%); }
:root { --window-radius: 15px; --headerbar-shade-color: @headerbar_shade_color; }
window.csd { background-color: var(--window-bg-color); outline: 1px solid RGB(255 255 255/7%); box-shadow: 0 0 0 1px RGB(0 0 6/3%), 0 1px 3px 1px RGB(0 0 6/7%), 0 2px 6px 2px RGB(0 0 6/3%); }
window.csd:backdrop { box-shadow: 0 0 0 1px RGB(0 0 6/3%), 0 1px 3px 1px RGB(0 0 6/5%); }
@media (prefers-contrast: more) { window.csd { outline-color: RGB(255 255 255/30%); box-shadow: 0 0 0 1px #ffffff; } }
@media (prefers-contrast: more) { window.csd:backdrop { box-shadow: 0 0 0 1px #cccccc; } }
window.csd.dialog.message, window.csd.messagedialog { box-shadow: 0 0 0 1px RGB(0 0 6/10%), 0 4px 10px 2px RGB(0 0 6/20%); }
`;

const style = parseLibadwaitaStyle(CSS);

check('the libadwaita parser returns a style', Boolean(style));
same('the window radius is read', style.radius, 15);
same('the focused shadow keeps its three layers', style.layers, 3);
same('the light headerbar shade is read', style.headerbarShade,
    'rgba(0, 0, 6, 0.12)');
same('the dark headerbar shade is read', style.headerbarShadeDark,
    'rgba(0, 0, 6, 0.36)');
same('the light headerbar background is read',
    style.palette.light.headerbarBg, '#ffffff');
same('a named headerbar foreground is resolved',
    style.palette.light.headerbarFg, 'rgba(0, 0, 6, 0.8)');
same('the light backdrop follows the referenced window colour',
    style.palette.light.headerbarBackdrop, '#fafafb');
same('the dark headerbar background is read',
    style.palette.dark.headerbarBg, '#2e2e32');
same('the dark headerbar foreground is read',
    style.palette.dark.headerbarFg, 'white');
same('the dark backdrop resolves against the dark window colour',
    style.palette.dark.headerbarBackdrop, '#222226');
check('the focused shadow converts GTK colours',
    style.shadow?.startsWith('0 0 0 1px rgba(0, 0, 6, 0.03)'));
check('the libadwaita window outline is read',
    style.outline === 'rgba(255, 255, 255, 0.07)');
check('the high-contrast outline is read',
    style.contrastOutline === 'rgba(255, 255, 255, 0.3)');
same('the window shadow splits into its layers',
    shadowLayers(style.shadow).length, 3);
check('the backdrop shadow is read', Boolean(style.backdropShadow));
check('the high-contrast shadow is read', Boolean(style.contrastShadow));
check('the high-contrast backdrop shadow is read',
    Boolean(style.contrastBackdropShadow));
check('the message-dialog shadow is read', Boolean(style.dialogShadow));

// A stylesheet with the window colours but no window rules must not look
// like a usable style: the caller falls back to the schema values.
same('a stylesheet without window rules is rejected',
    parseLibadwaitaStyle('@define-color window_bg_color #ffffff;'), null);
// The shade alone is enough: it is the only value that carries the separator.
same('a stylesheet with only a shade still parses',
    parseLibadwaitaStyle('@define-color headerbar_shade_color RGB(0 0 6 / 12%);')
        .headerbarShade,
    'rgba(0, 0, 6, 0.12)');
// A dark block with a nested rule is not a palette block; the dark shade
// stays null and the light one is used for both schemes.
const nested = parseLibadwaitaStyle(`
@define-color headerbar_shade_color RGB(0 0 6 / 12%);
@media (prefers-color-scheme: dark) { :root { --standalone-color-oklab: max(l, 0.85) a b; } }
window.csd { box-shadow: 0 0 0 1px RGB(0 0 6/3%); }
`);
same('a nested dark block does not supply a shade',
    nested.headerbarShadeDark, null);

// ~/.config/gtk-4.0/gtk.css: named references resolve inside the user file
// and a headerbar colour falls back to the window colour. The colour
// functions themes use are evaluated, while an expression this reader cannot
// read (such as a relative oklab()) stays with the Shell theme.
const user = parseUserStyle(`
@define-color window_bg_color #101010;
@define-color window_fg_color #eeeeee;
@define-color headerbar_fg_color @window_fg_color;
@define-color headerbar_backdrop_color @window_bg_color;
@define-color accent_bg_color color-mix(in srgb, #3584e4 60%, white);
:root { --window-radius: 11px; }
`);
same('the user headerbar colour follows the window colour',
    user.headerbarBg, '#101010');
same('a user named foreground reference is resolved',
    user.headerbarFg, '#eeeeee');
same('a user backdrop reference is resolved',
    user.headerbarBackdrop, '#101010');
same('a user color-mix accent is resolved', user.accent, '#86b5ef');
same('the user radius is read', user.radius, 11);
same('an empty user stylesheet is rejected', parseUserStyle(''), null);

// Higher-level gtk.css themes use named colours, GTK's space-separated
// colour syntax and its mix()/alpha()/shade() helpers.
const syntax = parseUserStyle(`
@define-color window_fg_color RGB(0 0 6 / 80%);
@define-color headerbar_fg_color white;
@define-color accent_bg_color #3a7;
`);
same('GTK rgb() with a percentage alpha is read', syntax.windowFg,
    'rgba(0, 0, 6, 0.8)');
same('a named white foreground is read', syntax.headerbarFg, '#ffffff');
same('a short hex colour is expanded', syntax.accent, '#33aa77');

const functions = parseUserStyle(`
@define-color window_bg_color mix(#000000, #ffffff, 0.88);
@define-color headerbar_bg_color alpha(#363636, 0.08);
@define-color accent_bg_color shade(#ffffff, 0.5);
@define-color headerbar_backdrop_color color-mix(in srgb,
    rgb(0 0 0 / 50%) 50%, transparent);
`);
same('GTK mix() is evaluated', functions.windowBg, '#e0e0e0');
same('GTK alpha() is evaluated', functions.headerbarBg,
    'rgba(54, 54, 54, 0.08)');
same('GTK shade() is evaluated', functions.accent, '#808080');
same('color-mix() keeps its premultiplied alpha',
    functions.headerbarBackdrop, 'rgba(0, 0, 0, 0.25)');
same('hsl() is evaluated',
    parseUserStyle('@define-color accent_bg_color hsl(210 50% 40%);')
        .accent, '#336699');
same('hsla() keeps its alpha',
    parseUserStyle('@define-color accent_bg_color ' +
        'hsla(210, 50%, 40%, 0.5);').accent, 'rgba(51, 102, 153, 0.5)');
same('a relative oklab() colour stays with the theme',
    parseUserStyle('@define-color accent_bg_color ' +
        'oklab(from #3584e4 max(l, 0.85) a b);').accent, null);

// The colour scheme selects the matching palette; a theme that defines a
// dark block last must not tint a light session dark.
const schemes = `
@define-color window_bg_color #ffffff;
@define-color window_fg_color black;
@media (prefers-color-scheme: dark) {
    @define-color window_bg_color #111111;
    @define-color window_fg_color white;
}
`;
same('the light palette is selected', parseUserStyle(schemes, 'light')
    .windowBg, '#ffffff');
same('the light foreground is selected', parseUserStyle(schemes, 'light')
    .windowFg, '#000000');
same('the dark palette is selected', parseUserStyle(schemes, 'dark')
    .windowBg, '#111111');
same('the dark foreground is selected', parseUserStyle(schemes, 'dark')
    .windowFg, '#ffffff');
same('high contrast follows the dark palette', parseUserStyle(schemes, 'hc')
    .windowBg, '#111111');

const contrastCss = `
@define-color window_bg_color #ffffff;
@media (prefers-contrast: more) { @define-color window_bg_color #000000; }
`;
same('a contrast block is skipped in the normal scheme',
    parseUserStyle(contrastCss, 'light').windowBg, '#ffffff');
same('a contrast block is used in high contrast',
    parseUserStyle(contrastCss, 'hc').windowBg, '#000000');

// A theme file may keep its palette in CSS custom properties instead of
// @define-color, and may build the radius and the shadow from variables.
const vars = parseUserStyle(`
:root {
    --corner: 9px;
    --window-radius: var(--corner);
    --rim: rgba(0, 0, 0, 0.2);
    --window-bg-color: #202020;
}
window.csd { border-radius: var(--corner); box-shadow: 0 0 0 1px var(--rim); }
`);
same('a variable-defined window colour is read', vars.windowBg, '#202020');
same('a variable radius is resolved', vars.radius, 9);
same('a variable per-corner radius is resolved', vars.radii?.[0], 9);
same('a variable shadow colour is resolved', vars.shadow,
    '0 0 0 1px rgba(0, 0, 0, 0.2)');

// An @import is followed relative to the importing file, and the imported
// file is reported so the extension can watch it too.
const dir = GLib.dir_make_tmp('ssd-user-style-XXXXXX');
const palettePath = GLib.build_filenamev([dir, 'palette.css']);
const mainPath = GLib.build_filenamev([dir, 'gtk.css']);
GLib.file_set_contents(palettePath, '@define-color window_bg_color #101010;');
GLib.file_set_contents(mainPath, `
@import "palette.css";
@import "missing.css";
@import "palette.css";
:root { --window-radius: 12px; }
window.csd { box-shadow: 0 0 0 1px RGB(0 0 0 / 20%); }
`);
const imported = readUserStyle({path: mainPath, scheme: 'light'});
same('an @import is read', imported?.windowBg, '#101010');
same('the imported radius is read', imported?.radius, 12);
same('the imported shadow is read', imported?.shadow,
    '0 0 0 1px rgba(0, 0, 0, 0.2)');
check('the imported file is reported for watching',
    imported?.files?.includes(palettePath));
check('the main file is reported for watching',
    imported?.files?.includes(mainPath));
same('a missing @import does not break the style',
    imported?.headerbarBg, '#101010');
// A theme can split its light and dark palettes into imported files, with
// the media query on the @import.
const lightPath = GLib.build_filenamev([dir, 'light.css']);
const darkPath = GLib.build_filenamev([dir, 'dark.css']);
const mediaPath = GLib.build_filenamev([dir, 'media.css']);
GLib.file_set_contents(lightPath,
    '@define-color window_bg_color #fafafa;');
GLib.file_set_contents(darkPath,
    '@define-color window_bg_color #202020;');
GLib.file_set_contents(mediaPath, `
@import "light.css" (prefers-color-scheme: light);
@import "dark.css" (prefers-color-scheme: dark);
/* @import "dark.css"; */
`);
same('an import for the light scheme is read',
    readUserStyle({path: mediaPath, scheme: 'light'})?.windowBg, '#fafafa');
same('an import for the dark scheme is read',
    readUserStyle({path: mediaPath, scheme: 'dark'})?.windowBg, '#202020');
same('a commented-out import is not loaded',
    readUserStyle({path: mediaPath, scheme: 'light'})?.windowBg, '#fafafa');
GLib.unlink(mainPath);
GLib.unlink(palettePath);
GLib.unlink(lightPath);
GLib.unlink(darkPath);
GLib.unlink(mediaPath);
GLib.rmdir(dir);

same('a multi-layer shadow keeps each GTK colour',
    normalizeShadow('0 0 0 1px RGB(0 0 6/3%), 0 1px 3px 1px RGB(0 0 6/7%)'),
    '0 0 0 1px rgba(0, 0, 6, 0.03), 0 1px 3px 1px rgba(0, 0, 6, 0.07)');
same('a percentage alpha becomes a fraction',
    normalizeShadow('0 0 0 1px RGB(0 0 6 / 80%)'),
    '0 0 0 1px rgba(0, 0, 6, 0.8)');
same('a plain colour is left alone', normalizeShadow('#ffffff'), '#ffffff');

if (failures > 0) {
    print(`failures: ${failures}`);
    imports.system.exit(1);
}
