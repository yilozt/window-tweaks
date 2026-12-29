// Legacy pointer cursor simulation for GNOME Shell 46-49.
//
// Those Shell versions have no per-actor Clutter cursor type. The resize
// handles instead ask the global display to show a Meta.Cursor while the
// pointer is over the actor, restoring the default on leave, hide and destroy.
// On a pure X11 compositor the pointer normally sits over Mutter's guard
// window when the client's ShapeInput hole exposes the handle; temporarily
// track that handle in the Shell stage input region so the stage window
// receives the pointer and its cursor actually changes on hover.

import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {legacyCursorNameCandidates} from '../compat/cursorPure.js';
import {createStageInputTracker} from '../compat/stageInputPure.js';

const legacyCursorValues = new Map();
let legacyCursorOwner = null;
let legacyCursorShown = null;
let legacyDefaultCursorValue = null;
let legacyX11Compositor = null;

function legacyCompositorIsX11() {
    if (legacyX11Compositor !== null)
        return legacyX11Compositor;
    try {
        legacyX11Compositor =
            typeof Meta.is_wayland_compositor === 'function' &&
            !Meta.is_wayland_compositor();
    } catch (_e) {
        legacyX11Compositor = false;
    }
    return legacyX11Compositor;
}

const legacyStageInput = createStageInputTracker({
    getLayout: () => Main.layoutManager,
    isX11: legacyCompositorIsX11,
});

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
    const ids = [];
    const cleanup = () => {
        if (legacyCursorOwner === actor) {
            legacyCursorOwner = null;
            legacyCursorShown = null;
            try {
                global.display.set_cursor(legacyDefaultCursor());
            } catch (_e) {
                // The display can be gone during shutdown.
            }
        }
        legacyStageInput.release(actor);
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
        if (legacyCursorOwner !== actor || legacyCursorShown !== cursor) {
            legacyCursorOwner = actor;
            legacyCursorShown = cursor;
            try {
                global.display.set_cursor(cursor);
            } catch (_e) {
                // Ignore a display that is shutting down.
            }
        }
        if (legacyCompositorIsX11())
            legacyStageInput.sync(actor);
    };
    const hide = () => {
        if (legacyCursorOwner === actor) {
            legacyCursorOwner = null;
            legacyCursorShown = null;
            try {
                global.display.set_cursor(legacyDefaultCursor());
            } catch (_e) {
                // Ignore a display that is shutting down.
            }
        }
        legacyStageInput.release(actor);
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
        [actor, actor.connect('notify::mapped', () => {
            if (!actor.mapped)
                hide();
        })],
        [actor, actor.connect('destroy', () => cleanup())]);
    return cleanup;
}
