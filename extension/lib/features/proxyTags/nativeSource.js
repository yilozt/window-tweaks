// Native window tag source for GNOME Shell 49+.
//
// Wayland tags arrive through xdg_toplevel_tag_manager_v1; the X11 helper
// sets _NET_WM_WINDOW_TAG, which Mutter exposes through the same property.
// Window identity changes need no fallback matching, and the no-op window
// bookkeeping keeps the same interface as the proxy tag source with zero
// extra work.

import {readNativeWindowTag} from '../../compat/tags.js';

export class NativeTagSource {
    constructor({onChange = null} = {}) {
        this._onChange = onChange;
    }

    enable() {}

    disable() {}

    tagFor(win) {
        return readNativeWindowTag(win);
    }

    addWindow(_win) {
        return [];
    }

    removeWindow(_win) {
        return [];
    }

    refreshWindow(_win) {
        return [];
    }
}
