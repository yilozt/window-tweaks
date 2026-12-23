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
} from '../extension/lib/style/adwaitaSyntax.js';
import {parseStylesheet} from '../extension/lib/style/cssSyntax.js';
import {parseDecorationLayout} from '../extension/lib/core/decorations.js';
import {SELF_ROUNDING, toolkitFromMaps} from '../extension/lib/core/toolkit.js';
import {computeChromeStyle} from '../extension/lib/style/chromeStyle.js';
import {
    mergeChromeStyles,
    mergeControlStyles,
    parseUserStyle,
    readUserStyle,
} from '../extension/lib/style/userStyle.js';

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
same('a user radius is marked as explicit', user.radiusFromUser, true);
same('an empty user stylesheet is rejected', parseUserStyle(''), null);

// The corner-radius setting may replace libadwaita's fallback, but only when
// the user's gtk.css did not set the window radius itself.
const baseRadiusCss = `
:root { --window-radius: 15px; }
window.csd { border-radius: var(--window-radius); }
`;
const colorOnlyStyle = computeChromeStyle({
    baseCss: baseRadiusCss,
    userCss: '@define-color window_bg_color #101010;',
    scheme: 'light',
});
same('a libadwaita radius is not an explicit user value',
    colorOnlyStyle.radiusFromUser, false);
same('libadwaita still supplies the default radius',
    colorOnlyStyle.radius, 15);
const userVarStyle = computeChromeStyle({
    baseCss: baseRadiusCss,
    userCss: ':root { --window-radius: 22px; }',
    scheme: 'light',
});
same('a user --window-radius is explicit', userVarStyle.radiusFromUser, true);
same('the user --window-radius wins', userVarStyle.radius, 22);
const userWindowStyle = computeChromeStyle({
    baseCss: baseRadiusCss,
    userCss: 'window { border-radius: 4px 6px 16px 20px; }',
    scheme: 'light',
});
same('a user window border-radius is explicit',
    userWindowStyle.radiusFromUser, true);
same('the user per-corner radii are kept',
    userWindowStyle.radii?.join(','), '4,6,16,20');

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
// A real theme writes the rim after a normalized rgb() layer and builds the
// soft shadow out of alpha(). The reader used to rewrite the first rgba()
// literal forever and hand St the unresolved alpha(), which painted an opaque
// black 2px border instead of the theme's 3 % shadow.
const themeShadow = parseUserStyle(`
@define-color headerbar_darker_shade_color RGB(0 0 12 / 90%);
window.csd {
    box-shadow: 0 0 14px 5px RGB(0 0 0 / 15%),
        0 0 0 2px alpha(#000000, 0.03),
        0 0 0 1px @headerbar_darker_shade_color;
}
`, 'dark');
same('an alpha() layer after a normalized rgb() layer is resolved',
    themeShadow.shadow, '0 0 14px 5px rgba(0, 0, 0, 0.15), ' +
        '0 0 0 2px rgba(0, 0, 0, 0.03), 0 0 0 1px rgba(0, 0, 12, 0.9)');
const relativeShadow = parseUserStyle(`
window.csd { box-shadow: 0 0 0 1px oklab(from #3584e4 l a b); }
`, 'dark');
same('a shadow with a relative colour stays with the theme',
    relativeShadow.shadow, null);
same('a percentage alpha becomes a fraction',
    normalizeShadow('0 0 0 1px RGB(0 0 6 / 80%)'),
    '0 0 0 1px rgba(0, 0, 6, 0.8)');
same('a plain colour is left alone', normalizeShadow('#ffffff'), '#ffffff');

// ---------------------------------------------------------------------------
// The user's titlebar layout.
const userButtons = new Set(['close', 'minimize', 'maximize']);
const buttonsFirst = parseDecorationLayout('close,minimize:appmenu',
    userButtons);
same('a control-first layout starts with close',
    buttonsFirst.start[0]?.name, 'close');
same('the second control follows the first',
    buttonsFirst.start[1]?.name, 'minimize');
same('appmenu places the icon on the end side',
    buttonsFirst.end[0]?.type, 'icon');
same('the control-first side is reported', buttonsFirst.controlsSide,
    'start');

const controlsLast = parseDecorationLayout(
    'appmenu:minimize,maximize,close', userButtons);
same('an icon-first layout starts with the icon',
    controlsLast.start[0]?.type, 'icon');
same('the controls keep their listed order',
    controlsLast.end.map(token => token.name).join(','),
    'minimize,maximize,close');
same('the control-last side is reported', controlsLast.controlsSide, 'end');

