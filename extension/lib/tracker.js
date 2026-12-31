// Window tracking for the Shell frame backend.
//
// The decoration proxy tags exactly the toplevels that asked for server-side
// decoration. This tracker watches for that tag, creates one Frame per tagged
// window and keeps it stacked directly below the client's window actor.
//
// Nothing here changes a client that is not tagged: CSD windows stay normal
// Mutter windows. The fullscreen-to-window menu entry can still create a
// dormant mode frame for an untagged CSD window on demand.

import {debugLog, setDebugLogging} from './infra/log.js';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {normalizeCornerStyle} from './core/cornerStyle.js';
import {DEFAULT_CORNER_RADIUS, DEFAULT_TITLEBAR_HEIGHT}
    from './core/defaults.js';
import {TAG_SSD} from './core/tags.js';
import {hasMode, normalizeChromeMode, normalizeMaximizedTitlebarMode}
    from './modes/registry.js';
import {connectThemeSignals, disconnectThemeSignals}
    from './compat/theme.js';
import {VirtualKeyboard} from './compat/keyboard.js';
import {supportsX11Decorations} from './compat/tags.js';
import {supportsExternalConstraint, isX11Window}
    from './compat/window.js';
import {createWindowTagSource} from './features/proxyTags/index.js';
import {Frame} from './frame.js';
import {TrackerContext} from './features/feature.js';
import {StyleWatcherFeature} from './features/styleWatcher.js';
import {WindowListFeature} from './features/windowList.js';
import {SteamGamesFeature} from './features/steamGames/index.js';
import {builtinChromeMode} from './features/steamGames/detect.js';
import {WindowMenuFeature} from './features/windowMenu.js';
import {TileMenuFeature} from './features/tileMenu.js';
import {TileKeysFeature} from './features/tileKeys.js';
import {LaunchRouteFeature} from './features/proxy/launchRouteFeature.js';
import {WindowFullscreenFeature} from './features/windowFullscreen.js';
import {WindowSettingsFeature} from './features/windowSettings.js';
import {DisableGuardFeature} from './features/disableGuard/index.js';
import {ProxySessionFeature} from './features/proxy/sessionFeature.js';
import {X11DecorationsFeature} from './features/x11Decorations/index.js';
import {
    x11DialogWatchAllowed,
    x11DialogWatchBypass,
} from './features/x11Decorations/gating.js';
import {
    setX11InputExclusion,
    subscribeX11DecorationsState,
    x11HelperAlive,
} from './features/x11Decorations/process.js';
import {CsdRounderFeature} from './features/csdRounder/index.js';
import {OverviewMirrorFeature} from './features/overviewMirror/index.js';
import {WorkspaceAnimationFeature} from './features/workspaceAnimation/index.js';

// Window state, geometry, focus, tag and workspace changes are signal-driven.
// The poll is a slow safety net for untagged windows and missed state, not a
// per-150 ms full sync/layout/restack of every managed window. Tag matching
// is push-driven from the proxy channel. Position/size changes mark only that
// window dirty for the next poll, and the full fallback sync stays at a low
// rate (5 s) so steady-state idle work is just the timeout itself.
const POLL_MS = 1000;
const FALLBACK_SYNC_TICKS = 5;
const TAG_TIMEOUT_US = 5_000_000;
const X11_DECORATED_GRACE_MS = 300;
// Fullscreen to Window is only registered when the runtime exposes a usable
// Meta.ExternalConstraint rectangle setter; unsupported Shells skip both its
// menu entry and its panel-visibility hook. The X11 helper runs on every
// supported Shell (46-51): 46-48 deliver its tags over the tag channel.
const FEATURE_CLASSES = [
    StyleWatcherFeature,
    WindowListFeature,
    SteamGamesFeature,
    LaunchRouteFeature,
    WindowMenuFeature,
    TileMenuFeature,
    TileKeysFeature,
    ...(supportsExternalConstraint ? [WindowFullscreenFeature] : []),
    WindowSettingsFeature,
    DisableGuardFeature,
    ProxySessionFeature,
    ...(supportsX11Decorations ? [X11DecorationsFeature] : []),
    CsdRounderFeature,
    WorkspaceAnimationFeature,
    OverviewMirrorFeature,
];

