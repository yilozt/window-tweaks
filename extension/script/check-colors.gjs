#!/usr/bin/env -S gjs -m
// Checks the content-colour derivation without a Shell.
//
// The sampler needs a compositor, but the palette it feeds is pure: this
// script pins the average colours, the light/dark boundary and the colour
// arithmetic. It prints one "ok"/"fail" line per check and exits non-zero on
// a failure.

import {
    chromeContrast,
    deriveChromeColors,
    luminance,
    mix,
    parseCssColor,
    toHex,
} from '../lib/contentColors.js';

let failures = 0;

function check(label, ok) {
    print(`${ok ? 'ok' : 'fail'} ${label}`);
    if (!ok)
        failures++;
}

function same(label, actual, expected) {
    check(`${label} (${actual} = ${expected})`, actual === expected);
}

const dark = deriveChromeColors({r: 36, g: 52, b: 71});
check('a dark window gets the dark chrome', dark.dark === true);
same('the dark titlebar is a shade of the content', dark.titlebarBg, '#17222e');
same('the dark titlebar uses white text', dark.titlebarFg, '#ffffff');
same('the dark window gets a lighter border', dark.border, '#9ca4ac');

const light = deriveChromeColors({r: 245, g: 245, b: 245});
check('a light window gets the light chrome', light.dark === false);
same('the light titlebar is a shade of the content', light.titlebarBg,
    '#fafafa');
same('the light titlebar uses dark text', light.titlebarFg, '#1e1e1e');
same('the light window gets a darker border', light.border, '#939393');

const black = deriveChromeColors({r: 0, g: 0, b: 0});
check('black content is dark chrome', black.dark === true);
same('black content keeps a black titlebar', black.titlebarBg, '#000000');
same('black content gets a visible border', black.border, '#8c8c8c');

const yellow = deriveChromeColors({r: 255, g: 204, b: 0});
check('yellow content is light chrome', yellow.dark === false);
same('yellow content is brightened for the titlebar', yellow.titlebarBg,
    '#ffe680');
same('yellow content gets a darker border', yellow.border, '#997a00');

const grey = deriveChromeColors({r: 128, g: 128, b: 128});
check('mid grey stays on the dark chrome', grey.dark === true);
same('mid grey is darkened for the titlebar', grey.titlebarBg, '#535353');

check('the luminance order is white > yellow > red > black',
    luminance({r: 255, g: 255, b: 255}) > luminance({r: 255, g: 204, b: 0}) &&
    luminance({r: 255, g: 204, b: 0}) > luminance({r: 255, g: 0, b: 0}) &&
    luminance({r: 255, g: 0, b: 0}) > luminance({r: 0, g: 0, b: 0}));
check('the grey luminance matches sRGB',
    Math.abs(luminance({r: 128, g: 128, b: 128}) - 0.2159) < 0.001);

same('mix at 0 keeps the colour',
    toHex(mix({r: 10, g: 20, b: 30}, {r: 255, g: 255, b: 255}, 0)),
    '#0a141e');
same('mix at 1 returns the other colour',
    toHex(mix({r: 10, g: 20, b: 30}, {r: 255, g: 255, b: 255}, 1)),
    '#ffffff');
same('toHex clamps out-of-range channels',
    toHex({r: -10, g: 300, b: 12.6}), '#00ff0d');
same('missing channels read as black',
    deriveChromeColors({r: 12}).titlebarBg, '#080000');

check('parseCssColor reads a hex colour', (() => {
    const c = parseCssColor('#3584e4');
    return c.r === 0x35 && c.g === 0x84 && c.b === 0xe4;
})());
check('parseCssColor expands a short hex colour', (() => {
    const c = parseCssColor('#abc');
    return c.r === 0xaa && c.g === 0xbb && c.b === 0xcc;
})());
check('parseCssColor ignores the alpha of a long hex colour', (() => {
    const c = parseCssColor('#11223344');
    return c.r === 0x11 && c.g === 0x22 && c.b === 0x33;
})());
check('parseCssColor reads the comma rgba form', (() => {
    const c = parseCssColor('rgba(0, 0, 6, 0.5)');
    return c.r === 0 && c.g === 0 && c.b === 6;
})());
check('parseCssColor reads GTK rgb with a slash', (() => {
    const c = parseCssColor('rgb(0 0 6 / 80%)');
    return c.r === 0 && c.g === 0 && c.b === 6;
})());
same('parseCssColor drops a keyword', parseCssColor('white'), null);
same('parseCssColor drops a var() reference',
    parseCssColor('var(--headerbar-fg-color)'), null);
same('parseCssColor drops a malformed hex', parseCssColor('#12345'), null);

same('white titlebar text draws on-dark controls',
    chromeContrast('#ffffff'), 'on-dark');
same('dark titlebar text draws on-light controls',
    chromeContrast('#1e1e1e'), 'on-light');
same('an unreadable foreground keeps the theme controls',
    chromeContrast(null), null);

if (failures > 0) {
    print(`failures: ${failures}`);
    imports.system.exit(1);
}
