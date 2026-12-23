// Pure grab argument dispatch for the Meta.Window.begin_grab_op changes.
// Runtime: none (pure).

/** Extract only the timestamp needed by the modern grab signature. */
export function grabEventTimestamp(event) {
    try {
        if (typeof event?.get_time === 'function')
            return event.get_time();
    } catch (_e) {
        // A closing event may refuse the property.
    }
    return 0;
}

/** Extract the fields needed for a grab from a Clutter event. */
export function grabEventInfo(event) {
    let device = null;
    try {
        if (typeof event?.get_device === 'function')
            device = event.get_device();
    } catch (_e) {
        device = null;
    }
    return {device, timestamp: grabEventTimestamp(event)};
}

/** Build the argument list after the window for either grab signature. */
export function buildGrabOpArgs({
    modernGrab,
    op,
    device = null,
    timestamp = 0,
    sprite = null,
    posHint = null,
}) {
    if (modernGrab)
        return [op, sprite ?? null, timestamp ?? 0, posHint ?? null];
    return [op, device ?? null, null, timestamp ?? 0, posHint ?? null];
}
