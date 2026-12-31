#!/usr/bin/env -S gjs -m
// GTK4 test client for the shell frame tests.
//
// Three windows with different decoration expectations by default:
//
//   A: GtkApplicationWindow with the default titlebar -> GTK should use SSD
//      if the compositor advertises server-side decorations.
//   B: GtkApplicationWindow with a custom GtkHeaderBar -> GTK must keep CSD
//      (client_decorated = TRUE).
//   C: window.set_decorated(false) -> control case, no decoration at all;
//      geometry has no shadow inset.
//
// The window quits itself after 12 seconds unless SSD_DECORATION_TEST_STAY=1
// is set, so it can be run unattended.
//
// Test env (all optional):
//   SSD_DECORATION_TEST_SINGLE=1        only window A
//   SSD_DECORATION_TEST_CSD_ONLY=1      only window B (probe-custom, CSD), so a
//                                  second app can take focus with a CSD window
//   SSD_DECORATION_TEST_SQUARE=1        CSD windows keep square corners and
//                                  their client-drawn square shadow
//   SSD_DECORATION_TEST_CORNER=1        put text at the content's bottom-right
//                                  corner (shader clipping checks)
//   SSD_DECORATION_TEST_PHOTO=1         draw a photo-like multi-colour top
//                                  edge on window A (non-uniform sampling)
//   SSD_DECORATION_TEST_BAND=1          draw a 3 px top border, a flat 4 px
//                                  middle band and body colour below it
//   SSD_DECORATION_TEST_TRANSLUCENT=1  draw window A with a half-transparent
//                                  background over a blurred backdrop
//                                  (alpha-aware sampling)
//   SSD_DECORATION_TEST_SIDEBAR=1       draw a flat sidebar + divider +
//                                  content top edge on window A
//   SSD_DECORATION_TEST_SIDEBAR=rtl     the same layout mirrored (sidebar right)
//   SSD_DECORATION_TEST_NAME=<title>    rename window A (sampling tests)
//   SSD_DECORATION_TEST_WIDTH=<px>      window A width (default 540)
//   SSD_DECORATION_TEST_HEIGHT=<px>     window A height (default 340)
//   SSD_DECORATION_TEST_MIN_WIDTH=<px>  window A minimum width (size hint)
//   SSD_DECORATION_TEST_MAXIMIZE=1      maximize window A after 300 ms
//   SSD_DECORATION_TEST_RESTORE=1       unmaximize A after 3 s (with MAXIMIZE)
//   SSD_DECORATION_TEST_RENAME=1        rename window A after 2 s
//   SSD_DECORATION_TEST_CSD_CHILD=1     SSD main A + a transient CSD child
//                                  (test per-window CSD inside an SSD app)
//   SSD_DECORATION_TEST_SSD_CHILD=1     CSD main B + a transient SSD child A
//                                  (test per-window SSD inside a CSD app; use
//                                  with `ssd-frame --`, not `--auto`, because
//                                  the CSD first toplevel would be relaunched)
//   SSD_DECORATION_TEST_RECOLOR_FILE=<path>
//                                  when <path> appears, change window A's
//                                  background so the client emits damage
//   SSD_DECORATION_TEST_PARTIAL=1       draw two small colour patches in
//                                  window A (centre and bottom strip) whose
//                                  redraws emit partial-window damage
//   SSD_DECORATION_TEST_PARTIAL_FILE=<path>
//                                  file text 1 changes the centre patch and 2
//                                  changes the bottom-strip patch as well
//   SSD_DECORATION_TEST_VIDEO=1         continuously repaint window A with
//                                  moving stripes, like a playing video
//   SSD_DECORATION_TEST_SIDEBAR_FILE=<path>
//                                  with VIDEO=1, paint flat sidebar + divider +
//                                  content stripes once <path> exists while
//                                  the window keeps repainting
//   SSD_DECORATION_TEST_DIALOG=1        open a modal transient dialog
//   SSD_DECORATION_TEST_MENU=1          add a menu button with a popover
//   SSD_DECORATION_TEST_MENU_OPEN=1     open that popover after 800 ms
//   SSD_DECORATION_TEST_HOLD=1          keep the process alive with no windows
//
// Run: gjs -m tests/clients/test-client.gjs

