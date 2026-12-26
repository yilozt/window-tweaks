// Theme stylesheet watching and style reload scheduling.
//
// Reads the installed libadwaita stylesheet and the user's gtk.css (plus its
// import chain), watches every source file and re-applies the computed style
// to the open frames. The Shell colour scheme and high-contrast changes are
// forwarded by the tracker as a theme event.

import {debugLog} from '../infra/log.js';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {Feature} from './feature.js';
import {ThemeState} from './contracts.js';
import {readLibadwaitaStyle} from '../style/libadwaitaProbe.js';
import {computeChromeStyle} from '../style/chromeStyle.js';
import {readUserCss} from '../style/userStyle.js';
import {systemAccent} from '../compat/theme.js';

// A file monitor reports a write several times (truncate, write, close); a
// short delay folds those events into one probe and one style pass.
const STYLE_RELOAD_MS = 400;

/** The border fields a sampled titlebar may borrow from one theme scheme. */
function pickBorderScheme(style) {
    if (!style)
        return null;
    const border = {
        outline: style.outline ?? null,
        outlineWidth: style.outlineWidth ?? null,
        borderColor: style.borderColor ?? null,
        background: style.windowBg ?? null,
        shadow: style.shadow ?? null,
        backdropShadow: style.backdropShadow ?? null,
    };
    return border.outline || border.borderColor || border.shadow ||
        border.backdropShadow ? border : null;
}

export class StyleWatcherFeature extends Feature {
    static id = 'styleWatcher';
    static provides = ['theme'];

    constructor() {
        super();
        this._theme = new ThemeState();
        this._userCss = null;
        this._styleMonitors = null;
        this._systemStyleMonitors = null;
        this._systemStyleReloadId = 0;
        this._destroyed = false;
    }

