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

import {buildPreferencesWindow, conflictingExtensions,
    drawChromePreview, parseAppRules, ROUNDED_CORNERS_UUID, SCHEMA_ID}
    from '../extension/lib/prefsWindow.js';
import {readyFile, readWindowList, shellReadyAt, windowListFile}
    from '../extension/lib/sessionStatus.js';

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

const settings = new Gio.Settings({schema_id: SCHEMA_ID});
for (const key of ['chrome-mode', 'titlebar-height', 'corner-radius',
    'show-title', 'auto-colors', 'resample-colors', 'route-launches'])
    settings.reset(key);
settings.set_string('app-rules',
    '[{"glob":"*Foo*","chrome":"none","colors":false}]');

const readRules = () => parseAppRules(settings.get_string('app-rules'));

const window = new Adw.PreferencesWindow();
buildPreferencesWindow(window, settings);

const status = find(window, 'ssd-prefs-shell-status');
check('the status row reports the running shell frame',
    status?.subtitle?.includes('Answering') === true);
check('a missing runtime directory is not ready',
    shellReadyAt('/nonexistent/ssd-frame-shell-ready') === false);
check('a marker older than the proxy budget is not ready',
    shellReadyAt(readyFile(),
        GLib.get_real_time() / 1_000_000 + 91) === false);
check('a loaded Rounded Window Corners is reported',
    conflictingExtensions(['a', ROUNDED_CORNERS_UUID]).length === 1);
check('other extensions are not reported',
    conflictingExtensions(['a', 'b']).length === 0);
check('the compatibility group exists',
    find(window, 'ssd-prefs-compat-group') !== null);

const chromeMode = find(window, 'ssd-prefs-chrome-mode');
check('the window has a chrome mode row', chromeMode !== null);
check('the chrome mode shows the default', chromeMode?.selected === 0);
const chromeGroup = find(window, 'ssd-prefs-chrome-group');
check('the window has the chrome settings group', chromeGroup !== null);
const preview = find(window, 'ssd-prefs-preview');
check('the window has a chrome mode preview', preview !== null);
check('the preview starts with the current metrics',
    preview?.getMetrics?.().titlebarHeight === 37 &&
    preview?.getMetrics?.().radius === 15);
check('the preview starts on the default mode',
    preview?.getMode?.() === 'always');
chromeMode.selected = 1;
check('changing the chrome mode writes the setting',
    settings.get_string('chrome-mode') === 'border');
check('the preview follows the chrome mode',
    preview?.getMode?.() === 'border');
check('the group description explains the selected mode',
    chromeGroup?.description?.includes('slim titlebar strip') === true);
chromeMode.selected = 2;
check('the chrome mode offers the sliding titlebar',
    settings.get_string('chrome-mode') === 'sliding');
chromeMode.selected = 3;
check('the chrome mode offers the hover capsule',
    settings.get_string('chrome-mode') === 'capsule');
check('the capsule description mentions the hover pill',
    chromeGroup?.description?.includes('pill') === true);
chromeMode.selected = 4;
check('the chrome mode offers the hover transparent bar',
    settings.get_string('chrome-mode') === 'hover-transparent');
check('the transparent description mentions the transparent bar',
    chromeGroup?.description?.includes('transparent') === true);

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
    alwaysShot ? pixelAt(alwaysShot, 2, 2).a === 0 : false);
check('the preview shows a window', alwaysShot
    ? pixelAt(alwaysShot, 160, 90).a === 255
    : false);
check('the always preview draws a titlebar strip', alwaysShot && borderShot
    ? pixelAt(alwaysShot, 160, 40).r < pixelAt(borderShot, 160, 40).r
    : false);
check('the border preview draws the slim three-dot titlebar', borderShot
    ? pixelAt(borderShot, 160, 24).r < 120
    : false);
const lowMetrics = renderPreview('always', false,
    {titlebarHeight: 24, radius: 2});
const highMetrics = renderPreview('always', false,
    {titlebarHeight: 64, radius: 28});
check('the preview drawing follows the height and radius',
    checksum(lowMetrics) !== checksum(highMetrics));

const height = find(window, 'ssd-prefs-titlebar-height');
check('the window has a titlebar height row', height !== null);
check('the titlebar height shows the schema default', height?.value === 37);
height.value = 44;
check('changing the titlebar height writes the setting',
    settings.get_int('titlebar-height') === 44);
check('the preview follows the titlebar height',
    preview?.getMetrics?.().titlebarHeight === 44);

const radius = find(window, 'ssd-prefs-corner-radius');
check('the window has a corner radius row', radius !== null);
check('the corner radius shows the schema default', radius?.value === 15);
radius.value = 4;
check('changing the corner radius sets a user value',
    settings.get_int('corner-radius') === 4);
check('the preview follows the corner radius',
    preview?.getMetrics?.().radius === 4);

const resetRadius = find(window, 'ssd-prefs-reset-radius');
check('the window offers a system radius reset', resetRadius !== null);
resetRadius.emit('clicked');
check('the reset drops the corner radius override',
    settings.get_user_value('corner-radius') === null);
check('the preview returns to the system radius',
    preview?.getMetrics?.().radius === 15);

const showTitle = find(window, 'ssd-prefs-show-title');
check('the title switch mirrors the setting', showTitle?.active === true);
showTitle.active = false;
check('turning the title off writes the setting',
    settings.get_boolean('show-title') === false);

const roundCsd = find(window, 'ssd-prefs-round-csd');
check('the window has a CSD rounding switch', roundCsd !== null);
check('the CSD rounding switch mirrors the setting',
    roundCsd?.active === true);
roundCsd.active = false;
check('turning CSD rounding off writes the setting',
    settings.get_boolean('round-csd-windows') === false);
roundCsd.active = true;
check('turning CSD rounding back on writes the setting',
    settings.get_boolean('round-csd-windows') === true);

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

const autoColors = find(window, 'ssd-prefs-auto-colors');
check('the window has a colour sampling switch', autoColors !== null);
check('the colour sampling switch mirrors the setting',
    autoColors?.active === false);
autoColors.active = true;
check('turning colour sampling on writes the setting',
    settings.get_boolean('auto-colors') === true);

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
for (const key of ['chrome-mode', 'titlebar-height', 'corner-radius',
    'show-title', 'auto-colors', 'resample-colors', 'route-launches'])
    settings.reset(key);

if (failures > 0) {
    print(`failures: ${failures}`);
    imports.system.exit(1);
}