const noIcon = parseDecorationLayout('close,minimize', userButtons);
same('a layout without an icon puts it opposite the controls',
    noIcon.start[0]?.type, 'icon');
same('dropping a control the window cannot use',
    parseDecorationLayout('close,minimize', new Set(['close']))
        .end.map(token => token.name).join(','), 'close');
const emptyLayout = parseDecorationLayout('', userButtons);
same('an empty layout falls back to icon-first',
    emptyLayout.start[0]?.type, 'icon');
same('the fallback keeps all three controls',
    emptyLayout.end.map(token => token.name).join(','),
    'minimize,maximize,close');

// A user stylesheet can set the radius on `window`, while libadwaita uses
// `window.csd`; the user layer still owns the result.
const windowRule = parseUserStyle(`
window { border-radius: 30px; border: none; }
window.csd { outline: 1px solid rgba(255, 255, 255, 0.1);
    box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.2); }
`, 'dark');
same('a window rule supplies the radius', windowRule.radius, 30);
same('a window rule supplies all four corners', windowRule.radii?.[2], 30);
same('a window rule supplies the rim', windowRule.outline,
    'rgba(255, 255, 255, 0.1)');
same('a window rule supplies the shadow', windowRule.shadow,
    '0 0 0 1px rgba(0, 0, 0, 0.2)');

// A theme can draw several borders on one window, and the dark and light
// variants can differ. Both outlines and every hard shadow ring stay intact.
const multiBorderCss = `
window.csd {
    outline: 1px solid rgba(255, 255, 255, 0.07);
    box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.2);
}
@media (prefers-color-scheme: dark) {
    window.csd {
        outline: 1px solid #ff00ff;
        box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.1),
            0 0 0 1px rgba(0, 0, 0, 0.75);
    }
}
`;
const lightBorderStyle = parseUserStyle(multiBorderCss, 'light');
const darkBorderStyle = parseUserStyle(multiBorderCss, 'dark');
same('a light theme border keeps its outline',
    lightBorderStyle.outline, 'rgba(255, 255, 255, 0.07)');
check('a light theme border keeps its one hard ring',
    shadowLayers(lightBorderStyle.shadow).length === 1);
same('a dark theme border keeps its own outline',
    darkBorderStyle.outline, '#ff00ff');
check('a dark theme border keeps both hard rings',
    shadowLayers(darkBorderStyle.shadow).length === 2 &&
    darkBorderStyle.shadow.includes('0 0 0 2px') &&
    darkBorderStyle.shadow.includes('0 0 0 1px'));
const mergedBorders = mergeChromeStyles(lightBorderStyle, {
    borders: {light: lightBorderStyle, dark: darkBorderStyle},
});
check('the merged style carries the per-scheme border set',
    mergedBorders.borders?.light === lightBorderStyle &&
    mergedBorders.borders?.dark === darkBorderStyle);

// Window controls: sizes, spacing, the image circle, hover and backdrop.
// GTK4's GtkWindowControls builds `button.image-button.<control>`; a theme's
// older `button.titlebutton` block describes its GTK3 window only.
const controlCss = `
@define-color window_bg_color #202020;
windowcontrols { border-spacing: 6px; }
windowcontrols > button { min-width: 24px; padding: 5px; }
windowcontrols > button > image {
    padding: 4px;
    border-radius: 100%;
    background-color: color-mix(in srgb, currentColor 10%, transparent);
}
headerbar button.titlebutton.close {
    min-width: 2px;
    background-color: #00ff00;
    -gtk-icon-size: 30px;
}
headerbar windowcontrols button.close {
    min-width: 12px; min-height: 12px; margin: 0 2px;
    background-color: #ff4245; color: transparent;
    border-radius: 9999px;
}
headerbar windowcontrols button.close:hover {
    padding: 2px; margin: -2px 0;
    background-color: #f25056; color: rgba(255, 255, 255, 0.7);
}
headerbar windowcontrols button:backdrop { opacity: 0.5; }
headerbar.default-decoration windowcontrols > button {
    min-height: 22px; padding: 4px;
}
headerbar .title { padding-left: 12px; padding-right: 12px;
    font-weight: bold; }
headerbar:backdrop > windowhandle { filter: opacity(0.4); }
`;
const controls = parseUserStyle(controlCss, 'dark');
same('the controls spacing is read', controls.controlsSpacing, 6);
same('a more specific button rule wins over a later generic one',
    controls.controls.close.normal.normal.button.minHeight, '22px');
same('the default-decoration padding wins over the generic rule',
    controls.controls.close.normal.normal.button.padding, '4px');
same('a control keeps its theme background',
    controls.controls.close.normal.normal.button.backgroundColor, '#ff4245');
