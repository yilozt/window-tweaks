// Opt-in test hook for the private headless test shell.
//
// It is only active when SSD_FRAME_TEST_HOOK=1. The hook exports a D-Bus
// interface on the shell's own connection (the private session bus owns
// org.gnome.Shell) and injects input through Clutter virtual devices. Input
// injection and Shell.Screenshot must happen inside the shell process; the
// public org.gnome.Shell.Screenshot API denies clients.
//
// This file is not part of the extension's normal behaviour: enable() returns
// immediately and logs nothing when the environment variable is unset.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const OBJECT_PATH = '/org/gnome/Shell/Extensions/SsdFrame/Test';
const IFACE_NAME = 'org.gnome.Shell.Extensions.SsdFrame.Test';

const IFACE_XML = `<node>
  <interface name="${IFACE_NAME}">
    <method name="GetInfo">
      <arg type="s" direction="out"/>
    </method>
    <method name="GetEnv">
      <arg type="s" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
    <method name="Spawn">
      <arg type="s" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="Focus">
      <arg type="s" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="Warmup">
      <arg type="b" direction="out"/>
    </method>
    <method name="ActivateMenu">
      <arg type="as" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="PointerMove">
      <arg type="d" direction="in"/>
      <arg type="d" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="PointerClick">
      <arg type="d" direction="in"/>
      <arg type="d" direction="in"/>
      <arg type="u" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="PointerButton">
      <arg type="u" direction="in"/>
      <arg type="b" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="Scroll">
      <arg type="d" direction="in"/>
      <arg type="d" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="Key">
      <arg type="u" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="KeyCombo">
      <arg type="s" direction="in"/>
      <arg type="u" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="SwitchWorkspace">
      <arg type="u" direction="in"/>
      <arg type="b" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="SetOverview">
      <arg type="b" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="SetTextDirection">
      <arg type="b" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="SetMinimized">
      <arg type="s" direction="in"/>
      <arg type="b" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="SetFullscreen">
      <arg type="s" direction="in"/>
      <arg type="b" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="SetMaximized">
      <arg type="s" direction="in"/>
      <arg type="b" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="SetMaximizeFlags">
      <arg type="s" direction="in"/>
      <arg type="b" direction="in"/>
      <arg type="b" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="WindowClose">
      <arg type="s" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="WindowMove">
      <arg type="s" direction="in"/>
      <arg type="i" direction="in"/>
      <arg type="i" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="CaptureStage">
      <arg type="s" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="CaptureWindow">
      <arg type="s" direction="in"/>
      <arg type="s" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
  </interface>
</node>`;

const FOCUS_TIMEOUT_MS = 1000;
const FOCUS_POLL_MS = 50;
const OVERVIEW_WAIT_MS = 150;
const WARMUP_WAIT_MS = 200;
const CAPTURE_SETTLE_MS = 250;

const MODIFIER_KEYSYMS = {
    shift: 0xffe1, // Shift_L
    ctrl: 0xffe3, // Control_L
    control: 0xffe3,
    alt: 0xffe9, // Alt_L
    super: 0xffeb, // Super_L
    meta: 0xffeb,
};

function rectToJson(rect) {
    if (!rect)
        return null;
    // Meta.Rectangle/Mtk.Rectangle are structs; serialize by hand so the
    // result stays plain JSON across shell versions.
    return {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
    };
}

function isNormalWindow(win) {
    return win.get_window_type() === Meta.WindowType.NORMAL &&
        !win.is_override_redirect();
}

// Focus/close/move actions should also reach a transient/modal Adw dialog.
function isActionableWindow(win) {
    const type = win.get_window_type();
    return !win.is_override_redirect() &&
        (type === Meta.WindowType.NORMAL ||
         type === Meta.WindowType.DIALOG ||
         type === Meta.WindowType.MODAL_DIALOG);
}

/**
 * First St.Label text under an actor. PanelMenu buttons keep their title in
 * a plain St.Label; using the actor avoids depending on private `_label`
 * fields across Shell versions.
 */
