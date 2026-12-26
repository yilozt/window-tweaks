// Fullscreen escape handle for the compact border mode.
//
// Native fullscreen hides the frame and its reserved strip, so the border
// mode's three-dot menu would otherwise be unreachable. While a border-mode
// window is fullscreen, a small floating dots pill sits at the top centre of
// the monitor: it peeks briefly when fullscreen starts, hides, and reappears
// when the pointer reaches the top edge or the handle itself. Clicking it is
// the frame's normal compact popup trigger; the popup then offers the
// fullscreen toggle back out.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {boxLayout} from '../compat/layout.js';
import {
    connectThemeSignals,
    currentThemeMode,
    disconnectThemeSignals,
} from '../compat/theme.js';
import {debugLog} from '../infra/log.js';

const HANDLE_WIDTH = 44;
const HANDLE_HEIGHT = 20;
const TOP_MARGIN = 6;
const DOT_SIZE = 3;
const DOT_GAP = 3;
const EDGE_TRIGGER = 6;
const CORRIDOR_PAD = 24;
const HIT_PAD = 10;
const PEEK_MS = 2000;
const FADE_MS = 120;

function nowMs() {
    return GLib.get_monotonic_time() / 1000;
}

export class FullscreenHandle {
    /**
     * @param {object} options
     * @param {Meta.Window} options.win
     * @param {() => void} options.onClick open the compact popup
     * @param {() => boolean} options.isMenuOpen keep the handle while
     *   its popup is open
     * @param {() => boolean} options.animationsEnabled reduced-motion policy
     * @param {() => boolean} options.isDestroyed frame teardown guard
     */
    constructor(options = {}) {
        this._win = options.win ?? null;
        this._onClick = options.onClick ?? null;
        this._isMenuOpen = options.isMenuOpen ?? (() => false);
        this._animationsEnabled =
            options.animationsEnabled ?? (() => true);
        this._isDestroyed = options.isDestroyed ?? (() => false);

        this._actor = null;
        this._dots = [];
        this._themeRecords = [];
        this._themeMode = null;
        this._active = false;
        this._rect = null;
        this._monitor = null;
        this._scale = 1;
        this._wantedVisible = false;
        this._peekUntil = 0;
        this._visibilityGen = 0;
    }

    get active() {
        return this._active;
    }

    /** The visible pill rectangle, used as the compact popup anchor. */
    get rect() {
        return this._active && this._rect ? {...this._rect} : null;
    }

    /** Enter or update fullscreen state using the monitor rectangle. */
    activate(rect, scale = 1) {
        if (this._isDestroyed() || !rect ||
            !(rect.width > 0) || !(rect.height > 0)) {
            this.deactivate();
            return;
        }
        const first = !this._active;
        this._active = true;
        this._monitor = {x: rect.x, y: rect.y,
            width: rect.width, height: rect.height};
        this._scale = Number.isFinite(scale) && scale > 0 ? scale : 1;
        this._ensureActor();
        this._applyTheme();
        this._sizeDots();
        this._position();
        if (first) {
            this._peekUntil = nowMs() + PEEK_MS;
            this._show('fullscreen handle');
        }
    }

    deactivate() {
        if (!this._active && !this._wantedVisible)
            return;
        const wasActive = this._active;
        this._active = false;
        this._peekUntil = 0;
        this._hideNow();
        if (wasActive && this._win?.get_id)
            debugLog(`[window-tweaks] fullscreen handle ` +
                `${this._win.get_id()} off`);
    }

    /**
     * Poll result for the fullscreen frame. The top edge of the monitor or
     * the handle's own corridor reveals it; it stays while its popup is open.
     */
    updatePointer(x, y) {
        if (!this._active || !this._actor)
            return;
        if (this._isDestroyed() || !global.window_group.visible) {
            this._hideNow();
            return;
        }
        const peek = nowMs() < this._peekUntil;
        if (peek || this._isMenuOpen() || this._isTrigger(x, y))
            this._show('fullscreen handle reveal');
        else
            this._hideAnimated();
    }

    destroy() {
        disconnectThemeSignals(this._themeRecords);
        this._themeRecords = [];
        this._visibilityGen++;
        if (this._actor) {
            this._actor.remove_all_transitions();
            this._actor.destroy();
            this._actor = null;
        }
        this._dots = [];
        this._active = false;
        this._rect = null;
        this._monitor = null;
        this._wantedVisible = false;
        this._win = null;
        this._onClick = null;
        this._isMenuOpen = null;
        this._animationsEnabled = null;
        this._isDestroyed = null;
    }