same('a GTK3 titlebutton size does not reach a GTK4 control',
    controls.controls.close.normal.normal.button.minWidth, '12px');
same('a GTK3 titlebutton icon does not reach a GTK4 control',
    controls.controls.close.normal.normal.button.iconSize, undefined);
same('a control keeps its transparent glyph',
    controls.controls.close.normal.normal.button.color,
    'rgba(0, 0, 0, 0)');
same('hover overrides the background',
    controls.controls.close.normal.hover.button.backgroundColor, '#f25056');
same('hover padding grows the circle',
    controls.controls.close.normal.hover.button.padding, '2px');
// GTK's negative margin lets a hovered control overflow its slot. St's box
// layout reports an overflowed preferred size for it, so it is dropped: the
// control keeps its own size and stays centred in the cluster.
same('a negative hover margin is dropped',
    controls.controls.close.normal.hover.button.marginTop, undefined);
same('the horizontal hover margin is still read',
    controls.controls.close.normal.hover.button.marginLeft, '0');
same('the image circle is currentColor-relative',
    controls.controls.close.normal.normal.image.backgroundColorCurrent, 0.1);
same('a percentage image radius becomes the pill St can draw',
    controls.controls.close.normal.normal.image.borderRadius, '9999px');
same('a backdrop rule keeps the circle and adds opacity',
    controls.controls.close.normal.backdrop.button.opacity, 0.5);
same('a backdrop rule does not lose the colour',
    controls.controls.close.normal.backdrop.button.backgroundColor, '#ff4245');
same('the title padding is read',
    controls.title.paddingLeft, '12px');
same('the title weight is read', controls.title.fontWeight, 'bold');
same('the backdrop content opacity is read', controls.contentOpacity, 0.4);
same('a window without a control rule still gets the generic size',
    controls.controls.minimize.normal.normal.button.minWidth, '24px');

// Headerbar geometry comes from the theme too: a simple titlebar follows the
// default-decoration rule, and the content/control insets add up.
const metricsCss = `
@define-color window_bg_color #202020;
window { padding: 2px 6px 4px 6px; }
headerbar { min-height: 48px; padding: 0; }
headerbar.default-decoration {
    min-height: 44px;
    padding: 3px 9px;
    border-top-left-radius: 8px;
    border-top-right-radius: 5px;
}
headerbar > windowhandle > box { padding: 2px 4px 6px 4px; }
windowcontrols {
    border-spacing: 7px;
    padding: 0 11px;
    margin: 0 3px;
}
headerbar windowcontrols > button.close { -gtk-icon-size: 18px; }
`;
const metrics = parseUserStyle(metricsCss, 'dark');
same('the default-decoration height is preferred',
    metrics.metrics.titlebarHeight, 44);
same('the headerbar, content and window side padding add up',
    metrics.metrics.titlebarPadding, '5px 19px 9px 19px');
same('the window side padding is kept for the metrics',
    metrics.metrics.windowPadding?.left, 6);
same('the theme top corners are read',
    metrics.metrics.titlebarRadii?.join(','), '8,5');
same('the controls container padding is read',
    metrics.metrics.controlsPadding, '0 11px');
same('the controls container margin is read',
    metrics.metrics.controlsMargin, '0 3px');
same('the control icon size is read',
    metrics.controls.close.normal.normal.button.iconSize, 18);

// The user layer is merged over the base property by property, including
// each button state.
const baseControls = parseUserStyle(`
window { border-radius: 20px; }
windowcontrols > button { min-width: 24px; background-color: #111111; }
windowcontrols > button > image { padding: 4px; }
`, 'dark');
const userControls = parseUserStyle(`
window { border-radius: 30px; }
windowcontrols > button { min-width: 12px; }
windowcontrols > button.close { color: red; }
windowcontrols > button:backdrop { opacity: 0.5; }
`, 'dark');
const mergedControls = mergeControlStyles(baseControls.controls,
    userControls.controls);
same('the user width replaces the base width',
    mergedControls.close.normal.normal.button.minWidth, '12px');
same('a base property the user leaves alone survives',
    mergedControls.close.normal.normal.button.backgroundColor, '#111111');
same('the user backdrop opacity reaches the merged state',
    mergedControls.close.normal.backdrop.button.opacity, 0.5);
same('the base image padding survives the merge',
    mergedControls.close.normal.normal.image.padding, '4px');
const mergedStyle = mergeChromeStyles(baseControls, userControls);
same('the user radius wins over the base layer', mergedStyle.radius,
    userControls.radius);
check('the merged style has all six states',
    Object.keys(mergedStyle.controls.close.normal).length === 6);

