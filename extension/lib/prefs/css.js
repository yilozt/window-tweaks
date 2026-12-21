// Preferences-only stylesheet for the chrome mode cards and previews.

import Gdk from 'gi://Gdk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';

const PREFS_CSS = `
.wt-mode-card-row {
    padding: 0;
    margin: 0;
}
.wt-mode-card {
    background-color: @card_bg_color;
    border: 1px solid alpha(@window_fg_color, 0.10);
    border-radius: 12px;
}
.wt-preview-pane {
    background-color: @window_bg_color;
    border-radius: 11px 0 0 11px;
    border-right: 1px solid alpha(@window_fg_color, 0.08);
    padding: 10px 12px 8px 12px;
}
.wt-caption-title {
    font-size: 11.5px;
    font-weight: 700;
    color: @window_fg_color;
}
.wt-caption-desc {
    font-size: 10.5px;
    color: @window_fg_color;
    opacity: 0.65;
}
`;

let prefsCssProvider = null;

export function registerPrefsStyle() {
    if (prefsCssProvider)
        return;
    try {
        const display = Gdk.Display.get_default();
        if (!display)
            return;
        const provider = new Gtk.CssProvider();
        provider.load_from_data(PREFS_CSS, -1);
        Gtk.StyleContext.add_provider_for_display(display, provider,
            Gtk.STYLE_PROVIDER_PRIORITY_USER);
        prefsCssProvider = provider;
    } catch (_e) {
        // native theme styling still works without the preview stylesheet
    }
}