    _ensureActor() {
        if (this._actor)
            return;
        const dots = new St.BoxLayout(boxLayout({
            style_class: 'ssd-frame-dots',
            reactive: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        for (let i = 0; i < 3; i++) {
            const dot = new St.Widget({
                style_class: 'ssd-frame-dot',
                reactive: false,
            });
            dots.add_child(dot);
            this._dots.push(dot);
        }
        const actor = new St.Button({
            style_class: 'ssd-fullscreen-handle',
            reactive: true,
            track_hover: true,
            can_focus: false,
            visible: false,
            opacity: 0,
            accessible_name: 'Window actions',
            child: dots,
        });
        actor.connect('clicked', () => {
            if (this._isDestroyed())
                return;
            debugLog(`[window-tweaks] fullscreen handle ` +
                `${this._win?.get_id?.() ?? 0} click`);
            this._onClick?.();
        });
        global.window_group.add_child(actor);
        this._actor = actor;
        this._themeRecords = connectThemeSignals(St.Settings.get(),
            () => this._applyTheme());
    }

    _applyTheme() {
        if (!this._actor)
            return;
        const mode = currentThemeMode();
        if (mode === this._themeMode)
            return;
        this._themeMode = mode;
        for (const name of ['ssd-frame-light', 'ssd-frame-dark',
            'ssd-frame-hc'])
            this._actor.remove_style_class_name(name);
        this._actor.add_style_class_name(`ssd-frame-${mode}`);
    }

    _sizeDots() {
        const size = Math.max(2, Math.round(DOT_SIZE * this._scale));
        for (const dot of this._dots)
            dot.set_size(size, size);
        const dots = this._actor?.get_child?.();
        if (dots?.set_style)
            dots.set_style(`spacing: ${DOT_GAP}px;`);
    }

    _position() {
        if (!this._actor || !this._monitor)
            return;
        const width = HANDLE_WIDTH;
        const height = HANDLE_HEIGHT;
        const left = Math.round(
            this._monitor.x + (this._monitor.width - width) / 2);
        const top = Math.round(this._monitor.y + TOP_MARGIN);
        this._rect = {x: left, y: top, width, height};
        this._actor.set_position(left, top);
        this._actor.set_size(width, height);
    }

    _isTrigger(x, y) {
        const monitor = this._monitor;
        const rect = this._rect;
        if (!monitor || !rect)
            return false;
        if (x < monitor.x || x >= monitor.x + monitor.width ||
            y < monitor.y || y >= monitor.y + monitor.height)
            return false;
        if (y < monitor.y + EDGE_TRIGGER)
            return true;
        return x >= rect.x - HIT_PAD &&
            x <= rect.x + rect.width + HIT_PAD &&
            y <= rect.y + rect.height + CORRIDOR_PAD;
    }

    _show(label) {
        if (!this._actor)
            return;
        if (this._wantedVisible)
            return;
        this._wantedVisible = true;
        this._visibilityGen++;
        this._actor.remove_all_transitions();
        this._actor.visible = true;
        this._actor.reactive = true;
        try {
            const parent = this._actor.get_parent();
            if (parent === global.window_group)
                parent.set_child_above_sibling(this._actor, null);
        } catch (_e) {
            // The window group is tearing down.
        }
        if (!this._animationsEnabled()) {
            this._actor.opacity = 255;
        } else {
            this._actor.ease({
                opacity: 255,
                duration: FADE_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        if (label) {
            debugLog(`[window-tweaks] ${label} ` +
                `${this._win?.get_id?.() ?? 0} show ` +
                `${this._rect?.x ?? 0},${this._rect?.y ?? 0} ` +
                `${this._rect?.width ?? 0}x${this._rect?.height ?? 0}`);
        }
    }

    _hideAnimated() {
        if (!this._actor || !this._wantedVisible)
            return;
        this._wantedVisible = false;
        this._visibilityGen++;
        const gen = this._visibilityGen;
        this._actor.reactive = false;
        this._actor.remove_all_transitions();
        if (!this._animationsEnabled()) {
            this._finishHide();
            return;
        }
        this._actor.ease({
            opacity: 0,
            duration: FADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (gen !== this._visibilityGen)
                    return;
                this._finishHide();
            },
        });
    }

    _hideNow() {
        if (!this._actor) {
            this._wantedVisible = false;
            return;
        }
        this._visibilityGen++;
        this._wantedVisible = false;
        this._actor.remove_all_transitions();
        this._finishHide();
    }

    _finishHide() {
        if (!this._actor)
            return;
        const wasVisible = this._actor.visible;
        this._actor.opacity = 0;
        this._actor.visible = false;
        this._actor.reactive = false;
        if (wasVisible && this._active && this._win?.get_id)
            debugLog(`[window-tweaks] fullscreen handle ` +
                `${this._win.get_id()} hide`);
    }
}