function globToRegExp(glob) {
    const escaped = String(glob)
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');
    return new RegExp(`^${escaped}$`, 'i');
}

export class FrameTracker {
    constructor(settings, extensionPath, uuid = '') {
        this._settings = settings;
        this._extensionPath = extensionPath;
        this._uuid = uuid;
        this._context = null;
        this._keyboard = null;
        this._layout = '';
        this._colorToken = 0;
        this._destroyed = false;
        this._x11DialogWatch = false;
        this._x11HelperAlive = false;
        this._settingsId = 0;
        this._maximizedTitlebarId = 0;
        this._unsubscribeX11State = null;
        this._decoratedGraceTimers = new Map();
        this._config = {
            chromeMode: 'always',
            height: DEFAULT_TITLEBAR_HEIGHT,
            radius: DEFAULT_CORNER_RADIUS,
            radiusOverride: false,
            cornerStyle: 'round',
            showIcon: true,
            showTitle: true,
            autoColors: false,
            autoHide: true,
            maximizedTitlebarMode: 'inherit',
            steamGames: true,
            rules: [],
        };
    }

    /** A frame found without creating one. */
    lookupFrame(win) {
        return this._frames?.get(win) ?? this._csdFrames?.get(win) ?? null;
    }

    /**
     * The clone decorator for a client actor: its Frame for SSD/active CSD
     * mode frames, otherwise the CSD rounder chrome for a CSD window. */
    _frameForClientActor(actor) {
        for (const frame of this._frames?.values() ?? []) {
            if (frame.clientActor === actor && !frame.destroyed)
                return frame;
        }
        for (const frame of this._csdFrames?.values() ?? []) {
            if (frame.clientActor === actor && !frame.destroyed &&
                frame.chromeActive)
                return frame;
        }
        const rounder = this._context?.getService('csdRounder') ?? null;
        return rounder?.decoratorForActor?.(actor) ?? null;
    }

    /**
     * The frame for the window menu entry. An SSD window already has one.
     * Any other window gets a dormant mode frame on first use: no actor, no
     * effect and no geometry until the entry turns the mode on, so its own
     * chrome and rounding stay untouched. Fullscreen-to-window only needs a
     * Meta.Window and the Shell actors, so an untagged CSD window launched
     * outside the proxy works as well as a tagged one.
     */
    frameForWindow(win) {
        const frame = this.lookupFrame(win);
        if (frame)
            return frame;
        return this._csdFrameFor(win);
    }

    _isWindowMenuOpenFor(win) {
        return Boolean(this._context?.getService?.('windowMenu')
            ?.isOpenFor?.(win));
    }

    _csdFrameFor(win) {
        if (this._destroyed || !this._frames || !this._watched.has(win))
            return null;
        if (this._tag(win) === TAG_SSD ||
            this._ruleFor(win)?.chrome === 'none')
            return null;
        const actor = win.get_compositor_private();
        if (!actor)
            return null;
        const theme = this._context.getService('theme');
        const frame = new Frame(win, actor, {
            ...this._config,
            height: this._context.effectiveHeight(),
            radius: this._context.effectiveRadius(),
            radiusOverride: this._context.hasRadiusOverride(),
            cornerStyle: this._context.effectiveCornerStyle(),
            chromeMode: 'hover-transparent',
            autoHide: true,
            csdChrome: true,
            autoColors: false,
            systemStyle: theme?.systemStyle ?? null,
            baseStyle: null,
            layout: this._layout,
            keyboard: this._keyboard,
            onInputShape: rects => this._syncX11InputShape(win, rects),
            onModeChanged: () => this._context.frameModeChanged(null),
            isWindowMenuOpen: () => this._isWindowMenuOpenFor(win),
        });
        frame.applyUserStyle(theme?.userStyle ?? null);
        this._csdFrames.set(win, frame);
        this._context.windowAdded(win, frame);
        debugLog(`[window-tweaks] csd frame ${win.get_id()} ` +
            `"${win.get_title() ?? ''}"`);
        return frame;
    }

