// Native window tag source for GNOME Shell 49+.
//
// Wayland tags arrive through xdg_toplevel_tag_manager_v1; the X11 helper
// sets _NET_WM_WINDOW_TAG, which Mutter exposes through the same property.
// The proxy tag channel still publishes the Wayland proxy's per-toplevel
// metadata on 49+ so the Shell can resolve the real client PID behind a
// proxied Wayland window (Mutter reports the proxy's PID). Matching it uses
// the same pure matcher as the 46-48 tag source.

import {readNativeWindowTag} from '../../compat/tags.js';
import {ProxyTagSource} from './proxySource.js';

export class NativeTagSource {
    constructor({onChange = null} = {}) {
        this._onChange = onChange;
        this._metadata = new ProxyTagSource({onChange});
    }

    enable() {
        this._metadata.enable();
    }

    disable() {
        this._metadata.disable();
    }

    tagFor(win) {
        return readNativeWindowTag(win);
    }

    clientPidFor(win) {
        return this._metadata.clientPidFor(win);
    }

    addWindow(win) {
        this._metadata.addWindow(win);
        return [];
    }

    removeWindow(win) {
        this._metadata.removeWindow(win);
        return [];
    }

    refreshWindow(win) {
        this._metadata.refreshWindow(win);
        return [];
    }
}
