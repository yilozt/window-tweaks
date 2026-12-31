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
import Mtk from 'gi://Mtk';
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
    <method name="ActivateWindowMenuItem">
      <arg type="s" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="ClickDialogButton">
      <arg type="s" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="ShowWindowMenu">
      <arg type="s" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="SetMaximizedTitlebarMode">
      <arg type="s" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="SetMaximizedTitlebarModeAfter">
      <arg type="s" direction="in"/>
      <arg type="d" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="SetMaximizedTitlebarModeOnRetract">
      <arg type="s" direction="in"/>
      <arg type="d" direction="in"/>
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
    <method name="SetControlReactive">
      <arg type="s" direction="in"/>
      <arg type="s" direction="in"/>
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
    <method name="KeyDown">
      <arg type="u" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="KeyUp">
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
    <method name="SetLocked">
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
    <method name="StartFrameProbe">
      <arg type="b" direction="out"/>
    </method>
    <method name="StopFrameProbe">
      <arg type="s" direction="out"/>
    </method>
    <method name="DragWindow">
      <arg type="s" direction="in"/>
      <arg type="i" direction="in"/>
      <arg type="i" direction="in"/>
      <arg type="u" direction="in"/>
      <arg type="u" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="StartAlignmentProbe">
      <arg type="b" direction="out"/>
    </method>
    <method name="StopAlignmentProbe">
      <arg type="s" direction="out"/>
    </method>
    <method name="StartFrameIdentityProbe">
      <arg type="b" direction="out"/>
    </method>
    <method name="StopFrameIdentityProbe">
      <arg type="s" direction="out"/>
    </method>
  </interface>
</node>`;

const FOCUS_TIMEOUT_MS = 1000;
const FOCUS_POLL_MS = 50;
const OVERVIEW_WAIT_MS = 150;
const WARMUP_WAIT_MS = 200;
const CAPTURE_SETTLE_MS = 250;
// The Shell keeps a full-stage cover pane above every window until its
// startup animation finishes; input injected before that lands on the cover
// pane. Tests may change monitor scales immediately after the shell starts,
// which can delay the startup animation, so report readiness only once the
// cover pane is gone (with a bound so a stuck animation cannot hang a run).
const STARTUP_POLL_MS = 50;
const STARTUP_TIMEOUT_MS = 15000;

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
const WINDOW_TWEAKS_UUID = 'window-tweaks@yilozt';

// On 49+ Meta.Window carries the native tag. On 46-48 the tag lives in the
// extension's fd-channel cache, so the test hook reads it from the live
// tracker instead of polling any runtime file.
function windowTag(win) {
    try {
        if (typeof win.get_tag === 'function') {
            const tag = win.get_tag();
            if (tag)
                return tag;
        }
    } catch (_e) {
        // fall through to the live tracker
    }
    try {
        return extensionTracker()?._tag?.(win) ?? '';
    } catch (_e) {
        return '';
    }
}

function extensionTracker() {
    try {
        return Main.extensionManager
            ?.lookup?.(WINDOW_TWEAKS_UUID)?.stateObj?._tracker ?? null;
    } catch (_e) {
        return null;
    }
}

function csdRounderService() {
    try {
        return extensionTracker()?._context
            ?.getService?.('csdRounder') ?? null;
    } catch (_e) {
        return null;
    }
}

/** Whether the live CSD rounder is tracking this window (re-add checks). */
function csdRounderWatching(win) {
    try {
        const rounder = csdRounderService();
        if (!rounder)
            return false;
        if (typeof rounder.isWatching === 'function')
            return Boolean(rounder.isWatching(win));
        if (rounder._windows instanceof Map)
            return rounder._windows.has(win);
        return false;
    } catch (_e) {
        return false;
    }
}

/** Whether the live CSD rounder currently rounds this window. */
function csdRounderRoundable(win) {
    try {
        const rounder = csdRounderService();
        if (!rounder || typeof rounder.isRoundable !== 'function')
            return null;
        return Boolean(rounder.isRoundable(win));
    } catch (_e) {
        return null;
    }
}

/** Titles currently watched by the tracker, including skip-taskbar dialogs. */
function watchedTitles() {
    const titles = [];
    try {
        const watched = extensionTracker()?._watched;
        if (watched) {
            for (const win of watched)
                titles.push(win?.get_title?.() ?? '');
        }
    } catch (_e) {
        // extension disabled or tracker tearing down
    }
    return titles;
}

// Stable identity for one Shell Frame (its Frame instance, or the actor
// wrapper when the frame is already torn down). Frame actors are rebuilt on
// release, so a surviving identity across a transition proves the frame was
// not dropped and recreated.
const frameIdentityByObject = new WeakMap();
const frameInfoByActor = new WeakMap();
const knownFrameActors = new WeakSet();
let nextFrameIdentity = 0;

/** Meta.Window exposes the X11 client XID as the undocumented `xwindow` property. */
function x11WindowId(win) {
    try {
        if (!win)
            return 0;
        const value = win.xwindow;
        if (value === null || value === undefined)
            return 0;
        const id = Number(value);
        return Number.isFinite(id) && id > 0 ? Math.trunc(id) : 0;
    } catch (_e) {
        return 0;
    }
}

function frameIdentity(actor, impl = null) {
    const primary = impl ?? actor;
    let id = primary ? frameIdentityByObject.get(primary) ?? 0 : 0;
    if (!id && actor && !impl)
        id = frameIdentityByObject.get(actor) ?? 0;
    if (!id) {
        id = ++nextFrameIdentity;
        if (primary)
            frameIdentityByObject.set(primary, id);
    }
    if (actor && frameIdentityByObject.get(actor) !== id)
        frameIdentityByObject.set(actor, id);
    if (impl && frameIdentityByObject.get(impl) !== id)
        frameIdentityByObject.set(impl, id);
    return id;
}

function frameProbeInfo(actor) {
    let actorDebug = null;
    try {
        actorDebug = debugStateOf(actor);
    } catch (_e) {
        actorDebug = null;
    }
    const impl = actorDebug?.frame ?? null;
    let state = null;
    try {
        state = impl?.debugState?.({partition: false}) ?? null;
    } catch (_e) {
        state = null;
    }
    const win = actorDebug?.window ?? state?.window ?? impl?.win ?? null;
    const previous = frameInfoByActor.get(actor) ?? {};
    let windowId = previous.window_id ?? 0;
    let title = previous.title ?? '';
    try {
        windowId = win?.get_id?.() ?? windowId;
    } catch (_e) {
        // disposed window
    }
    try {
        title = win?.get_title?.() ?? title;
    } catch (_e) {
        // disposed window
    }
    let visible = previous.visible ?? false;
    try {
        if (actor)
            visible = Boolean(actor.visible);
    } catch (_e) {
        // disposed actor
    }
    let xwindow = previous.xwindow ?? 0;
    try {
        const value = x11WindowId(win);
        if (value > 0)
            xwindow = value;
    } catch (_e) {
        // disposed window
    }
    const info = {
        frame_id: frameIdentity(actor, impl),
        xwindow,
        window_id: windowId,
        title,
        visible,
    };
    if (actor)
        frameInfoByActor.set(actor, info);
    return info;
}

function isWindowMaximized(win) {
    try {
        if (typeof win.is_maximized === 'function')
            return Boolean(win.is_maximized());
    } catch (_e) {
        // fall through to the pre-49 properties
    }
    try {
        return Boolean(win.maximized_horizontally &&
            win.maximized_vertically);
    } catch (_e) {
        return false;
    }
}

// The frame's single chrome actor: geometry, compiled shadow layers and
// outline, read from the WindowChrome wrapper the extension attaches.
function chromeInfo(chrome) {
    if (!chrome?.actor)
        return null;
    const actor = chrome.actor;
    const state = chrome.state;
    const outline = state?.outlineColor ?? [0, 0, 0, 0];
    const outlineCss = state?.outlineCss ||
        `rgba(${Math.round(outline[0] * 255)}, ` +
        `${Math.round(outline[1] * 255)}, ` +
        `${Math.round(outline[2] * 255)}, ${Number(outline[3].toFixed(3))})`;
    const layers = state?.layers ?? [];
    const radii = state?.radii ?? [];
    return {
        x: Math.round(actor.x),
        y: Math.round(actor.y),
        width: Math.round(actor.width),
        height: Math.round(actor.height),
        visible: Boolean(actor.visible),
        active: Boolean(state?.active),
        shadow_layers: layers.length,
        shadows: layers.map(layer => ({
            shape: [...layer.shape],
            color: [...layer.color],
        })),
        outline_width: state?.outlineWidth ?? 0,
        outline_color: [...outline],
        outline_css: outlineCss,
        corner_style: state?.cornerStyle ?? 'round',
        radii: [...radii],
        pads: chrome.pads ? {...chrome.pads} : null,
        frame: chrome.frameRect ? {...chrome.frameRect} : null,
        style: state ? `border: ${state.outlineWidth}px solid ${outlineCss}; ` +
            `border-radius: ${radii.map(value => `${value}px`).join(' ')};` : '',
    };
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

function cssColorFromTuple(tuple) {
    const r = Math.round(Math.min(Math.max(Number(tuple?.[0]) || 0, 0), 1) * 255);
    const g = Math.round(Math.min(Math.max(Number(tuple?.[1]) || 0, 0), 1) * 255);
    const b = Math.round(Math.min(Math.max(Number(tuple?.[2]) || 0, 0), 1) * 255);
    const a = Math.min(Math.max(Number(tuple?.[3]) || 0, 0), 1);
    if (a >= 0.999)
        return `rgb(${r}, ${g}, ${b})`;
    return `rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(3))})`;
}

function hexColorFromTuple(tuple) {
    const part = value => Math.round(
        Math.min(Math.max(Number(value) || 0, 0), 1) * 255)
        .toString(16).padStart(2, '0');
    return `#${part(tuple?.[0])}${part(tuple?.[1])}${part(tuple?.[2])}`;
}

