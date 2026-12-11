#!/usr/bin/env -S gjs -m
/**
 * Prints libadwaita's stylesheet.
 *
 * The Shell must not register libadwaita's stylesheet in its own theme, so a
 * short-lived gjs process loads the library and dumps the GResource instead;
 * the extension parses the radius and window shadow from it.
 *
 * Based on Rounded Window Corners Native (GPL-3.0-or-later) by Ahmet Öztürk.
 */

import Gio from 'gi://Gio';

import Adw from 'gi://Adw?version=1';

// The first call loads the library, which registers its resources.
Adw.get_major_version();

const bytes = Gio.resources_lookup_data(
    '/org/gnome/Adwaita/styles/gtk.css',
    Gio.ResourceLookupFlags.NONE);

print(new TextDecoder().decode(bytes.get_data()));