function firstLabelText(actor) {
    if (!actor)
        return '';
    if (actor instanceof St.Label)
        return actor.text ?? '';
    for (let child = actor.get_first_child?.(); child; child = child.get_next_sibling())
    {
        const text = firstLabelText(child);
        if (text)
            return text;
    }
    return '';
}

function styleClasses(actor) {
    const classes = actor?.get_style_class_name?.();
    return typeof classes === 'string' ? classes.split(/\s+/) : [];
}

function hasStyleClass(actor, name) {
    return styleClasses(actor).includes(name);
}

function popupItems(menu) {
    if (!menu)
        return [];
    try {
        if (typeof menu._getMenuItems === 'function')
            return menu._getMenuItems();
        return menu.box?.get_children?.() ?? [];
    } catch (_e) {
        return [];
    }
}

export class TestHook {
    constructor() {
        this._enabled = false;
        this._exported = null;
        this._pointer = null;
        this._keyboard = null;
        this._lastTimeUs = 0;
        this._deviceErrorLogged = false;
    }

    // ------------------------------------------------------------------
    // Lifecycle

    enable() {
        if (GLib.getenv('SSD_FRAME_TEST_HOOK') !== '1')
            return false;
        if (this._enabled)
            return true;

        // Shell.Screenshot's async methods are promisified by the shell itself
        // on startup on most builds; do it explicitly so our awaits work even
        // when this hook gets enabled before that code ran.
        try {
            Gio._promisify?.(Shell.Screenshot.prototype, 'screenshot');
            Gio._promisify?.(Shell.Screenshot.prototype, 'screenshot_window');
        } catch (e) {
            console.log(`[ssd-frame] test hook: screenshot promisify failed: ${e}`);
        }

        this._enabled = true;
        try {
            this._exported = Gio.DBusExportedObject.wrapJSObject(IFACE_XML, this);
            this._exported.export(Gio.DBus.session, OBJECT_PATH);
        } catch (e) {
            this._enabled = false;
            try {
                this._exported?.unexport();
            } catch (_e) {
                // never exported
            }
            this._exported = null;
            console.log(`[ssd-frame] test hook export failed: ${e}`);
            return false;
        }

        console.log('[ssd-frame] test hook ready');
        return true;
    }

    destroy() {
        // Safe to call when enable() never ran.
        if (!this._enabled && !this._exported)
            return;

        this._enabled = false;
        try {
            this._exported?.unexport();
        } catch (e) {
            console.log(`[ssd-frame] test hook unexport failed: ${e}`);
        }
        this._exported = null;

        // Follow the shell's own KeyboardController: run_dispose() releases
        // any buttons/keys still held instead of waiting for GC.
        for (const device of [this._pointer, this._keyboard]) {
            if (!device)
                continue;
            try {
                device.run_dispose();
            } catch (_e) {
                // already disposed
            }
        }
        this._pointer = null;
        this._keyboard = null;
        console.log('[ssd-frame] test hook disabled');
    }

    // ------------------------------------------------------------------
    // Introspection

    GetInfo() {
        if (!this._enabled)
            return '{}';
        try {
            return JSON.stringify(this._info());
        } catch (e) {
            console.log(`[ssd-frame] test hook GetInfo failed: ${e}`);
            return JSON.stringify({error: String(e)});
        }
    }

