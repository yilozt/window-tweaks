// Per-actor resize cursor facade across Shell versions.
//
// Shell 50+ gets native Clutter.CursorType values from compat/cursor.js;
// Shell 46-49 delegates to the stateful Meta.Cursor simulation in
// behavior/legacyCursor.js. Cleanup registration for both paths lives here so
// the compat layer stays thin and free of behavior-layer imports.

import {nativeCursorType, supportsNativeActorCursor}
    from '../compat/cursor.js';
import {normalizeCursorKey} from '../compat/cursorPure.js';
import {legacyCursorValue, setLegacyCursor} from './legacyCursor.js';

const cursorCleanups = new WeakMap();

/** Drop a cursor set on an actor, whether native or legacy. */
export function releaseActorCursor(actor) {
    cursorCleanups.get(actor)?.();
}

function registerNativeCleanup(actor, cleanup) {
    const tracked = () => {
        if (cursorCleanups.get(actor) === tracked)
            cursorCleanups.delete(actor);
        cleanup();
    };
    cursorCleanups.set(actor, tracked);
    return tracked;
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
    if (supportsNativeActorCursor) {
        const type = nativeCursorType(name);
        const defaultType = nativeCursorType('DEFAULT');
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
            return registerNativeCleanup(actor, cleanup);
        }
        return null;
    }
    const cursor = legacyCursorValue(name);
    if (cursor === null)
        return null;
    const cleanup = setLegacyCursor(actor, cursor);
    const tracked = () => {
        if (cursorCleanups.get(actor) === tracked)
            cursorCleanups.delete(actor);
        cleanup();
    };
    cursorCleanups.set(actor, tracked);
    actor._debug = Object.assign(actor._debug ?? {}, {cursor: name});
    return tracked;
}
