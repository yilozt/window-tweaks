// Native window tag source for GNOME Shell 49+.
//
// The tag is delivered by xdg_toplevel_tag_manager_v1, so window identity
// changes need no fallback matching. The no-op window bookkeeping keeps the
// same interface as the proxy tag source with zero extra work.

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
