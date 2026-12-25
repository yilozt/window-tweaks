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
 * Snapshot what a grab call needs from a live event. The device and sprite
 * objects outlive the event for the duration of the grab.
 */
export function prepareGrabOp(event) {
    if (CAPS.modernGrab) {
        // The modern signature takes a sprite, not a device. Mutter asserts
        // on a null sprite, so refuse the grab and let the caller abort it.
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
 * (op, sprite, timestamp, pos_hint). A pos_hint lets a grab use a point other
 * than the current pointer as its anchor.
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