    _info() {
        const focus = global.display.focus_window;
        const [px, py] = global.get_pointer();
        const windows = global.display.list_all_windows()
            .filter(isNormalWindow)
            .map(win => ({
                id: win.get_id(),
                wm_class: win.get_wm_class() || '',
                wm_class_instance: win.get_wm_class_instance?.() || '',
                gtk_application_id: win.get_gtk_application_id?.() || '',
                gtk_unique_bus_name: win.get_gtk_unique_bus_name?.() || '',
                gtk_window_object_path: win.get_gtk_window_object_path?.() || '',
                gtk_application_object_path: win.get_gtk_application_object_path?.() || '',
                gtk_menubar_object_path: win.get_gtk_menubar_object_path?.() || '',
                gtk_app_menu_object_path: win.get_gtk_app_menu_object_path?.() || '',
                sandboxed_app_id: win.get_sandboxed_app_id?.() || '',
                title: win.get_title() || '',
                tag: win.get_tag?.() || '',
                app_id: this._appId(win),
                pid: win.get_pid ? win.get_pid() : 0,
                monitor: win.get_monitor(),
                frame_rect: rectToJson(win.get_frame_rect()),
                buffer_rect: rectToJson(win.get_buffer_rect()),
                focused: win === focus,
                maximized: win.is_maximized(),
                fullscreen: win.is_fullscreen(),
                minimized: Boolean(win.minimized),
                effect_count: win.get_compositor_private?.()
                    ?.get_effects?.().length ?? 0,
                content_radii: (() => {
                    const effects = win.get_compositor_private?.()
                        ?.get_effects?.() ?? [];
                    const effect = effects.find(item =>
                        item?._uniforms?.get?.('radii'));
                    return effect ? [...effect._uniforms.get('radii')] : [];
                })(),
            }));

        return {
            shell_version: Config.PACKAGE_VERSION,
            text_direction: Clutter.get_default_text_direction() ===
                Clutter.TextDirection.RTL ? 'rtl' : 'ltr',
            stage_text_direction: global.stage.text_direction ===
                Clutter.TextDirection.RTL ? 'rtl' : 'ltr',
            monitors: Main.layoutManager.monitors.map((monitor, index) => ({
                x: monitor.x,
                y: monitor.y,
                width: monitor.width,
                height: monitor.height,
                primary: index === Main.layoutManager.primaryIndex,
            })),
            focus: focus && isNormalWindow(focus) ? {
                id: focus.get_id(),
                app_id: this._appId(focus),
                title: focus.get_title() || '',
            } : null,
            pointer: {x: px, y: py},
            panel_title_visible: Boolean(
                Main.panel.statusArea?.['ssd-frame-panel-title']?.visible),
            windows,
            frames: this._frames(),
        };
    }

    /**
     * The Shell frame is a plain window-group actor, so its title, the
     * controls' opacity and the button labels are the only handle the test
     * has on the chrome; find them through the extension's style classes.
     */
    _frames() {
        const frames = [];
        for (const top of global.window_group.get_children()) {
            if (!hasStyleClass(top, 'ssd-frame'))
                continue;
            const frame = {
                title: '',
                handle_opacity: -1,
                buttons: [],
                clip: Boolean(top.clip_to_allocation),
                titlebar_y: 0,
                titlebar_visible: false,
                titlebar_width: 0,
                titlebar_x: 0,
                drag_x: 0,
                title_x: 0,
                controls_x: 0,
                icon_x: 0,
                visible: Boolean(top.visible),
                style: top.get_style() ?? '',
                x: Math.round(top.x),
                y: Math.round(top.y),
                width: Math.round(top.width),
                height: Math.round(top.height),
                shadow_layers: top.get_children()
                    .filter(child => hasStyleClass(child, 'ssd-frame-shadow') &&
                        child.visible).length,
                below: null,
                above: null,
            };
            // Which window actor sits directly below and above the frame, so a
            // test can check the stacking the extension promises.
            const siblings = top.get_parent()?.get_children() ?? [];
            const index = siblings.indexOf(top);
            const windowTitle = sibling => {
                const win = sibling?.meta_window;
                if (!win || typeof win.get_title !== 'function')
                    return null;
                return win.get_title() ?? '';
            };
            if (index > 0)
                frame.below = windowTitle(siblings[index - 1]);
            if (index >= 0 && index + 1 < siblings.length)
                frame.above = windowTitle(siblings[index + 1]);
            // The x property of a layout child stays 0: St allocates the
            // children instead of setting a fixed position. Sum the allocation
            // origins up to the frame to get a stage position a mirroring
            // check can compare. A test has to warm the stage up first, or
            // the actors carry no allocation yet.
            const stageXOf = actor => {
                let x = top.x;
                for (let item = actor; item && item !== top;
                    item = item.get_parent())
                    x += item.get_allocation_box().get_x();
                return x;
            };
            const visit = actor => {
                const stageX = stageXOf(actor);
                if (actor instanceof St.Label &&
                    hasStyleClass(actor, 'ssd-frame-title'))
                    frame.title = actor.text ?? '';
                if (hasStyleClass(actor, 'ssd-frame-title'))
                    frame.title_x = Math.round(stageX);
                if (hasStyleClass(actor, 'ssd-frame-icon'))
                    frame.icon_x = Math.round(stageX);
                if (hasStyleClass(actor, 'ssd-frame-drag'))
                    frame.drag_x = Math.round(stageX);
                if (hasStyleClass(actor, 'ssd-frame-controls')) {
                    frame.handle_opacity = actor.opacity;
                    frame.controls_x = Math.round(stageX);
                }
                if (hasStyleClass(actor, 'ssd-frame-titlebar')) {
                    frame.titlebar_y = actor.translation_y;
                    frame.titlebar_visible = actor.visible;
                    frame.titlebar_width = Math.round(actor.width);
                    frame.titlebar_x = Math.round(stageX);
                    frame.titlebar_style = actor.get_style() ?? '';
                }
                if (hasStyleClass(actor, 'ssd-frame-button'))
                    frame.buttons.push(actor.accessible_name ?? '');
                for (const child of actor.get_children())
                    visit(child);
            };
            visit(top);
            frames.push(frame);
        }
        return frames;
    }

