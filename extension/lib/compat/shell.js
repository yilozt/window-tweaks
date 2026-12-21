// Clutter backend/context and window grab calls across Shell 46-51.

import Clutter from 'gi://Clutter';

import {CAPS} from './runtime.js';
import {buildGrabOpArgs, grabEventInfo} from './shellPure.js';

/** The Clutter backend for an actor, or the default backend on 46. */
export function getClutterBackend(actor = null) {
    if (CAPS.actorContext) {
        const source = actor ?? global.stage;
        return source.get_context().get_backend();
    }
    return Clutter.get_default_backend();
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
    const {device, timestamp} = grabEventInfo(event);
    const sprite = CAPS.modernGrab ? getGrabSprite(event) : null;
    const args = buildGrabOpArgs({
        modernGrab: CAPS.modernGrab,
        op,
        device,
        timestamp,
        sprite,
    });
    return win.begin_grab_op(...args);
}