    _loadSettings() {
        if (!this._settings)
            return;
        let rules = [];
        try {
            const parsed = JSON.parse(this._settings.get_string('app-rules'));
            if (Array.isArray(parsed)) {
                rules = parsed
                    .filter(rule => rule && typeof rule.glob === 'string')
                    .map(rule => ({
                        glob: globToRegExp(rule.glob),
                        chrome: rule.chrome === 'none' ||
                            hasMode(rule.chrome)
                            ? rule.chrome
                            : 'full',
                        colors: rule.colors !== false,
                        autoHide: typeof rule.autoHide === 'boolean'
                            ? rule.autoHide
                            : null,
                    }));
            }
        } catch (e) {
            debugLog(`[window-tweaks] ignoring app-rules: ${e}`);
        }
        let maximizedTitlebarMode = 'inherit';
        try {
            maximizedTitlebarMode = normalizeMaximizedTitlebarMode(
                this._settings.get_string('maximized-titlebar-mode'));
        } catch (_e) {
            // Older schemas may not have the key yet.
        }
        this._config = {
            chromeMode: normalizeChromeMode(
                this._settings.get_string('chrome-mode')),
            height: this._context.effectiveHeight(),
            radius: this._context.effectiveRadius(),
            radiusOverride: this._context.hasRadiusOverride(),
            cornerStyle: normalizeCornerStyle(
                this._settings.get_string('corner-shape')),
            showIcon: this._settings.get_boolean('show-icon'),
            showTitle: this._settings.get_boolean('show-title'),
            autoColors: this._settings.get_boolean('auto-colors'),
            autoHide: this._settings.get_boolean(
                'hover-transparent-auto-hide'),
            maximizedTitlebarMode,
            steamGames: this._settings.get_boolean('steam-games'),
            rules,
        };
        if (this._context)
            this._context.setConfig(this._config);
    }

    _ruleFor(win) {
        if (this._config.rules.length === 0)
            return null;
        const ids = [
            win.get_wm_class?.(),
            win.get_wm_class_instance?.(),
            win.get_gtk_application_id?.(),
            win.get_sandboxed_app_id?.(),
        ].filter(Boolean);
        for (const rule of this._config.rules) {
            if (ids.some(id => rule.glob.test(id)))
                return rule;
        }
        return null;
    }

    /** Global sampling, unless the matched app rule opts that window out. */
    _autoColorsFor(win) {
        if (!this._config.autoColors)
            return false;
        return this._ruleFor(win)?.colors !== false;
    }

    /** A built-in rule is the fallback for a recognized application class. */
    _builtinRuleFor(win) {
        return this._context?.getService('steamGames')?.ruleFor?.(win) ??
            null;
    }

    /**
     * The effective chrome mode: a user rule with an explicit mode wins, then
     * a built-in rule, then the global mode. `full` keeps the default path.
     */
    _chromeModeFor(win) {
        const chrome = this._ruleFor(win)?.chrome;
        if (hasMode(chrome))
            return chrome;
        const builtin = builtinChromeMode(this._builtinRuleFor(win),
            this._config.chromeMode);
        if (hasMode(builtin))
            return builtin;
        return this._config.chromeMode;
    }

    /**
     * Auto-hide for the transparent titlebar. A user rule's explicit choice
     * wins; an explicit mode follows the global setting; the built-in rule
     * supplies its own default when it owns the mode.
     */
    _autoHideFor(win) {
        const rule = this._ruleFor(win);
        if (typeof rule?.autoHide === 'boolean')
            return rule.autoHide;
        if (rule && (hasMode(rule.chrome) || rule.chrome === 'none'))
            return this._config.autoHide;
        const builtin = this._builtinRuleFor(win);
        if (builtin && typeof builtin.autoHide === 'boolean')
            return builtin.autoHide;
        return this._config.autoHide;
    }

    _applyWindowSettings(win, frame) {
        frame.setSettings({
            ...this._config,
            chromeMode: this._chromeModeFor(win),
            autoColors: this._autoColorsFor(win),
            autoHide: this._autoHideFor(win),
        });
    }

    _clientPidFor(win) {
        return this._tagSource?.clientPidFor?.(win) ||
            (Number(win.get_pid?.() ?? 0) || 0);
    }

    _onWindowRuleChanged(win) {
        if (this._destroyed || !this._watched.has(win))
            return;
        const frame = this._frames?.get(win);
        if (frame)
            this._applyWindowSettings(win, frame);
    }