    _appId(win) {
        try {
            const app = Shell.WindowTracker.get_default().get_window_app(win);
            if (app)
                return app.get_id() || '';
        } catch (_e) {
            // no tracker (headless) or app not resolved
        }
        return win.get_gtk_application_id?.() ||
            win.get_sandboxed_app_id?.() ||
            '';
    }

    GetEnv(name) {
        if (!this._enabled)
            return '';
        return GLib.getenv(String(name)) ?? '';
    }

    Spawn(command) {
        if (!this._enabled)
            return false;
        try {
            return GLib.spawn_command_line_async(String(command));
        } catch (e) {
            console.log(`[ssd-frame] test hook Spawn failed: ${e}`);
            return false;
        }
    }

    // ------------------------------------------------------------------
    // Window actions

    async Focus(match) {
        if (!this._enabled)
            return false;
        const win = this._findWindow(match);
        if (!win) {
            console.log(`[ssd-frame] test hook: Focus: no window matches "${match}"`);
            return false;
        }
        return this._focusAndWait(win);
    }

    /**
     * Activate a menu item in a panel menu by visible label path.
     *
     * `path` is [top-level button label, child label, ...]. The method calls
     * the same `PopupMenuItem.activate()` a real click uses, so it exercises
     * the extension's menu client and export path without synthetic pointer
     * coordinates (which are fragile with several menus).
     */
    ActivateMenu(path) {
        if (!this._enabled)
            return false;
        const labels = [...path];
        if (labels.length === 0)
            return false;

        let button = null;
        for (const key of Object.keys(Main.panel.statusArea)) {
            const actor = Main.panel.statusArea[key];
            if (!actor?.menu)
                continue;
            if (firstLabelText(actor) === labels[0])
                button = actor;
        }
        if (!button) {
            console.log(`[ssd-frame] test hook: ActivateMenu: no panel button "${labels[0]}"`);
            return false;
        }

        let menu = button.menu;
        let item = null;
        for (let index = 1; index < labels.length; index++) {
            const wanted = labels[index];
            item = popupItems(menu).find(candidate =>
                firstLabelText(candidate) === wanted ||
                candidate.label?.text === wanted);
            if (!item) {
                console.log(`[ssd-frame] test hook: ActivateMenu: no item "${wanted}" under "${labels[index - 1]}"`);
                return false;
            }
            if (index < labels.length - 1) {
                menu = item.menu;
                if (!menu)
                    return false;
            }
        }

        if (!item) {
            button.menu.toggle();
            return true;
        }
        if (typeof item.activate !== 'function')
            return false;
        // PopupMenuItem.activate() expects a Clutter event and some Shell
        // versions return early for a null event. Emitting the same signal
        // runs the menu item's connected activate handler (the one a click
        // would run). Checkable items use a ClickGesture instead and are not
        // covered by this helper.
        item.emit('activate', null);
        return true;
    }

