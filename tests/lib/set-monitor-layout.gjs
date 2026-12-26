// Apply the headless test monitors through Mutter's DisplayConfig API, keeping
// only the requested monitor indexes. Used by the hotplug test: keeping one
// monitor simulates an unplug, keeping both again simulates the re-plug.
//
//   gjs -m tests/lib/set-monitor-layout.gjs 0     # one monitor
//   gjs -m tests/lib/set-monitor-layout.gjs 0,1   # both, left to right
//
// Prints the applied connector list.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const bus = Gio.bus_get_sync(Gio.BusType.SESSION, null);
const iface = 'org.gnome.Mutter.DisplayConfig';
const path = '/org/gnome/Mutter/DisplayConfig';
const call = (method, params = null) => bus.call_sync(iface, path, iface,
    method, params, null, Gio.DBusCallFlags.NONE, -1, null);

const keep = (ARGV[0] ?? '0')
    .split(',')
    .map(value => Number(value.trim()))
    .filter(value => Number.isInteger(value) && value >= 0);
if (keep.length === 0) {
    printerr('usage: tests/lib/set-monitor-layout.gjs <index>[,<index>...]');
    imports.system.exit(2);
}

const state = call('GetCurrentState').deepUnpack();
let x = 0;
const applied = [];
const logical = [];
for (const index of keep) {
    const monitor = state[1][index];
    if (!monitor) {
        printerr(`no monitor at index ${index}`);
        imports.system.exit(1);
    }
    const connector = monitor[0][0];
    const modes = monitor[1];
    const preferred = modes.find(mode => mode[6]['is-preferred']) ?? modes[0];
    if (!preferred) {
        printerr(`monitor ${connector} has no mode`);
        imports.system.exit(1);
    }
    const scale = 1;
    const width = Math.round(preferred[1] / scale);
    logical.push([x, 0, scale, 0, logical.length === 0,
        [[connector, preferred[0], {}]], {}]);
    x += width;
    applied.push(connector);
}

call('ApplyMonitorsConfig', new GLib.Variant(
    '(uua(iiduba(ssa{sv}))a{sv})', [state[0], 1, logical, {}]));

print(applied.join(','));
