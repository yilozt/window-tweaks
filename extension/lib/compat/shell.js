// Clutter backend/context and window grab calls across Shell 46-51.
// Runtime: imports runtime.js (CAPS) and Clutter; pure argument dispatch lives
// in shellPure.js.

import Clutter from 'gi://Clutter';
import Graphene from 'gi://Graphene';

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
 * Snapshot what a grab call needs from a live event. A deferred handoff
 * starts its grab after the pointer warp has landed, when the original event
 * is gone; the device and sprite objects outlive it.
 */
export function prepareGrabOp(event) {
    if (CAPS.modernGrab) {
        // The modern signature takes a sprite, not a device. Mutter asserts
        // on a null sprite, so refuse the grab and let the caller abort the
        // handoff.
        const sprite = getGrabSprite(event);
        if (!sprite)
            return null;
        return {modern: true, sprite, timestamp: grabEventTimestamp(event)};
    }
    const {device, timestamp} = grabEventInfo(event);
    return {modern: false, device, timestamp};
}

/**
 * Start a window grab with the signature matching the running Shell:
 * 46-48 take (op, device, sequence, timestamp, pos_hint), while 49+ take
 * (op, sprite, timestamp, pos_hint). A pos_hint lets a drag start from a
 * point other than the current pointer, which the reserved titlebar needs:
 * Mutter's drag anchors a pointer above the client rect at the top edge, so
 * the caller passes the client top it wants the grab to track.
 */
export function beginPreparedGrabOp(win, op, prepared, point = null) {
    const posHint = point
        ? new Graphene.Point({x: Math.round(point.x), y: Math.round(point.y)})
        : null;
    if (prepared.modern) {
        return win.begin_grab_op(...buildGrabOpArgs({
            modernGrab: true,
            op,
            timestamp: prepared.timestamp,
            sprite: prepared.sprite,
            posHint,
        }));
    }
    return win.begin_grab_op(...buildGrabOpArgs({
        modernGrab: false,
        op,
        device: prepared.device,
        timestamp: prepared.timestamp,
        posHint,
    }));
}

/** Convenience wrapper that snapshots the live event and starts the grab. */
export function beginGrabOp(win, op, event, point = null) {
    const prepared = prepareGrabOp(event);
    if (!prepared)
        return false;
    return beginPreparedGrabOp(win, op, prepared, point);
}

/**
 * Warp the pointer to a stage position. The reserved titlebar sits above the
 * client rect, where Mutter's move grab clamps the anchor to the first client
 * pixel; moving the pointer onto that pixel lets the grab track the cursor
 * without a jump. Clutter.Seat.warp_pointer exists on Shell 46-51.
 */
export function warpPointer(x, y) {
    const backend = getClutterBackend();
    const seat = backend?.get_default_seat?.();
    seat?.warp_pointer?.(Math.round(x), Math.round(y));
}
