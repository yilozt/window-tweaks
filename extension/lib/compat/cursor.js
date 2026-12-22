// Per-actor resize cursor compatibility across Shell 46-51.
//
// Runtime: imports runtime.js (CAPS) and Clutter. 50+ uses native
// Clutter.CursorType; 46-49 delegates to the stateful simulation in
// behavior/legacyCursor.js.

import Clutter from 'gi://Clutter';

import {
    legacyCursorValue,
    registerActorCursorCleanup,
    releaseActorCursor,
    setLegacyCursor,
} from '../behavior/legacyCursor.js';
import {normalizeCursorKey} from './cursorPure.js';
import {CAPS} from './runtime.js';

function nativeCursorValue(name) {
    try {
        const value = Clutter.CursorType?.[name];
        return value === undefined ? null : value;
    } catch (_e) {
        return null;
    }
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
    releaseActorCursor(actor);
    if (CAPS.nativeCursor) {
        const type = nativeCursorValue(name);
        const defaultType = nativeCursorValue('DEFAULT');
        if (type !== null && typeof actor.set_cursor_type === 'function') {
            actor.set_cursor_type(type);
            actor._debug = Object.assign(actor._debug ?? {}, {cursor: name});
            const cleanup = () => {
                try {
                    if (defaultType !== null)
                        actor.set_cursor_type(defaultType);
                } catch (_e) {
                    // The actor can already be destroyed.
                }
            };
            return registerActorCursorCleanup(actor, cleanup);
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
