// St/Clutter UI compatibility across Shell 46-51.

import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import St from 'gi://St';

import {CAPS} from './runtime.js';
import {legacyCursorNameCandidates, mapBoxLayoutProps, normalizeCursorKey} from './uiPure.js';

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

/** BoxLayout props with `orientation` on 48+ and `vertical` on 46-47. */
export function boxLayout(props = {}) {
    return mapBoxLayoutProps(props, CAPS.boxOrientation, Clutter.Orientation);
}

const cursorCleanups = new WeakMap();
const legacyCursorValues = new Map();
let legacyCursorOwner = null;
let legacyCursorShown = null;
let legacyDefaultCursorValue = null;

function legacyCursorValue(name) {
    if (legacyCursorValues.has(name))
        return legacyCursorValues.get(name);
    let value = null;
    try {
        for (const candidate of legacyCursorNameCandidates(name)) {
            const found = Meta.Cursor?.[candidate];
            if (found !== undefined) {
                value = found;
                break;
            }
        }
    } catch (_e) {
        value = null;
    }
    legacyCursorValues.set(name, value);
    return value;
}

function legacyDefaultCursor() {
    if (legacyDefaultCursorValue !== null)
        return legacyDefaultCursorValue;
    try {
        legacyDefaultCursorValue = Meta.Cursor?.DEFAULT ?? 0;
    } catch (_e) {
        legacyDefaultCursorValue = 0;
    }
    return legacyDefaultCursorValue;
}

function nativeCursorValue(name) {
    try {
        const value = Clutter.CursorType?.[name];
        return value === undefined ? null : value;
    } catch (_e) {
        return null;
    }
}

function setLegacyCursor(actor, cursor) {
    const ids = [];
    const cleanup = () => {
        const previous = cursorCleanups.get(actor);
        if (previous === cleanup)
            cursorCleanups.delete(actor);
        if (legacyCursorOwner === actor) {
            legacyCursorOwner = null;
            legacyCursorShown = null;
            try {
                global.display.set_cursor(legacyDefaultCursor());
            } catch (_e) {
                // The display can be gone during shutdown.
            }
        }
        for (const [object, id] of ids) {
            try {
                object.disconnect(id);
            } catch (_e) {
                // Already disconnected by destroy.
            }
        }
        ids.length = 0;
    };
    const show = () => {
        if (!actor.visible)
            return;
        // Motion events arrive continuously during a resize; only touch the
        // display when the owner or cursor value actually changes.
        if (legacyCursorOwner === actor && legacyCursorShown === cursor)
            return;
        legacyCursorOwner = actor;
        legacyCursorShown = cursor;
        try {
            global.display.set_cursor(cursor);
        } catch (_e) {
            // Ignore a display that is shutting down.
        }
    };
    const hide = () => {
        if (legacyCursorOwner !== actor)
            return;
        legacyCursorOwner = null;
        legacyCursorShown = null;
        try {
            global.display.set_cursor(legacyDefaultCursor());
        } catch (_e) {
            // Ignore a display that is shutting down.
        }
    };
    ids.push(
        [actor, actor.connect('enter-event', () => {
            show();
            return false;
        })],
        [actor, actor.connect('motion-event', () => {
            show();
            return false;
        })],
        [actor, actor.connect('leave-event', () => {
            hide();
            return false;
        })],
        [actor, actor.connect('notify::visible', () => {
            if (!actor.visible)
                hide();
        })],
        [actor, actor.connect('destroy', () => cleanup())]);
    cursorCleanups.set(actor, cleanup);
    return cleanup;
}

/**
 * Set a stable cursor key (for example 'nw-resize') on an actor.
 * 50+ uses native Clutter.CursorType; 46-49 simulates it with Meta.Cursor
 * and global.display.set_cursor, restoring the default on leave, hide and
 * destroy.
 */
export function setActorCursor(actor, cursorKey) {
    if (!actor)
        return null;
    const name = normalizeCursorKey(cursorKey);
    if (!name)
        return null;
    cursorCleanups.get(actor)?.();
    if (CAPS.nativeCursor) {
        const type = nativeCursorValue(name);
        const defaultType = nativeCursorValue('DEFAULT');
        if (type !== null && typeof actor.set_cursor_type === 'function') {
            actor.set_cursor_type(type);
            actor._debug = Object.assign(actor._debug ?? {}, {cursor: name});
            const cleanup = () => {
                const previous = cursorCleanups.get(actor);
                if (previous === cleanup)
                    cursorCleanups.delete(actor);
                try {
                    if (defaultType !== null)
                        actor.set_cursor_type(defaultType);
                } catch (_e) {
                    // The actor can already be destroyed.
                }
            };
            cursorCleanups.set(actor, cleanup);
            return cleanup;
        }
        return null;
    }
    const cursor = legacyCursorValue(name);
    if (cursor === null)
        return null;
    const cleanup = setLegacyCursor(actor, cursor);
    actor._debug = Object.assign(actor._debug ?? {}, {cursor: name});
    return cleanup;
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
