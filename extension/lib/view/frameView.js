// Actor tree construction for one decorated window.
//
// FrameView builds every St actor the frame draws and exposes stable handles
// so Frame and the stylist can lay out or style the tree without knowing how
// it was assembled. The root actor is a child of the client actor, so the
// client's rounded mask clips the frame together with the content. Optional
// mode-specific pieces (partition bands, hover capsule pills, compact drag
// dots and resize handles) are built on first use, and a dormant CSD mode
// frame builds only its root actor and title label until the mode actually
// turns on. It owns no timers and no window geometry policy.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {setActorCursor} from '../behavior/cursor.js';
import {boxLayout} from '../compat/layout.js';
import {getCoglContext} from '../compat/shell.js';
import {damageActor} from '../chrome/redraw.js';
import {SurfaceEffect} from '../chrome/surfaceEffect.js';
import {WindowChrome} from '../chrome/windowChrome.js';
import {WindowControl} from './windowControl.js';

const ICON_SIZE = 16;
const DOT_SIZE = 3;
const DOT_GAP = 3;

/** Build the app icon actor, or the generic fallback. */
function makeIcon(win) {
    try {
        const app = Shell.WindowTracker.get_default()
            .get_window_app(win);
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

function makeButton(iconName, styleClass, callback, accessibleName) {
    return new WindowControl({
        control: styleClass.replace('ssd-frame-', ''),
        iconName,
        accessibleName,
        onActivate: callback,
    });
}

export class FrameView {
    constructor(options = {}) {
        const {
            win,
            clientActor,
            frame = null,
            chromeOnly = false,
            showIcon = true,
            showTitle = true,
            compactMode = false,
            sideTiled = false,
            titleText = '',
            appName = '',
            controls = {},
            maximizeIcon = 'window-maximize-symbolic',
            onMinimize,
            onMaximize,
            onClose,
            onResizePress,
            dormant = false,
        } = options;

        this._destroyed = false;
        this._built = false;
        this._options = {
            win, showIcon, showTitle, compactMode, sideTiled, appName,
            controls, maximizeIcon, onMinimize, onMaximize, onClose,
            onResizePress,
        };
        this.win = win;
        this.clientActor = clientActor;
        this.frame = frame;
        this.chromeOnly = Boolean(chromeOnly);

        this.actor = new St.Widget({
            style_class: 'ssd-frame',
            reactive: false,
            visible: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        // One analytic chrome actor paints every shadow layer and the inner
        // outline in a single shader pass (see windowChrome.js). It sits above
        // this window's client/titlebar and below higher windows; its interior
        // is masked so it never tints the content.
        this.chrome = chromeOnly ? null : new WindowChrome('frame');
        // Unified test/debug entry for this decorated window. The test shell
        // reads only this object instead of ad-hoc properties on the actor.
        const view = this;
        this.actor._debug = {
            get view() {
                return view;
            },
            get window() {
                return view.win;
            },
            get frame() {
                return view.frame;
            },
            get chrome() {
                return view.chrome;
            },
            get resizeLayer() {
                return view.resizeLayer;
            },
            get windowFullscreen() {
                return Boolean(view.frame?.windowFullscreen);
            },
        };

        // Optional actors, materialized only by the modes that need them.
        this.partitionBg = null;
        this.partitionLeft = null;
        this.partitionLine = null;
        this.partitionRight = null;
        this.titlebarBackdrop = null;
        this._titlebarBackdropHeight = 0;
        this._titlebarBackdropClip = null;
        this.titlebarBg = null;
        this._titlebarProxyVisible = false;
        this._titlebarProxyWidth = 0;
        this._titlebarProxyHeight = 0;
        this.proxyTitleText = false;
        this.proxyButtons = false;
        this._titleLayoutRefreshId = 0;
        this.sampleSource = null;
        this.sampledFillActive = false;
        this.capsuleLayer = null;
        this.titlePill = null;
        this.controlsPill = null;
        this.appLabel = null;
        this.capsuleText = null;
        this.dragDots = null;
        this.dots = [];
        this.resizeLayer = null;
        this.resizeHandles = null;

        // The title label exists even on a dormant frame so the test/debug
        // entry can still report the window title without building the tree.
        this.titlebar = null;
        this.startBox = null;
        this.dragBox = null;
        this.endBox = null;
        this.icon = null;
        this.buttons = null;
        this.controls = null;
        this.minimizeButton = null;
        this.maximizeButton = null;
        this.closeButton = null;

        this.title = new St.Label({
            text: titleText,
            style_class: 'ssd-frame-title',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this.title.visible = false;
        this._watchTitleLayout(this.title);
        this.actor.add_child(this.title);

        if (!dormant)
            this.build();
    }

    _watchTitleLayout(actor) {
        if (!actor)
            return;
        for (const signal of ['notify::allocation', 'notify::x',
            'notify::y', 'notify::width', 'notify::height',
            'notify::visible']) {
            try {
                actor.connect(signal, () => {
                    if (!this._destroyed)
                        this.frame?.appearance?.applyTitlebar();
                });
            } catch (_e) {
                // older Clutter without notify::allocation
            }
        }
    }

    /** Re-sample button geometry after the next stage allocation. */
    scheduleTitleLayoutRefresh() {
        if (this._titleLayoutRefreshId || this._destroyed)
            return;
        const stage = global.stage;
        const id = stage.connect('after-update', () => {
            if (this._titleLayoutRefreshId === id)
                this._titleLayoutRefreshId = 0;
            try {
                stage.disconnect(id);
            } catch (_e) {
                // already disconnected
            }
            if (!this._destroyed)
                this.frame?.appearance?.applyTitlebar();
        });
        this._titleLayoutRefreshId = id;
    }

    /** Build the normal titlebar/control tree. Idempotent. */
    build() {
        if (this._built || this._destroyed)
            return;
        const options = this._options;
        const compactMode = Boolean(options.compactMode);
        const sideTiled = Boolean(options.sideTiled);

        if (compactMode && !this.chromeOnly)
            this.actor.add_style_class_name('ssd-frame-border');

        if (this.title.get_parent())
            this.title.get_parent().remove_child(this.title);

        this.titlebar = new St.BoxLayout(boxLayout({
            style_class: 'ssd-frame-titlebar',
            reactive: true,
            x_expand: true,
            visible: !compactMode && !sideTiled,
        }));
        this._watchTitleLayout(this.titlebar);
        this.actor.add_child(this.titlebar);

        // The decoration layout splits the bar into a start side, the title
        // and an end side. St.BoxLayout mirrors the sides with the text
        // direction, so the layout string keeps GTK's start/end meaning.
        this.startBox = new St.BoxLayout(boxLayout({
            style_class: 'ssd-frame-start',
            reactive: true,
            x_expand: false,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this.dragBox = new St.BoxLayout(boxLayout({
            style_class: 'ssd-frame-drag',
            reactive: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        }));
        this.endBox = new St.BoxLayout(boxLayout({
            style_class: 'ssd-frame-end',
            reactive: true,
            x_expand: false,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this.titlebar.add_child(this.startBox);
        this.titlebar.add_child(this.dragBox);
        this.titlebar.add_child(this.endBox);
        this._watchTitleLayout(this.dragBox);

        this.icon = makeIcon(options.win);
        this.icon.visible = Boolean(options.showIcon);
        this.title.visible = Boolean(options.showTitle);
        this.dragBox.add_child(this.title);

        // Mutter decides which controls a window may use. Dialogs and
        // transient children never minimize or maximize, and a non-resizable
        // window has no maximize button; libadwaita hides them the same way.
        this.minimizeButton = options.controls.minimize
            ? makeButton('window-minimize-symbolic', 'ssd-frame-minimize',
                options.onMinimize, 'Minimize')
            : null;
        this.maximizeButton = options.controls.maximize
            ? makeButton(options.maximizeIcon, 'ssd-frame-maximize',
                options.onMaximize, 'Maximize')
            : null;
        this.closeButton = options.controls.close
            ? makeButton('window-close-symbolic', 'ssd-frame-close',
                options.onClose, 'Close')
            : null;
        this.buttons = new Map();
        for (const [name, button] of [['minimize', this.minimizeButton],
            ['maximize', this.maximizeButton], ['close', this.closeButton]]) {
            if (!button)
                continue;
            this.buttons.set(name, button);
            this._watchTitleLayout(button);
            const refresh = () => {
                if (this._destroyed)
                    return;
                this.frame?.appearance?.applyTitlebar();
                this.scheduleTitleLayoutRefresh();
            };
            button.connect('notify::hover', refresh);
            button.connect('button-press-event', () => {
                refresh();
                return 0;
            });
            button.connect('button-release-event', () => {
                refresh();
                return 0;
            });
        }
        this.controls = this.endBox;
        this._built = true;
        this._attachSurface(this.titlebar);
    }

    /** Attach the shared GPU surface effect to an actor once. */
    _attachSurface(actor, state = null) {
        if (!actor || this._destroyed)
            return null;
        let effect = actor._surfaceEffect;
        if (!effect) {
            effect = new SurfaceEffect();
            try {
                actor.add_effect(effect);
            } catch (_e) {
                return null;
            }
            actor._surfaceEffect = effect;
        }
        effect.setSampleSource?.(this.sampleSource);
        if (state)
            effect.setSurface(state);
        return effect;
    }

    /** Share the client's GPU top-band sample with every titlebar surface. */
    setSampleSource(source) {
        this.sampleSource = source ?? null;
        for (const actor of [this.titlebar, this.titlebarBackdrop,
            this.titlePill, this.controlsPill])
            actor?._surfaceEffect?.setSampleSource?.(this.sampleSource);
    }

    /** Repaint GPU-filled titlebar surfaces after a new average is captured. */
    queueSampleRepaint() {
        for (const actor of [this.titlebar, this.titlebarBackdrop,
            this.titlePill, this.controlsPill]) {
            if (!actor?.visible ||
                !actor._surfaceEffect ||
                !(actor._surfaceState?.sampledFill > 0))
                continue;
            actor._surfaceEffect.queue_repaint?.();
        }
    }

    /** Update an actor's GPU-painted surface state (no St CSS write). */
    setSurface(actor, state) {
        if (!actor || !state)
            return null;
        actor._surfaceState = state;
        const effect = this._attachSurface(actor);
        effect?.setSurface(state);
        return effect;
    }

    /** Remove a Shell surface effect when the proxy owns that layer. */
    clearSurface(actor) {
        if (!actor)
            return;
        actor._surfaceState = null;
        const effect = actor._surfaceEffect;
        if (!effect)
            return;
        try {
            actor.remove_effect(effect);
        } catch (_e) {
            // actor is being disposed
        }
        actor._surfaceEffect = null;
    }

    ensureTitlebarBg() {
        if (this.titlebarBg || this._destroyed)
            return this.titlebarBg;
        const bg = new St.Widget({
            style_class: 'ssd-frame-titlebar-bg',
            reactive: false,
            visible: false,
        });
        bg.set_style('background-color: transparent; border: 0; ' +
            'box-shadow: none; border-radius: 0;');
        this.actor.insert_child_at_index(bg, 0);
        this.titlebarBg = bg;
        return bg;
    }

    setTitlebarTexture(bytes, width, height) {
        if (!bytes) {
            if (this.titlebarBg) {
                this.titlebarBg.set_content(null);
                this.titlebarBg.visible = false;
            }
            return false;
        }
        const bg = this.ensureTitlebarBg();
        if (!bg)
            return false;
        if (width <= 0 || height <= 0 || bytes.length < width * height * 4)
            return false;
        const context = getCoglContext(bg);
        if (!context)
            return false;
        const pixels = bytes instanceof Uint8Array
            ? bytes.subarray(0, width * height * 4)
            : new Uint8Array(bytes, 0, width * height * 4);
        const texture = Cogl.Texture2D.new_from_data(context, width, height,
            Cogl.PixelFormat.RGBA_8888, width * 4, pixels);
        bg.set_content(Clutter.TextureContent.new_from_texture(texture, null));
        if (this._titlebarProxyWidth > 0 && this._titlebarProxyHeight > 0)
            this.layoutTitlebarProxy(this._titlebarProxyWidth,
                this._titlebarProxyHeight);
        return true;
    }

    setTitlebarProxyVisible(visible) {
        this._titlebarProxyVisible = Boolean(visible);
        if (this.titlebarBg)
            this.titlebarBg.visible = this._titlebarProxyVisible &&
                Boolean(this.titlebar?.visible ?? true) &&
                Boolean(this.titlebarBg.get_content?.());
    }

    layoutTitlebarProxy(width, height) {
        const proxyWidth = Math.max(1, Math.round(width));
        const proxyHeight = Math.max(1, Math.round(height));
        this._titlebarProxyWidth = proxyWidth;
        this._titlebarProxyHeight = proxyHeight;
        const bg = this.titlebarBg;
        if (!bg)
            return;
        bg.set_position(0, 0);
        bg.set_size(proxyWidth, proxyHeight);
        bg.visible = this._titlebarProxyVisible &&
            Boolean(this.titlebar?.visible ?? true) &&
            Boolean(bg.get_content?.());
    }

    /**
     * The sampled sidebar partition bands, built only when sampled colours
     * actually provide a partition. Inserted below the titlebar.
     */
    ensurePartition() {
        if (this.partitionBg || this._destroyed)
            return this.partitionBg;
        const bg = new St.Widget({
            style_class: 'ssd-frame-partition',
            reactive: false,
            visible: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        this.partitionLeft = new St.Widget({
            style_class: 'ssd-frame-partition-left',
            reactive: false,
        });
        this.partitionLine = new St.Widget({
            style_class: 'ssd-frame-partition-border',
            reactive: false,
        });
        this.partitionRight = new St.Widget({
            style_class: 'ssd-frame-partition-right',
            reactive: false,
        });
        this._attachSurface(this.partitionLeft);
        this._attachSurface(this.partitionLine);
        this._attachSurface(this.partitionRight);
        bg.add_child(this.partitionLeft);
        bg.add_child(this.partitionLine);
        bg.add_child(this.partitionRight);
        try {
            this.actor.insert_child_at_index(bg, 0);
        } catch (_e) {
            this.actor.add_child(bg);
        }
        this.partitionBg = bg;
        return bg;
    }

    /**
     * Full-radius titlebar background for a short strip whose CSS
     * border-radius would clamp to the strip height. The actor is taller
     * than the strip and clipped to it, so its rounded corner keeps the
     * window radius while the rest stays hidden behind the content.
     */
    ensureTitlebarBackdrop() {
        if (this.titlebarBackdrop || this._destroyed)
            return this.titlebarBackdrop;
        if (!this.actor)
            return null;
        const backdrop = new St.Widget({
            style_class: 'ssd-frame-titlebar-backdrop',
            reactive: false,
            visible: false,
        });
        backdrop.set_style('background-color: transparent; ' +
            'border-radius: 0; box-shadow: none;');
        this._attachSurface(backdrop);
        if (this.titlebar)
            this.actor.insert_child_below(backdrop, this.titlebar);
        else
            this.actor.add_child(backdrop);
        this.titlebarBackdrop = backdrop;
        return backdrop;
    }

    setTitlebarBackdrop({visible = false, radii = null,
        height = 0, surface = null} = {}) {
        if (!visible) {
            if (this.titlebarBackdrop)
                this.titlebarBackdrop.visible = false;
            return;
        }
        const backdrop = this.ensureTitlebarBackdrop();
        if (!backdrop)
            return;
        const r0 = Math.max(0, Number(radii?.[0]) || 0);
        const r1 = Math.max(0, Number(radii?.[1]) || 0);
        if (surface)
            this.setSurface(backdrop, surface);
        const actorHeight = Math.max(1, Math.ceil(height),
            Math.ceil(r0), Math.ceil(r1));
        if (this._titlebarBackdropHeight !== actorHeight) {
            this._titlebarBackdropHeight = actorHeight;
            this._titlebarBackdropClip = null;
        }
        backdrop.visible = true;
    }

    layoutTitlebarBackdrop(width, barHeight) {
        const backdrop = this.titlebarBackdrop;
        if (!backdrop?.visible)
            return null;
        const clipHeight = Math.max(1,
            Math.min(barHeight, this._titlebarBackdropHeight));
        const result = {
            width: Math.max(1, width),
            height: Math.max(1, this._titlebarBackdropHeight),
            clipHeight,
        };
        const clip = this._titlebarBackdropClip;
        if (clip && clip[0] === width && clip[1] === clipHeight)
            return result;
        this._titlebarBackdropClip = [width, clipHeight];
        backdrop.set_position(0, 0);
        backdrop.set_size(result.width, result.height);
        backdrop.set_clip(0, 0, result.width, clipHeight);
        return result;
    }

    /**
     * Hover capsule pieces: the two floating pills, the app label and the
     * title/app stack. Built the first time a frame enters capsule mode.
     */
    ensureCapsule() {
        if (this.capsuleLayer || this._destroyed)
            return this.capsuleLayer;
        if (!this.titlebar)
            return null;
        const options = this._options;
        // Hover capsule mode splits the floating titlebar into two separate
        // pills placed against the two sides of the window: one carries the
        // icon and title, the other the window controls. A fixed-layout layer
        // positions them manually so each pill keeps its natural width.
        this.capsuleLayer = new St.Widget({
            reactive: false,
            visible: false,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
            layout_manager: new Clutter.FixedLayout(),
        });
        this.titlePill = new St.BoxLayout(boxLayout({
            style_class: 'ssd-frame-pill ssd-frame-pill-title ' +
                'ssd-frame-floating',
            reactive: true,
            visible: false,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
        }));
        this.controlsPill = new St.BoxLayout(boxLayout({
            style_class: 'ssd-frame-pill ssd-frame-pill-controls ' +
                'ssd-frame-floating',
            reactive: true,
            visible: false,
            y_align: Clutter.ActorAlign.FILL,
        }));
        this._attachSurface(this.titlePill);
        this._attachSurface(this.controlsPill);
        this.capsuleLayer.add_child(this.titlePill);
        this.capsuleLayer.add_child(this.controlsPill);
        this.titlebar.add_child(this.capsuleLayer);

        // Hover capsule's title pill: icon + two-line text stack (title over
        // the application name). The stack is only attached in capsule mode;
        // the title returns to dragBox in every other mode.
        this.appLabel = new St.Label({
            text: options.appName,
            style_class: 'ssd-frame-app',
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.appLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this.appLabel.visible = false;
        this.capsuleText = new St.BoxLayout(boxLayout({
            style_class: 'ssd-frame-capsule-text',
            reactive: false,
            visible: false,
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        return this.capsuleLayer;
    }

    /** Compact border drag handle: three dots inside the small pill. */
    ensureDragDots() {
        if (this.dragDots || this._destroyed)
            return this.dragDots;
        if (!this.dragBox)
            return null;
        this.dragDots = new St.BoxLayout(boxLayout({
            style_class: 'ssd-frame-dots',
            reactive: false,
            visible: false,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        for (let i = 0; i < 3; i++) {
            const dot = new St.Widget({
                style_class: 'ssd-frame-dot',
                reactive: false,
            });
            this.dragDots.add_child(dot);
            this.dots.push(dot);
        }
        this.dragBox.add_child(this.dragDots);
        return this.dragDots;
    }

    /** Build the invisible edge/corner resize handles on first active layout. */
    ensureResizeLayer(onResizePress = this._options?.onResizePress) {
        if (this.resizeLayer || this._destroyed || !this.win)
            return this.resizeLayer;
        const win = this.win;
        const layer = new St.Widget({
            reactive: false,
            visible: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        const specs = [
            ['nw', Meta.GrabOp.RESIZING_NW, 'nw-resize'],
            ['n', Meta.GrabOp.RESIZING_N, 'n-resize'],
            ['ne', Meta.GrabOp.RESIZING_NE, 'ne-resize'],
            ['w', Meta.GrabOp.RESIZING_W, 'w-resize'],
            ['e', Meta.GrabOp.RESIZING_E, 'e-resize'],
            ['sw', Meta.GrabOp.RESIZING_SW, 'sw-resize'],
            ['s', Meta.GrabOp.RESIZING_S, 's-resize'],
            ['se', Meta.GrabOp.RESIZING_SE, 'se-resize'],
        ];
        this.resizeHandles = new Map();
        for (const [kind, op, cursor] of specs) {
            const handle = new St.Widget({
                style_class: 'ssd-resize-handle',
                reactive: true,
            });
            // The handle is invisible and sits above the window, so it also
            // owns the resize cursor; without it the pointer keeps the
            // default arrow over every edge. 46-49 simulate the cursor.
            setActorCursor(handle, cursor);
            handle.connect('button-press-event', (_actor, event) => {
                if (event.get_button() !== 1)
                    return Clutter.EVENT_PROPAGATE;
                win.activate(global.get_current_time());
                onResizePress?.(op, event, handle);
                return Clutter.EVENT_STOP;
            });
            layer.add_child(handle);
            this.resizeHandles.set(kind, handle);
        }
        Main.uiGroup.add_child(layer);
        this.resizeLayer = layer;
        return layer;
    }

    /** A snap-target preview rectangle shown during a titlebar drag. */
    createSnapPreview() {
        return new St.Widget({
            style_class: 'ssd-snap-preview',
            reactive: false,
            visible: false,
        });
    }

    get destroyed() {
        return this._destroyed;
    }

    /** Remember which decoration-layout side owns an actor. */
    setDecorationSide(actor, side) {
        if (actor)
            actor.decorationSide = side ?? null;
    }

    /** The decoration-layout side recorded for a titlebar actor. */
    getDecorationSide(actor) {
        return actor?.decorationSide ?? null;
    }

    /** Stable alias for the active window-controls container. */
    get controlsBox() {
        return this.controls;
    }

    setBorderClass(enabled) {
        if (!this.actor)
            return;
        if (enabled)
            this.actor.add_style_class_name('ssd-frame-border');
        else
            this.actor.remove_style_class_name('ssd-frame-border');
    }

    setOverlayClass(enabled) {
        if (!this.titlebar)
            return;
        if (enabled)
            this.titlebar.add_style_class_name('ssd-frame-overlay');
        else
            this.titlebar.remove_style_class_name('ssd-frame-overlay');
    }

    /** Mark one of the control boxes/pills as the primary controls cluster. */
    setControlsClass(primary) {
        for (const box of [this.startBox, this.endBox, this.controlsPill]) {
            if (box)
                box.remove_style_class_name('ssd-frame-controls');
        }
        if (primary)
            primary.add_style_class_name('ssd-frame-controls');
    }

    /** Keep the three drag dots round and evenly spaced at the monitor scale. */
    sizeDragDots(scale) {
        if (!this.dragDots)
            return;
        const size = Math.max(2, Math.round(DOT_SIZE * scale));
        for (const dot of this.dots)
            dot.set_size(size, size);
        this.dragDots.set_style(`spacing: ${DOT_GAP}px;`);
    }

    destroyResizeLayer() {
        if (this.resizeLayer) {
            this.resizeLayer.destroy();
            this.resizeLayer = null;
        }
        this.resizeHandles = null;
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        if (this._titleLayoutRefreshId) {
            try {
                global.stage.disconnect(this._titleLayoutRefreshId);
            } catch (_e) {
                // already disconnected
            }
            this._titleLayoutRefreshId = 0;
        }
        this.destroyResizeLayer();
        this.chrome?.destroy();
        this.chrome = null;
        if (this.actor) {
            damageActor(this.actor);
            this.actor._debug = null;
            this.actor.destroy();
        }
        this.actor = null;
        this.win = null;
        this.clientActor = null;
        this.frame = null;
        this._options = null;
        this._built = false;
        this.titlebar = null;
        this.startBox = null;
        this.dragBox = null;
        this.endBox = null;
        this.capsuleLayer = null;
        this.titlePill = null;
        this.controlsPill = null;
        this.capsuleText = null;
        this.appLabel = null;
        this.title = null;
        this.icon = null;
        this.dragDots = null;
        this.dots = [];
        this.minimizeButton = null;
        this.maximizeButton = null;
        this.closeButton = null;
        this.buttons = null;
        this.controls = null;
        this.partitionBg = null;
        this.partitionLeft = null;
        this.partitionLine = null;
        this.partitionRight = null;
        this.titlebarBackdrop = null;
        this._titlebarBackdropHeight = 0;
        this._titlebarBackdropClip = null;
    }
}
