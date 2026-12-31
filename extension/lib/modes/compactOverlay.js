// Compact overlay titlebar mode used by the built-in Steam game rule when
// the user's chrome mode is Compact titlebar.
//
// The frame follows the whole client rectangle, so the game keeps its full
// content area. Over it draws the compact titlebar style: a 16 px full-width
// strip with the centred three-dot drag handle and the compact window-actions
// popup, while normal title, icon and window controls stay hidden. It uses
// hover-transparent visibility, so the built-in rule's autoHide: false keeps
// the strip always visible and a user autoHide override still works.

import {BorderMode, COMPACT_TITLEBAR_HEIGHT} from './border.js';
import {HoverTransparentMode} from './hoverTransparent.js';
import {TITLEBAR_BEHAVIOR} from '../core/mode.js';

export class CompactOverlayMode extends HoverTransparentMode {
    static id = 'compact-overlay';
    static reserveStrip = false;
    static policy = Object.freeze({
        ...HoverTransparentMode.policy,
        border: true,
        normalTitlebarBehavior: TITLEBAR_BEHAVIOR.COMPACT_OVERLAY,
        tiledTitlebarBehavior: 'inherit',
    });

    static barHeight(_settings) {
        return COMPACT_TITLEBAR_HEIGHT;
    }

    build(ctx) {
        HoverTransparentMode.prototype.build.call(this, ctx);
        BorderMode.prototype.apply.call(this, ctx);
    }

    apply(ctx) {
        BorderMode.prototype.apply.call(this, ctx);
        HoverTransparentMode.prototype.apply.call(this, ctx);
    }
}
