// Window tracking for the Shell frame backend.
//
// The decoration proxy tags exactly the toplevels that asked for server-side
// decoration. This tracker watches for that tag, creates one Frame per tagged
// window and keeps it stacked directly below the client's window actor.
//
// Nothing here changes a client that is not tagged: CSD windows stay normal
// Mutter windows.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Frame, TAG_CSD, TAG_SSD, TITLEBAR_HEIGHT} from './frame.js';
import {DisableGuard, captureRelaunch, scheduleRelaunch}
    from './disableGuard.js';
import {LaunchRoute} from './launchRoute.js';
import {SessionProxy, stopSessionProxy} from './proxyProcess.js';
import {readyFile, windowListFile} from './sessionStatus.js';
import {WindowFullscreenFeature} from './windowFullscreen.js';
import {computeChromeStyle, readUserCss} from './userStyle.js';
import {CsdRounder} from './csdRounder.js';
import {OverviewMirror} from './overviewMirror.js';
import {WorkspaceAnimationMirror} from './workspaceAnimation.js';
import {readLibadwaitaStyle} from './adwaitaStyle.js';
import {systemAccent} from './accent.js';

const POLL_MS = 150;
const TAG_TIMEOUT_US = 5_000_000;
const READY_REFRESH_SECONDS = 30;
const WINDOWS_WRITE_DELAY_MS = 250;
// A file monitor reports a write several times (truncate, write, close); a
// short delay folds those events into one probe and one style pass.
const STYLE_RELOAD_MS = 400;
const RULE_CHROME_MODES = new Set(['always', 'border', 'sliding', 'capsule']);

function globToRegExp(glob) {
    const escaped = String(glob)
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');
    return new RegExp(`^${escaped}$`, 'i');
}

