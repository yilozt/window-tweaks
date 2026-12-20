// The host interface passed to a chrome mode.
//
// Modes read frame state through getters and trigger frame work through a few
// explicit callbacks instead of importing Frame or reaching into its fields.
// Keeping the contract in one place makes adding a mode hook visible.

export function createModeContext(frame) {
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
        };;
}
