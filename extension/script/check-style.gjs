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
} from '../lib/adwaitaStyle.js';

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
@define-color headerbar_bg_color #ffffff;
@define-color headerbar_shade_color RGB(0 0 6 / 12%);
@media (prefers-color-scheme: dark) { @define-color window_bg_color #222226; @define-color headerbar_bg_color #2e2e32; @define-color headerbar_shade_color RGB(0 0 6 / 36%); }
:root { --window-radius: 15px; --headerbar-shade-color: @headerbar_shade_color; }
window.csd { background-color: var(--window-bg-color); box-shadow: 0 0 0 1px RGB(0 0 6/3%), 0 1px 3px 1px RGB(0 0 6/7%), 0 2px 6px 2px RGB(0 0 6/3%); }
window.csd:backdrop { box-shadow: 0 0 0 1px RGB(0 0 6/3%), 0 1px 3px 1px RGB(0 0 6/5%); }
@media (prefers-contrast: more) { window.csd { box-shadow: 0 0 0 1px #ffffff; } }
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
check('the focused shadow converts GTK colours',
    style.shadow?.startsWith('0 0 0 1px rgba(0, 0, 6, 0.03)'));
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
