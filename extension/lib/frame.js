// The frame of one tagged window.
//
// Model A: the client keeps its content, and the frame reserves a titlebar
// strip above it. The window is moved down once by the titlebar height and the
// frame actor fills the strip plus the content rectangle (the content part is
// hidden behind the client's own actor, which sits directly above the frame).

import {debugLog} from './log.js';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {ColorSampler} from './behavior/colorSampler.js';
import {DragController} from './behavior/dragController.js';
import {HoverController} from './behavior/hoverController.js';
import {ResizeController} from './behavior/resizeController.js';
import {CloneSourceGroup} from './cloneSource.js';
import {DEFAULT_CORNER_RADIUS, DEFAULT_TITLEBAR_HEIGHT}
    from './core/defaults.js';
import {computeFrameDecision, isQuarterTiledRect, normalizeChromeMode}
    from './core/geometry.js';
import {getMode} from './core/modeRegistry.js';
import {RoundedContentEffect} from './sharpContentEffect.js';
import {parseDecorationLayout} from './decorations.js';
import {mergeChromeStyles} from './style/userStyle.js';
import {FrameView} from './view/frameView.js';
import {Stylist} from './view/stylist.js';
import {WindowControl} from './windowControl.js';

// One stage pixel of overlap into the content column, so a fractional
// scale/allocation rounding seam cannot leave a 1 px desktop gap between the
// titlebar and the client below it.
const TITLEBAR_OVERLAP = 1;

const CORNER_RADIUS = DEFAULT_CORNER_RADIUS;
const BORDER_WIDTH = 1;

