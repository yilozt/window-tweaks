// Pure grab argument dispatch for the Meta.Window.begin_grab_op changes.

/** Extract the fields needed for a grab from a Clutter event. */
export function grabEventInfo(event) {
    let device = null;
    let timestamp = 0;
    try {
        if (typeof event?.get_device === 'function')
            device = event.get_device();
    } catch (_e) {
        device = null;
    }
    try {
        if (typeof event?.get_time === 'function')
            timestamp = event.get_time();
    } catch (_e) {
        timestamp = 0;
    }
    return {device, timestamp};
}

/** Build the argument list after the window for either grab signature. */
export function buildGrabOpArgs({
    modernGrab,
    op,
    device = null,
    timestamp = 0,
    sprite = null,
}) {
    if (modernGrab)
        return [op, sprite ?? null, timestamp ?? 0, null];
    return [op, device ?? null, null, timestamp ?? 0, null];
}
