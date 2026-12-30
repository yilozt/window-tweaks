// Theme/style state and Stylist application for one window frame.
//
// FrameAppearance owns the computed theme style, radii, shadow palette and
// theme/colour revisions. Frame supplies the live window/mode context through
// callbacks and handles layout/window movement; the Stylist still performs the
// actual St style writes.

import St from 'gi://St';

import {normalizeCornerStyle, scaleCornerRadii}
    from '../core/cornerStyle.js';
import {debugLog} from '../infra/log.js';
import {mergeChromeStyles} from '../style/userStyle.js';
import {Stylist} from '../view/stylist.js';

export class FrameAppearance {
    constructor({
        win,
        isDialog = false,
        settingsRadius = 0,
        radiusOverride = false,
        cornerStyle = 'round',
        baseStyle = null,
        systemStyle = null,
        getView,
        getSurface,
        isDestroyed,
        getContext,
        getFrameRadii,
        getOverlay,
        requestLayout,
        syncChromeFollow,
    }) {
        this._win = win;
        this._isDialog = Boolean(isDialog);
        this._view = getView;
        this._surface = getSurface;
        this._isDestroyed = isDestroyed;
        this._getContext = getContext;
        this._getFrameRadii = getFrameRadii;
        this._getOverlay = getOverlay;
        this._requestLayout = requestLayout;
        this._syncChromeFollow = syncChromeFollow;
        this._stylist = new Stylist();

        this._styleVersion = 0;
        this._themeVersion = 0;
        this._colorVersion = 0;
        this._themeStyleDirty = false;
        this._settingsRadius = settingsRadius;
        this._radiusOverride = Boolean(radiusOverride);
        this._cornerStyle = normalizeCornerStyle(cornerStyle);
        this._radius = settingsRadius;
        this._radii = scaleCornerRadii(
            [settingsRadius, settingsRadius, settingsRadius, settingsRadius],
            this._cornerStyle);
        this._userStyle = null;
        this._baseStyle = baseStyle ?? null;
        this._themeStyle = mergeChromeStyles(this._baseStyle, null);
        this._systemStyle = systemStyle ?? null;
        this._contentColors = null;
        this._shadow = null;
        this._backdropShadow = null;
        this._contrastShadow = null;
        this._contrastBackdropShadow = null;
        this._themeMode = null;
    }

    get styleVersion() {
        return this._styleVersion;
    }

    get themeVersion() {
        return this._themeVersion;
    }

    get colorVersion() {
        return this._colorVersion;
    }

    get settingsRadius() {
        return this._settingsRadius;
    }

    get radiusOverride() {
        return this._radiusOverride;
    }

    get cornerStyle() {
        return this._cornerStyle;
    }

    setCornerStyle(cornerStyle) {
        const style = normalizeCornerStyle(cornerStyle);
        if (style === this._cornerStyle)
            return false;
        this._cornerStyle = style;
        return true;
    }

    get userStyle() {
        return this._userStyle;
    }

    get themeStyle() {
        return this._themeStyle;
    }

    get contentColors() {
        return this._contentColors;
    }

    get radii() {
        return this._radii;
    }

    getStyleSnapshot() {
        return {
            themeStyle: this._themeStyle,
            contentColors: this._contentColors,
            themeMode: this._themeMode,
            systemStyle: this._systemStyle,
            shadow: this._shadow,
            backdropShadow: this._backdropShadow,
            contrastShadow: this._contrastShadow,
            contrastBackdropShadow: this._contrastBackdropShadow,
        };
    }

    setRadiusSettings(radius, radiusOverride) {
        this._settingsRadius = radius;
        this._radiusOverride = Boolean(radiusOverride);
    }

    setContentColors(palette, changed) {
        if (changed)
            this._colorVersion++;
        const previous = this._contentColors;
        this._contentColors = palette;
        if (!changed || this._isDestroyed())
            return;
        this.applyTitlebar();
        // The window chrome/border choice only depends on the sampled
        // palette's light/dark decision (sampledBorder()). A video or other
        // pattern that keeps the same brightness reuses the chrome state.
        if (!previous || Boolean(previous.dark) !== Boolean(palette?.dark))
            this.applyFrame();
    }

    clearContentColors() {
        this._contentColors = null;
        this._colorVersion++;
    }

    invalidateTitlebar() {
        this._stylist?.invalidateTitlebar();
    }

    invalidateShadow() {
        this._stylist?.invalidateShadow();
    }

    /** Plain style inputs shared by the view/stylist layer. */
    _styleState(extra = {}) {
        return {
            ...this._getContext(),
            themeMode: this._themeMode,
            systemStyle: this._systemStyle,
            radius: this._radius,
            radii: this._radii,
            cornerStyle: this._cornerStyle,
            shadow: this._shadow,
            backdropShadow: this._backdropShadow,
            contrastShadow: this._contrastShadow,
            contrastBackdropShadow: this._contrastBackdropShadow,
            ...extra,
        };
    }

    applyTitlebar() {
        const view = this._view();
        if (this._isDestroyed() || !view?.titlebar)
            return;
        this._stylist.applyTitlebar(view, this._themeStyle,
            this._contentColors, this._styleState({
                updateTitlebar: spec =>
                    this._surface()?.setTitlebarState(spec),
            }));
    }

