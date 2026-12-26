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
 * a live helper process qualify (`available` must be `x11HelperAlive()`, not
 * merely the configured `x11DecorationsActive()` state); unsupported Shells,
 * the setting off and a dead/restarting helper keep Mutter's normal
 * skip-taskbar behavior until eligibility changes.
 */
export function x11DialogWatchAllowed({
    enabled = false,
    supported = false,
    available = true,
} = {}) {
    return Boolean(enabled) && Boolean(supported) && Boolean(available);
}

/**
 * Whether an X11 dialog may bypass Mutter's skip-taskbar flag. The helper
 * only accepts skip-taskbar dialogs with a resolving transient parent, so
 * parentless skip-taskbar dialogs stay with Mutter like the rest of its
 * ignore set.
 */
export function x11DialogWatchBypass({
    enabled = false,
    supported = false,
    available = true,
    transient = false,
} = {}) {
    return x11DialogWatchAllowed({enabled, supported, available}) &&
        Boolean(transient);
}
