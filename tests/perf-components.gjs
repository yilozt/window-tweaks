#!/usr/bin/env -S gjs -m
// Component microbenchmarks for the window-tweaks stylesheet cascade.
//
// Reads the extension directory from SSD_PERF_EXT_DIR and a libadwaita
// stylesheet from SSD_PERF_ADW_CSS, then prints one JSON object with
// millisecond timings. It only measures pure JS code so it runs outside the
// Shell; end-to-end polling/CPU is covered by perf-check.sh.

import GLib from 'gi://GLib';

const extDir = GLib.getenv('SSD_PERF_EXT_DIR');
const cssPath = GLib.getenv('SSD_PERF_ADW_CSS');
if (!extDir || !cssPath) {
    printerr('SSD_PERF_EXT_DIR and SSD_PERF_ADW_CSS are required');
    imports.system.exit(2);
}

const [ok, bytes] = GLib.file_get_contents(cssPath);
if (!ok) {
    printerr(`cannot read ${cssPath}`);
    imports.system.exit(2);
}
const baseCss = new TextDecoder().decode(bytes);
// Older perf baseline revisions kept the stylesheet parser in userStyle.js;
// keep the component benchmark runnable against both revisions.
const stylePath = GLib.file_test(`${extDir}/lib/style/chromeStyle.js`,
    GLib.FileTest.EXISTS)
    ? `${extDir}/lib/style/chromeStyle.js`
    : `${extDir}/lib/userStyle.js`;
const {computeChromeStyle} = await import(`file://${stylePath}`);

const CONTROL_NAMES = ['close', 'minimize', 'maximize'];
const VARIANTS = ['normal', 'maximized'];
const STATES = ['normal', 'hover', 'active', 'backdrop', 'backdropHover',
    'backdropActive'];

function msSince(start) {
    return (GLib.get_monotonic_time() - start) / 1000;
}

function average(values) {
    return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function touchAllControls(style) {
    let count = 0;
    for (const name of CONTROL_NAMES) {
        const control = style.controls[name];
        if (!control)
            continue;
        for (const variant of VARIANTS) {
            for (const state of STATES) {
                for (const side of ['start', 'end']) {
                    const value = control.sides[side]?.[variant]?.[state];
                    if (value)
                        count++;
                }
                if (control[variant]?.[state])
                    count++;
            }
        }
    }
    return count;
}

function touchStartupControls(style) {
    // What the first Stylist pass reads: the normal and backdrop art of the
    // three controls on both decoration sides.
    let count = 0;
    for (const name of CONTROL_NAMES) {
        const control = style.controls[name];
        if (!control)
            continue;
        for (const side of ['start', 'end']) {
            for (const state of ['normal', 'backdrop']) {
                const value = control.sides[side]?.normal?.[state];
                if (value)
                    count++;
            }
        }
    }
    return count;
}

let start = GLib.get_monotonic_time();
const light = computeChromeStyle({baseCss, scheme: 'light'});
const coldLight = msSince(start);

start = GLib.get_monotonic_time();
const startupTouched = touchStartupControls(light);
const touchStartup = msSince(start);

start = GLib.get_monotonic_time();
const touched = touchAllControls(light);
const touchLight = msSince(start);

const warmLightRuns = [];
for (let i = 0; i < 5; i++) {
    start = GLib.get_monotonic_time();
    computeChromeStyle({baseCss, scheme: 'light'});
    warmLightRuns.push(msSince(start));
}

start = GLib.get_monotonic_time();
const dark = computeChromeStyle({baseCss, scheme: 'dark'});
const coldDark = msSince(start);

const warmDarkRuns = [];
for (let i = 0; i < 5; i++) {
    start = GLib.get_monotonic_time();
    computeChromeStyle({baseCss, scheme: 'dark'});
    warmDarkRuns.push(msSince(start));
}

// Also measure the full control touch on a fresh light style after the base
// sheet is cached (the common second-frame path).
start = GLib.get_monotonic_time();
const light2 = computeChromeStyle({baseCss, scheme: 'light'});
touchAllControls(light2);
const warmLightWithControls = msSince(start);

print(JSON.stringify({
    css_bytes: baseCss.length,
    cold_light_compute_ms: Number(coldLight.toFixed(3)),
    cold_light_startup_controls_ms: Number(touchStartup.toFixed(3)),
    cold_light_startup_total_ms:
        Number((coldLight + touchStartup).toFixed(3)),
    cold_light_all_controls_ms: Number(touchLight.toFixed(3)),
    cold_light_all_total_ms: Number((coldLight + touchLight).toFixed(3)),
    warm_light_compute_ms: Number(average(warmLightRuns).toFixed(3)),
    warm_light_with_controls_ms: Number(warmLightWithControls.toFixed(3)),
    cold_dark_compute_ms: Number(coldDark.toFixed(3)),
    warm_dark_compute_ms: Number(average(warmDarkRuns).toFixed(3)),
    startup_control_states_touched: startupTouched,
    control_states_touched: touched,
    dark_radius: dark?.radius ?? null,
}));
