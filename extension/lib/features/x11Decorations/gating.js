// Pure enable policy for the X11 decoration helper.
//
// The feature list gates supported Shell versions; the helper still needs
// the user's setting, Xwayland through DISPLAY and the bundled proxy binary.
// Return the skip reason for diagnostics, or null when it can start.

export function x11SkipReason({
    enabled = false,
    display = null,
    binary = false,
} = {}) {
    if (!enabled)
        return 'disabled';
    if (!display)
        return 'no DISPLAY';
    if (!binary)
        return 'ssd-decoration-proxy binary not found';
    return null;
}

/**
 * Whether transient X11 dialogs that Mutter marks skip-taskbar must stay
 * watched for Shell takeover. Only supported Shells with the setting on and
 * an active helper qualify; unsupported Shells and the setting off keep
 * Mutter's normal skip-taskbar behavior.
 */
export function x11DialogWatchAllowed({
    enabled = false,
    supported = false,
    available = true,
} = {}) {
    return Boolean(enabled) && Boolean(supported) && Boolean(available);
}
