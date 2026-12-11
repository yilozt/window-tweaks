// The frame of one tagged window.
//
// Model A: the client keeps its content, and the frame reserves a titlebar
// strip above it. The window is moved down once by TITLEBAR_HEIGHT and the
// frame actor fills the strip plus the content rectangle (the content part is
// hidden behind the client's own actor, which sits directly above the frame).

import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export const TAG_SSD = 'ssd-frame:ssd';
export const TITLEBAR_HEIGHT = 37;

const ICON_SIZE = 16;
const CLICK_DISTANCE = 12;
const DOUBLE_CLICK_MS = 300;

/**
 * A frame is created only once a window carries the SSD tag. It owns:
 *   - the titlebar actor (input: drag, double-click, window buttons),
 *   - the frame background behind the client (currently transparent),
 *   - the window-signal handlers that keep the geometry in sync.
 *
 * `window_group` stacking is the tracker's job; the frame only re-inserts
 * itself when the client actor is known.
 */
export class Frame {
    constructor(win, actor) {
        this.win = win;
        this.clientActor = actor;
        this.reserved = false;
        this._lastPress = null;
        this._destroyed = false;

        this.actor = new St.Widget({
            style_class: 'ssd-frame',
            reactive: false,
            layout_manager: new Clutter.FixedLayout(),
        });

        this.titlebar = new St.BoxLayout({
            style_class: 'ssd-frame-titlebar',
            reactive: true,
            x_expand: true,
        });
        this.actor.add_child(this.titlebar);

        // Only this box starts a move grab. The window controls are a sibling,
        // so their presses never reach the drag handler.
        this.dragBox = new St.BoxLayout({
            style_class: 'ssd-frame-drag',
            reactive: true,
            x_expand: true,
        });
        this.titlebar.add_child(this.dragBox);

        this.icon = this._makeIcon();
        this.dragBox.add_child(this.icon);

        this.title = new St.Label({
            text: this._title(),
            style_class: 'ssd-frame-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this.dragBox.add_child(this.title);

        this.controls = new St.BoxLayout({
            style_class: 'ssd-frame-controls',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.minimizeButton = this._button('window-minimize-symbolic',
            'ssd-frame-minimize', () => this.win.minimize());
        this.maximizeButton = this._button(this._maximizeIcon(),
            'ssd-frame-maximize', () => this._toggleMaximize());
        this.closeButton = this._button('window-close-symbolic',
            'ssd-frame-close', () => this.win.delete(global.get_current_time()));
        this.controls.add_child(this.minimizeButton);
        this.controls.add_child(this.maximizeButton);
        this.controls.add_child(this.closeButton);
        this.titlebar.add_child(this.controls);

        this.dragBox.connect('button-press-event',
            (_actor, event) => this._onPress(event));

        win.connectObject(
            'position-changed', () => this._layout(),
            'size-changed', () => this._layout(),
            'notify::title', () => this.title.set_text(this._title()),
            'notify::appears-focused', () => this._syncFocus(),
            'notify::minimized', () => this.sync(),
            'notify::fullscreen', () => this.sync(),
            'notify::maximized-horizontally', () => this.sync(),
            'notify::maximized-vertically', () => this.sync(),
            'workspace-changed', () => this.sync(),
            'unmanaged', () => this.destroy(),
            this);

        global.window_group.add_child(this.actor);

        this._reserve();
        this._layout();
        this._syncFocus();
        this.sync();

        console.log(`[ssd-frame-shell] decorate ${win.get_id()} ` +
            `"${this._title()}" tag=${TAG_SSD}`);
    }

    /** Put the frame directly below its client actor. */
    restack() {
        if (this._destroyed || !this.actor)
            return;
        if (this.actor.get_parent() !== global.window_group)
            return;
        const actor = this.win.get_compositor_private();
        if (!actor || actor.get_parent() !== global.window_group)
            return;
        try {
            global.window_group.set_child_below_sibling(this.actor, actor);
        } catch (_e) {
            // Window actors move between groups during overview transitions.
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._endDrag();
        try {
            this.win.disconnectObject(this);
        } catch (_e) {
            // already gone
        }
        this.actor?.destroy();
        this.actor = null;
        this.titlebar = null;
        this.title = null;
        this.controls = null;
        this.dragBox = null;
        this.icon = null;
    }

    /** Move the window back up if the tag disappears before unmanage. */
    release() {
        if (this._destroyed)
            return;
        if (this.reserved && !this.win.is_maximized() &&
            !this.win.is_fullscreen() && !this.win.minimized) {
            const r = this.win.get_frame_rect();
            this.win.move_frame(true, r.x, r.y - TITLEBAR_HEIGHT);
        }
        this.destroy();
    }

    _reserve() {
        if (this.reserved)
            return;
        if (this.win.is_maximized() || this.win.is_fullscreen() ||
            this.win.minimized)
            return;
        const r = this.win.get_frame_rect();
        this.win.move_frame(true, r.x, r.y + TITLEBAR_HEIGHT);
        this.reserved = true;
        console.log(`[ssd-frame-shell] reserve ${this.win.get_id()} ` +
            `y ${r.y} -> ${r.y + TITLEBAR_HEIGHT}`);
    }

    _layout() {
        if (this._destroyed)
            return;
        const r = this.win.get_frame_rect();
        const width = Math.max(1, r.width);
        const height = Math.max(1, r.height);
        this.actor.set_position(r.x, r.y - TITLEBAR_HEIGHT);
        this.actor.set_size(width, height + TITLEBAR_HEIGHT);
        this.titlebar.set_position(0, 0);
        this.titlebar.set_size(width, TITLEBAR_HEIGHT);
        const key = `${r.x},${r.y},${width}x${height}`;
        if (this._lastLayout !== key) {
            this._lastLayout = key;
            console.log(`[ssd-frame-shell] layout ${this.win.get_id()} ` +
                `${r.x},${r.y - TITLEBAR_HEIGHT} ${width}x${height + TITLEBAR_HEIGHT}`);
        }
    }

    _syncFocus() {
        if (this._destroyed)
            return;
        if (this.win.appears_focused)
            this.titlebar.add_style_class_name('ssd-frame-focused');
        else
            this.titlebar.remove_style_class_name('ssd-frame-focused');
    }

    sync() {
        if (this._destroyed)
            return;
        const win = this.win;
        const visible = !win.minimized && !win.is_fullscreen() &&
            !win.is_maximized() && !Main.overview.visible &&
            win.showing_on_its_workspace();
        if (this.actor.visible !== visible) {
            console.log(`[ssd-frame-shell] state ${this.win.get_id()} ` +
                `visible=${visible} overview=${Main.overview.visible} ` +
                `workspace=${this.win.showing_on_its_workspace()} ` +
                `max=${this.win.is_maximized()} full=${this.win.is_fullscreen()} ` +
                `min=${this.win.minimized}`);
        }
        this.actor.visible = visible;
        this.maximizeButton.child.icon_name = this._maximizeIcon();
        this._layout();
    }

    _onPress(event) {
        if (this._destroyed || event.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        const time = event.get_time();
        if (this._lastPress &&
            time - this._lastPress.time < DOUBLE_CLICK_MS &&
            Math.abs(x - this._lastPress.x) < CLICK_DISTANCE &&
            Math.abs(y - this._lastPress.y) < CLICK_DISTANCE) {
            this._lastPress = null;
            this._toggleMaximize();
            return Clutter.EVENT_STOP;
        }
        this._lastPress = {time, x, y};

        try {
            this.win.activate(global.get_current_time());
            this._startDrag(event);
        } catch (e) {
            console.log(`[ssd-frame-shell] drag failed: ${e}`);
        }
        return Clutter.EVENT_STOP;
    }

    // A Mutter move grab anchors the pointer inside the client's frame, and
    // the titlebar is outside that rectangle; the first motion would pull the
    // content top to the pointer. Move the window ourselves instead, keeping
    // the pointer where it was grabbed. Snapping and edge tiling are P1.
    _startDrag(event) {
        const [x, y] = event.get_coords();
        const rect = this.win.get_frame_rect();
        this._drag = {x, y, winX: rect.x, winY: rect.y};
        try {
            this._grab = global.stage.grab(this.dragBox);
        } catch (_e) {
            this._grab = null;
        }
        if (!this._grab) {
            // Last resort: let Mutter move the window, accepting the offset.
            let sprite = null;
            try {
                const backend = global.stage.get_context().get_backend();
                sprite = backend.get_sprite(global.stage, event);
            } catch (_e) {
                // null sprite
            }
            this.win.begin_grab_op(Meta.GrabOp.MOVING, sprite,
                event.get_time(), null);
            return;
        }
        this._motionId = this.dragBox.connect('motion-event',
            (_actor, motion) => this._onMotion(motion));
        this._releaseId = this.dragBox.connect('button-release-event',
            () => this._endDrag());
    }

    _onMotion(event) {
        if (!this._drag || this._destroyed)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        this.win.move_frame(true,
            Math.round(this._drag.winX + x - this._drag.x),
            Math.round(this._drag.winY + y - this._drag.y));
        return Clutter.EVENT_STOP;
    }

    _endDrag() {
        if (this._motionId) {
            this.dragBox?.disconnect(this._motionId);
            this._motionId = 0;
        }
        if (this._releaseId) {
            this.dragBox?.disconnect(this._releaseId);
            this._releaseId = 0;
        }
        this._grab?.dismiss();
        this._grab = null;
        this._drag = null;
    }

    _toggleMaximize() {
        if (this.win.is_maximized())
            this.win.unmaximize();
        else
            this.win.maximize();
    }

    _maximizeIcon() {
        return this.win.is_maximized()
            ? 'window-restore-symbolic'
            : 'window-maximize-symbolic';
    }

    _button(iconName, styleClass, callback) {
        const button = new St.Button({
            style_class: `ssd-frame-button ${styleClass}`,
            reactive: true,
            track_hover: true,
            can_focus: false,
            child: new St.Icon({icon_name: iconName, icon_size: 14}),
        });
        button.connect('clicked', callback);
        return button;
    }

    _makeIcon() {
        try {
            const app = Shell.WindowTracker.get_default()
                .get_window_app(this.win);
            if (app) {
                const icon = app.create_icon_texture(ICON_SIZE);
                icon.y_align = Clutter.ActorAlign.CENTER;
                icon.add_style_class_name('ssd-frame-icon');
                return icon;
            }
        } catch (_e) {
            // fall through to the generic icon
        }
        return new St.Icon({
            icon_name: 'application-x-executable-symbolic',
            icon_size: ICON_SIZE,
            style_class: 'ssd-frame-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
    }

    _title() {
        return this.win.get_title() || this.win.get_wm_class() || '';
    }
}
