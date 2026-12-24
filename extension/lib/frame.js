// The frame of one tagged window.
//
// Model A: the client keeps its content, and the frame reserves a titlebar
// strip above it. The window is moved down once by the titlebar height and the
// frame actor fills the strip plus the content rectangle (the content part is
// hidden behind the client's own actor, which sits directly above the frame).

import {debugLog} from './infra/log.js';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {ColorSampler} from './behavior/colorSampler.js';
import {readNativeWindowTag} from './compat/tags.js';
import {isWindowMaximized, supportsExternalConstraint}
    from './compat/window.js';
import {DragController} from './behavior/dragController.js';
import {FrameFollow} from './frame/follow.js';
import {HoverController} from './behavior/hoverController.js';
import {ResizeController} from './behavior/resizeController.js';
import {DEFAULT_CORNER_RADIUS, DEFAULT_TITLEBAR_HEIGHT}
    from './core/defaults.js';
import {DecorationLayers} from './frame/layers.js';
import {FrameAppearance} from './frame/appearance.js';
import {FrameBindings} from './frame/bindings.js';
import {FrameReservation} from './frame/reservation.js';
import {FrameConfiguration} from './frame/configuration.js';
import {FrameLayout} from './frame/layout.js';
import {FrameLayoutPass} from './frame/layoutPass.js';
import {FrameSyncPass} from './frame/syncPass.js';
import {FrameTitlebar} from './frame/titlebar.js';
import {createModeContext} from './frame/modeContext.js';
import {createFullscreenController, WINDOW_FULLSCREEN_MIN_HEIGHT,
    WINDOW_FULLSCREEN_MIN_WIDTH} from './frame/fullscreen.js';
import {stateKey} from './core/stateKey.js';
import {getMode, normalizeChromeMode} from './modes/registry.js';
import {DecorationSurface} from './chrome/decorationSurface.js';
import {TAG_SSD} from './core/tags.js';
import {FrameView} from './view/frameView.js';

