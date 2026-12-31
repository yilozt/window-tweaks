#!/usr/bin/env -S gjs -m
// Checks the preferences window without the Shell's prefs runtime.
//
// It builds the same window prefs.js fills, drives its rows and compares the
// result with the GSettings keys the extension reads. Run inside the private
// test shell's session (WAYLAND_DISPLAY and GSETTINGS_SCHEMA_DIR set); it
// prints one "ok"/"fail" line per check and exits non-zero on a failure.

import Adw from 'gi://Adw';
import cairo from 'gi://cairo';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {readyFile, readWindowList, shellReadyAt, windowListFile}
    from '../extension/lib/infra/sessionStatus.js';

// Keep the expectation strings English regardless of the user's locale.
GLib.setenv('LANGUAGE', 'C', true);
const {buildPreferencesWindow, conflictingExtensions, ROUNDED_CORNERS_UUID,
    SCHEMA_ID} = await import('../extension/lib/prefs/window.js');
const {drawChromePreview, drawCsdPreview} =
    await import('../extension/lib/prefs/previews.js');
const {parseAppRules} = await import('../extension/lib/prefs/rules.js');

Gtk.init();
Adw.init();

let failures = 0;

function check(label, ok) {
    print(`${ok ? 'ok' : 'fail'} ${label}`);
    if (!ok)
        failures++;
}

function findAll(widget, name, out = []) {
    if (widget.get_name?.() === name)
        out.push(widget);
    for (let child = widget.get_first_child?.(); child; child = child.get_next_sibling())
        findAll(child, name, out);
    return out;
}

function find(widget, name) {
    return findAll(widget, name)[0] ?? null;
}

const keyfile = GLib.build_filenamev([GLib.get_tmp_dir(),
    `ssd-prefs-check-${GLib.get_monotonic_time()}.ini`]);
const backend = Gio.keyfile_settings_backend_new(keyfile, '/', null);
const settings = Gio.Settings.new_with_backend_and_path(
    SCHEMA_ID, backend, '/org/gnome/shell/extensions/window-tweaks/');
const RESET_KEYS = ['chrome-mode', 'titlebar-height', 'corner-radius',
    'maximized-titlebar-mode',
    'corner-shape', 'show-icon', 'show-title', 'hover-transparent-auto-hide',
    'steam-games', 'auto-colors', 'resample-colors', 'round-csd-windows',
    'csd-theme-shadow', 'csd-corner-radius', 'route-launches',
    'x11-decorations', 'debug-logging'];
for (const key of RESET_KEYS)
    settings.reset(key);
settings.set_string('app-rules',
    '[{"glob":"*Foo*","chrome":"none","colors":false}]');

const readRules = () => parseAppRules(settings.get_string('app-rules'));

const window = new Adw.PreferencesWindow();
buildPreferencesWindow(window, settings);

const status = find(window, 'ssd-prefs-shell-status');
const shellReady = shellReadyAt(readyFile());
check('the status row mirrors the shell frame readiness',
    status?.visible === !shellReady &&
    status?.title === 'Window Tweaks is inactive' &&
    status?.subtitle === 'Enable the extension, then reopen the application.');
check('the status row offers a check-again button',
    find(window, 'ssd-prefs-shell-check')?.label === 'Check again');
check('a missing runtime directory is not ready',
    shellReadyAt('/nonexistent/ssd-frame-shell-ready') === false);
check('a marker older than the proxy budget is not ready',
    shellReadyAt(readyFile(),
        GLib.get_real_time() / 1_000_000 + 91) === false);
check('a loaded Rounded Window Corners is reported',
    conflictingExtensions(['a', ROUNDED_CORNERS_UUID]).length === 1);
check('other extensions are not reported',
    conflictingExtensions(['a', 'b']).length === 0);
check('the compatibility banner exists',
    find(window, 'ssd-prefs-compat-banner') !== null);
check('a CSD page exists', find(window, 'ssd-prefs-csd-preview') !== null);
check('the pages use the bundled window-tweaks icons',
    find(window, 'ssd-prefs-window-page')?.icon_name ===
        'window-tweaks-window-symbolic' &&
    find(window, 'ssd-prefs-csd-page')?.icon_name ===
        'window-tweaks-csd-symbolic' &&
    find(window, 'ssd-prefs-rules-page')?.icon_name ===
        'window-tweaks-applications-symbolic');