export class FrameTracker {
    constructor(settings, extensionPath) {
        this._settings = settings;
        this._extensionPath = extensionPath;
        this._systemStyle = null;
        this._systemStyleMonitors = new Map();
        this._systemStyleReloadId = 0;
        this._layout = '';
        this._colorToken = 0;
        this._windowsId = 0;
        this._destroyed = false;
        this._windowFullscreen = new WindowFullscreenFeature(
            win => this.frameForWindow(win),
            win => this.lookupFrame(win));
        this._config = {
            chromeMode: 'always',
            height: TITLEBAR_HEIGHT,
            radius: 12,
            showTitle: true,
            autoColors: false,
            rules: [],
        };
        this._pendingDisable = null;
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
            if (frame.clientActor === actor && !frame._destroyed)
                return frame;
        }
        for (const frame of this._csdFrames?.values() ?? []) {
            if (frame.clientActor === actor && !frame._destroyed &&
                frame._chromeActive)
                return frame;
        }
        return this._csdRounder?.decoratorForActor?.(actor) ?? null;
    }

    /**
     * The frame for the window menu entry. An SSD window already has one.
     * A CSD window gets a dormant mode frame on first use: no actor, no
     * effect and no geometry until the entry turns the mode on, so its own
     * chrome and rounding stay untouched.
     */
    frameForWindow(win) {
        const frame = this.lookupFrame(win);
        if (frame)
            return frame;
        return this._csdFrameFor(win);
    }

    _csdFrameFor(win) {
        if (this._destroyed || !this._frames || !this._watched.has(win))
            return null;
        if (this._tag(win) !== TAG_CSD || this._ruleFor(win)?.chrome === 'none')
            return null;
        const actor = win.get_compositor_private();
        if (!actor)
            return null;
        const frame = new Frame(win, actor, {
            ...this._config,
            height: this._effectiveHeight(),
            chromeMode: 'hover-transparent',
            csdChrome: true,
            autoColors: false,
            systemStyle: this._systemStyle,
            baseStyle: null,
            layout: this._layout,
            accent: this._accent,
            onModeChanged: () => this._csdRounder?.resync(),
        });
        frame.applyUserStyle(this._userStyle);
        this._csdFrames.set(win, frame);
        console.log(`[ssd-frame-shell] csd frame ${win.get_id()} ` +
            `"${win.get_title() ?? ''}"`);
        return frame;
    }

    _effectiveRadius() {
        if (!this._settings)
            return this._config.radius;
        // An explicit user value wins; otherwise follow libadwaita.
        if (this._settings.get_user_value('corner-radius') !== null)
            return this._settings.get_int('corner-radius');
        return this._systemStyle?.radius ??
            this._settings.get_int('corner-radius');
    }

    /**
     * The titlebar height: the user's explicit choice, otherwise the theme's
     * `headerbar.default-decoration`/`headerbar` min-height, otherwise the
     * schema default. A theme is free to make a 44 px bar; the spin row takes
     * over as soon as the user changes it.
     */
    _effectiveHeight() {
        const setting = this._settings?.get_int('titlebar-height') ??
            TITLEBAR_HEIGHT;
        if (!this._settings ||
            this._settings.get_user_value('titlebar-height') !== null)
            return setting;
        return this._userStyle?.metrics?.titlebarHeight ?? setting;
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
                            RULE_CHROME_MODES.has(rule.chrome)
                            ? rule.chrome
                            : 'full',
                        colors: rule.colors !== false,
                    }));
            }
        } catch (e) {
            console.log(`[ssd-frame-shell] ignoring app-rules: ${e}`);
        }
        const mode = this._settings.get_string('chrome-mode');
        this._config = {
            chromeMode: ['border', 'sliding', 'capsule', 'hover-transparent'].includes(mode)
                ? mode
                : 'always',
            height: this._effectiveHeight(),
            radius: this._effectiveRadius(),
            showTitle: this._settings.get_boolean('show-title'),
            autoColors: this._settings.get_boolean('auto-colors'),
            rules,
        };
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

    /** A rule can give one application its own chrome mode. */
    _chromeModeFor(win) {
        const chrome = this._ruleFor(win)?.chrome;
        return RULE_CHROME_MODES.has(chrome) ? chrome : this._config.chromeMode;
    }

    _onSettingsChanged() {
        const token = this._settings?.get_int('resample-colors') ?? 0;
        const resample = token !== this._colorToken;
        this._colorToken = token;
        this._loadSettings();
        this._launchRoute?.sync();
        this._csdRounder?.setEnabled(
            this._settings?.get_boolean('round-csd-windows') ?? true);
        for (const [win, frame] of [...this._frames]) {
            if (this._ruleFor(win)?.chrome === 'none') {
                this._frames.delete(win);
                frame.release();
                console.log(`[ssd-frame-shell] drop ${win.get_id()} rule`);
                continue;
            }
            frame.setSettings({
                ...this._config,
                chromeMode: this._chromeModeFor(win),
                autoColors: this._autoColorsFor(win),
            });
            if (resample)
                frame.resampleColors();
        }
        for (const [win, frame] of [...(this._csdFrames ?? [])]) {
            if (this._ruleFor(win)?.chrome === 'none') {
                this._csdFrames.delete(win);
                frame.release();
                continue;
            }
            frame.setSettings({
                height: this._config.height,
                radius: this._config.radius,
                showTitle: this._config.showTitle,
                autoColors: false,
            });
        }
        this._csdRounder?.resync();
        // A rule that was removed or changed to "full" may decorate a window
        // again; clear the skip marks and re-evaluate every watched window.
        for (const win of this._watched) {
            this._skipped.delete(win);
            this._maybeDecorate(win);
        }
    }

    enable() {
        const upstreamDisplay = GLib.getenv('WAYLAND_DISPLAY');
        this._loadSettings();
        this._colorToken = this._settings?.get_int('resample-colors') ?? 0;
        this._windowFullscreen.enable();
        this._systemStyle = readLibadwaitaStyle(this._extensionPath);
        this._layout = this._readLayout();
        this._config.radius = this._effectiveRadius();
        console.log(`[ssd-frame-shell] libadwaita radius=${this._systemStyle?.radius ?? 'unknown'} ` +
            `shadow=${this._systemStyle?.layers ?? 0} layers`);
        this._watchSystemStyle();
        this._frames = new Map();
        this._csdFrames = new Map();
        this._watched = new Set();
        this._seenAt = new Map();
        this._skipped = new Set();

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
            [Main.overview, Main.overview.connect('showing', () => {
                this._overviewVisible = true;
                this._syncAll();
            })],
            [Main.overview, Main.overview.connect('hidden', () => {
                        this._syncAll();
            })],
        ];

        this._userStyle = this._readChromeStyle();
        this._accent = this._userStyle?.accent ?? systemAccent();
        this._csdRounder = new CsdRounder(this._settings);
        this._csdRounder.setEnabled(
            this._settings?.get_boolean('round-csd-windows') ?? true);
        this._csdRounder.setModeLookup(win => this.lookupFrame(win));
        this._csdRounder.setStyle(this._userStyle, this._systemStyle);
        this._csdRounder.enable();
        this._workspaceAnimation = new WorkspaceAnimationMirror(
            actor => this._frameForClientActor(actor));
        this._workspaceAnimation.enable();
        this._overviewMirror = new OverviewMirror(
            actor => this._frameForClientActor(actor));
        this._overviewMirror.enable();
        this._styleMonitors = new Map();
        this._watchStyleFiles();
        this._logStyle();

        this._settingsId = this._settings?.connect('changed',
            () => this._onSettingsChanged());

        // Route new Shell launches at the decoration proxy once it answers.
        this._launchRoute = new LaunchRoute(this._settings, this._extensionPath);

        this._themeSettings = St.Settings.get();
        this._themeIds = [
            [this._themeSettings, this._themeSettings.connect(
                'notify::color-scheme', () => this._syncTheme())],
            [this._themeSettings, this._themeSettings.connect(
                'notify::high-contrast', () => this._syncTheme())],
            [this._themeSettings, this._themeSettings.connect(
                'notify::accent-color', () => this._syncTheme())],
        ];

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
                    for (const frame of this._frames?.values() ?? [])
                        frame.setLayout(this._layout);
                    console.log(`[ssd-frame-shell] button-layout ` +
                        `"${this._layout}"`);
                });
        } catch (_e) {
            // Headless or non-GNOME sessions may not ship the schema.
        }

        // The decoration proxy only advertises SSD while this file is fresh.
        this._writeReady();
        // The session proxy stays alive across an unconfirmed disable: open
        // SSD clients are connected to it and would exit if it stopped.
        this._sessionProxy = new SessionProxy(this._extensionPath,
            upstreamDisplay);
        this._sessionProxy.start();
        // Intercept a manual disable and list the managed apps before the
        // proxy (and every client connected to it) is stopped.
        this._pendingDisable = null;
        this._disableGuard = new DisableGuard(
            () => this._managedApps(),
            action => {
                this._pendingDisable = action;
            });
        this._disableGuard.enable();
        this._readyId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            READY_REFRESH_SECONDS, () => {
                this._writeReady();
                // Keep the picker's list fresh even when no window changed.
                this._writeWindows();
                return GLib.SOURCE_CONTINUE;
            });

        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            this._poll();
            return GLib.SOURCE_CONTINUE;
        });

        for (const win of global.display.list_all_windows())
            this._watch(win);
        this._scheduleWindowsWrite();

        console.log('[ssd-frame-shell] enabled');
    }

    /** The Shell colour scheme the user style and the chrome follow. */
    _scheme() {
        const settings = St.Settings.get();
        const scheme = St.SystemColorScheme;
        const dark = scheme
            ? settings.colorScheme === scheme.PREFER_DARK
            : true;
        return settings.highContrast ? 'hc' : (dark ? 'dark' : 'light');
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

    /**
     * Read gtk.css, cascade it over the installed libadwaita stylesheet with
     * the current scheme, and return one computed decoration style. The
     * returned files let the caller watch every source file.
     */
    _readChromeStyle() {
        const scheme = this._scheme();
        this._userCss = readUserCss({scheme});
        const style = computeChromeStyle({
            baseCss: this._systemStyle?.css ?? null,
            userCss: this._userCss?.text ?? null,
            scheme,
        });
        if (style && this._userCss?.files)
            style.files = this._userCss.files;
        return style;
    }

    /**
     * Watch every file the style was read from. A new import adds a monitor;
     * monitors are kept until the extension is disabled, so an editor that
     * rewrites gtk.css (including its import list) is always noticed.
     */
    _watchStyleFiles() {
        if (this._destroyed)
            return;
        if (!this._styleMonitors)
            this._styleMonitors = new Map();
        const files = this._userStyle?.files ?? [GLib.build_filenamev([
            GLib.get_user_config_dir(), 'gtk-4.0', 'gtk.css',
        ])];
        for (const path of files) {
            if (this._styleMonitors.has(path))
                continue;
            try {
                const monitor = Gio.File.new_for_path(path)
                    .monitor_file(Gio.FileMonitorFlags.NONE, null);
                monitor.connect('changed', () => this._applyStyle());
                this._styleMonitors.set(path, monitor);
            } catch (_e) {
                // no such file; the theme classes remain
            }
        }
    }

    /**
     * Watch the installed libadwaita stylesheet. It lives inside the mapped
     * library, so the library file and its directory are both watched: a
     * package update replaces the file, and the next probe reads the new
     * sheet and re-applies the chrome. A test override names a plain file.
     */
    _watchSystemStyle() {
        if (this._destroyed)
            return;
        const library = this._systemStyle?.library;
        if (!library)
            return;
        if (!this._systemStyleMonitors)
            this._systemStyleMonitors = new Map();
        const name = GLib.path_get_basename(library);
        // A versioned library arrives as libadwaita-1.so.0.x; accept every
        // member of that family so a rename is noticed after an update.
        const stem = name.match(/^(libadwaita[\w.-]*?\.so)/)?.[1] ?? null;
        const matches = basename => basename === name ||
            (stem !== null && basename.startsWith(stem));
        const targets = [
            [library, false],
            [GLib.path_get_dirname(library), true],
        ];
        for (const [path, directory] of targets) {
            if (this._systemStyleMonitors.has(path))
                continue;
            try {
                const monitor = directory
                    ? Gio.File.new_for_path(path).monitor_directory(
                        Gio.FileMonitorFlags.WATCH_MOVES, null)
                    : Gio.File.new_for_path(path).monitor_file(
                        Gio.FileMonitorFlags.WATCH_MOVES, null);
                monitor.connect('changed', (_monitor, file) => {
                    if (this._destroyed)
                        return;
                    if (directory && !matches(file?.get_basename() ?? ''))
                        return;
                    this._scheduleSystemStyleReload();
                });
                this._systemStyleMonitors.set(path, monitor);
            } catch (_e) {
                // The library vanished or its directory is not watchable;
                // the cached sheet stays valid.
            }
        }
    }

    _scheduleSystemStyleReload() {
        if (this._destroyed)
            return;
        if (this._systemStyleReloadId)
            GLib.source_remove(this._systemStyleReloadId);
        this._systemStyleReloadId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            STYLE_RELOAD_MS, () => {
                this._systemStyleReloadId = 0;
                this._reloadSystemStyle();
                return GLib.SOURCE_REMOVE;
            });
    }

    /** Re-probe the libadwaita sheet and re-lay the chrome with it. */
    _reloadSystemStyle() {
        if (this._destroyed)
            return;
        const style = readLibadwaitaStyle(this._extensionPath);
        if (!style) {
            console.log('[ssd-frame-shell] libadwaita sheet unavailable; ' +
                'keeping the cached one');
            return;
        }
        this._systemStyle = style;
        this._watchSystemStyle();
        this._config.radius = this._effectiveRadius();
        console.log(`[ssd-frame-shell] libadwaita reloaded ` +
            `radius=${style.radius ?? 'unknown'} shadow=${style.layers} layers`);
        this._applyStyle();
    }

    /**
     * One style line in the log, shared by enable and every reload, so the
     * smoke test can see which palette and files are in use.
     */
    _logStyle() {
        console.log(`[ssd-frame-shell] style radius=${this._userStyle?.radius ?? 'default'} ` +
            `radii=${this._userStyle?.radii?.join(',') ?? 'uniform'} ` +
            `headerbar=${this._userStyle?.headerbarBg ?? 'theme'} ` +
            `accent=${this._accent} ` +
            `shadow=${this._userStyle?.shadow ? 'user' : (this._systemStyle?.shadow ? 'libadwaita' : 'css')} ` +
            `backdrop-shadow=${this._userStyle?.backdropShadow ? 'user' : (this._systemStyle?.backdropShadow ? 'libadwaita' : 'none')} ` +
            `contrast-shadow=${this._systemStyle?.contrastShadow ? 'yes' : 'no'} ` +
            `dialog-shadow=${this._systemStyle?.dialogShadow ? 'yes' : 'no'}`);
        const style = this._userStyle;
        console.log(`[ssd-frame-shell] controls ` +
            `layout="${this._layout}" ` +
            `spacing=${style?.controlsSpacing ?? 'default'} ` +
            `opacity=${style?.contentOpacity ?? 'default'} ` +
            `button=${style?.controls?.close?.normal?.normal?.button
                ?.backgroundColor ?? 'theme'} ` +
            `outline=${style?.outline ?? 'none'}`);
    }

    _applyStyle() {
        if (this._destroyed)
            return;
        this._userStyle = this._readChromeStyle();
        this._accent = this._userStyle?.accent ?? systemAccent();
        this._csdRounder?.setStyle(this._userStyle, this._systemStyle);
        this._watchStyleFiles();
        for (const frame of this._frames.values()) {
            frame.setSystemStyle(this._systemStyle);
            frame.setBaseStyle(null);
            frame.applyUserStyle(this._userStyle);
            frame.setSettings({
                height: this._effectiveHeight(),
                radius: this._config.radius,
            });
            frame.setAccent(this._accent);
        }
        for (const frame of this._csdFrames?.values() ?? []) {
            frame.setSystemStyle(this._systemStyle);
            frame.applyUserStyle(this._userStyle);
            frame.setSettings({
                height: this._effectiveHeight(),
                radius: this._config.radius,
                showTitle: this._config.showTitle,
            });
            frame.setAccent(this._accent);
        }
        this._logStyle();
    }

    _syncTheme() {
        if (this._destroyed)
            return;
        // The user stylesheet can carry its own light and dark palettes, so a
        // scheme switch has to read it again, not only reapply its classes.
        this._applyStyle();
        for (const frame of this._frames.values())
            frame.applyTheme();
        for (const frame of this._csdFrames?.values() ?? [])
            frame.applyTheme();
    }

    destroy() {
        this._destroyed = true;
        this._workspaceAnimation?.destroy();
        this._workspaceAnimation = null;
        this._overviewMirror?.destroy();
        this._overviewMirror = null;
        this._windowFullscreen?.disable();
        this._windowFullscreen = null;
        // Windows outlive the extension: drop their handlers before the
        // frames go, or a later signal would reach a half-torn-down tracker.
        for (const win of this._watched) {
            try {
                win.disconnectObject(this);
            } catch (_e) {
                // already gone
            }
        }
        for (const [obj, id] of this._themeIds ?? [])
            obj.disconnect(id);
        this._themeIds = [];
        if (this._layoutSettings && this._layoutId) {
            this._layoutSettings.disconnect(this._layoutId);
            this._layoutId = 0;
        }
        this._layoutSettings = null;
        if (this._settingsId) {
            this._settings.disconnect(this._settingsId);
            this._settingsId = 0;
        }
        try {
            for (const monitor of this._styleMonitors?.values() ?? [])
                monitor.cancel();
        } catch (_e) {
            // already gone
        }
        this._styleMonitors?.clear();
        if (this._systemStyleReloadId) {
            GLib.source_remove(this._systemStyleReloadId);
            this._systemStyleReloadId = 0;
        }
        try {
            for (const monitor of this._systemStyleMonitors?.values() ?? [])
                monitor.cancel();
        } catch (_e) {
            // already gone
        }
        this._systemStyleMonitors?.clear();
        this._csdRounder?.destroy();
        this._csdRounder = null;
        this._launchRoute?.destroy();
        this._launchRoute = null;
        this._disableGuard?.destroy();
        this._disableGuard = null;
        const pending = this._pendingDisable;
        this._pendingDisable = null;
        if (pending?.stopProxy) {
            // The confirmed disable stops the proxy, closing every SSD
            // client connected to it, so the lifecycle stays clean.
            stopSessionProxy();
            console.log('[ssd-frame-shell] proxy stopped for disable');
        } else {
            // A bypassing disable only detaches: the proxy owns the open
            // Wayland connections and stays alive for this Shell session.
            this._sessionProxy?.destroy();
        }
        this._sessionProxy = null;
        if (this._readyId) {
            GLib.source_remove(this._readyId);
            this._readyId = 0;
        }
        this._clearReady();
        this._clearWindows();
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
        if (pending?.relaunch?.length)
            scheduleRelaunch(pending.relaunch);
        console.log('[ssd-frame-shell] disabled');
    }

    _readyPath() {
        return readyFile();
    }

    _writeReady() {
        const path = this._readyPath();
        if (!path)
            return;
        try {
            const file = Gio.File.new_for_path(path);
            file.replace_contents(
                `${Math.floor(GLib.get_monotonic_time() / 1000)}\n`,
                null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            console.log(`[ssd-frame-shell] could not write ${path}: ${e}`);
        }
    }

    _clearReady() {
        const path = this._readyPath();
        if (!path)
            return;
        try {
            Gio.File.new_for_path(path).delete(null);
        } catch (_e) {
            // already gone
        }
    }

    /**
     * The preferences window offers a rule for an application that is open
     * now. The Shell publishes them next to the readiness marker, so the
     * prefs process needs no D-Bus interface and reads a file in the private
     * runtime directory. Writes are debounced: opening several windows in a
     * row is one write.
     */
    _scheduleWindowsWrite() {
        if (this._windowsId)
            return;
        this._windowsId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            WINDOWS_WRITE_DELAY_MS, () => {
                this._windowsId = 0;
                this._writeWindows();
                return GLib.SOURCE_REMOVE;
            });
    }

    /**
     * Applications currently connected through the decoration proxy, grouped
     * for the disable confirmation dialog. Every proxy toplevel carries an
     * `ssd-frame:` tag; SSDs get the Shell frame, CSD/frameless ones keep
     * their own chrome but still lose their Wayland connection on stop.
     */
    _managedApps() {
        const groups = new Map();
        for (const win of this._watched) {
            let tag;
            try {
                tag = this._tag(win);
            } catch (_e) {
                continue;
            }
            if (tag !== TAG_SSD && tag !== TAG_CSD && tag !== 'ssd-frame:none')
                continue;
            let title = '';
            let wmClass = '';
            let app = null;
            try {
                title = win.get_title() || '';
                wmClass = win.get_wm_class?.() || '';
                app = Shell.WindowTracker.get_default()
                    .get_window_app(win);
            } catch (_e) {
                // a closing window may refuse a property
            }
            const appId = this._appIdFor(win);
            const pid = win.get_pid?.() ?? 0;
            const relaunch = captureRelaunch(app);
            const key = relaunch
                ? (relaunch.kind === 'desktop'
                    ? `desktop:${relaunch.id}`
                    : `pid:${pid}`)
                : (appId || wmClass || title || `window:${win.get_id()}`);
            let group = groups.get(key);
            if (!group) {
                const appInfo = app?.get_app_info?.() ?? null;
                let path = '';
                try {
                    path = appInfo?.get_executable?.() ?? '';
                } catch (_e) {
                    // no executable in the desktop entry
                }
                if (path && !path.startsWith('/')) {
                    try {
                        path = GLib.find_program_in_path(path) ?? path;
                    } catch (_e) {
                        // keep the Exec name when PATH lookup fails
                    }
                }
                try {
                    const desktop = appInfo?.get_filename?.() ?? '';
                    const executable = GLib.path_get_basename(path || '');
                    if ((!path || executable === 'env' || executable === 'flatpak') &&
                        desktop)
                        path = desktop;
                } catch (_e) {
                    // keep the executable path
                }
                let icon = null;
                try {
                    icon = app?.create_icon_texture?.(32) ?? null;
                } catch (_e) {
                    // fall through to the generic icon below
                }
                if (!icon) {
                    icon = new St.Icon({
                        icon_name: 'application-x-executable-symbolic',
                        icon_size: 32,
                    });
                }
                group = {
                    key,
                    name: app?.get_name?.() || wmClass || appId ||
                        relaunch?.name || title || 'Application',
                    path: path || appId || wmClass || '',
                    icon,
                    titles: [],
                    relaunch,
                };
                groups.set(key, group);
            }
            if (title && !group.titles.includes(title))
                group.titles.push(title);
            if (!group.relaunch && relaunch)
                group.relaunch = relaunch;
        }
        return [...groups.values()].map(group => ({
            name: group.name,
            title: group.titles.length
                ? group.titles.join(' · ')
                : group.name,
            path: group.path,
            icon: group.icon,
            relaunch: group.relaunch,
        }));
    }

    _appIdFor(win) {
        try {
            const app = Shell.WindowTracker.get_default()
                .get_window_app(win);
            // An unassociated window gets a synthetic `window:N` app from the
            // tracker; the window's own ids are more useful for a rule.
            const id = app?.get_id?.() ?? '';
            if (id && !id.startsWith('window:'))
                return id;
        } catch (_e) {
            // no tracker or app not resolved
        }
        return win.get_gtk_application_id?.() ||
            win.get_sandboxed_app_id?.() || '';
    }

    _writeWindows() {
        const path = windowListFile();
        if (!path)
            return;
        const windows = [];
        for (const win of this._watched) {
            try {
                windows.push({
                    title: win.get_title() || '',
                    app_id: this._appIdFor(win),
                    wm_class: win.get_wm_class?.() || '',
                    wm_class_instance: win.get_wm_class_instance?.() || '',
                    decorated: this._frames.has(win),
                });
            } catch (_e) {
                // a closing window is not worth publishing
            }
        }
        try {
            Gio.File.new_for_path(path).replace_contents(
                `${JSON.stringify(windows)}\n`, null, false,
                Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            console.log(`[ssd-frame-shell] could not write ${path}: ${e}`);
        }
    }

    _clearWindows() {
        if (this._windowsId) {
            GLib.source_remove(this._windowsId);
            this._windowsId = 0;
        }
        const path = windowListFile();
        if (!path)
            return;
        try {
            Gio.File.new_for_path(path).delete(null);
        } catch (_e) {
            // already gone
        }
    }

    _watch(win) {
        if (this._watched.has(win))
            return;
        const type = win.get_window_type();
        if (type !== Meta.WindowType.NORMAL &&
            type !== Meta.WindowType.DIALOG &&
            type !== Meta.WindowType.MODAL_DIALOG)
            return;
        if (win.is_override_redirect() || win.is_skip_taskbar())
            return;

        this._watched.add(win);
        this._seenAt.set(win, GLib.get_monotonic_time());

        win.connectObject(
            'shown', () => this._maybeDecorate(win),
            'notify::tag', () => this._onTag(win),
            'unmanaged', () => this._forget(win),
            this);

        this._maybeDecorate(win);
        this._scheduleWindowsWrite();
    }

    _onTag(win) {
        const frame = this._frames.get(win);
        const tag = this._tag(win);
        if (frame && tag !== TAG_SSD) {
            this._frames.delete(win);
            frame.release();
            console.log(`[ssd-frame-shell] drop ${win.get_id()} ` +
                `tag=${tag ?? 'none'}`);
            this._scheduleWindowsWrite();
        }
        const csdFrame = this._csdFrames?.get(win);
        if (csdFrame && tag !== TAG_CSD) {
            this._csdFrames.delete(win);
            csdFrame.release();
        }
        if (tag === TAG_SSD)
            this._skipped.delete(win);
        this._maybeDecorate(win);
    }

    _tag(win) {
        try {
            return win.get_tag?.() ?? null;
        } catch (_e) {
            return null;
        }
    }

    _maybeDecorate(win) {
        if (this._frames.has(win) || this._skipped.has(win))
            return;
        if (this._tag(win) !== TAG_SSD)
            return;

        const actor = win.get_compositor_private();
        if (!actor)
            return;

        const rule = this._ruleFor(win);
        if (rule?.chrome === 'none') {
            this._skipped.add(win);
            console.log(`[ssd-frame-shell] skip ${win.get_id()} by app rule`);
            return;
        }

        const rect = win.get_frame_rect();
        if (rect.width < 120 || rect.height < 80)
            return;

        const frame = new Frame(win, actor, {
            ...this._config,
            height: this._effectiveHeight(),
            chromeMode: this._chromeModeFor(win),
            autoColors: this._config.autoColors && rule?.colors !== false,
            systemStyle: this._systemStyle,
            baseStyle: null,
            layout: this._layout,
            accent: this._accent,
        });
        frame.applyUserStyle(this._userStyle);
        this._frames.set(win, frame);
        frame.restack();
        this._scheduleWindowsWrite();
    }

    _forget(win) {
        this._watched.delete(win);
        this._seenAt.delete(win);
        this._skipped.delete(win);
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
        this._scheduleWindowsWrite();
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
                console.log(`[ssd-frame-shell] skip ${win.get_id()} ` +
                    'no tag after 5 s');
            }
        }
        if (Main.overview.visible || Main.overview.closing)
            this._overviewMirror?.sync();
        this._syncAll();
    }

    _syncAll() {
        for (const frame of this._frames.values()) {
            frame.sync();
            // Window actors are reparented during the overview transition;
            // put the frame back under its client once they return.
            if (!Main.overview.visible)
                frame.restack();
        }
        for (const frame of this._csdFrames?.values() ?? []) {
            frame.sync();
            if (!Main.overview.visible)
                frame.restack();
        }
        this._csdRounder?.syncAll();
    }

    _restackAll() {
        for (const frame of this._frames.values())
            frame.restack();
        for (const frame of this._csdFrames?.values() ?? [])
            frame.restack();
        this._csdRounder?.restackAll();
    }
}