import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';

const CSS = `
window { background: #20242c; }
window.square { border-radius: 0px; }
label.probe { color: #e8e8e8; font-size: 21px; font-weight: 600; }
label.hint { color: #9aa4b2; font-size: 14px; }
label.corner { color: #ff5566; font-size: 16px; font-weight: 700; }
window.a { background: #243447; }
window.a.translucent {
    background: rgba(36, 52, 71, 0.5);
    backdrop-filter: blur(24px);
}
window.a.recolored { background: #e8b84a; }
/* A photo-like top: every scanline of the first rows has several colours,
 * so the 8 px sample is not a fixed colour. */
window.a.photo { background-image: linear-gradient(90deg, #c01c28, #f5c211, #26a269, #1c71d8, #9141ac); }
/* A flat sidebar (22% wide) + 1 px divider + content top edge; the mirrored
 * gradient puts the sidebar on the right (RTL). */
window.a.sidebar { background-image: linear-gradient(90deg, #1d2329 0%, #1d2329 22%, #3c4650 22%, #3c4650 22.4%, #252d36 22.4%, #252d36 100%); }
window.a.sidebar-rtl { background-image: linear-gradient(90deg, #252d36 0%, #252d36 77.6%, #3c4650 77.6%, #3c4650 78%, #1d2329 78%, #1d2329 100%); }
window.b { background: #3a2b45; }
window.c { background: #2b3a2b; }
`;

const env = name => GLib.getenv(`SSD_DECORATION_TEST_${name}`);
const live = {
    windowA: null,
    dialog: null,
    menuButton: null,
    partial: null,
    video: null,
    videoPhase: 0,
    videoSidebar: false,
    windows: [],
};

function track(win) {
    live.windows.push(win);
    return win;
}

function scheduleQuit(app) {
    if (env('STAY'))
        return;
    GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 12, () => {
        app.quit();
        return GLib.SOURCE_REMOVE;
    });
}

function makeBody(title, hint) {
    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 6,
        halign: Gtk.Align.CENTER,
        valign: Gtk.Align.CENTER,
    });

    const label = new Gtk.Label({label: title});
    label.add_css_class('probe');
    box.append(label);

    const sub = new Gtk.Label({label: hint});
    sub.add_css_class('hint');
    box.append(sub);

    // Optional corner text: a CSD window with content at the very
    // bottom-right corner, for the shader's corner clipping checks.
    if (env('CORNER')) {
        const overlay = new Gtk.Overlay();
        overlay.set_child(box);
        const corner = new Gtk.Label({label: 'n fixed batch size'});
        corner.add_css_class('corner');
        corner.set_halign(Gtk.Align.END);
        corner.set_valign(Gtk.Align.END);
        corner.set_margin_end(2);
        corner.set_margin_bottom(2);
        overlay.add_overlay(corner);
        return overlay;
    }

    // Optional xdg_popup test: a menu button with a small popover.
    if (env('MENU') || env('MENU_OPEN')) {
        const button = new Gtk.MenuButton({label: 'Menu'});
        const popover = new Gtk.Popover();
        const menuBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 4,
            margin_start: 8,
            margin_end: 8,
            margin_top: 8,
            margin_bottom: 8,
        });
        const item = new Gtk.Label({label: 'Popup item'});
        item.add_css_class('hint');
        menuBox.append(item);
        popover.set_child(menuBox);
        button.set_popover(popover);
        live.menuButton = button;
        box.append(button);
    }

    return box;
}

