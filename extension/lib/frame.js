// The frame of one tagged window.
//
// Model A: the client keeps its content, and the frame reserves a titlebar
// strip above it. The window is moved down once by the titlebar height and the
// frame actor fills the strip plus the content rectangle (the content part is
// hidden behind the client's own actor, which sits directly above the frame).

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {CloneSourceGroup} from './cloneSource.js';
import {RoundedContentEffect} from './sharpContentEffect.js';
import {borderShift, chromeContrast, deriveChromeColors, parseCssColor,
    recolourSampledRings, shiftColor, toHex} from './contentColors.js';
import {confirmSampleKind, stripVerdict} from './colourSample.js';
import {parseDecorationLayout} from './decorations.js';
import {mergeChromeStyles} from './userStyle.js';
import {WindowChrome, parseShadowText} from './windowChrome.js';
import {WindowControl} from './windowControl.js';
import {sampleWindowTop} from './windowColors.js';

export const TAG_SSD = 'ssd-frame:ssd';
export const TAG_CSD = 'ssd-frame:csd';
export const TITLEBAR_HEIGHT = 37;
// One stage pixel of overlap into the content column, so a fractional
// scale/allocation rounding seam cannot leave a 1 px desktop gap between the
// titlebar and the client below it.
const TITLEBAR_OVERLAP = 1;

const SAMPLE_DELAY_MS = 300;
const SAMPLE_RETRY_MS = 600;
// Coalesce damage bursts into one top-edge readback; a titlebar/tab colour
// change lands within a frame or two instead of waiting for the periodic
// sample, while a playing video does not trigger a readback per frame.
const DAMAGE_SAMPLE_DELAY_MS = 50;
const ICON_SIZE = 16;
const CORNER_RADIUS = 12;
const CLICK_DISTANCE = 12;
const DOUBLE_CLICK_MS = 300;
const SNAP_THRESHOLD = 16;
const BORDER_WIDTH = 1;
const HOVER_POLL_MS = 50;
const CAPSULE_GAP = 6;
const CAPSULE_SIDE_MARGIN = 10;
const CAPSULE_PAD_X = 12;
const CAPSULE_PAD_Y = 6;
const CAPSULE_CONTENT_GAP = 6;
// Maximum logical width of the title label inside its hover-capsule pill.
const CAPSULE_TITLE_MAX_WIDTH = 280;
// The compact chrome mode behaves like the reserved titlebar but with a
// slim strip carrying only the three drag dots, in logical pixels.
const COMPACT_TITLEBAR_HEIGHT = 16;
const DOT_SIZE = 3;
const DOT_GAP = 3;

/** Read a CSS padding/margin shorthand as physical top/right/bottom/left. */
function cssBox(value, fallback = {top: 0, right: 0, bottom: 0, left: 0}) {
    if (!value)
        return {...fallback};
    const parts = String(value).trim().split(/\s+/)
        .map(part => Number.parseFloat(part))
        .map(number => Number.isFinite(number) ? number : 0);
    if (parts.length === 0 || parts.length > 4)
        return {...fallback};
    const [top, right = top, bottom = top, left = right] = parts;
    return {top, right, bottom, left};
}

/** One metric box from userStyle.js, or the parsed shorthand text. */
function metricBox(text, box) {
    if (!text || String(text).includes('-'))
        return {top: 0, right: 0, bottom: 0, left: 0};
    if (box && ['top', 'right', 'bottom', 'left']
        .every(side => Number.isFinite(box[side])))
        return box;
    return cssBox(text);
}

function pxLength(value) {
    if (typeof value === 'number')
        return Number.isFinite(value) ? value : 0;
    const match = String(value ?? '').trim().match(
        /^(-?(?:\d+(?:\.\d+)?|\.\d+))(?:px)?$/);
    return match ? Number(match[1]) : 0;
}

// A sampled titlebar follows the colour of the window's top edge. A new sample
// every eight hundred milliseconds keeps a video from staling the tint while
// staying far below a per-frame readback.
const TOP_SAMPLE_MS = 800;
// The sample reads the first six window pixels of the client, not the whole
// strip the titlebar reserves: the bar sits next to that edge, and a toolbar
// lower down is not what it should blend with.
const CONTENT_SAMPLE_HEIGHT = 6;

// "Fullscreen to Window": a fullscreen toplevel keeps the window size it had
// before, so the client's fullscreen content fills that window instead of the
// monitor. The rect is clamped to the work area and never smaller than this.
const WINDOW_FULLSCREEN_MIN_WIDTH = 200;
const WINDOW_FULLSCREEN_MIN_HEIGHT = 120;
const WINDOW_FULLSCREEN_SHARE = 0.7;
const WINDOW_FULLSCREEN_RESTORE_MS = 80;

function isTransparent(value) {
    if (!value)
        return false;
    const text = value.trim().toLowerCase();
    if (text === 'transparent')
        return true;
    const match = text.match(/^rgba\([^)]*,\s*([\d.]+)\s*\)$/);
    return match ? Number(match[1]) === 0 : false;
}

/**
 * The constraint that keeps a window in "fullscreen to window" mode at its
 * window rectangle while the client is fullscreen. Mutter runs external
 * constraints after the fullscreen constraint, so this is the supported way
 * to give a fullscreen toplevel a size other than the monitor: the client
 * still sees `fullscreen`, the video or page fills the window, and the frame
 * keeps its titlebar and rounded corners.
 *
 * The same constraint keeps a top-edge resize from pushing the reserved
 * titlebar above the work area. Without it the client can be resized under the
 * panel, the frame sees no room above it, switches to the overlay bar and
 * covers the top of the content (an editor tab bar) until it is dragged back
 * down.
 */
const WindowFullscreenConstraint = GObject.registerClass({
    Implements: [Meta.ExternalConstraint],
}, class WindowFullscreenConstraint extends GObject.Object {
    _init(frame) {
        super._init();
        this._frame = frame;
    }

    vfunc_constrain(_window, info) {
        const frame = this._frame;
        if (!frame || frame._destroyed)
            return true;
        if (frame._windowFullActive()) {
            info.set_rect(frame._constrainWindowRect());
            return true;
        }
        if (!frame._topResizeActive)
            return true;
        const area = frame._workArea();
        const rect = info.new_rect;
        if (!area || !rect) {
            if (!frame._topResizeClamped) {
                frame._topResizeClamped = true;
                console.log(`[ssd-frame-shell] top-resize ` +
                    `${frame.win.get_id()} no proposed rect`);
            }
            return true;
        }
        const bar = frame._compactMode() ? 0 : frame.height;
        const minY = area.y + bar;
        if (rect.y >= minY)
            return true;
        const bottom = rect.y + rect.height;
        info.set_rect(new Mtk.Rectangle({
            x: rect.x,
            y: minY,
            width: rect.width,
            height: Math.max(1, bottom - minY),
        }));
        if (!frame._topResizeClamped) {
            frame._topResizeClamped = true;
            console.log(`[ssd-frame-shell] top-resize ` +
                `${frame.win.get_id()} clamp y ${rect.y} -> ${minY}`);
        }
        return true;
    }
});

/**
 * A frame is created only once a window carries the SSD tag. It owns:
 *   - the titlebar actor (input: drag, double-click, right-click menu,
 *     window buttons),
 *   - the frame background behind the client (currently transparent),
 *   - the window-signal handlers that keep the geometry in sync.
 *
 * `window_group` stacking is the tracker's job; the frame only re-inserts
 * itself when the client actor is known.
 */