// A theme image is resolved relative to the CSS file that names it, and the
// 2x asset is kept beside the 1x one.
const assets = GLib.dir_make_tmp('ssd-control-assets-XXXXXX');
GLib.mkdir_with_parents(GLib.build_filenamev([assets, 'assets']), 0o755);
GLib.file_set_contents(GLib.build_filenamev([assets, 'assets',
    'close.png']), 'not a real png');
GLib.file_set_contents(GLib.build_filenamev([assets, 'assets',
    'close@2.png']), 'not a real png');
const imagePath = GLib.build_filenamev([assets, 'gtk.css']);
GLib.file_set_contents(imagePath, `
headerbar windowcontrols button.close {
    background-image: -gtk-scaled(url("assets/close.png"), url("assets/close@2.png"));
    background-size: 16px 16px;
}
`);
const imageStyle = readUserStyle({path: imagePath, scheme: 'dark'});
const image = imageStyle?.controls?.close?.normal?.normal?.button
    ?.backgroundImage;
check('the 1x control image is resolved to a file URI',
    image?.small?.startsWith('file://') && image.small.endsWith('close.png'));
check('the 2x control image is kept',
    image?.large?.endsWith('close@2.png'));
same('the image size is read',
    imageStyle?.controls?.close?.normal?.normal?.button
        ?.backgroundSize?.height, 16);
GLib.unlink(GLib.build_filenamev([assets, 'assets', 'close.png']));
GLib.unlink(GLib.build_filenamev([assets, 'assets', 'close@2.png']));
GLib.unlink(imagePath);
GLib.rmdir(GLib.build_filenamev([assets, 'assets']));
GLib.rmdir(assets);

// ---------------------------------------------------------------------------
// The real cascade: origins, importance, specificity, combinators, shorthands,
// custom properties and media blocks.
const cascadeBase = `
@define-color window_bg_color #101010;
@define-color headerbar_bg_color #111111;
window { border-radius: 10px; }
headerbar { min-height: 40px; background-color: @headerbar_bg_color; }
windowcontrols > button { min-width: 20px; background-color: #222222; }
windowcontrols > button.minimize { background-color: #eeeeee !important; }
windowcontrols.start > button.close { background-color: #aaaaaa; }
windowcontrols.end > button.close { background-color: #bbbbbb; }
headerbar > windowhandle > box > label.title { font-weight: 700; }
windowcontrols > button:not(.raised) { color: #010203; }
`;
const cascadeUser = `
:root { --ssd-test-bg: #123456; }
headerbar { min-height: 44px; background-color: var(--ssd-test-bg); }
windowcontrols > button.close {
    background-color: #777777;
    padding: 1px 2px;
    padding-right: 9px;
}
windowcontrols.start > button.close { background-color: #888888; }
windowcontrols > button.maximize { background-color: #777777 !important; }
windowcontrols > button.minimize { background-color: #dddddd; }
windowcontrols > button.close:hover { background-color: #00ff00; }
.maximized headerbar windowcontrols > button.maximize {
    background-color: #ff00ff !important;
}
headerbar:backdrop { background-color: #303030; }
`;
const cascadeStyle = computeChromeStyle({
    baseCss: cascadeBase,
    userCss: cascadeUser,
    scheme: 'dark',
});
same('the user origin wins over the base origin for a longhand',
    cascadeStyle.metrics.titlebarHeight, 44);
same('a custom property resolves and wins over the base background',
    cascadeStyle.headerbarBg, '#123456');
same('a user important declaration beats a specific base declaration',
    cascadeStyle.controls.maximize.normal.normal.button.backgroundColor,
    '#777777');
same('a base important declaration beats a user normal declaration',
    cascadeStyle.controls.minimize.normal.normal.button.backgroundColor,
    '#eeeeee');
same('a start-side selector reaches the start side only',
    cascadeStyle.controls.close.sides.start.normal.normal.button
        .backgroundColor, '#888888');
same('the start side is not the end side',
    cascadeStyle.controls.close.sides.end.normal.normal.button
        .backgroundColor, '#777777');
same('a shorthand and a later longhand keep CSS order',
    cascadeStyle.controls.close.normal.normal.button.padding,
    '1px 9px 1px 2px');
same('a :not() selector applies to the image button',
    cascadeStyle.controls.close.normal.normal.button.color,
    '#010203');
same('a child combinator reaches the title label',
    cascadeStyle.title.fontWeight, '700');
same('a hover rule fills the hover state',
    cascadeStyle.controls.close.normal.hover.button.backgroundColor,
    '#00ff00');
same('a maximized ancestor selects the restore art',
    cascadeStyle.controls.maximize.maximized.normal.button.backgroundColor,
    '#ff00ff');
