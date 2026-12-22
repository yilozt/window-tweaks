// Clutter backend/context and window grab calls across Shell 46-51.
// Runtime: imports runtime.js (CAPS) and Clutter; pure argument dispatch lives
// in shellPure.js.

import Clutter from 'gi://Clutter';

import {CAPS} from './runtime.js';
import {
    buildGrabOpArgs,
    grabEventInfo,
    grabEventTimestamp,
} from './shellPure.js';

/**
 * The Clutter backend for an actor, or the default backend on 46. The version
 * table selects the actor-context family; the runtime method probe is
 * authoritative if the binding is missing for any reason.
 */
export function getClutterBackend(actor = null) {
    if (CAPS.actorContext) {
        const source = actor ?? global.stage;
        if (typeof source?.get_context === 'function') {
            const backend = source.get_context()?.get_backend?.();
            if (backend)
                return backend;
        }
    }
    return Clutter.get_default_backend?.() ?? null;
}

/** The Cogl context behind an actor, or the stage's on 47+. */
export function getCoglContext(actor = null) {
    const backend = getClutterBackend(actor);
    return backend?.get_cogl_context?.() ?? null;
}

/** The pointer sprite for a grab; only 49+ has ClutterBackend.get_sprite. */
export function getGrabSprite(event) {
    if (!CAPS.modernGrab)
        return null;
    try {
        const backend = getClutterBackend();
        return backend?.get_sprite?.(global.stage, event) ?? null;
    } catch (_e) {
        return null;
    }
}

/**
 * Start a window grab with the signature matching the running Shell:
 * 46-48 take (op, device, sequence, timestamp, pos_hint), while 49+ take
 * (op, sprite, timestamp, pos_hint).
 */
export function beginGrabOp(win, op, event) {
    if (CAPS.modernGrab) {
        // The modern signature takes a sprite, not a device: skip the
        // unnecessary event.get_device() query.
        const sprite = getGrabSprite(event);
        return win.begin_grab_op(...buildGrabOpArgs({
            modernGrab: true,
            op,
            timestamp: grabEventTimestamp(event),
            sprite,
        }));
    }
    const {device, timestamp} = grabEventInfo(event);
    return win.begin_grab_op(...buildGrabOpArgs({
        modernGrab: false,
        op,
        device,
        timestamp,
    }));
}