const chromeCard = find(window, 'ssd-prefs-chrome-mode');
check('the window has a chrome mode selector', chromeCard !== null);
const modeButton = mode => find(window, `ssd-prefs-mode-${mode}`);
check('the chrome mode shows the default',
    modeButton('always')?.active === true &&
    modeButton('border')?.active === false);
const chromeGroup = find(window, 'ssd-prefs-chrome-group');
check('the window has the chrome settings group', chromeGroup !== null);
const maximizedSchemaKey = settings.settings_schema
    .get_key('maximized-titlebar-mode');
const maximizedRange = maximizedSchemaKey.get_range();
const maximizedChoices = maximizedRange.get_child_value(1).get_variant()
    .recursiveUnpack();
check('the schema keeps the maximized titlebar setting',
    settings.settings_schema.has_key('maximized-titlebar-mode') &&
    maximizedSchemaKey.get_value_type().dup_string() === 's');
check('the schema defaults maximized titlebar to inherit',
    maximizedSchemaKey.get_default_value().unpack() === 'inherit');
check('the schema validates the inherit and sliding choices',
    maximizedRange.get_child_value(0).unpack() === 'enum' &&
    Array.isArray(maximizedChoices) && maximizedChoices.length === 2 &&
    maximizedChoices.includes('inherit') &&
    maximizedChoices.includes('sliding'));
const maximizedTitlebarMode = find(window,
    'ssd-prefs-maximized-titlebar-mode');
check('the window has a maximized titlebar selector',
    maximizedTitlebarMode !== null);
check('the maximized titlebar selector offers two choices',
    maximizedTitlebarMode?.model?.get_n_items?.() === 2 &&
    maximizedTitlebarMode.model.get_string(0) ===
        'Follow normal behavior' &&
    maximizedTitlebarMode.model.get_string(1) === 'Slide in on hover');
check('maximized titlebar mode defaults to inherit',
    maximizedTitlebarMode?.selected === 0 &&
    settings.get_string('maximized-titlebar-mode') === 'inherit' &&
    maximizedTitlebarMode?.subtitle ===
        'Keep the normal titlebar behavior when maximized or tiled');
maximizedTitlebarMode.selected = 1;
check('maximized titlebar mode can slide on hover',
    settings.get_string('maximized-titlebar-mode') === 'sliding' &&
    maximizedTitlebarMode?.subtitle ===
        'Overlay a hidden titlebar that slides in at the top edge on hover');
maximizedTitlebarMode.selected = 0;
check('maximized titlebar mode writes back inherit',
    settings.get_string('maximized-titlebar-mode') === 'inherit' &&
    maximizedTitlebarMode?.subtitle ===
        'Keep the normal titlebar behavior when maximized or tiled');
settings.set_string('maximized-titlebar-mode', 'sliding');
check('maximized titlebar mode follows the setting',
    maximizedTitlebarMode?.selected === 1 &&
    maximizedTitlebarMode?.subtitle ===
        'Overlay a hidden titlebar that slides in at the top edge on hover');
settings.set_string('maximized-titlebar-mode', 'inherit');
check('maximized titlebar mode follows the reset setting',
    maximizedTitlebarMode?.selected === 0 &&
    settings.get_string('maximized-titlebar-mode') === 'inherit');
const preview = find(window, 'ssd-prefs-preview');
check('the window has a chrome mode preview', preview !== null);
check('the preview starts with the current metrics',
    preview?.getMetrics?.().titlebarHeight === 37 &&
    preview?.getMetrics?.().radius === 15);
check('the preview starts on the default mode',
    preview?.getMode?.() === 'always');
modeButton('border').active = true;
check('changing the chrome mode writes the setting',
    settings.get_string('chrome-mode') === 'border');
check('the preview follows the chrome mode',
    preview?.getMode?.() === 'border');
check('the mode caption describes the selected mode',
    find(window, 'ssd-prefs-mode-caption')?.label === 'Compact titlebar' &&
    find(window, 'ssd-prefs-mode-description')?.label?.includes('Slim strip') === true);
modeButton('sliding').active = true;
check('the chrome mode offers the sliding titlebar',
    settings.get_string('chrome-mode') === 'sliding');
modeButton('capsule').active = true;
check('the chrome mode offers the hover capsule',
    settings.get_string('chrome-mode') === 'capsule');
check('the capsule description mentions the hover pills',
    find(window, 'ssd-prefs-mode-description')?.label?.includes('pills') === true);