function addPartialPatches(content) {
    const overlay = new Gtk.Overlay();
    overlay.set_child(content);
    const state = {middle: 0, bottom: 0};
    const middle = new Gtk.DrawingArea();
    middle.set_content_width(32);
    middle.set_content_height(32);
    middle.set_halign(Gtk.Align.CENTER);
    middle.set_valign(Gtk.Align.CENTER);
    middle.set_can_target(false);
    middle.set_draw_func((_area, cr, width, height) => {
        if (state.middle)
            cr.setSourceRGB(1, 0, 204 / 255);
        else
            cr.setSourceRGB(0, 200 / 255, 1);
        cr.rectangle(0, 0, width, height);
        cr.fill();
    });
    const bottom = new Gtk.DrawingArea();
    bottom.set_content_width(32);
    bottom.set_content_height(12);
    bottom.set_halign(Gtk.Align.CENTER);
    bottom.set_valign(Gtk.Align.END);
    bottom.set_margin_bottom(4);
    bottom.set_can_target(false);
    bottom.set_draw_func((_area, cr, width, height) => {
        if (state.bottom)
            cr.setSourceRGB(0, 1, 128 / 255);
        else
            cr.setSourceRGB(1, 200 / 255, 0);
        cr.rectangle(0, 0, width, height);
        cr.fill();
    });
    overlay.add_overlay(middle);
    overlay.add_overlay(bottom);
    const partial = {middle, bottom, state};
    const triggerPath = env('PARTIAL_FILE');
    if (triggerPath) {
        let lastPhase = -1;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            if (live.partial !== partial)
                return GLib.SOURCE_REMOVE;
            let phase = 0;
            if (GLib.file_test(triggerPath, GLib.FileTest.EXISTS)) {
                try {
                    const [ok, bytes] = GLib.file_get_contents(triggerPath);
                    if (ok) {
                        const parsed = Number.parseInt(
                            new TextDecoder().decode(bytes).trim(), 10);
                        if (Number.isFinite(parsed))
                            phase = parsed;
                    }
                } catch (_e) {
                    // the file may be being rewritten; keep the last state
                }
            }
            if (phase !== lastPhase) {
                lastPhase = phase;
                const middleOn = phase >= 1 ? 1 : 0;
                if (state.middle !== middleOn) {
                    state.middle = middleOn;
                    middle.queue_draw();
                }
                const bottomOn = phase >= 2 ? 1 : 0;
                if (state.bottom !== bottomOn) {
                    state.bottom = bottomOn;
                    bottom.queue_draw();
                }
            }
            return GLib.SOURCE_CONTINUE;
        });
    }
    live.partial = partial;
    return overlay;
}

function addTopBand(content) {
    const overlay = new Gtk.Overlay();
    const band = new Gtk.DrawingArea();
    band.set_hexpand(true);
    band.set_valign(Gtk.Align.START);
    band.set_content_height(12);
    band.set_can_target(false);
    band.set_draw_func((_area, cr, width, height) => {
        // 0..2 px border, 3..6 px middle band, 7..11 px body colour.
        cr.setSourceRGB(0xc0 / 255, 0x1c / 255, 0x28 / 255);
        cr.rectangle(0, 0, width, Math.min(3, height));
        cr.fill();
        cr.setSourceRGB(0x1e / 255, 0x8a / 255, 0x3c / 255);
        cr.rectangle(0, 3, width, Math.max(0, Math.min(7, height) - 3));
        cr.fill();
        cr.setSourceRGB(0xf5 / 255, 0xc2 / 255, 0x11 / 255);
        cr.rectangle(0, 7, width, Math.max(0, height - 7));
        cr.fill();
    });
    overlay.set_child(content);
    overlay.add_overlay(band);
    return overlay;
}

