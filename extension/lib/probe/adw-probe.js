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

function resourceText(path) {
    try {
        const bytes = Gio.resources_lookup_data(path,
            Gio.ResourceLookupFlags.NONE);
        return new TextDecoder().decode(bytes.get_data());
    } catch (_e) {
        return null;
    }
}

function firstRule(css, selector) {
    const match = css?.match(
        new RegExp(`(?:^|\\n)\\s*${selector}\\s*\\{[^}]*\\}`));
    return match?.[0]?.trim() ?? '';
}

function contrastRules(css) {
    return [
        firstRule(css, 'window\\.csd'),
        firstRule(css, 'window\\.csd:backdrop'),
    ].filter(Boolean).map(rule =>
        `@media (prefers-contrast: more) { ${rule} }`);
}

function darkDefines(css) {
    return (css ?? '').split('\n')
        .filter(line => /^\s*@define-color\b/.test(line))
        .join('\n');
}

function legacyStylesheet() {
    const current = resourceText('/org/gnome/Adwaita/styles/gtk.css');
    if (current !== null)
        return current;
    const modern = resourceText('/org/gnome/Adwaita/styles/default.css');
    if (modern !== null) {
        const hc = resourceText(
            '/org/gnome/Adwaita/styles/high-contrast.css') ?? '';
        return [
            modern,
            ...contrastRules(hc),
        ].join('\n');
    }
    const base = resourceText('/org/gnome/Adwaita/styles/base.css');
    if (base === null)
        return null;
    const light = resourceText(
        '/org/gnome/Adwaita/styles/defaults-light.css') ?? '';
    const dark = darkDefines(resourceText(
        '/org/gnome/Adwaita/styles/defaults-dark.css'));
    const hc = resourceText('/org/gnome/Adwaita/styles/base-hc.css') ?? '';
    const parts = [base, light];
    if (dark)
        parts.push(`@media (prefers-color-scheme: dark) {\n${dark}\n}`);
    parts.push(...contrastRules(hc));
    return parts.join('\n');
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
    const css = legacyStylesheet();
    if (css === null)
        imports.system.exit(1);
    emit(css, libraryPath());
}
