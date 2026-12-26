// Feature lifecycle contract and the TrackerContext shared by features.
//
// The tracker is the composition root: it owns the window registry, tag
// tracking, frame maps and event dispatch. Non-mode responsibilities (theme
// watching, session state files, launch routing, proxies, mirrors) live in
// features/ and receive everything they need through TrackerContext, so a
// feature never imports tracker.js or frame.js.
//
// Features are registered in order and disabled in reverse order. A feature
// declares the services it needs and owns through `static requires` and
// `static provides`; TrackerContext validates those declarations during
// enable() instead of relying on nullable shared fields.
//
// Cross-feature state is exposed through explicit contracts:
// - services (`theme`, `windowMenu`, `disableIntent`, `csdRounder`),
// - read-only window/frame/tag query helpers,
// - lifecycle events.
//
// Features never receive the tracker's raw window/frame maps.

import {DEFAULT_CORNER_RADIUS} from '../core/defaults.js';
import {normalizeCornerStyle} from '../core/cornerStyle.js';
import {readNativeWindowTag} from '../compat/tags.js';
import {FeatureServices} from './contracts.js';

export class Feature {
    static id = '';
    /** Service names that must be registered before this feature enables. */
    static requires = [];
    /** Service names registered in enable() and revoked on disable(). */
    static provides = [];

    constructor() {
        this.ctx = null;
        this.enabled = false;
    }

    get id() {
        return this.constructor.id;
    }

    enable(ctx = this.ctx) {
        this.ctx = ctx;
        this.enabled = true;
    }

    disable() {
        this.enabled = false;
    }

    /** A watched window was added, or got a frame (frame may be null). */
    onWindowAdded(_win, _frame) {}

    /** A watched window was forgotten, or lost its frame. */
    onWindowRemoved(_win, _frame) {}

    /** The extension settings were reloaded. */
    onSettingsChanged(_config) {}

    /** A frame committed a new layout rectangle. */
    onFrameLayout(_frame, _rect) {}

    /** A new computed theme style was applied to the open frames. */
    onThemeReloaded(_style) {}

    /** The Shell colour scheme or high-contrast setting changed. */
    onThemeChanged(_theme) {}

    /** A periodic tracker poll ran; features may refresh external chrome. */
    onPoll() {}

    /** Every open frame was synced with its window. */
    onSync() {}

    /** Every open frame was restacked. */
    onRestack() {}

    /** A frame toggled a chrome mode that other chrome depends on. */
    onFrameModeChanged(_frame) {}
}

export class TrackerContext {
    constructor({
        settings = null,
        extensionPath = '',
        uuid = '',
        defaultHeight = 0,
        frames = new Map(),
        csdFrames = new Map(),
        watched = new Set(),
        config = {},
        layout = '',
        frameForWindow = null,
        lookupFrame = null,
        frameForClientActor = null,
        tagForWindow = null,
        clientPidForWindow = null,
        windowRuleChanged = null,
        chromeSuppressed = null,
        services = null,
    } = {}) {
        this.settings = settings;
        this.extensionPath = extensionPath;
        this.uuid = uuid;
        this.defaultHeight = defaultHeight;
        this._frames = frames ?? new Map();
        this._csdFrames = csdFrames ?? new Map();
        this._watched = watched ?? new Set();
        this._config = config ?? {};
        this._layout = layout ?? '';
        // Frame services supplied by the tracker.
        this._frameForWindow = frameForWindow;
        this._lookupFrame = lookupFrame;
        this._frameForClientActor = frameForClientActor;
        this._tagForWindow = tagForWindow ??
            (win => readNativeWindowTag(win));
        this._clientPidForWindow = clientPidForWindow;
        this._windowRuleChanged = windowRuleChanged;
        this._chromeSuppressed = chromeSuppressed;
        this._services = new FeatureServices(services);
        this._features = [];
    }

    get config() {
        return this._config;
    }

    get layout() {
        return this._layout;
    }

    get features() {
        return [...this._features];
    }

    /** Composition-root update of the read-only settings snapshot. */
    setConfig(config) {
        this._config = config ?? {};
    }

    /** Composition-root update of the user's titlebar button layout. */
    setLayout(layout) {
        this._layout = layout ?? '';
    }

    // -- Feature services ---------------------------------------------------

    provide(name, service) {
        return this._services.provide(name, service);
    }

    require(name) {
        return this._services.require(name);
    }

    /** Optional read for services that may not be present yet. */
    getService(name) {
        return this._services.get(name);
    }

    hasService(name) {
        return this._services.has(name);
    }

    revoke(name, service) {
        return this._services.revoke(name, service);
    }

    // -- Read-only window/frame/tag queries --------------------------------

    /** Snapshot of the watched windows; changes do not touch the tracker. */
    watchedWindows() {
        return [...this._watched];
    }