    SwitchWorkspace(index, create) {
        if (!this._enabled)
            return false;
        const manager = global.workspace_manager;
        while (create && manager.get_n_workspaces() <= index) {
            if (!manager.append_new_workspace(false,
                global.get_current_time()))
                break;
        }
        if (index >= manager.get_n_workspaces())
            return false;
        const workspace = manager.get_workspace_by_index(index);
        if (!workspace)
            return false;
        workspace.activate(global.get_current_time());
        return true;
    }

    SetOverview(show) {
        if (!this._enabled)
            return false;
        if (show)
            Main.overview.show();
        else
            Main.overview.hide();
        return true;
    }

    SetTextDirection(rtl) {
        if (!this._enabled)
            return false;
        try {
            global.stage.text_direction = rtl
                ? Clutter.TextDirection.RTL
                : Clutter.TextDirection.LTR;
            return true;
        } catch (e) {
            console.log(`[ssd-frame] test hook: SetTextDirection failed: ${e}`);
            return false;
        }
    }

    SetMinimized(match, minimized) {
        if (!this._enabled)
            return false;
        const win = this._findWindow(match);
        if (!win) {
            console.log(`[ssd-frame] test hook: SetMinimized: no window matches "${match}"`);
            return false;
        }
        try {
            if (minimized)
                win.minimize();
            else
                win.unminimize();
            return true;
        } catch (e) {
            console.log(`[ssd-frame] test hook: SetMinimized failed: ${e}`);
            return false;
        }
    }

    SetFullscreen(match, fullscreen) {
        if (!this._enabled)
            return false;
        const win = this._findWindow(match);
        if (!win) {
            console.log(`[ssd-frame] test hook: SetFullscreen: no window matches "${match}"`);
            return false;
        }
        try {
            if (fullscreen)
                win.make_fullscreen();
            else
                win.unmake_fullscreen();
            return true;
        } catch (e) {
            console.log(`[ssd-frame] test hook: SetFullscreen failed: ${e}`);
            return false;
        }
    }

    SetMaximized(match, maximized) {
        if (!this._enabled)
            return false;
        const win = this._findWindow(match);
        if (!win) {
            console.log(`[ssd-frame] test hook: SetMaximized: no window matches "${match}"`);
            return false;
        }
        try {
            if (maximized)
                win.maximize();
            else
                win.unmaximize();
            return true;
        } catch (e) {
            console.log(`[ssd-frame] test hook: SetMaximized failed: ${e}`);
            return false;
        }
    }

    /**
     * Half-maximize in one or both directions, which is how Mutter reports an
     * edge-tiled window (`maximized_horizontally`/`maximized_vertically`).
     * Both false unmaximizes.
     */
    SetMaximizeFlags(match, horizontal, vertical) {
        if (!this._enabled)
            return false;
        const win = this._findWindow(match);
        if (!win) {
            console.log(`[ssd-frame] test hook: SetMaximizeFlags: ` +
                `no window matches "${match}"`);
            return false;
        }
        try {
            let flags = Meta.MaximizeFlags.NONE;
            if (horizontal)
                flags |= Meta.MaximizeFlags.HORIZONTAL;
            if (vertical)
                flags |= Meta.MaximizeFlags.VERTICAL;
            if (flags === Meta.MaximizeFlags.NONE)
                win.unmaximize();
            else
                win.set_maximize_flags(flags);
            return true;
        } catch (e) {
            console.log(`[ssd-frame] test hook: SetMaximizeFlags failed: ${e}`);
            return false;
        }
    }

