// Set the headless test monitor to a fractional scale through Mutter's
// DisplayConfig API. Prints the scale that was applied.
//
//   gjs -m set-monitor-scale.gjs 1.25
//   gjs -m set-monitor-scale.gjs          # pick the first scale above 1

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const bus = Gio.bus_get_sync(Gio.BusType.SESSION, null);
const iface = 'org.gnome.Mutter.DisplayConfig';
const path = '/org/gnome/Mutter/DisplayConfig';
const call = (method, params = null) => bus.call_sync(iface, path, iface,
    method, params, null, Gio.DBusCallFlags.NONE, -1, null);

const state = call('GetCurrentState').deepUnpack();
const monitor = state[1][0];
const connector = monitor[0][0];
const modes = monitor[1];
const preferred = modes.find(mode => mode[6]['is-preferred']) ?? modes[0];
const modeId = preferred[0];
const supported = preferred[5];
const requested = ARGV[0] ? Number(ARGV[0]) : null;
const scale = requested !== null && supported.includes(requested)
    ? requested
    : (supported.find(value => value > 1) ?? 1);

const logical = state[2].map(entry => [
    entry[0], entry[1], scale, entry[3], entry[4],
    [[connector, modeId, {}]], {},
]);
call('ApplyMonitorsConfig', new GLib.Variant(
    '(uua(iiduba(ssa{sv}))a{sv})', [state[0], 1, logical, {}]));

print(scale);