export class Frame {
    constructor(win, actor, options = {}) {
        this.win = win;
        this.clientActor = actor;
        this.reserved = false;
        this._lastPress = null;
        this._destroyed = false;
        this._closing = false;
        this._overlay = false;
        this._snap = null;
        this._preview = null;
        this._resizeLayer = null;
        this._resizeHandles = null;
        this._slidingOpen = false;
        this._slideClosing = false;
        this._hoverTimerId = 0;
        this._capsuleOpen = false;
        this._capsuleClosing = false;
        this._capsuleGeometry = null;
        this._capsuleHitRects = null;
        // A CSD window has its own chrome; the extension only draws a
        // hover capsule while "fullscreen to window" mode is on. The frame is
        // created dormant (no actors shown, no content effect) and becomes
        // active with the mode.
        this._chromeOnly = Boolean(options.csdChrome);
        this._chromeActive = !this._chromeOnly;
        this._onModeChanged = options.onModeChanged ?? null;
        this._chromeMode = this._chromeOnly
            ? 'hover-transparent'
            : (['border', 'sliding', 'capsule', 'hover-transparent']
                .includes(options.chromeMode)
                ? options.chromeMode
                : 'always');
        this._baseHeight = options.height ?? TITLEBAR_HEIGHT;
        this._scale = this._monitorScale();
        this.height = Math.round((this._borderMode()
            ? COMPACT_TITLEBAR_HEIGHT : this._baseHeight) * this._scale);
        this._settingsRadius = options.radius ?? CORNER_RADIUS;
        this._showTitle = options.showTitle ?? true;
        this._radius = this._settingsRadius;
        this._radii = [this._settingsRadius, this._settingsRadius,
            this._settingsRadius, this._settingsRadius];
        this._userStyle = null;
        this._baseStyle = options.baseStyle ?? null;
        this._themeStyle = mergeChromeStyles(this._baseStyle, null);
        this._decorationLayout = options.layout ?? '';
        this._controlsSpacing = 3;
        this._foreground = null;
        this._systemStyle = options.systemStyle ?? null;
        this._shadow = null;
        this._backdropShadow = null;
        this._contrastShadow = null;
        this._contrastBackdropShadow = null;
        this._shadowSource = null;
        this._themeMode = null;
        // "Fullscreen to Window": the mode flag, the window rect it pins the
        // fullscreen toplevel to, the last normal rect used as that target,
        // and the external constraint that enforces it.
        this._windowFullscreen = false;
        this._overlayTitlebar = false;
        this._windowRect = null;
        this._normalRect = null;
        this._windowRectDirty = false;
        this._constraint = null;
        this._topResizeActive = false;
        this._topResizeClamped = false;
        this._grabBeginId = global.display.connect('grab-op-begin',
            (_display, win, op) => {
                if (win === this.win)
                    this._onGrabOpBegin(op);
            });
        this._grabEndId = global.display.connect('grab-op-end',
            (_display, win) => {
                if (win === this.win)
                    this._onGrabOpEnd();
            });
        this._clientVisibleId = 0;
        this._damagedId = 0;
        this._resizeDrag = null;
        this._resizeGrab = null;
        this._resizeMotionId = 0;
        this._resizeReleaseId = 0;
        this._restoreId = 0;
        this._square = this._squareState();
        this._titlebarStyle = null;
        this._titlebarContrast = null;
        this._titlebarInfo = null;
        this._accent = options.accent ?? '#3584e4';
        this._autoColors = !this._chromeOnly &&
            (options.autoColors ?? false);
        this._contentColors = null;
        // The safe first look is a reserved strip; a single sample that
        // differs is held until the next one agrees.
        this._sampleKind = 'uniform';
        this._sampleVotes = 0;
        this._sampleId = 0;
        this._dirtySampleId = 0;
        this._dirtyPending = false;
        this._sampling = false;
        this._resamplePending = false;
        this._sampleKey = null;
        // The previous sample's cells, for the motion check between samples.
        this._sampleCells = null;
        this._inLayout = false;
        this._layoutPending = false;
        // The frame, its shadow host and its rim follow the client actor's
        // allocation, not only the Meta.Window rectangle: the two can differ
        // for one frame while the compositor moves a dragged window.
        this._follow = [];
        this._overviewCloneGroup = null;
        this._isDialog = win.get_window_type() !== Meta.WindowType.NORMAL ||
            Boolean(win.get_transient_for?.());

        this.actor = new St.Widget({
            style_class: 'ssd-frame',
            reactive: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        // One analytic chrome actor paints every shadow layer and the inner
        // outline in a single shader pass (see windowChrome.js). It sits above
        // this window's client/titlebar and below higher windows; its interior
        // is masked so it never tints the content.
        this._chrome = this._chromeOnly ? null : new WindowChrome('frame');
        this.actor._ssdWindow = this.win;
        // The test hook reads the frame's mode and bar height for the
        // allocation probe that proves the chrome paints with the client.
        this.actor._ssdFrame = this;
        this.actor._ssdChrome = this._chrome;
        // The test hook reads the "fullscreen to window" mode as well.
        this.actor._ssdWindowFullscreen = false;
        // Glue the frame and chrome to the client actor's painted position. A
        // BindConstraint is resolved in the same allocation pass as the actor
        // it follows, so a window moved by the compositor during a grab cannot
        // paint its chrome one frame behind its content.
        this._bindFollow(this.actor);
        if (this._chrome)
            this._bindFollow(this._chrome.actor);
        if (this._compactMode() && !this._chromeOnly)
            this.actor.add_style_class_name('ssd-frame-border');
        // The sliding bar retracts above the content; without a clip the
        // hidden part is painted outside the window during the animation.
        this.actor.clip_to_allocation = this._sliding();

        // A CSD window keeps its own rounding shader; its mode frame only
        // provides the hover capsule, the drag and the resize strips.
        this._effect = null;
        this._effectAttached = false;
        // Masks the sliding titlebar strip to rounded top corners while it
        // animates; created lazily because only sliding mode needs it.
        this._slideClip = null;
        if (!this._chromeOnly) {
            this._effect = new RoundedContentEffect();
            this.clientActor.add_effect(this._effect);
            this._effectAttached = true;
        }

        // Sampled sidebar + divider + content layouts paint the titlebar as
        // the same column bands, carrying the divider up through the bar.
        // The three plain widgets sit behind the titlebar inside the frame.
        this._partitionBg = new St.Widget({
            style_class: 'ssd-frame-partition',
            reactive: false,
            visible: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        this._partitionLeft = new St.Widget({
            style_class: 'ssd-frame-partition-left',
            reactive: false,
        });
        this._partitionLine = new St.Widget({
            style_class: 'ssd-frame-partition-border',
            reactive: false,
        });
        this._partitionRight = new St.Widget({
            style_class: 'ssd-frame-partition-right',
            reactive: false,
        });
        this._partitionBg.add_child(this._partitionLeft);
        this._partitionBg.add_child(this._partitionLine);
        this._partitionBg.add_child(this._partitionRight);
        this._titlebarWidth = 0;
        this.actor.add_child(this._partitionBg);

        this.titlebar = new St.BoxLayout({
            style_class: 'ssd-frame-titlebar',
            reactive: true,
            x_expand: true,
            visible: !this._compactMode() && !this._sideTiled(),
        });
        this.actor.add_child(this.titlebar);

        // The decoration layout splits the bar into a start side, the title
        // and an end side. St.BoxLayout mirrors the sides with the text
        // direction, so the layout string keeps GTK's start/end meaning.
        this.startBox = new St.BoxLayout({
            style_class: 'ssd-frame-start',
            reactive: true,
            x_expand: false,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.dragBox = new St.BoxLayout({
            style_class: 'ssd-frame-drag',
            reactive: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this.endBox = new St.BoxLayout({
            style_class: 'ssd-frame-end',
            reactive: true,
            x_expand: false,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.titlebar.add_child(this.startBox);
        this.titlebar.add_child(this.dragBox);
        this.titlebar.add_child(this.endBox);

        // Hover capsule mode splits the floating titlebar into two separate
        // pills placed against the two sides of the window: one carries the
        // icon and title, the other the window controls. A fixed-layout layer
        // positions them manually so each pill keeps its natural width.
        this._capsuleLayer = new St.Widget({
            reactive: false,
            visible: false,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
            layout_manager: new Clutter.FixedLayout(),
        });
        this._titlePill = new St.BoxLayout({
            style_class: 'ssd-frame-pill ssd-frame-pill-title ' +
                'ssd-frame-floating',
            reactive: true,
            visible: false,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
        });
        this._controlsPill = new St.BoxLayout({
            style_class: 'ssd-frame-pill ssd-frame-pill-controls ' +
                'ssd-frame-floating',
            reactive: true,
            visible: false,
            y_align: Clutter.ActorAlign.FILL,
        });
        this._capsuleLayer.add_child(this._titlePill);
        this._capsuleLayer.add_child(this._controlsPill);
        this.titlebar.add_child(this._capsuleLayer);

        this.icon = this._makeIcon();
        this.title = new St.Label({
            text: this._title(),
            style_class: 'ssd-frame-title',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        // Compact border mode has no title, icon or controls in its hover
        // capsule; only the three-dot drag handle is shown.
        this.title.visible = this._showTitle && !this._borderMode();

        // Hover capsule's title pill: icon + two-line text stack (title over
        // the application name). The stack is only attached in capsule mode;
        // the title returns to dragBox in every other mode.
        this._appLabel = new St.Label({
            text: this._appName(),
            style_class: 'ssd-frame-app',
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._appLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._appLabel.visible = false;
        this._capsuleText = new St.BoxLayout({
            style_class: 'ssd-frame-capsule-text',
            reactive: false,
            visible: false,
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.dragBox.add_child(this.title);

        // The compact border's drag handle: three dots inside the small pill.
        this._dragDots = new St.BoxLayout({
            style_class: 'ssd-frame-dots',
            reactive: false,
            visible: false,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._dots = [];
        for (let i = 0; i < 3; i++) {
            const dot = new St.Widget({
                style_class: 'ssd-frame-dot',
                reactive: false,
            });
            this._dragDots.add_child(dot);
            this._dots.push(dot);
        }
        this.dragBox.add_child(this._dragDots);

        // Mutter decides which controls a window may use. Dialogs and
        // transient children never minimize or maximize, and a non-resizable
        // window has no maximize button; libadwaita hides them the same way.
        const controls = this._controlOptions();
        this.minimizeButton = controls.minimize
            ? this._button('window-minimize-symbolic', 'ssd-frame-minimize',
                () => this.win.minimize(), 'Minimize')
            : null;
        this.maximizeButton = controls.maximize
            ? this._button(this._maximizeIcon(), 'ssd-frame-maximize',
                () => this._toggleMaximize(), 'Maximize')
            : null;
        this.closeButton = controls.close
            ? this._button('window-close-symbolic', 'ssd-frame-close',
                () => this.win.delete(global.get_current_time()), 'Close')
            : null;
        this._buttons = new Map();
        for (const [name, button] of [['minimize', this.minimizeButton],
            ['maximize', this.maximizeButton], ['close', this.closeButton]]) {
            if (button)
                this._buttons.set(name, button);
        }
        this.controls = this.endBox;
        this._applyControlLayout();

        for (const actor of [this.startBox, this.dragBox, this.endBox,
            this._titlePill, this._controlsPill]) {
            actor.connect('button-press-event',
                (_actor, event) => this._onBarPress(event));
        }
        this._buildResizeLayer();

        win.connectObject(
            'position-changed', () => this._layout(),
            'size-changed', () => this._layout(),
            'notify::title', () => this.title.set_text(this._title()),
            'notify::appears-focused', () => this._syncFocus(),
            'notify::minimized', () => this.sync(),
            'notify::fullscreen', () => this._onFullscreenChanged(),
            'notify::maximized-horizontally', () => this.sync(),
            'notify::maximized-vertically', () => this.sync(),
            'workspace-changed', () => this.sync(),
            'unmanaged', () => {
                // Mutter tears the workspace state down before the actor;
                // never ask a closing window about its workspace again.
                this._closing = true;
                this.destroy();
            },
            this);

        // The Shell hides a window actor when its workspace leaves the
        // active set or the window is otherwise not shown. The frame and its
        // chrome are separate actors in window_group, so they must follow the
        // client's visibility in the same turn instead of waiting for the
        // next poll: the workspace slide only clones the window actor, and a
        // frame left visible would ghost at the old place when it ends.
        this._clientVisibleId = actor.connect('notify::visible', () => {
            if (!this._destroyed && !this._closing)
                this.sync();
        });
        // The actor reports surface damage without a region; a coalesced
        // sample after damage keeps the titlebar colour in step with the top
        // edge when a headerbar or tab changes.
        try {
            this._damagedId = actor.connect('damaged', () => {
                if (!this._destroyed && !this._closing)
                    this._onWindowDamaged();
            });
        } catch (_e) {
            this._damagedId = 0;
        }
        global.window_group.add_child(this.actor);
        if (this._chrome)
            global.window_group.add_child(this._chrome.actor);
        this.applyTheme();

        this._reserve();
        this._layout();
        this._syncFocus();
        this.sync();
        if (this._chromeActive)
            this._startHoverTimer();
        if (this._autoColors)
            this._scheduleSample();

        console.log(`[ssd-frame-shell] ${this._chromeOnly ? 'csd frame' : 'decorate'} ` +
            `${win.get_id()} ` +
            `"${this._title()}" tag=${win.get_tag?.() ?? TAG_SSD} ` +
            `dialog=${this._isDialog} ` +
            `chrome=${this._chromeMode} scale=${this._scale} bar=${this.height}`);

        // The titlebar mirrors with Clutter's text direction. Log the
        // allocated sides once, so a test can check that the controls moved
        // to the left in RTL.
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            if (this._destroyed || !this.titlebar || !this.controls)
                return GLib.SOURCE_REMOVE;
            const rtl = this.titlebar.get_text_direction() ===
                Clutter.TextDirection.RTL;
            console.log(`[ssd-frame-shell] direction ${win.get_id()} ` +
                `${rtl ? 'rtl' : 'ltr'} controls-x=${Math.round(this.controls.x)} ` +
                `drag-x=${Math.round(this.dragBox.x)} width=${this.titlebar.width} ` +
                `start=${this.startBox.width} drag=${this.dragBox.width} ` +
                `end=${this.endBox.width} title=${this.title.width} ` +
                `title-x=${Math.round(this.title.x)} icon=${this.icon.width}`);
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Whether the window menu's "Fullscreen to Window" mode is on. */
    get windowFullscreen() {
        return this._windowFullscreen;
    }

    /** Whether the mode is on and the client is actually fullscreen. */
    _windowFullActive() {
        if (!this._windowFullscreen || this._destroyed || this._closing)
            return false;
        return Boolean(this.win?.is_fullscreen?.());
    }

    /**
     * Switch "fullscreen to window" for this window. The client is not
     * unfullscreened: the mode only decides whether the fullscreen rectangle
     * is the monitor or the window. Enabling it while the window is already
     * fullscreen shrinks the window immediately; disabling it expands the
     * fullscreen window to the monitor again.
     */
    setWindowFullscreen(enabled) {
        if (this._destroyed || Boolean(enabled) === this._windowFullscreen)
            return;
        this._windowFullscreen = Boolean(enabled);
        if (this._chromeOnly && this._chromeActive !== this._windowFullscreen) {
            this._chromeActive = this._windowFullscreen;
            if (this._chromeActive) {
                this._startHoverTimer();
            } else {
                this._closeCapsule(true);
                this._stopHoverTimer();
            }
        }
        if (this._windowFullscreen) {
            this._windowRect = {...(this._normalRect ?
                this._normalRect : this._defaultWindowRect())};
            this._windowRectDirty = false;
            this._registerConstraint();
            if (this.win.is_fullscreen())
                this._applyWindowRect();
        } else {
            this._unregisterConstraint();
        }
        if (this.actor)
            this.actor._ssdWindowFullscreen = this._windowFullscreen;
        this._square = this._squareState();
        this._titlebarStyle = null;
        this._shadowSource = null;
        this._lastLayout = null;
        this.sync();
        this._applyTitlebarStyle();
        this._applyFrameStyle();
        this._layout();
        this.restack();
        this._onModeChanged?.();
        console.log(`[ssd-frame-shell] window-fullscreen ` +
            `${this.win.get_id()} ${this._windowFullscreen ? 'on' : 'off'}`);
    }

    _registerConstraint() {
        if (this._constraint || !this.win)
            return;
        this._constraint = new WindowFullscreenConstraint(this);
        try {
            this.win.add_external_constraint(this._constraint);
        } catch (e) {
            console.log(`[ssd-frame-shell] constraint failed: ${e}`);
            this._constraint = null;
        }
    }

    _unregisterConstraint() {
        const constraint = this._constraint;
        if (!constraint)
            return;
        this._constraint = null;
        try {
            this.win.remove_external_constraint(constraint);
        } catch (_e) {
            // the window is closing
        }
        // Without the constraint, fullscreen owns the monitor again; the next
        // move applies that, so the client is not left at the old window rect.
        if (!this._destroyed && !this._closing && this.win.is_fullscreen())
            this._applyWindowRect();
    }

    /**
     * A top-edge resize of a reserved window must stop where the titlebar
     * reaches the work area. Mutter only knows the client rectangle, so
     * without the constraint it resizes the client under the panel; the frame
     * then has no room above it, switches to the overlay bar and covers the
     * top of the content (a tab bar) until the window is dragged down again.
     */
    _onGrabOpBegin(op) {
        if (!this.reserved || this._overlay || this._compactMode() ||
            this._titlebarOverlayActive() || this._squareState())
            return;
        if (op !== Meta.GrabOp.RESIZING_N &&
            op !== Meta.GrabOp.RESIZING_NW &&
            op !== Meta.GrabOp.RESIZING_NE)
            return;
        this._topResizeActive = true;
        this._topResizeClamped = false;
        this._registerConstraint();
        console.log(`[ssd-frame-shell] top-resize ` +
            `${this.win.get_id()} begin`);
    }

    _onGrabOpEnd() {
        if (!this._topResizeActive)
            return;
        this._topResizeActive = false;
        this._topResizeClamped = false;
        if (!this._windowFullActive())
            this._unregisterConstraint();
    }

    _applyWindowRect() {
        const rect = this._windowRect;
        if (!rect || this._destroyed || this._closing)
            return;
        this.win.move_resize_frame(true, rect.x, rect.y,
            rect.width, rect.height);
    }

    /** The rect the constraint enforces, clamped to the window's work area. */
    _constrainWindowRect() {
        const source = this._windowRect ?? this._normalRect ??
            this._defaultWindowRect();
        const area = this._workAreaForRect(source);
        const minWidth = Math.round(WINDOW_FULLSCREEN_MIN_WIDTH * this._scale);
        const minHeight =
            Math.round(WINDOW_FULLSCREEN_MIN_HEIGHT * this._scale);
        let width = Math.max(minWidth, Math.round(source.width));
        let height = Math.max(minHeight, Math.round(source.height));
        if (!area) {
            return new Mtk.Rectangle({x: Math.round(source.x),
                y: Math.round(source.y), width, height});
        }
        // The reserved titlebar lies above the client and has to stay on the
        // work area too; a compact or transparent-overlay chrome floats over
        // the client and needs no room above it.
        const bar = this._compactMode() || this._titlebarOverlayActive()
            ? 0 : this.height;
        width = Math.min(width, area.width);
        height = Math.min(height, Math.max(minHeight, area.height - bar));
        const x = Math.min(Math.max(Math.round(source.x), area.x),
            area.x + area.width - width);
        const y = Math.min(Math.max(Math.round(source.y), area.y + bar),
            area.y + area.height - height);
        return new Mtk.Rectangle({x, y, width, height});
    }

    _workAreaForRect(rect) {
        const monitor = this._monitorAt(
            rect.x + Math.round(rect.width / 2),
            rect.y + Math.round(rect.height / 2));
        return monitor === null ? this._workArea() : this._workArea(monitor);
    }

    /** A fallback window rect for a window that never had a normal one. */
    _defaultWindowRect() {
        const area = this._workArea();
        if (!area)
            return {x: 0, y: 0, width: 800, height: 600};
        const width = Math.max(
            Math.round(WINDOW_FULLSCREEN_MIN_WIDTH * this._scale),
            Math.round(area.width * WINDOW_FULLSCREEN_SHARE));
        const height = Math.max(
            Math.round(WINDOW_FULLSCREEN_MIN_HEIGHT * this._scale),
            Math.round(area.height * WINDOW_FULLSCREEN_SHARE));
        return {
            x: area.x + Math.round((area.width - width) / 2),
            y: area.y + Math.round((area.height - height) / 2),
            width,
            height,
        };
    }

    /**
     * The fullscreen state changed. Entering the state with the mode on
     * needs the window rect the constraint pins; leaving it gives the window
     * back to Mutter, which restores the rect it saved when fullscreen
     * began. A user move or resize during window mode is restored after that.
     */
    _onFullscreenChanged() {
        if (this._destroyed)
            return;
        if (this.win.is_fullscreen()) {
            if (this._windowFullscreen && !this._windowRect) {
                this._windowRect = {...(this._normalRect ?
                    this._normalRect : this._defaultWindowRect())};
                this._windowRectDirty = false;
            }
        } else if (this._windowFullscreen) {
            const target = this._windowRectDirty && this._windowRect
                ? {...this._windowRect} : null;
            this._windowRect = null;
            this._windowRectDirty = false;
            if (target)
                this._scheduleWindowRestore(target);
        }
        this.sync();
    }

    _scheduleWindowRestore(rect) {
        if (this._restoreId)
            GLib.source_remove(this._restoreId);
        this._restoreId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            WINDOW_FULLSCREEN_RESTORE_MS, () => {
                this._restoreId = 0;
                if (this._destroyed || this._closing ||
                    this.win.is_fullscreen() || this.win.minimized)
                    return GLib.SOURCE_REMOVE;
                this._normalRect = {...rect};
                this.win.move_resize_frame(true, rect.x, rect.y,
                    rect.width, rect.height);
                return GLib.SOURCE_REMOVE;
            });
    }

    /**
     * Move the client. In window-fullscreen mode the constraint owns the
     * rect, so the target has to move first or the constraint would undo the
     * move on the same frame.
     */
    _moveFrame(x, y) {
        if (this._windowFullActive() && this._windowRect) {
            this._windowRect.x = x;
            this._windowRect.y = y;
            this._windowRectDirty = true;
        }
        this.win.move_frame(true, x, y);
    }

    _resizeFrame(x, y, width, height) {
        if (this._windowFullActive()) {
            this._windowRect = {x, y, width, height};
            this._windowRectDirty = true;
        }
        this.win.move_resize_frame(true, x, y, width, height);
    }

    /**
     * A press on the icon, the title or an empty part of the bar starts a
     * move grab; a press on a window control must reach the button instead.
     * A right click opens the Shell's window menu, as on a GTK titlebar.
     */
    _onBarPress(event) {
        if (event.get_button() === 3) {
            this._showWindowMenu(event);
            return Clutter.EVENT_STOP;
        }
        const source = event.get_source?.();
        const [x, y] = event.get_coords();
        for (const button of this._buttons?.values() ?? []) {
            if (!button.visible)
                continue;
            if (source && (button === source || button.contains(source)))
                return Clutter.EVENT_PROPAGATE;
            // A press whose source is the box but whose point is inside a
            // control must not start a move grab over the button.
            const [bx, by] = button.get_transformed_position();
            const [bw, bh] = button.get_transformed_size();
            if (x >= bx && x < bx + bw && y >= by && y < by + bh)
                return Clutter.EVENT_PROPAGATE;
        }
        return this._onPress(event);
    }

    _controlSpacing() {
        const spacing = this._themeStyle?.controlsSpacing;
        return Number.isFinite(spacing) ? Math.max(0, Math.round(spacing)) : 3;
    }



    /**
     * Put the icon and the controls on the sides the user's decoration layout
     * names. A control the window cannot use is dropped by the layout parser;
     * the icon takes the side opposite the controls when the layout does not
     * name an icon position, so the two common orders are icon/title/controls
     * and controls/title/icon.
     */
    _applyControlLayout() {
        if (!this.titlebar || !this._buttons)
            return;
        const layout = parseDecorationLayout(this._decorationLayout,
            this._buttons.keys());
        // Detach the managed children first so a mode switch can move them
        // between the normal boxes and the split capsule pills.
        for (const button of this._buttons.values()) {
            if (button.get_parent())
                button.get_parent().remove_child(button);
        }
        for (const actor of [this.icon, this.title, this._appLabel,
            this._capsuleText]) {
            if (actor?.get_parent())
                actor.get_parent().remove_child(actor);
        }

        const start = [];
        const end = [];
        const place = (token, list) => {
            if (token.type === 'control') {
                const button = this._buttons.get(token.name);
                if (button && !start.includes(button) && !end.includes(button))
                    list.push(button);
            } else if (token.type === 'icon' && this.icon &&
                !start.includes(this.icon) && !end.includes(this.icon)) {
                list.push(this.icon);
            }
        };
        for (const token of layout.start)
            place(token, start);
        for (const token of layout.end)
            place(token, end);
        for (const child of start) {
            child._ssdSide = 'start';
            this.startBox.add_child(child);
        }
        for (const child of end) {
            child._ssdSide = 'end';
            this.endBox.add_child(child);
        }

        if (this._capsuleMode()) {
            // Split the island by role: the icon and title on one pill, all
            // window controls on the other. The outer layout still mirrors
            // the two pills in RTL.
            const buttons = [];
            for (const box of [this.startBox, this.endBox]) {
                for (const child of box.get_children()) {
                    if (child instanceof WindowControl)
                        buttons.push(child);
                }
            }
            for (const button of buttons) {
                if (button.get_parent())
                    button.get_parent().remove_child(button);
                this._controlsPill.add_child(button);
            }
            if (this.icon?.get_parent())
                this.icon.get_parent().remove_child(this.icon);
            // Title pill: icon + two-line stack of title and app name. The
            // vertical box mirrors its labels in RTL with the outer box.
            this._capsuleText.add_child(this.title);
            if (this._appLabel?.text)
                this._capsuleText.add_child(this._appLabel);
            if (this.icon)
                this._titlePill.add_child(this.icon);
            this._titlePill.add_child(this._capsuleText);
        } else {
            this.dragBox.add_child(this.title);
        }

        this._setControlsBox();
        this._applyControlStyles();
        this._syncBarContent();
        this._titlebarStyle = null;
        this._lastLayout = null;
    }

    /** Show the titlebar children each chrome mode uses. */
    _syncBarContent() {
        if (!this.titlebar)
            return;
        const border = this._borderMode();
        const capsule = this._capsuleMode();
        this.startBox.visible = !border && !capsule;
        this.endBox.visible = !border && !capsule;
        this.dragBox.visible = !capsule;
        this._capsuleLayer.visible = capsule;
        this._titlePill.visible = capsule;
        this._controlsPill.visible = capsule;
        this._capsuleText.visible = capsule;
        this._appLabel.visible = capsule && Boolean(this._appLabel.text);
        if (this.icon)
            this.icon.visible = !border;
        this.title.visible = this._showTitle && !border;
        this.title.x_align = capsule
            ? Clutter.ActorAlign.START : Clutter.ActorAlign.CENTER;
        this._appLabel.x_align = Clutter.ActorAlign.START;
        for (const button of this._buttons?.values() ?? [])
            button.visible = !border;
        if (this._dragDots)
            this._dragDots.visible = border;
    }

    /** The side with more buttons is the test hook's and the pill's anchor. */
    _setControlsBox() {
        if (this._capsuleMode() && this._controlsPill) {
            this.startBox.remove_style_class_name('ssd-frame-controls');
            this.endBox.remove_style_class_name('ssd-frame-controls');
            this._controlsPill.add_style_class_name('ssd-frame-controls');
            this.controls = this._controlsPill;
            return;
        }
        if (this._controlsPill)
            this._controlsPill.remove_style_class_name('ssd-frame-controls');
        const count = box => box.get_children()
            .filter(child => child instanceof WindowControl).length;
        const startCount = count(this.startBox);
        const endCount = count(this.endBox);
        const primary = endCount > startCount ? this.endBox : this.startBox;
        this.startBox.remove_style_class_name('ssd-frame-controls');
        this.endBox.remove_style_class_name('ssd-frame-controls');
        primary.add_style_class_name('ssd-frame-controls');
        this.controls = primary;
    }

    /** The logical side the controls cluster belongs to. */
    _controlsSide() {
        const count = box => box.get_children()
            .filter(child => child instanceof WindowControl).length;
        return count(this.startBox) > count(this.endBox) ? 'start' : 'end';
    }

    /**
     * The St theme scale: preferred widths from St are reported in stage
     * pixels with the St theme scale already applied, so divide it out before
     * adding logical CSS padding/spacing (and applying the title cap), then
     * scale the result back by the same St theme scale so the pill matches
     * the children St lays out inside it.
     */
    _themeScale() {
        try {
            const scale = St.ThemeContext.get_for_stage(global.stage)
                .scale_factor;
            return Number.isFinite(scale) && scale > 0 ? scale : 1;
        } catch (_e) {
            return 1;
        }
    }

    /**
     * Natural metrics of the two hover-capsule pills. Measure the children
     * rather than the pills: a pill already given a manual size reports that
     * size back from get_preferred_width(), which would freeze a stale width.
     * The title pill is icon + title over application name, with the text
     * stack capped at CAPSULE_TITLE_MAX_WIDTH and its own fixed padding.
     */
    _capsuleWidths() {
        const padH = CAPSULE_PAD_X * 2;
        const padV = CAPSULE_PAD_Y * 2;
        const buttonGap = this._controlSpacing();
        const prefScale = this._themeScale();

        let controls = padH + 1;
        let controlsH = 0;
        let buttonCount = 0;
        for (const button of this._buttons?.values() ?? []) {
            if (!button.visible)
                continue;
            const [, natural] = button.get_preferred_width(-1);
            const [, height] = button.get_preferred_height(-1);
            controls += Math.max(0, natural) / prefScale;
            controlsH = Math.max(controlsH,
                Math.max(0, height) / prefScale);
            buttonCount++;
        }
        if (buttonCount > 1)
            controls += (buttonCount - 1) * buttonGap;

        let titleContent = 0;
        let parts = 0;
        let iconH = 0;
        if (this.icon?.visible) {
            const [, width] = this.icon.get_preferred_width(-1);
            const [, height] = this.icon.get_preferred_height(-1);
            titleContent += Math.max(0, width) / prefScale;
            iconH = Math.max(0, height) / prefScale;
            parts++;
        }
        let label = 0;
        let stackH = 0;
        if (this.title?.visible) {
            const [, natural] = this.title.get_preferred_width(-1);
            const [, height] = this.title.get_preferred_height(-1);
            label = Math.max(label, Math.max(0, natural) / prefScale);
            stackH += Math.max(0, height) / prefScale;
        }
        if (this._appLabel?.visible && this._appLabel.text) {
            const [, natural] = this._appLabel.get_preferred_width(-1);
            const [, height] = this._appLabel.get_preferred_height(-1);
            label = Math.max(label, Math.max(0, natural) / prefScale);
            stackH += Math.max(0, height) / prefScale;
        }
        if (label > 0) {
            if (parts)
                titleContent += CAPSULE_CONTENT_GAP;
            titleContent += Math.min(label, CAPSULE_TITLE_MAX_WIDTH);
            parts++;
        }
        const title = padH + titleContent + 2;
        const contentH = Math.max(stackH, controlsH, iconH);
        const desiredH = padV + contentH;
        // Hover capsules size their height from their own content and padding,
        // independent of the theme's titlebar strip height.
        const height = Math.ceil(Math.max(1, desiredH) * prefScale);

        return {
            titleWidth: Math.ceil(Math.max(1, title) * prefScale),
            controlsWidth: Math.ceil(Math.max(1, controls) * prefScale),
            height,
        };
    }

    /** Keep the three drag dots round and evenly spaced at the monitor scale. */
    _sizeDragDots() {
        if (!this._dragDots)
            return;
        const size = Math.max(2, Math.round(DOT_SIZE * this._scale));
        for (const dot of this._dots)
            dot.set_size(size, size);
        this._dragDots.set_style(`spacing: ${DOT_GAP}px;`);
    }

    /**
     * The sliding titlebar translates in from above the frame actor's strip,
     * which clips it rectangularly. Mask the strip with the titlebar's top
     * radii so the visible slice keeps rounded top corners during the slide
     * instead of showing square corners at the clip edge.
     */
    _syncSlideClip(width, height) {
        const active = this._sliding() &&
            (this._slidingOpen || this._slideClosing) &&
            !this._squareState();
        if (!active) {
            if (this._slideClip)
                this._slideClip.enabled = false;
            return;
        }
        if (!this._slideClip) {
            this._slideClip = new RoundedContentEffect();
            this.actor.add_effect(this._slideClip);
        }
        const texelScale = this.clientActor.get_resource_scale() || 1;
        const radii = [this._radii[0], this._radii[1], 0, 0];
        this._slideClip.updateWindow(width, height, 0, 0, width, height,
            radii, texelScale);
        this._slideClip.enabled = true;
    }

    _effectiveForeground() {
        const sampled = this._themeMode === 'hc'
            ? null : this._contentColors?.titlebarFg;
        return sampled ?? this._themeStyle?.headerbarFg ??
            this._libadwaitaPalette()?.headerbarFg ?? null;
    }

    /** The theme's window-controls container inset and margin. */
    _applyControlBoxStyle() {
        const metrics = this._themeStyle?.metrics;
        // St's box layout does not stay stable with a negative outer margin,
        // and a negative padding is invalid CSS. Keep the usable part.
        const padding = metrics?.controlsPadding?.includes('-')
            ? null : metrics?.controlsPadding;
        const margin = metrics?.controlsMargin?.includes('-')
            ? null : metrics?.controlsMargin;
        const spacing = `spacing: ${this._controlSpacing()}px;`;
        // The theme's `windowcontrols` inset belongs to the box that carries
        // the buttons; an icon-only box must not inherit its negative margin.
        for (const box of [this.startBox, this.endBox]) {
            if (!box)
                continue;
            const value = spacing +
                (box === this.controls
                    ? (padding ? `padding: ${padding};` : '') +
                        (margin ? `margin: ${margin};` : '')
                    : '');
            if (box._ssdBoxStyle === value)
                continue;
            box._ssdBoxStyle = value;
            box.set_style(value);
        }
    }

    _applyControlStyles() {
        if (this._destroyed || !this._buttons)
            return;
        this._applyControlBoxStyle();
        const styles = this._themeMode === 'hc'
            ? null : this._themeStyle?.controls;
        const opacity = this._themeStyle?.contentOpacity ?? 0.5;
        const foreground = this._effectiveForeground();
        const focused = Boolean(this.win.appears_focused);
        for (const [name, button] of this._buttons) {
            const controlStyle = styles?.[name] ?? null;
            const sideStyle = controlStyle?.sides?.[button._ssdSide] ??
                controlStyle;
            button.setThemeStyle(sideStyle);
            button.setContentOpacity(opacity);
            button.setScale(this._scale);
            button.setForeground(foreground);
            button.setBackdrop(!focused);
            button.setMaximized(name === 'maximize'
                ? this.win.is_maximized() : false);
        }
        this._applyIconStyle(styles);
    }

    /**
     * The icon's outer edge lines up with the outer window control: the theme
     * pads and margins the controls box and its buttons, so the icon carries
     * the same inset on its own side instead of sitting on the window edge.
     * The titlebar padding is already on both sides, so only the difference
     * goes onto the icon.
     */
    _applyIconStyle(styles) {
        const icon = this.icon;
        if (!icon)
            return;
        // In the split capsule the icon sits inside the title pill; the
        // controls pill has its own padding, so no outer-edge margin is
        // needed to mirror the controls inset.
        if (this._capsuleMode()) {
            const style = 'margin-left: 0px; margin-right: 0px;';
            if (this._iconStyle !== style) {
                this._iconStyle = style;
                icon.set_style(style);
            }
            return;
        }
        const metrics = this._themeStyle?.metrics;
        const padding = cssBox(metrics?.titlebarPadding ?? '0 6px');
        let marginLeft = 0;
        let marginRight = 0;
        const iconSide = icon._ssdSide;
        const parent = icon.get_parent();
        const controlsSide = this._controlsSide();
        const controls = this.controls;
        const isRtl = this.titlebar?.get_text_direction() ===
            Clutter.TextDirection.RTL;
        const physicalLeft = side => (side === 'start') !== isRtl;
        if (parent && iconSide && controlsSide &&
            iconSide !== controlsSide && controls) {
            const children = parent.get_children();
            const outer = iconSide === 'start' ? children[0]
                : children[children.length - 1];
            if (outer === icon) {
                const controlsPad = metricBox(metrics?.controlsPadding,
                    metrics?.controlsPaddingBox);
                const controlsMargin = metricBox(metrics?.controlsMargin,
                    metrics?.controlsMarginBox);
                const controlsOuter = physicalLeft(controlsSide)
                    ? 'left' : 'right';
                const iconOuter = physicalLeft(iconSide) ? 'left' : 'right';
                let buttonMargin = 0;
                const buttons = controls.get_children().filter(child =>
                    child instanceof WindowControl);
                const outerButton = controlsSide === 'start'
                    ? buttons[0] : buttons[buttons.length - 1];
                if (outerButton) {
                    const controlStyle = styles?.[outerButton._control] ?? null;
                    const sideStyle = controlStyle?.sides?.[
                        outerButton._ssdSide] ?? controlStyle;
                    const button = sideStyle?.normal?.normal?.button;
                    buttonMargin = pxLength(controlsOuter === 'left'
                        ? button?.marginLeft : button?.marginRight);
                }
                const controlsInset = padding[controlsOuter] +
                    controlsMargin[controlsOuter] +
                    controlsPad[controlsOuter] + buttonMargin;
                const extra = controlsInset - padding[iconOuter];
                if (extra > 0) {
                    if (iconOuter === 'left')
                        marginLeft = extra;
                    else
                        marginRight = extra;
                }
            }
        }
        const style = `margin-left: ${marginLeft}px; ` +
            `margin-right: ${marginRight}px;`;
        if (this._iconStyle === style)
            return;
        this._iconStyle = style;
        icon.set_style(style);
    }

    /**
     * Colours, radius, shadow and controls from libadwaita's stylesheet and
     * the user's gtk.css. The user layer wins; sampled colours, when enabled,
     * win over both for the titlebar and the rim.
     */
    applyUserStyle(style) {
        if (this._destroyed)
            return;
        this._userStyle = style;
        this._themeStyle = mergeChromeStyles(this._baseStyle, style);
        const theme = this._themeStyle;
        const radius = theme?.radius;
        this._radius = radius !== null && radius !== undefined
            ? Math.min(Math.max(radius, 0), 64)
            : this._settingsRadius;
        this._radii = (theme?.radii ?? [this._radius, this._radius,
            this._radius, this._radius])
            .map(value => Math.min(Math.max(value, 0), 64));
        this._controlsSpacing = this._controlSpacing();

        // libadwaita gives message dialogs a lighter shadow of their own.
        const systemShadow = this._isDialog
            ? (this._systemStyle?.dialogShadow ?? this._systemStyle?.shadow)
            : this._systemStyle?.shadow;
        this._shadow = theme?.shadow ?? systemShadow ?? null;
        this._backdropShadow = theme?.backdropShadow ??
            this._systemStyle?.backdropShadow ?? null;
        this._contrastShadow = this._systemStyle?.contrastShadow ?? null;
        this._contrastBackdropShadow =
            this._systemStyle?.contrastBackdropShadow ?? null;

        this._applyControlStyles();
        this._applyTitlebarStyle();
        this._applyFrameStyle();
        this._layout();
    }

    /** libadwaita's stylesheet, re-read after a light/dark switch. */
    setBaseStyle(style) {
        this._baseStyle = style ?? null;
        this.applyUserStyle(this._userStyle);
    }

    /**
     * The installed libadwaita stylesheet, re-read after a package update or
     * a theme change. It supplies the palette fallback, the separator and the
     * shadow variants, so the chrome is laid out again with the new values.
     */
    setSystemStyle(style) {
        if (this._destroyed || style === this._systemStyle)
            return;
        this._systemStyle = style ?? null;
        this.applyUserStyle(this._userStyle);
    }

    /** The user's `button-layout`; re-place the controls when it changes. */
    setLayout(layout) {
        if (this._destroyed || layout === this._decorationLayout)
            return;
        this._decorationLayout = layout ?? '';
        this._applyControlLayout();
        this._layout();
        this.restack();
        console.log(`[ssd-frame-shell] layout ${this.win.get_id()} ` +
            `"${this._decorationLayout}"`);
    }

    /**
     * The headerbar palette of the installed libadwaita stylesheet. High
     * contrast has its own chrome classes and must not take the normal
     * palette, so the caller gets null there.
     */
    _libadwaitaPalette() {
        if (this._themeMode === 'hc' || !this._systemStyle?.palette)
            return null;
        return this._systemStyle.palette[
            this._themeMode === 'dark' ? 'dark' : 'light'];
    }

    /**
     * The sampled sidebar + divider + content layout when it can drive the
     * titlebar. High contrast keeps its palette; a floating pill is narrower
     * than the window and does not align with the content columns.
     */
    _partitionData() {
        if (this._themeMode === 'hc')
            return null;
        const sampled = this._contentColors;
        if (!sampled?.partition || !sampled.uniform ||
            this._titlebarOverlayActive() || this._floatingBar())
            return null;
        return sampled.partition;
    }

    /** Paint the titlebar column bands and carry the divider through them. */
    _applyPartitionStyle() {
        if (!this._partitionBg)
            return;
        const data = this._partitionData();
        if (!data) {
            this._partitionBg.hide();
            return;
        }
        const segments = data.segments;
        const left = segments[0];
        const right = segments[segments.length - 1];
        const line = segments.length > 2 ? segments[1] : null;
        const radii = this._flatTitlebar() ? [0, 0]
            : [this._radii[0], this._radii[1]];
        const rgb = colour =>
            `rgb(${colour.r}, ${colour.g}, ${colour.b})`;
        const leftStyle = `background-color: ${rgb(left.color)}; ` +
            `border-radius: ${radii[0]}px 0 0 0;`;
        const rightStyle = `background-color: ${rgb(right.color)}; ` +
            `border-radius: 0 ${radii[1]}px 0 0;`;
        const lineStyle = line
            ? `background-color: ${rgb(line.color)};` : '';
        if (this._partitionLeft._ssdStyle !== leftStyle) {
            this._partitionLeft._ssdStyle = leftStyle;
            this._partitionLeft.set_style(leftStyle);
        }
        if (this._partitionRight._ssdStyle !== rightStyle) {
            this._partitionRight._ssdStyle = rightStyle;
            this._partitionRight.set_style(rightStyle);
        }
        if (this._partitionLine._ssdStyle !== lineStyle) {
            this._partitionLine._ssdStyle = lineStyle;
            this._partitionLine.set_style(lineStyle);
        }
        this._partitionLine.visible = Boolean(line);
        this._layoutPartition();
    }

    /**
     * Extra height the reserved titlebar extends below the strip so it
     * covers the top of the client content with its own background.
     */
    _titlebarOverlap() {
        if (this._compactMode() || this._titlebarOverlayActive() ||
            this._overlay)
            return 0;
        return TITLEBAR_OVERLAP;
    }

    /** Place the titlebar colour bands inside the frame's full title strip. */
    _layoutPartition() {
        const bg = this._partitionBg;
        if (!bg)
            return;
        const data = this._partitionData();
        const width = Math.max(0, Math.round(this._titlebarWidth ?? 0));
        if (!data || width < 2) {
            bg.hide();
            return;
        }
        const height = Math.max(1, this.height + this._titlebarOverlap());
        const segments = data.segments;
        const left = segments[0];
        const right = segments[segments.length - 1];
        const line = segments.length > 2 ? segments[1] : null;
        const leftEnd = Math.max(1, Math.min(width - 1,
            Math.round(left.end * width)));
        let rightStart = Math.max(leftEnd, Math.min(width - 1,
            Math.round(right.start * width)));
        if (line && rightStart <= leftEnd)
            rightStart = Math.min(width - 1, leftEnd + 1);
        bg.set_position(0, 0);
        bg.set_size(width, height);
        this._partitionLeft.set_position(0, 0);
        this._partitionLeft.set_size(leftEnd, height);
        this._partitionRight.set_position(rightStart, 0);
        this._partitionRight.set_size(Math.max(1, width - rightStart),
            height);
        if (line) {
            this._partitionLine.set_position(leftEnd, 0);
            this._partitionLine.set_size(Math.max(1, rightStart - leftEnd),
                height);
        }
        bg.visible = Boolean(this.titlebar?.visible) &&
            !this._titlebarOverlayActive() && !this._floatingBar();
    }

    /**
     * Headerbar colours, radius and the libadwaita separator. The capsule
     * floats over the content, so it always uses a full pill radius and keeps
     * its own CSS shadow instead of the headerbar shade.
     */
    _applyTitlebarStyle() {
        if (this._destroyed || !this.titlebar)
            return;
        // High contrast owns the titlebar palette; a user gtk.css must not
        // override the accessible colours.
        const style = this._themeMode === 'hc' ? null : this._themeStyle;
        // Sampled content colours are an explicit choice, so they win over
        // the theme colours. High contrast keeps its own palette.
        const sampled = this._themeMode === 'hc' ? null : this._contentColors;
        // A backdrop window uses libadwaita's headerbar backdrop colour,
        // which is the window background rather than the headerbar colour.
        const focused = Boolean(this.win.appears_focused);
        const themeBg = focused ? style?.headerbarBg
            : (style?.headerbarBackdrop ?? style?.headerbarBg);
        const system = this._libadwaitaPalette();
        const systemBg = focused ? system?.headerbarBg
            : (system?.headerbarBackdrop ?? system?.headerbarBg);
        const partition = this._partitionData();
        const overlayTitlebar = this._titlebarOverlayActive();
        let bg = sampled?.titlebarBg ?? themeBg ?? systemBg;
        // A transparent headerbar means "let the window background show", as
        // GTK does. A reserved strip has no client under it, so it takes the
        // window colour; the overlay titlebar really shows the content.
        if (overlayTitlebar) {
            bg = 'transparent';
        } else if (partition) {
            // The partition background widgets paint the column bands.
            bg = 'transparent';
        } else if (bg === 'transparent' || isTransparent(bg)) {
            bg = style?.windowBg ?? system?.windowBg ??
                this._systemStyle?.palette?.[this._themeMode === 'dark'
                    ? 'dark' : 'light']?.windowBg ?? bg;
        }
        const fg = sampled?.titlebarFg ?? style?.headerbarFg ??
            system?.headerbarFg;
        this._foreground = fg ?? null;
        const metrics = style?.metrics;
        const capsule = this._capsuleMode();
        const padding = `padding: ${metrics?.titlebarPadding ?? '0 6px'};`;
        // A sampled bar takes the colour of the content's top edge, so the
        // seam is invisible and no separator is drawn.
        const shade = this._floatingBar() || this._autoColors ||
            this._titlebarOverlayActive() ? null : this._titlebarShade();
        // High contrast draws its own separator as a border, so the controls
        // keep the CSS palette there.
        const contrast = this._themeMode === 'hc' ? null : chromeContrast(fg);
        this._setTitlebarContrast(contrast);
        if (capsule) {
            // The outer bar is only a transparent flex row holding the two
            // floating pills; each pill carries its own background, radius
            // and CSS edge/shadow.
            const text = `spacing: ${CAPSULE_GAP}px; padding: 0; ` +
                `border-radius: 0; background-color: transparent;` +
                (fg ? ` color: ${fg};` : '') + ' box-shadow: none;';
            if (this._titlebarStyle !== text) {
                this._titlebarStyle = text;
                this.titlebar.set_style(text);
            }
            const pillRadius = `border-radius: ` +
                `${Math.max(0, Math.round(this._radius))}px;`;
            const pillPadding =
                `padding: ${CAPSULE_PAD_Y}px ${CAPSULE_PAD_X}px;`;
            const pill = pillPadding + pillRadius +
                (bg ? ` background-color: ${bg};` : '') +
                (fg ? ` color: ${fg};` : '');
            const titlePill = `spacing: ${CAPSULE_CONTENT_GAP}px;` + pill;
            const controlsPill =
                `spacing: ${this._controlSpacing()}px;` + pill;
            if (this._titlePillStyle !== titlePill) {
                this._titlePillStyle = titlePill;
                this._titlePill.set_style(titlePill);
            }
            if (this._controlsPillStyle !== controlsPill) {
                this._controlsPillStyle = controlsPill;
                this._controlsPill.set_style(controlsPill);
            }
        } else {
            // The bar is the top edge of the window, so its corners must
            // match the window radius the content shader clips below. A
            // headerbar's own radius (a MacTahoe theme keeps it square, for
            // instance) belongs to an inner headerbar, not to the frame.
            const radius = this._floatingBar()
                ? `border-radius: ${Math.round(this.height / 2)}px;`
                : this._flatTitlebar()
                    ? 'border-radius: 0;'
                    : `border-radius: ${this._radii[0]}px ` +
                        `${this._radii[1]}px 0 0;`;
            const text = `spacing: ${this._controlSpacing()}px;` +
                padding + radius +
                (bg ? ` background-color: ${bg};` : '') +
                (fg ? ` color: ${fg};` : '') +
                // St's inset offset paints one extra pixel; a negative spread
                // keeps the theme's headerbar border at its 1 px logical width.
                (shade ? ` box-shadow: inset 0 -1px 0 -1px ${shade};` : '');
            if (this._titlebarStyle !== text) {
                this._titlebarStyle = text;
                this.titlebar.set_style(text);
            }
        }
        this._applyTitleStyle(style);
        this._applyControlStyles();
        this._applyPartitionStyle();
        const info = `bg=${bg ?? 'theme'} fg=${fg ?? 'theme'} ` +
            `shade=${shade ?? 'none'} controls=${contrast ?? 'theme'}`;
        if (this._titlebarInfo !== info) {
            this._titlebarInfo = info;
            console.log(`[ssd-frame-shell] titlebar ${this.win.get_id()} ` +
                info);
        }
    }

    _applyTitleStyle(style) {
        if (!this.title)
            return;
        const title = style?.title;
        const padding = [];
        if (this._capsuleMode()) {
            padding.push('padding: 0;');
        } else if (title?.padding) {
            padding.push(`padding: ${title.padding};`);
        } else {
            for (const [name, value] of [
                ['padding-left', title?.paddingLeft],
                ['padding-right', title?.paddingRight],
                ['padding-top', title?.paddingTop],
                ['padding-bottom', title?.paddingBottom],
            ]) {
                if (value)
                    padding.push(`${name}: ${value};`);
            }
        }
        const parts = [...padding];
        if (title?.fontSize)
            parts.push(`font-size: ${title.fontSize};`);
        if (title?.fontWeight)
            parts.push(`font-weight: ${title.fontWeight};`);
        this.title.set_style(parts.join(' '));
        if (this._appLabel) {
            const appParts = ['padding: 0;',
                'font-size: 10px;', 'font-weight: 500;'];
            this._appLabel.set_style(appParts.join(' '));
        }
    }

    /**
     * libadwaita's 1 px headerbar separator for the current theme. High
     * contrast uses the CSS border instead.
     */
    _titlebarShade() {
        if (this._themeMode === 'hc')
            return null;
        return this._themeStyle?.headerbarShade ??
            this._systemStyle?.headerbarShade ?? null;
    }

    /**
     * The window controls draw a circle in their own foreground colour, so
     * the circle follows the sampled or gtk.css headerbar text. Without one,
     * the light/dark theme class owns the controls.
     */
    _setTitlebarContrast(contrast) {
        if (this._destroyed || !this.titlebar)
            return;
        const name = contrast ? `ssd-frame-${contrast}` : null;
        if (this._titlebarContrast === name)
            return;
        if (this._titlebarContrast)
            this.titlebar.remove_style_class_name(this._titlebarContrast);
        this._titlebarContrast = name;
        if (name)
            this.titlebar.add_style_class_name(name);
    }

    _borderMode() {
        return this._chromeMode === 'border';
    }

    /**
     * A titlebar flush with the monitor edge: an overlay strip at the work-area
     * top, or a square maximized/fullscreen window. The sliding bar keeps its
     * rounded corners over the content, and the capsule pill is always round.
     */
    _flatTitlebar() {
        if (this._capsuleMode())
            return false;
        return this._square || (this._overlay && !this._sliding());
    }

    /**
     * A maximized, fullscreen or natively tiled window is square in
     * libadwaita: `window.csd.maximized` and the `.tiled-*` classes drop the
     * radius. Mutter reports edge tiling through the half-maximized flags.
     * A window in "fullscreen to window" mode is not square: its content
     * still fills a normal window and keeps the rounded corners.
     */
    _squareState() {
        if (this._windowFullActive())
            return false;
        const win = this.win;
        return win.is_maximized() || win.is_fullscreen() ||
            Boolean(win.maximized_horizontally) ||
            Boolean(win.maximized_vertically);
    }

    /**
     * A window tiled to the left or right half. Mutter reports the split
     * through the horizontal maximize flag alone; the tile fills the
     * work-area height next to its neighbour, so the frame draws no titlebar
     * over it. A top/bottom split keeps the vertical flag and its bar.
     */
    _sideTiled() {
        const win = this.win;
        return Boolean(win.maximized_horizontally) &&
            !Boolean(win.maximized_vertically);
    }

    /**
     * Maximized, native tiled and edge-snapped windows own their rect and
     * draw no titlebar: the content fills the work area, so the bar must not
     * cover the app's own header or top rows. The work-area top test also
     * catches our own snap, which sizes the client directly instead of
     * setting Mutter's tile flags.
     */
    _titlebarHidden() {
        if (this._windowFullActive())
            return false;
        const win = this.win;
        if (this._sideTiled() || win.is_maximized() ||
            Boolean(win.maximized_horizontally) ||
            Boolean(win.maximized_vertically))
            return true;
        if (!this._sliding() && this._overlay)
            return true;
        const area = this._workArea();
        if (!area)
            return false;
        const rect = win.get_frame_rect();
        return rect.y <= area.y;
    }

    /**
     * A window flush with the work-area bottom sits on the screen edge like a
     * tiled one, so its bottom corners are square even when the frame snapped
     * it there with move_resize_frame instead of Mutter's tile state.
     */
    _flushBottom() {
        const area = this._workArea();
        if (!area)
            return false;
        const rect = this.win.get_frame_rect();
        return rect.y + rect.height >= area.y + area.height - 1;
    }

    /** Corner radii of the frame actor and its shadow layers, in logical px. */
    _frameRadii() {
        if (this._square)
            return [0, 0, 0, 0];
        if (this._flushBottom())
            return [this._radii[0], this._radii[1], 0, 0];
        return this._radii;
    }

    /** Corner radii of the client content effect, in logical px. */
    _effectRadii() {
        if (this._square)
            return [0, 0, 0, 0];
        const flush = this._flushBottom();
        if (this._titlebarOverlayActive())
            return [this._radii[0], this._radii[1],
                flush ? 0 : this._radii[2], flush ? 0 : this._radii[3]];
        if (this._compactMode())
            return [this._radii[0], this._radii[1],
                flush ? 0 : this._radii[2], flush ? 0 : this._radii[3]];
        return [0, 0, flush ? 0 : this._radii[2],
            flush ? 0 : this._radii[3]];
    }

    /** The titlebar is drawn above the client and can change height. */
    _barAbove() {
        if (this._windowFullActive())
            return !this._compactMode() && !this._overlay &&
                !this._titlebarOverlayActive() && !this.win.minimized;
        return !this._compactMode() && !this._overlay &&
            !this._titlebarOverlayActive() &&
            !this.win.is_maximized() && !this.win.is_fullscreen() &&
            !this.win.minimized;
    }

    _sliding() {
        return this._chromeMode === 'sliding';
    }

    _capsuleMode() {
        return this._chromeMode === 'capsule';
    }

    _transparentHoverMode() {
        return this._chromeMode === 'hover-transparent';
    }

    /**
     * Whether the titlebar floats transparently over the full client rect:
     * the hover-transparent chrome mode and the fullscreen-to-window mode
     * both use this geometry.
     */
    _titlebarOverlayActive() {
        return this._transparentHoverMode() || this._windowFullActive();
    }

    /**
     * A pill that floats over the content: hover capsule mode splits the
     * titlebar into two floating pills with their own edge and radius.
     */
    _floatingBar() {
        return this._capsuleMode();
    }

    /**
     * Sliding and capsule chrome reserve no strip: the client keeps the rect
     * Mutter gave it and the frame follows it (with an outline) instead.
     * Compact border mode reserves a slim titlebar strip like always.
     */
    _compactMode() {
        return this._sliding() || this._capsuleMode();
    }

    _hoverPollMode() {
        return this._sliding() || this._capsuleMode() ||
            this._titlebarOverlayActive();
    }

    /**
     * The Shell's reduced-motion switch. With animations off the sliding bar
     * and the floating pill change state at once instead of easing.
     */
    _animationsEnabled() {
        try {
            return St.Settings.get().enable_animations !== false;
        } catch (_e) {
            return true;
        }
    }

    _borderWidth() {
        const width = Number(this._themeStyle?.outlineWidth ?? BORDER_WIDTH);
        return Math.max(1, Math.round((Number.isFinite(width) ? width
            : BORDER_WIDTH) * this._scale));
    }

    /**
     * Switch the chrome mode live. Sliding and capsule give the reserved
     * strip back to the client; compact border reserves a slim strip and
     * always reserves the full height. Maximized, fullscreen and tiled
     * windows stay where Mutter put them; their own policy owns the geometry.
     */
    _setChromeMode(mode) {
        const next = ['border', 'sliding', 'capsule', 'hover-transparent']
            .includes(mode) ? mode : 'always';
        if (next === this._chromeMode)
            return;
        // A drag or snap owning the hidden titlebar must not outlive the mode.
        this._endDrag();
        this._endWindowResize();
        this._closeSlide(true);
        this._closeCapsule(true);
        const oldHeight = this.height;
        this._chromeMode = next;
        this.actor.clip_to_allocation = this._sliding();
        const newHeight = Math.round((this._borderMode()
            ? COMPACT_TITLEBAR_HEIGHT : this._baseHeight) * this._scale);
        const deltaHeight = newHeight - oldHeight;
        this.height = newHeight;
        this._applyControlLayout();
        this.title.visible = this._showTitle && !this._borderMode();
        const noStrip = this._compactMode() || this._titlebarOverlayActive();
        if (this._compactMode())
            this.actor.add_style_class_name('ssd-frame-border');
        else
            this.actor.remove_style_class_name('ssd-frame-border');
        if (noStrip) {
            this.titlebar.visible = false;
            if (this.reserved && !this._overlay && !this._squareState() &&
                !this._windowFullActive() && !this.win.minimized) {
                const r = this.win.get_frame_rect();
                this._moveFrame(r.x, r.y - oldHeight);
            }
            this.reserved = false;
        } else {
            this.titlebar.visible = !this._titlebarHidden();
            if (this.reserved) {
                if (deltaHeight !== 0 && this._barAbove() &&
                    !this.win.minimized) {
                    const r = this.win.get_frame_rect();
                    this._moveFrame(r.x, r.y + deltaHeight);
                }
            } else {
                this._reserve();
            }
        }
        this.titlebar.translation_y = 0;
        this.titlebar.opacity = 255;
        if (this._partitionBg)
            this._partitionBg.translation_y = 0;
        this._titlebarStyle = null;
        this._applyTitlebarStyle();
        this._lastLayout = null;
        this._shadowSource = null;
        this._applyFrameStyle();
        this._layout();
        this.restack();
        this.sync();
        if (this._hoverPollMode())
            this._startHoverTimer();
        else
            this._stopHoverTimer();
        console.log(`[ssd-frame-shell] chrome ${this.win.get_id()} ` +
            `${this._chromeMode} reserved=${this.reserved}`);
    }

    setSettings({height, radius, showTitle, chromeMode, autoColors}) {
        if (this._destroyed)
            return;
        if (chromeMode !== undefined && chromeMode !== this._chromeMode)
            this._setChromeMode(chromeMode);
        if (autoColors !== undefined && autoColors !== this._autoColors)
            this._setAutoColors(autoColors);
        if (radius !== undefined && radius !== this._settingsRadius) {
            this._settingsRadius = radius;
            this.applyUserStyle(this._userStyle);
        }
        if (showTitle !== undefined && showTitle !== this._showTitle) {
            this._showTitle = showTitle;
            this._syncBarContent();
            this._lastLayout = null;
            this._layout();
        }
        if (height !== undefined && height !== this._baseHeight) {
            // Reserved mode moved the client down by the old height; move it
            // by the difference so the strip stays exact.
            const newHeight = Math.round((this._borderMode()
                ? COMPACT_TITLEBAR_HEIGHT : height) * this._scale);
            const delta = newHeight - this.height;
            console.log(`[ssd-frame-shell] height ${this.win.get_id()} ` +
                `${this._baseHeight} -> ${height} delta=${delta}`);
            this._baseHeight = height;
            this.height = newHeight;
            if (this._barAbove() && delta !== 0) {
                const r = this.win.get_frame_rect();
                // A drag keeps its grab point on the bar, so its baseline
                // moves with the strip as well.
                if (this._drag)
                    this._drag.winY += delta;
                this._moveFrame(r.x, r.y + delta);
            }
            this._titlebarStyle = null;
            this._lastLayout = null;
            this._layout();
        }
    }

    _setAutoColors(enabled) {
        if (this._destroyed || enabled === this._autoColors)
            return;
        this._autoColors = enabled;
        this._sampleKind = 'uniform';
        this._sampleVotes = 0;
        this._sampleCells = null;
        console.log(`[ssd-frame-shell] sampling ${this.win.get_id()} ` +
            `${enabled ? 'on' : 'off'}`);
        if (enabled) {
            this._reserve();
            this._titlebarStyle = null;
            this._shadowSource = null;
            this._lastLayout = null;
            this._applyTitlebarStyle();
            this._applyFrameStyle();
            this._layout();
            this.restack();
            this._scheduleSample(0);
            return;
        }
        this._cancelSample();
        this._contentColors = null;
        this._resamplePending = false;
        this._sampleKey = null;
        console.log(`[ssd-frame-shell] colours ${this.win.get_id()} off`);
        this._titlebarStyle = null;
        this._shadowSource = null;
        this._applyTitlebarStyle();
        this._applyFrameStyle();
        this._reserve();
        this._lastLayout = null;
        this._layout();
        this.restack();
    }

    /**
     * Sample the content again after the user asks for it. A request that
     * lands while a sample is in flight is folded into one more run.
     */
    resampleColors() {
        if (this._destroyed || !this._autoColors)
            return;
        this._sampleKey = null;
        // A refresh starts a new motion baseline; the content may have
        // changed a lot since the previous timer sample.
        this._sampleCells = null;
        if (this._sampling) {
            this._resamplePending = true;
            this._dirtyPending = true;
            return;
        }
        this._requestSample(0);
    }

    _cancelSample() {
        if (this._dirtySampleId) {
            GLib.source_remove(this._dirtySampleId);
            this._dirtySampleId = 0;
        }
        this._dirtyPending = false;
        if (!this._sampleId)
            return;
        GLib.source_remove(this._sampleId);
        this._sampleId = 0;
    }

    /** Run a sample soon, replacing any longer pending timer. */
    _requestSample(delay, fromDamage = false) {
        if (this._destroyed || !this._autoColors)
            return;
        if (this._sampling) {
            this._dirtyPending = true;
            return;
        }
        if (this._dirtySampleId) {
            GLib.source_remove(this._dirtySampleId);
            this._dirtySampleId = 0;
        }
        this._dirtyPending = false;
        if (this._sampleId) {
            GLib.source_remove(this._sampleId);
            this._sampleId = 0;
        }
        this._scheduleSample(delay, false, fromDamage);
    }

    /**
     * Coalesce a burst of surface damage into one top-edge readback. Reset
     * the timer on every damage event so a continuously repainting window
     * (a playing video) keeps its periodic cadence instead of being sampled
     * after every frame; a single headerbar or tab change settles in 50 ms.
     */
    _armDirtySample() {
        if (this._destroyed || this._closing || !this._autoColors ||
            !this.actor?.visible)
            return;
        if (this._dirtySampleId)
            GLib.source_remove(this._dirtySampleId);
        this._dirtySampleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            DAMAGE_SAMPLE_DELAY_MS, () => {
                this._dirtySampleId = 0;
                if (this._destroyed || this._closing || !this._autoColors ||
                    !this.actor?.visible)
                    return GLib.SOURCE_REMOVE;
                if (this._sampling) {
                    this._dirtyPending = true;
                    return GLib.SOURCE_REMOVE;
                }
                this._dirtyPending = false;
                this._requestSample(0, true);
                return GLib.SOURCE_REMOVE;
            });
    }

    /** A coalesced sample request from actor surface damage. */
    _onWindowDamaged() {
        if (this._destroyed || this._closing || !this._autoColors ||
            !this.actor?.visible)
            return;
        if (this._sampling) {
            this._dirtyPending = true;
            return;
        }
        this._armDirtySample();
    }

    /** Schedule the periodic fallback and any coalesced damage sample. */
    _scheduleNextSample(delay, retried = false) {
        this._scheduleSample(delay, retried);
        if (this._dirtyPending)
            this._armDirtySample();
    }

    /** Keep exactly one sample timer alive while sampling is on. */
    _scheduleSample(delay = SAMPLE_DELAY_MS, retried = false,
        fromDamage = false) {
        if (this._destroyed || !this._autoColors)
            return;
        if (this._sampleId || this._sampling)
            return;
        this._sampleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._sampleId = 0;
            this._sampleContent(retried, fromDamage);
            return GLib.SOURCE_REMOVE;
        });
    }

    _ensureSample() {
        if (!this._autoColors || this._destroyed || !this.actor?.visible)
            return;
        this._scheduleSample(this._nextSampleDelay());
    }

    _nextSampleDelay() {
        return this.win.appears_focused ? TOP_SAMPLE_MS : TOP_SAMPLE_MS * 3;
    }

    /**
     * Read the window's top edge and derive the titlebar palette. A uniform
     * strip tints the reserved bar with its exact colour; a photo, video or
     * translucent strip keeps the theme titlebar. The sample is repeated while
     * the window is visible, because the content can change.
     */
    async _sampleContent(retried = false, fromDamage = false) {
        if (this._destroyed || !this._autoColors || this._sampling)
            return;
        if (!this.actor?.visible) {
            this._scheduleSample(TOP_SAMPLE_MS * 2);
            return;
        }
        this._sampling = true;
        let sample = null;
        // The content texture is allocated at the actor's resource scale (the
        // ceil of the monitor scale), so six window pixels is that many
        // times the scale.
        const strip = Math.max(1, Math.round(CONTENT_SAMPLE_HEIGHT *
            (this.clientActor.get_resource_scale() || 1)));
        try {
            sample = await sampleWindowTop(this.clientActor, strip,
                [this._effect]);
        } finally {
            this._sampling = false;
        }
        if (this._destroyed || !this._autoColors)
            return;
        // A refresh request that arrived during the sample is not lost.
        const resample = this._resamplePending;
        this._resamplePending = false;
        if (!sample?.color) {
            if (resample || !retried)
                this._scheduleNextSample(SAMPLE_RETRY_MS, !resample);
            else
                this._scheduleNextSample(this._nextSampleDelay());
            return;
        }
        // A lone different frame is a menu, a blink or a repaint, not a new
        // look. Hold it until the next sample agrees, so the bar does not
        // jump between a sampled and a theme palette. A playing video can
        // look like a fixed band in one frame; comparing the cells with the
        // previous sample tells it apart from a titlebar.
        const verdict = stripVerdict(sample, this._sampleCells);
        let confirmed = confirmSampleKind(this._sampleKind,
            this._sampleVotes, sample.uniform, verdict.stable);
        // A damage-driven readback that still has the accepted fixed-strip
        // look is a titlebar/tab colour refresh, not a moving picture: the
        // whole strip colour changing moved every cell, but the bar must
        // follow it in real time rather than wait for the periodic fallback
        // to confirm. Geometry changes and periodic samples keep the usual
        // two-sample confirmation.
        if (fromDamage && sample.uniform && this._sampleKind === 'uniform')
            confirmed = {kind: 'uniform', votes: 0, accept: true};
        this._sampleKind = confirmed.kind;
        this._sampleVotes = confirmed.votes;
        if (!confirmed.accept) {
            this._scheduleNextSample(this._nextSampleDelay());
            return;
        }
        // The rejected frame does not become the motion baseline: an odd
        // animation followed by the normal band must not look like two moving
        // samples in a row and flip the bar.
        this._sampleCells = sample.cells ?? null;
        // The accepted look, not the raw sample, decides the palette: an
        // unclear sample only refreshes the current colour.
        const uniform = confirmed.kind === 'uniform';
        const partition = uniform && sample.partition
            ? sample.partition : null;
        const derived = deriveChromeColors(sample.color);
        const titlebarBg = uniform
            ? toHex(sample.color) : 'theme';
        const titlebarFg = derived.dark ? '#ffffff' : '#1e1e1e';
        // A fixed top edge tints the reserved bar. A picture, video or
        // translucent strip keeps the reserved bar and the theme palette;
        // only the explicit hover-transparent mode floats it over content.
        this._contentColors = uniform ? {
            ...derived,
            titlebarBg,
            titlebarFg,
            uniform,
            partition,
            coverage: sample.coverage,
            average: sample.average,
        } : null;
        const {dark, border} = uniform ? this._contentColors : derived;
        const partitionKey = partition
            ? partition.segments.map(segment =>
                `${segment.role}:${segment.start.toFixed(4)}:` +
                `${segment.end.toFixed(4)}:` +
                `${segment.color.r},${segment.color.g},${segment.color.b}`)
                .join('|')
            : '';
        const partitionLog = partition
            ? ` partition=${partition.sidebarOnLeft ? 'left' : 'right'} ` +
              `sidebar=${toHex(partition.sidebar.color)} ` +
              `content=${toHex(partition.content.color)} ` +
              `border=${partition.border
                  ? toHex(partition.border.color) : 'none'} ` +
              `segments=${partition.segments.map(segment =>
                  `${segment.start.toFixed(4)}-${segment.end.toFixed(4)}`)
                  .join('/')}`
            : '';
        const key = `${titlebarBg}:${titlebarFg}:${border}:${dark}:${partitionKey}`;
        if (resample || key !== this._sampleKey) {
            this._sampleKey = key;
            console.log(`[ssd-frame-shell] colours ${this.win.get_id()} ` +
                `${titlebarBg} ${dark ? 'dark' : 'light'} ` +
                `rgb=${sample.color.r},${sample.color.g},${sample.color.b} ` +
                `border=${border} fg=${titlebarFg} ` +
                `uniform=${uniform ? 'yes' : 'no'} ` +
                `coverage=${sample.coverage.toFixed(2)} ` +
                `colors=${sample.colors ?? '?'} ` +
                `transitions=${sample.transitions ?? '?'} ` +
                `motion=${verdict.motion.toFixed(2)} ` +
                `alpha=${Number(sample.alpha ?? 1).toFixed(2)} ` +
                `strip=${strip}${partitionLog}`);
            this._applyTitlebarStyle();
            this._applyFrameStyle();
        }
        this._scheduleNextSample(this._nextSampleDelay());
    }

    /**
     * Follow the Shell's colour scheme and high-contrast setting.
     */
    applyTheme() {
        if (this._destroyed || !this.actor)
            return;
        const settings = St.Settings.get();
        const scheme = St.SystemColorScheme;
        const dark = scheme
            ? settings.colorScheme === scheme.PREFER_DARK
            : true;
        const highContrast = Boolean(settings.highContrast);
        for (const name of ['ssd-frame-light', 'ssd-frame-dark',
            'ssd-frame-hc'])
            this.actor.remove_style_class_name(name);
        this.actor.add_style_class_name(highContrast
            ? 'ssd-frame-hc'
            : (dark ? 'ssd-frame-dark' : 'ssd-frame-light'));
        const mode = highContrast ? 'hc' : (dark ? 'dark' : 'light');
        if (this._themeMode !== mode) {
            this._themeMode = mode;
            console.log(`[ssd-frame-shell] theme ${this.win.get_id()} ${mode}`);
        }
        // The sampled palette is skipped in high contrast, so a theme switch
        // has to reapply the titlebar colours as well.
        this._applyTitlebarStyle();
        this._applyFrameStyle();
    }

    /** Whether the frame actor paints above its client actor. */
    _frameAboveClient() {
        return !this._compactMode() || this._overlay ||
            this._titlebarOverlayActive() || this._capsuleMode();
    }

    /** Keep the frame above the client, or below it for closed compact chrome. */
    restack() {
        if (this._destroyed || !this.actor)
            return;
        const parent = this.actor.get_parent();
        if (parent !== global.window_group)
            return;
        const actor = this.win.get_compositor_private();
        if (!actor || actor.get_parent() !== parent)
            return;
        // The reserved titlebar extends two pixels over the client content,
        // so its frame sits above the client in the normal chrome mode. The
        // compact capsule and a revealed border/sliding bar also float over
        // the content; their hidden frame stays below it.
        const above = this._frameAboveClient();
        // The poll calls this every 150 ms; reordering an already correct
        // stack would still move the actor and queue a relayout, so check the
        // neighbours first.
        const children = parent.get_children();
        const frameIndex = children.indexOf(this.actor);
        const clientIndex = children.indexOf(actor);
        if (frameIndex < 0 || clientIndex < 0)
            return;
        if (!(above ? frameIndex === clientIndex + 1
            : frameIndex === clientIndex - 1)) {
            try {
                if (above)
                    parent.set_child_above_sibling(this.actor, actor);
                else
                    parent.set_child_below_sibling(this.actor, actor);
            } catch (_e) {
                // Window actors move between groups during overview transitions.
            }
        }
        // The chrome actor paints the shadow outside and the outline inside
        // the window edge, so it sits directly above the upper of the frame
        // and the client, and below any higher window in the stack.
        if (this._chrome) {
            const anchor = above ? this.actor : actor;
            this._chrome.restackAbove(anchor);
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._destroyOverviewCloneSource();
        this._endDrag();
        this._endWindowResize();
        this._stopHoverTimer();
        this._cancelSample();
        if (this._restoreId) {
            GLib.source_remove(this._restoreId);
            this._restoreId = 0;
        }
        if (this._constraint) {
            try {
                this.win.remove_external_constraint(this._constraint);
            } catch (_e) {
                // the window is already gone
            }
            this._constraint = null;
        }
        try {
            this.win.disconnectObject(this);
        } catch (_e) {
            // already gone
        }
        if (this._clientVisibleId) {
            try {
                this.clientActor?.disconnect(this._clientVisibleId);
            } catch (_e) {
                // the actor is already gone
            }
            this._clientVisibleId = 0;
        }
        if (this._damagedId) {
            try {
                this.clientActor?.disconnect(this._damagedId);
            } catch (_e) {
                // the actor is already gone
            }
            this._damagedId = 0;
        }
        if (this._grabBeginId) {
            global.display.disconnect(this._grabBeginId);
            this._grabBeginId = 0;
        }
        if (this._grabEndId) {
            global.display.disconnect(this._grabEndId);
            this._grabEndId = 0;
        }
        this._preview?.destroy();
        this._preview = null;
        this._resizeLayer?.destroy();
        this._resizeLayer = null;
        this._resizeHandles = null;
        if (this._effect) {
            try {
                if (this._effectAttached)
                    this.clientActor.remove_effect(this._effect);
            } catch (_e) {
                // the actor is already gone
            }
            this._effectAttached = false;
            this._effect = null;
        }
        this._slideClip = null;
        this._chrome?.destroy();
        this._chrome = null;
        this.actor?.destroy();
        this.actor = null;
        this._partitionBg = null;
        this._partitionLeft = null;
        this._partitionLine = null;
        this._partitionRight = null;
        this._follow = [];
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
        if (this._windowFullActive())
            this._unregisterConstraint();
        // An overlay window (tiled or at the work-area top) keeps the rect
        // Mutter gave it, even when an earlier reserved state set the flag:
        // only a client we moved down ourselves may be moved back up.
        if (this.reserved && !this._overlay && !this._squareState() &&
            !this.win.minimized && !this.win.is_fullscreen()) {
            const r = this.win.get_frame_rect();
            this._moveFrame(r.x, r.y - this.height);
            console.log(`[ssd-frame-shell] release ${this.win.get_id()} ` +
                `y ${r.y} -> ${r.y - this.height}`);
        }
        this.destroy();
    }

    _reserve() {
        if (this.reserved || this._compactMode() ||
            this._titlebarOverlayActive() || this._windowFullActive())
            return;
        // A maximized, fullscreen or half-tiled window owns the rect Mutter
        // gave it; its chrome must not move it out of that rect.
        if (this._squareState() || this.win.minimized)
            return;
        // A tiled or top-edge window has no room above it; keep the content
        // where Mutter put it and draw the bar over the first strip instead.
        if (this._overlayMode())
            return;
        const r = this.win.get_frame_rect();
        this._moveFrame(r.x, r.y + this.height);
        this.reserved = true;
        console.log(`[ssd-frame-shell] reserve ${this.win.get_id()} ` +
            `y ${r.y} -> ${r.y + this.height}`);
    }

    // A window keeps its old monitor number for a moment when a monitor is
    // unplugged, until Mutter moves it onto one that is left. Asking Mutter
    // for the scale or the work area of that stale index trips its own
    // assertions, so clamp it to a monitor that exists.
    _monitor() {
        const count = global.display.get_n_monitors();
        if (count <= 0)
            return -1;
        const monitor = this.win.get_monitor();
        if (monitor >= 0 && monitor < count)
            return monitor;
        return Math.min(Math.max(monitor, 0), count - 1);
    }

    _workArea(monitor = this._monitor()) {
        const count = global.display.get_n_monitors();
        if (monitor < 0 || count <= 0)
            return null;
        // Query the display, not the window: the window-based work area getter
        // walks the window's workspace list, which Mutter has already torn
        // down when a closing window emits its last state signals.
        const index = Math.min(monitor, count - 1);
        const workspace = global.workspace_manager.get_active_workspace();
        return workspace.get_work_area_for_monitor(index);
    }

    _monitorScale() {
        const monitor = this._monitor();
        if (monitor < 0)
            return 1;
        try {
            return Math.max(1, global.display.get_monitor_scale(monitor));
        } catch (_e) {
            return 1;
        }
    }

    _overlayMode() {
        if (this.win.is_fullscreen())
            return false;
        // A transparent overlay titlebar owns the whole client rect; it is
        // not the strip-sized overlay of a tiled or top-edge window.
        if (this._titlebarOverlayActive())
            return false;
        // The sliding bar has no reserved strip; it floats over the content
        // while it is out (or still retracting).
        if (this._sliding())
            return this._slidingOpen || this._slideClosing;
        // Border and capsule modes own no strip; the frame just follows the
        // client rect. The capsule is always drawn as a compact frame and
        // floats its pills on top while it is out.
        if (this._capsuleMode())
            return false;
        // A maximized window has no room above it: keep its rect and draw
        // the titlebar as an overlay strip over the top of the content.
        if (this.win.is_maximized())
            return true;
        // A half-tiled window keeps Mutter's rect; a top/bottom split draws
        // the bar over the content, while a left/right split hides it.
        if (this.win.maximized_horizontally || this.win.maximized_vertically)
            return true;
        const rect = this.win.get_frame_rect();
        const area = this._workArea();
        if (!area)
            return false;
        return rect.y - this.height < area.y;
    }

    /**
     * Bind an actor's origin to the client actor. The frame and its chrome
     * actor are plain window-group actors next to the client, not children
     * of it, so they need their own copy of the client's position; a
     * constraint keeps that copy in the same allocation the client paints
     * with. Offsets are set per layout, because the titlebar height, the
     * compact border and the shadow pads change the decorated rectangle.
     */
    _bindFollow(actor) {
        const x = Clutter.BindConstraint.new(this.clientActor,
            Clutter.BindCoordinate.X, 0);
        const y = Clutter.BindConstraint.new(this.clientActor,
            Clutter.BindCoordinate.Y, 0);
        actor.add_constraint(x);
        actor.add_constraint(y);
        this._follow.push({actor, x, y});
    }

    _followActor(actor, offsetX, offsetY) {
        for (const entry of this._follow) {
            if (entry.actor !== actor)
                continue;
            entry.x.offset = offsetX;
            entry.y.offset = offsetY;
        }
    }

    _syncChromeFollow() {
        if (!this._chrome || !this._lastLayoutFrame)
            return;
        const {chrome, buffer} = this._lastLayoutFrame;
        const pads = this._chrome.pads;
        const chromeX = Math.round(chrome.x) - pads.left;
        const chromeY = Math.round(chrome.y) - pads.top;
        this._followActor(this._chrome.actor,
            chromeX - buffer.x, chromeY - buffer.y);
    }

    _layout() {
        if (this._destroyed)
            return;
        // Moving the client emits position-changed synchronously; without
        // this guard the nested layout would finish with the pre-move rect
        // and overwrite the corrected one.
        if (this._inLayout) {
            this._layoutPending = true;
            return;
        }
        this._inLayout = true;
        try {
            this._layoutOnce();
        } finally {
            this._inLayout = false;
        }
        if (this._layoutPending) {
            this._layoutPending = false;
            this._layout();
        }
    }

    _layoutOnce() {
        if (this._destroyed)
            return;
        const r = this.win.get_frame_rect();
        const width = Math.max(1, r.width);
        const height = Math.max(1, r.height);

        // Remember the last normal rect; it is the window a later fullscreen
        // is pinned to.
        if (!this.win.is_fullscreen() && !this.win.minimized &&
            !this.win.is_maximized() &&
            !this.win.maximized_horizontally &&
            !this.win.maximized_vertically) {
            this._normalRect = {x: r.x, y: r.y, width, height};
            if (this._windowFullscreen)
                this._windowRect = {...this._normalRect};
        }

        // The titlebar height is configured in logical pixels; the stage is in
        // device pixels, so a fractional monitor scale changes both the bar and
        // the reserved strip.
        const scale = this._monitorScale();
        if (scale !== this._scale) {
            const oldScale = this._scale;
            this._scale = scale;
            const newHeight = Math.round((this._borderMode()
                ? COMPACT_TITLEBAR_HEIGHT : this._baseHeight) * scale);
            const delta = newHeight - this.height;
            this.height = newHeight;
            console.log(`[ssd-frame-shell] scale ${this.win.get_id()} ` +
                `${oldScale} -> ${scale} bar=${this.height}`);
            if (this._barAbove()) {
                const current = this.win.get_frame_rect();
                // A drag across monitors keeps the grabbed point on the bar;
                // without this the next motion would undo the strip move.
                if (this._drag)
                    this._drag.winY += delta;
                this._moveFrame(current.x, current.y + delta);
            }
        }
        this._sizeDragDots();

        const overlay = this._overlayMode();
        if (overlay !== this._overlay) {
            this._overlay = overlay;
            this.titlebar.remove_style_class_name('ssd-frame-overlay');
            // A tiled/top-edge bar is flush with the monitor edge; a sliding
            // bar keeps its rounded top corners over the content.
            if (overlay && !this._sliding())
                this.titlebar.add_style_class_name('ssd-frame-overlay');
            this.restack();
            this._titlebarStyle = null;
            this._applyTitlebarStyle();
            this._applyFrameStyle();
            console.log(`[ssd-frame-shell] mode ${this.win.get_id()} ` +
                `${overlay ? 'overlay' : 'reserved'}`);
        }

        const titlebarHidden = this._titlebarHidden();
        const titlebarHeight = this.height + this._titlebarOverlap();
        let frameX;
        let frameY;
        let frameWidth;
        let frameHeight;
        if (this._titlebarOverlayActive()) {
            // A transparent overlay titlebar: the frame follows the whole
            // client rect so the bar shows the content underneath.
            frameX = r.x;
            frameY = r.y;
            frameWidth = width;
            frameHeight = height;
        } else if (overlay) {
            // No room above the client: draw the bar over the content and put
            // it above the window actor so it stays clickable.
            frameX = r.x;
            frameY = r.y;
            frameWidth = width;
            frameHeight = this.height;
        } else if (this._compactMode()) {
            // Compact border: a thin frame just outside the client, with no
            // reserved strip and no titlebar.
            const border = this._borderWidth();
            frameX = r.x - border;
            frameY = r.y - border;
            frameWidth = width + 2 * border;
            frameHeight = height + 2 * border;
        } else {
            frameX = r.x;
            frameY = r.y - this.height;
            frameWidth = width;
            frameHeight = height + this.height;
        }
        // The fixed origin keeps get_x()/get_transformed_position() and the
        // CSS-visible geometry sane while a relayout is pending; the
        // BindConstraint replaces it during allocation with the position the
        // client actor is actually painted at.
        this.actor.set_position(frameX, frameY);
        this.actor.set_size(frameWidth, frameHeight);
        this._syncSlideClip(frameWidth, frameHeight);
        // The compact chrome always outlines the whole decorated client,
        // even when the frame actor itself is only the floating title strip
        // of an open sliding bar (overlay branch above).
        const chromeRect = this._compactMode()
            ? (() => {
                const border = this._borderWidth();
                return {x: r.x - border, y: r.y - border,
                    width: width + 2 * border,
                    height: height + 2 * border};
            })()
            : {x: frameX, y: frameY, width: frameWidth, height: frameHeight};
        // The client actor paints at its buffer rectangle; the decorated
        // origin is that rectangle plus the mode offset. Taking the offset
        // from the buffer rectangle, not from the actor's current allocation,
        // keeps it stable while a move is still queued for the next frame.
        const buffer = this.win.get_buffer_rect();
        this._titlebarWidth = width;
        this._lastLayoutFrame = {x: frameX, y: frameY, buffer,
            chrome: chromeRect};
        this._followActor(this.actor, frameX - buffer.x, frameY - buffer.y);
        if (this._chrome) {
            const texelScale = this.clientActor.get_resource_scale() || 1;
            this._chrome.layout(chromeRect, {texelScale});
            this._syncChromeFollow();
        }
        if (this._titlebarOverlayActive()) {
            this._capsuleGeometry = {x: 0, y: 0, width,
                height: this.height};
            this.titlebar.visible = !titlebarHidden &&
                (this._capsuleOpen || this._capsuleClosing);
            this.titlebar.set_position(0, 0);
            this.titlebar.set_size(width, this.height);
        } else if (this._floatingBar()) {
            // Hover capsule mode floats two pills over the top of the content:
            // the title pill against the left side and the controls pill
            // against the right side (mirrored in RTL), inset from the
            // outline by CAPSULE_SIDE_MARGIN on every side.
            const border = this._borderWidth();
            const margin = Math.max(2,
                Math.round(CAPSULE_SIDE_MARGIN * this._scale));
            this._applyTitlebarStyle();
            const metrics = this._capsuleWidths();
            const pillHeight = metrics.height;
            const available = Math.max(1, width - 2 * margin);
            const gap = Math.round(CAPSULE_GAP * this._scale);
            const titleNatural = metrics.titleWidth;
            const controlsNatural = metrics.controlsWidth;
            const controlsWidth = Math.min(controlsNatural,
                Math.max(1, available));
            const titleLimit = Math.max(1,
                available - controlsWidth - gap);
            let titleWidth = Math.max(1,
                Math.min(titleNatural, titleLimit));
            if (titleWidth + controlsWidth > available)
                titleWidth = Math.max(1, available - controlsWidth);
            const x = border + margin;
            const y = border + margin;
            const rtl = this.titlebar.get_text_direction() ===
                Clutter.TextDirection.RTL;
            const titleX = rtl ? available - titleWidth : 0;
            const controlsX = rtl ? 0 : available - controlsWidth;
            this._capsuleGeometry = {x, y, width: available,
                height: pillHeight};
            this._capsuleHitRects = [
                {x: x + titleX, y, width: titleWidth, height: pillHeight},
                {x: x + controlsX, y, width: controlsWidth,
                    height: pillHeight},
            ];
            this.titlebar.visible = !titlebarHidden &&
                (this._capsuleOpen || this._capsuleClosing);
            this.titlebar.set_position(x, y);
            this.titlebar.set_size(available, pillHeight);
            this._titlePill.set_position(titleX, 0);
            this._titlePill.set_size(titleWidth, pillHeight);
            this._controlsPill.set_position(controlsX, 0);
            this._controlsPill.set_size(controlsWidth, pillHeight);
        } else {
            this.titlebar.visible = !titlebarHidden &&
                (!this._compactMode() ||
                    (this._sliding() &&
                        (this._slidingOpen || this._slideClosing)));
            this.titlebar.set_position(0, 0);
            this.titlebar.set_size(width, titlebarHeight);
        }
        this._layoutPartition();
        this._layoutResizeLayer();

        if (this._effect) {
            // Radii are actor pixels, like the frame and buffer rectangles; the
            // theme radius is logical, so it is not multiplied by the monitor
            // scale. The shader antialiases at the actor's resource scale.
            const texelScale = this.clientActor.get_resource_scale() || 1;
            // The titlebar hides the top corners; clip only the bottom ones.
            // Compact modes have no fixed titlebar above the content, so all
            // four corners are rounded; a window on the work-area bottom keeps
            // a square bottom edge.
            const radii = this._effectRadii()
                .map(value => Math.max(0, value));
            // The window actor can be larger than its frame when the client
            // still paints a CSD shadow; mask the visible frame, not the
            // shadow margins. The buffer rectangle is where the actor paints,
            // so the offset does not depend on a queued allocation.
            const actorWidth = Math.max(1, buffer.width);
            const actorHeight = Math.max(1, buffer.height);
            const offsetX = Math.round(r.x - buffer.x);
            const offsetY = Math.round(r.y - buffer.y);
            this._effect.updateWindow(actorWidth, actorHeight, offsetX,
                offsetY, width, height, radii, texelScale);
            const effectEnabled = !this._square;
            if (this._effectAttached !== effectEnabled) {
                // Fullscreen and square states keep the actor effect-free, so
                // Mutter has a clean client buffer for direct scanout; a
                // disabled effect that stays attached still costs the check.
                this._effect.enabled = effectEnabled;
                try {
                    if (effectEnabled)
                        this.clientActor.add_effect(this._effect);
                    else
                        this.clientActor.remove_effect(this._effect);
                    this._effectAttached = effectEnabled;
                } catch (_e) {
                    // the actor is closing
                }
                console.log(`[ssd-frame-shell] effect ${this.win.get_id()} ` +
                    `${effectEnabled ? 'on' : 'off'}`);
            }
            this._effect.enabled = effectEnabled;
        }

        const key = `${this._chromeMode}:${overlay}:` +
            `${r.x},${r.y},${width}x${height}`;
        if (this._lastLayout !== key) {
            this._lastLayout = key;
            const border = this._compactMode() ? this._borderWidth() : 0;
            const left = this._overlay ? r.x : r.x - border;
            const top = this._overlay
                ? r.y
                : (this._compactMode() ? r.y - border : r.y - this.height);
            const outerWidth = width + 2 * border;
            const outerHeight = this._overlay
                ? this.height
                : (this._compactMode() ? height + 2 * border
                    : height + this.height);
            console.log(`[ssd-frame-shell] layout ${this.win.get_id()} ` +
                `${this._chromeMode} ${left},${top} ` +
                `${outerWidth}x${outerHeight}`);
        }
        this._syncOverviewCloneSource();
    }

    /**
     * The compact border's colour. The compact stroke sits outside the client
     * over the desktop, so a raw translucent outline would be composited on
     * the wrong surface; composite it over the theme background (or over the
     * sampled titlebar colour under `auto-colors`) instead. High contrast
     * keeps its own opaque ring.
     */
    _shiftedRingColor(background) {
        if (this._themeMode === 'hc')
            return null;
        const outline = this._themeStyle?.outline ??
            this._themeStyle?.borderColor ?? this._systemStyle?.outline;
        const base = background ?? this._themeStyle?.windowBg ??
            this._systemStyle?.windowBg;
        const shift = borderShift(base, outline);
        const colour = shiftColor(base, shift);
        return colour
            ? `rgb(${colour.r}, ${colour.g}, ${colour.b})`
            : null;
    }

    /** The rim in sampling mode: the theme outline over the sampled bar. */
    _sampledRingColor() {
        if (!this._contentColors)
            return null;
        return this._shiftedRingColor(this._contentColors.titlebarBg);
    }

    _applyFrameStyle() {
        if (this._destroyed)
            return;
        // The CSD mode frame draws no border and no shadow: the app's own
        // chrome is rounded by the CSD shader, and only the hover capsule is
        // ours.
        if (this._chromeOnly) {
            this.actor.set_style('');
            this._chrome?.setVisible(false);
            return;
        }
        const focused = Boolean(this.win.appears_focused);
        const highContrast = Boolean(St.Settings.get().highContrast);
        const shadow = highContrast
            ? (focused
                ? (this._contrastShadow ?? this._shadow)
                : (this._contrastBackdropShadow ?? this._backdropShadow ??
                    this._shadow))
            : (focused
                ? this._shadow
                : (this._backdropShadow ?? this._shadow));
        // A tiled/edge-aligned window is not floating; libadwaita removes the
        // large shadow there, so the overlay strip gets a flat edge instead.
        // The compact border is its own outline and needs no shadow. CSS
        // lengths are logical pixels and St scales them with the monitor, so
        // the border and radii here stay logical; the actor geometry uses the
        // device-pixel width.
        // A maximized or fullscreen window is square, like libadwaita's
        // `window.csd.maximized`; the content effect is off for it too. A
        // window on the work-area bottom gets a square bottom edge.
        const radii = this._frameRadii();
        const outlineWidth = Math.max(1, this._themeStyle?.outlineWidth ?? 1);
        const compactBorder = this._compactMode() ? this._borderWidth() : 0;
        const border = this._compactMode() ? outlineWidth : 0;
        const cssRadii = radii.map(value => `${value + border}px`).join(' ');
        // The frame actor stays a transparent container for the titlebar;
        // geometry and the CSS radius remain visible to the test hook. All
        // shadow layers and the inner outline are painted by the one chrome
        // actor through ChromeEffect.
        let style = `border-radius: ${cssRadii}; box-shadow: none;`;
        const sampledRing = this._sampledRingColor();
        const themeRing = this._shiftedRingColor(null);
        const rimColor = this._rimColor();
        let ring = null;
        let layerCount = 0;
        let state;
        if (this._compactMode()) {
            // The compact border is painted outside the client, so it keeps
            // the composited colour: a raw translucent outline would land on
            // the desktop instead of on a window surface. High contrast keeps
            // its own opaque ring.
            const color = sampledRing ?? themeRing ??
                (this._themeMode === 'hc' ? '#ffffff'
                    : (this._themeStyle?.outline ??
                        this._themeStyle?.borderColor ??
                        (this._themeMode === 'dark'
                            ? 'rgba(255, 255, 255, 0.14)'
                            : 'rgba(0, 0, 0, 0.20)')));
            ring = color;
            const parsed = parseCssColor(color);
            // The compact chrome carries the same theme shadow as the
            // reserved one; only the strip above the content is gone. Its
            // border is the outer outline band, measured in actor pixels so
            // it fills the frame expansion on scaled monitors.
            const layers = recolourSampledRings(
                parseShadowText(shadow ?? this._fallbackShadow()),
                sampledRing);
            state = {
                active: true,
                radii: radii.map(value => value + compactBorder),
                outlineColor: parsed ? [parsed.r / 255, parsed.g / 255,
                    parsed.b / 255, parsed.a] : [0, 0, 0, 0],
                outlineCss: color,
                outlineWidth: compactBorder,
                layers,
            };
            layerCount = layers.length;
        } else if (this._overlay) {
            state = {
                active: false,
                radii,
                outlineColor: [0, 0, 0, 0],
                outlineCss: '',
                outlineWidth: 0,
                layers: [],
            };
        } else {
            // In sampled mode the window border is computed from the sampled
            // content colour: the theme outline's colour shift is applied to
            // the sampled bar for the inner outline, and the theme's hard
            // border-ring shadow layers take that colour too. Blurred drop
            // shadows keep the theme's colours.
            const borderColor = sampledRing ?? rimColor;
            ring = borderColor;
            const shadowText = shadow ?? this._fallbackShadow();
            const layers = recolourSampledRings(parseShadowText(shadowText),
                sampledRing);
            const parsed = parseCssColor(borderColor);
            state = {
                active: Boolean(parsed || layers.length),
                radii,
                outlineColor: parsed ? [parsed.r / 255, parsed.g / 255,
                    parsed.b / 255, parsed.a] : [0, 0, 0, 0],
                outlineCss: borderColor ?? '',
                outlineWidth: parsed ? outlineWidth : 0,
                layers,
            };
            layerCount = layers.length;
        }
        this.actor.set_style(style);
        if (this._chrome) {
            this._chrome.setState(state);
            this._syncChromeFollow();
            this._chrome.setVisible(Boolean(this.actor.visible) &&
                this._chrome.active);
        }
        const source = this._compactMode()
            ? 'border'
            : (this._overlay ? 'flat' : (focused ? 'focus' : 'backdrop'));
        const key = `${source} ring=${ring ?? 'none'} layers=${layerCount}`;
        if (this._shadowSource !== key) {
            this._shadowSource = key;
            console.log(`[ssd-frame-shell] shadow ${this.win.get_id()} ` +
                `${source} ring=${ring ?? 'none'} layers=${layerCount}`);
        }
    }

    /** The theme outline the rim paints inside the window edge. */
    _rimColor() {
        if (this._themeMode === 'hc') {
            return this._systemStyle?.contrastOutline ??
                this._systemStyle?.outline;
        }
        return this._themeStyle?.outline ?? this._themeStyle?.borderColor ??
            this._systemStyle?.outline;
    }

    /**
     * A shadow for a system without a readable libadwaita stylesheet and
     * without a user gtk.css shadow, so a window never ends up flat.
     */
    _fallbackShadow() {
        if (this._themeMode === 'hc') {
            return '0 0 0 1px #ffffff, ' +
                '0 3px 14px 3px rgba(0, 0, 0, 0.6)';
        }
        if (this._themeMode === 'dark') {
            return '0 0 0 1px rgba(255, 255, 255, 0.07), ' +
                '0 3px 14px 3px rgba(0, 0, 0, 0.45)';
        }
        return '0 0 0 1px rgba(0, 0, 0, 0.10), ' +
            '0 3px 12px 3px rgba(0, 0, 0, 0.22)';
    }

    _syncFocus() {
        if (this._destroyed)
            return;
        const focused = Boolean(this.win.appears_focused);
        if (focused)
            this.titlebar.add_style_class_name('ssd-frame-focused');
        else
            this.titlebar.remove_style_class_name('ssd-frame-focused');
        if (focused)
            this.titlebar.remove_style_class_name('ssd-frame-backdrop');
        else
            this.titlebar.add_style_class_name('ssd-frame-backdrop');
        // libadwaita fades the headerbar's contents to 50 % in the backdrop,
        // while the background keeps the backdrop colour. The buttons carry
        // the theme's own :backdrop opacity and art.
        const contentOpacity = this._themeStyle?.contentOpacity ?? 0.5;
        const opacity = focused ? 255
            : Math.round(255 * contentOpacity);
        if (this._capsuleMode()) {
            // The title pill has its own background, so dim only its
            // contents (the icon and label), not the pill itself.
            if (this.dragBox)
                this.dragBox.opacity = 255;
            if (this._titlePill)
                this._titlePill.opacity = 255;
            if (this.icon)
                this.icon.opacity = opacity;
            if (this.title)
                this.title.opacity = opacity;
            if (this._appLabel)
                this._appLabel.opacity = Math.round(opacity * 0.72);
        } else {
            if (this.dragBox)
                this.dragBox.opacity = opacity;
            if (this.icon)
                this.icon.opacity = opacity;
            if (this.title)
                this.title.opacity = 255;
            if (this._appLabel)
                this._appLabel.opacity = 255;
        }
        for (const box of [this.startBox, this.endBox]) {
            if (box)
                box.opacity = 255;
        }
        for (const button of this._buttons?.values() ?? [])
            button.setBackdrop(!focused);
        if (this._focused !== focused) {
            this._focused = focused;
            console.log(`[ssd-frame-shell] focus ${this.win.get_id()} ` +
                `${focused ? 'true' : 'false'} handle=${opacity}`);
            // A video behind a focused window should update the tint soon.
            if (focused && this._autoColors && this.actor?.visible)
                this._scheduleSample(0);
        }
        // The headerbar background follows focused/backdrop as well.
        this._applyTitlebarStyle();
        this._applyFrameStyle();
    }

    // The sliding bar has no actor to hover while it is hidden, and a stage
    // captured-event would stop arriving after the drag grab. Watch the
    // pointer from a small timeout instead: it also works while another
    // application holds a grab. The capsule uses the same poll.
    _startHoverTimer() {
        if (this._hoverTimerId || !this._hoverPollMode())
            return;
        this._hoverTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            HOVER_POLL_MS, () => {
                if (this._destroyed) {
                    this._hoverTimerId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                if (this._hoverPollMode() && this.actor?.visible) {
                    const [x, y] = global.get_pointer();
                    if (this._sliding())
                        this._updateSlide(x, y);
                    else
                        this._updateCapsule(x, y);
                }
                return GLib.SOURCE_CONTINUE;
            });
    }

    _stopHoverTimer() {
        if (!this._hoverTimerId)
            return;
        GLib.source_remove(this._hoverTimerId);
        this._hoverTimerId = 0;
    }

    _updateSlide(x, y) {
        if (this._destroyed || this._closing || !this._sliding() ||
            this._drag || this._slideClosing)
            return;
        if (this._titlebarHidden()) {
            if (this._slidingOpen)
                this._closeSlide(true);
            return;
        }
        const r = this.win.get_frame_rect();
        const inside = x >= r.x && x < r.x + Math.max(1, r.width);
        if (this._slidingOpen) {
            if (!inside || y < r.y || y >= r.y + this.height)
                this._closeSlide();
            return;
        }
        const trigger = Math.max(2, Math.round(8 * this._scale));
        if (inside && y >= r.y && y < r.y + trigger)
            this._openSlide();
    }

    _openSlide() {
        if (this._destroyed || this._titlebarHidden() ||
            this._slidingOpen || this._slideClosing)
            return;
        const r = this.win.get_frame_rect();
        this._slidingOpen = true;
        this._lastLayout = null;
        this._layout();
        const animated = this._animationsEnabled();
        this.titlebar.translation_y = animated ? -this.height : 0;
        if (this._partitionBg) {
            this._partitionBg.translation_y = this.titlebar.translation_y;
            if (animated) {
                this._partitionBg.ease({
                    translation_y: 0,
                    duration: 140,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
        }
        if (animated) {
            this.titlebar.ease({
                translation_y: 0,
                duration: 140,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        console.log(`[ssd-frame-shell] slide ${this.win.get_id()} open` +
            `${animated ? '' : ' instant'} ` +
            `y=${r.y} bar=${Math.max(1, r.width)}x${this.height}`);
    }

    /**
     * Retract the bar. The frame stays above the client until the transition
     * ends, so the bar does not disappear behind the content mid-slide.
     */
    _closeSlide(immediate = false) {
        if (this._destroyed || (!this._slidingOpen && !this._slideClosing))
            return;
        this._slidingOpen = false;
        if (immediate || !this._animationsEnabled()) {
            this._slideClosing = false;
            this.titlebar.translation_y = 0;
            if (this._partitionBg)
                this._partitionBg.translation_y = 0;
            this._lastLayout = null;
            this._layout();
            if (!immediate) {
                console.log(`[ssd-frame-shell] slide ` +
                    `${this.win.get_id()} close instant`);
            }
            return;
        }
        this._slideClosing = true;
        if (this._partitionBg) {
            this._partitionBg.translation_y = this.titlebar.translation_y;
            this._partitionBg.ease({
                translation_y: -this.height,
                duration: 120,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
            });
        }
        this.titlebar.ease({
            translation_y: -this.height,
            duration: 120,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this._destroyed || !this.titlebar)
                    return;
                this._slideClosing = false;
                this.titlebar.translation_y = 0;
                if (this._partitionBg)
                    this._partitionBg.translation_y = 0;
                this._lastLayout = null;
                this._layout();
                console.log(`[ssd-frame-shell] slide ${this.win.get_id()} close`);
            },
        });
    }

    /**
     * The floating pill of the capsule, or the compact border's controls
     * cluster. It opens when the pointer reaches the window's top edge (or the
     * pill itself) and fades away once the pointer leaves both, so it never
     * costs the client any geometry.
     */
    _updateCapsule(x, y) {
        if (this._destroyed || this._closing || this._drag ||
            this._capsuleClosing)
            return;
        if (!this._floatingBar() && !this._titlebarOverlayActive())
            return;
        if (this._titlebarHidden()) {
            this._closeCapsule(true);
            return;
        }
        const r = this.win.get_frame_rect();
        const inside = x >= r.x && x < r.x + Math.max(1, r.width);
        if (this._capsuleOpen) {
            const g = this._capsuleGeometry;
            const rects = this._capsuleMode() && this._capsuleHitRects?.length
                ? this._capsuleHitRects : (g ? [g] : []);
            const overCapsule = Boolean(this.actor) && rects.some(rect =>
                x >= this.actor.x + rect.x &&
                x < this.actor.x + rect.x + rect.width &&
                y >= this.actor.y + rect.y &&
                y < this.actor.y + rect.y + rect.height);
            const band = Math.max(3, Math.round(8 * this._scale));
            if (!inside || (!overCapsule && !(y >= r.y && y < r.y + band)))
                this._closeCapsule();
            return;
        }
        const trigger = Math.max(3, Math.round(6 * this._scale));
        if (inside && y >= r.y && y < r.y + trigger)
            this._openCapsule();
    }

    _openCapsule() {
        if (this._destroyed || this._titlebarHidden() ||
            this._capsuleOpen || this._capsuleClosing)
            return;
        const r = this.win.get_frame_rect();
        this._capsuleOpen = true;
        this._lastLayout = null;
        this._layout();
        // The compact border keeps the frame under the client while its
        // cluster is hidden; raise it so the pill is clickable.
        this.restack();
        this.titlebar.remove_transition('opacity');
        const animated = this._animationsEnabled();
        this.titlebar.opacity = animated ? 0 : 255;
        if (animated) {
            this.titlebar.ease({
                opacity: 255,
                duration: 120,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        console.log(`[ssd-frame-shell] ${this._pillName()} ` +
            `${this.win.get_id()} open${animated ? '' : ' instant'} ` +
            `y=${r.y} width=${this._capsuleGeometry?.width ?? 0}`);
    }

    _closeCapsule(immediate = false) {
        if (this._destroyed || (!this._capsuleOpen && !this._capsuleClosing))
            return;
        this._capsuleOpen = false;
        this.titlebar?.remove_transition('opacity');
        if (immediate || !this._animationsEnabled()) {
            this._capsuleClosing = false;
            if (this.titlebar) {
                this.titlebar.opacity = 255;
                this.titlebar.visible = false;
            }
            this._lastLayout = null;
            this._layout();
            this.restack();
            if (!immediate) {
                console.log(`[ssd-frame-shell] ${this._pillName()} ` +
                    `${this.win.get_id()} close instant`);
            }
            return;
        }
        this._capsuleClosing = true;
        this.titlebar.ease({
            opacity: 0,
            duration: 120,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this._destroyed || !this.titlebar || !this._capsuleClosing)
                    return;
                this._capsuleClosing = false;
                this.titlebar.opacity = 255;
                this.titlebar.visible = false;
                this._lastLayout = null;
                this._layout();
                // The compact border returns under the client, so the outline
                // no longer sits over the content.
                this.restack();
                console.log(`[ssd-frame-shell] ${this._pillName()} ` +
                    `${this.win.get_id()} close`);
            },
        });
    }

    /** The log name of the floating pill or transparent overlay bar. */
    _pillName() {
        if (this._borderMode())
            return 'cluster';
        return this._capsuleMode() ? 'capsule' : 'transparent';
    }

    _buildResizeLayer() {
        const layer = new St.Widget({
            reactive: false,
            visible: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        const specs = [
            ['nw', Meta.GrabOp.RESIZING_NW, Clutter.CursorType.NW_RESIZE],
            ['n', Meta.GrabOp.RESIZING_N, Clutter.CursorType.N_RESIZE],
            ['ne', Meta.GrabOp.RESIZING_NE, Clutter.CursorType.NE_RESIZE],
            ['w', Meta.GrabOp.RESIZING_W, Clutter.CursorType.W_RESIZE],
            ['e', Meta.GrabOp.RESIZING_E, Clutter.CursorType.E_RESIZE],
            ['sw', Meta.GrabOp.RESIZING_SW, Clutter.CursorType.SW_RESIZE],
            ['s', Meta.GrabOp.RESIZING_S, Clutter.CursorType.S_RESIZE],
            ['se', Meta.GrabOp.RESIZING_SE, Clutter.CursorType.SE_RESIZE],
        ];
        this._resizeHandles = new Map();
        for (const [kind, op, cursor] of specs) {
            const handle = new St.Widget({
                style_class: 'ssd-resize-handle',
                reactive: true,
            });
            // The handle is invisible and sits above the window, so it also
            // owns the resize cursor; without it the pointer keeps the
            // default arrow over every edge.
            handle.set_cursor_type(cursor);
            handle.connect('button-press-event', (_actor, event) => {
                if (event.get_button() !== 1)
                    return Clutter.EVENT_PROPAGATE;
                this.win.activate(global.get_current_time());
                if (this._windowFullActive())
                    this._startWindowResize(op, event, handle);
                else
                    this._beginResize(op, event);
                return Clutter.EVENT_STOP;
            });
            layer.add_child(handle);
            this._resizeHandles.set(kind, handle);
        }
        Main.uiGroup.add_child(layer);
        this._resizeLayer = layer;
        // The test hook reads the handles' cursors through the frame actor.
        this.actor._ssdResizeLayer = layer;
    }

    _beginResize(op, event) {
        let sprite = null;
        try {
            const backend = global.stage.get_context().get_backend();
            sprite = backend.get_sprite(global.stage, event);
        } catch (_e) {
            // null sprite
        }
        this.win.begin_grab_op(op, sprite, event.get_time(), null);
    }

    /**
     * Resize a window that is fullscreen into its own rect. Mutter's resize
     * grab cannot be used: the fullscreen constraint would replace the
     * grabbed size with the monitor before the external constraint runs.
     * The frame tracks the pointer itself and moves the window, exactly as
     * the titlebar drag does.
     */
    _startWindowResize(op, event, handle) {
        if (!this._windowRect || this._resizeDrag)
            return;
        const [x, y] = event.get_coords();
        this._resizeDrag = {op, x, y, rect: {...this._windowRect}, handle};
        this._resizeGrab = null;
        try {
            this._resizeGrab = global.stage.grab(handle);
        } catch (_e) {
            this._resizeGrab = null;
        }
        if (!this._resizeGrab) {
            this._resizeDrag = null;
            return;
        }
        this._resizeMotionId = handle.connect('motion-event',
            (_actor, motion) => this._onWindowResizeMotion(motion));
        this._resizeReleaseId = handle.connect('button-release-event',
            () => this._endWindowResize());
    }

    _onWindowResizeMotion(event) {
        const drag = this._resizeDrag;
        if (!drag || this._destroyed)
            return Clutter.EVENT_PROPAGATE;
        const [px, py] = event.get_coords();
        const dx = Math.round(px - drag.x);
        const dy = Math.round(py - drag.y);
        const op = drag.op;
        const west = op === Meta.GrabOp.RESIZING_W ||
            op === Meta.GrabOp.RESIZING_NW || op === Meta.GrabOp.RESIZING_SW;
        const east = op === Meta.GrabOp.RESIZING_E ||
            op === Meta.GrabOp.RESIZING_NE || op === Meta.GrabOp.RESIZING_SE;
        const north = op === Meta.GrabOp.RESIZING_N ||
            op === Meta.GrabOp.RESIZING_NW || op === Meta.GrabOp.RESIZING_NE;
        const south = op === Meta.GrabOp.RESIZING_S ||
            op === Meta.GrabOp.RESIZING_SW || op === Meta.GrabOp.RESIZING_SE;
        const minWidth = Math.round(WINDOW_FULLSCREEN_MIN_WIDTH * this._scale);
        const minHeight =
            Math.round(WINDOW_FULLSCREEN_MIN_HEIGHT * this._scale);
        const start = drag.rect;
        let x = start.x;
        let y = start.y;
        let width = start.width;
        let height = start.height;
        if (west) {
            const left = Math.min(start.x + dx,
                start.x + start.width - minWidth);
            width = start.width + (start.x - left);
            x = left;
        } else if (east) {
            width = Math.max(minWidth, start.width + dx);
        }
        if (north) {
            const top = Math.min(start.y + dy,
                start.y + start.height - minHeight);
            height = start.height + (start.y - top);
            y = top;
        } else if (south) {
            height = Math.max(minHeight, start.height + dy);
        }
        // Keep the grown window inside the monitor it is resized on without
        // moving the edge the pointer is not dragging.
        const area = this._workAreaForRect({x, y, width, height});
        if (area) {
            if (x < area.x) {
                width += x - area.x;
                x = area.x;
            }
            if (y < area.y) {
                height += y - area.y;
                y = area.y;
            }
            width = Math.min(width, area.x + area.width - x);
            height = Math.min(height, area.y + area.height - y);
        }
        this._resizeFrame(x, y, Math.max(minWidth, width),
            Math.max(minHeight, height));
        return Clutter.EVENT_STOP;
    }

    _endWindowResize() {
        const drag = this._resizeDrag;
        if (!drag)
            return;
        this._resizeDrag = null;
        if (this._resizeMotionId) {
            drag.handle?.disconnect(this._resizeMotionId);
            this._resizeMotionId = 0;
        }
        if (this._resizeReleaseId) {
            drag.handle?.disconnect(this._resizeReleaseId);
            this._resizeReleaseId = 0;
        }
        this._resizeGrab?.dismiss();
        this._resizeGrab = null;
    }

    _layoutResizeLayer() {
        if (!this._resizeLayer || this._destroyed)
            return;
        const r = this.win.get_frame_rect();
        const border = this._compactMode() ? this._borderWidth() : 0;
        const floating = this._overlay || this._titlebarOverlayActive();
        const top = floating
            ? r.y
            : (this._compactMode() ? r.y - border : r.y - this.height);
        const height = floating
            ? r.height
            : (this._compactMode() ? r.height + 2 * border
                : r.height + this.height);
        const width = Math.max(1, r.width + 2 * border);
        const edge = Math.max(2, Math.round(6 * this._scale));
        const corner = Math.max(3, Math.round(10 * this._scale));
        this._resizeLayer.set_position(r.x - border, top);
        this._resizeLayer.set_size(width, height);
        const rects = {
            nw: [0, 0, corner, corner],
            n: [corner, 0, Math.max(1, width - 2 * corner), edge],
            ne: [width - corner, 0, corner, corner],
            w: [0, corner, edge, Math.max(1, height - 2 * corner)],
            e: [width - edge, corner, edge, Math.max(1, height - 2 * corner)],
            sw: [0, height - corner, corner, corner],
            s: [corner, height - edge, Math.max(1, width - 2 * corner), edge],
            se: [width - corner, height - corner, corner, corner],
        };
        for (const [kind, handle] of this._resizeHandles) {
            const [x, y, w, h] = rects[kind];
            handle.set_position(x, y);
            handle.set_size(w, h);
        }
    }

    /**
     * Whether the decoration actors belong to the window on its own
     * workspace, leaving aside whether that workspace is the active one. A
     * workspace slide clones windows from both sides while their client
     * actors are hidden, so the mirror asks this instead of reading
     * actor.visible. The overview preview also paints windows minimized or
     * hidden by the overview itself, so it keeps their decoration too.
     */
    _cloneLayersShown(includeOverview = false) {
        if (this._destroyed || this._closing)
            return false;
        if (this._chromeOnly && !this._chromeActive)
            return false;
        const win = this.win;
        if (!includeOverview && win.minimized)
            return false;
        if (win.is_fullscreen() && !this._windowFullscreen)
            return false;
        return includeOverview || !Main.overview.visible;
    }

    /**
     * The decoration actors that must be cloned next to the window actor in a
     * Shell clone, with their stacking side relative to the content. The
     * frame actor's content area is transparent, so putting its clone above
     * the client clone matches the reserved, overlay and compact modes. The
     * chrome actor always paints above both.
     */
    _decorationLayers(includeOverview = false) {
        if (!this._cloneLayersShown(includeOverview))
            return [];
        const layers = [];
        if (this.actor) {
            layers.push({actor: this.actor, kind: 'frame',
                above: this._frameAboveClient()});
        }
        if (this._chrome?.actor && this._chrome.active)
            layers.push({actor: this._chrome.actor, kind: 'chrome',
                above: true});
        return layers;
    }

    /** Decoration layers for a workspace slide's window clone. */
    animationLayers() {
        return this._decorationLayers(false);
    }

    /** Decoration layers for an overview preview's window clone. */
    overviewLayers() {
        return this._decorationLayers(true);
    }

    /**
     * A temporary composite group used as the source of the Shell's overview
     * window preview clone: a clone of the client actor plus clones of the
     * titlebar/frame (with its border) and chrome (shadow and outline), in
     * the client actor's local coordinates. The group has the content size as
     * its preferred size, so the overview layout keeps the same preferred
     * size as the plain window actor, while the decoration extends outside
     * that box and scales with the preview. It is created only while the
     * overview owns preview clones and destroyed on leaving the overview.
     */
    overviewCloneSource() {
        if (this._destroyed || !this.clientActor || !this.actor)
            return null;
        if (!this._overviewCloneGroup) {
            this._overviewCloneGroup = new CloneSourceGroup(
                this.clientActor, {
                    win: this.win,
                    frame: this,
                    layers: () => this.overviewLayers(),
                });
        }
        this._syncOverviewCloneSource();
        return this._overviewCloneGroup.group;
    }

    _syncOverviewCloneSource() {
        if (this._destroyed || !this._overviewCloneGroup)
            return;
        this._overviewCloneGroup.sync();
    }

    /** Destroy the temporary overview clone-source group, if any. */
    releaseOverviewCloneSource() {
        this._destroyOverviewCloneSource();
    }

    _destroyOverviewCloneSource() {
        this._overviewCloneGroup?.destroy();
        this._overviewCloneGroup = null;
    }

    sync() {
        if (this._destroyed || this._closing)
            return;
        // A CSD mode frame is dormant until its menu entry turns the mode
        // on: no actor, no effects, no geometry.
        if (this._chromeOnly && !this._chromeActive) {
            if (this.actor)
                this.actor.visible = false;
            this._chrome?.setVisible(false);
            if (this._resizeLayer)
                this._resizeLayer.visible = false;
            this._closeCapsule(true);
            return;
        }
        const overlayTitlebar = this._titlebarOverlayActive();
        if (overlayTitlebar !== this._overlayTitlebar) {
            this._overlayTitlebar = overlayTitlebar;
            this._closeCapsule(true);
            this._closeSlide(true);
            this._titlebarStyle = null;
            this._shadowSource = null;
            this._applyTitlebarStyle();
            this._applyFrameStyle();
            this.restack();
        }
        const win = this.win;
        // Do not call showing_on_its_workspace(): Mutter asserts when the
        // window is being unmanaged and its workspace list is already gone.
        // The client actor is hidden for windows on other workspaces, which
        // is the same signal without touching that state.
        const onScreen = this.clientActor && this.clientActor.visible;
        // A maximized window keeps an overlay strip; the titlebar is never
        // moved into the top panel.
        const visible = !win.minimized &&
            (!win.is_fullscreen() || this._windowFullscreen) &&
            !Main.overview.visible && onScreen;
        if (!visible) {
            this._closeSlide(true);
            this._closeCapsule(true);
        }
        if (this.actor.visible !== visible) {
            console.log(`[ssd-frame-shell] state ${this.win.get_id()} ` +
                `visible=${visible} overview=${Main.overview.visible} ` +
                `actor=${onScreen} ` +
                `max=${win.is_maximized()} full=${win.is_fullscreen()} ` +
                `min=${win.minimized}`);
        }
        this.actor.visible = visible;
        this._chrome?.setVisible(visible && this._chrome.active);
        if (this.maximizeButton) {
            this.maximizeButton.setFallbackIcon(this._maximizeIcon());
            this.maximizeButton.setMaximized(win.is_maximized());
            this.maximizeButton.accessible_name =
                win.is_maximized() ? 'Restore' : 'Maximize';
        }
        // Maximized, fullscreen and natively tiled windows are square, like
        // libadwaita's maximized window. The frame style follows the change.
        const square = this._squareState();
        const squareChanged = square !== this._square;
        this._square = square;
        if (this._titlebarHidden()) {
            this._closeSlide(true);
            this._closeCapsule(true);
        }
        this._layout();
        // A window created maximized or in an overlay/no-strip mode has no
        // strip; once it leaves that state it must get one, or the
        // reserved titlebar would sit above Mutter's frame rect. A window
        // fullscreened into its own rect keeps the strip it already had.
        if (!this._square && !win.minimized && !this.reserved &&
            !this._titlebarOverlayActive() && !this._compactMode() &&
            !this._overlay && !this._windowFullActive()) {
            const before = this.win.get_frame_rect();
            this._reserve();
            // A reserve during a drag moves the window; keep the grab
            // baseline on the moved frame so the next motion does not undo it.
            if (this._drag) {
                const after = this.win.get_frame_rect();
                this._drag.winY += after.y - before.y;
            }
        }
        if (squareChanged) {
            this._titlebarStyle = null;
            this._applyTitlebarStyle();
            this._shadowSource = null;
            this._applyFrameStyle();
        }
        if (this._resizeLayer) {
            // A fullscreen window normally has no chrome to resize; in
            // window-fullscreen mode the frame is a normal window again and
            // its edge strips must stay usable.
            const resizeVisible = visible &&
                win === global.display.focus_window &&
                (this._windowFullActive() ||
                    (!win.is_maximized() && !win.is_fullscreen())) &&
                !Main.overview.visible;
            this._resizeLayer.visible = resizeVisible;
        }
        if (visible)
            this._ensureSample();
        if (this._hoverPollMode() && this.actor.visible)
            this._startHoverTimer();
        else
            this._stopHoverTimer();
    }

    /**
     * The Shell's window menu for this window, at the pointer. The Shell
     * builds the same menu for a GTK headerbar's right click: the Frame
     * (mutter) asks the compositor for `show-window-menu`, and the Shell's
     * `WindowMenuManager` owns the popup, its grab and its item states. The
     * zero-sized rectangle is the anchor Mutter hands the Shell for a
     * client-requested menu, so the popup opens under the pointer.
     */
    _showWindowMenu(event) {
        if (this._destroyed || !this.win)
            return;
        try {
            this.win.activate(global.get_current_time());
        } catch (_e) {
            // A closing window can refuse the activation.
        }
        const [x, y] = event.get_coords();
        const rect = new Mtk.Rectangle({x: Math.round(x), y: Math.round(y),
            width: 0, height: 0});
        try {
            global.window_manager.emit('show-window-menu', this.win,
                Meta.WindowMenuType.WM, rect);
        } catch (e) {
            console.log(`[ssd-frame-shell] menu failed: ${e}`);
            return;
        }
        console.log(`[ssd-frame-shell] menu ${this.win.get_id()} ` +
            `x=${rect.x} y=${rect.y}`);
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
    setAccent(accent) {
        this._accent = accent || '#3584e4';
        this._applyAccent();
    }

    _applyAccent() {
        if (!this._preview || this._destroyed)
            return;
        this._preview.set_style(
            `background-color: ${this._accent}; border: 2px solid ${this._accent};`);
        this._preview.opacity = 72;
    }

    _startDrag(event) {
        const [x, y] = event.get_coords();
        const rect = this.win.get_frame_rect();
        this._drag = {x, y, winX: rect.x, winY: rect.y, winW: rect.width,
            overlay: this._overlay, immersive: this._titlebarOverlayActive()};
        if (!this._preview) {
            this._preview = new St.Widget({
                style_class: 'ssd-snap-preview',
                reactive: false,
                visible: false,
            });
            Main.uiGroup.add_child(this._preview);
            this._applyAccent();
        }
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
        let winX = Math.round(this._drag.winX + x - this._drag.x);
        let winY = Math.round(this._drag.winY + y - this._drag.y);

        // Keep the grab area reachable: at least 120 px of the window and its
        // top strip stay on the monitor under the pointer.
        const monitor = this._monitorAt(x, y) ?? this._monitor();
        const area = this._workArea(monitor);
        if (!area)
            return Clutter.EVENT_PROPAGATE;
        const keepVisible = Math.min(120, this._drag.winW);
        winX = Math.min(Math.max(winX, area.x - this._drag.winW + keepVisible),
            area.x + area.width - keepVisible);
        // The grabbed bar keeps its top edge in the work area. A reserved bar
        // sits above the client rect and a top-edge overlay bar over the
        // content, so the client clamp differs by the bar height. The compact
        // modes draw their bar over the content and keep the plain clamp.
        const barOffset = this._compactMode() ||
            this._drag.overlay || this._drag.immersive
            ? 0 : this.height;
        winY = Math.min(Math.max(winY, area.y + barOffset),
            area.y + area.height - this.height * 2);

        // Leaving the top edge: the bar has to move above the content. Move
        // the client down by the same amount in this motion, otherwise the bar
        // jumps up out from under the pointer and the client keeps no strip.
        if (this._drag.overlay && !this._compactMode() &&
            !this.win.is_maximized() && !this.win.is_fullscreen() &&
            winY >= area.y + this.height) {
            const oldY = winY;
            winY += this.height;
            this._drag.winY += this.height;
            this._drag.overlay = false;
            this.reserved = true;
            console.log(`[ssd-frame-shell] reserve ${this.win.get_id()} ` +
                `y ${oldY} -> ${winY} drag`);
        }
        this._moveFrame(winX, winY);

        // Snapping a window that is fullscreen into its own rect would fight
        // the window rect every pointer motion, so it stays a plain move.
        this._snap = this._windowFullActive() ? null : this._snapTarget(x, y);
        if (this._snap) {
            this._preview.set_position(this._snap.rect.x, this._snap.rect.y);
            this._preview.set_size(this._snap.rect.width, this._snap.rect.height);
            this._preview.visible = true;
        } else {
            this._preview.visible = false;
        }
        return Clutter.EVENT_STOP;
    }

    _snapTarget(x, y) {
        const monitor = this._monitorAt(x, y);
        if (monitor === null)
            return null;
        const area = this._workArea(monitor);
        if (!area)
            return null;
        const threshold = Math.round(SNAP_THRESHOLD * this._scale);
        const nearLeft = x <= area.x + threshold;
        const nearRight = x >= area.x + area.width - threshold;
        const nearTop = y <= area.y + threshold;
        if (!nearLeft && !nearRight && !nearTop)
            return null;

        const halfWidth = Math.round(area.width / 2);
        const halfHeight = Math.round(area.height / 2);
        if (nearTop && !nearLeft && !nearRight)
            return {kind: 'maximize', rect: area};
        if (nearTop && nearLeft)
            return {kind: 'top-left', rect: {x: area.x, y: area.y, width: halfWidth, height: halfHeight}};
        if (nearTop && nearRight)
            return {kind: 'top-right', rect: {x: area.x + halfWidth, y: area.y, width: halfWidth, height: halfHeight}};
        if (nearLeft)
            return {kind: 'left', rect: {x: area.x, y: area.y, width: halfWidth, height: area.height}};
        return {kind: 'right', rect: {x: area.x + halfWidth, y: area.y, width: halfWidth, height: area.height}};
    }

    _monitorAt(x, y) {
        for (let i = 0; i < global.display.get_n_monitors(); i++) {
            const g = global.display.get_monitor_geometry(i);
            if (x >= g.x && x < g.x + g.width &&
                y >= g.y && y < g.y + g.height)
                return i;
        }
        return null;
    }

    _endDrag() {
        if (this._snap) {
            const {kind, rect} = this._snap;
            if (kind === 'maximize') {
                this.win.maximize();
            } else {
                this._resizeFrame(rect.x, rect.y, rect.width, rect.height);
            }
            console.log(`[ssd-frame-shell] snap ${kind} ` +
                `${rect.x},${rect.y} ${rect.width}x${rect.height}`);
            this._snap = null;
        }
        if (this._preview)
            this._preview.visible = false;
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
        // A fullscreen window cannot be maximized; window mode is the way to
        // size it, so a double click leaves it alone until it is unfullscreened.
        if (this._windowFullActive())
            return;
        if (this.win.is_maximized())
            this.win.unmaximize();
        else
            this.win.maximize();
    }

    /**
     * Which window controls the frame offers. A dialog or transient child has
     * only a close button, as GTK and libadwaita draw dialogs without
     * minimize or maximize; Mutter's capability queries cover the rest.
     */
    _controlOptions() {
        const dialog = Boolean(this._isDialog);
        return {
            minimize: !dialog && this.win.can_minimize?.() !== false,
            maximize: !dialog && this.win.can_maximize?.() !== false,
            close: this.win.can_close?.() !== false,
        };
    }

    _maximizeIcon() {
        return this.win.is_maximized()
            ? 'window-restore-symbolic'
            : 'window-maximize-symbolic';
    }

    _button(iconName, styleClass, callback, accessibleName) {
        return new WindowControl({
            control: styleClass.replace('ssd-frame-', ''),
            iconName,
            accessibleName,
            onActivate: callback,
        });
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

    _appName() {
        try {
            const app = Shell.WindowTracker.get_default()
                .get_window_app(this.win);
            const name = app?.get_name?.();
            if (name)
                return name;
        } catch (_e) {
            // no tracker or app not resolved
        }
        return this.win.get_wm_class?.() ?? '';
    }
}
