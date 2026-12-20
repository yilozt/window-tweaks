// Thin gettext helpers shared by the preferences window and the extension.
//
// The translations are stored below the extension's locale/ directory; the
// domain matches metadata.json and the packaged zip/install layout.

import GLib from 'gi://GLib';
import {bindtextdomain} from 'gettext';

export const GETTEXT_DOMAIN = 'window-tweaks';

const LOCALE_DIR = (() => {
    try {
        const file = GLib.filename_from_uri(import.meta.url)[0];
        return file
            ? GLib.build_filenamev([GLib.path_get_dirname(file), '..', 'locale'])
            : null;
    } catch (_e) {
        return null;
    }
})();

if (LOCALE_DIR)
    bindtextdomain(GETTEXT_DOMAIN, LOCALE_DIR);

export function _(text) {
    return GLib.dgettext(GETTEXT_DOMAIN, text);
}

export function ngettext(singular, plural, count) {
    return GLib.dngettext(GETTEXT_DOMAIN, singular, plural, count);
}