    enable(ctx) {
        super.enable(ctx);
        this._destroyed = false;
        this._theme = new ThemeState();
        ctx.provide('theme', this._theme);
        this._styleMonitors = new Map();
        this._systemStyleMonitors = new Map();
        this._systemStyleReloadId = 0;

        const systemStyle = readLibadwaitaStyle(ctx.extensionPath);
        this._theme.setSystemStyle(systemStyle);
        debugLog(`[window-tweaks] libadwaita ` +
            `radius=${systemStyle?.radius ?? 'unknown'} ` +
            `shadow=${systemStyle?.layers ?? 0} layers`);
        this._watchSystemStyle();
        this._readStyle();
        this._watchStyleFiles();
        this._logStyle();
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

    /**
     * Read gtk.css, cascade it over the installed libadwaita stylesheet with
     * the current scheme, and store the computed decoration style. The
     * returned files let the caller watch every source file.
     *
     * The dark and light border definitions are also resolved from the same
     * sheets, because a sampled titlebar picks its border by its own darkness
     * rather than by the Shell's colour scheme. A theme may draw several
     * borders on one window; all border shadow rings are kept as authored.
     */
    _readStyle() {
        const scheme = this._scheme();
        const baseCss = this._theme.systemStyle?.css ?? null;
        this._userCss = readUserCss({scheme});
        const style = computeChromeStyle({
            baseCss,
            userCss: this._userCss?.text ?? null,
            scheme,
        });
        const files = new Set(this._userCss?.files ?? []);
        const borders = {};
        for (const variant of ['light', 'dark']) {
            let variantStyle = style;
            if (variant !== scheme) {
                const loaded = readUserCss({scheme: variant});
                for (const file of loaded?.files ?? [])
                    files.add(file);
                variantStyle = computeChromeStyle({
                    baseCss,
                    userCss: loaded?.text ?? null,
                    scheme: variant,
                });
            }
            borders[variant] = pickBorderScheme(variantStyle);
        }
        if (style) {
            if (this._userCss?.files)
                style.files = [...files];
            style.borders = borders;
        }
        this._theme.setUserStyle(style, style?.accent ?? systemAccent());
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
        const files = this._theme.userStyle?.files ?? [GLib.build_filenamev([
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
        const library = this._theme.systemStyle?.library;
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
        const style = readLibadwaitaStyle(this.ctx.extensionPath);
        if (!style) {
            debugLog('[window-tweaks] libadwaita sheet unavailable; ' +
                'keeping the cached one');
            return;
        }
        this._theme.setSystemStyle(style);
        this._watchSystemStyle();
        debugLog(`[window-tweaks] libadwaita reloaded ` +
            `radius=${style.radius ?? 'unknown'} shadow=${style.layers} layers`);
        this._applyStyle();
    }

    /**
     * One style line in the log, shared by enable and every reload, so the
     * smoke test can see which palette and files are in use.
     */
    _logStyle() {
        const ctx = this.ctx;
        const theme = this._theme;
        const style = theme.userStyle;
        debugLog(`[window-tweaks] style radius=${style?.radius ?? 'default'} ` +
            `radii=${style?.radii?.join(',') ?? 'uniform'} ` +
            `headerbar=${style?.headerbarBg ?? 'theme'} ` +
            `accent=${theme.accent} ` +
            `shadow=${style?.shadow ? 'user' : (theme.systemStyle?.shadow ? 'libadwaita' : 'css')} ` +
            `backdrop-shadow=${style?.backdropShadow ? 'user' : (theme.systemStyle?.backdropShadow ? 'libadwaita' : 'none')} ` +
            `contrast-shadow=${theme.systemStyle?.contrastShadow ? 'yes' : 'no'} ` +
            `dialog-shadow=${theme.systemStyle?.dialogShadow ? 'yes' : 'no'}`);
        debugLog(`[window-tweaks] controls ` +
            `layout="${ctx.layout}" ` +
            `spacing=${style?.controlsSpacing ?? 'default'} ` +
            `opacity=${style?.contentOpacity ?? 'default'} ` +
            `button=${style?.controls?.close?.normal?.normal?.button
                ?.backgroundColor ?? 'theme'} ` +
            `outline=${style?.outline ?? 'none'}`);
    }

    _applyStyle() {
        if (this._destroyed)
            return;
        const ctx = this.ctx;
        this._readStyle();
        this._watchStyleFiles();
        const settings = {
            height: ctx.effectiveHeight(),
            radius: ctx.effectiveRadius(),
            radiusOverride: ctx.hasRadiusOverride(),
            cornerStyle: ctx.effectiveCornerStyle(),
        };
        const theme = this._theme;
        for (const frame of ctx.allFrames()) {
            frame.applyStyleUpdate({
                systemStyle: theme.systemStyle,
                baseStyle: null,
                userStyle: theme.userStyle,
                settings,
            });
        }
        const csdSettings = {
            ...settings,
            showIcon: ctx.config.showIcon,
            showTitle: ctx.config.showTitle,
        };
        for (const frame of ctx.allCsdFrames()) {
            frame.applyStyleUpdate({
                systemStyle: theme.systemStyle,
                userStyle: theme.userStyle,
                settings: csdSettings,
            });
        }
        this._logStyle();
        ctx.themeReloaded(theme.userStyle);
    }

    _syncTheme() {
        if (this._destroyed)
            return;
        const ctx = this.ctx;
        // Update the frame theme classes before the one style pass selects
        // the new palette; the style reload then applies everything once.
        for (const frame of ctx.allFrames())
            frame.syncThemeMode();
        for (const frame of ctx.allCsdFrames())
            frame.syncThemeMode();
        // The user stylesheet can carry its own light and dark palettes, so a
        // scheme switch has to read it again, not only reapply its classes.
        this._applyStyle();
    }

    onThemeChanged(_theme) {
        this._syncTheme();
    }

    disable() {
        this._destroyed = true;
        try {
            for (const monitor of this._styleMonitors?.values() ?? [])
                monitor.cancel();
        } catch (_e) {
            // already gone
        }
        this._styleMonitors?.clear();
        this._styleMonitors = null;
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
        this._systemStyleMonitors = null;
        if (this.ctx)
            this.ctx.revoke('theme', this._theme);
        super.disable();
    }
}
