// Preferences-only widget compatibility helpers.
//
// Runtime: no runtime.js and no Shell GI imports, so the preferences process
// never loads the Shell version module. Adw.ButtonRow landed in libadwaita
// 1.6 (GNOME 47).

import Adw from 'gi://Adw';

function hasButtonRow() {
    try {
        return typeof Adw.ButtonRow === 'function';
    } catch (_e) {
        return false;
    }
}

/**
 * Create an activatable button row with a stable activated signal.
 * Uses Adw.ButtonRow where available and falls back to Adw.ActionRow on 46.
 */
export function createButtonRow({title, startIconName, ...props} = {}) {
    const rowProps = {...props, title};
    if (hasButtonRow()) {
        if (startIconName !== undefined && startIconName !== null)
            rowProps.start_icon_name = startIconName;
        return new Adw.ButtonRow(rowProps);
    }
    rowProps.activatable = true;
    if (startIconName !== undefined && startIconName !== null)
        rowProps.icon_name = startIconName;
    return new Adw.ActionRow(rowProps);
}
