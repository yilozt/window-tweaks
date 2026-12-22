// Feature lifecycle contract and the TrackerContext shared by features.
//
// The tracker is the composition root: it owns the window registry, tag
// tracking, frame maps and event dispatch. Non-mode responsibilities (theme
// watching, session state files, launch routing, proxies, mirrors) live in
// features/ and receive everything they need through TrackerContext, so a
// feature never imports tracker.js or frame.js.
//
// Features are registered in order and disabled in reverse order.

import {DEFAULT_CORNER_RADIUS} from '../core/defaults.js';
import {readNativeWindowTag} from '../compat/tags.js';

export class Feature {
    static id = '';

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
        frameForWindow = null,
        lookupFrame = null,
        frameForClientActor = null,
        tagForWindow = null,
    } = {}) {
        this.settings = settings;
        this.extensionPath = extensionPath;
        this.uuid = uuid;
        this.defaultHeight = defaultHeight;
        this.frames = frames;
        this.csdFrames = csdFrames;
        this.watched = watched;
        this.config = config;
        this.layout = '';
        // Frame services supplied by the tracker.
        this.frameForWindow = frameForWindow;
        this.lookupFrame = lookupFrame;
        this.frameForClientActor = frameForClientActor;
        this.tagForWindow = tagForWindow ??
            (win => readNativeWindowTag(win));
        // A disable confirmation action handed from DisableGuardFeature to
        // ProxySessionFeature: {stopProxy, relaunch} or null.
        this.pendingDisable = null;
        // Shared theme state, owned by StyleWatcherFeature.
        this.systemStyle = null;
        this.userStyle = null;
        this.accent = '';
        // Shared CSD decorator service, owned by CsdRounderFeature.
        this.csdRounder = null;
        // Window menu hook service, owned by WindowMenuFeature.
        this.windowMenu = null;
        this._features = [];
    }

    get features() {
        return this._features;
    }

    register(feature) {
        if (!feature)
            throw new TypeError('register requires a feature');
        feature.ctx = this;
        this._features.push(feature);
        return feature;
    }

    enable() {
        for (const feature of this._features)
            feature.enable(this);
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
        return this.userStyle?.metrics?.titlebarHeight ?? setting;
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
        return this.userStyle?.radius ?? this.systemStyle?.radius ??
            this.settings.get_int('corner-radius');
    }
}
