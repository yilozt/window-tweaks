#!/usr/bin/env -S gjs -m
// Checks the libadwaita window-style parsing without a Shell.
//
// The Shell reads the installed stylesheet through a short gjs probe; the
// parser that turns it into the chrome values is pure, so this script pins it
// against a fixture: the radius, the shadow layers and variants, the
// headerbar shade in both colour schemes. It prints one "ok"/"fail" line per
// check and exits non-zero on a failure.

import {
    normalizeShadow,
    parseLibadwaitaStyle,
    shadowLayers,
} from '../lib/adwaitaStyle.js';
import {parseUserStyle} from '../lib/userStyle.js';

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

// ~/.config/gtk-4.0/gtk.css: named references resolve inside the user file,
// a headerbar colour falls back to the window colour, and an expression such
// as color-mix() stays with the Shell theme.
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
same('a user color-mix accent is left to the Shell theme',
    user.accent, null);
same('the user radius is read', user.radius, 11);
same('an empty user stylesheet is rejected', parseUserStyle(''), null);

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