function addVideoDamage(content) {
    const overlay = new Gtk.Overlay();
    const stage = new Gtk.DrawingArea();
    stage.set_hexpand(true);
    stage.set_vexpand(true);
    stage.set_can_target(false);
    stage.set_draw_func((_area, cr, width, height) => {
        if (live.videoSidebar) {
            const sidebar = Math.round(width * 0.22);
            const divider = Math.max(1, Math.round(width * 0.004));
            cr.setSourceRGB(0x1d / 255, 0x23 / 255, 0x29 / 255);
            cr.rectangle(0, 0, sidebar, height);
            cr.fill();
            cr.setSourceRGB(0x3c / 255, 0x46 / 255, 0x50 / 255);
            cr.rectangle(sidebar, 0, divider, height);
            cr.fill();
            cr.setSourceRGB(0x25 / 255, 0x2d / 255, 0x36 / 255);
            cr.rectangle(sidebar + divider, 0, width - sidebar - divider,
                height);
            cr.fill();
            return;
        }
        cr.setSourceRGB(0.09, 0.11, 0.14);
        cr.rectangle(0, 0, width, height);
        cr.fill();
        const stripes = 12;
        const stripeWidth = width / stripes;
        const shift = Math.floor(live.videoPhase / 6) % 6;
        for (let i = 0; i < stripes; i++) {
            const band = (i + shift) % 6;
            cr.setSourceRGB(
                0.15 + 0.13 * band,
                0.80 - 0.11 * band,
                0.25 + 0.12 * ((band * 2) % 5));
            cr.rectangle(i * stripeWidth, 0, stripeWidth + 1, height);
            cr.fill();
        }
    });
    overlay.set_child(stage);
    overlay.add_overlay(content);
    live.video = stage;
    live.videoSidebar = false;
    const sidebarPath = env('SIDEBAR_FILE');
    if (sidebarPath) {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            if (live.video !== stage)
                return GLib.SOURCE_REMOVE;
            const present = GLib.file_test(sidebarPath,
                GLib.FileTest.EXISTS);
            if (live.videoSidebar !== present) {
                live.videoSidebar = present;
                stage.queue_draw();
            }
            return GLib.SOURCE_CONTINUE;
        });
    }
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
        if (live.video !== stage)
            return GLib.SOURCE_REMOVE;
        live.videoPhase = (live.videoPhase + 1) % 360;
        stage.queue_draw();
        return GLib.SOURCE_CONTINUE;
    });
    return overlay;
}

function newWindow(app, title, cssClass, body, hint) {
    let windowTitle = title;
    const name = env('NAME');
    if (name && title === 'probe-default')
        windowTitle = name;

    const width = Number.parseInt(env('WIDTH') ?? '', 10);
    const height = Number.parseInt(env('HEIGHT') ?? '', 10);
    const minWidth = Number.parseInt(env('MIN_WIDTH') ?? '', 10);
    const win = new Gtk.ApplicationWindow({
        application: app,
        title: windowTitle,
        default_width: Number.isFinite(width) && width > 0 ? width : 540,
        default_height: Number.isFinite(height) && height > 0 ? height : 340,
    });
    if (cssClass === 'a' && Number.isFinite(minWidth) && minWidth > 0)
        win.set_size_request(minWidth, -1);
    win.add_css_class(cssClass);
    if (env('PHOTO') && cssClass === 'a')
        win.add_css_class('photo');
    if (env('TRANSLUCENT') && cssClass === 'a')
        win.add_css_class('translucent');
    const sidebar = env('SIDEBAR');
    if (sidebar && cssClass === 'a')
        win.add_css_class(sidebar === 'rtl' ? 'sidebar-rtl' : 'sidebar');
    let content = makeBody(body, hint);
    if (env('PARTIAL') && cssClass === 'a')
        content = addPartialPatches(content);
    if (env('BAND') && cssClass === 'a')
        content = addTopBand(content);
    if (env('VIDEO') && cssClass === 'a')
        content = addVideoDamage(content);
    win.set_child(content);
    return win;
}

