// Read the installed libadwaita stylesheet for the decoration chrome.
//
// The Shell must not load libadwaita's stylesheet into its own theme, so a
// short-lived gjs process prints it and this module extracts the values the
// chrome needs through the pure parser in adwaitaSyntax.js.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {parseLibadwaitaStyle} from './adwaitaSyntax.js';

// The probe's leading comment names the library file it dumped, so the
// extension can watch it for a package update.
const LIBRARY = /\/\*\s*ssd-frame libadwaita-library:\s*([^*]*?)\s*\*\//;

/**
 * @param {string} extensionPath
 * @returns {{radius: number|null, shadow: string|null,
 *   outline: string|null, headerbarShade: string|null, layers: number,
 *   library: string|null}|null}
 */
export function readLibadwaitaStyle(extensionPath) {
    const tool = GLib.build_filenamev([
        extensionPath, 'lib', 'probe', 'adw-probe.js',
    ]);
    try {
        const process = Gio.Subprocess.new(
            ['gjs', '-m', tool],
            Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_SILENCE);
        const [, stdout] = process.communicate_utf8(null, null);
        if (!process.get_successful() || !stdout)
            return null;
        const style = parseLibadwaitaStyle(stdout);
        if (style) {
            // The Shell reader parses the same stylesheet for the chrome's
            // window, headerbar and control rules.
            style.css = stdout;
            // Where the sheet lives: the mapped library, or the file the
            // test override read. The tracker watches it for a theme update.
            style.library = stdout.match(LIBRARY)?.[1] || null;
        }
        return style;
    } catch (_e) {
        return null;
    }
}
