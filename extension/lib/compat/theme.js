// Desktop accent colour and theme-change signals across Shell 46-51.
//
// Runtime: imports runtime.js (CAPS) and St. GNOME 46 has no system accent
// API, so the accent falls back to the default blue and no accent signal is
// connected.

import St from 'gi://St';

import {CAPS} from './runtime.js';

const ACCENT_HEX = Object.freeze({
    BLUE: '#3584e4',
    TEAL: '#2190a4',
    GREEN: '#3a944a',
    YELLOW: '#c88800',
    ORANGE: '#ed5b00',
    RED: '#e62d42',
    PINK: '#d56199',
    PURPLE: '#9141ac',
    SLATE: '#6f8396',
});

export const DEFAULT_ACCENT = ACCENT_HEX.BLUE;

let accentColors = null;

function accentColorMap() {
    if (accentColors)
        return accentColors;
    accentColors = new Map();
    try {
        const colors = St.SystemAccentColor;
        for (const [key, hex] of Object.entries(ACCENT_HEX)) {
            const value = colors?.[key];
            if (value !== undefined)
                accentColors.set(value, hex);
        }
    } catch (_e) {
        // No accent enum on 46.
    }
    return accentColors;
}

/** The desktop accent colour, or the default blue when unsupported (46). */
export function systemAccent() {
    if (!CAPS.accentColor)
        return DEFAULT_ACCENT;
    try {
        const accent = St.Settings.get()?.accentColor;
        return accentColorMap().get(accent) ?? DEFAULT_ACCENT;
    } catch (_e) {
        return DEFAULT_ACCENT;
    }
}

/** Current Shell theme bucket used by the frame CSS classes. */
export function currentThemeMode() {
    const settings = St.Settings.get();
    const scheme = St.SystemColorScheme;
    const dark = scheme
        ? settings.colorScheme === scheme.PREFER_DARK
        : true;
    return settings.highContrast ? 'hc' : (dark ? 'dark' : 'light');
}

/**
 * Connect theme-change signals, including accent-color only on 47+.
 * Returns [settings, handlerId] records suitable for cleanup.
 */
export function connectThemeSignals(settings, callback) {
    const records = [];
    if (!settings)
        return records;
    const connect = signal => {
        try {
            const id = settings.connect(signal, () => callback?.());
            if (id !== undefined && id !== null)
                records.push([settings, id]);
        } catch (_e) {
            // A missing signal is expected for accent-color on 46.
        }
    };
    connect('notify::color-scheme');
    connect('notify::high-contrast');
    if (CAPS.accentColor)
        connect('notify::accent-color');
    return records;
}

/** Disconnect records returned by connectThemeSignals. */
export function disconnectThemeSignals(records) {
    for (const [settings, id] of records ?? []) {
        try {
            settings.disconnect(id);
        } catch (_e) {
            // Already disconnected.
        }
    }
}
