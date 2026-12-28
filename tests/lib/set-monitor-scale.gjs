// Set the headless test monitors to fractional scales through Mutter's
// DisplayConfig API. Prints the scales that were applied.
//
//   gjs -m tests/lib/set-monitor-scale.gjs 1.25     # every monitor
//   gjs -m tests/lib/set-monitor-scale.gjs 1,1.25   # per monitor

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const bus = Gio.bus_get_sync(Gio.BusType.SESSION, null);
const iface = 'org.gnome.Mutter.DisplayConfig';
const path = '/org/gnome/Mutter/DisplayConfig';
const call = (method, params = null) => bus.call_sync(iface, path, iface,
    method, params, null, Gio.DBusCallFlags.NONE, -1, null);

const state = call('GetCurrentState').deepUnpack();
const requested = (ARGV[0] ?? '')
    .split(',')
    .map(value => Number(value.trim()))
    .filter(value => value > 0);

let x = 0;
const applied = [];
const logical = state[1].map((monitor, index) => {
    const connector = monitor[0][0];
    const modes = monitor[1];
    const preferred = modes.find(mode => mode[6]['is-preferred']) ?? modes[0];
    const supported = preferred[5];
    const wanted = requested[index] ?? requested[0] ?? 1;
    // Keep integer scales out of a fractional request: a mode that only
    // advertises 1/2/3 would otherwise silently run the "fractional" test at
    // 2x and still satisfy the width assertion. An explicit integer request
    // keeps its exact scale when the mode supports it.
    const fractional = wanted > 1 && wanted % 1 !== 0;
    const choices = fractional
        ? supported.filter(value => value > 1 && value % 1 !== 0)
        : (supported.includes(wanted) ? [wanted] : supported);
    if (choices.length === 0) {
        throw new Error(`monitor ${connector} has no fractional scales; ` +
            'Mutter 46-49 need scale-monitor-framebuffer before starting ' +
            'Shell');
    }
    // Not every fractional scale is available on the mode; take the closest
    // supported value rather than silently accepting an integer-scale test.
    const scale = choices.reduce((best, value) =>
            Math.abs(value - wanted) < Math.abs(best - wanted) ? value : best,
        choices[0]);
    const width = Math.round(preferred[1] / scale);
    const entry = [x, 0, scale, 0, index === 0,
        [[connector, preferred[0], {}]], {}];
    x += width;
    applied.push(scale);
    return entry;
});

call('ApplyMonitorsConfig', new GLib.Variant(
    '(uua(iiduba(ssa{sv}))a{sv})', [state[0], 1, logical, {}]));

print(applied.join(','));