modeButton('hover-transparent').active = true;
check('the chrome mode offers the hover transparent bar',
    settings.get_string('chrome-mode') === 'hover-transparent');
check('the transparent description mentions the transparent bar',
    find(window, 'ssd-prefs-mode-description')?.label?.includes('Transparent') === true);

// The mode preview must draw every mode, and differently: render each one to
// an offscreen surface and compare the pixels. The optional metrics have to
// change the drawing too, so the preview follows the height and radius rows.
let previewSequence = 0;

function renderPreview(mode, dark = false, metrics = {}) {
    const width = 320;
    const height = 160;
    const surface = new cairo.ImageSurface(cairo.Format.ARGB32, width,
        height);
    const cr = new cairo.Context(surface);
    drawChromePreview(cr, width, height, mode, dark, metrics);
    cr.$dispose?.();
    surface.flush();
    const path = GLib.build_filenamev([GLib.get_tmp_dir(),
        `ssd-prefs-preview-${mode}-${previewSequence++}.png`]);
    surface.writeToPNG(path);
    surface.finish();
    const pixbuf = GdkPixbuf.Pixbuf.new_from_file(path);
    GLib.unlink(path);
    return pixbuf;
}

function pixelAt(pixbuf, x, y) {
    const channels = pixbuf.get_n_channels();
    const stride = pixbuf.get_rowstride();
    const pixels = pixbuf.get_pixels();
    const offset = y * stride + x * channels;
    return {r: pixels[offset], g: pixels[offset + 1],
        b: pixels[offset + 2], a: channels === 4 ? pixels[offset + 3] : 255};
}

function checksum(pixbuf) {
    const pixels = pixbuf.get_pixels();
    let hash = 2166136261;
    for (let i = 0; i < pixels.length; i++) {
        hash ^= pixels[i];
        hash = Math.imul(hash, 16777619) >>> 0;
    }
    return `${pixels.length}:${hash}`;
}

const rendered = {};
let renderError = null;
for (const mode of ['always', 'border', 'sliding', 'capsule',
    'hover-transparent']) {
    try {
        rendered[mode] = renderPreview(mode);
    } catch (e) {
        renderError = `${mode}: ${e}`;
    }
}
check('every chrome mode preview renders', renderError === null,
    renderError ?? '');
check('the preview draws all five modes',
    Object.keys(rendered).length === 5);
const sums = new Set(Object.values(rendered).map(checksum));
check('the five chrome mode previews differ', sums.size === 5,
    `distinct=${sums.size}`);
const alwaysShot = rendered.always;
const borderShot = rendered.border;
check('the preview leaves the row background transparent',
    alwaysShot ? pixelAt(alwaysShot, 0, 0).a === 0 : false);
check('the preview shows a window', alwaysShot
    ? pixelAt(alwaysShot, 160, 90).a === 255
    : false);
check('the always preview draws a titlebar strip', alwaysShot && borderShot
    ? pixelAt(alwaysShot, 140, 45).r > pixelAt(borderShot, 140, 45).r
    : false);
check('the border preview draws the slim three-dot titlebar', borderShot
    ? pixelAt(borderShot, 160, 32).r < 120 &&
        pixelAt(borderShot, 160, 45).r > 200
    : false);
const darkAlwaysShot = renderPreview('always', true);
check('the light preview uses a light window', alwaysShot && darkAlwaysShot
    ? pixelAt(alwaysShot, 160, 90).r > 200 &&
        pixelAt(darkAlwaysShot, 160, 90).r < 100
    : false);
check('the preview follows the light and dark colour schemes',
    checksum(alwaysShot) !== checksum(darkAlwaysShot));
const lowMetrics = renderPreview('always', false,
    {titlebarHeight: 24, radius: 2});
const highMetrics = renderPreview('always', false,
    {titlebarHeight: 64, radius: 28});
check('the preview drawing follows the height and radius',
    checksum(lowMetrics) !== checksum(highMetrics));

