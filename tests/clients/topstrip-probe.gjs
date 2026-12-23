// GTK4 top-strip input probe for the frame tests.
//
// The client draws a 64 px clickable strip along the very top of its client
// area and appends one line per button press that reaches it. A private-shell
// test clicks the top of a maximized window: a `press` line means the client
// received the event, no line means the frame swallowed the press.
//
// Environment:
//   TOPSTRIP_PROBE_LOG  file to append press/click lines to
//   TOPSTRIP_BEGIN_MOVE 1 makes a left press in the strip start a compositor
//                       move (GdkToplevel.begin_move), so a test can drive
//                       Mutter's native edge tiling with pointer motion.
//
// Run: gjs -m tests/clients/topstrip-probe.gjs

import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';

const LOG_PATH = GLib.getenv('TOPSTRIP_PROBE_LOG');
let logStream = null;

function log(message) {
    if (!LOG_PATH)
        return;
    try {
        if (!logStream) {
            logStream = Gio.File.new_for_path(LOG_PATH)
                .append_to(Gio.FileCreateFlags.NONE, null);
        }
        logStream.write_all(`${message}\n`, null);
        logStream.flush(null);
    } catch (e) {
        logError(e);
    }
}

const CSS = `
window { background: #24303c; }
.topstrip { background: #3a2b45; }
.topstrip button { color: #ffffff; }
.status { color: #e8e8e8; padding: 10px; }
.hint { color: #9aa4b2; padding: 4px 10px; }
`;

const app = new Gtk.Application({
    application_id: 'org.example.SsdTopStripProbe',
    flags: Gio.ApplicationFlags.NON_UNIQUE,
});

app.connect('activate', () => {
    const provider = new Gtk.CssProvider();
    provider.load_from_string(CSS);
    // GTK_STYLE_PROVIDER_PRIORITY_APPLICATION is a C macro, not introspected.
    Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(),
        provider, 600);

    const win = new Gtk.ApplicationWindow({
        application: app,
        title: 'probe-topstrip',
        default_width: 640,
        default_height: 420,
    });

    const root = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 0,
    });
    win.set_child(root);

    // Taller than the 37 px frame strip the test configures, so a click at
    // +50 stays on the client when +10 is checked too.
    const strip = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        spacing: 0,
        height_request: 64,
    });
    strip.add_css_class('topstrip');
    root.append(strip);

    const status = new Gtk.Label({label: 'presses: 0'});
    status.add_css_class('status');
    status.set_halign(Gtk.Align.CENTER);
    root.append(status);

    // Window-level logger: proves whether a press reached the client at all,
    // even when it misses the top strip.
    const anyPress = new Gtk.GestureClick();
    anyPress.set_button(0);
    anyPress.set_propagation_phase(Gtk.PropagationPhase.CAPTURE);
    anyPress.connect('pressed', (_gesture, _nPress, x, y) => {
        log(`window-press button=${anyPress.get_current_button()} ` +
            `x=${Math.round(x)} y=${Math.round(y)}`);
        anyPress.set_state(Gtk.EventSequenceState.DENIED);
    });
    win.add_controller(anyPress);

    let presses = 0;
    const beginMove = GLib.getenv('TOPSTRIP_BEGIN_MOVE') === '1';
    const gesture = new Gtk.GestureClick();
    gesture.set_button(0);
    gesture.set_propagation_phase(Gtk.PropagationPhase.CAPTURE);
    gesture.connect('pressed', (_gesture, _nPress, x, y) => {
        presses++;
        status.set_label(`presses: ${presses}`);
        log(`strip-press button=${gesture.get_current_button()} ` +
            `x=${Math.round(x)} y=${Math.round(y)}`);
        if (beginMove && gesture.get_current_button() === 1) {
            const device = gesture.get_current_event_device();
            const surface = win.get_surface();
            try {
                surface.begin_move(device, 1, x, y,
                    gesture.get_current_event_time());
                log('begin-move');
            } catch (e) {
                log(`begin-move-failed ${e}`);
            }
        }
        // Let the buttons below handle a delivered click too.
        gesture.set_state(Gtk.EventSequenceState.DENIED);
    });
    strip.add_controller(gesture);

    const topButton = new Gtk.Button({
        label: 'clickable top strip',
        hexpand: true,
    });
    topButton.connect('clicked', () => log('button-clicked'));
    strip.append(topButton);

    const menu = new Gtk.MenuButton({label: 'Menu'});
    const popover = new Gtk.Popover();
    const item = new Gtk.Button({label: 'menu item'});
    item.connect('clicked', () => log('menu-item'));
    popover.set_child(item);
    menu.set_popover(popover);
    strip.append(menu);

    const hint = new Gtk.Label({label: 'top strip input probe'});
    hint.add_css_class('hint');
    hint.set_halign(Gtk.Align.CENTER);
    root.append(hint);

    win.connect('map', () => {
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            log(`mapped ${win.get_width()}x${win.get_height()}`);
            return GLib.SOURCE_REMOVE;
        });
    });

    win.present();
    // Keep the demo alive across an interactive devkit hold; the test fixture
    // stops the process group when the case ends.
    GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1800, () => {
        app.quit();
        return GLib.SOURCE_REMOVE;
    });
});

app.run(ARGV);