    _onSettingsChanged() {
        this._syncDebugLogging();
        const token = this._settings?.get_int('resample-colors') ?? 0;
        const resample = token !== this._colorToken;
        this._colorToken = token;
        this._loadSettings();
        for (const [win, frame] of [...this._frames]) {
            if (this._ruleFor(win)?.chrome === 'none') {
                this._cancelDecoratedGrace(win);
                this._frames.delete(win);
                this._context.windowRemoved(win, frame);
                frame.release();
                debugLog(`[window-tweaks] drop ${win.get_id()} rule`);
                continue;
            }
            this._applyWindowSettings(win, frame);
            if (resample)
                frame.resampleColors();
        }
        for (const [win, frame] of [...(this._csdFrames ?? [])]) {
            if (this._ruleFor(win)?.chrome === 'none') {
                this._csdFrames.delete(win);
                this._context.windowRemoved(win, frame);
                frame.release();
                continue;
            }
            frame.setSettings({
                height: this._config.height,
                radius: this._config.radius,
                radiusOverride: this._config.radiusOverride,
                cornerStyle: this._config.cornerStyle,
                showIcon: this._config.showIcon,
                showTitle: this._config.showTitle,
                autoColors: false,
            });
        }
        this._context.settingsChanged(this._config);
        // A setting change can start the X11 helper after a dialog was
        // skipped; rescan only after the feature dispatch started it.
        this._syncX11DialogWatch();
        // A rule that was removed or changed to "full" may decorate a window
        // again; clear the skip marks and re-evaluate every watched window.
        for (const win of this._watched) {
            this._skipped.delete(win);
            this._maybeDecorate(win);
        }
    }