    WindowClose(match) {
        if (!this._enabled)
            return false;
        const win = this._findWindow(match);
        if (!win) {
            console.log(`[ssd-frame] test hook: WindowClose: no window matches "${match}"`);
            return false;
        }
        try {
            const ok = win.delete(global.get_current_time());
            return ok !== false;
        } catch (e) {
            console.log(`[ssd-frame] test hook: WindowClose failed: ${e}`);
            return false;
        }
    }

    WindowMove(match, x, y) {
        if (!this._enabled)
            return false;
        const win = this._findWindow(match);
        if (!win) {
            console.log(`[ssd-frame] test hook: WindowMove: no window matches "${match}"`);
            return false;
        }
        try {
            win.move_frame(true, Math.round(x), Math.round(y));
            return true;
        } catch (e) {
            console.log(`[ssd-frame] test hook: WindowMove failed: ${e}`);
            return false;
        }
    }

    _findWindow(match) {
        const needle = String(match ?? '').trim().toLowerCase();
        if (!needle)
            return null;

        const focus = global.display.focus_window;
        let first = null;
        for (const win of global.display.list_all_windows()) {
            if (!isActionableWindow(win))
                continue;
            const fields = [
                win.get_title(),
                win.get_wm_class(),
                win.get_wm_class_instance?.(),
                this._appId(win),
            ];
            if (!fields.some(value =>
                value && String(value).toLowerCase().includes(needle)))
                continue;
            if (win === focus)
                return win;
            if (!first)
                first = win;
        }
        return first;
    }

    _isFocused(win) {
        try {
            return global.display.focus_window === win || win.has_focus();
        } catch (_e) {
            return false;
        }
    }

    async _focusAndWait(win) {
        // An open overview keeps keyboard focus on the window, so leave the
        // overview before the focused check below; otherwise Focus() would
        // report success and leave the overview on screen.
        let leftOverview = false;
        try {
            if (Main.overview.visible) {
                leftOverview = true;
                Main.overview.hide();
                const deadline = Date.now() + FOCUS_TIMEOUT_MS;
                while ((Main.overview.visible || Main.overview.closing) &&
                    Date.now() < deadline)
                    await this._wait(FOCUS_POLL_MS);
                await this._wait(OVERVIEW_WAIT_MS);
            }
        } catch (e) {
            console.log(`[ssd-frame] test hook: leaving overview failed: ${e}`);
        }

        // After closing the overview Meta may already report the window as
        // focused while the seat still has keyboard focus elsewhere. Activate
        // once in that case as well.
        if (this._isFocused(win) && !leftOverview)
            return true;

        try {
            if (win.minimized)
                win.unminimize();
        } catch (_e) {
            // not minimizable on this shell
        }

        try {
            Main.activateWindow(win);
        } catch (e) {
            try {
                win.activate(global.get_current_time());
            } catch (e2) {
                console.log(`[ssd-frame] test hook: activate failed: ${e}, ${e2}`);
                return false;
            }
        }

        const deadline = Date.now() + FOCUS_TIMEOUT_MS;
        while (Date.now() < deadline) {
            if (!this._enabled)
                return false;
            if (this._isFocused(win))
                return true;
            await this._wait(FOCUS_POLL_MS);
        }
        return this._isFocused(win);
    }

    // ------------------------------------------------------------------
    // Input

    async Warmup() {
        if (!this._enabled || !this._ensureDevices())
            return false;

        // The first absolute motion after a virtual device is created can have
        // one axis lost (Mutter 51). Spend it on a throwaway position, then
        // move for real; the second motion applies both axes.
        const {width, height} = this._stageSize();
        this._pointer.notify_absolute_motion(this._now(),
            Math.max(1, width - 4), Math.max(1, height - 4));
        await this._wait(50);

        const x = 4;
        const y = Math.max(4, height - 4);
        this._move(x, y);
        this._button(1, true);
        this._button(1, false);
        // Prime the keyboard too: its first keyval can be swallowed as well.
        for (let i = 0; i < 2; i++) {
            this._keyval(0xffe1, true); // Shift_L, harmless
            this._keyval(0xffe1, false);
        }
        await this._wait(WARMUP_WAIT_MS);
        console.log(`[ssd-frame] test hook warmup at ${x},${y} ` +
            `(stage ${width}x${height})`);
        return this._enabled;
    }