const CORNER_RADIUS = DEFAULT_CORNER_RADIUS;
const BORDER_WIDTH = 1;
// Mutter's Wayland tile path can leave `saved_rect` unset when a window
// tiles without a pending configure, so a later unmaximize sends a 0x0
// configure and clients such as Chromium keep the tiled size. Check the
// restored size after the configure round trip and put the pre-tile size back.
const RESTORE_SIZE_DELAY_MS = 80;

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
        this._layers = new DecorationLayers(this);
        this._closing = false;
        this._overlay = false;
        // A CSD window has its own chrome; the extension only draws a
        // hover capsule while "fullscreen to window" mode is on. The frame is
        // created dormant (no actors shown, no content effect) and becomes
        // active with the mode.
        this._chromeOnly = Boolean(options.csdChrome);
        this._chromeActive = !this._chromeOnly;
        this._dormantView = this._chromeOnly && !this._chromeActive;
        this._directionLogged = false;
        this._directionUpdateId = 0;
        this._onModeChanged = options.onModeChanged ?? null;
        this._chromeMode = this._chromeOnly
            ? 'hover-transparent'
            : normalizeChromeMode(options.chromeMode);
        this._modeCtx = createModeContext(this);
        this._mode = getMode(this._chromeMode).create(this._modeCtx);
        // One synchronous sync/layout round reuses its window rect, buffer
        // rect, monitor scale, work area and FrameDecision through this cache.
        this._geometry = new FrameLayout({
            win,
            getState: extra => this._geometryState(extra),
        });
        this._follow = new FrameFollow(this);
        this._baseHeight = options.height ?? DEFAULT_TITLEBAR_HEIGHT;
        this._scale = this._geometry.monitorScale();
        this.height = Math.round(this._logicalBarHeight());
        this._showIcon = options.showIcon ?? true;
        this._showTitle = options.showTitle ?? true;
        this._decorationLayout = options.layout ?? '';
        // "Fullscreen to Window" controller owns the mode flag, pinned rect,
        // remembered normal rect, grab handlers and external constraint. The
        // capability is resolved once here: unsupported Shells get a no-op
        // controller that still tracks the geometry for fullscreen-to-window
        // restore.
        this._fullscreen = createFullscreenController(this);
        // The pre-tile/maximize size and its return transition, used to
        // repair a restore that left the client at the constrained size.
        this._normalSize = null;
        this._wasMaximizedOrTiled = this._isMaximizedOrTiledState();
        this._restoreSizeId = 0;
        // A Mutter move grab owns the window position; the reserved strip
        // must not clamp it back while the grab is dragging, or the frame
        // would fight Mutter's edge tiling.
        this._mutterMove = false;
        this._square = this._geometry.squareState();
        this._autoColors = !this._chromeOnly &&
            (options.autoColors ?? false);
        this._sampler = new ColorSampler({
            win,
            clientActor: actor,
            active: this._autoColors,
            suspendEffects: () => [this._surface?.effect ?? null],
            isVisible: () => Boolean(this._view?.actor?.visible),
            isClosing: () => this._closing,
            onPalette: (palette, changed) => {
                this._appearance?.setContentColors(palette, changed);
            },
        });
        this._isDialog = win.get_window_type() !== Meta.WindowType.NORMAL ||
            Boolean(win.get_transient_for?.());
        this._titlebar = new FrameTitlebar(this);

        this._hoverController = new HoverController({
            win,
            getView: () => this._view,
            getMode: () => this._mode,
            getModeCtx: () => this._modeCtx,
            getRect: () => this._geometry.cachedFrameRect(),
            isDestroyed: () => this._destroyed,
            isClosing: () => this._closing,
            isDragging: () => Boolean(this._dragController?.dragging),
            isHoverPollMode: () => this._geometry.currentDecision().hoverPollMode,
            isTitlebarOverlayActive: () =>
                this._geometry.currentDecision().titlebarOverlayActive,
            isTitlebarHidden: () => this._geometry.currentDecision().titlebarHidden,
            animationsEnabled: () => this._animationsEnabled(),
            relayout: force => {
                if (this._destroyed)
                    return;
                if (force)
                    this._layoutPass.invalidate();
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
            isCompactMode: () => this._geometry.compactMode(),
            isOverlay: () => this._overlay,
            isTitlebarOverlayActive: () => this._geometry.titlebarOverlayActive(),
            getScale: () => this._scale,
            getHeight: () => this.height,
            monitorAt: (x, y) => this._geometry.monitorAt(x, y),
            monitor: () => this._geometry.monitor(),
            workArea: monitor => this._geometry.workArea(monitor),
            moveFrame: (x, y) => this._moveFrame(x, y),
            markReserved: () => {
                this.reserved = true;
            },
            rememberNormalSize: () => this._rememberNormalSize(),
            keyboard: options.keyboard ?? null,
        });
        this._resizeController = new ResizeController({
            win,
            constraintSupported: supportsExternalConstraint,
            getView: () => this._view,
            isDestroyed: () => this._destroyed,
            isWindowFullActive: () => this._windowFullActive(),
            getWindowRect: () => this._fullscreen.windowRect,
            isCompactMode: () => this._geometry.compactMode(),
            isOverlay: () => this._overlay,
            isTitlebarOverlayActive: () => this._geometry.titlebarOverlayActive(),
            getHeight: () => this.height,
            getBorderWidth: () => this._appearance.borderWidth(),
            resizeFrame: (x, y, width, height) =>
                this._resizeFrame(x, y, width, height),
            resizeEdges: () => this._geometry.resizeEdges(),
            workAreaForRect: rect => this._geometry.workAreaForRect(rect),
            getMinSize: () => ({
                width: WINDOW_FULLSCREEN_MIN_WIDTH,
                height: WINDOW_FULLSCREEN_MIN_HEIGHT,
            }),
        });

        this._view = new FrameView({
            win,
            clientActor: actor,
            frame: this,
            chromeOnly: this._chromeOnly,
            showIcon: this._showIcon,
            showTitle: this._showTitle,
            compactMode: this._geometry.compactMode(),
            sideTiled: this._geometry.sideTiled(),
            titleText: this._titlebar.titleText(),
            appName: this._titlebar.appName(),
            controls: this._titlebar.controlOptions(),
            maximizeIcon: this._titlebar.maximizeIcon(),
            onMinimize: () => this.win.minimize(),
            onMaximize: () => this._dragController.toggleMaximize(),
            onClose: () => this.win.delete(global.get_current_time()),
            onResizePress: (op, event, handle) => {
                this._resizeController.onResizePress(op, event, handle);
            },
            dormant: this._dormantView,
        });
        // Glue the frame and chrome to the client actor's painted position. A
        // BindConstraint is resolved in the same allocation pass as the actor
        // it follows, so a window moved by the compositor during a grab cannot
        // paint its chrome one frame behind its content.
        this._follow.bind(this._view.actor);
        if (this._view.chrome)
            this._follow.bind(this._view.chrome.actor);

        // A CSD window keeps its own rounding shader; its mode frame only
        // provides the hover capsule, the drag and the resize strips.
        this._surface = new DecorationSurface(actor, {
            chrome: this._view.chrome,
            createEffect: !this._chromeOnly,
        });
        this._appearance = new FrameAppearance({
            win,
            isDialog: this._isDialog,
            settingsRadius: options.radius ?? CORNER_RADIUS,
            radiusOverride: Boolean(options.radiusOverride),
            baseStyle: options.baseStyle ?? null,
            systemStyle: options.systemStyle ?? null,
            getView: () => this._view,
            getSurface: () => this._surface,
            isDestroyed: () => this._destroyed,
            getContext: () => this._styleContext(),
            getFrameRadii: () => this._frameRadii(),
            getOverlay: () => this._overlay,
            requestLayout: () => this._layout(),
            syncChromeFollow: () => this.syncChromeFollow(),
        });
        this._layoutPass = new FrameLayoutPass(this);
        this._syncPass = new FrameSyncPass(this);
        this._reservation = new FrameReservation(this);
        this._bindings = new FrameBindings(this);
        this._configuration = new FrameConfiguration(this);

        this._titlebarWidth = 0;
        if (!this._dormantView) {
            this._titlebar.applyControlLayout();
            this._mode.build(this._modeCtx);
            this._titlebar.connectBarHandlers();
        }

        this._bindings.attach();
        global.window_group.add_child(this._view.actor);
        if (this._view.chrome)
            global.window_group.add_child(this._view.chrome.actor);
        this.applyTheme();

        if (!this._dormantView) {
            this._reservation.reserve();
            this._layout();
            this._syncFocus();
            this.sync();
            if (this._chromeActive && this._geometry.hoverPollMode() &&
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
            `"${this._titlebar.titleText()}" ` +
            `tag=${readNativeWindowTag(win) ?? TAG_SSD} ` +
            `dialog=${this._isDialog} ` +
            `chrome=${this._chromeMode} scale=${this._scale} bar=${this.height}`);
    }

    // -----------------------------------------------------------------------
    // Public host facade
    //
    // Frame collaborators (fullscreen controller, clone layers, mode host and
    // features) use these accessors instead of reading or mutating Frame's
    // private fields. Keeping the surface here makes the coupling explicit.

    get destroyed() {
        return this._destroyed;
    }

    get closing() {
        return this._closing;
    }

    get chromeOnly() {
        return this._chromeOnly;
    }

    get chromeActive() {
        return this._chromeActive;
    }

    get view() {
        return this._view;
    }

    get scale() {
        return this._scale;
    }

    get radii() {
        return this._appearance.radii;
    }

    get styleVersion() {
        return this._appearance.styleVersion;
    }

    get themeVersion() {
        return this._appearance.themeVersion;
    }

    get colorVersion() {
        return this._appearance.colorVersion;
    }

    getConfigSnapshot() {
        return {
            chromeMode: this._chromeMode,
            height: this._baseHeight,
            radius: this._appearance.settingsRadius,
            showIcon: this._showIcon,
            showTitle: this._showTitle,
            autoColors: this._autoColors,
        };
    }

    getStyleSnapshot() {
        return this._appearance.getStyleSnapshot();
    }

    getGeometryState(extra = {}) {
        return this._geometryState(extra);
    }

    getDecision() {
        return this._geometry.currentDecision();
    }

    getCachedFrameRect() {
        return this._geometry.cachedFrameRect();
    }

    isDragging() {
        return Boolean(this._dragController?.dragging);
    }

    isTitlebarHidden() {
        return this._geometry.titlebarHidden();
    }

    isSquareState() {
        return this._geometry.squareState();
    }

    areAnimationsEnabled() {
        return this._animationsEnabled();
    }

    getBorderWidth() {
        return this._appearance.borderWidth();
    }

    getThemeScale() {
        return this._titlebar.themeScale();
    }

    isCompactMode() {
        return this._geometry.compactMode();
    }

    isTitlebarOverlayActive() {
        return this._geometry.titlebarOverlayActive();
    }

    isOverlay() {
        return this._overlay;
    }

    isHoverPollMode() {
        return this._geometry.hoverPollMode();
    }

    isFrameAboveClient() {
        return this._geometry.frameAboveClient();
    }

    isRtl() {
        return this._view?.titlebar?.get_text_direction?.() ===
            Clutter.TextDirection.RTL;
    }

    getWorkArea() {
        return this._geometry.workArea();
    }

    getWorkAreaForRect(rect) {
        return this._geometry.workAreaForRect(rect);
    }

    invalidateDecision() {
        this._geometry.invalidateDecision();
    }

    invalidateGeometryCache() {
        this._geometry.invalidateCache();
    }

    invalidateHover() {
        this._hoverController?.invalidate();
    }

    refreshTitlebarStyle() {
        this._appearance.applyTitlebar();
    }

    relayout(force = false) {
        if (this._destroyed)
            return;
        if (force)
            this._layoutPass.invalidate();
        this._layout();
    }

    /**
     * Toggle the dormant CSD frame's chrome tree. This is the only entry point
     * allowed to mutate the chrome-only active flag.
     */
    setChromeActive(active) {
        if (!this._chromeOnly || this._chromeActive === active)
            return;
        this._chromeActive = active;
        this._geometry.invalidateDecision();
        if (active)
            this._activateChromeView();
        if (active && this._geometry.hoverPollMode() && this._view?.actor?.visible)
            this._hoverController.start();
        else {
            this._hoverController.closeOverlayBar(true);
            this._hoverController.stop();
        }
    }

    /**
     * Re-evaluate square/chrome state after a window-mode toggle and repaint in
     * one pass. Fullscreen-to-window owns the state; Frame owns the refresh.
     */
    refreshWindowMode() {
        if (this._destroyed)
            return;
        this._square = this._geometry.squareState();
        this._geometry.invalidateDecision();
        this._appearance.invalidateTitlebar();
        this._appearance.invalidateShadow();
        this._layoutPass.invalidate();
        this.sync();
        this._appearance.applyTitlebar();
        this._appearance.applyFrame();
        this._layout();
        this.restack();
        this._onModeChanged?.();
    }

    /** Repair a maximize/tile restore that left the client constrained. */
    syncTileRestore() {
        if (this._destroyed)
            return;
        const maximizedOrTiled = this._isMaximizedOrTiledState();
        if (this._wasMaximizedOrTiled && !maximizedOrTiled)
            this._scheduleSizeRestore();
        this._wasMaximizedOrTiled = maximizedOrTiled;
    }

    // -- Internal subsystem facade -----------------------------------------

    get geometry() {
        return this._geometry;
    }

    get appearance() {
        return this._appearance;
    }

    get surface() {
        return this._surface;
    }

    get layers() {
        return this._layers;
    }

    get mode() {
        return this._mode;
    }

    get modeContext() {
        return this._modeCtx;
    }

    get hoverController() {
        return this._hoverController;
    }

    get resizeController() {
        return this._resizeController;
    }

    get dragController() {
        return this._dragController;
    }

    get sampler() {
        return this._sampler;
    }

    get fullscreen() {
        return this._fullscreen;
    }

    get layoutPass() {
        return this._layoutPass;
    }

    get syncPass() {
        return this._syncPass;
    }

    get reservation() {
        return this._reservation;
    }

    get bindings() {
        return this._bindings;
    }

    get follow() {
        return this._follow;
    }

    markClosing() {
        this._closing = true;
    }

    syncFocus() {
        this._syncFocus();
    }

    get dragging() {
        return Boolean(this._dragController?.dragging);
    }

    get chromeMode() {
        return this._chromeMode;
    }

    get configuration() {
        return this._configuration;
    }

    setModeState(chromeMode, mode) {
        this._chromeMode = chromeMode;
        this._mode = mode;
    }

    logicalBarHeight(height = this._baseHeight) {
        return this._logicalBarHeight(height);
    }

    get decorationLayout() {
        return this._decorationLayout;
    }

    get baseHeight() {
        return this._baseHeight;
    }

    set baseHeight(value) {
        this._baseHeight = value;
    }

    get showIcon() {
        return this._showIcon;
    }

    set showIcon(value) {
        this._showIcon = value;
    }

    get showTitle() {
        return this._showTitle;
    }

    set showTitle(value) {
        this._showTitle = value;
    }

    get autoColors() {
        return this._autoColors;
    }

    set autoColors(value) {
        this._autoColors = value;
    }

    get titlebarWidth() {
        return this._titlebarWidth;
    }

    set titlebarWidth(width) {
        this._titlebarWidth = width;
    }

    get titlebar() {
        return this._titlebar;
    }

    get titlebarOverlap() {
        return this._titlebar.overlap();
    }

    get titleText() {
        return this._titlebar.titleText();
    }

    get dormant() {
        return this._dormantView;
    }

    get isDialog() {
        return this._isDialog;
    }

    get square() {
        return this._square;
    }

    get overlay() {
        return this._overlay;
    }

    get directionLogged() {
        return this._directionLogged;
    }

    get mutterMove() {
        return this._mutterMove;
    }

    get maximizeIcon() {
        return this._titlebar.maximizeIcon();
    }

    setMutterMove(value) {
        this._mutterMove = value;
    }

    windowFullActive() {
        return this._windowFullActive();
    }

    syncReserved({leavingTile = false, allowReserve = true} = {}) {
        this._reservation.sync({leavingTile, allowReserve});
    }

    moveFrame(x, y) {
        this._moveFrame(x, y);
    }

    setOverlay(overlay) {
        this._overlay = overlay;
    }

    setSquare(square) {
        this._square = Boolean(square);
    }

    updateScale(scale) {
        if (scale === this._scale)
            return;
        const oldScale = this._scale;
        this._scale = scale;
        // Actor coordinates and window rectangles are logical pixels. The
        // monitor scale only selects icon density and antialiases effects,
        // so the bar keeps its logical height.
        debugLog(`[window-tweaks] scale ${this.win.get_id()} ` +
            `${oldScale} -> ${scale} bar=${this.height}`);
    }

    setChromeLayoutFrame(layoutFrame) {
        this._follow.setLayoutFrame(layoutFrame);
    }

    rememberNormalRect(r, width = Math.max(1, r.width),
        height = Math.max(1, r.height)) {
        this._fullscreen.rememberNormalRect(r, width, height);
    }

    followActor(actor, offsetX, offsetY) {
        this._follow.followActor(actor, offsetX, offsetY);
    }

    syncChromeFollow() {
        this._follow.syncChromeFollow();
    }

    scheduleDirectionLog() {
        this._scheduleDirectionLog();
    }

    requestLayout() {
        this._layout();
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
        this._titlebar.connectBarHandlers();
        this._titlebarWidth = 0;
        this._titlebar.applyControlLayout();
        this._mode?.build(this._modeCtx);
        this._appearance?.invalidateTitlebar();
        this._appearance?.invalidateShadow();
        this._layoutPass.invalidateSignature();
        this._syncPass.reset();
        this._layoutPass.invalidate();
        this._geometry.setLayoutRect(null);
        this._geometry.invalidateDecision();
        this._appearance.applyTitlebar();
        this._appearance.applyFrame();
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
    /** Logical titlebar height for the active mode. */
    _logicalBarHeight(height = this._baseHeight) {
        return this._mode?.barHeight({height}) ?? height;
    }

    /** Whether the window menu's "Fullscreen to Window" mode is on. */
    get windowFullscreen() {
        return this._fullscreen.enabled;
    }

    /** Whether the mode is on and the client is actually fullscreen. */
    _windowFullActive() {
        return this._fullscreen.windowFullActive();
    }

    /** Switch "fullscreen to window" for this window. */
    setWindowFullscreen(enabled) {
        this._fullscreen.setEnabled(enabled);
    }

    /**
     * Move the client. In window-fullscreen mode the constraint owns the
     * rect, so the target has to move first or the constraint would undo the
     * move on the same frame.
     */
    _moveFrame(x, y) {
        this._fullscreen.onMove(x, y);
        this._geometry.invalidateCache();
        this.win.move_frame(true, x, y);
        this._geometry.invalidateCache();
    }

    _resizeFrame(x, y, width, height) {
        this._fullscreen.onResize(x, y, width, height);
        this._geometry.invalidateCache();
        this.win.move_resize_frame(true, x, y, width, height);
        this._geometry.invalidateCache();
    }

    _isMaximizedOrTiledState() {
        return Boolean(this.win?.maximized_horizontally ||
            this.win?.maximized_vertically);
    }

    // Capture the normal size when a titlebar press starts a drag, before any
    // motion can tile the window. Only a window sitting in a normal state
    // records it; the pre-tile repair must not pick up a constrained size.
    _rememberNormalSize() {
        if (this._destroyed || this._closing ||
            this._isMaximizedOrTiledState() || this._windowFullActive() ||
            this.win.is_fullscreen() || this.win.minimized)
            return;
        const r = this._geometry.frameRect();
        this._normalSize = {width: Math.max(1, r.width),
            height: Math.max(1, r.height)};
    }

    _scheduleSizeRestore() {
        this._cancelSizeRestore();
        if (!this._normalSize)
            return;
        const target = {...this._normalSize};
        if (this._mutterMove) {
            // Dragging a tiled window out of its slot clears the tile flags
            // under Mutter's move grab; resize right away so the window gets
            // its normal size during the drag, not on release.
            this._applySizeRestore(target);
            return;
        }
        this._restoreSizeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            RESTORE_SIZE_DELAY_MS, () => {
                this._restoreSizeId = 0;
                if (this._destroyed || this._closing ||
                    this._isMaximizedOrTiledState() ||
                    this.win.is_fullscreen() || this._windowFullActive())
                    return GLib.SOURCE_REMOVE;
                this._applySizeRestore(target);
                return GLib.SOURCE_REMOVE;
            });
    }

    _applySizeRestore(target) {
        const r = this.win.get_frame_rect();
        if (r.width === target.width && r.height === target.height)
            return;
        let x = r.x;
        let y = r.y;
        // A move grab keeps the pointer anchored to the resized window;
        // clamping the position here would pull it away from the pointer.
        if (!this._mutterMove) {
            const area = this._geometry.workAreaForRect({x, y,
                width: target.width, height: target.height});
            if (area) {
                const bar = this._geometry.barAbove() ? this.height : 0;
                const minY = area.y + bar;
                const maxX = area.x + area.width - target.width;
                const maxY = area.y + area.height - target.height;
                x = Math.min(Math.max(x, area.x),
                    Math.max(area.x, maxX));
                y = Math.min(Math.max(y, minY),
                    Math.max(minY, maxY));
            }
        }
        debugLog(`[window-tweaks] restore-size ` +
            `${this.win.get_id()} ${r.width}x${r.height} -> ` +
            `${target.width}x${target.height}`);
        this._resizeFrame(x, y, target.width, target.height);
    }

    _cancelSizeRestore() {
        if (!this._restoreSizeId)
            return;
        GLib.source_remove(this._restoreSizeId);
        this._restoreSizeId = 0;
    }

    /**
     * Drop cached offscreen buffers and repaint after the screen unlocks.
     * The frame stays alive across the lock screen session mode, so its
     * content effect may still hold buffers from before the lock; forcing a
     * relayout recreates them with the current geometry and scale.
     */
    refreshEffects() {
        this._configuration.refreshEffects();
    }

    /** Window/mode context consumed by FrameAppearance and the Stylist. */
    _styleContext() {
        const win = this.win;
        const decision = this._geometry.decision();
        return {
            winId: win?.get_id?.() ?? 0,
            focused: Boolean(win?.appears_focused),
            maximized: Boolean(isWindowMaximized(win)),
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
            controlsSide: this._titlebar.controlsSide(),
            titlebarWidth: this._titlebarWidth,
            titlebarOverlap: this.titlebarOverlap,
            titlebarVisible: Boolean(this._view?.titlebar?.visible),
        };
    }

    /** Colours, radius, shadow and controls for this frame's theme layer. */
    applyUserStyle(style) {
        this._appearance.applyUserStyle(style);
    }

    /**
     * Apply a stylesheet reload (base/user style, system shadow palette and
     * radius/height) in one pass.
     */
    applyStyleUpdate(inputs = {}) {
        this._configuration.applyStyleUpdate(inputs);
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
        const decision = this._geometry.currentDecision();
        const state = {
            window: this.win,
            frame: this,
            view,
            chrome: view?.chrome ?? null,
            resizeLayer: view?.resizeLayer ?? null,
            windowFullscreen: this._fullscreen.enabled,
            destroyed: this._destroyed,
            clientActor: this.clientActor,
            height: this.height,
            borderWidth: this._appearance.borderWidth(),
            compactMode: this._geometry.compactMode(),
            titlebarOverlayActive: this._geometry.titlebarOverlayActive(),
            overlay: this._overlay,
            titlebarOverlap: this.titlebarOverlap,
            titlebarHidden: decision.titlebarHidden,
            halfAnchor: decision.halfAnchor,
            snapPreviewVisible:
                Boolean(this._dragController?.preview?.visible),
        };
        if (partition && view?.partitionBg) {
            state.partition = {
                bg: view.partitionBg,
                left: view.partitionLeft,
                line: view.partitionLine,
                right: view.partitionRight,
                data: this._appearance?.partitionData() ?? null,
            };
        }
        return state;
    }

    /** The user's `button-layout`; re-place the controls when it changes. */
    setLayout(layout) {
        if (this._destroyed || layout === this._decorationLayout)
            return;
        this._decorationLayout = layout ?? '';
        this._titlebar.applyControlLayout();
        this._layout();
        this.restack();
        debugLog(`[window-tweaks] layout ${this.win.get_id()} ` +
            `"${this._decorationLayout}"`);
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
            modePolicy: this._mode?.policy,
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
                maximized: Boolean(isWindowMaximized(win)),
                fullscreen: Boolean(win?.is_fullscreen?.()),
                maximizedHorizontally: Boolean(win?.maximized_horizontally),
                maximizedVertically: Boolean(win?.maximized_vertically),
            },
            rect: null,
            workArea: null,
            ...extra,
        };
    }

    /** Corner radii of the frame actor and its shadow layers, in logical px. */
    _frameRadii() {
        if (this._square)
            return [0, 0, 0, 0];
        if (this._geometry.flushBottom()) {
            const [tl, tr] = this._appearance.radii;
            return [tl, tr, 0, 0];
        }
        return this._appearance.radii;
    }

    /** Corner radii of the client content effect, in logical px. */
    effectRadii() {
        if (this._square)
            return [0, 0, 0, 0];
        const radii = this._appearance.radii;
        const flush = this._geometry.flushBottom();
        if (this._geometry.titlebarOverlayActive() ||
            this._geometry.compactMode()) {
            return [radii[0], radii[1],
                flush ? 0 : radii[2], flush ? 0 : radii[3]];
        }
        return [0, 0, flush ? 0 : radii[2], flush ? 0 : radii[3]];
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

    setSettings(settings = {}) {
        this._configuration.setSettings(settings);
    }

    /** Sample the content again after the user asks for it. */
    resampleColors() {
        this._configuration.resampleColors();
    }

    /**
     * Read the Shell's colour scheme and high-contrast classes without
     * applying styles yet, so a style reload can include them in one pass.
     */
    syncThemeMode() {
        return this._appearance.syncThemeMode();
    }

    /** Follow the Shell's colour scheme and high-contrast setting. */
    applyTheme() {
        this._appearance.applyTheme();
    }

    /** Whether the frame actor paints above its client actor. */
    _frameAboveClient() {
        return this._geometry.decision().frameAboveClient;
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
        const above = this._geometry.frameAboveClient();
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
            this._surface.restackChrome(anchor);
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._layers.destroy();
        this._dragController?.endDrag();
        this._resizeController?.destroy();
        this._hoverController?.destroy();
        this._sampler?.destroy();
        this._fullscreen?.destroy();
        this._removeDirectionLog();
        this._bindings?.disconnect();
        this._cancelSizeRestore();
        this._dragController?.destroy();
        this._dragController = null;
        this._mode?.destroy(this._modeCtx);
        this._mode = null;
        this._modeCtx = null;
        this._hoverController = null;
        this._resizeController = null;
        this._view?.destroyResizeLayer();
        this._surface?.destroy();
        this._surface = null;
        this._appearance?.destroy();
        this._appearance = null;
        this._view?.destroy();
        this._view = null;
        this._sampler = null;
        this._follow?.destroy();
    }

    /** Move the window back up if the tag disappears before unmanage. */
    release() {
        if (this._destroyed)
            return;
        if (this._windowFullActive())
            this._fullscreen.unregisterConstraint();
        this._reservation.releaseStrip();
        this.destroy();
    }

    /**
     * Remember the last normal rect; it is the window a later fullscreen is
     * pinned to. A dormant CSD frame still tracks it without building a view.
     */
    _layout() {
        if (this._destroyed)
            return;
        this._layoutPass.run();
    }

    _syncFocus() {
        if (this._destroyed || !this._view || this._dormantView)
            return;
        const focused = Boolean(this.win.appears_focused);
        const opacity = this._appearance.applyFocus();
        if (this._focused !== focused) {
            this._focused = focused;
            debugLog(`[window-tweaks] focus ${this.win.get_id()} ` +
                `${focused ? 'true' : 'false'} handle=${opacity}`);
            // A video behind a focused window should update the tint soon.
            if (focused && this._autoColors && this._view?.actor?.visible)
                this._sampler.scheduleSample(0);
        }
        // The headerbar background follows focused/backdrop as well.
        this._appearance.applyTitlebar();
        this._appearance.applyFrame();
    }

    /** Decoration layers for a workspace slide's window clone. */
    animationLayers() {
        return this._layers.animationLayers();
    }

    /** Decoration layers for an overview preview's window clone. */
    overviewLayers() {
        return this._layers.overviewLayers();
    }

    /** Temporary composite source for the Shell's overview preview clone. */
    overviewCloneSource() {
        return this._layers.overviewCloneSource();
    }

    /** Destroy the temporary overview clone-source group, if any. */
    releaseOverviewCloneSource() {
        this._layers.releaseOverviewCloneSource();
    }

    sync() {
        this._syncPass.sync();
    }

}
