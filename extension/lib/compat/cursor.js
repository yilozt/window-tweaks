// Native per-actor resize cursor compatibility across Shell 46-51.
//
// Runtime: imports runtime.js (CAPS) and Clutter. Shell 50+ exposes native
// Clutter.CursorType per-actor cursors; older Shells use the stateful
// simulation in behavior/cursor.js. This module only maps a cursor key to the
// native enum so compat never imports the behavior layer.

import Clutter from 'gi://Clutter';

import {CAPS} from './runtime.js';

/** Whether the running Shell has per-actor Clutter cursor types. */
export const supportsNativeActorCursor = Boolean(CAPS.nativeCursor);

function nativeCursorValue(name) {
    try {
        const value = Clutter.CursorType?.[name];
        return value === undefined ? null : value;
    } catch (_e) {
        return null;
    }
}

/** Resolve a normalized cursor key to Clutter.CursorType on 50+, else null. */
export function nativeCursorType(name) {
    if (!supportsNativeActorCursor)
        return null;
    return nativeCursorValue(name);
}