function newCsdWindow(app) {
    const win = newWindow(app, 'probe-custom', 'b',
        'B · custom headerbar',
        'GTK must keep CSD (request_mode CLIENT)');
    const header = new Gtk.HeaderBar();
    header.set_title_widget(new Gtk.Label({label: 'custom headerbar'}));
    win.set_titlebar(header);
    // A square CSD window with a client-drawn shadow, like a toolkit that
    // does not round its own corners.
    if (env('SQUARE'))
        win.add_css_class('square');
    return win;
}

function onActivate(app) {
    // Keep the process alive with no windows, like a tray or hidden app.
    // This lets the proxy test that it does not kill a client merely
    // because its last toplevel disappeared.
    if (env('HOLD'))
        app.hold();

    const provider = new Gtk.CssProvider();
    provider.load_from_string(CSS);
    // GTK_STYLE_PROVIDER_PRIORITY_APPLICATION is a C macro, not introspected.
    Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(),
        provider, 600);

    if (env('CSD_CHILD')) {
        const a = track(newWindow(app, 'probe-default', 'a',
            'A · default titlebar',
            'SSD main; child below is CSD'));
        a.present();

        const child = track(newCsdWindow(app));
        child.set_title('probe-csd-child');
        child.set_transient_for(a);
        child.present();

        scheduleQuit(app);
        return;
    }

    if (env('SSD_CHILD')) {
        const b = track(newCsdWindow(app));
        b.set_title('probe-csd-main');

        const child = track(newWindow(app, 'probe-ssd-child', 'a',
            'A · default titlebar child',
            'SSD child inside a CSD app'));
        child.set_transient_for(b);

        // Present the SSD child first so the compositor sees an SSD
        // declaration before the CSD main window.
        child.present();
        b.present();

        scheduleQuit(app);
        return;
    }

    if (env('CSD_ONLY')) {
        const b = track(newCsdWindow(app));
        b.present();
        scheduleQuit(app);
        return;
    }

    const a = track(newWindow(app, 'probe-default', 'a',
        'A · default titlebar',
        'GTK should drop CSD and use SSD'));
    live.windowA = a;
    a.present();

    const recolorPath = env('RECOLOR_FILE');
    if (recolorPath) {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            if (!GLib.file_test(recolorPath, GLib.FileTest.EXISTS))
                return GLib.SOURCE_CONTINUE;
            if (live.windowA)
                live.windowA.add_css_class('recolored');
            return GLib.SOURCE_REMOVE;
        });
    }

    if (!env('SINGLE')) {
        const b = track(newCsdWindow(app));
        b.present();

        const c = track(newWindow(app, 'probe-undecorated', 'c',
            'C · decorated = FALSE',
            'control: no CSD, no decoration request'));
        c.set_decorated(false);
        c.present();
    }

    if (env('DIALOG')) {
        const dialog = track(newWindow(app, 'probe-dialog', 'b',
            'Dialog · transient',
            'modal child of probe-default'));
        live.dialog = dialog;
        dialog.set_transient_for(a);
        dialog.set_modal(true);
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            dialog.present();
            return GLib.SOURCE_REMOVE;
        });
    }

    if (env('MAXIMIZE')) {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            a.maximize();
            a.present();
            return GLib.SOURCE_REMOVE;
        });
        if (env('RESTORE')) {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
                a.unmaximize();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    if (env('RENAME')) {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => {
            a.set_title('probe-default renamed');
            return GLib.SOURCE_REMOVE;
        });
    }

    if (env('MENU_OPEN') && live.menuButton) {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
            live.menuButton.get_popover()?.popup();
            return GLib.SOURCE_REMOVE;
        });
    }

    scheduleQuit(app);
}

const app = new Gtk.Application({
    application_id: 'org.example.SsdProbeTest',
    flags: Gio.ApplicationFlags.NON_UNIQUE,
});

app.connect('activate', () => onActivate(app));
app.run(ARGV);
