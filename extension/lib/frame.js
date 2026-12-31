import {debugLog} from './infra/log.js';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import St from 'gi://St';

import {ColorSampler} from './behavior/colorSampler.js';
import {CompactPopup} from './behavior/compactPopup.js';
import {FullscreenHandle} from './behavior/fullscreenHandle.js';
import {readNativeWindowTag} from './compat/tags.js';
import {isWindowMaximized, supportsExternalConstraint}
    from './compat/window.js';
import {DragController} from './behavior/dragController.js';
import {TileController} from './behavior/tileController.js';
import {FrameFollow} from './frame/follow.js';
import {HoverController} from './behavior/hoverController.js';
import {ResizeController} from './behavior/resizeController.js';
import {normalizeCornerStyle} from './core/cornerStyle.js';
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
import {getMode, normalizeChromeMode, normalizeMaximizedTitlebarMode}
    from './modes/registry.js';
import {DecorationSurface} from './chrome/decorationSurface.js';
import {TAG_SSD} from './core/tags.js';
import {FrameView} from './view/frameView.js';

const CORNER_RADIUS = DEFAULT_CORNER_RADIUS;

/**
 * Per-window coordinator for one tagged window.
 *
 * Frame composes the `lib/frame/` collaborators, exposes the public host
 * facade and owns lifecycle. Window-group stacking is the tracker's job;
 * Frame only re-inserts itself relative to the client actor.
 */
