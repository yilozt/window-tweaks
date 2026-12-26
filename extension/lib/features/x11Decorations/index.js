// X11 decoration helper lifecycle feature.
//
// On GNOME Shell 49+ the decoration proxy binary can also manage Xwayland
// windows: it clears Mutter's X11 frame and sets the same native tag property
// the Shell already tracks for Wayland toplevels. The helper always stops on
// disable so X11 windows regain Mutter's decorations, whether the disable was
// confirmed or bypassed the confirmation dialog.

import GLib from 'gi://GLib';

import {debugLog} from '../../infra/log.js';
import {supportsNativeWindowTags} from '../../compat/tags.js';
import {Feature} from '../feature.js';
import {proxyBinary} from '../proxy/process.js';
import {x11SkipReason} from './gating.js';
import {startX11Decorations, stopX11Decorations} from './process.js';

export class X11DecorationsFeature extends Feature {
    static id = 'x11Decorations';

    enable(ctx) {
        super.enable(ctx);
        const binary = proxyBinary(ctx.extensionPath);
        const available = Boolean(binary) &&
            GLib.file_test(binary, GLib.FileTest.IS_REGULAR) &&
            GLib.file_test(binary, GLib.FileTest.IS_EXECUTABLE);
        const reason = x11SkipReason({
            nativeTags: supportsNativeWindowTags,
            display: GLib.getenv('DISPLAY'),
            binary: available,
        });
        if (reason) {
            debugLog(`[window-tweaks] x11 decorations skipped: ${reason}`);
            return;
        }
        startX11Decorations(binary);
    }

    disable() {
        stopX11Decorations();
        super.disable();
    }
}