    isWatched(win) {
        return this._watched.has(win);
    }

    /** Snapshot of the SSD windows that own a Frame. */
    allFrames() {
        return [...this._frames.values()];
    }

    /** Snapshot of the dormant/hover CSD frames created on demand. */
    allCsdFrames() {
        return [...this._csdFrames.values()];
    }

    /** Whether a window currently has a decorated SSD Frame. */
    isDecorated(win) {
        return this._frames.has(win);
    }

    /** Find or create the dormant CSD mode frame for a window. */
    frameForWindow(win) {
        return this._frameForWindow?.(win) ?? null;
    }

    /** Find an existing frame without creating one. */
    lookupFrame(win) {
        return this._lookupFrame?.(win) ?? null;
    }

    /** The frame/decorator that owns a client actor, if any. */
    frameForClientActor(actor) {
        return this._frameForClientActor?.(actor) ?? null;
    }

    /** The current decoration tag for a window. */
    tagForWindow(win) {
        return this._tagForWindow?.(win) ?? null;
    }

    /** The real client PID behind a proxied Wayland window, or 0. */
    clientPidForWindow(win) {
        return this._clientPidForWindow?.(win) ?? 0;
    }

    /** A feature changed a built-in rule that affects a window's frame. */
    windowRuleChanged(win) {
        this._windowRuleChanged?.(win);
    }

    /** Whether an app rule suppresses decorated chrome for a window. */
    isChromeSuppressed(win) {
        return Boolean(this._chromeSuppressed?.(win));
    }

    register(feature) {
        if (!feature)
            throw new TypeError('register requires a feature');
        if (this._features.includes(feature))
            throw new Error(`feature "${feature.id}" is already registered`);
        feature.ctx = this;
        this._features.push(feature);
        return feature;
    }

    enable() {
        for (const feature of this._features) {
            for (const name of feature.constructor.requires ?? [])
                this._services.require(name, `feature "${feature.id}"`);
            feature.enable(this);
            for (const name of feature.constructor.provides ?? []) {
                if (!this._services.has(name)) {
                    throw new Error(
                        `feature "${feature.id}" declares service ` +
                        `"${name}" but did not provide it`);
                }
            }
        }
    }

    disable() {
        for (let i = this._features.length - 1; i >= 0; i--)
            this._features[i].disable();
    }

    dispatch(event, ...args) {
        for (const feature of this._features) {
            if (!feature.enabled)
                continue;
            const fn = feature[event];
            if (typeof fn === 'function')
                fn.apply(feature, args);
        }
    }

    windowAdded(win, frame) {
        this.dispatch('onWindowAdded', win, frame);
    }

    windowRemoved(win, frame) {
        this.dispatch('onWindowRemoved', win, frame);
    }

    settingsChanged(config) {
        this.dispatch('onSettingsChanged', config);
    }

    frameLayout(frame, rect) {
        this.dispatch('onFrameLayout', frame, rect);
    }

    themeChanged(theme) {
        this.dispatch('onThemeChanged', theme);
    }

    themeReloaded(style) {
        this.dispatch('onThemeReloaded', style);
    }

    poll() {
        this.dispatch('onPoll');
    }

    syncAll() {
        this.dispatch('onSync');
    }

    restackAll() {
        this.dispatch('onRestack');
    }

    frameModeChanged(frame) {
        this.dispatch('onFrameModeChanged', frame);
    }

    /**
     * The titlebar height: the user's explicit choice, otherwise the theme's
     * `headerbar.default-decoration`/`headerbar` min-height, otherwise the
     * default. A theme is free to make a 44 px bar; the spin row takes over
     * as soon as the user changes it.
     */
    effectiveHeight() {
        const setting = this.settings?.get_int('titlebar-height') ??
            this.defaultHeight;
        if (!this.settings ||
            this.settings.get_user_value('titlebar-height') !== null)
            return setting;
        const userStyle = this.getService('theme')?.userStyle ?? null;
        return userStyle?.metrics?.titlebarHeight ?? setting;
    }

    /** Whether the user set an explicit window corner-radius override. */
    hasRadiusOverride() {
        return Boolean(this.settings &&
            this.settings.get_user_value('corner-radius') !== null);
    }

    effectiveRadius() {
        if (!this.settings)
            return this.config.radius ?? DEFAULT_CORNER_RADIUS;
        // An explicit user value wins; otherwise follow the theme.
        if (this.hasRadiusOverride())
            return this.settings.get_int('corner-radius');
        const theme = this.getService('theme');
        return theme?.userStyle?.radius ?? theme?.systemStyle?.radius ??
            this.settings.get_int('corner-radius');
    }

    /** The user's window corner shape setting. */
    effectiveCornerStyle() {
        return normalizeCornerStyle(
            this.settings?.get_string('corner-shape'));
    }
}