    applyControlStyles() {
        const view = this._view();
        if (this._isDestroyed() || !view?.buttons)
            return;
        if (this._stylist.applyControlStyles(view, this._themeStyle,
            this._contentColors, this._styleState()))
            view.scheduleTitleLayoutRefresh?.();
    }

    applyFrame() {
        const view = this._view();
        if (this._isDestroyed() || !view)
            return;
        this._stylist.applyFrame(view, this._themeStyle,
            this._contentColors, this._styleState({
                frameRadii: this._getFrameRadii(),
                borderWidth: this.borderWidth(),
                overlay: this._getOverlay(),
                updateChrome: chromeState => {
                    const surface = this._surface();
                    if (!this._isDestroyed() && surface)
                        surface.updateChrome(chromeState, null);
                },
                setChromeVisible: visible => {
                    const surface = this._surface();
                    if (!this._isDestroyed() && surface)
                        surface.setChromeVisible(visible);
                },
                syncChromeFollow: () => this._syncChromeFollow(),
            }));
    }

    layoutPartition() {
        const view = this._view();
        if (!view?.partitionBg)
            return;
        this._stylist.layoutPartition(view, this._themeStyle,
            this._contentColors, this._styleState());
    }

    applyFocus() {
        const view = this._view();
        if (!view)
            return 255;
        return this._stylist.applyFocus(view, this._themeStyle,
            this._contentColors, this._styleState());
    }

    partitionData() {
        if (!this._stylist)
            return null;
        return this._stylist.partitionData(this._themeStyle,
            this._contentColors, this._styleState());
    }

    borderWidth() {
        const width = Number(this._themeStyle?.outlineWidth ?? 1);
        return Math.max(1, Math.round(Number.isFinite(width) ? width : 1));
    }

    /**
     * Colours, radius, shadow and controls from libadwaita's stylesheet and
     * the user's gtk.css. The user layer wins; sampled colours, when enabled,
     * win over both for the titlebar and the rim.
     */
    applyUserStyle(style) {
        if (this._isDestroyed())
            return;
        this._userStyle = style;
        this.applyUserStyleNow();
    }

    applyUserStyleNow() {
        this._styleVersion++;
        this._themeStyle = mergeChromeStyles(this._baseStyle, this._userStyle);
        const theme = this._themeStyle;
        // Precedence: explicit corner-radius setting, theme/user gtk.css
        // radius, installed libadwaita, then schema default. An inherited
        // setting follows the CSS radius (including its per-corner values);
        // a custom setting overrides it for all four corners.
        const themeRadius = theme?.radius !== null &&
            theme?.radius !== undefined ? theme.radius : null;
        const radius = this._radiusOverride
            ? this._settingsRadius
            : (themeRadius ?? this._settingsRadius);
        this._radius = Math.min(Math.max(radius, 0), 64);
        const rawRadii = this._radiusOverride || !theme?.radii
            ? [this._radius, this._radius, this._radius, this._radius]
            : theme.radii;
        this._radii = scaleCornerRadii(
            rawRadii.map(value => Math.min(Math.max(value, 0), 64)),
            this._cornerStyle);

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

        const view = this._view();
        if (!view?.titlebar)
            this.applyControlStyles();
        this.applyTitlebar();
        this.applyFrame();
        this._requestLayout();
    }

    /**
     * Store style inputs and return whether the computed style must be
     * refreshed. The caller combines that refresh with any height or bar
     * content update in one pass.
     */
    applyStyleUpdateInputs({systemStyle, baseStyle, userStyle,
        radius, radiusOverride, cornerStyle} = {}) {
        if (this._isDestroyed())
            return false;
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
        if (radius !== undefined && radius !== this._settingsRadius) {
            this._settingsRadius = radius;
            styleDirty = true;
        }
        if (radiusOverride !== undefined &&
            radiusOverride !== this._radiusOverride) {
            this._radiusOverride = Boolean(radiusOverride);
            styleDirty = true;
        }
        if (cornerStyle !== undefined &&
            normalizeCornerStyle(cornerStyle) !== this._cornerStyle) {
            this._cornerStyle = normalizeCornerStyle(cornerStyle);
            styleDirty = true;
        }
        return styleDirty;
    }

    /**
     * Read the Shell's colour scheme and high-contrast classes without
     * applying styles yet, so a style reload can include them in one pass.
     */
    syncThemeMode() {
        const view = this._view();
        if (this._isDestroyed() || !view?.actor)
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
        this._stylist.applyThemeClasses(view, mode);
        if (this._themeMode !== mode) {
            this._themeMode = mode;
            debugLog(`[window-tweaks] theme ${this._win.get_id()} ${mode}`);
        }
        return true;
    }

    /** Follow the Shell's colour scheme and high-contrast setting. */
    applyTheme() {
        if (!this.syncThemeMode())
            return;
        // The sampled palette is skipped in high contrast, so a theme switch
        // has to reapply the titlebar colours as well.
        this._themeStyleDirty = false;
        this.applyTitlebar();
        this.applyFrame();
    }

    destroy() {
        this._stylist?.destroy();
        this._stylist = null;
        this._win = null;
        this._view = null;
        this._surface = null;
    }
}