    enable() {
        this._frames = new Map();
        this._csdFrames = new Map();
        this._keyboard = new VirtualKeyboard();
        this._watched = new Set();
        this._seenAt = new Map();
        this._skipped = new Set();
        this._dirty = new Set();
        this._decoratedGraceTimers.clear();
        this._pollTicks = 0;
        this._sessionLocked = Boolean(Main.sessionMode.isLocked);
        this._syncDebugLogging();
        this._layout = this._readLayout();
        this._tagSource = createWindowTagSource({
            onChange: changed => this._applyTagChanges(changed),
        });
        this._tagSource.enable();
        this._context = new TrackerContext({
            settings: this._settings,
            extensionPath: this._extensionPath,
            uuid: this._uuid,
            defaultHeight: DEFAULT_TITLEBAR_HEIGHT,
            frames: this._frames,
            csdFrames: this._csdFrames,
            watched: this._watched,
            config: this._config,
            layout: this._layout,
            frameForWindow: win => this.frameForWindow(win),
            lookupFrame: win => this.lookupFrame(win),
            frameForClientActor: actor => this._frameForClientActor(actor),
            tagForWindow: win => this._tag(win),
            clientPidForWindow: win => this._clientPidFor(win),
            windowRuleChanged: win => this._onWindowRuleChanged(win),
            chromeSuppressed: win => this._ruleFor(win)?.chrome === 'none',
        });
        this._loadSettings();
        this._colorToken = this._settings?.get_int('resample-colors') ?? 0;

        // Register and enable the non-mode features in dependency order. The
        // context validates each feature's required/provided services.
        for (const FeatureClass of FEATURE_CLASSES)
            this._context.register(new FeatureClass());
        this._context.enable();
        // Initialize after features enable so the X11 helper already spawned;
        // later helper liveness transitions notify this subscription.
        this._x11DialogWatch = this._x11DialogWatchAllowed();
        this._x11HelperAlive = x11HelperAlive();
        this._unsubscribeX11State = subscribeX11DecorationsState(
            () => this._onX11DecorationsStateChanged());
        this._config.radius = this._context.effectiveRadius();
        this._config.radiusOverride = this._context.hasRadiusOverride();
        this._config.cornerStyle = this._context.effectiveCornerStyle();
        this._context.setConfig(this._config);

        const monitorManager = global.backend.get_monitor_manager();
        this._signals = [
            [global.display, global.display.connect('window-created',
                (_display, win) => this._watch(win))],
            [global.display, global.display.connect('restacked',
                () => this._restackAll())],
            // A monitor plugged in or removed changes the scale, the work
            // area and possibly the window's monitor without a size change;
            // re-lay the frames even when no window signal follows. The
            // signal lives on the monitor manager, not on the display.
            [monitorManager, monitorManager.connect('monitors-changed',
                () => this._syncAll())],
            // The active workspace changes before the switch animation and
            // again the window actors flip their visibility as it ends; sync
            // the frames in the same turn instead of waiting for the poll.
            [global.workspace_manager,
                global.workspace_manager.connect('active-workspace-changed',
                    () => this._syncAll())],
            [Main.overview, Main.overview.connect('showing',
                () => this._syncAll())],
            [Main.overview, Main.overview.connect('hidden',
                () => this._syncAll())],
            // The extension stays enabled on the lock screen. Cached
            // offscreen effect buffers can outlive the stage state they were
            // rendered for, so rebuild them once the desktop is back.
            [Main.sessionMode, Main.sessionMode.connect('updated',
                () => this._onSessionModeUpdated())],
        ];
        try {
            const id = global.workspace_manager.connect(
                'workareas-changed', () => this._syncAll());
            this._signals.push([global.workspace_manager, id]);
        } catch (_e) {
            // Shells without the signal still sync on monitor/workspace events.
        }

        this._settingsId = this._settings?.connect('changed',
            (_settings, key) => {
                if (key === 'maximized-titlebar-mode')
                    return;
                this._onSettingsChanged();
            });
        try {
            this._maximizedTitlebarId = this._settings?.connect(
                'changed::maximized-titlebar-mode',
                () => this._onSettingsChanged());
        } catch (_e) {
            this._maximizedTitlebarId = 0;
        }

        const themeSettings = St.Settings.get();
        this._themeSignals = connectThemeSignals(themeSettings,
            () => this._onThemeChanged());

        // The system's titlebar layout lives outside the extension schema, so
        // watch it separately; a change re-places the open controls at once.
        this._layoutSettings = null;
        this._layoutId = 0;
        try {
            this._layoutSettings = Gio.Settings.new(
                'org.gnome.desktop.wm.preferences');
            this._layoutId = this._layoutSettings.connect(
                'changed::button-layout', () => {
                    this._layout = this._readLayout();
                    this._context.setLayout(this._layout);
                    for (const frame of this._frames?.values() ?? [])
                        frame.setLayout(this._layout);
                    debugLog(`[window-tweaks] button-layout ` +
                        `"${this._layout}"`);
                });
        } catch (_e) {
            // Headless or non-GNOME sessions may not ship the schema.
        }

        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            this._poll();
            return GLib.SOURCE_CONTINUE;
        });

        for (const win of global.display.list_all_windows())
            this._watch(win);

        debugLog('[window-tweaks] enabled');
    }

    /** Whether detailed diagnostics are forwarded to the journal. */
    _syncDebugLogging() {
        const enabled = GLib.getenv('SSD_FRAME_DEBUG') === '1' ||
            Boolean(this._settings?.get_boolean('debug-logging'));
        setDebugLogging(enabled);
    }

    /** The user's GTK titlebar layout (the same string GNOME Tweaks edits). */
    _readLayout() {
        try {
            return this._layoutSettings?.get_string('button-layout') ??
                Gio.Settings.new('org.gnome.desktop.wm.preferences')
                    .get_string('button-layout') ?? '';
        } catch (_e) {
            return '';
        }
    }

    _onThemeChanged() {
        if (this._destroyed)
            return;
        this._context.themeChanged(St.Settings.get());
    }

    destroy() {
        this._destroyed = true;
        this._unsubscribeX11State?.();
        this._unsubscribeX11State = null;
        this._x11DialogWatch = false;
        this._clearDecoratedGrace();
        // Windows outlive the extension: drop their handlers before the
        // frames go, or a later signal would reach a half-torn-down tracker.
        for (const win of this._watched) {
            try {
                win.disconnectObject(this);
            } catch (_e) {
                // already gone
            }
        }
        disconnectThemeSignals(this._themeSignals);
        this._themeSignals = [];
        if (this._layoutSettings && this._layoutId) {
            this._layoutSettings.disconnect(this._layoutId);
            this._layoutId = 0;
        }
        this._layoutSettings = null;
        if (this._settingsId) {
            this._settings.disconnect(this._settingsId);
            this._settingsId = 0;
        }
        if (this._maximizedTitlebarId) {
            this._settings.disconnect(this._maximizedTitlebarId);
            this._maximizedTitlebarId = 0;
        }
        this._context.disable();
        this._tagSource?.disable();
        this._tagSource = null;
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        for (const [obj, id] of this._signals) {
            try {
                obj.disconnect(id);
            } catch (_e) {
                // already gone
            }
        }
        this._signals = [];

        // A disabled extension must leave every client where Mutter had it.
        // release() also destroys the frame, unlike a bare destroy().
        for (const frame of this._frames.values())
            frame.release();
        this._frames.clear();
        for (const frame of this._csdFrames?.values() ?? [])
            frame.release();
        this._csdFrames?.clear();
        this._watched.clear();
        this._seenAt.clear();
        this._skipped.clear();
        this._dirty.clear();
        this._keyboard?.destroy();
        this._keyboard = null;
        debugLog('[window-tweaks] disabled');
        setDebugLogging(false);
    }

    _watch(win) {
        if (this._watched.has(win))
            return;
        const type = win.get_window_type();
        if (type !== Meta.WindowType.NORMAL &&
            type !== Meta.WindowType.DIALOG &&
            type !== Meta.WindowType.MODAL_DIALOG)
            return;
        // Mutter marks transient X11 dialogs skip-taskbar; the helper ignores
        // parentless dialogs, so bypass that only when the dialog has a
        // resolving transient parent and takeover is actually available.
        let x11Dialog = false;
        if (isX11Window(win) &&
            (type === Meta.WindowType.DIALOG ||
                type === Meta.WindowType.MODAL_DIALOG)) {
            let transient = false;
            try {
                transient = Boolean(win.get_transient_for?.());
            } catch (_e) {
                // A closing window may refuse the query.
            }
            x11Dialog = x11DialogWatchBypass({
                ...this._x11DialogWatchOptions(),
                transient,
            });
        }
        if (win.is_override_redirect() ||
            (!x11Dialog && win.is_skip_taskbar()))
            return;

        this._watched.add(win);
        this._seenAt.set(win, GLib.get_monotonic_time());

        win.connectObject(
            'shown', () => {
                this._tagSource?.refreshWindow(win);
                this._maybeDecorate(win);
            },
            'notify::tag', () => this._onTag(win),
            'notify::decorated', () => this._onDecorated(win),
            'notify::title', () => this._onWindowInfoChanged(win),
            'notify::wm-class', () => this._onWindowInfoChanged(win),
            'notify::gtk-application-id', () => this._onWindowInfoChanged(win),
            'position-changed', () => this._markDirty(win),
            'size-changed', () => this._markDirty(win),
            'unmanaged', () => this._forget(win),
            this);
        this._tagSource?.addWindow(win);

        this._maybeDecorate(win);
        if (!this._frames.has(win) && !this._csdFrames.has(win))
            this._context.windowAdded(win, null);
    }

    _x11DialogWatchOptions() {
        return {
            enabled: this._settings?.get_boolean('x11-decorations') === true,
            supported: supportsX11Decorations,
            available: x11HelperAlive(),
        };
    }

    _x11DialogWatchAllowed() {
        return x11DialogWatchAllowed(this._x11DialogWatchOptions());
    }

    _onX11DecorationsStateChanged() {
        if (this._destroyed)
            return;
        const alive = x11HelperAlive();
        if (alive && !this._x11HelperAlive) {
            for (const [win, frame] of this._frames) {
                if (isX11Window(win))
                    frame.resyncInputShape();
            }
            for (const [win, frame] of this._csdFrames ?? []) {
                if (isX11Window(win))
                    frame.resyncInputShape();
            }
        }
        this._x11HelperAlive = alive;
        this._syncX11DialogWatch();
    }

    /**
     * A skipped transient X11 dialog can already exist when takeover becomes
     * eligible (setting enabled or helper restarted). Rescan while the
     * eligibility transition is false-to-true and rely on `_watch`'s set guard
     * to keep the scan idempotent.
     */
    _syncX11DialogWatch() {
        const allowed = this._x11DialogWatchAllowed();
        const previous = this._x11DialogWatch;
        this._x11DialogWatch = allowed;
        if (!allowed || previous)
            return;
        for (const win of global.display.list_all_windows())
            this._watch(win);
    }

    _armDecoratedGrace(win) {
        if (this._decoratedGraceTimers.has(win))
            return;
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            X11_DECORATED_GRACE_MS, () => {
                this._decoratedGraceTimers.delete(win);
                if (this._destroyed || !this._watched.has(win))
                    return GLib.SOURCE_REMOVE;
                if (!isX11Window(win) || !win.decorated ||
                    this._tag(win) !== TAG_SSD)
                    return GLib.SOURCE_REMOVE;
                this._dropFrame(win, 'decorated timeout');
                this._maybeDecorate(win);
                return GLib.SOURCE_REMOVE;
            });
        this._decoratedGraceTimers.set(win, id);
    }

    _cancelDecoratedGrace(win) {
        const id = this._decoratedGraceTimers.get(win);
        if (!id)
            return;
        GLib.source_remove(id);
        this._decoratedGraceTimers.delete(win);
    }

    _clearDecoratedGrace() {
        for (const id of this._decoratedGraceTimers.values())
            GLib.source_remove(id);
        this._decoratedGraceTimers.clear();
    }

    _dropFrame(win, reason) {
        this._cancelDecoratedGrace(win);
        const frame = this._frames.get(win);
        if (!frame)
            return;
        this._frames.delete(win);
        this._context.windowRemoved(win, frame);
        frame.release();
        debugLog(`[window-tweaks] drop ${win.get_id()} ${reason}`);
        // Losing the SSD frame does not end the window's watch: a CSD window
        // or a runtime tag removal still needs the rounder after features
        // treated windowRemoved as a frame loss. Re-announce the watched
        // window so support features re-evaluate it.
        if (this._watched.has(win) && !this._destroyed)
            this._context.windowAdded(win, null);
    }

    _onTag(win) {
        const tag = this._tag(win);
        if (tag !== TAG_SSD)
            this._dropFrame(win, `tag=${tag ?? 'none'}`);
        const csdFrame = this._csdFrames?.get(win);
        if (csdFrame && tag === TAG_SSD) {
            this._csdFrames.delete(win);
            this._context.windowRemoved(win, csdFrame);
            csdFrame.release();
        }
        if (tag === TAG_SSD)
            this._skipped.delete(win);
        this._maybeDecorate(win);
    }

    _onDecorated(win) {
        if (!isX11Window(win))
            return;
        const tag = this._tag(win);
        const alive = x11HelperAlive();
        // A client rewriting its motif hints can briefly raise decorated while
        // the live helper re-forces them; keep the frame during a short grace
        // so a healthy helper does not flicker. If decorated stays true (the
        // helper is hung/SIGSTOPped) or the helper is stopping/dead, drop the
        // Shell frame instead of stacking two titlebars.
        if (tag !== TAG_SSD || !alive) {
            this._cancelDecoratedGrace(win);
            this._dropFrame(win, 'decorated');
        } else if (win.decorated) {
            this._armDecoratedGrace(win);
        } else {
            this._cancelDecoratedGrace(win);
        }
        this._maybeDecorate(win);
    }

    _tag(win) {
        return this._tagSource?.tagFor(win) ?? null;
    }

    _onWindowInfoChanged(win) {
        if (!this._watched.has(win))
            return;
        this._tagSource?.refreshWindow(win);
    }

    _markDirty(win) {
        if (this._watched.has(win))
            this._dirty.add(win);
    }

    _applyTagChanges(changed) {
        for (const win of changed) {
            if (this._watched.has(win))
                this._onTag(win);
        }
    }

    _maybeDecorate(win) {
        if (this._frames.has(win) || this._skipped.has(win))
            return;
        if (this._tag(win) !== TAG_SSD)
            return;
        if (isX11Window(win) && win.decorated)
            return;

        const actor = win.get_compositor_private();
        if (!actor)
            return;

        const rule = this._ruleFor(win);
        if (rule?.chrome === 'none') {
            this._skipped.add(win);
            debugLog(`[window-tweaks] skip ${win.get_id()} by app rule`);
            return;
        }

        const rect = win.get_frame_rect();
        if (rect.width < 120 || rect.height < 80)
            return;

        const theme = this._context.getService('theme');
        const frame = new Frame(win, actor, {
            ...this._config,
            height: this._context.effectiveHeight(),
            radius: this._context.effectiveRadius(),
            radiusOverride: this._context.hasRadiusOverride(),
            cornerStyle: this._context.effectiveCornerStyle(),
            chromeMode: this._chromeModeFor(win),
            autoColors: this._config.autoColors && rule?.colors !== false,
            autoHide: this._autoHideFor(win),
            systemStyle: theme?.systemStyle ?? null,
            baseStyle: null,
            layout: this._layout,
            keyboard: this._keyboard,
            onInputShape: rects => this._syncX11InputShape(win, rects),
            isWindowMenuOpen: () => this._isWindowMenuOpenFor(win),
        });
        frame.applyUserStyle(theme?.userStyle ?? null);
        this._frames.set(win, frame);
        frame.restack();
        this._context.windowAdded(win, frame);
    }

    _syncX11InputShape(win, rects) {
        if (!isX11Window(win))
            return;
        let xid = 0;
        try {
            xid = Number(win.xwindow) || 0;
        } catch (_e) {
            return;
        }
        if (xid > 0)
            setX11InputExclusion(xid, rects);
    }

    _forget(win) {
        this._cancelDecoratedGrace(win);
        this._tagSource?.removeWindow(win);
        this._watched.delete(win);
        this._seenAt.delete(win);
        this._skipped.delete(win);
        this._dirty.delete(win);
        const frame = this._frames.get(win);
        if (frame) {
            this._frames.delete(win);
            frame.destroy();
        }
        const csdFrame = this._csdFrames?.get(win);
        if (csdFrame) {
            this._csdFrames.delete(win);
            csdFrame.destroy();
        }
        this._context.windowRemoved(win, frame ?? csdFrame ?? null);
    }

    _poll() {
        const now = GLib.get_monotonic_time();
        for (const win of this._watched) {
            if (this._frames.has(win) || this._csdFrames?.has(win) ||
                this._skipped.has(win))
                continue;
            if (this._tag(win) === TAG_SSD) {
                this._maybeDecorate(win);
                continue;
            }
            const seen = this._seenAt.get(win) ?? now;
            if (now - seen > TAG_TIMEOUT_US) {
                this._skipped.add(win);
                debugLog(`[window-tweaks] skip ${win.get_id()} ` +
                    'no tag after 5 s');
            }
        }
        if (this._dirty.size > 0) {
            const dirty = [...this._dirty];
            this._dirty.clear();
            for (const win of dirty) {
                if (!this._watched.has(win))
                    continue;
                const frame = this._frames.get(win) ??
                    this._csdFrames?.get(win);
                if (frame && !frame.destroyed)
                    frame.sync();
            }
        }
        this._context.poll();
        // Normal state changes are handled by their signals; sync and
        // restack only as slow anomaly fallbacks. Managed frames do not get
        // an unconditional layout/stack scan on every poll tick.
        const tick = ++this._pollTicks;
        if (tick % FALLBACK_SYNC_TICKS === 0)
            this._syncAll({restack: false});
    }

    _syncAll({restack = true} = {}) {
        const canRestack = restack && !Main.overview.visible;
        for (const frame of this._frames.values()) {
            frame.sync();
            // Window actors are reparented during the overview transition;
            // put the frame back under its client once they return.
            if (canRestack)
                frame.restack();
        }
        for (const frame of this._csdFrames?.values() ?? []) {
            frame.sync();
            if (canRestack)
                frame.restack();
        }
        this._context.syncAll();
    }

    _onSessionModeUpdated() {
        if (this._destroyed)
            return;
        const locked = Boolean(Main.sessionMode.isLocked);
        const unlocked = this._sessionLocked && !locked;
        this._sessionLocked = locked;
        if (!unlocked)
            return;
        for (const frame of this._frames.values())
            frame.refreshEffects();
        for (const frame of this._csdFrames?.values() ?? [])
            frame.refreshEffects();
        this._context.getService('csdRounder')?.refreshEffects?.();
    }

    _restackAll() {
        for (const frame of this._frames.values())
            frame.restack();
        for (const frame of this._csdFrames?.values() ?? [])
            frame.restack();
        this._context.restackAll();
    }
}