function renderCsd(options = {}) {
    const surface = new cairo.ImageSurface(cairo.Format.ARGB32, 320, 190);
    const cr = new cairo.Context(surface);
    drawCsdPreview(cr, 320, 190, options);
    cr.$dispose?.();
    surface.flush();
    const path = GLib.build_filenamev([GLib.get_tmp_dir(),
        `ssd-prefs-csd-${previewSequence++}.png`]);
    surface.writeToPNG(path);
    surface.finish();
    const pixbuf = GdkPixbuf.Pixbuf.new_from_file(path);
    GLib.unlink(path);
    return pixbuf;
}
const csdRounded = renderCsd({radius: 15, shadow: true, enabled: true});
const csdSquare = renderCsd({radius: 15, shadow: true, enabled: false});
const csdNoShadow = renderCsd({radius: 15, shadow: false, enabled: true});
const csdDark = renderCsd({radius: 15, shadow: true, enabled: true,
    dark: true});
check('the CSD preview draws every option state',
    checksum(csdRounded) !== checksum(csdSquare) &&
    checksum(csdRounded) !== checksum(csdNoShadow));
check('the CSD preview follows the light and dark colour schemes',
    checksum(csdRounded) !== checksum(csdDark));

const height = find(window, 'ssd-prefs-titlebar-height');
const heightDetail = find(window, 'ssd-prefs-titlebar-height-detail');
const heightScale = find(window, 'ssd-prefs-titlebar-height-scale');
check('the window has a titlebar height switch', height !== null);
check('the titlebar height inherits the theme by default',
    height?.active === true && heightDetail?.visible === false);
height.active = false;
check('turning off inheritance expands the height slider',
    heightDetail?.visible === true &&
    settings.get_user_value('titlebar-height') !== null);
heightScale.set_value(44);
check('changing the titlebar height writes the setting',
    settings.get_int('titlebar-height') === 44);
check('the preview follows the titlebar height',
    preview?.getMetrics?.().titlebarHeight === 44);
height.active = true;
check('turning inheritance back on resets the height',
    settings.get_user_value('titlebar-height') === null &&
    heightDetail?.visible === false);
check('the preview returns to the theme titlebar height',
    preview?.getMetrics?.().titlebarHeight === 37);

const radius = find(window, 'ssd-prefs-corner-radius');
const radiusDetail = find(window, 'ssd-prefs-corner-radius-detail');
const radiusScale = find(window, 'ssd-prefs-corner-radius-scale');
check('the window has a corner radius switch', radius !== null);
check('the corner radius inherits the system radius by default',
    radius?.active === true && radiusDetail?.visible === false);
radius.active = false;
check('turning off inheritance expands the radius slider',
    radiusDetail?.visible === true &&
    settings.get_user_value('corner-radius') !== null);
radiusScale.set_value(4);
check('changing the corner radius sets a user value',
    settings.get_int('corner-radius') === 4);
check('the preview follows the corner radius',
    preview?.getMetrics?.().radius === 4);
radius.active = true;
check('turning inheritance back on drops the radius override',
    settings.get_user_value('corner-radius') === null &&
    radiusDetail?.visible === false);
check('the preview returns to the system radius',
    preview?.getMetrics?.().radius === 15);

const shapeRow = find(window, 'ssd-prefs-corner-shape');
check('the window has a corner shape selector', shapeRow !== null);
check('the corner shape starts on round', shapeRow?.selected === 0 &&
    settings.get_string('corner-shape') === 'round');
check('the round corner shape has its own description',
    shapeRow?.subtitle === 'Circular arcs that follow the corner radius');
const squirclePreview = renderPreview('always', false,
    {titlebarHeight: 37, radius: 15, cornerStyle: 'squircle'});
check('the preview draws the squircle shape differently',
    checksum(squirclePreview) !== checksum(alwaysShot));
shapeRow.selected = 1;
check('choosing squircle writes the setting',
    settings.get_string('corner-shape') === 'squircle');
check('the squircle corner shape has its own description',
    shapeRow?.subtitle === 'Uses an n=4 superellipse');
check('the preview follows the corner shape',
    preview?.getMetrics?.().cornerStyle === 'squircle');
check('the CSD preview follows the corner shape',
    find(window, 'ssd-prefs-csd-preview')?.getOptions?.()
        .cornerStyle === 'squircle');
const squircleCsd = renderCsd({radius: 15, shadow: true, enabled: true,
    cornerStyle: 'squircle'});
check('the CSD preview draws the squircle shape differently',
    checksum(squircleCsd) !== checksum(csdRounded));
const continuousPreview = renderPreview('always', false,
    {titlebarHeight: 37, radius: 15, cornerStyle: 'continuous'});
check('the preview draws the continuous shape differently',
    checksum(continuousPreview) !== checksum(alwaysShot) &&
    checksum(continuousPreview) !== checksum(squirclePreview));
