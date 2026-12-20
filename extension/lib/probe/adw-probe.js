#!/usr/bin/env -S gjs -m
/**
 * Prints libadwaita's stylesheet.
 *
 * The Shell must not register libadwaita's stylesheet in its own theme, so a
 * short-lived gjs process loads the library and dumps the GResource instead;
 * the extension parses the radius and window shadow from it. A leading
 * comment names the library file the stylesheet came from, so the extension
 * can watch it and reload the chrome when the package is updated.
 *
 * Based on Rounded Window Corners Native (GPL-3.0-or-later) by Ahmet Öztürk.
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import Adw from 'gi://Adw?version=1';

/** The mapped libadwaita library, from this process's own maps. */
function libraryPath() {
    try {
        const [ok, bytes] = GLib.file_get_contents('/proc/self/maps');
        if (!ok)
            return null;
        for (const line of new TextDecoder().decode(bytes).split('\n')) {
            const match = line.match(/(\/[^\s]*libadwaita[\w.-]*\.so[^\s]*)/);
            if (match)
                return match[1];
        }
    } catch (_e) {
        // Not a Linux /proc; the extension then watches only gtk.css.
    }
    return null;
}

function emit(css, library) {
    print(`/* ssd-frame libadwaita-library: ${library ?? ''} */`);
    print(css);
}

// The first call loads the library, which registers its resources.
Adw.get_major_version();

// The smoke test points this at its own copy so it can edit the sheet.
const override = GLib.getenv('SSD_FRAME_TEST_ADWAITA_CSS');
if (override) {
    const [ok, bytes] = GLib.file_get_contents(override);
    if (!ok)
        imports.system.exit(1);
    emit(new TextDecoder().decode(bytes), override);
} else {
    const bytes = Gio.resources_lookup_data(
        '/org/gnome/Adwaita/styles/gtk.css',
        Gio.ResourceLookupFlags.NONE);

    emit(new TextDecoder().decode(bytes.get_data()), libraryPath());
}