export class Frame {
    constructor(win, actor, options = {}) {
        this.win = win;
        this.clientActor = actor;
        this.reserved = false;
        this._destroyed = false;
        this._closing = false;
        this._overlay = false;
        this._layers = new DecorationLayers(this);

        // A CSD window has its own chrome; the extension only draws a
        // hover capsule while "fullscreen to window" mode is on. The frame is
        // created dormant (no actors shown, no content effect) and becomes
        // active with the mode.
        this._chromeOnly = Boolean(options.csdChrome);
        this._chromeActive = !this._chromeOnly;
        this._dormantView = this._chromeOnly && !this._chromeActive;
        this._directionLogged = false;
        this._directionUpdateId = 0;
        this._surfaceStackId = 0;
        this._titlebarInputId = 0;
        this._titlebarPress = null;
        this._inputShapeKey = '';
        this._onInputShape = options.onInputShape ?? null;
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
            getState: extra => this.geometryState(extra),
        });
        this._follow = new FrameFollow(this);
        this._baseHeight = options.height ?? DEFAULT_TITLEBAR_HEIGHT;
        this._autoHide = options.autoHide !== false;
        this._maximizedTitlebarMode =
            normalizeMaximizedTitlebarMode(options.maximizedTitlebarMode);
        this._tiledTitlebarOpen = false;
        this._tiledTitlebarClosing = false;
        this._isWindowMenuOpen = options.isWindowMenuOpen ?? (() => false);
        this._scale = this._geometry.monitorScale();
        this._cornerStyle = normalizeCornerStyle(options.cornerStyle);
        this.height = Math.round(this.logicalBarHeight());
        this._showIcon = options.showIcon ?? true;
        this._showTitle = options.showTitle ?? true;
        this._decorationLayout = options.layout ?? '';

        // "Fullscreen to Window" controller owns the mode flag, pinned rect,
        // remembered normal rect, grab handlers and external constraint. The
        // capability is resolved once here: unsupported Shells get a no-op
        // controller that still tracks the geometry for fullscreen-to-window
        // restore.
        this._fullscreen = createFullscreenController(this);
        this._tileController = null;
        this._compactPopup = null;
        this._fullscreenHandle = null;
        // A Mutter move grab owns the window position; the reserved strip
        // must not clamp it back while the grab is dragging, or the frame
        // would fight Mutter's edge tiling.
        this._mutterMove = false;
        this._square = this._geometry.squareState();
        this._autoColors = !this._chromeOnly &&
            (options.autoColors ?? false);
        this._isDialog = win.get_window_type() !== Meta.WindowType.NORMAL ||
            Boolean(win.get_transient_for?.());

        this._createControllers(options);
        this._createView(options);
        this._layoutPass = new FrameLayoutPass(this);
        this._syncPass = new FrameSyncPass(this);
        this._reservation = new FrameReservation(this);
        this._bindings = new FrameBindings(this);
        this._configuration = new FrameConfiguration(this);
        this._start();
    }

    // -- Public host facade ------------------------------------------------
    //
    // State reads are property getters; mutations invalidate the cached
    // geometry they affect. Snapshots and input-qualified queries stay
    // methods.

    // -- Per-window state and configuration --------------------------------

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

    get dormant() {
        return this._dormantView;
    }

    get dialog() {
        return this._isDialog;
    }

    get chromeMode() {
        return this._chromeMode;
    }

    /** Whether the window menu's "Fullscreen to Window" mode is on. */
    get windowFullscreen() {
        return this._fullscreen.enabled;
    }

    /** Whether the mode is on and the client is actually fullscreen. */
    get windowFullActive() {
        return this._fullscreen.windowFullActive();
    }

    get dragging() {
        return Boolean(this._dragController?.dragging);
    }

    get overlay() {
        return this._overlay;
    }

    get square() {
        return this._square;
    }

    get mutterMove() {
        return this._mutterMove;
    }

    get directionLogged() {
        return this._directionLogged;
    }

    get decorationLayout() {
        return this._decorationLayout;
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

    get maximizeIcon() {
        return this._titlebar.maximizeIcon();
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

    get autoHide() {
        return this._autoHide;
    }

    set autoHide(value) {
        const next = Boolean(value);
        if (next === this._autoHide)
            return;
        this._autoHide = next;
        this._geometry?.invalidateDecision();
        this._layoutPass?.invalidate();
    }

    get tileManaged() {
        return !this._chromeOnly;
    }

    get tileState() {
        return this._tileController?.state ?? 'none';
    }

    get tileTarget() {
        return this._tileController?.target ?? null;
    }

    get maximized() {
        if (this.tileManaged)
            return this.tileState === 'maximized';
        return isWindowMaximized(this.win);
    }

    get baseHeight() {
        return this._baseHeight;
    }

    set baseHeight(value) {
        this._baseHeight = value;
    }

    get titlebarWidth() {
        return this._titlebarWidth;
    }

    set titlebarWidth(width) {
        this._titlebarWidth = width;
    }

    get scale() {
        return this._scale;
    }

    get radii() {
        return this._appearance.radii;
    }

    get cornerStyle() {
        return this._appearance?.cornerStyle ?? this._cornerStyle;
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

    get titlebarHidden() {
        return this._geometry.titlebarHidden();
    }

    get compactMode() {
        return this._geometry.compactMode();
    }

    get maximizedTitlebarMode() {
        return this._maximizedTitlebarMode;
    }

    get overlayMenuOpen() {
        return Boolean(this._compactPopup?.isOpen ||
            this._isWindowMenuOpen?.());
    }

    set maximizedTitlebarMode(value) {
        const next = normalizeMaximizedTitlebarMode(value);
        if (next === this._maximizedTitlebarMode)
            return;
        this._maximizedTitlebarMode = next;
        this._geometry?.invalidateDecision();
        this._layoutPass?.invalidate();
    }

    /** Whether the frame is logically shown on the active desktop view. */
    get windowVisible() {
        return Boolean(this._syncPass?.visible);
    }

    get titlebarOverlayActive() {
        return this._geometry.titlebarOverlayActive();
    }

    get rtl() {
        return this._view?.titlebar?.get_text_direction?.() ===
            Clutter.TextDirection.RTL;
    }

    /**
     * The Shell's reduced-motion switch. With animations off the sliding bar
     * and the floating pill change state at once instead of easing.
     */
    get animationsEnabled() {
        try {
            return St.Settings.get().enable_animations !== false;
        } catch (_e) {
            return true;
        }
    }

    // -- Snapshots and queries ---------------------------------------------

    get configSnapshot() {
        return {
            chromeMode: this._chromeMode,
            height: this._baseHeight,
            radius: this._appearance.settingsRadius,
            cornerStyle: this.cornerStyle,
            showIcon: this._showIcon,
            showTitle: this._showTitle,
            autoColors: this._autoColors,
            autoHide: this._autoHide,
            maximizedTitlebarMode: this._maximizedTitlebarMode,
        };
    }

    get styleSnapshot() {
        return this._appearance.getStyleSnapshot();
    }

    /**
     * Plain-data snapshot for core/geometry.js. Window flags are copied so
     * the decision functions never touch Meta.Window or Shell actors.
     */
    geometryState(extra = {}) {
        const win = this.win;
        const transition = this._mode.transitionState?.() ?? null;
        return {
            chromeMode: this._chromeMode,
            modePolicy: this._mode?.policy,
            autoHide: this._autoHide,
            maximizedTitlebarMode: this._maximizedTitlebarMode,
            tiledTitlebarOpen: this._tiledTitlebarOpen,
            tiledTitlebarClosing: this._tiledTitlebarClosing,
            tileState: this.tileState,
            tileManaged: this.tileManaged,
            windowFullActive: this.windowFullActive,
            slidingOpen: Boolean(transition?.slidingOpen),
            slideClosing: Boolean(transition?.slideClosing),
            overlay: this._overlay,
            square: this._square,
            height: this.height,
            scale: this._scale,
            settings: {chromeMode: this._chromeMode,
                autoHide: this._autoHide,
                maximizedTitlebarMode: this._maximizedTitlebarMode},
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

    get decision() {
        return this._geometry.currentDecision();
    }

    get cachedFrameRect() {
        return this._geometry.cachedFrameRect();
    }

    get workArea() {
        return this._geometry.workArea();
    }

    workAreaForRect(rect) {
        return this._geometry.workAreaForRect(rect);
    }

    get borderWidth() {
        return this._appearance.borderWidth();
    }

    get themeScale() {
        return this._titlebar.themeScale();
    }

    /**
     * Corner radii of the client content effect, in logical px. Reserved
     * modes clip against the outer frame rect, which includes the titlebar
     * strip, so the top radii are part of the same rounded window.
     */
    effectRadii() {
        if (this._square)
            return [0, 0, 0, 0];
        const radii = this._appearance.radii;
        const flush = this._geometry.flushBottom();
        return [radii[0], radii[1],
            flush ? 0 : radii[2], flush ? 0 : radii[3]];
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
            maximizedTitlebarMode: decision.maximizedTitlebarMode,
            normalTitlebarBehavior: decision.normalTitlebarBehavior,
            tiledTitlebarBehavior: decision.tiledTitlebarBehavior,
            tiledTitlebarOverride: decision.tiledTitlebarOverride,
            reserveStripForTiled: decision.reserveStripForTiled,
            tiledTitlebarOpen: decision.tiledTitlebarOpen,
            tiledTitlebarClosing: decision.tiledTitlebarClosing,
            halfAnchor: decision.halfAnchor,
            tileManaged: this.tileManaged,
            tileState: this.tileState,
            tileTarget: this.tileTarget,
            snapPreviewVisible:
                Boolean(this._dragController?.preview?.visible),
            sampler: {
                pending: Boolean(this._sampler?.pending),
                damaged: Boolean(this._bindings?._damagedId),
                samples: this._sampler?.sampleCount ?? 0,
                gpu_averages: this._sampler?.gpuAverageCount ?? 0,
            },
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

    // -- State changes and actions -----------------------------------------

    invalidateDecision() {
        this._geometry.invalidateDecision();
    }

    invalidateGeometryCache() {
        this._geometry.invalidateCache();
    }

    invalidateHover() {
        this._hoverController?.invalidate();
    }

    /** Attach or drop the surface damage handler with colour sampling. */
    syncSamplerDamage() {
        this._bindings?.syncSamplerDamage();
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
        if (!active)
            this._hoverController.closeOverlayBar(true);
        this.syncHoverPolling();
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

    _invalidateTileCaches() {
        this._geometry.invalidateCache();
        this._geometry.invalidateDecision();
        this._layoutPass?.invalidate();
        this._layoutPass?.invalidateSignature();
    }

    /** Recompute and apply owned tile geometry after external input. */
    syncTileGeometry() {
        if (this._destroyed)
            return false;
        const changed = Boolean(this._tileController?.sync());
        if (changed) {
            this._invalidateTileCaches();
            this._markTileReservation();
        }
        return changed;
    }

    _markTileReservation() {
        if (this.tileState !== 'none' && this._mode?.reserveStrip)
            this.reserved = true;
    }

    _onTileChanged() {
        if (this._destroyed)
            return;
        this._invalidateTileCaches();
        this._markTileReservation();
        this.sync();
    }

    toggleMaximize() {
        if (!this._tileController)
            return false;
        return this._tileController.toggleMaximize();
    }

    toggleTile(side) {
        return Boolean(this._tileController?.toggle(side));
    }

    /** Install the active mode and drop any cached geometry decision. */
    setModeState(chromeMode, mode) {
        this._chromeMode = chromeMode;
        this._mode = mode;
        this._geometry.invalidateDecision();
    }

    logicalBarHeight(height = this._baseHeight) {
        return this._mode?.barHeight({height}) ?? height;
    }

    setWindowFullscreen(enabled) {
        this._fullscreen.setEnabled(enabled);
    }

    /**
     * Toggle the compact titlebar window-actions popup for this frame.
     * The border mode's dots and the fullscreen escape handle both call this;
     * other states keep their titlebar hidden so no popup is reachable there.
     */
    toggleCompactPopup() {
        if (this._destroyed || this._closing)
            return;
        if (this._compactPopup?.isOpen) {
            this._compactPopup.close();
            return;
        }
        if (!this.fullscreenHandleActive &&
            this._geometry.currentDecision().titlebarHidden)
            return;
        this._ensureCompactPopup()?.open();
    }

    /** Follow a compact border window's fullscreen state. */
    syncFullscreenHandle(active, rect, scale) {
        if (this._destroyed || !this._fullscreenHandle)
            return;
        if (active)
            this._fullscreenHandle.activate(rect, scale);
        else
            this._fullscreenHandle.deactivate();
    }

    get fullscreenHandleActive() {
        return Boolean(this._fullscreenHandle?.active);
    }

    /** Start pointer polling for hover chrome or the fullscreen pill. */
    syncHoverPolling() {
        const hover = this._hoverController;
        if (!hover || this._destroyed)
            return;
        const hoverMode = this._chromeActive &&
            this._geometry.hoverPollMode() && this.windowVisible;
        if (hoverMode || this.fullscreenHandleActive)
            hover.start();
        else
            hover.stop();
    }

    /** Close the compact titlebar popup if it is open. */
    closeCompactPopup() {
        this._compactPopup?.close();
    }

    /**
     * Report Shell-owned rectangles that overlap the client window. X11
     * clients need their ShapeInput kept clear there so titlebar and resize
     * handles receive the pointer; other backends ignore the callback.
     */
    syncInputShape() {
        if (!this._onInputShape)
            return;
        const rects = [];
        if (!this._destroyed && this.clientActor?.visible !== false &&
            this._view?.actor?.visible !== false) {
            let client = null;
            try {
                client = this.win.get_frame_rect();
            } catch (_e) {
                client = null;
            }
            if (client && client.width > 0 && client.height > 0) {
                const add = (ax, ay, aw, ah) => {
                    const left = Math.max(client.x, Math.round(ax));
                    const top = Math.max(client.y, Math.round(ay));
                    const right = Math.min(client.x + client.width,
                        Math.round(ax + aw));
                    const bottom = Math.min(client.y + client.height,
                        Math.round(ay + ah));
                    if (right > left && bottom > top) {
                        rects.push([left - client.x, top - client.y,
                            right - left, bottom - top]);
                    }
                };
                const bar = this._view.titlebar;
                if (bar?.visible && bar.mapped !== false) {
                    try {
                        const [ax, ay] = bar.get_transformed_position();
                        const [aw, ah] = bar.get_transformed_size();
                        add(ax, ay, aw, ah);
                    } catch (_e) {
                        // actor not allocated
                    }
                }
                if (this._view.resizeLayer?.visible) {
                    for (const rect of this.resizeController.inputRects) {
                        add(rect.x, rect.y, rect.width, rect.height);
                    }
                }
            }
        }
        const key = rects.map(rect => rect.join(',')).join(';');
        if (key === this._inputShapeKey)
            return;
        this._inputShapeKey = key;
        try {
            this._onInputShape(rects);
        } catch (e) {
            debugLog(`[window-tweaks] input shape sync failed: ${e}`);
        }
    }

    /** Re-send the current shape region after the X11 helper starts. */
    resyncInputShape() {
        this._inputShapeKey = null;
        this.syncInputShape();
    }

    /** Update overlay state and invalidate the cached geometry decision. */
    setOverlay(overlay) {
        const next = Boolean(overlay);
        if (next === this._overlay)
            return false;
        this._overlay = next;
        this._geometry.invalidateDecision();
        return true;
    }

    /** Update square state and invalidate the cached geometry decision. */
    setSquare(square) {
        const next = Boolean(square);
        if (next === this._square)
            return false;
        this._square = next;
        this._geometry.invalidateDecision();
        return true;
    }

    setTiledTitlebarState(open, closing) {
        if (this._destroyed)
            return;
        const nextOpen = Boolean(open);
        const nextClosing = Boolean(closing);
        if (nextOpen === this._tiledTitlebarOpen &&
            nextClosing === this._tiledTitlebarClosing)
            return;
        this._tiledTitlebarOpen = nextOpen;
        this._tiledTitlebarClosing = nextClosing;
        this._geometry.invalidateDecision();
        this._layoutPass?.invalidate();
        if (!nextOpen && !nextClosing)
            this.closeCompactPopup();
    }

    setMutterMove(value) {
        const next = Boolean(value);
        if (next === this._mutterMove)
            return false;
        // Only gates reservation clamping; no geometry cache reads this flag.
        this._mutterMove = next;
        return true;
    }

    updateScale(scale) {
        if (scale === this._scale)
            return false;
        const oldScale = this._scale;
        this._scale = scale;
        // Scale is a decision input; drop cached geometry so the next pass
        // recomputes with the new density.
        this._geometry.invalidateDecision();
        // Actor coordinates and window rectangles are logical pixels. The
        // monitor scale only selects icon density and antialiases effects,
        // so the bar keeps its logical height.
        debugLog(`[window-tweaks] scale ${this.win.get_id()} ` +
            `${oldScale} -> ${scale} bar=${this.height}`);
        return true;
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

    setSettings(settings = {}) {
        this._configuration.setSettings(settings);
    }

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

    /**
     * Drop cached offscreen buffers and repaint after the screen unlocks.
     * The frame stays alive across the lock screen session mode, so its
     * content effect may still hold buffers from before the lock; forcing a
     * relayout recreates them with the current geometry and scale.
     */
    refreshEffects() {
        this._configuration.refreshEffects();
    }

    syncReserved({allowReserve = true} = {}) {
        this._reservation.sync({allowReserve});
    }

    /**
     * Move the client. In window-fullscreen mode the constraint owns the
     * rect, so the target has to move first or the constraint would undo the
     * move on the same frame.
     */
    moveFrame(x, y) {
        this._fullscreen.onMove(x, y);
        this._geometry.invalidateCache();
        this.win.move_frame(true, x, y);
        this._geometry.invalidateCache();
    }

    setChromeLayoutFrame(layoutFrame) {
        this._follow.setLayoutFrame(layoutFrame);
    }

    rememberNormalRect(r, width = Math.max(1, r.width),
        height = Math.max(1, r.height)) {
        this._fullscreen.rememberNormalRect(r, width, height);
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
     * Keep the analytic chrome actor directly above this window's client
     * actor and below any higher window.
     */
    restack() {
        const view = this._view;
        if (this._destroyed || !view?.actor || !this.windowVisible ||
            !view.chrome)
            return;
        const clientActor = this.clientActor;
        if (!clientActor || clientActor.get_parent() !== global.window_group)
            return;
        this._surface.restackChrome(clientActor);
    }

    sync() {
        if (this._destroyed || this._closing)
            return;
        this.syncTileGeometry();
        this._syncPass.sync();
    }

    syncFocus() {
        if (this._destroyed || !this._view || this._dormantView)
            return;
        const focused = Boolean(this.win.appears_focused);
        const opacity = this._appearance.applyFocus();
        if (this._focused !== focused) {
            this._focused = focused;
            debugLog(`[window-tweaks] focus ${this.win.get_id()} ` +
                `${focused ? 'true' : 'false'} handle=${opacity}`);
            // A video behind a focused window should update the tint soon.
            if (focused && this._autoColors && this.windowVisible)
                this._sampler.scheduleSample(0);
        }
        // The headerbar background follows focused/backdrop as well.
        this._appearance.applyTitlebar();
        this._appearance.applyFrame();
    }

    markClosing() {
        this._closing = true;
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

    /** Move the window back up if the tag disappears before unmanage. */
    release() {
        if (this._destroyed)
            return;
        this._tileController?.release();
        if (this.windowFullActive)
            this._fullscreen.unregisterConstraint();
        this._reservation.releaseStrip();
        this.destroy();
    }

    destroy() {
        if (this._destroyed)
            return;
        if (this._inputShapeKey) {
            this._inputShapeKey = '';
            try {
                this._onInputShape?.([]);
            } catch (e) {
                debugLog(`[window-tweaks] input shape clear failed: ${e}`);
            }
        }
        this._onInputShape = null;
        this._destroyed = true;
        this._tileController?.destroy();
        this._tileController = null;
        this._layers.destroy();
        this._dragController?.endDrag();
        this._compactPopup?.destroy();
        this._compactPopup = null;
        this._fullscreenHandle?.destroy();
        this._fullscreenHandle = null;
        this._resizeController?.destroy();
        this._hoverController?.destroy();
        this._sampler?.destroy();
        this._fullscreen?.destroy();
        this._removeDirectionLog();
        if (this._surfaceStackId) {
            try {
                this.clientActor?.disconnect?.(this._surfaceStackId);
            } catch (_e) {
                // the client actor is already gone
            }
            this._surfaceStackId = 0;
        }
        this._cancelTitlebarPress();
        if (this._titlebarInputId) {
            try {
                global.stage?.disconnect?.(this._titlebarInputId);
            } catch (_e) {
                // the stage is already gone
            }
            this._titlebarInputId = 0;
        }
        this._bindings?.disconnect();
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

    // -- Internal subsystem accessors --------------------------------------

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

    get tileController() {
        return this._tileController;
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

    get reservation() {
        return this._reservation;
    }

    // -- Private implementation --------------------------------------------

    _ensureCompactPopup() {
        if (this._compactPopup)
            return this._compactPopup;
        this._compactPopup = new CompactPopup({
            win: this.win,
            getAnchor: () => this._compactMenuAnchor(),
            getWorkArea: rect => this._fullscreenHandle?.active
                ? this._geometry.monitorRect()
                : this._geometry.workAreaForRect(rect),
            getCapabilities: () => this._compactMenuCapabilities(),
            getState: () => ({
                maximized: this.maximized,
                fullscreen: Boolean(this.win?.is_fullscreen?.()),
                halfAnchor: this._geometry.currentDecision().halfAnchor,
            }),
            onTile: side => this._tileController?.toggle(side),
            onMinimize: () => this.win.minimize(),
            onMaximize: () => this._tileController?.toggleMaximize(),
            onToggleFullscreen: () => this._toggleWindowFullscreen(),
            onClose: () => this.win.delete(global.get_current_time()),
            animationsEnabled: () => this.animationsEnabled,
            isDestroyed: () => this._destroyed || this._closing,
        });
        return this._compactPopup;
    }

    /** The border strip rect the popup anchors under; falls back to geometry. */
    _compactMenuAnchor() {
        const fullscreen = this._fullscreenHandle?.rect;
        if (fullscreen)
            return fullscreen;
        const titlebar = this._view?.titlebar;
        if (titlebar?.visible && titlebar.get_transformed_position) {
            try {
                const [x, y] = titlebar.get_transformed_position();
                const [width, height] = titlebar.get_transformed_size();
                if (width > 0 && height > 0)
                    return {x, y, width, height};
            } catch (_e) {
                // Fall through to the geometric strip rect.
            }
        }
        const r = this._geometry.frameRect();
        const h = this.height;
        return {x: r.x, y: r.y - h, width: r.width, height: h};
    }

    /** Actions the compact popup should offer for this window. */
    _compactMenuCapabilities() {
        const controls = this._titlebar.controlOptions();
        const dialog = this._isDialog;
        const fullscreen = Boolean(this.win?.is_fullscreen?.());
        const tileState = this.tileState;
        return {
            tileLeft: !dialog &&
                (Boolean(this._tileController?.canTile('left')) ||
                    tileState === 'left'),
            tileRight: !dialog &&
                (Boolean(this._tileController?.canTile('right')) ||
                    tileState === 'right'),
            minimize: controls.minimize && !fullscreen,
            maximize: (controls.maximize || tileState === 'maximized') &&
                !fullscreen,
            fullscreen: !dialog || fullscreen,
            close: controls.close,
        };
    }

    /** Toggle a normal window's native fullscreen from the compact popup. */
    _toggleWindowFullscreen() {
        if (this._destroyed || this._closing || !this.win)
            return;
        try {
            const entering = !this.win.is_fullscreen();
            if (entering)
                this.win.make_fullscreen();
            else
                this.win.unmake_fullscreen();
            debugLog(`[window-tweaks] fullscreen ` +
                `${this.win.get_id()} ${entering ? 'on' : 'off'}`);
        } catch (e) {
            debugLog(`[window-tweaks] fullscreen failed: ${e}`);
        }
    }

    _createControllers(options) {
        const win = this.win;
        this._sampler = new ColorSampler({
            win,
            clientActor: this.clientActor,
            active: this._autoColors,
            suspendEffects: () => [this._surface?.effect ?? null],
            suspendActors: () => [this._view?.actor ?? null],
            isVisible: () => this.windowVisible,
            isClosing: () => this._closing,
            isGpuFillActive: () => Boolean(
                this._view?.sampledFillActive &&
                this._surface?.topSampler?.valid),
            readGpuAverage: () =>
                this._surface?.topSampler?.readAverage?.() ?? null,
            onPalette: (palette, changed) => {
                this._appearance?.setContentColors(palette, changed);
            },
        });
        this._titlebar = new FrameTitlebar(this);

        this._fullscreenHandle = new FullscreenHandle({
            win,
            onClick: () => this.toggleCompactPopup(),
            isMenuOpen: () => Boolean(this._compactPopup?.isOpen),
            animationsEnabled: () => this.animationsEnabled,
            isDestroyed: () => this._destroyed || this._closing,
        });

        this._tileController = new TileController({
            win,
            managed: this.tileManaged,
            isDestroyed: () => this._destroyed,
            isClosing: () => this._closing,
            isDialog: () => this._isDialog,
            getWorkArea: () => this._geometry.workArea(),
            workAreaForRect: rect => this._geometry.workAreaForRect(rect),
            getReserveStrip: () => Boolean(this._mode?.reserveStrip),
            getTiledReserveStrip: () => this._geometry.tiledReserveStrip(),
            getReserved: () => Boolean(this.reserved),
            getBarHeight: () => this.height,
            getWindowFullActive: () => this.windowFullActive,
            invalidateGeometry: () => this._geometry.invalidateCache(),
            onChanged: () => this._onTileChanged(),
        });
        this._hoverController = new HoverController({
            win,
            getView: () => this._view,
            getMode: () => this._mode,
            getModeCtx: () => this._modeCtx,
            getRect: () => this._geometry.cachedFrameRect(),
            isDestroyed: () => this._destroyed,
            isClosing: () => this._closing,
            isVisible: () => this.windowVisible,
            isDragging: () => Boolean(this._dragController?.dragging),
            isHoverPollMode: () => this._geometry.currentDecision().hoverPollMode,
            isTitlebarOverlayActive: () =>
                this._geometry.currentDecision().titlebarOverlayActive,
            isTitlebarHidden: () => this._geometry.currentDecision().titlebarHidden,
            isTiledTitlebarOverride: () =>
                this._geometry.currentDecision().tiledTitlebarOverride,
            setTiledTitlebarState: (open, closing) =>
                this.setTiledTitlebarState(open, closing),
            isMenuOpen: () => this.overlayMenuOpen,
            getScale: () => this._scale,
            isFullscreenHandleActive: () => this.fullscreenHandleActive,
            onFullscreenPointer: (x, y) =>
                this._fullscreenHandle?.updatePointer(x, y),
            animationsEnabled: () => this.animationsEnabled,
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
            isWindowFullActive: () => this.windowFullActive,
            isCompactMode: () => this._geometry.compactMode(),
            isBorderMode: () => this._geometry.currentDecision().borderMode,
            onCompactMenu: () => this.toggleCompactPopup(),
            isOverlay: () => this._overlay,
            isTitlebarOverlayActive: () => this._geometry.titlebarOverlayActive(),
            isTiledTitlebarOverride: () =>
                this._geometry.currentDecision().tiledTitlebarOverride,
            getScale: () => this._scale,
            getHeight: () => this.height,
            monitorAt: (x, y) => this._geometry.monitorAt(x, y),
            monitor: () => this._geometry.monitor(),
            workArea: monitor => this._geometry.workArea(monitor),
            moveFrame: (x, y) => this.moveFrame(x, y),
            markReserved: () => {
                this.reserved = true;
            },
            getTileController: () => this._tileController,
            keyboard: options.keyboard ?? null,
        });
        this._resizeController = new ResizeController({
            win,
            constraintSupported: supportsExternalConstraint,
            getView: () => this._view,
            isDestroyed: () => this._destroyed,
            isWindowFullActive: () => this.windowFullActive,
            getWindowRect: () => this._fullscreen.windowRect,
            isCompactMode: () => this._geometry.compactMode(),
            isOverlay: () => this._overlay,
            isTitlebarOverlayActive: () => this._geometry.titlebarOverlayActive(),
            getHeight: () => this.height,
            getBorderWidth: () => this._appearance.borderWidth(),
            resizeFrame: (x, y, width, height) =>
                this._resizeFrame(x, y, width, height),
            resizeEdges: () => this._geometry.resizeEdges(),
            isTiled: () => this.tileState !== 'none',
            workAreaForRect: rect => this._geometry.workAreaForRect(rect),
            getMinSize: () => ({
                width: WINDOW_FULLSCREEN_MIN_WIDTH,
                height: WINDOW_FULLSCREEN_MIN_HEIGHT,
            }),
        });
    }

    _createView(options) {
        const win = this.win;
        this._view = new FrameView({
            win,
            clientActor: this.clientActor,
            frame: this,
            chromeOnly: this._chromeOnly,
            showIcon: this._showIcon,
            showTitle: this._showTitle,
            compactMode: this._geometry.compactMode(),
            titleText: this._titlebar.titleText(),
            appName: this._titlebar.appName(),
            controls: this._titlebar.controlOptions(),
            maximizeIcon: this._titlebar.maximizeIcon(),
            onMinimize: () => this.win.minimize(),
            onMaximize: () => this._tileController?.toggleMaximize(),
            onClose: () => this.win.delete(global.get_current_time()),
            onResizePress: (op, event, handle) => {
                this._resizeController.onResizePress(op, event, handle);
            },
            dormant: this._dormantView,
        });
        // The frame actor is a child of the client actor, so it shares the
        // client's allocation and transform. The chrome actor remains a
        // window_group sibling; a BindConstraint resolves in the same
        // allocation pass as the client, so a window moved by the compositor
        // during a grab cannot paint its chrome one frame behind its content.
        if (this._view.chrome)
            this._follow.bind(this._view.chrome.actor);

        // A CSD window keeps its own rounding shader; its mode frame only
        // provides the hover capsule, the drag and the resize strips.
        this._surface = new DecorationSurface(this.clientActor, {
            chrome: this._view.chrome,
            createEffect: !this._chromeOnly,
        });
        this._appearance = new FrameAppearance({
            win,
            isDialog: this._isDialog,
            settingsRadius: options.radius ?? CORNER_RADIUS,
            radiusOverride: Boolean(options.radiusOverride),
            cornerStyle: options.cornerStyle,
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
    }

    /** Attach actors/signals and run the first layout, focus and sync pass. */
    _start() {
        const win = this.win;
        this._titlebarWidth = 0;
        if (!this._dormantView) {
            this._titlebar.applyControlLayout();
            this._mode.build(this._modeCtx);
            this._titlebar.connectBarHandlers();
        }

        this._bindings.attach();
        this.clientActor.add_child(this._view.actor);
        this._keepFrameAboveSurface();
        // Mutter may attach the client's surface actor after the decoration
        // frame (XWayland does this once the surface is mapped). A later
        // child would paint over an overlay titlebar, hiding its controls.
        this._surfaceStackId = this._connectSurfaceStack();
        this._titlebarInputId = this._connectTitlebarInput();
        if (this._view.chrome)
            global.window_group.add_child(this._view.chrome.actor);
        this.applyTheme();

        if (!this._dormantView) {
            this.syncTileGeometry();
            this._reservation.reserve();
            if (this.tileState === 'none')
                this._tileController?.captureFloatingRect();
            this._layout();
            this.syncFocus();
            this.sync();
            this.syncHoverPolling();
            if (this._autoColors)
                this._sampler.scheduleSample(0);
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

    /** Keep the embedded decoration frame above the client surface actor. */
    _keepFrameAboveSurface() {
        const actor = this._view?.actor;
        const parent = this.clientActor;
        if (!actor || !parent)
            return;
        try {
            const children = parent.get_children?.() ?? [];
            if (children.length === 0 ||
                children[children.length - 1] === actor)
                return;
            if (typeof parent.set_child_above_sibling === 'function')
                parent.set_child_above_sibling(actor, null);
        } catch (_e) {
            // The window actor is already being disposed.
        }
    }

    _connectSurfaceStack() {
        const parent = this.clientActor;
        if (typeof parent?.connect !== 'function')
            return 0;
        try {
            return parent.connect('child-added', () => {
                if (!this._destroyed)
                    this._keepFrameAboveSurface();
            });
        } catch (_e) {
            return 0;
        }
    }

    /**
     * Route titlebar control hits from the stage capture phase.
     *
     * The embedded frame paints above the client surface, but the frame and
     * Meta.WindowActor are non-reactive, so Clutter omits them from the event
     * chain. If a window surface or another child owns the pointer target, a
     * control press could therefore bypass its St.Button entirely. The stage
     * capture handler checks the visible control rectangles, confirms the
     * picked actor belongs to this frame's client actor, and activates the
     * control on release.
     */
    _connectTitlebarInput() {
        if (typeof global.stage?.connect !== 'function')
            return 0;
        try {
            return global.stage.connect('captured-event',
                (_actor, event) => this._onTitlebarCapturedEvent(event));
        } catch (_e) {
            debugLog(`[window-tweaks] titlebar capture connect failed ${_e}`);
            return 0;
        }
    }

    _titlebarControlAt(x, y) {
        const view = this._view;
        if (this._destroyed || !view?.titlebar?.visible ||
            !view.actor?.visible || view.actor.mapped === false)
            return null;
        for (const control of view.buttons?.values() ?? []) {
            if (!control.visible || control.mapped === false)
                continue;
            try {
                const [left, top] = control.get_transformed_position();
                const [width, height] = control.get_transformed_size();
                if (width > 0 && height > 0 &&
                    x >= left && x < left + width &&
                    y >= top && y < top + height)
                    return control;
            } catch (_e) {
                // the control is being torn down
            }
        }
        return null;
    }

    _titlebarBarAt(x, y) {
        const view = this._view;
        const bar = view?.titlebar;
        if (this._destroyed || !bar?.visible || bar.mapped === false ||
            !view.actor?.visible || view.actor.mapped === false)
            return false;
        try {
            const [left, top] = bar.get_transformed_position();
            const [width, height] = bar.get_transformed_size();
            return width > 0 && height > 0 &&
                x >= left && x < left + width &&
                y >= top && y < top + height;
        } catch (_e) {
            return false;
        }
    }

    _pickedActorAt(x, y) {
        try {
            return global.stage.get_actor_at_pos(
                Clutter.PickMode.REACTIVE, x, y);
        } catch (_e) {
            return null;
        }
    }

    _cancelTitlebarPress() {
        const press = this._titlebarPress;
        this._titlebarPress = null;
        press?.control?.setPressed(false);
    }

    _onTitlebarCapturedEvent(event) {
        const type = event.type();
        if (type === Clutter.EventType.BUTTON_PRESS) {
            const button = event.get_button();
            const [x, y] = event.get_coords();
            if (this._titlebarPress)
                return Clutter.EVENT_PROPAGATE;
            if (button === 1) {
                const control = this._titlebarControlAt(x, y);
                if (control) {
                    const picked = this._pickedActorAt(x, y);
                    if (!picked ||
                        !this.clientActor?.contains?.(picked))
                        return Clutter.EVENT_PROPAGATE;
                    this._titlebarPress = {control};
                    control.setPressed(true);
                    return Clutter.EVENT_STOP;
                }
            }
            if ((button !== 1 && button !== 3) ||
                !this._titlebarBarAt(x, y))
                return Clutter.EVENT_PROPAGATE;
            // In X11 the client surface sits under an embedded frame actor
            // that Clutter omits from the reactive pick chain. Route bar
            // presses to the drag/menu handler when the surface, not our
            // frame, owns the pick.
            const picked = this._pickedActorAt(x, y);
            if (picked && this._view?.actor?.contains?.(picked))
                return Clutter.EVENT_PROPAGATE;
            if (picked && !this.clientActor?.contains?.(picked))
                return Clutter.EVENT_PROPAGATE;
            return this._dragController?.onBarPress(event) ??
                Clutter.EVENT_PROPAGATE;
        }
        const press = this._titlebarPress;
        if (!press)
            return Clutter.EVENT_PROPAGATE;
        if (type === Clutter.EventType.MOTION) {
            const [x, y] = event.get_coords();
            press.control.setPressed(
                this._titlebarControlAt(x, y) === press.control);
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.BUTTON_RELEASE) {
            const [x, y] = event.get_coords();
            const activate =
                this._titlebarControlAt(x, y) === press.control;
            this._cancelTitlebarPress();
            if (activate)
                press.control.emit('clicked', 0);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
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
        this.syncFocus();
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

    /** Window/mode context consumed by FrameAppearance and the Stylist. */
    _styleContext() {
        const win = this.win;
        const decision = this._geometry.decision();
        return {
            winId: win?.get_id?.() ?? 0,
            focused: Boolean(win?.appears_focused),
            maximized: this.maximized,
            square: Boolean(decision.square),
            compactMode: decision.compactMode,
            sliding: decision.sliding,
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

    _resizeFrame(x, y, width, height) {
        this._fullscreen.onResize(x, y, width, height);
        this._geometry.invalidateCache();
        this.win.move_resize_frame(true, x, y, width, height);
        this._geometry.invalidateCache();
    }

    /**
     * Remember the last normal rect; it is the window a later fullscreen is
     * pinned to. A dormant CSD frame still tracks it without building a view.
     */
    _layout() {
        if (this._destroyed)
            return;
        this._layoutPass.run();
        this._keepFrameAboveSurface();
    }

}