    PointerMove(x, y) {
        if (!this._enabled || !this._ensureDevices())
            return false;
        return this._move(x, y);
    }

    PointerClick(x, y, button) {
        if (!this._enabled || !this._ensureDevices())
            return false;
        if (!Number.isInteger(button) || button < 1 || button > 9) {
            console.log(`[ssd-frame] test hook: invalid button ${button}`);
            return false;
        }
        if (!this._move(x, y))
            return false;
        this._button(button, true);
        this._button(button, false);
        return true;
    }

    PointerButton(button, pressed) {
        if (!this._enabled || !this._ensureDevices())
            return false;
        if (!Number.isInteger(button) || button < 1 || button > 9) {
            console.log(`[ssd-frame] test hook: invalid button ${button}`);
            return false;
        }
        this._button(button, Boolean(pressed));
        return true;
    }

    Scroll(dx, dy) {
        if (!this._enabled || !this._ensureDevices())
            return false;
        const x = Number(dx);
        const y = Number(dy);
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
            console.log(`[ssd-frame] test hook: invalid scroll ${dx},${dy}`);
            return false;
        }
        if (x === 0 && y === 0)
            return true;

        try {
            if (typeof this._pointer.notify_scroll_continuous === 'function') {
                this._pointer.notify_scroll_continuous(this._now(), x, y,
                    Clutter.ScrollSource.WHEEL,
                    Clutter.ScrollFinishFlags.NONE);
                return true;
            }
        } catch (e) {
            console.log(`[ssd-frame] test hook: smooth scroll failed, ` +
                `using wheel events: ${e}`);
        }