// "Fullscreen to Window": a fullscreen toplevel keeps the window size it had
// before, so the client's fullscreen content fills that window instead of the
// monitor. The rect is clamped to the work area and never smaller than this.
const WINDOW_FULLSCREEN_MIN_WIDTH = 200;
const WINDOW_FULLSCREEN_MIN_HEIGHT = 120;
const WINDOW_FULLSCREEN_SHARE = 0.7;
const WINDOW_FULLSCREEN_RESTORE_MS = 80;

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
                debugLog(`[window-tweaks] top-resize ` +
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
            debugLog(`[window-tweaks] top-resize ` +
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
        this._destroyed = false;
        this._closing = false;
        this._overlay = false;
        this._visible = false;
        this._overviewActive = false;
        // One synchronous sync/layout round reuses its window rect, buffer
        // rect, monitor scale, work area and FrameDecision instead of
        // querying Mutter and recomputing the decision for every helper.
        this._geometryCache = null;
        // Spatial decision and frame rectangle last produced by a layout or
        // state pass. Pointer ticks read these instead of recomputing the
        // decision or asking Mutter for the rect on every 50 ms poll.
        this._cachedDecision = null;
        this._layoutRect = null;
        this._layoutSignature = null;
        this._syncSignature = null;
        this._styleVersion = 0;
        this._themeVersion = 0;
        this._colorVersion = 0;
        this._themeStyleDirty = false;
        // A CSD window has its own chrome; the extension only draws a
        // hover capsule while "fullscreen to window" mode is on. The frame is
        // created dormant (no actors shown, no content effect) and becomes
        // active with the mode.
        this._chromeOnly = Boolean(options.csdChrome);
        this._chromeActive = !this._chromeOnly;
        this._dormantView = this._chromeOnly && !this._chromeActive;
        this._barHandlersConnected = false;
        this._directionLogged = false;
        this._directionUpdateId = 0;
        this._onModeChanged = options.onModeChanged ?? null;
        this._chromeMode = this._chromeOnly
            ? 'hover-transparent'
            : normalizeChromeMode(options.chromeMode);
        this._modeCtx = this._createModeContext();
        this._mode = getMode(this._chromeMode).create(this._modeCtx);
        this._baseHeight = options.height ?? DEFAULT_TITLEBAR_HEIGHT;
        this._scale = this._monitorScale();
        this.height = Math.round(this._logicalBarHeight() * this._scale);
        this._settingsRadius = options.radius ?? CORNER_RADIUS;
        this._showIcon = options.showIcon ?? true;
        this._showTitle = options.showTitle ?? true;
        this._radius = this._settingsRadius;
        this._radii = [this._settingsRadius, this._settingsRadius,
            this._settingsRadius, this._settingsRadius];
        this._userStyle = null;
        this._baseStyle = options.baseStyle ?? null;
        this._themeStyle = mergeChromeStyles(this._baseStyle, null);
        this._decorationLayout = options.layout ?? '';
        this._systemStyle = options.systemStyle ?? null;
        this._shadow = null;
        this._backdropShadow = null;
        this._contrastShadow = null;
        this._contrastBackdropShadow = null;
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
        this._restoreId = 0;
        this._square = this._squareState();
        this._accent = options.accent ?? '#3584e4';
        this._autoColors = !this._chromeOnly &&
            (options.autoColors ?? false);
        this._contentColors = null;
        this._sampler = new ColorSampler({
            win,
            clientActor: actor,
            active: this._autoColors,
            suspendEffects: () => [this._effect],
            isVisible: () => Boolean(this._view?.actor?.visible),
            isClosing: () => this._closing,
            onPalette: (palette, changed) => {
                if (changed)
                    this._colorVersion++;
                this._contentColors = palette;
                if (!changed || this._destroyed)
                    return;
                this._applyTitlebarStyle();
                this._applyFrameStyle();
            },
        });
        this._inLayout = false;
        this._layoutPending = false;
        this._lastLayout = null;
        this._lastLayoutFrame = null;
        // The frame, its shadow host and its rim follow the client actor's
        // allocation, not only the Meta.Window rectangle: the two can differ
        // for one frame while the compositor moves a dragged window.
        this._follow = [];
        this._overviewCloneGroup = null;
        this._isDialog = win.get_window_type() !== Meta.WindowType.NORMAL ||
            Boolean(win.get_transient_for?.());

        this._hoverController = new HoverController({
            win,
            getView: () => this._view,
            getMode: () => this._mode,
            getModeCtx: () => this._modeCtx,
            getRect: () => this._cachedFrameRect(),
            isDestroyed: () => this._destroyed,
            isClosing: () => this._closing,
            isDragging: () => Boolean(this._dragController?.dragging),
            isHoverPollMode: () => this._currentDecision().hoverPollMode,
            isTitlebarOverlayActive: () =>
                this._currentDecision().titlebarOverlayActive,
            isTitlebarHidden: () => this._currentDecision().titlebarHidden,
            getScale: () => this._scale,
            animationsEnabled: () => this._animationsEnabled(),
            relayout: force => {
                if (this._destroyed)
                    return;
                if (force)
                    this._lastLayout = null;
                this._layout();
            },
            restack: () => {
                if (!this._destroyed)
                    this.restack();
            },
        });
        this._dragController = new DragController({
            win,
            getView: () => this._view,
            isDestroyed: () => this._destroyed,
            isWindowFullActive: () => this._windowFullActive(),
            isCompactMode: () => this._compactMode(),
            isOverlay: () => this._overlay,
            isTitlebarOverlayActive: () => this._titlebarOverlayActive(),
            isQuarterTiled: () => this._decision(true).quarterTiled,
            getRestoreRect: () => this._constrainWindowRect(),
            getScale: () => this._scale,
            getHeight: () => this.height,
            monitorAt: (x, y) => this._monitorAt(x, y),
            monitor: () => this._monitor(),
            workArea: monitor => this._workArea(monitor),
            moveFrame: (x, y) => this._moveFrame(x, y),
            resizeFrame: (x, y, width, height) =>
                this._resizeFrame(x, y, width, height),
            markReserved: () => {
                this.reserved = true;
            },
            applyPreviewAccent: () => this._applyAccent(),
        });
        this._resizeController = new ResizeController({
            win,
            getView: () => this._view,
            isDestroyed: () => this._destroyed,
            isWindowFullActive: () => this._windowFullActive(),
            getWindowRect: () => this._windowRect,
            getScale: () => this._scale,
            isCompactMode: () => this._compactMode(),
            isOverlay: () => this._overlay,
            isTitlebarOverlayActive: () => this._titlebarOverlayActive(),
            getHeight: () => this.height,
            getBorderWidth: () => this._borderWidth(),
            resizeFrame: (x, y, width, height) =>
                this._resizeFrame(x, y, width, height),
            workAreaForRect: rect => this._workAreaForRect(rect),
            getMinSize: () => ({
                width: Math.round(WINDOW_FULLSCREEN_MIN_WIDTH * this._scale),
                height: Math.round(WINDOW_FULLSCREEN_MIN_HEIGHT * this._scale),
            }),
        });

        this._view = new FrameView({
            win,
            clientActor: actor,
            frame: this,
            chromeOnly: this._chromeOnly,
            showIcon: this._showIcon,
            showTitle: this._showTitle,
            compactMode: this._compactMode(),
            sideTiled: this._sideTiled(),
            titleText: this._title(),
            appName: this._appName(),
            controls: this._controlOptions(),
            maximizeIcon: this._maximizeIcon(),
            onMinimize: () => this.win.minimize(),
            onMaximize: () => this._dragController.toggleMaximize(),
            onClose: () => this.win.delete(global.get_current_time()),
            onResizePress: (op, event, handle) => {
                this._resizeController.onResizePress(op, event, handle);
            },
            dormant: this._dormantView,
        });
        this._stylist = new Stylist();
        // Glue the frame and chrome to the client actor's painted position. A
        // BindConstraint is resolved in the same allocation pass as the actor
        // it follows, so a window moved by the compositor during a grab cannot
        // paint its chrome one frame behind its content.
        this._bindFollow(this._view.actor);
        if (this._view.chrome)
            this._bindFollow(this._view.chrome.actor);

        // A CSD window keeps its own rounding shader; its mode frame only
        // provides the hover capsule, the drag and the resize strips.
        this._effect = null;
        this._effectAttached = false;
        if (!this._chromeOnly)
            this._effect = new RoundedContentEffect();

        this._titlebarWidth = 0;
        if (!this._dormantView) {
            this._applyControlLayout();
            this._mode.build(this._modeCtx);
            this._connectBarHandlers();
        }

        win.connectObject(
            'position-changed', () => this._layout(),
            'size-changed', () => this._layout(),
            'notify::title', () => {
                this._view.title.set_text(this._title());
                this._layoutSignature = null;
                this._layout();
            },
            'notify::appears-focused', () => {
                this._syncFocus();
                this.sync();
            },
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
                    this._sampler?.onWindowDamaged();
            });
        } catch (_e) {
            this._damagedId = 0;
        }
        global.window_group.add_child(this._view.actor);
        if (this._view.chrome)
            global.window_group.add_child(this._view.chrome.actor);
        this.applyTheme();

        if (!this._dormantView) {
            this._reserve();
            this._layout();
            this._syncFocus();
            this.sync();
            if (this._chromeActive && this._hoverPollMode() &&
                this._view?.actor?.visible)
                this._hoverController.start();
            if (this._autoColors)
                this._sampler.scheduleSample();
        } else {
            // Dormant frames still remember the normal rect they would
            // restore to if "Fullscreen to Window" is turned on later.
            this._layout();
        }

        debugLog(`[window-tweaks] ${this._chromeOnly ? 'csd frame' : 'decorate'} ` +
            `${win.get_id()} ` +
            `"${this._title()}" tag=${win.get_tag?.() ?? TAG_SSD} ` +
            `dialog=${this._isDialog} ` +
            `chrome=${this._chromeMode} scale=${this._scale} bar=${this.height}`);
    }

    /** Connect titlebar press handlers once the view tree exists. */
    _connectBarHandlers() {
        if (this._barHandlersConnected || !this._view)
            return;
        this._barHandlersConnected = true;
        for (const actor of [this._view.startBox, this._view.dragBox,
            this._view.endBox, this._view.titlePill,
            this._view.controlsPill, this._view.titlebar]) {
            if (actor) {
                actor.connect('button-press-event',
                    (_actor, event) => this._dragController.onBarPress(event));
            }
        }
    }

    /**
     * Build the full CSD mode tree when "Fullscreen to Window" first turns
     * on. A dormant CSD frame only owns its root actor and title label.
     */
    _activateChromeView() {
        if (!this._dormantView || !this._view)
            return;
        this._dormantView = false;
        this._view.build();
        this._connectBarHandlers();
        this._titlebarWidth = 0;
        this._applyControlLayout();
        this._mode?.build(this._modeCtx);
        this._stylist?.invalidateTitlebar();
        this._stylist?.invalidateShadow();
        this._layoutSignature = null;
        this._syncSignature = null;
        this._lastLayout = null;
        this._layoutRect = null;
        this._cachedDecision = null;
        this._applyTitlebarStyle();
        this._applyFrameStyle();
        this._syncFocus();
    }

    /**
     * The titlebar mirrors with Clutter's text direction. Log the allocated
     * sides once the stage has allocated the frame, so a test can check that
     * the controls moved to the left in RTL. This is event driven: no timer
     * wakes the Shell while a window is idle.
     */
    _scheduleDirectionLog() {
        if (this._directionLogged || this._directionUpdateId)
            return;
        this._directionUpdateId = global.stage.connect('after-update', () => {
            if (this._destroyed) {
                this._removeDirectionLog();
                return;
            }
            const view = this._view;
            if (!view?.titlebar || !view.controls)
                return;
            // after-update runs after allocation and just before painting.
            // Skip allocations that have not given the actors real geometry.
            if (view.titlebar.width <= 0 || view.controls.width <= 0 ||
                view.title.width <= 0)
                return;
            this._directionLogged = true;
            this._removeDirectionLog();
            this._logDirection();
        });
    }

    _removeDirectionLog() {
        if (!this._directionUpdateId)
            return;
        try {
            global.stage.disconnect(this._directionUpdateId);
        } catch (_e) {
            // the stage is already gone
        }
        this._directionUpdateId = 0;
    }

    /** Log the allocated titlebar direction. */
    _logDirection() {
        const view = this._view;
        if (!view?.titlebar || !view.controls)
            return;
        const rtl = view.titlebar.get_text_direction() ===
            Clutter.TextDirection.RTL;
        debugLog(`[window-tweaks] direction ${this.win.get_id()} ` +
            `${rtl ? 'rtl' : 'ltr'} controls-x=${Math.round(view.controls.x)} ` +
            `drag-x=${Math.round(view.dragBox.x)} width=${view.titlebar.width} ` +
            `start=${view.startBox.width} drag=${view.dragBox.width} ` +
            `end=${view.endBox.width} title=${view.title.width} ` +
            `title-x=${Math.round(view.title.x)} icon=${view.icon.width}`);
    }

    /**
     * The context handed to the active chrome mode. Getters keep it live so
     * a mode always reads the frame's current config, window flags and style
     * without Frame having to rebuild the context on every change.
     */
    _createModeContext() {
        const frame = this;
        return {
            get view() {
                return frame._view;
            },
            get win() {
                return frame.win;
            },
            get config() {
                return {
                    chromeMode: frame._chromeMode,
                    height: frame._baseHeight,
                    radius: frame._settingsRadius,
                    showIcon: frame._showIcon,
                    showTitle: frame._showTitle,
                    autoColors: frame._autoColors,
                };
            },
            get window() {
                const win = frame.win;
                return {
                    minimized: Boolean(win?.minimized),
                    maximized: Boolean(win?.is_maximized?.()),
                    fullscreen: Boolean(win?.is_fullscreen?.()),
                    maximizedHorizontally: Boolean(win?.maximized_horizontally),
                    maximizedVertically: Boolean(win?.maximized_vertically),
                };
            },
            get style() {
                return {
                    themeStyle: frame._themeStyle,
                    contentColors: frame._contentColors,
                    themeMode: frame._themeMode,
                    systemStyle: frame._systemStyle,
                    shadow: frame._shadow,
                    backdropShadow: frame._backdropShadow,
                    contrastShadow: frame._contrastShadow,
                    contrastBackdropShadow: frame._contrastBackdropShadow,
                };
            },
            get scale() {
                return frame._scale;
            },
            get height() {
                return frame.height;
            },
            get state() {
                return frame._geometryState();
            },
            get decision() {
                return frame._cachedDecision ?? frame._decision();
            },
            get frameRect() {
                return frame._cachedFrameRect();
            },
            get styleVersion() {
                return frame._styleVersion;
            },
            get themeVersion() {
                return frame._themeVersion;
            },
            get colorVersion() {
                return frame._colorVersion;
            },
            get destroyed() {
                return frame._destroyed;
            },
            get closing() {
                return frame._closing;
            },
            get dragging() {
                return Boolean(frame._dragController?.dragging);
            },
            get titlebarHidden() {
                return frame._titlebarHidden();
            },
            get squareState() {
                return frame._squareState();
            },
            get radii() {
                return frame._radii;
            },
            get animationsEnabled() {
                return frame._animationsEnabled();
            },
            get animationMode() {
                return Clutter.AnimationMode;
            },
            get actorAlign() {
                return Clutter.ActorAlign;
            },
            get rtl() {
                return frame._view?.titlebar?.get_text_direction?.() ===
                    Clutter.TextDirection.RTL;
            },
            get borderWidth() {
                return frame._borderWidth();
            },
            get themeScale() {
                return frame._themeScale();
            },
            createRoundedEffect() {
                return new RoundedContentEffect();
            },
            applyTitlebarStyle() {
                if (!frame._destroyed)
                    frame._applyTitlebarStyle();
            },
            relayout(force = false) {
                if (frame._destroyed)
                    return;
                if (force)
                    frame._lastLayout = null;
                frame._layout();
            },
            restack() {
                if (!frame._destroyed)
                    frame.restack();
            },
        };
    }

    /** Logical titlebar height for the active mode. */
    _logicalBarHeight(height = this._baseHeight) {
        return this._mode?.barHeight({height}) ?? height;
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
        this._invalidateDecision();
        if (this._chromeOnly && this._chromeActive !== this._windowFullscreen) {
            this._chromeActive = this._windowFullscreen;
            if (this._chromeActive)
                this._activateChromeView();
            if (this._chromeActive && this._hoverPollMode() &&
                this._view?.actor?.visible) {
                this._hoverController.start();
            } else {
                this._hoverController.closeOverlayBar(true);
                this._hoverController.stop();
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
        this._square = this._squareState();
        this._stylist.invalidateTitlebar();
        this._stylist.invalidateShadow();
        this._lastLayout = null;
        this.sync();
        this._applyTitlebarStyle();
        this._applyFrameStyle();
        this._layout();
        this.restack();
        this._onModeChanged?.();
        debugLog(`[window-tweaks] window-fullscreen ` +
            `${this.win.get_id()} ${this._windowFullscreen ? 'on' : 'off'}`);
    }

    _registerConstraint() {
        if (this._constraint || !this.win)
            return;
        this._constraint = new WindowFullscreenConstraint(this);
        try {
            this.win.add_external_constraint(this._constraint);
        } catch (e) {
            debugLog(`[window-tweaks] constraint failed: ${e}`);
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
        debugLog(`[window-tweaks] top-resize ` +
            `${this.win.get_id()} begin`);
    }

    _onGrabOpEnd() {
        this._hoverController?.invalidate();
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
        this._invalidateGeometryCache();
        this.win.move_resize_frame(true, rect.x, rect.y,
            rect.width, rect.height);
        this._invalidateGeometryCache();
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
        this._invalidateGeometryCache();
        this.win.move_frame(true, x, y);
        this._invalidateGeometryCache();
    }

    _resizeFrame(x, y, width, height) {
        if (this._windowFullActive()) {
            this._windowRect = {x, y, width, height};
            this._windowRectDirty = true;
        }
        this._invalidateGeometryCache();
        this.win.move_resize_frame(true, x, y, width, height);
        this._invalidateGeometryCache();
    }

    /**
     * Drop cached offscreen buffers and repaint after the screen unlocks.
     * The frame stays alive across the lock screen session mode, so its
     * content effect may still hold buffers from before the lock; forcing a
     * relayout recreates them with the current geometry and scale.
     */
    refreshEffects() {
        if (this._destroyed || this._closing)
            return;
        if (this._effect) {
            this._effect.reset();
            this._layoutSignature = null;
            this._lastLayout = null;
        }
        if (this._view?.chrome?.effect)
            this._view.chrome.effect.queueRepaint();
        if (!this._dormantView)
            this._layout();
    }

    /**
     * Put the icon and the controls on the sides the user's decoration layout
     * names. A control the window cannot use is dropped by the layout parser;
     * the icon takes the side opposite the controls when the layout does not
     * name an icon position, so the two common orders are icon/title/controls
     * and controls/title/icon.
     */
    _applyControlLayout() {
        const view = this._view;
        if (!view?.titlebar || !view.buttons)
            return;
        const layout = parseDecorationLayout(this._decorationLayout,
            view.buttons.keys());
        // Detach the managed children first so a mode switch can move them
        // between the normal boxes and the split capsule pills.
        for (const button of view.buttons.values()) {
            if (button.get_parent())
                button.get_parent().remove_child(button);
        }
        for (const actor of [view.icon, view.title, view.appLabel,
            view.capsuleText]) {
            if (actor?.get_parent())
                actor.get_parent().remove_child(actor);
        }

        const start = [];
        const end = [];
        const place = (token, list) => {
            if (token.type === 'control') {
                const button = view.buttons.get(token.name);
                if (button && !start.includes(button) && !end.includes(button))
                    list.push(button);
            } else if (token.type === 'icon' && view.icon &&
                !start.includes(view.icon) && !end.includes(view.icon)) {
                list.push(view.icon);
            }
        };
        for (const token of layout.start)
            place(token, start);
        for (const token of layout.end)
            place(token, end);
        for (const child of start) {
            child._decorationSide = 'start';
            view.startBox.add_child(child);
        }
        for (const child of end) {
            child._decorationSide = 'end';
            view.endBox.add_child(child);
        }

        const arranged = Boolean(this._mode.arrangeControls?.(this._modeCtx));
        if (!arranged)
            view.dragBox.add_child(view.title);

        this._setControlsBox();
        this._applyControlStyles();
        this._syncBarContent();
        this._stylist.invalidateTitlebar();
        this._lastLayout = null;
    }

    /** Show the titlebar children each chrome mode uses. */
    _syncBarContent() {
        const view = this._view;
        if (!view?.titlebar)
            return;
        view.startBox.visible = true;
        view.endBox.visible = true;
        view.dragBox.visible = true;
        if (view.capsuleLayer)
            view.capsuleLayer.visible = false;
        if (view.titlePill)
            view.titlePill.visible = false;
        if (view.controlsPill)
            view.controlsPill.visible = false;
        if (view.capsuleText)
            view.capsuleText.visible = false;
        if (view.appLabel)
            view.appLabel.visible = false;
        if (view.icon)
            view.icon.visible = this._showIcon;
        view.title.visible = this._showTitle;
        view.title.x_align = Clutter.ActorAlign.CENTER;
        if (view.appLabel)
            view.appLabel.x_align = Clutter.ActorAlign.START;
        for (const button of view.buttons?.values() ?? [])
            button.visible = true;
        if (view.dragDots)
            view.dragDots.visible = false;
        this._mode.apply(this._modeCtx);
    }

    /** The side with more buttons is the pill's anchor. */
    _setControlsBox() {
        const view = this._view;
        if (!view)
            return;
        const controlsBox = this._mode.controlsBox?.(this._modeCtx);
        if (controlsBox) {
            view.setControlsClass(controlsBox);
            view.controls = controlsBox;
            return;
        }
        const count = box => (box?.get_children?.() ?? [])
            .filter(child => child instanceof WindowControl).length;
        const startCount = count(view.startBox);
        const endCount = count(view.endBox);
        const primary = endCount > startCount ? view.endBox : view.startBox;
        view.setControlsClass(primary);
        view.controls = primary;
    }

    /** The logical side the controls cluster belongs to. */
    _controlsSide() {
        const view = this._view;
        if (!view)
            return 'end';
        const count = box => (box?.get_children?.() ?? [])
            .filter(child => child instanceof WindowControl).length;
        return count(view.startBox) > count(view.endBox) ? 'start' : 'end';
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

    /** Plain style inputs shared by the view/stylist layer. */
    _styleState(extra = {}) {
        const win = this.win;
        const decision = this._decision();
        return {
            winId: win?.get_id?.() ?? 0,
            themeMode: this._themeMode,
            systemStyle: this._systemStyle,
            focused: Boolean(win?.appears_focused),
            maximized: Boolean(win?.is_maximized?.()),
            compactMode: decision.compactMode,
            capsuleMode: decision.capsuleMode,
            floatingBar: decision.floatingBar,
            flatTitlebar: decision.flatTitlebar,
            titlebarOverlayActive: decision.titlebarOverlayActive,
            overlay: this._overlay,
            autoColors: this._autoColors,
            showIcon: this._showIcon,
            showTitle: this._showTitle,
            scale: this._scale,
            height: this.height,
            radius: this._radius,
            radii: this._radii,
            controlsSide: this._controlsSide(),
            shadow: this._shadow,
            backdropShadow: this._backdropShadow,
            contrastShadow: this._contrastShadow,
            contrastBackdropShadow: this._contrastBackdropShadow,
            titlebarWidth: this._titlebarWidth,
            titlebarOverlap: this._titlebarOverlap(),
            titlebarVisible: Boolean(this._view?.titlebar?.visible),
            ...extra,
        };
    }

    _applyTitlebarStyle() {
        if (this._destroyed || !this._view?.titlebar)
            return;
        this._stylist.applyTitlebar(this._view, this._themeStyle,
            this._contentColors, this._styleState());
    }

    _applyControlStyles() {
        if (this._destroyed || !this._view?.buttons)
            return;
        this._stylist.applyControlStyles(this._view, this._themeStyle,
            this._contentColors, this._styleState());
    }

    _applyFrameStyle() {
        if (this._destroyed || !this._view)
            return;
        this._stylist.applyFrame(this._view, this._themeStyle,
            this._contentColors, this._styleState({
                frameRadii: this._frameRadii(),
                borderWidth: this._borderWidth(),
                overlay: this._overlay,
                syncChromeFollow: () => this._syncChromeFollow(),
            }));
    }

    _layoutPartition() {
        if (!this._view?.partitionBg)
            return;
        this._stylist.layoutPartition(this._view, this._themeStyle,
            this._contentColors, this._styleState());
    }

    _applyAccent() {
        const preview = this._dragController?.preview;
        if (!preview || this._destroyed)
            return;
        this._stylist.applyAccent(preview, this._accent);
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
        this._applyUserStyleNow();
    }

    _applyUserStyleNow() {
        this._styleVersion++;
        this._themeStyle = mergeChromeStyles(this._baseStyle, this._userStyle);
        const theme = this._themeStyle;
        const radius = theme?.radius;
        this._radius = radius !== null && radius !== undefined
            ? Math.min(Math.max(radius, 0), 64)
            : this._settingsRadius;
        this._radii = (theme?.radii ?? [this._radius, this._radius,
            this._radius, this._radius])
            .map(value => Math.min(Math.max(value, 0), 64));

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

        if (!this._view?.titlebar)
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

    /**
     * Apply a stylesheet reload (base/user style, system shadow palette,
     * radius/height and accent) in one pass. Storing every input first avoids
     * the repeated style parse, stylist pass and layout that separate setter
     * calls would run on each open frame.
     */
    applyStyleUpdate({systemStyle, baseStyle, userStyle, settings = {},
        accent} = {}) {
        if (this._destroyed)
            return;
        let styleDirty = this._themeStyleDirty;
        this._themeStyleDirty = false;
        if (systemStyle !== undefined &&
            (systemStyle ?? null) !== this._systemStyle) {
            this._systemStyle = systemStyle ?? null;
            styleDirty = true;
        }
        if (baseStyle !== undefined &&
            (baseStyle ?? null) !== this._baseStyle) {
            this._baseStyle = baseStyle ?? null;
            styleDirty = true;
        }
        if (userStyle !== undefined && userStyle !== this._userStyle) {
            this._userStyle = userStyle;
            styleDirty = true;
        }
        const {height, radius, showIcon, showTitle} = settings;
        if (radius !== undefined && radius !== this._settingsRadius) {
            this._settingsRadius = radius;
            styleDirty = true;
        }
        let barContentChanged = false;
        if (showIcon !== undefined && showIcon !== this._showIcon) {
            this._showIcon = showIcon;
            barContentChanged = true;
        }
        if (showTitle !== undefined && showTitle !== this._showTitle) {
            this._showTitle = showTitle;
            barContentChanged = true;
        }
        let heightChanged = false;
        if (height !== undefined && height !== this._baseHeight) {
            const newHeight = Math.round(
                this._logicalBarHeight(height) * this._scale);
            const delta = newHeight - this.height;
            debugLog(`[window-tweaks] height ${this.win.get_id()} ` +
                `${this._baseHeight} -> ${height} delta=${delta}`);
            this._baseHeight = height;
            this.height = newHeight;
            this._invalidateDecision();
            if (this._barAbove() && delta !== 0) {
                const r = this._frameRect();
                // A drag keeps its grab point on the bar, so its baseline
                // moves with the strip as well.
                this._dragController.adjustWinY(delta);
                this._moveFrame(r.x, r.y + delta);
            }
            this._stylist.invalidateTitlebar();
            this._lastLayout = null;
            heightChanged = true;
        }
        if (barContentChanged) {
            this._syncBarContent();
            this._lastLayout = null;
        }
        if (styleDirty)
            this._applyUserStyleNow();
        else if (barContentChanged || heightChanged)
            this._layout();
        if (accent !== undefined) {
            this._accent = accent || '#3584e4';
            this._applyAccent();
        }
    }

    /** The actor tree construction and stable handles of this frame. */
    get actor() {
        return this._view?.actor ?? null;
    }

    /**
     * Read-only snapshot for the test shell. The end-to-end hook observes
     * frame state through this method and the actor's `_debug` entry instead
     * of reaching into actor fields.
     */
    debugState({partition = false} = {}) {
        const view = this._view;
        const state = {
            window: this.win,
            frame: this,
            view,
            chrome: view?.chrome ?? null,
            resizeLayer: view?.resizeLayer ?? null,
            windowFullscreen: this._windowFullscreen,
            destroyed: this._destroyed,
            clientActor: this.clientActor,
            height: this.height,
            borderWidth: this._borderWidth(),
            compactMode: this._compactMode(),
            titlebarOverlayActive: this._titlebarOverlayActive(),
            overlay: this._overlay,
            titlebarOverlap: this._titlebarOverlap(),
        };
        if (partition && view?.partitionBg) {
            state.partition = {
                bg: view.partitionBg,
                left: view.partitionLeft,
                line: view.partitionLine,
                right: view.partitionRight,
                data: this._stylist
                    ? this._stylist.partitionData(this._themeStyle,
                        this._contentColors, this._styleState())
                    : null,
            };
        }
        return state;
    }

    /** The user's `button-layout`; re-place the controls when it changes. */
    setLayout(layout) {
        if (this._destroyed || layout === this._decorationLayout)
            return;
        this._decorationLayout = layout ?? '';
        this._applyControlLayout();
        this._layout();
        this.restack();
        debugLog(`[window-tweaks] layout ${this.win.get_id()} ` +
            `"${this._decorationLayout}"`);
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

    /**
     * Plain-data snapshot for core/geometry.js. Window flags are copied so
     * the decision functions never touch Meta.Window or Shell actors.
     */
    _geometryState(extra = {}) {
        const win = this.win;
        const transition = this._mode.transitionState?.() ?? null;
        return {
            chromeMode: this._chromeMode,
            windowFullActive: this._windowFullActive(),
            slidingOpen: Boolean(transition?.slidingOpen),
            slideClosing: Boolean(transition?.slideClosing),
            overlay: this._overlay,
            square: this._square,
            height: this.height,
            scale: this._scale,
            settings: {chromeMode: this._chromeMode},
            window: {
                minimized: Boolean(win?.minimized),
                maximized: Boolean(win?.is_maximized?.()),
                fullscreen: Boolean(win?.is_fullscreen?.()),
                maximizedHorizontally: Boolean(win?.maximized_horizontally),
                maximizedVertically: Boolean(win?.maximized_vertically),
            },
            rect: null,
            workArea: null,
            ...extra,
        };
    }

    /**
     * Run one synchronous state/layout pass with a shared geometry snapshot.
     * Nested passes reuse the outer snapshot; it is dropped before returning
     * to the event loop, so no window state can leak across signals.
     */
    _withGeometryCache(fn) {
        if (this._geometryCache)
            return fn();
        this._geometryCache = {
            rect: null,
            bufferRect: null,
            monitor: undefined,
            scale: null,
            workAreas: new Map(),
            monitorAt: new Map(),
            decision: null,
        };
        try {
            return fn();
        } finally {
            this._geometryCache = null;
        }
    }

    /** The window rect moved/resized or a monitor changed. */
    _invalidateGeometryCache() {
        this._cachedDecision = null;
        const cache = this._geometryCache;
        if (!cache)
            return;
        cache.rect = null;
        cache.bufferRect = null;
        cache.monitor = undefined;
        cache.scale = null;
        cache.workAreas.clear();
        cache.monitorAt.clear();
        cache.decision = null;
    }

    /** Only a decision input (overlay, square, scale, mode) changed. */
    _invalidateDecision() {
        if (this._geometryCache)
            this._geometryCache.decision = null;
        this._cachedDecision = null;
    }

    _frameRect() {
        const cache = this._geometryCache;
        if (!cache)
            return this.win.get_frame_rect();
        if (!cache.rect)
            cache.rect = this.win.get_frame_rect();
        return cache.rect;
    }

    /**
     * The frame rectangle as of the last layout. Pointer polling uses this
     * snapshot; only a frame that has never laid out falls back to Mutter.
     */
    _cachedFrameRect() {
        if (this._layoutRect)
            return this._layoutRect;
        const cache = this._geometryCache;
        if (cache?.rect)
            return cache.rect;
        return this.win.get_frame_rect();
    }

    /** Current spatial decision without recomputing it on every pointer tick. */
    _currentDecision() {
        return this._cachedDecision ?? this._decision(true);
    }

    _bufferRect() {
        const cache = this._geometryCache;
        if (!cache)
            return this.win.get_buffer_rect();
        if (!cache.bufferRect)
            cache.bufferRect = this.win.get_buffer_rect();
        return cache.bufferRect;
    }

    /**
     * The FrameDecision for the current state. Inside a cache round the full
     * spatial decision is computed once and shared by every mode, style and
     * geometry helper (the non-spatial fields are identical). Outside a round
     * a caller that only needs spatial-independent flags keeps the old cheap
     * snapshot without touching the work area.
     */
    _decision(spatial = false) {
        const cache = this._geometryCache;
        if (cache) {
            if (!cache.decision) {
                cache.decision = computeFrameDecision(
                    this._spatialGeometryState());
                this._cachedDecision = cache.decision;
            }
            return cache.decision;
        }
        const decision = computeFrameDecision(spatial
            ? this._spatialGeometryState()
            : this._geometryState());
        if (spatial)
            this._cachedDecision = decision;
        return decision;
    }

    _spatialGeometryState(extra = {}) {
        return this._geometryState({
            rect: this._frameRect(),
            workArea: this._workArea(),
            ...extra,
        });
    }

    /**
     * A titlebar flush with the monitor edge: an overlay strip at the work-area
     * top, or a square maximized/fullscreen window. The sliding bar keeps its
     * rounded corners over the content, and the capsule pill is always round.
     */
    _flatTitlebar() {
        return this._decision().flatTitlebar;
    }

    /**
     * A maximized, fullscreen or natively tiled window is square in
     * libadwaita: `window.csd.maximized` and the `.tiled-*` classes drop the
     * radius. Mutter reports edge tiling through the half-maximized flags.
     * A window in "fullscreen to window" mode is not square: its content
     * still fills a normal window and keeps the rounded corners.
     */
    _squareState() {
        return this._decision(true).square;
    }

    /**
     * A window tiled to the left or right half. Mutter reports the split
     * through the horizontal maximize flag alone; the tile fills the
     * work-area height next to its neighbour, so the frame draws no titlebar
     * over it. A top/bottom split keeps the vertical flag and its bar.
     */
    _sideTiled() {
        return this._decision().sideTiled;
    }

    /**
     * Maximized, native tiled and edge-snapped windows own their rect and
     * draw no titlebar: the content fills the work area, so the bar must not
     * cover the app's own header or top rows. The work-area top test also
     * catches our own snap, which sizes the client directly instead of
     * setting Mutter's tile flags.
     */
    _titlebarHidden() {
        return this._decision(true).titlebarHidden;
    }

    /**
     * A window flush with the work-area bottom sits on the screen edge like a
     * tiled one, so its bottom corners are square even when the frame snapped
     * it there with move_resize_frame instead of Mutter's tile state.
     */
    _flushBottom() {
        return this._decision(true).flushBottom;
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
        return this._decision().barAbove;
    }

    /**
     * Whether the titlebar floats transparently over the full client rect:
     * the hover-transparent chrome mode and the fullscreen-to-window mode
     * both use this geometry.
     */
    _titlebarOverlayActive() {
        return this._decision().titlebarOverlayActive;
    }

    /**
     * A pill that floats over the content: hover capsule mode splits the
     * titlebar into two floating pills with their own edge and radius.
     */
    _floatingBar() {
        return this._decision().floatingBar;
    }

    /**
     * Sliding and capsule chrome reserve no strip: the client keeps the rect
     * Mutter gave it and the frame follows it (with an outline) instead.
     * Compact border mode reserves a slim titlebar strip like always.
     */
    _compactMode() {
        return this._decision().compactMode;
    }

    _hoverPollMode() {
        return this._decision().hoverPollMode;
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
        const next = normalizeChromeMode(mode);
        if (next === this._chromeMode)
            return;
        // A drag or snap owning the hidden titlebar must not outlive the mode.
        this._dragController.endDrag();
        this._resizeController.endWindowResize();
        this._hoverController.closeOverlayBar(true);
        const oldHeight = this.height;
        if (this._mode) {
            this._hoverController.closeModeImmediate();
            this._mode.destroy(this._modeCtx);
        }
        this._chromeMode = next;
        this._mode = getMode(next).create(this._modeCtx);
        this._invalidateDecision();
        const view = this._view;
        const viewTitlebar = view?.titlebar;
        if (view)
            this._mode.build(this._modeCtx);
        const newHeight = Math.round(this._logicalBarHeight() * this._scale);
        const deltaHeight = newHeight - oldHeight;
        this.height = newHeight;
        this._invalidateDecision();
        this._applyControlLayout();
        const noStrip = this._compactMode() || this._titlebarOverlayActive();
        view?.setBorderClass(this._compactMode());
        if (noStrip) {
            if (viewTitlebar)
                viewTitlebar.visible = false;
            if (this.reserved && !this._overlay && !this._squareState() &&
                !this._windowFullActive() && !this.win.minimized) {
                const r = this._frameRect();
                this._moveFrame(r.x, r.y - oldHeight);
            }
            this.reserved = false;
        } else {
            if (viewTitlebar)
                viewTitlebar.visible = !this._titlebarHidden();
            if (this.reserved) {
                if (deltaHeight !== 0 && this._barAbove() &&
                    !this.win.minimized) {
                    const r = this._frameRect();
                    this._moveFrame(r.x, r.y + deltaHeight);
                }
            } else {
                this._reserve();
            }
        }
        if (viewTitlebar) {
            viewTitlebar.translation_y = 0;
            viewTitlebar.opacity = 255;
        }
        if (view?.partitionBg)
            view.partitionBg.translation_y = 0;
        this._stylist.invalidateTitlebar();
        this._applyTitlebarStyle();
        this._lastLayout = null;
        this._stylist.invalidateShadow();
        this._applyFrameStyle();
        this._layout();
        this.restack();
        this.sync();
        if (this._hoverPollMode() && this._view?.actor?.visible)
            this._hoverController.start();
        else
            this._hoverController.stop();
        debugLog(`[window-tweaks] chrome ${this.win.get_id()} ` +
            `${this._chromeMode} reserved=${this.reserved}`);
    }

    setSettings({height, radius, showIcon, showTitle, chromeMode, autoColors}) {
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
        let barContentChanged = false;
        if (showIcon !== undefined && showIcon !== this._showIcon) {
            this._showIcon = showIcon;
            barContentChanged = true;
        }
        if (showTitle !== undefined && showTitle !== this._showTitle) {
            this._showTitle = showTitle;
            barContentChanged = true;
        }
        if (barContentChanged) {
            this._syncBarContent();
            this._lastLayout = null;
            this._layout();
        }
        if (height !== undefined && height !== this._baseHeight) {
            // Reserved mode moved the client down by the old height; move it
            // by the difference so the strip stays exact.
            const newHeight = Math.round(
                this._logicalBarHeight(height) * this._scale);
            const delta = newHeight - this.height;
            debugLog(`[window-tweaks] height ${this.win.get_id()} ` +
                `${this._baseHeight} -> ${height} delta=${delta}`);
            this._baseHeight = height;
            this.height = newHeight;
            this._invalidateDecision();
            if (this._barAbove() && delta !== 0) {
                const r = this._frameRect();
                // A drag keeps its grab point on the bar, so its baseline
                // moves with the strip as well.
                this._dragController.adjustWinY(delta);
                this._moveFrame(r.x, r.y + delta);
            }
            this._stylist.invalidateTitlebar();
            this._lastLayout = null;
            this._layout();
        }
    }

    _setAutoColors(enabled) {
        if (this._destroyed || enabled === this._autoColors)
            return;
        this._autoColors = enabled;
        debugLog(`[window-tweaks] sampling ${this.win.get_id()} ` +
            `${enabled ? 'on' : 'off'}`);
        if (enabled) {
            this._reserve();
            this._stylist.invalidateTitlebar();
            this._stylist.invalidateShadow();
            this._lastLayout = null;
            this._applyTitlebarStyle();
            this._applyFrameStyle();
            this._layout();
            this.restack();
            this._sampler.enable(0);
            return;
        }
        this._sampler.disable();
        this._contentColors = null;
        this._colorVersion++;
        debugLog(`[window-tweaks] colours ${this.win.get_id()} off`);
        this._stylist.invalidateTitlebar();
        this._stylist.invalidateShadow();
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
        this._sampler.resample();
    }

    /**
     * Read the Shell's colour scheme and high-contrast classes without
     * applying styles yet, so a style reload can include them in one pass.
     */
    syncThemeMode() {
        if (this._destroyed || !this._view?.actor)
            return false;
        const settings = St.Settings.get();
        const scheme = St.SystemColorScheme;
        const dark = scheme
            ? settings.colorScheme === scheme.PREFER_DARK
            : true;
        const highContrast = Boolean(settings.highContrast);
        const mode = highContrast ? 'hc' : (dark ? 'dark' : 'light');
        this._themeVersion++;
        this._themeStyleDirty = true;
        this._stylist.applyThemeClasses(this._view, mode);
        if (this._themeMode !== mode) {
            this._themeMode = mode;
            debugLog(`[window-tweaks] theme ${this.win.get_id()} ${mode}`);
        }
        return true;
    }

    /**
     * Follow the Shell's colour scheme and high-contrast setting.
     */
    applyTheme() {
        if (!this.syncThemeMode())
            return;
        // The sampled palette is skipped in high contrast, so a theme switch
        // has to reapply the titlebar colours as well.
        this._themeStyleDirty = false;
        this._applyTitlebarStyle();
        this._applyFrameStyle();
    }

    /** Whether the frame actor paints above its client actor. */
    _frameAboveClient() {
        return this._decision().frameAboveClient;
    }

    /** Keep the frame above the client, or below it for closed compact chrome. */
    restack() {
        const view = this._view;
        const frameActor = view?.actor;
        if (this._destroyed || !frameActor)
            return;
        const parent = frameActor.get_parent();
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
        // State changes and the display's restacked signal call this; reordering
        // an already correct stack would still move the actor and queue a
        // relayout, so check the neighbours first.
        const children = parent.get_children();
        const frameIndex = children.indexOf(frameActor);
        const clientIndex = children.indexOf(actor);
        if (frameIndex < 0 || clientIndex < 0)
            return;
        if (!(above ? frameIndex === clientIndex + 1
            : frameIndex === clientIndex - 1)) {
            try {
                if (above)
                    parent.set_child_above_sibling(frameActor, actor);
                else
                    parent.set_child_below_sibling(frameActor, actor);
            } catch (_e) {
                // Window actors move between groups during overview transitions.
            }
        }
        // The chrome actor paints the shadow outside and the outline inside
        // the window edge, so it sits directly above the upper of the frame
        // and the client, and below any higher window in the stack.
        if (view.chrome) {
            const anchor = above ? frameActor : actor;
            view.chrome.restackAbove(anchor);
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._destroyOverviewCloneSource();
        this._dragController?.endDrag();
        this._resizeController?.destroy();
        this._hoverController?.destroy();
        this._sampler?.destroy();
        if (this._restoreId) {
            GLib.source_remove(this._restoreId);
            this._restoreId = 0;
        }
        this._removeDirectionLog();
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
        this._dragController?.destroy();
        this._dragController = null;
        this._mode?.destroy(this._modeCtx);
        this._mode = null;
        this._modeCtx = null;
        this._hoverController = null;
        this._resizeController = null;
        this._view?.destroyResizeLayer();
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
        this._stylist?.destroy();
        this._stylist = null;
        this._view?.destroy();
        this._view = null;
        this._sampler = null;
        this._follow = [];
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
            const r = this._frameRect();
            this._moveFrame(r.x, r.y - this.height);
            debugLog(`[window-tweaks] release ${this.win.get_id()} ` +
                `y ${r.y} -> ${r.y - this.height}`);
        }
        this.destroy();
    }

    _reserve() {
        if (this.reserved || (this._mode && !this._mode.reserveStrip) ||
            this._compactMode() || this._titlebarOverlayActive() ||
            this._windowFullActive())
            return;
        // A maximized, fullscreen or half-tiled window owns the rect Mutter
        // gave it; its chrome must not move it out of that rect.
        if (this._squareState() || this.win.minimized)
            return;
        // A tiled or top-edge window has no room above it; keep the content
        // where Mutter put it and draw the bar over the first strip instead.
        if (this._overlayMode())
            return;
        const r = this._frameRect();
        this._moveFrame(r.x, r.y + this.height);
        this.reserved = true;
        debugLog(`[window-tweaks] reserve ${this.win.get_id()} ` +
            `y ${r.y} -> ${r.y + this.height}`);
    }

    // A window keeps its old monitor number for a moment when a monitor is
    // unplugged, until Mutter moves it onto one that is left. Asking Mutter
    // for the scale or the work area of that stale index trips its own
    // assertions, so clamp it to a monitor that exists.
    _monitor() {
        const cache = this._geometryCache;
        if (cache && cache.monitor !== undefined)
            return cache.monitor;
        const count = global.display.get_n_monitors();
        let result = -1;
        if (count > 0) {
            const monitor = this.win.get_monitor();
            result = monitor >= 0 && monitor < count
                ? monitor
                : Math.min(Math.max(monitor, 0), count - 1);
        }
        if (cache)
            cache.monitor = result;
        return result;
    }

    _workArea(monitor) {
        const target = monitor === undefined ? this._monitor() : monitor;
        const count = global.display.get_n_monitors();
        if (target < 0 || count <= 0)
            return null;
        // Query the display, not the window: the window-based work area getter
        // walks the window's workspace list, which Mutter has already torn
        // down when a closing window emits its last state signals.
        const index = Math.min(target, count - 1);
        const cache = this._geometryCache;
        if (cache) {
            if (cache.workAreas.has(index))
                return cache.workAreas.get(index);
            const workspace =
                global.workspace_manager.get_active_workspace();
            const area = workspace.get_work_area_for_monitor(index);
            cache.workAreas.set(index, area);
            return area;
        }
        const workspace = global.workspace_manager.get_active_workspace();
        return workspace.get_work_area_for_monitor(index);
    }

    _monitorScale() {
        const cache = this._geometryCache;
        if (cache && cache.scale !== null)
            return cache.scale;
        const monitor = this._monitor();
        let scale = 1;
        if (monitor >= 0) {
            try {
                scale = Math.max(1,
                    global.display.get_monitor_scale(monitor));
            } catch (_e) {
                scale = 1;
            }
        }
        if (cache)
            cache.scale = scale;
        return scale;
    }

    _overlayMode() {
        return this._decision(true).overlayMode;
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
        const chrome = this._view?.chrome;
        if (!chrome || !this._lastLayoutFrame)
            return;
        const {chrome: chromeRect, buffer} = this._lastLayoutFrame;
        const pads = chrome.pads;
        const chromeX = Math.round(chromeRect.x) - pads.left;
        const chromeY = Math.round(chromeRect.y) - pads.top;
        this._followActor(chrome.actor,
            chromeX - buffer.x, chromeY - buffer.y);
    }

    /**
     * Remember the last normal rect; it is the window a later fullscreen is
     * pinned to. A dormant CSD frame still tracks it without building a view.
     */
    _rememberNormalRect(r, width = Math.max(1, r.width),
        height = Math.max(1, r.height)) {
        if (this.win.is_fullscreen() || this.win.minimized ||
            this.win.is_maximized() ||
            this.win.maximized_horizontally ||
            this.win.maximized_vertically ||
            isQuarterTiledRect(r, this._workArea()))
            return;
        this._normalRect = {x: r.x, y: r.y, width, height};
        if (this._windowFullscreen)
            this._windowRect = {...this._normalRect};
    }

    _layout() {
        if (this._destroyed)
            return;
        if (this._dormantView) {
            this._withGeometryCache(() => {
                const r = this._frameRect();
                this._rememberNormalRect(r);
            });
            return;
        }
        // Moving the client emits position-changed synchronously; without
        // this guard the nested layout would finish with the pre-move rect
        // and overwrite the corrected one.
        if (this._inLayout) {
            this._layoutPending = true;
            return;
        }
        this._inLayout = true;
        try {
            this._withGeometryCache(() => this._layoutOnce());
        } finally {
            this._inLayout = false;
        }
        if (this._layoutPending) {
            this._layoutPending = false;
            this._layout();
        }
    }

    /**
     * Every input the full layout consumes. An unchanged signature means the
     * actors, chrome, partition, resize layer, effect state and overview
     * clone source already match, so steady sync/poll passes can skip the
     * whole layout. Clearing `_lastLayout` (the historical force-relayout
     * sentinel) bypasses this check.
     */
    _layoutInputSignature({rect, width, height, buffer, decision}) {
        const area = this._workArea();
        const transition = this._mode?.transitionState?.() ?? null;
        const transitionKey = transition
            ? Object.keys(transition).sort()
                .map(name => `${name}:${transition[name] ? 1 : 0}`)
                .join(',')
            : '';
        return [
            this._chromeMode,
            this._mode?.id ?? '',
            rect.x, rect.y, width, height,
            buffer.x, buffer.y, buffer.width, buffer.height,
            this._scale,
            area ? `${area.x},${area.y},${area.width},${area.height}` : '-',
            this._monitor(),
            this._themeScale(),
            this.clientActor?.get_resource_scale?.() || 1,
            decision.borderMode, decision.sliding, decision.capsuleMode,
            decision.transparentHoverMode, decision.floatingBar,
            decision.compactMode, decision.hoverPollMode,
            decision.windowFullActive, decision.titlebarOverlayActive,
            decision.square, decision.sideTiled, decision.titlebarHidden,
            decision.flushBottom, decision.barAbove, decision.flatTitlebar,
            decision.overlayMode, decision.frameAboveClient,
            this._overlay,
            this.height,
            this._baseHeight,
            this._settingsRadius,
            this._showIcon ? 1 : 0,
            this._showTitle ? 1 : 0,
            this._decorationLayout,
            this._title(),
            this._view?.appLabel?.text ?? '',
            this._chromeOnly ? 1 : 0,
            this._chromeActive ? 1 : 0,
            this._windowFullscreen ? 1 : 0,
            this._square ? 1 : 0,
            this._borderWidth(),
            this._titlebarOverlap(),
            transitionKey,
            this._styleVersion,
            this._themeVersion,
            this._colorVersion,
            this._effect ? 1 : 0,
            this._effectAttached ? 1 : 0,
        ].join('|');
    }

    _layoutOnce() {
        const view = this._view;
        if (this._destroyed || !view || this._dormantView)
            return;
        if (!this._geometryCache)
            return this._withGeometryCache(() => this._layoutOnce());
        const r = this._frameRect();
        const width = Math.max(1, r.width);
        const height = Math.max(1, r.height);
        this._layoutRect = {x: r.x, y: r.y, width, height};

        this._rememberNormalRect(r, width, height);

        // The titlebar height is configured in logical pixels; the stage is in
        // device pixels, so a fractional monitor scale changes both the bar and
        // the reserved strip.
        const scale = this._monitorScale();
        let scaleChanged = false;
        if (scale !== this._scale) {
            scaleChanged = true;
            const oldScale = this._scale;
            this._scale = scale;
            const newHeight = Math.round(
                this._logicalBarHeight() * scale);
            const delta = newHeight - this.height;
            this.height = newHeight;
            this._invalidateDecision();
            debugLog(`[window-tweaks] scale ${this.win.get_id()} ` +
                `${oldScale} -> ${scale} bar=${this.height}`);
            if (this._barAbove()) {
                const current = this._frameRect();
                // A drag across monitors keeps the grabbed point on the bar;
                // without this the next motion would undo the strip move.
                this._dragController.adjustWinY(delta);
                this._moveFrame(current.x, current.y + delta);
            }
        }

        let decision = this._decision();
        const overlay = decision.overlayMode;
        if (!scaleChanged && this._lastLayout != null &&
            overlay === this._overlay) {
            const buffer = this._bufferRect();
            if (this._layoutInputSignature({rect: r, width, height,
                buffer, decision}) === this._layoutSignature) {
                // Steady state: keep the cheap actor followers and overview
                // mirror consistent without rebuilding the layout.
                this._syncChromeFollow();
                this._syncOverviewCloneSource();
                return;
            }
        }

        if (overlay !== this._overlay) {
            this._overlay = overlay;
            this._invalidateDecision();
            // A tiled/top-edge bar is flush with the monitor edge; modes with
            // a floating bar can override the class.
            view.setOverlayClass(this._mode.overlayClass(overlay));
            this.restack();
            this._stylist.invalidateTitlebar();
            this._applyTitlebarStyle();
            this._applyFrameStyle();
            debugLog(`[window-tweaks] mode ${this.win.get_id()} ` +
                `${overlay ? 'overlay' : 'reserved'}`);
        }

        decision = this._decision();
        // A geometry-only tiling state (quarter snap) changes through
        // position/size signals, which only re-run layout. Keep the cached
        // square state and its styles in step in the same pass instead of
        // waiting for the next full sync.
        if (Boolean(decision.square) !== this._square) {
            this._square = Boolean(decision.square);
            this._invalidateDecision();
            decision = this._decision();
            this._stylist.invalidateTitlebar();
            this._stylist.invalidateShadow();
            this._applyTitlebarStyle();
            this._applyFrameStyle();
            if (!Main.overview.visible)
                this.restack();
        }
        const titlebarHidden = decision.titlebarHidden;
        const titlebarOverlap = this._titlebarOverlap();
        const titlebarHeight = this.height + titlebarOverlap;
        const border = this._borderWidth();
        const overlayTitlebar = decision.titlebarOverlayActive;
        const geometry = this._mode.geometry({
            ...this._geometryState(),
            rect: {x: r.x, y: r.y, width, height},
            height: this.height,
            overlay,
            titlebarHidden,
            titlebarOverlayActive: overlayTitlebar,
            borderWidth: border,
        });
        const frameX = geometry.x;
        const frameY = geometry.y;
        const frameWidth = geometry.width;
        const frameHeight = geometry.height;
        // The fixed origin keeps get_x()/get_transformed_position() and the
        // CSS-visible geometry sane while a relayout is pending; the
        // BindConstraint replaces it during allocation with the position the
        // client actor is actually painted at.
        view.actor.set_position(frameX, frameY);
        view.actor.set_size(frameWidth, frameHeight);
        // The compact chrome always outlines the whole decorated client,
        // even when the frame actor itself is only the floating title strip
        // of an open sliding bar (overlay branch above).
        const chromeRect = decision.compactMode
            ? {x: r.x - border, y: r.y - border,
                width: width + 2 * border,
                height: height + 2 * border}
            : {x: frameX, y: frameY, width: frameWidth, height: frameHeight};
        // The client actor paints at its buffer rectangle; the decorated
        // origin is that rectangle plus the mode offset. Taking the offset
        // from the buffer rectangle, not from the actor's current allocation,
        // keeps it stable while a move is still queued for the next frame.
        const buffer = this._bufferRect();
        this._titlebarWidth = width;
        this._lastLayoutFrame = {x: frameX, y: frameY, buffer,
            chrome: chromeRect};
        this._followActor(view.actor, frameX - buffer.x, frameY - buffer.y);
        if (view.chrome) {
            const texelScale = this.clientActor.get_resource_scale() || 1;
            view.chrome.layout(chromeRect, {texelScale});
            this._syncChromeFollow();
        }
        const modeLaysOutTitlebar =
            typeof this._mode.layoutTitlebar === 'function';
        if (!modeLaysOutTitlebar) {
            if (overlayTitlebar) {
                // Fallback transparent overlay bar (fullscreen to window in
                // modes that do not lay out their own overlay titlebar).
                const overlayVisible = this._hoverController.layoutFallback(
                    width, this.height);
                view.titlebar.visible = !titlebarHidden && overlayVisible;
                view.titlebar.set_position(0, 0);
                view.titlebar.set_size(width, this.height);
            } else {
                view.titlebar.visible = !titlebarHidden;
                view.titlebar.set_position(0, 0);
                view.titlebar.set_size(width, titlebarHeight);
            }
        }
        this._mode.layoutTitlebar?.(this._modeCtx,
            {width, height, titlebarHidden});
        this._mode.apply(this._modeCtx);
        this._layoutPartition();
        if (!view.resizeLayer)
            view.ensureResizeLayer?.();
        this._resizeController.layout();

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
            // A zero effective radius leaves nothing for the shader to mask,
            // so disable the effect to avoid its full-window buffer. Keep it
            // attached outside the square state so the rounded-content effect
            // stays observable with its zero radii.
            const effectEnabled = !this._square &&
                radii.some(radius => radius > 0);
            const effectAttached = !this._square;
            if (effectAttached) {
                // The window actor can be larger than its frame when the client
                // still paints a CSD shadow; mask the visible frame, not the
                // shadow margins. The buffer rectangle is where the actor
                // paints, so the offset does not depend on a queued allocation.
                const actorWidth = Math.max(1, buffer.width);
                const actorHeight = Math.max(1, buffer.height);
                const offsetX = Math.round(r.x - buffer.x);
                const offsetY = Math.round(r.y - buffer.y);
                this._effect.updateWindow(actorWidth, actorHeight, offsetX,
                    offsetY, width, height, radii, texelScale);
            }
            this._effect.enabled = effectEnabled;
            if (this._effectAttached !== effectAttached) {
                // Fullscreen and square states keep the actor effect-free, so
                // Mutter has a clean client buffer for direct scanout; a
                // disabled effect that stays attached still costs the check.
                try {
                    if (effectAttached)
                        this.clientActor.add_effect(this._effect);
                    else
                        this.clientActor.remove_effect(this._effect);
                    this._effectAttached = effectAttached;
                } catch (_e) {
                    // the actor is closing
                }
                debugLog(`[window-tweaks] effect ${this.win.get_id()} ` +
                    `${effectAttached ? 'on' : 'off'}`);
            }
        }

        const key = `${this._chromeMode}:${overlay}:` +
            `${r.x},${r.y},${width}x${height}`;
        if (this._lastLayout !== key) {
            this._lastLayout = key;
            const layoutBorder = decision.compactMode ? border : 0;
            const left = this._overlay ? r.x : r.x - layoutBorder;
            const top = this._overlay
                ? r.y
                : (decision.compactMode
                    ? r.y - layoutBorder : r.y - this.height);
            const outerWidth = width + 2 * layoutBorder;
            const outerHeight = this._overlay
                ? this.height
                : (decision.compactMode ? height + 2 * layoutBorder
                    : height + this.height);
            debugLog(`[window-tweaks] layout ${this.win.get_id()} ` +
                `${this._chromeMode} ${left},${top} ` +
                `${outerWidth}x${outerHeight}`);
        }
        this._layoutSignature = this._layoutInputSignature({
            rect: r, width, height, buffer, decision: this._decision(),
        });
        this._hoverController?.invalidate();
        this._syncOverviewCloneSource();
        if (!this._directionLogged && view.titlebar)
            this._scheduleDirectionLog();
    }

    _syncFocus() {
        if (this._destroyed || !this._view || this._dormantView)
            return;
        const focused = Boolean(this.win.appears_focused);
        const opacity = this._stylist.applyFocus(this._view, this._themeStyle,
            this._contentColors, this._styleState());
        if (this._focused !== focused) {
            this._focused = focused;
            debugLog(`[window-tweaks] focus ${this.win.get_id()} ` +
                `${focused ? 'true' : 'false'} handle=${opacity}`);
            // A video behind a focused window should update the tint soon.
            if (focused && this._autoColors && this._view?.actor?.visible)
                this._sampler.scheduleSample(0);
        }
        // The headerbar background follows focused/backdrop as well.
        this._applyTitlebarStyle();
        this._applyFrameStyle();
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
        const view = this._view;
        if (view?.actor) {
            layers.push({actor: view.actor, kind: 'frame',
                above: this._frameAboveClient()});
        }
        if (view?.chrome?.actor && view.chrome.active)
            layers.push({actor: view.chrome.actor, kind: 'chrome',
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
        if (this._destroyed || !this.clientActor || !this._view?.actor)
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

    /**
     * Every input _syncState() and the layout it may run depend on. A steady
     * frame keeps the same signature, so sync() skips the whole pass instead of
     * re-reading window state, rebuilding styles or re-running a layout.
     */
    _syncInputSignature(view) {
        const win = this.win;
        const r = this._frameRect();
        const width = Math.max(1, r.width);
        const height = Math.max(1, r.height);
        const buffer = this._bufferRect();
        const decision = this._decision();
        const onScreen = Boolean(this.clientActor?.visible);
        const visible = !win.minimized &&
            (!win.is_fullscreen() || this._windowFullscreen) &&
            !Main.overview.visible && onScreen;
        const focusWindow = win === global.display.focus_window;
        return [
            this._layoutInputSignature({rect: r, width, height, buffer,
                decision}),
            this._chromeOnly ? 1 : 0,
            this._chromeActive ? 1 : 0,
            this._visible ? 1 : 0,
            visible ? 1 : 0,
            onScreen ? 1 : 0,
            Main.overview.visible ? 1 : 0,
            Main.overview.closing ? 1 : 0,
            win.minimized ? 1 : 0,
            win.is_maximized() ? 1 : 0,
            win.is_fullscreen() ? 1 : 0,
            win.maximized_horizontally ? 1 : 0,
            win.maximized_vertically ? 1 : 0,
            this._windowFullscreen ? 1 : 0,
            win.appears_focused ? 1 : 0,
            focusWindow ? 1 : 0,
            this._overlayTitlebar ? 1 : 0,
            this._square ? 1 : 0,
            this._reserved ? 1 : 0,
            this._overlay ? 1 : 0,
            view.actor?.visible ? 1 : 0,
            view.chrome?.active ? 1 : 0,
            view.resizeLayer?.visible ? 1 : 0,
            this._autoColors ? 1 : 0,
            this._showIcon ? 1 : 0,
            this._showTitle ? 1 : 0,
            this._baseHeight,
            this._settingsRadius,
            this._radii?.join(',') ?? '',
            this._decorationLayout,
            this._mode?.id ?? '',
            decision.square ? 1 : 0,
            decision.overlayMode ? 1 : 0,
            decision.titlebarOverlayActive ? 1 : 0,
            decision.titlebarHidden ? 1 : 0,
        ].join('|');
    }

    sync() {
        if (this._destroyed || this._closing)
            return;
        const view = this._view;
        if (!view)
            return;
        if (this._dormantView) {
            if (view.actor)
                view.actor.visible = false;
            view.chrome?.setVisible(false);
            if (view.resizeLayer)
                view.resizeLayer.visible = false;
            this._visible = false;
            return;
        }
        this._withGeometryCache(() => {
            const signature = this._syncInputSignature(view);
            if (signature === this._syncSignature &&
                this._lastLayout != null) {
                return;
            }
            this._syncState(view);
            this._syncSignature = this._syncInputSignature(view);
        });
    }

    _syncState(view) {
        // A CSD mode frame is dormant until its menu entry turns the mode
        // on: no actor, no effects, no geometry.
        if (this._chromeOnly && !this._chromeActive) {
            if (view.actor)
                view.actor.visible = false;
            view.chrome?.setVisible(false);
            if (view.resizeLayer)
                view.resizeLayer.visible = false;
            this._visible = false;
            this._hoverController.closeModeImmediate();
            this._hoverController.closeOverlayBar(true);
            return;
        }
        const overlayTitlebar = this._titlebarOverlayActive();
        if (overlayTitlebar !== this._overlayTitlebar) {
            this._overlayTitlebar = overlayTitlebar;
            this._hoverController.closeOverlayBar(true);
            this._hoverController.closeModeImmediate();
            this._stylist.invalidateTitlebar();
            this._stylist.invalidateShadow();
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
        const overviewVisible = Boolean(Main.overview.visible);
        const overviewActive = overviewVisible ||
            Boolean(Main.overview.closing);
        const overviewClosed = this._overviewActive && !overviewActive;
        this._overviewActive = overviewActive;
        // A maximized window keeps an overlay strip; the titlebar is never
        // moved into the top panel.
        const visible = !win.minimized &&
            (!win.is_fullscreen() || this._windowFullscreen) &&
            !overviewVisible && onScreen;
        // Hidden, minimized and workspace-offscreen windows, and the stale
        // overview buffers once the overview closes, keep only the buffer
        // still needed for display.
        if (this._effect) {
            this._effect.setBufferHold(overviewActive);
            if (!overviewActive &&
                (overviewClosed || !visible || win.minimized))
                this._effect.trimBuffers();
        }
        if (!visible) {
            this._hoverController.closeModeImmediate();
            this._hoverController.closeOverlayBar(true);
        }
        if (view.actor.visible !== visible) {
            debugLog(`[window-tweaks] state ${this.win.get_id()} ` +
                `visible=${visible} overview=${Main.overview.visible} ` +
                `actor=${onScreen} ` +
                `max=${win.is_maximized()} full=${win.is_fullscreen()} ` +
                `min=${win.minimized}`);
        }
        view.actor.visible = visible;
        view.chrome?.setVisible(visible && view.chrome.active);
        const visibilityChanged = visible !== this._visible;
        this._visible = visible;
        if (visibilityChanged && !Main.overview.visible)
            this.restack();
        if (view.maximizeButton) {
            view.maximizeButton.setFallbackIcon(this._maximizeIcon());
            view.maximizeButton.setMaximized(win.is_maximized());
            view.maximizeButton.accessible_name =
                win.is_maximized() ? 'Restore' : 'Maximize';
        }
        // Maximized, fullscreen and natively tiled windows are square, like
        // libadwaita's maximized window. The frame style follows the change.
        const square = this._squareState();
        const squareChanged = square !== this._square;
        this._square = square;
        if (squareChanged)
            this._invalidateDecision();
        if (this._titlebarHidden()) {
            this._hoverController.closeModeImmediate();
            this._hoverController.closeOverlayBar(true);
        }
        this._layout();
        // A window created maximized or in an overlay/no-strip mode has no
        // strip; once it leaves that state it must get one, or the
        // reserved titlebar would sit above Mutter's frame rect. A window
        // fullscreened into its own rect keeps the strip it already had.
        if (!this._square && !win.minimized && !this.reserved &&
            !this._titlebarOverlayActive() && !this._compactMode() &&
            !this._overlay && !this._windowFullActive()) {
            const before = this._frameRect();
            this._reserve();
            // A reserve during a drag moves the window; keep the grab
            // baseline on the moved frame so the next motion does not undo it.
            if (this._dragController.dragging) {
                const after = this._frameRect();
                this._dragController.adjustWinY(after.y - before.y);
            }
        }
        if (squareChanged) {
            if (!Main.overview.visible)
                this.restack();
            this._stylist.invalidateTitlebar();
            this._applyTitlebarStyle();
            this._stylist.invalidateShadow();
            this._applyFrameStyle();
        }
        if (view.resizeLayer) {
            // A fullscreen window normally has no chrome to resize; in
            // window-fullscreen mode the frame is a normal window again and
            // its edge strips must stay usable.
            const resizeVisible = visible &&
                win === global.display.focus_window &&
                (this._windowFullActive() ||
                    (!win.is_maximized() && !win.is_fullscreen())) &&
                !Main.overview.visible;
            view.resizeLayer.visible = resizeVisible;
        }
        if (visible)
            this._sampler.ensureSample();
        if (this._hoverPollMode() && view.actor.visible)
            this._hoverController.start();
        else
            this._hoverController.stop();
    }

    setAccent(accent) {
        this._accent = accent || '#3584e4';
        this._applyAccent();
    }

    _monitorAt(x, y) {
        const cache = this._geometryCache;
        const key = cache ? `${x},${y}` : null;
        if (cache && cache.monitorAt.has(key))
            return cache.monitorAt.get(key);
        let result = null;
        for (let i = 0; i < global.display.get_n_monitors(); i++) {
            const g = global.display.get_monitor_geometry(i);
            if (x >= g.x && x < g.x + g.width &&
                y >= g.y && y < g.y + g.height) {
                result = i;
                break;
            }
        }
        if (cache)
            cache.monitorAt.set(key, result);
        return result;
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