// Serialize the GPU surface state as the style string the old CSS surface
// used, so integration checks can keep reading the resolved look while the
// actual actor carries only layout CSS.
function surfaceStyle(actor) {
    const actual = actor?.get_style?.() ?? '';
    const state = actor?._surfaceState;
    if (!state)
        return actual;
    const kept = actual.split(';')
        .map(part => part.trim())
        .filter(part => part && !/^(background-color|border-radius|box-shadow|border|border-bottom)\s*:/i.test(part));
    const parts = [];
    const radii = state.radii ?? [0, 0, 0, 0];
    const cls = actor.style_class ?? actor.get_style_class_name?.() ?? '';
    const partitionLeft = cls.includes('ssd-frame-partition-left');
    const partitionRight = cls.includes('ssd-frame-partition-right');
    const fill = state.fill ?? [0, 0, 0, 0];
    if (fill[3] > 0.0005) {
        if (partitionLeft || partitionRight || cls.includes('ssd-frame-partition-border'))
            parts.push(`background-color: ${cssColorFromTuple(fill)};`);
        else if (fill[3] >= 0.999)
            parts.push(`background-color: ${hexColorFromTuple(fill)};`);
        else
            parts.push(`background-color: ${cssColorFromTuple(fill)};`);
    } else {
        parts.push('background-color: transparent;');
    }
    const r = v => Math.round(Number(v) || 0);
    if (partitionLeft)
        parts.push(`border-radius: ${r(radii[0])}px 0 0 0;`);
    else if (partitionRight)
        parts.push(`border-radius: 0 ${r(radii[1])}px 0 0;`);
    else if (r(radii[0]) === 0 && r(radii[1]) === 0 &&
        r(radii[2]) === 0 && r(radii[3]) === 0)
        parts.push('border-radius: 0;');
    else
        parts.push(`border-radius: ${r(radii[0])}px ${r(radii[1])}px 0 0;`);
    const separator = state.separator ?? [0, 0, 0, 0];
    if (separator[3] > 0.0005 && (state.separatorHeight ?? 0) > 0.001)
        parts.push(`box-shadow: inset 0 -1px 0 -1px ${cssColorFromTuple(separator)};`);
    parts.push(...kept.map(part => `${part};`));
    return parts.join(' ');
}

function debugStateOf(actor) {
    return actor?._debug ?? null;
}

/** Every ssd-frame actor embedded in a window actor of the group. */
function frameActors(group = global.window_group) {
    const frames = [];
    for (const actor of group?.get_children?.() ?? []) {
        for (const child of actor?.get_children?.() ?? []) {
            if (hasStyleClass(child, 'ssd-frame'))
                frames.push(child);
        }
    }
    return frames;
}

