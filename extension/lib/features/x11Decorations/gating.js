// Pure enable policy for the X11 decoration helper.
//
// The feature list already gates GNOME Shell 49+; the helper still needs the
// user's setting, Xwayland through DISPLAY and the bundled proxy binary.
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