same('a backdrop rule supplies the backdrop headerbar',
    cascadeStyle.headerbarBackdrop, '#303030');

// @define-color is global in GTK: the user's definition replaces the theme's
// for theme rules too. A correct base parse must not let the theme's own
// `--headerbar-bg-color: @headerbar_bg_color` keep the theme colour.
const defineOverride = computeChromeStyle({
    baseCss: `
@define-color window_bg_color #101010;
@define-color headerbar_bg_color #111111;
:root {
    --window-bg-color: @window_bg_color;
    --headerbar-bg-color: @headerbar_bg_color;
}
window { background-color: var(--window-bg-color); }
headerbar { background-color: var(--headerbar-bg-color); }
windowcontrols > button { background-color: @headerbar_bg_color; }
`,
    userCss: `
@define-color window_bg_color #202020;
@define-color headerbar_bg_color #7a1f1f;
`,
    scheme: 'dark',
});
same('a user @define-color reaches the theme window rule', defineOverride.windowBg,
    '#202020');
same('a user @define-color reaches the theme headerbar rule',
    defineOverride.headerbarBg, '#7a1f1f');
same('a user @define-color reaches a theme control rule',
    defineOverride.controls.close.normal.normal.button.backgroundColor,
    '#7a1f1f');

const darkStyle = computeChromeStyle({
    userCss: `
@define-color window_bg_color #fafafa;
@media (prefers-color-scheme: dark) {
    @define-color window_bg_color #202020;
}
window { background-color: @window_bg_color; }
`,
    scheme: 'dark',
});
const lightStyle = computeChromeStyle({
    userCss: `
@define-color window_bg_color #fafafa;
@media (prefers-color-scheme: dark) {
    @define-color window_bg_color #202020;
}
window { background-color: @window_bg_color; }
`,
    scheme: 'light',
});
same('a dark media block is selected', darkStyle.windowBg, '#202020');
same('a light session selects the light palette', lightStyle.windowBg,
    '#fafafa');

// GTK's stylesheet nests blocks: a media block holds rules and `@keyframes`
// holds frames. A block reader that stops at the first `}` leaves a stray
// brace behind and every following rule loses its selector, which is how the
// installed libadwaita sheet (and a gtk.css that imports a copy of it) lost
// its window radius and control rules.
const nestedBlocks = `
:root { --window-radius: 14px; }
@media (prefers-color-scheme: dark) { :root { --window-radius: 16px; } }
@keyframes needs_attention {
    from { background-image: radial-gradient(#fff, transparent); }
    to { background-image: radial-gradient(#000, transparent); }
}
headerbar { min-height: 45px; }
windowcontrols > button { min-width: 30px; }
windowcontrols > button.close { background-color: #123456; }
`;
const nestedLight = parseUserStyle(nestedBlocks, 'light');
const nestedDark = parseUserStyle(nestedBlocks, 'dark');
same('a rule after a nested media block still applies',
    nestedLight.metrics.titlebarHeight, 45);
same('a rule after @keyframes still applies',
    nestedLight.controls.close.normal.normal.button.minWidth, '30px');
same('a rule after @keyframes keeps its control colour',
    nestedLight.controls.close.normal.normal.button.backgroundColor,
    '#123456');
same('a media block holds a nested rule', nestedLight.radius, 14);
same('the nested rule in the dark media block is selected',
    nestedDark.radius, 16);
check('no rule keeps a stray closing brace in its selector',
    parseStylesheet(nestedBlocks).rules.every(rule =>
        !rule.selector.includes('}')));

// CSD rounding: libadwaita and libhandy already round their own windows; the
// other toolkits get the Shell shader.
same('libadwaita is detected from the process maps',
    toolkitFromMaps('7f00 r-xp libadwaita-1.so.0\n7f10 libgtk-4.so.1'),
    'libadwaita');
check('libadwaita is left to round itself', SELF_ROUNDING.has('libadwaita'));
same('libhandy is detected too',
    toolkitFromMaps('7f00 libhandy-1.so.0\n7f10 libgtk-3.so.0'),
    'libhandy');
same('a GTK4 app is a CSD target', toolkitFromMaps(
    '7f00 libgtk-4.so.1\n7f10 libgio-2.0.so.0'), 'gtk4');
same('a Qt app is a CSD target', toolkitFromMaps(
    '7f00 libQt6Gui.so.6\n7f10 libc.so.6'), 'qt');
same('an unknown process is not classified', toolkitFromMaps(''), null);

if (failures > 0) {
    print(`failures: ${failures}`);
    imports.system.exit(1);
}