function stagePositionOf(actor) {
    const pos = actor?.get_transformed_position?.();
    if (Array.isArray(pos))
        return pos;
    return [pos?.x ?? 0, pos?.y ?? 0];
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
        this._alignmentId = 0;
        this._alignment = null;
        this._frameProbeId = 0;
        this._frameSamples = [];
        this._frameIdentityProbe = null;
        this._frameProbeStartedUs = 0;
        this._workspaceWatches = [];
        this._workspaceVisibility = null;
        this._workspaceCsdVisibility = null;
        this._workspaceAnimation = null;
        this._workspaceAnimationWatchId = 0;
        this._workspaceAnimationGroupId = 0;
        this._lockGrab = null;
        this._startupWatchId = 0;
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

        console.log('[ssd-frame] test hook exported');
        this._watchStartup();
        return true;
    }

    /**
     * Log the ready marker only after the Shell's startup cover pane is gone.
     * run-test-shell.sh waits for this line, so every test starts with input
     * reaching the windows instead of the cover pane.
     */
    _watchStartup() {
        const started = GLib.get_monotonic_time();
        this._startupWatchId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            STARTUP_POLL_MS, () => {
                const starting = Boolean(Main.layoutManager?._startingUp);
                const elapsed = (GLib.get_monotonic_time() - started) / 1000;
                if (starting && elapsed < STARTUP_TIMEOUT_MS)
                    return GLib.SOURCE_CONTINUE;
                this._startupWatchId = 0;
                console.log(`[ssd-frame] test hook ready` +
                    (starting ? ' (startup still running)' : ''));
                return GLib.SOURCE_REMOVE;
            });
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

        this._clearWorkspaceWatches();
        if (this._startupWatchId) {
            GLib.source_remove(this._startupWatchId);
            this._startupWatchId = 0;
        }
        if (this._frameProbeId) {
            global.stage.disconnect(this._frameProbeId);
            this._frameProbeId = 0;
            this._frameSamples = [];
        }
        if (this._alignmentId) {
            global.stage.disconnect(this._alignmentId);
            this._alignmentId = 0;
            this._alignment = null;
        }
        if (this._frameIdentityProbe) {
            const probe = this._frameIdentityProbe;
            this._frameIdentityProbe = null;
            try {
                global.window_group.disconnect(probe.addedId);
                global.window_group.disconnect(probe.removedId);
            } catch (_e) {
                // already gone
            }
        }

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
        const allNormal = global.display.list_all_windows()
            .filter(isNormalWindow);
        const windows = allNormal
            .map(win => ({
                id: win.get_id(),
                xwindow: x11WindowId(win),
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
                tag: windowTag(win),
                decorated: Boolean(win.decorated),
                client_type: win.get_client_type?.() ?? -1,
                app_id: this._appId(win),
                pid: win.get_pid ? win.get_pid() : 0,
                monitor: win.get_monitor(),
                frame_rect: rectToJson(win.get_frame_rect()),
                buffer_rect: rectToJson(win.get_buffer_rect()),
                focused: win === focus,
                maximized: isWindowMaximized(win),
                maximized_horizontally: Boolean(win.maximized_horizontally),
                maximized_vertically: Boolean(win.maximized_vertically),
                tile_match: (() => {
                    try {
                        return win.get_tile_match?.()?.get_id?.() ?? null;
                    } catch (_e) {
                        return null;
                    }
                })(),
                fullscreen: win.is_fullscreen(),
                minimized: Boolean(win.minimized),
                effect_count: (win.get_compositor_private?.()
                    ?.get_effects?.() ?? []).filter(item =>
                    item?._uniforms?.get?.('windowSize')).length,
                actor_rect: (() => {
                    const actor = win.get_compositor_private?.();
                    return actor ? {
                        x: Math.round(actor.x),
                        y: Math.round(actor.y),
                        width: Math.round(actor.width),
                        height: Math.round(actor.height),
                    } : null;
                })(),
                actor_resource_scale: win.get_compositor_private?.()
                    ?.get_resource_scale?.() ?? 0,
                fbo_map: (() => {
                    const effects = win.get_compositor_private?.()
                        ?.get_effects?.() ?? [];
                    const effect = effects.find(item =>
                        item?._uniforms?.get?.('fboMap'));
                    return effect ? [...effect._uniforms.get('fboMap')] : [];
                })(),
                content_radii: (() => {
                    const effects = win.get_compositor_private?.()
                        ?.get_effects?.() ?? [];
                    const effect = effects.find(item =>
                        item?._uniforms?.get?.('radii'));
                    return effect ? [...effect._uniforms.get('radii')] : [];
                })(),
                effect_state: (() => {
                    const effects = win.get_compositor_private?.()
                        ?.get_effects?.() ?? [];
                    const effect = effects.find(item =>
                        item?._uniforms?.get?.('windowSize'));
                    if (!effect)
                        return null;
                    return {
                        enabled: Boolean(effect.enabled),
                        corner_style: effect._cornerStyle ?? 'round',
                        buffers: effect._buffers?.length ?? 0,
                        strips: (effect._buffers ?? []).reduce(
                            (count, buffer) =>
                                count + (buffer.stripIds?.size ?? 0), 0),
                        window_set: Boolean(effect._windowSet),
                        bypass: Boolean(effect._bypass),
                    };
                })(),
                effect_window: (() => {
                    const effects = win.get_compositor_private?.()
                        ?.get_effects?.() ?? [];
                    const effect = effects.find(item =>
                        item?._uniforms?.get?.('windowSize'));
                    if (!effect)
                        return null;
                    const uniform = name => {
                        const value = effect._uniforms.get(name);
                        return value ? [...value] : [];
                    };
                    return {
                        radii: uniform('radii'),
                        actor: uniform('actorSize'),
                        window: uniform('windowSize'),
                        offset: uniform('windowOffset'),
                        fbo: uniform('fboMap'),
                    };
                })(),
                chrome: chromeInfo(debugStateOf(
                    win.get_compositor_private?.())?.windowChrome ?? null),
                csd_rounder_watched: csdRounderWatching(win),
                csd_rounder_roundable: csdRounderRoundable(win),
            }));

        return {
            shell_version: Config.PACKAGE_VERSION,
            session_mode: Main.sessionMode.currentMode,
            window_group_visible: Boolean(global.window_group.visible),
            stage: {
                width: Math.round(global.stage.width),
                height: Math.round(global.stage.height),
                resource_scale: global.stage.get_resource_scale?.() ?? 0,
            },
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
            panel_visible: Boolean(Main.layoutManager.panelBox.visible),
            windows,
            watched_titles: watchedTitles(),
            frames: this._frames(),
            window_menus: this._windowMenus(),
            compact_popups: this._compactPopups(),
            workspace_visibility: this._workspaceVisibility,
            workspace_csd_visibility: this._workspaceCsdVisibility,
            workspace_animation: this._workspaceAnimation,
            overview: this._overview(),
            dialog: this._dialogInfo(),
        };
    }

    /**
     * Open Shell window menus. A right click on the frame's titlebar asks the
     * window manager for the same popup a GTK headerbar gets; the Shell's
     * menu actor lives in the UI group with the `window-menu` class and
     * keeps its `PopupMenu` on the actor's delegate.
     */
    _windowMenus() {
        const menus = [];
        for (const actor of Main.layoutManager.uiGroup.get_children()) {
            if (!hasStyleClass(actor, 'window-menu') || !actor.visible)
                continue;
            const menu = actor._delegate;
            const items = (menu?._getMenuItems?.() ?? []).map(item =>
                firstLabelText(item) || item.label?.text || '');
            menus.push({
                x: Math.round(actor.x),
                y: Math.round(actor.y),
                width: Math.round(actor.width),
                height: Math.round(actor.height),
                items,
            });
        }
        return menus;
    }

    /**
     * Compact window-actions popups currently shown, with their stage rect and
     * visible button rects so pointer movement and clicks can target them.
     */
    _compactPopups() {
        const popups = [];
        const uiGroup = Main.layoutManager.uiGroup;
        for (const actor of uiGroup?.get_children?.() ?? []) {
            if (!hasStyleClass(actor, 'ssd-compact-popup-root') ||
                !actor.visible)
                continue;
            const [x, y] = stagePositionOf(actor);
            const [width, height] = actor.get_transformed_size();
            const buttons = [];
            const visit = node => {
                if (hasStyleClass(node, 'ssd-compact-popup-button') &&
                    node.visible) {
                    const [bx, by] = stagePositionOf(node);
                    const [bw, bh] = node.get_transformed_size();
                    buttons.push({
                        accessible_name:
                            String(node.accessible_name ?? ''),
                        active: Boolean(hasStyleClass(node,
                            'ssd-compact-popup-button-active')),
                        x: Math.round(bx),
                        y: Math.round(by),
                        width: Math.round(bw),
                        height: Math.round(bh),
                    });
                }
                for (const child of node.get_children?.() ?? [])
                    visit(child);
            };
            visit(actor);
            popups.push({
                x: Math.round(x),
                y: Math.round(y),
                width: Math.round(width),
                height: Math.round(height),
                buttons,
            });
        }
        return popups;
    }

    /**
     * Record the timestamps of stage updates (after allocation, just before
     * painting). StopFrameProbe returns p50/p95/p99/max intervals between
     * consecutive frames and the paint rate over the probe span.
     */
    StartFrameProbe() {
        if (!this._enabled)
            return false;
        if (this._frameProbeId) {
            global.stage.disconnect(this._frameProbeId);
            this._frameProbeId = 0;
        }
        this._frameSamples = [];
        this._frameProbeStartedUs = GLib.get_monotonic_time();
        this._frameProbeId = global.stage.connect('after-update', () => {
            this._frameSamples.push(GLib.get_monotonic_time());
        });
        return true;
    }

    StopFrameProbe() {
        if (this._frameProbeId) {
            global.stage.disconnect(this._frameProbeId);
            this._frameProbeId = 0;
        }
        const samples = this._frameSamples;
        this._frameSamples = [];
        const intervals = [];
        for (let i = 1; i < samples.length; i++)
            intervals.push((samples[i] - samples[i - 1]) / 1000);
        if (intervals.length === 0)
            return JSON.stringify({samples: samples.length, frames: 0});
        const sorted = [...intervals].sort((a, b) => a - b);
        const at = p => sorted[Math.min(sorted.length - 1,
            Math.floor((sorted.length - 1) * p))];
        const spanMs = (samples[samples.length - 1] - samples[0]) / 1000;
        const mean = intervals.reduce((sum, value) => sum + value, 0) /
            intervals.length;
        return JSON.stringify({
            samples: samples.length,
            frames: intervals.length,
            span_ms: Number(spanMs.toFixed(2)),
            fps: Number((intervals.length / Math.max(spanMs / 1000, 0.001))
                .toFixed(2)),
            mean_ms: Number(mean.toFixed(2)),
            p50_ms: Number(at(0.5).toFixed(2)),
            p95_ms: Number(at(0.95).toFixed(2)),
            p99_ms: Number(at(0.99).toFixed(2)),
            max_ms: Number(sorted[sorted.length - 1].toFixed(2)),
            over_20ms: intervals.filter(value => value > 20).length,
            over_34ms: intervals.filter(value => value > 34).length,
        });
    }

    /**
     * Drag a window by its titlebar with synthetic pointer motion, as a real
     * drag does, for the frame-time probe. Returns when the button is released.
     */
    async DragWindow(match, dx, dy, steps = 60, intervalMs = 16) {
        if (!this._enabled || !this._ensureDevices())
            return false;
        const win = this._findWindow(match);
        if (!win)
            return false;
        const rect = win.get_frame_rect();
        const x = Math.round(rect.x + rect.width / 2);
        const y = Math.round(rect.y - 18);
        const count = Math.max(1, Math.min(600, Number(steps) || 60));
        const interval = Math.max(4, Math.min(100, Number(intervalMs) || 16));
        const totalX = Number(dx) || 0;
        const totalY = Number(dy) || 0;
        this._move(x, y);
        await this._wait(100);
        // Re-apply: the first absolute motion after Warmup can be dropped.
        this._move(x, y);
        await this._wait(50);
        this._button(1, true);
        await this._wait(400);
        for (let i = 1; i <= count; i++) {
            this._move(Math.round(x + totalX * i / count),
                Math.round(y + totalY * i / count));
            await this._wait(interval);
        }
        this._button(1, false);
        await this._wait(50);
        return true;
    }

    /**
     * Watch every allocation pass that paints. The stage emits `after-update`
     * once its scene is allocated and just before it is painted, so reading
     * the frame and client actor origins here is reading what the next paint
     * will use; a frame that lags its client by a frame shows up as a
     * non-zero offset. Used by the drag test to prove the chrome and the
     * content are painted together.
     */
    StartAlignmentProbe() {
        if (!this._enabled)
            return false;
        this._alignment = {samples: 0, worst: 0, mismatched: 0};
        if (this._alignmentId)
            global.stage.disconnect(this._alignmentId);
        this._alignmentId = global.stage.connect('after-update',
            () => this._checkAlignment());
        return true;
    }

    StopAlignmentProbe() {
        if (this._alignmentId) {
            global.stage.disconnect(this._alignmentId);
            this._alignmentId = 0;
        }
        const probe = this._alignment ?? {samples: 0, worst: 0,
            mismatched: 0};
        this._alignment = null;
        return JSON.stringify(probe);
    }

    /**
     * Record every ssd-frame actor added to or removed from the window group,
     * plus the frame identities before/after. StopFrameIdentityProbe returns
     * JSON with initial/final frame entries and synchronous child events, so a
     * title/class transition cannot drop and rebuild a frame between polls.
     */
    StartFrameIdentityProbe() {
        if (!this._enabled)
            return false;
        if (this._frameIdentityProbe) {
            try {
                global.window_group.disconnect(
                    this._frameIdentityProbe.addedId);
                global.window_group.disconnect(
                    this._frameIdentityProbe.removedId);
            } catch (_e) {
                // already gone
            }
            this._frameIdentityProbe = null;
        }
        const initial = [];
        for (const top of frameActors()) {
            knownFrameActors.add(top);
            initial.push(frameProbeInfo(top));
        }
        const events = [];
        const record = (kind, actor) => {
            if (!knownFrameActors.has(actor)) {
                let match = false;
                try {
                    match = hasStyleClass(actor, 'ssd-frame');
                } catch (_e) {
                    match = false;
                }
                if (!match)
                    return;
                knownFrameActors.add(actor);
            }
            events.push({
                kind,
                ...frameProbeInfo(actor),
                time_us: GLib.get_monotonic_time(),
            });
        };
        const addedId = global.window_group.connect('child-added',
            (_group, actor) => record('added', actor));
        const removedId = global.window_group.connect('child-removed',
            (_group, actor) => record('removed', actor));
        this._frameIdentityProbe = {initial, events, addedId, removedId};
        return true;
    }

    StopFrameIdentityProbe() {
        const probe = this._frameIdentityProbe;
        if (!probe)
            return JSON.stringify({initial: [], events: [], final: []});
        this._frameIdentityProbe = null;
        try {
            global.window_group.disconnect(probe.addedId);
            global.window_group.disconnect(probe.removedId);
        } catch (_e) {
            // already gone
        }
        const final = [];
        for (const top of frameActors()) {
            knownFrameActors.add(top);
            final.push(frameProbeInfo(top));
        }
        return JSON.stringify({
            initial: probe.initial,
            events: probe.events,
            final,
        });
    }

    _checkAlignment() {
        const probe = this._alignment;
        if (!probe)
            return;
        probe.samples++;
        for (const top of frameActors()) {
            const frame = debugStateOf(top)?.frame;
            if (!frame || frame.destroyed || !top.visible ||
                !frame.clientActor)
                continue;
            const state = frame.debugState();
            let offsetX = 0;
            let offsetY = 0;
            if (state.titlebarOverlayActive || state.overlay) {
                offsetX = 0;
                offsetY = 0;
            } else if (state.compactMode) {
                const border = state.borderWidth;
                offsetX = -border;
                offsetY = -border;
            } else {
                offsetY = -state.height;
            }
            // The frame origin is the visible window rect plus the mode
            // offset; the client actor paints at its buffer rect. Their
            // difference is the client's own shadow margin, if any.
            const visible = frame.win.get_frame_rect();
            const buffer = frame.win.get_buffer_rect();
            offsetX += visible.x - buffer.x;
            offsetY += visible.y - buffer.y;
            const [fx, fy] = stagePositionOf(top);
            const [cx, cy] = stagePositionOf(frame.clientActor);
            const dx = Math.abs(fx - (cx + offsetX));
            const dy = Math.abs(fy - (cy + offsetY));
            const worst = Math.max(dx, dy);
            if (worst > 0.5) {
                probe.mismatched++;
                probe.worst = Math.max(probe.worst, worst);
            }
        }
    }

    /**
     * The Shell frame is a plain window-group actor, so its title, the
     * controls' opacity and the button labels are the only handle the test
     * has on the chrome; find them through the extension's style classes.
     */
    _frames() {
        const frames = [];
        for (const top of frameActors()) {
            const actorDebug = debugStateOf(top);
            const impl = actorDebug?.frame ?? null;
            const state = impl?.debugState({partition: true}) ?? null;
            const chrome = actorDebug?.chrome ?? state?.chrome ?? null;
            const resizeLayer = actorDebug?.resizeLayer ??
                state?.resizeLayer ?? null;
            knownFrameActors.add(top);
            const frame = {
                frame_id: frameIdentity(top, impl),
                xwindow: x11WindowId(state?.window ??
                    actorDebug?.window ?? null),
                window_id: state?.window?.get_id?.() ?? 0,
                window_decorated: Boolean(
                    (actorDebug?.window ?? state?.window)?.decorated),
                window_skip_taskbar: Boolean(
                    (actorDebug?.window ?? state?.window)
                        ?.is_skip_taskbar?.()),
                title: '',
                handle_opacity: -1,
                buttons: [],
                clip: Boolean(top.clip_to_allocation),
                titlebar_y: 0,
                titlebar_stage_y: 0,
                titlebar_visible: false,
                titlebar_width: 0,
                titlebar_height: 0,
                titlebar_actor_height: 0,
                titlebar_overlap: Math.round(state?.titlebarOverlap ?? 0),
                titlebar_x: 0,
                drag_x: 0,
                title_x: 0,
                title_y: 0,
                controls_x: 0,
                icon_x: 0,
                button_rects: [],
                dots_visible: false,
                dots_x: 0,
                dots_width: 0,
                dots_height: 0,
                dot_count: 0,
                dot_rects: [],
                title_pill: null,
                controls_pill: null,
                app: null,
                visible: Boolean(top.visible),
                window_fullscreen: Boolean(state?.windowFullscreen),
                sampler: state?.sampler ?? null,
                sampled_fill_active: Boolean(impl?.view?.sampledFillActive),
                gpu_sample: (() => {
                    const sampler = impl?.surface?.topSampler ?? null;
                    if (!sampler)
                        return null;
                    const effects = impl?.clientActor?.get_effects?.() ?? [];
                    return {
                        valid: Boolean(sampler.valid),
                        revision: Number(sampler.revision) || 0,
                        edge: Number(sampler.edge) || 0,
                        band: Number(sampler.band) || 0,
                        attached: effects.includes(sampler),
                        capture_surfaces:
                            Number(sampler.captureSurfaceCount) || 0,
                        excluded_frame:
                            Boolean(sampler.excludedSkipped),
                    };
                })(),
                titlebar_hidden: Boolean(state?.titlebarHidden),
                half_anchor: state?.halfAnchor ?? null,
                tiled_titlebar_override:
                    Boolean(state?.tiledTitlebarOverride),
                reserve_strip_for_tiled:
                    Boolean(state?.reserveStripForTiled),
                tiled_titlebar_open: Boolean(state?.tiledTitlebarOpen),
                tiled_titlebar_closing:
                    Boolean(state?.tiledTitlebarClosing),
                maximized_titlebar_mode:
                    state?.maximizedTitlebarMode ?? 'inherit',
                normal_titlebar_behavior:
                    state?.normalTitlebarBehavior ?? null,
                tiled_titlebar_behavior:
                    state?.tiledTitlebarBehavior ?? null,
                overlay_menu_open: Boolean(impl?.overlayMenuOpen),
                mode_transition: (() => {
                    try {
                        return impl?.mode?.transitionState?.() ?? null;
                    } catch (_e) {
                        return null;
                    }
                })(),
                tile_state: state?.tileState ?? 'none',
                tile_managed: Boolean(state?.tileManaged),
                tile_target: state?.tileTarget ?? null,
                snap_preview_visible:
                    Boolean(state?.snapPreviewVisible),
                style: top.get_style() ?? '',
                frame_effects: (state?.view?.actor?.get_effects?.() ?? [])
                    .map(effect => {
                        const uniform = name => {
                            const value = effect._uniforms?.get?.(name);
                            return value ? [...value] : [];
                        };
                        return {
                            corner_style: effect._cornerStyle ?? 'round',
                            buffers: effect._buffers?.length ?? 0,
                            radii: uniform('radii'),
                            actor: uniform('actorSize'),
                            window: uniform('windowSize'),
                        };
                    }),
                x: Math.round(stagePositionOf(top)[0]),
                y: Math.round(stagePositionOf(top)[1]),
                width: Math.round(top.width),
                height: Math.round(top.height),
                shadow_layers: (() => {
                    return chrome?.state?.active
                        ? chrome.state.layers.length : 0;
                })(),
                chrome: chromeInfo(chrome),
                partition: (() => {
                    const partition = state?.partition ?? null;
                    const data = partition?.data ?? null;
                    if (!partition || !data)
                        return null;
                    const bg = partition.bg;
                    const children = [partition.left,
                        partition.line, partition.right];
                    const colour = c => [c.r, c.g, c.b];
                    return {
                        sidebar_on_left: Boolean(data.sidebarOnLeft),
                        visible: Boolean(bg.visible),
                        x: Math.round(bg.x),
                        y: Math.round(bg.y),
                        width: Math.round(bg.width),
                        height: Math.round(bg.height),
                        segments: data.segments.map(segment => ({
                            role: segment.role,
                            start: segment.start,
                            end: segment.end,
                            color: colour(segment.color),
                        })),
                        border: data.border ? {
                            start: data.border.start,
                            end: data.border.end,
                            color: colour(data.border.color),
                        } : null,
                        children: children.map(child => child ? {
                            visible: Boolean(child.visible),
                            x: Math.round(child.x),
                            y: Math.round(child.y),
                            width: Math.round(child.width),
                            height: Math.round(child.height),
                            style: surfaceStyle(child),
                        } : null),
                    };
                })(),
                work_area: (() => {
                    const workspace =
                        global.workspace_manager.get_active_workspace();
                    const win = actorDebug?.window ?? state?.window;
                    const area = workspace.get_work_area_for_monitor(
                        win?.get_monitor() ?? 0);
                    return {x: area.x, y: area.y, width: area.width,
                        height: area.height};
                })(),
                rim: (() => {
                    const info = chromeInfo(chrome);
                    if (!info || !info.frame)
                        return null;
                    const hasOutline = info.outline_width > 0 &&
                        info.outline_color[3] > 0;
                    return {
                        x: Math.round(info.frame.x),
                        y: Math.round(info.frame.y),
                        width: Math.round(info.frame.width),
                        height: Math.round(info.frame.height),
                        visible: Boolean(info.visible && hasOutline),
                        style: info.style,
                    };
                })(),
                resize_layer_visible: Boolean(resizeLayer?.visible),
                resize_handles: (() => {
                    const layer = resizeLayer;
                    if (!layer)
                        return [];
                    const names = [
                        ['NW_RESIZE', 'nw'], ['N_RESIZE', 'n'],
                        ['NE_RESIZE', 'ne'], ['W_RESIZE', 'w'],
                        ['E_RESIZE', 'e'], ['SW_RESIZE', 'sw'],
                        ['S_RESIZE', 's'], ['SE_RESIZE', 'se'],
                    ];
                    return layer.get_children().map(handle => {
                        const type = handle.get_cursor_type?.();
                        const legacy = debugStateOf(handle)?.cursor ?? '';
                        const cursor = type === undefined
                            ? (names.find(([key]) => key === legacy)?.[1] ?? '')
                            : (names.find(([key]) =>
                                Clutter.CursorType?.[key] === type)?.[1] ?? '');
                        const trackedInput = Boolean(
                            Main.layoutManager?._trackedActors?.some(entry =>
                                entry?.actor === handle &&
                                entry.affectsInputRegion));
                        const [handleX, handleY] =
                            stagePositionOf(handle);
                        return {
                            cursor,
                            visible: Boolean(handle.visible),
                            reactive: Boolean(handle.reactive),
                            stage_input: trackedInput,
                            x: Math.round(handleX),
                            y: Math.round(handleY),
                            width: Math.round(handle.width),
                            height: Math.round(handle.height),
                        };
                    });
                })(),
                below: null,
                above: null,
            };
            // Which window actor sits directly below and above the frame, so a
            // test can check the stacking the extension promises. An embedded
            // frame paints directly above its own client content.
            const windowTitle = sibling => {
                const win = sibling?.meta_window;
                if (!win || typeof win.get_title !== 'function')
                    return null;
                return win.get_title() ?? '';
            };
            const parentActor = top.get_parent?.() ?? null;
            if (parentActor?.meta_window) {
                frame.below = windowTitle(parentActor);
                const siblings = parentActor.get_parent()?.get_children() ?? [];
                const index = siblings.indexOf(parentActor);
                if (index >= 0 && index + 1 < siblings.length)
                    frame.above = windowTitle(siblings[index + 1]);
            } else {
                const siblings = parentActor?.get_children?.() ?? [];
                const index = siblings.indexOf(top);
                if (index > 0)
                    frame.below = windowTitle(siblings[index - 1]);
                if (index >= 0 && index + 1 < siblings.length)
                    frame.above = windowTitle(siblings[index + 1]);
            }
            // The x property of a layout child stays 0: St allocates the
            // children instead of setting a fixed position. Read the
            // transformed stage position a mirroring check can compare. A test
            // has to warm the stage up first, or the actors carry no
            // allocation yet.
            const visit = actor => {
                const [stageX, stageY] = stagePositionOf(actor);
                if (actor instanceof St.Label &&
                    hasStyleClass(actor, 'ssd-frame-title'))
                    frame.title = actor.text ?? '';
                if (hasStyleClass(actor, 'ssd-frame-title')) {
                    frame.title_x = Math.round(stageX);
                    frame.title_y = Math.round(stageY);
                    frame.title_width = Math.round(actor.width);
                    frame.title_height = Math.round(actor.height);
                    frame.title_visible = Boolean(actor.visible);
                    frame.title_opacity = actor.opacity;
                    frame.title_mapped = Boolean(actor.mapped);
                }
                if (hasStyleClass(actor, 'ssd-frame-icon')) {
                    frame.icon_x = Math.round(stageX);
                    frame.icon_width = Math.round(actor.width);
                    frame.icon_visible = Boolean(actor.visible);
                }
                if (hasStyleClass(actor, 'ssd-frame-drag')) {
                    frame.drag_x = Math.round(stageX);
                    frame.drag_width = Math.round(actor.width);
                    frame.drag_height = Math.round(actor.height);
                }
                if (hasStyleClass(actor, 'ssd-frame-controls')) {
                    frame.handle_opacity = actor.opacity;
                    frame.controls_x = Math.round(stageX);
                }
                if (hasStyleClass(actor, 'ssd-frame-titlebar')) {
                    frame.titlebar_y = actor.translation_y;
                    frame.titlebar_stage_y = Math.round(stageY);
                    frame.titlebar_visible = actor.visible;
                    frame.titlebar_width = Math.round(actor.width);
                    frame.titlebar_height = Math.round(
                        state?.height ?? actor.height);
                    frame.titlebar_actor_height = Math.round(actor.height);
                    frame.titlebar_x = Math.round(stageX);
                    frame.titlebar_style = surfaceStyle(actor);
                    frame.titlebar_css = actor.get_style() ?? '';
                    frame.titlebar_surface = actor._surfaceState ? {
                        corner_style: actor._surfaceEffect?._cornerStyle ??
                            'round',
                        radii: [...(actor._surfaceState.radii ?? [])],
                        fill: [...(actor._surfaceState.fill ?? [])],
                        separator: [...(actor._surfaceState.separator ?? [])],
                        separator_height: actor._surfaceState.separatorHeight ?? 0,
                        sampled_fill: actor._surfaceState.sampledFill ?? 0,
                        shader_sampled_mode: actor._surfaceEffect?._lastSampledMode ?? -1,
                        bound_sample: Boolean(actor._surfaceEffect?._boundTexture),
                        paint_count: actor._surfaceEffect?._paintCount ?? 0,
                        has_effect: Boolean(actor._surfaceEffect),
                    } : null;
                    frame.titlebar_children = actor.get_children().map(child =>
                        child.get_style_class_name?.() ?? '');
                }
                if (hasStyleClass(actor,
                    'ssd-frame-titlebar-backdrop')) {
                    const siblings = actor.get_parent()?.get_children?.() ?? [];
                    const titlebar = siblings.find(child =>
                        hasStyleClass(child, 'ssd-frame-titlebar'));
                    frame.titlebar_backdrop = {
                        visible: Boolean(actor.visible),
                        style: surfaceStyle(actor),
                        below_titlebar: Boolean(titlebar) &&
                            siblings.indexOf(actor) <
                                siblings.indexOf(titlebar),
                    };
                }
                if (hasStyleClass(actor, 'ssd-frame-dots')) {
                    frame.dots_visible = Boolean(actor.visible);
                    frame.dots_x = Math.round(stageX);
                    frame.dots_width = Math.round(actor.width);
                    frame.dots_height = Math.round(actor.height);
                    const dots = actor.get_children();
                    frame.dot_count = dots.length;
                    frame.dot_rects = dots.map(dot => {
                        const [dw, dh] = dot.get_transformed_size();
                        return {
                            x: Math.round(stagePositionOf(dot)[0]),
                            y: Math.round(stagePositionOf(dot)[1]),
                            width: Math.round(dw),
                            height: Math.round(dh),
                            visible: Boolean(dot.visible),
                        };
                    });
                }
                if (hasStyleClass(actor, 'ssd-frame-app')) {
                    frame.app = {
                        text: actor.text ?? '',
                        x: Math.round(stageX),
                        y: Math.round(stageY),
                        width: Math.round(actor.width),
                        height: Math.round(actor.height),
                        visible: Boolean(actor.visible),
                    };
                }
                if (hasStyleClass(actor, 'ssd-frame-pill')) {
                    const pill = {
                        x: Math.round(stageX),
                        y: Math.round(stageY),
                        width: Math.round(actor.width),
                        height: Math.round(actor.height),
                        visible: Boolean(actor.visible),
                        style: actor.get_style() ?? '',
                    };
                    if (hasStyleClass(actor, 'ssd-frame-pill-title'))
                        frame.title_pill = pill;
                    if (hasStyleClass(actor, 'ssd-frame-pill-controls'))
                        frame.controls_pill = pill;
                }
                if (hasStyleClass(actor, 'ssd-frame-button')) {
                    frame.buttons.push(actor.accessible_name ?? '');
                    const [bx, by] = actor.get_transformed_position();
                    const [bw, bh] = actor.get_transformed_size();
                    frame.button_rects.push({
                        name: actor.accessible_name ?? '',
                        x: Math.round(bx),
                        y: Math.round(by),
                        width: Math.round(bw),
                        height: Math.round(bh),
                        opacity: actor.opacity,
                        visible: Boolean(actor.visible),
                        style: actor.get_style() ?? '',
                        icon_style: actor.get_first_child?.()?.get_style?.() ??
                            '',
                        icon: actor.get_first_child?.()?.gicon?.to_string?.() ??
                            actor.get_first_child?.()?.icon_name ?? '',
                    });
                }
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

    _dialogInfo() {
        const group = Main.layoutManager.modalDialogGroup;
        const labels = [];
        const buttons = [];
        let rows = 0;
        let icons = 0;
        for (const actor of group.get_children()) {
            if (!actor.visible)
                continue;
            const visit = node => {
                if (hasStyleClass(node, 'wt-disable-app-row'))
                    rows++;
                if (hasStyleClass(node, 'wt-disable-app-icon') &&
                    node.get_child?.())
                    icons++;
                if (node instanceof St.Button) {
                    const text = node.label ?? node.get_label?.() ?? '';
                    if (text)
                        buttons.push(String(text));
                }
                if (node instanceof St.Label && node.visible) {
                    const text = node.text ?? '';
                    if (text)
                        labels.push(String(text));
                }
                for (const child of node.get_children?.() ?? [])
                    visit(child);
            };
            visit(actor);
        }
        return {
            visible: buttons.length > 0 || labels.length > 0,
            labels,
            buttons,
            rows,
            icons,
        };
    }

    ClickDialogButton(label) {
        if (!this._enabled)
            return false;
        const wanted = String(label);
        for (const actor of Main.layoutManager.modalDialogGroup.get_children()) {
            if (!actor.visible)
                continue;
            let found = null;
            const visit = node => {
                if (found)
                    return;
                if (node instanceof St.Button) {
                    const text = node.label ?? node.get_label?.() ?? '';
                    if (text === wanted) {
                        found = node;
                        return;
                    }
                }
                for (const child of node.get_children?.() ?? [])
                    visit(child);
            };
            visit(actor);
            if (found) {
                found.emit('clicked', 0);
                return true;
            }
        }
        return false;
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

    /**
     * Activate an entry of the open Shell window menu by its label, the way
     * a click does. The entry is the Shell's own or one the extension added;
     * the menu is reached through the actor's delegate, like _windowMenus().
     */
    ActivateWindowMenuItem(label) {
        if (!this._enabled)
            return false;
        for (const actor of Main.layoutManager.uiGroup.get_children()) {
            if (!hasStyleClass(actor, 'window-menu') || !actor.visible)
                continue;
            const menu = actor._delegate;
            const item = (menu?._getMenuItems?.() ?? []).find(entry =>
                firstLabelText(entry) === label);
            if (!item)
                continue;
            item.emit('activate', null);
            return true;
        }
        return false;
    }

    /**
     * Ask the Shell for a window's menu, the way a CSD titlebar's
     * xdg_toplevel.show_window_menu does: the Shell's WindowMenuManager
     * builds the menu and the extension adds its entry. The anchor is the
     * top centre of the window, so the popup opens below it.
     */
    ShowWindowMenu(match) {
        if (!this._enabled)
            return false;
        const win = this._findWindow(match);
        if (!win) {
            console.log(`[ssd-frame] test hook: ShowWindowMenu: ` +
                `no window matches "${match}"`);
            return false;
        }
        const r = win.get_frame_rect();
        const rect = new Mtk.Rectangle({
            x: Math.round(r.x + r.width / 2),
            y: Math.round(r.y),
            width: 0,
            height: 0,
        });
        global.window_manager.emit('show-window-menu', win,
            Meta.WindowMenuType.WM, rect);
        return true;
    }

    /**
     * Change the restored maximized-titlebar setting through the extension's
     * own settings object. Used to hit a live setting change during a mode
     * retract animation without external process startup timing.
     */
    _maximizedTitlebarSettings() {
        try {
            return extensionTracker()?._settings ?? null;
        } catch (_e) {
            return null;
        }
    }

    SetMaximizedTitlebarMode(value) {
        if (!this._enabled)
            return false;
        const settings = this._maximizedTitlebarSettings();
        if (!settings)
            return false;
        settings.set_string('maximized-titlebar-mode',
            String(value) === 'sliding' ? 'sliding' : 'inherit');
        return true;
    }

    async SetMaximizedTitlebarModeAfter(value, delayMs) {
        if (!this._enabled)
            return false;
        const delay = Number(delayMs);
        await this._wait(Number.isFinite(delay) ? Math.max(0, delay) : 0);
        return this.SetMaximizedTitlebarMode(value);
    }

    _frameRetracting() {
        for (const top of frameActors()) {
            const impl = debugStateOf(top)?.frame ?? null;
            if (!impl)
                continue;
            try {
                const transition = impl.mode?.transitionState?.() ?? null;
                if (transition && Object.entries(transition).some(
                    ([key, active]) =>
                        /closing/i.test(key) && Boolean(active)))
                    return true;
                if (impl.mode?._overlayBarClosing ||
                    impl.hoverController?._overlayBarClosing)
                    return true;
            } catch (_e) {
                // A mode tearing down has no retract state to report.
            }
        }
        return false;
    }

    async SetMaximizedTitlebarModeOnRetract(value, timeoutMs = 2000) {
        if (!this._enabled)
            return false;
        const timeout = Number(timeoutMs);
        const deadline = Date.now() +
            (Number.isFinite(timeout) ? Math.max(0, timeout) : 2000);
        while (Date.now() <= deadline) {
            if (this._frameRetracting())
                return this.SetMaximizedTitlebarMode(value);
            await this._wait(5);
        }
        return false;
    }

    /**
     * The overview preview clones: each framed window's preview should use
     * the composite clone-source group (client subtree with its embedded
     * frame + chrome) instead of the bare window actor, with the chrome clone
     * aligned and stacked around the content clone inside the group.
     */
    _overview() {
        const frames = new Map();
        for (const top of frameActors()) {
            const frame = debugStateOf(top)?.frame;
            if (frame?.clientActor)
                frames.set(frame.clientActor, frame);
        }
        const decorations = [];
        let direct = 0;
        const visit = actor => {
            for (const child of actor.get_children()) {
                if (child instanceof Clutter.Clone) {
                    const source = child.source ??
                        child.get_source?.() ?? null;
                    const sourceDebug = debugStateOf(source);
                    if (source?.meta_window) {
                        if (frames.has(source))
                            direct++;
                    } else if (sourceDebug?.content) {
                        const win = sourceDebug.window;
                        const client = sourceDebug.clientActor;
                        const content = sourceDebug.content;
                        const layers = sourceDebug.layers ?? [];
                        const siblings = source.get_children();
                        const aligned = layers.every(layer => {
                            if (!layer.clone || !layer.actor || !client)
                                return false;
                            return Math.abs(layer.clone.x -
                                (layer.actor.x - client.x)) <= 0.5 &&
                                Math.abs(layer.clone.y -
                                    (layer.actor.y - client.y)) <= 0.5;
                        });
                        const contentIndex = siblings.indexOf(content);
                        const below = layers.filter(layer => !layer.above);
                        const above = layers.filter(layer => layer.above);
                        const indexes = list => list.map(layer =>
                            siblings.indexOf(layer.clone));
                        const belowIndexes = indexes(below);
                        const aboveIndexes = indexes(above);
                        const ordered = list => list.every((value, index) =>
                            index === 0 || value > list[index - 1]);
                        let stacked = contentIndex >= 0 && layers.length > 0 &&
                            belowIndexes.every(index =>
                                index >= 0 && index < contentIndex) &&
                            aboveIndexes.every(index => index > contentIndex) &&
                            ordered(belowIndexes) && ordered(aboveIndexes);
                        const chromeLayers = layers.filter(layer =>
                            layer.kind === 'chrome');
                        const frameEmbedded = Boolean(
                            client?.get_children?.().some(child =>
                                hasStyleClass(child, 'ssd-frame')));
                        const chromeClone = chromeLayers[0]?.clone ?? null;
                        decorations.push({
                            window: win?.get_id() ?? 0,
                            title: win?.get_title?.() ?? '',
                            preview_visible: Boolean(child.visible),
                            group_visible: Boolean(source.visible),
                            group_opacity: source.opacity,
                            group_size: [Math.round(source.width),
                                Math.round(source.height)],
                            client_size: [
                                Math.round(client?.width ?? 0),
                                Math.round(client?.height ?? 0),
                            ],
                            content_clone: content?.source === client,
                            frame_embedded: frameEmbedded,
                            layer_count: layers.length,
                            frame_clone: Boolean(content && frameEmbedded),
                            frame_visible: Boolean(content && frameEmbedded),
                            chrome_clone: Boolean(chromeClone),
                            chrome_visible: chromeLayers.length > 0 &&
                                chromeLayers.every(layer =>
                                    Boolean(layer.clone?.visible)),
                            aligned: Boolean(aligned),
                            stacked: Boolean(stacked),
                        });
                    }
                }
                if (child.get_children().length > 0)
                    visit(child);
            }
        };
        if (Main.layoutManager?.overviewGroup)
            visit(Main.layoutManager.overviewGroup);
        let liveGroups = 0;
        for (const child of Main.uiGroup.get_children()) {
            if (debugStateOf(child)?.content)
                liveGroups++;
        }
        return {
            visible: Boolean(Main.overview.visible),
            direct_window_clones: direct,
            live_groups: liveGroups,
            decorations,
        };
    }

    _stopWorkspaceAnimationWatch() {
        if (this._workspaceAnimationWatchId) {
            try {
                global.stage.disconnect(this._workspaceAnimationWatchId);
            } catch (_e) {
                // the stage is already gone
            }
            this._workspaceAnimationWatchId = 0;
        }
        if (this._workspaceAnimationGroupId) {
            try {
                Main.uiGroup.disconnect(this._workspaceAnimationGroupId);
            } catch (_e) {
                // the UI group is already gone
            }
            this._workspaceAnimationGroupId = 0;
        }
    }

    _clearWorkspaceWatches() {
        this._stopWorkspaceAnimationWatch();
        for (const {actor, id} of this._workspaceWatches) {
            try {
                actor.disconnect(id);
            } catch (_e) {
                // the actor is gone
            }
        }
        this._workspaceWatches = [];
    }

    /**
     * Check the workspace switch animation actor tree: each cloned window
     * actor must have its frame and chrome copied beside it, at the same
     * relative offset and in the same stacking order, so the window does not
     * slide away from its decoration. Read on `after-update`, when the clone
     * group has been allocated for the next paint.
     */
    _checkWorkspaceAnimation() {
        const probe = this._workspaceAnimation;
        if (!probe)
            return;
        probe.samples++;
        const animations = Main.uiGroup.get_children().filter(actor =>
            hasStyleClass(actor, 'workspace-animation'));
        if (animations.length === 0) {
            if (probe.groups_seen > 0)
                this._stopWorkspaceAnimationWatch();
            return;
        }
        probe.groups_seen = Math.max(probe.groups_seen, animations.length);
        const frames = new Map();
        for (const top of frameActors()) {
            const frame = debugStateOf(top)?.frame;
            if (frame?.clientActor)
                frames.set(frame.clientActor, frame);
        }
        if (frames.size === 0)
            return;
        const clones = [];
        const visit = actor => {
            for (const child of actor.get_children()) {
                if (child instanceof Clutter.Clone)
                    clones.push(child);
                if (child.get_children().length > 0)
                    visit(child);
            }
        };
        for (const group of animations)
            visit(group);
        const seen = new Set(probe.windows.map(entry => entry.window));
        for (const windowClone of clones) {
            const source = windowClone.source ??
                windowClone.get_source?.() ?? null;
            const frame = source ? frames.get(source) : null;
            if (!frame || seen.has(frame.win.get_id()))
                continue;
            const expectedLayers = frame.animationLayers?.() ?? [];
            if (expectedLayers.length === 0)
                continue;
            const parent = windowClone.get_parent();
            if (!parent)
                continue;
            const siblings = parent.get_children();
            const windowIndex = siblings.indexOf(windowClone);
            const siblingDebugOf = sibling => {
                const source = sibling.source ?? sibling.get_source?.();
                return debugStateOf(source);
            };
            const decoClone = siblings.find(sibling =>
                sibling instanceof Clutter.Clone &&
                siblingDebugOf(sibling)?.cloneGroup &&
                siblingDebugOf(sibling)?.clientActor === source) ?? null;
            const cloneDebug = decoClone ? siblingDebugOf(decoClone) : null;
            const cloneGroup = decoClone
                ? (decoClone.source ?? decoClone.get_source?.())
                : null;
            const layers = cloneDebug?.layers ?? [];
            const expectedKinds = new Set(expectedLayers.map(layer =>
                layer.kind));
            const chromeLayers = layers.filter(layer =>
                layer.kind === 'chrome');
            const frameEmbedded = Boolean(source?.get_children?.().some(
                child => hasStyleClass(child, 'ssd-frame')));
            const active = layers.length > 0 && layers.every(layer =>
                layer.clone && !layer.clone.is_destroyed?.() &&
                layer.actor && !layer.actor.is_destroyed?.()) &&
                [...expectedKinds].every(kind =>
                    layers.some(layer => layer.kind === kind));
            const aligned = Boolean(active && decoClone &&
                cloneDebug && cloneDebug.content == null &&
                Math.abs(decoClone.x - windowClone.x) <= 0.5 &&
                Math.abs(decoClone.y - windowClone.y) <= 0.5 &&
                layers.every(layer =>
                    Math.abs(layer.clone.x -
                        (layer.actor.x - source.x)) <= 0.5 &&
                    Math.abs(layer.clone.y -
                        (layer.actor.y - source.y)) <= 0.5 &&
                    layer.clone.visible));
            const children = cloneGroup?.get_children() ?? [];
            const ordered = [
                ...layers.filter(layer => !layer.above),
                ...layers.filter(layer => layer.above),
            ].map(layer => active ? children.indexOf(layer.clone) : -1);
            let stacked = Boolean(active && decoClone &&
                windowIndex >= 0 &&
                siblings.indexOf(decoClone) > windowIndex &&
                ordered.every((index, position) =>
                    index >= 0 && (position === 0 ||
                        index > ordered[position - 1])));
            probe.windows.push({
                window: frame.win.get_id(),
                window_clone: {
                    x: Math.round(windowClone.x),
                    y: Math.round(windowClone.y),
                    visible: Boolean(windowClone.visible),
                },
                deco_clone: Boolean(decoClone),
                layer_kinds: layers.map(layer => layer.kind),
                frame_embedded: frameEmbedded,
                frame_clone: frameEmbedded,
                frame_visible: frameEmbedded,
                chrome_clone: chromeLayers.length > 0,
                chrome_visible: chromeLayers.length > 0 &&
                    chromeLayers.every(layer =>
                        Boolean(layer.clone?.visible)),
                aligned: Boolean(aligned),
                stacked: Boolean(stacked),
            });
            seen.add(frame.win.get_id());
        }
    }

    /**
     * Record whether an SSD frame and its chrome follow their client actor
     * when the workspace switch animation hides or shows that actor. A frame
     * left visible after the client hides is the workspace-switch ghost; a
     * frame still hidden when the client shows leaves a bare window.
     */
    _watchWorkspaceVisibility() {
        this._clearWorkspaceWatches();
        const probe = {hidden: [], shown: []};
        const csdProbe = {hidden: [], shown: []};
        this._workspaceVisibility = probe;
        this._workspaceCsdVisibility = csdProbe;
        this._workspaceAnimation = {samples: 0, groups_seen: 0, windows: []};
        this._workspaceAnimationWatchId = global.stage.connect('after-update',
            () => this._checkWorkspaceAnimation());
        // The animation group is inserted into uiGroup synchronously when the
        // Shell starts the slide. Sampling on that insertion is independent of
        // the stage frame clock, which older headless compositors may not tick
        // while the switch runs.
        this._workspaceAnimationGroupId = Main.uiGroup.connect('child-added',
            (_group, child) => {
                if (this._workspaceAnimation &&
                    hasStyleClass(child, 'workspace-animation'))
                    this._checkWorkspaceAnimation();
            });
        const tops = new Map();
        for (const top of frameActors()) {
            const win = debugStateOf(top)?.window;
            if (win)
                tops.set(win, top);
        }
        for (const actor of global.get_window_actors()) {
            const win = actor.meta_window;
            const top = win && tops.get(win);
            const csd = !top ? debugStateOf(actor)?.windowChrome ?? null : null;
            if (!win || (!top && !csd))
                continue;
            let last = Boolean(actor.visible);
            let id = 0;
            id = actor.connect('notify::visible', () => {
                const visible = Boolean(actor.visible);
                if (visible === last)
                    return;
                last = visible;
                if (top) {
                    const topDebug = debugStateOf(top);
                    const entry = {
                        window: win.get_id(),
                        frame_visible: Boolean(top.visible && top.mapped),
                        chrome_visible: Boolean(
                            topDebug?.chrome?.actor?.visible),
                        resize_visible: Boolean(
                            topDebug?.resizeLayer?.visible),
                    };
                    (visible ? probe.shown : probe.hidden).push(entry);
                } else {
                    const entry = {
                        window: win.get_id(),
                        chrome_visible: Boolean(csd?.actor?.visible),
                    };
                    (visible ? csdProbe.shown : csdProbe.hidden).push(entry);
                }
                try {
                    actor.disconnect(id);
                } catch (_e) {
                    // the actor is gone
                }
                this._workspaceWatches = this._workspaceWatches
                    .filter(watch => watch.id !== id);
            });
            this._workspaceWatches.push({actor, id});
        }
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
        this._watchWorkspaceVisibility();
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

    SetLocked(locked) {
        if (!this._enabled)
            return false;
        try {
            if (locked) {
                if (this._lockGrab)
                    return true;
                this._lockGrab = Main.pushModal(Main.uiGroup, {
                    actionMode: Shell.ActionMode.LOCK_SCREEN,
                });
                Main.sessionMode.pushMode('unlock-dialog');
            } else {
                if (!this._lockGrab)
                    return true;
                if (Main.sessionMode.currentMode === 'unlock-dialog')
                    Main.sessionMode.popMode('unlock-dialog');
                Main.popModal(this._lockGrab);
                this._lockGrab = null;
            }
            return true;
        } catch (e) {
            console.log(`[ssd-frame] test hook: SetLocked failed: ${e}`);
            return false;
        }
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
            const both = Meta.MaximizeFlags.HORIZONTAL |
                Meta.MaximizeFlags.VERTICAL;
            if (maximized) {
                if (typeof win.set_maximize_flags === 'function')
                    win.maximize();
                else
                    win.maximize(both);
            } else {
                if (typeof win.set_maximize_flags === 'function')
                    win.unmaximize();
                else
                    win.unmaximize(both);
            }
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
            const H = Meta.MaximizeFlags.HORIZONTAL;
            const V = Meta.MaximizeFlags.VERTICAL;
            const flags = (horizontal ? H : 0) | (vertical ? V : 0);
            if (typeof win.set_maximize_flags === 'function') {
                if (!flags)
                    win.unmaximize();
                else
                    win.set_maximize_flags(flags);
            } else if (!flags) {
                win.unmaximize(H | V);
            } else {
                // 46-48 save the unmaximized rectangle on maximize(); adding
                // the requested directions before dropping the others keeps
                // that saved rectangle from being overwritten with the
                // half-maximized geometry.
                const current =
                    (win.maximized_horizontally ? H : 0) |
                    (win.maximized_vertically ? V : 0);
                const add = flags & ~current;
                const drop = current & ~flags;
                if (add)
                    win.maximize(add);
                if (drop)
                    win.unmaximize(drop);
            }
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

    async WindowMove(match, x, y) {
        if (!this._enabled)
            return false;
        const win = this._findWindow(match);
        if (!win) {
            console.log(`[ssd-frame] test hook: WindowMove: no window matches "${match}"`);
            return false;
        }
        const targetX = Math.round(x);
        const targetY = Math.round(y);
        const initial = win.get_frame_rect();
        const startX = initial.x;
        const startY = initial.y;
        if (startX === targetX && startY === targetY)
            return true;
        // A move requested while the client is still completing its initial
        // map can be dropped by the compositor. Re-request while the rect has
        // not moved, but stop as soon as the compositor applies a different
        // position: a constrained move (such as the reserved-strip clamp) must
        // not be fought until the deadline.
        const deadline = Date.now() + 2000;
        while (this._enabled) {
            try {
                win.move_frame(true, targetX, targetY);
            } catch (e) {
                console.log(`[ssd-frame] test hook: WindowMove failed: ${e}`);
                return false;
            }
            await this._wait(50);
            const rect = win.get_frame_rect();
            if (rect.x === targetX && rect.y === targetY)
                return true;
            // A reserved work-area-top move can be clamped below the target
            // y by the frame; accept that constrained x, but keep retrying
            // when the requested x never arrived (the initial map drop case).
            if (rect.x === targetX && rect.y > targetY &&
                rect.y !== startY)
                return true;
            if (Date.now() >= deadline)
                return false;
        }
        return false;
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

    /**
     * Toggle one titlebar control's reactive flag so a pointer click is
     * delivered to the client surface/titlebar instead of the button actor.
     * Exercises the client-actor captured-event fallback.
     */
    SetControlReactive(title, control, reactive) {
        if (!this._enabled)
            return false;
        const titleText = String(title);
        const wanted = String(control).toLowerCase();
        for (const top of frameActors()) {
            const impl = debugStateOf(top)?.frame ?? null;
            if (!impl || impl.win?.get_title?.() !== titleText)
                continue;
            for (const button of impl.view?.buttons?.values?.() ?? []) {
                const names = [
                    button.controlName,
                    button.accessible_name,
                ].map(name => String(name ?? '').toLowerCase());
                if (!names.includes(wanted))
                    continue;
                button.reactive = Boolean(reactive);
                return true;
            }
        }
        return false;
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

    KeyDown(keysym) {
        return this._setKeysym(keysym, true);
    }

    KeyUp(keysym) {
        return this._setKeysym(keysym, false);
    }

    _setKeysym(keysym, pressed) {
        if (!this._enabled || !this._ensureDevices())
            return false;
        if (!Number.isInteger(keysym) || keysym <= 0) {
            console.log(`[ssd-frame] test hook: invalid keysym ${keysym}`);
            return false;
        }
        this._keyval(keysym >>> 0, pressed);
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
            // 47+ exposes the stage context; 46 uses the default backend.
            const backend = global.stage.context?.get_backend?.() ??
                Clutter.get_default_backend?.();
            const seat = backend?.get_default_seat?.();
            if (!seat)
                throw new Error('no Clutter seat');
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