check('the continuous preview fills the bottom-right corner',
    pixelAt(continuousPreview, 291, 123).r >= 245 &&
    pixelAt(continuousPreview, 291, 123).g >= 245 &&
    pixelAt(continuousPreview, 29, 123).r >= 245);
shapeRow.selected = 2;
check('choosing continuous writes the setting',
    settings.get_string('corner-shape') === 'continuous');
check('the continuous corner shape has its own description',
    shapeRow?.subtitle ===
        'Smooth superellipse approximating macOS continuous corners');
check('the preview follows the continuous corner shape',
    preview?.getMetrics?.().cornerStyle === 'continuous');
check('the CSD preview follows the continuous corner shape',
    find(window, 'ssd-prefs-csd-preview')?.getOptions?.()
        .cornerStyle === 'continuous');
const continuousCsd = renderCsd({radius: 15, shadow: true, enabled: true,
    cornerStyle: 'continuous'});
check('the CSD preview draws the continuous shape differently',
    checksum(continuousCsd) !== checksum(csdRounded) &&
    checksum(continuousCsd) !== checksum(squircleCsd));
check('the CSD continuous preview fills the bottom-right corner',
    pixelAt(continuousCsd, 277, 159).r >= 245 &&
    pixelAt(continuousCsd, 277, 159).g >= 245 &&
    pixelAt(continuousCsd, 43, 159).r >= 245);
shapeRow.selected = 0;
check('switching back to round writes the setting',
    settings.get_string('corner-shape') === 'round');
check('switching back to round restores its description',
    shapeRow?.subtitle === 'Circular arcs that follow the corner radius');

const showIcon = find(window, 'ssd-prefs-show-icon');
check('the icon switch mirrors the setting', showIcon?.active === true);
check('the preview starts with the titlebar icon and title',
    preview?.getContent?.().showIcon === true &&
    preview?.getContent?.().showTitle === true);
showIcon.active = false;
check('turning the icon off writes the setting',
    settings.get_boolean('show-icon') === false &&
    preview?.getContent?.().showIcon === false);
showIcon.active = true;
check('turning the icon back on writes the setting',
    settings.get_boolean('show-icon') === true);

const showTitle = find(window, 'ssd-prefs-show-title');
check('the title switch mirrors the setting', showTitle?.active === true);
showTitle.active = false;
check('turning the title off writes the setting',
    settings.get_boolean('show-title') === false &&
    preview?.getContent?.().showTitle === false);
showTitle.active = true;

const csdPreview = find(window, 'ssd-prefs-csd-preview');
const roundCsd = find(window, 'ssd-prefs-round-csd');
check('the window has a CSD rounding switch', roundCsd !== null);
check('the CSD rounding switch mirrors the setting',
    roundCsd?.active === true);
check('the CSD preview follows the CSD switch',
    csdPreview?.getOptions?.().enabled === true);
roundCsd.active = false;
check('turning CSD rounding off writes the setting',
    settings.get_boolean('round-csd-windows') === false);
check('the CSD preview turns square when rounding is off',
    csdPreview?.getOptions?.().enabled === false);
roundCsd.active = true;
check('turning CSD rounding back on writes the setting',
    settings.get_boolean('round-csd-windows') === true);

const csdShadow = find(window, 'ssd-prefs-csd-theme-shadow');
check('the CSD shadow switch mirrors the setting',
    csdShadow?.active === true);
csdShadow.active = false;
check('turning the CSD theme shadow off writes the setting',
    settings.get_boolean('csd-theme-shadow') === false &&
    csdPreview?.getOptions?.().shadow === false);
csdShadow.active = true;
check('turning the CSD theme shadow back on writes the setting',
    settings.get_boolean('csd-theme-shadow') === true);

const csdRadius = find(window, 'ssd-prefs-csd-corner-radius');
const csdRadiusDetail = find(window, 'ssd-prefs-csd-corner-radius-detail');
const csdRadiusScale = find(window, 'ssd-prefs-csd-corner-radius-scale');
check('the CSD corner radius follows the window radius by default',
    csdRadius?.active === true && csdRadiusDetail?.visible === false);
csdRadius.active = false;
check('turning off CSD radius inheritance expands its slider',
    csdRadiusDetail?.visible === true &&
    settings.get_user_value('csd-corner-radius') !== null);