        const stepsX = Math.min(10, Math.ceil(Math.abs(x)));
        const stepsY = Math.min(10, Math.ceil(Math.abs(y)));
        for (let i = 0; i < stepsX; i++)
            this._pointer.notify_discrete_scroll(this._now(),
                x > 0 ? Clutter.ScrollDirection.RIGHT : Clutter.ScrollDirection.LEFT,
                Clutter.ScrollSource.WHEEL);
        for (let i = 0; i < stepsY; i++)
            this._pointer.notify_discrete_scroll(this._now(),
                y > 0 ? Clutter.ScrollDirection.DOWN : Clutter.ScrollDirection.UP,
                Clutter.ScrollSource.WHEEL);
        return true;
    }

    Key(keysym) {
        if (!this._enabled || !this._ensureDevices())
            return false;
        if (!Number.isInteger(keysym) || keysym <= 0) {
            console.log(`[ssd-frame] test hook: invalid keysym ${keysym}`);
            return false;
        }
        this._keyval(keysym >>> 0, true);
        this._keyval(keysym >>> 0, false);
        return true;
    }

    KeyCombo(modifiers, keysym) {
        if (!this._enabled || !this._ensureDevices())
            return false;
        if (!Number.isInteger(keysym) || keysym <= 0) {
            console.log(`[ssd-frame] test hook: invalid keysym ${keysym}`);
            return false;
        }

        const names = String(modifiers ?? '')
            .split(/[+,\s]+/)
            .filter(Boolean);
        const keys = [];
        for (const name of names) {
            const keyval = MODIFIER_KEYSYMS[name.toLowerCase()];
            if (!keyval) {
                console.log(`[ssd-frame] test hook: unknown modifier "${name}"`);
                return false;
            }
            keys.push(keyval);
        }

        for (const keyval of keys)
            this._keyval(keyval, true);
        this._keyval(keysym >>> 0, true);
        this._keyval(keysym >>> 0, false);
        for (const keyval of keys.reverse())
            this._keyval(keyval, false);
        return true;
    }

    _ensureDevices() {
        if (this._pointer && this._keyboard)
            return true;
        try {
            // This is how the shell's own on-screen keyboard obtains the seat.
            const seat = global.stage.context.get_backend().get_default_seat();
            if (!this._pointer) {
                this._pointer = seat.create_virtual_device(
                    Clutter.InputDeviceType.POINTER_DEVICE);
            }
            if (!this._keyboard) {
                this._keyboard = seat.create_virtual_device(
                    Clutter.InputDeviceType.KEYBOARD_DEVICE);
            }
        } catch (e) {
            if (!this._deviceErrorLogged) {
                this._deviceErrorLogged = true;
                console.log(`[ssd-frame] test hook: virtual devices failed: ${e}`);
            }
        }
        return Boolean(this._pointer && this._keyboard);
    }

    _stageSize() {
        const stage = global.stage;
        return {
            width: Math.max(1, Math.round(stage.width)),
            height: Math.max(1, Math.round(stage.height)),
        };
    }

    _move(x, y) {
        const nx = Number(x);
        const ny = Number(y);
        if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
            console.log(`[ssd-frame] test hook: invalid pointer position ${x},${y}`);
            return false;
        }
        const {width, height} = this._stageSize();
        const cx = Math.min(width - 1, Math.max(0, nx));
        const cy = Math.min(height - 1, Math.max(0, ny));
        this._pointer.notify_absolute_motion(this._now(), cx, cy);
        return true;
    }

    _button(button, pressed) {
        this._pointer.notify_button(this._now(), button,
            pressed ? Clutter.ButtonState.PRESSED : Clutter.ButtonState.RELEASED);
    }

    _keyval(keysym, pressed) {
        this._keyboard.notify_keyval(this._now(), keysym,
            pressed ? Clutter.KeyState.PRESSED : Clutter.KeyState.RELEASED);
    }

    _now() {
        // Events with non-increasing times can be dropped; keep a strictly
        // monotonic microsecond clock.
        const now = GLib.get_monotonic_time();
        this._lastTimeUs = now > this._lastTimeUs ? now : this._lastTimeUs + 1;
        return this._lastTimeUs;
    }

    _wait(ms) {
        return new Promise(resolve => {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                resolve();
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    // ------------------------------------------------------------------
    // Screenshots

    async CaptureStage(path) {
        if (!this._enabled)
            return false;
        return this._capture(null, path);
    }

    async CaptureWindow(match, path) {
        if (!this._enabled)
            return false;
        const win = this._findWindow(match);
        if (!win) {
            console.log(`[ssd-frame] test hook: CaptureWindow: ` +
                `no window matches "${match}"`);
            return false;
        }
        // Shell.Screenshot's window capture grabs the focused window; make the
        // match current first and give the compositor a frame to react.
        if (!await this._focusAndWait(win)) {
            console.log(`[ssd-frame] test hook: CaptureWindow: ` +
                `could not focus "${match}"`);
            return false;
        }
        await this._wait(CAPTURE_SETTLE_MS);
        if (!this._enabled)
            return false;
        return this._capture(win, path);
    }

    async _capture(win, path) {
        if (!path) {
            console.log('[ssd-frame] test hook: capture needs a path');
            return false;
        }

        let stream = null;
        try {
            const file = Gio.File.new_for_path(path);
            stream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
            const shot = new Shell.Screenshot();
            if (win)
                await shot.screenshot_window(true, false, stream);
            else
                await shot.screenshot(false, stream);
            stream.close(null);
            stream = null;
            console.log(`[ssd-frame] test hook captured ${path}`);
            return true;
        } catch (e) {
            console.log(`[ssd-frame] test hook: capture ${path} failed: ${e}`);
            return false;
        } finally {
            if (stream) {
                try {
                    stream.close(null);
                } catch (_e) {
                    // ignore
                }
            }
        }
    }
}
