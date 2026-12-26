// Pure enable policy for the X11 decoration helper.
//
// X11 windows only carry native tags on GNOME Shell 49+, the helper needs
// Xwayland through DISPLAY, and it cannot start without the bundled proxy
// binary. Return the skip reason for diagnostics, or null when it can start.

export function x11SkipReason({
    nativeTags = false,
    display = null,
    binary = false,
} = {}) {
    if (!nativeTags)
        return 'native window tags unavailable';
    if (!display)
        return 'no DISPLAY';
    if (!binary)
        return 'ssd-decoration-proxy binary not found';
    return null;
}