csdRadiusScale.set_value(22);
check('changing the CSD corner radius writes the setting',
    settings.get_int('csd-corner-radius') === 22 &&
    csdPreview?.getOptions?.().radius === 22);
csdRadius.active = true;
check('turning CSD radius inheritance back on resets it',
    settings.get_user_value('csd-corner-radius') === null &&
    csdPreview?.getOptions?.().radius === 15);

const routeLaunches = find(window, 'ssd-prefs-route-launches');
check('the window has a launch routing switch', routeLaunches !== null);
check('the launch routing switch mirrors the setting',
    routeLaunches?.active === true);
routeLaunches.active = false;
check('turning launch routing off writes the setting',
    settings.get_boolean('route-launches') === false);
routeLaunches.active = true;
check('turning launch routing back on writes the setting',
    settings.get_boolean('route-launches') === true);

const autoHide = find(window, 'ssd-prefs-hover-transparent-auto-hide');
check('the window has a transparent auto-hide switch', autoHide !== null);
check('the transparent auto-hide switch mirrors the setting',
    autoHide?.active === true &&
    settings.get_boolean('hover-transparent-auto-hide') === true);
autoHide.active = false;
check('turning transparent auto-hide off writes the setting',
    settings.get_boolean('hover-transparent-auto-hide') === false);
autoHide.active = true;
check('turning transparent auto-hide back on writes the setting',
    settings.get_boolean('hover-transparent-auto-hide') === true);

const steamGames = find(window, 'ssd-prefs-steam-games');
check('the window has a Steam games built-in rule switch',
    steamGames !== null);
check('the Steam games built-in rule is on by default',
    steamGames?.active === true &&
    settings.get_boolean('steam-games') === true);
steamGames.active = false;
check('turning the Steam games built-in rule off writes the setting',
    settings.get_boolean('steam-games') === false);
steamGames.active = true;
check('turning the Steam games built-in rule back on writes the setting',
    settings.get_boolean('steam-games') === true);

const x11Decorations = find(window, 'ssd-prefs-x11-decorations');
check('the window has an X11 decorations switch',
    x11Decorations !== null);
check('X11 decorations are on by default',
    x11Decorations?.active === true &&
    settings.get_boolean('x11-decorations') === true);
x11Decorations.active = false;
check('turning X11 decorations off writes the setting',
    settings.get_boolean('x11-decorations') === false);
x11Decorations.active = true;
check('turning X11 decorations back on writes the setting',
    settings.get_boolean('x11-decorations') === true);

const autoColors = find(window, 'ssd-prefs-auto-colors');
check('the window has a colour sampling switch', autoColors !== null);
check('the colour sampling switch mirrors the setting',
    autoColors?.active === false);
autoColors.active = true;
check('turning colour sampling on writes the setting',
    settings.get_boolean('auto-colors') === true);

const debugLogging = find(window, 'ssd-prefs-debug-logging');
check('the window has a debug logging switch', debugLogging !== null);
check('debug logging is off by default',
    debugLogging?.active === false &&
    settings.get_boolean('debug-logging') === false);
debugLogging.active = true;
check('turning debug logging on writes the setting',
    settings.get_boolean('debug-logging') === true &&
    debugLogging.active === true);
settings.set_boolean('debug-logging', false);
check('the debug logging switch follows the setting',
    debugLogging.active === false);

const resample = find(window, 'ssd-prefs-resample');
check('the window offers a colour refresh', resample !== null);
check('the colour refresh needs sampling on', resample?.sensitive === true);
const token = settings.get_int('resample-colors');
resample.emit('clicked');
check('refreshing the colours bumps the token',
    settings.get_int('resample-colors') === token + 1);
autoColors.active = false;
check('the colour refresh follows the sampling switch',
    resample?.sensitive === false);

let rows = findAll(window, 'ssd-prefs-rule');
check('a saved rule appears in the editor', rows.length === 1);
let chrome = findAll(window, 'ssd-prefs-rule-chrome');
check('the saved rule keeps its chrome choice', chrome[0]?.selected === 1);
chrome[0].selected = 3;
check('a rule can choose the compact border',
    readRules()[0]?.chrome === 'border');
chrome[0].selected = 5;
check('a rule can choose the hover capsule',
    readRules()[0]?.chrome === 'capsule');
chrome[0].selected = 6;
check('a rule can choose the hover transparent bar',
    readRules()[0]?.chrome === 'hover-transparent');
