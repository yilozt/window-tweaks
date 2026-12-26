// Native window tag compatibility across Shell 46-51.
//
// Runtime: imports runtime.js (CAPS). GNOME Shell 49+ implements
// xdg_toplevel_tag_manager_v1 and exposes Meta.Window.get_tag(); X11 windows
// reach the same property through _NET_WM_WINDOW_TAG. Older versions have no
// native tag API. The proxy tag-channel backend lives in features/proxyTags/
// and keeps its matching logic in core/tagMatcher.js. The X11 decoration
// helper runs on all supported 46-51 Shells: 46-48 receive its entries over
// the tag channel, 49-51 through the native tag property.

import {CAPS} from './runtime.js';

/** Whether the running Shell delivers window tags through xdg_toplevel_tag_manager_v1. */
export const supportsNativeWindowTags = Boolean(CAPS.nativeWindowTags);

/** Whether the Shell supports X11/XWayland decoration takeover (46-51). */
export const supportsX11Decorations = Boolean(CAPS.x11Decorations);

/** Read Meta.Window.get_tag() on 49+, or null on older Shells / closing windows. */
export function readNativeWindowTag(win) {
    if (!supportsNativeWindowTags)
        return null;
    try {
        return win?.get_tag?.() ?? null;
    } catch (_e) {
        return null;
    }
}
