// Legacy pointer cursor simulation for GNOME Shell 46-49.
//
// Those Shell versions have no per-actor Clutter cursor type. The resize
// handles instead ask the global display to show a Meta.Cursor while the
// pointer is over the actor, restoring the default on leave, hide and destroy.
// This is stateful display I/O, so it lives in behavior/ rather than compat/.

import Meta from 'gi://Meta';

import {legacyCursorNameCandidates} from '../compat/cursorPure.js';

const cursorCleanups = new WeakMap();
const legacyCursorValues = new Map();
let legacyCursorOwner = null;
let legacyCursorShown = null;
let legacyDefaultCursorValue = null;

/** Resolve a cursor key to a Meta.Cursor value on the running Shell. */
export function legacyCursorValue(name) {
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

/**
 * Simulate a cursor on an actor with Meta.Cursor and global.display.set_cursor.
 * The owner is shared so only one actor drives the display, and the handlers
 * restore the default on leave, hide and destroy.
 */
export function setLegacyCursor(actor, cursor) {
    cursorCleanups.get(actor)?.();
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

/** Drop a cursor set on an actor, whether native or legacy. */
export function releaseActorCursor(actor) {
    cursorCleanups.get(actor)?.();
}

/** Register the cleanup for a native cursor set on an actor. */
export function registerActorCursorCleanup(actor, cleanup) {
    const tracked = () => {
        if (cursorCleanups.get(actor) === tracked)
            cursorCleanups.delete(actor);
        cleanup();
    };
    cursorCleanups.set(actor, tracked);
    return tracked;
}