chrome[0].selected = 0;
check('changing the chrome updates the stored rule',
    readRules()[0]?.chrome === 'full');

let colors = findAll(window, 'ssd-prefs-rule-colors');
check('the saved rule keeps its colour choice', colors[0]?.selected === 1);
check('a theme-colour rule parses as a sampling opt-out',
    readRules()[0]?.colors === false);
colors[0].selected = 0;
check('changing the colour choice samples the rule again',
    readRules()[0]?.colors === true);
colors[0].selected = 1;
check('changing the colour choice back opts the rule out',
    readRules()[0]?.colors === false);

let autoHideChoices = findAll(window, 'ssd-prefs-rule-auto-hide');
check('the saved rule uses the default auto-hide',
    autoHideChoices[0]?.selected === 0 &&
    readRules()[0]?.autoHide === null);
autoHideChoices[0].selected = 1;
check('a rule can force transparent auto-hide on',
    readRules()[0]?.autoHide === true);
autoHideChoices[0].selected = 2;
check('a rule can force transparent auto-hide off',
    readRules()[0]?.autoHide === false);
autoHideChoices[0].selected = 0;
check('returning to default omits the rule auto-hide field',
    readRules()[0]?.autoHide === null &&
    !Object.hasOwn(JSON.parse(settings.get_string('app-rules'))[0],
        'autoHide'));

rows[0].text = '*Bar*';
rows[0].emit('changed');
check('editing the application id updates the stored rule',
    readRules()[0]?.glob === '*Bar*');

const addRule = find(window, 'ssd-prefs-add-rule');
check('the window offers an add-rule row', addRule !== null);
addRule.emit('activated');
check('adding a rule stores one more rule', readRules().length === 2);
check('a new rule samples colours by default', readRules()[1]?.colors === true);
rows = findAll(window, 'ssd-prefs-rule');
check('the editor shows both rules', rows.length === 2);
colors = findAll(window, 'ssd-prefs-rule-colors');
check('every rule has a colour choice', colors.length === 2);
check('a new rule shows the sampled choice', colors[1]?.selected === 0);
autoHideChoices = findAll(window, 'ssd-prefs-rule-auto-hide');
check('every rule has an auto-hide choice', autoHideChoices.length === 2);
check('a new rule follows the default auto-hide',
    autoHideChoices[1]?.selected === 0);

const removeRule = findAll(window, 'ssd-prefs-remove-rule');
check('every rule has a remove button', removeRule.length === 2);
removeRule[1].emit('clicked');
check('removing a rule stores one fewer rule', readRules().length === 1);

// The open-window picker reads the list the extension publishes next to its
// readiness marker.
const listPath = windowListFile();
Gio.File.new_for_path(listPath).replace_contents(
    `${JSON.stringify([
        {title: 'Pick One', app_id: 'org.example.One.desktop',
            wm_class: 'SsdPickOne', wm_class_instance: 'ssdpickone',
            decorated: true},
        {title: 'Pick Two', app_id: 'org.example.Two.desktop',
            wm_class: 'SsdPickTwo', wm_class_instance: 'ssdpicktwo',
            decorated: false},
    ])}\n`, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
const picker = find(window, 'ssd-prefs-pick-window');
check('the window offers an open-window picker', picker !== null);
picker.expanded = true;
const picks = findAll(window, 'ssd-prefs-pick-entry');
check('the picker lists the open applications', picks.length === 2,
    `entries=${picks.length}`);
picks[1]?.emit('activated');
const picked = readRules().find(rule => rule.glob === 'SsdPickTwo');
check('picking an open window adds a rule for its class',
    Boolean(picked), JSON.stringify(readRules()));
check('a picked rule follows the default mode',
    picked?.chrome === 'full');
check('a stale window list is ignored',
    readWindowList(listPath, GLib.get_real_time() / 1_000_000 + 91)
        .length === 0);
Gio.File.new_for_path(listPath).replace_contents('not json\n', null, false,
    Gio.FileCreateFlags.REPLACE_DESTINATION, null);
check('a malformed window list is ignored',
    readWindowList(listPath).length === 0);
try {
    Gio.File.new_for_path(listPath).delete(null);
} catch (_e) {
    // already gone
}

settings.set_string('app-rules', '[]');
for (const key of RESET_KEYS)
    settings.reset(key);
GLib.unlink(keyfile);

if (failures > 0) {
    print(`failures: ${failures}`);
    imports.system.exit(1);
}
