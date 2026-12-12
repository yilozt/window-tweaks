// The frame of one tagged window.
//
// Model A: the client keeps its content, and the frame reserves a titlebar
// strip above it. The window is moved down once by the titlebar height and the
// frame actor fills the strip plus the content rectangle (the content part is
// hidden behind the client's own actor, which sits directly above the frame).

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedContentEffect} from './decorationEffect.js';
import {shadowLayers} from './adwaitaStyle.js';
import {chromeContrast, deriveChromeColors, parseCssColor}
    from './contentColors.js';
import {sampleWindowColor} from './windowColors.js';

export const TAG_SSD = 'ssd-frame:ssd';
export const TITLEBAR_HEIGHT = 37;

const SAMPLE_DELAY_MS = 300;
const SAMPLE_RETRY_MS = 600;
const ICON_SIZE = 16;
const CORNER_RADIUS = 12;
const CLICK_DISTANCE = 12;
const DOUBLE_CLICK_MS = 300;
const SNAP_THRESHOLD = 16;
const BORDER_WIDTH = 1;
const HOVER_POLL_MS = 50;
const CAPSULE_MAX_WIDTH = 460;
// The compact border's hover cluster: icon, the three window controls, the
// titlebar padding and the spacing between them, in logical pixels.
const BORDER_CLUSTER_WIDTH = 118;

/**
 * A frame is created only once a window carries the SSD tag. It owns:
 *   - the titlebar actor (input: drag, double-click, window buttons),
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
        this._lastPress = null;
        this._destroyed = false;
        this._closing = false;
        this._overlay = false;
        this._snap = null;
        this._preview = null;
        this._resizeLayer = null;
        this._resizeHandles = null;
        this._slidingOpen = false;
        this._slideClosing = false;
        this._hoverTimerId = 0;
        this._capsuleOpen = false;
        this._capsuleClosing = false;
        this._capsuleGeometry = null;
        this._chromeMode =
            ['border', 'sliding', 'capsule'].includes(options.chromeMode)
                ? options.chromeMode
                : 'always';
        this._baseHeight = options.height ?? TITLEBAR_HEIGHT;
        this._scale = this._monitorScale();
        this.height = Math.round(this._baseHeight * this._scale);
        this._settingsRadius = options.radius ?? CORNER_RADIUS;
        this._showTitle = options.showTitle ?? true;
        this._panelMerge = options.panelMerge ?? true;
        this._radius = this._settingsRadius;
        this._radii = [this._settingsRadius, this._settingsRadius,
            this._settingsRadius, this._settingsRadius];
        this._userStyle = null;
        this._systemStyle = options.systemStyle ?? null;
        this._shadow = null;
        this._backdropShadow = null;
        this._contrastShadow = null;
        this._contrastBackdropShadow = null;
        this._shadowSource = null;
        this._themeMode = null;
        this._square = this._squareState();
        this._titlebarStyle = null;
        this._titlebarContrast = null;
        this._titlebarInfo = null;
        this._buttonStyle = null;
        this._accent = options.accent ?? '#3584e4';
        this._autoColors = options.autoColors ?? false;
        this._contentColors = null;
        this._sampleId = 0;
        this._sampling = false;
        this._resamplePending = false;
        this._inLayout = false;
        this._layoutPending = false;
        this._isDialog = win.get_window_type() !== Meta.WindowType.NORMAL ||
            Boolean(win.get_transient_for?.());

        this.actor = new St.Widget({
            style_class: 'ssd-frame',
            reactive: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        // St keeps only one box-shadow per property, so each libadwaita shadow
        // layer gets its own child actor below the titlebar. They are created
        // on demand by _applyFrameStyle().
        this._shadowLayers = [];
        if (this._compactMode())
            this.actor.add_style_class_name('ssd-frame-border');
        // The sliding bar retracts above the content; without a clip the
        // hidden part is painted outside the window during the animation.
        this.actor.clip_to_allocation = this._sliding();

        this._effect = new RoundedContentEffect();
        this.clientActor.add_effect(this._effect);
        this._effectAttached = true;

        this.titlebar = new St.BoxLayout({
            style_class: 'ssd-frame-titlebar',
            reactive: true,
            x_expand: true,
            visible: !this._compactMode(),
        });
        if (this._floatingBar())
            this.titlebar.add_style_class_name('ssd-frame-floating');
        this.actor.add_child(this.titlebar);

        // Only this box starts a move grab. The window controls are a sibling,
        // so their presses never reach the drag handler.
        this.dragBox = new St.BoxLayout({
            style_class: 'ssd-frame-drag',
            reactive: true,
            x_expand: true,
        });
        this.titlebar.add_child(this.dragBox);

        this.icon = this._makeIcon();
        this.dragBox.add_child(this.icon);

        this.title = new St.Label({
            text: this._title(),
            style_class: 'ssd-frame-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        // The compact border has no titlebar of its own: its hover cluster
        // carries only the icon and the controls, like a tablet window.
        this.title.visible = this._showTitle && !this._borderMode();
        this.dragBox.add_child(this.title);

        this.controls = new St.BoxLayout({
            style_class: 'ssd-frame-controls',
            y_align: Clutter.ActorAlign.CENTER,
        });
        // Mutter decides which controls a window may use. Dialogs and
        // transient children never minimize or maximize, and a non-resizable
        // window has no maximize button; libadwaita hides them the same way.
        const controls = this._controlOptions();
        this.minimizeButton = controls.minimize
            ? this._button('window-minimize-symbolic', 'ssd-frame-minimize',
                () => this.win.minimize(), 'Minimize')
            : null;
        this.maximizeButton = controls.maximize
            ? this._button(this._maximizeIcon(), 'ssd-frame-maximize',
                () => this._toggleMaximize(), 'Maximize')
            : null;
        this.closeButton = controls.close
            ? this._button('window-close-symbolic', 'ssd-frame-close',
                () => this.win.delete(global.get_current_time()), 'Close')
            : null;
        for (const button of [this.minimizeButton, this.maximizeButton,
            this.closeButton]) {
            if (button)
                this.controls.add_child(button);
        }
        this.titlebar.add_child(this.controls);

        this.dragBox.connect('button-press-event',
            (_actor, event) => this._onPress(event));
        this._buildResizeLayer();

        win.connectObject(
            'position-changed', () => this._layout(),
            'size-changed', () => this._layout(),
            'notify::title', () => this.title.set_text(this._title()),
            'notify::appears-focused', () => this._syncFocus(),
            'notify::minimized', () => this.sync(),
            'notify::fullscreen', () => this.sync(),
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

        global.window_group.add_child(this.actor);
        this.applyTheme();

        this._reserve();
        this._layout();
        this._syncFocus();
        this.sync();
        this._startHoverTimer();
        if (this._autoColors)
            this._scheduleSample();

        console.log(`[ssd-frame-shell] decorate ${win.get_id()} ` +
            `"${this._title()}" tag=${TAG_SSD} dialog=${this._isDialog} ` +
            `chrome=${this._chromeMode} scale=${this._scale} bar=${this.height}`);

        // The titlebar mirrors with Clutter's text direction. Log the
        // allocated sides once, so a test can check that the controls moved
        // to the left in RTL.
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            if (this._destroyed || !this.titlebar || !this.controls)
                return GLib.SOURCE_REMOVE;
            const rtl = this.titlebar.get_text_direction() ===
                Clutter.TextDirection.RTL;
            console.log(`[ssd-frame-shell] direction ${win.get_id()} ` +
                `${rtl ? 'rtl' : 'ltr'} controls-x=${Math.round(this.controls.x)} ` +
                `drag-x=${Math.round(this.dragBox.x)} width=${this.titlebar.width}`);
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * Colours and radius from the user's gtk.css, when it has any. A user
     * background also takes over the focused/backdrop variants for now.
     */
    applyUserStyle(style) {
        if (this._destroyed)
            return;
        this._userStyle = style;
        const radius = style?.radius;
        this._radius = radius !== null && radius !== undefined
            ? Math.min(Math.max(radius, 0), 32)
            : this._settingsRadius;
        this._radii = (style?.radii ?? [this._radius, this._radius,
            this._radius, this._radius])
            .map(value => Math.min(Math.max(value, 0), 32));

        // libadwaita gives message dialogs a lighter shadow of their own.
        const systemShadow = this._isDialog
            ? (this._systemStyle?.dialogShadow ?? this._systemStyle?.shadow)
            : this._systemStyle?.shadow;
        this._shadow = style?.shadow ?? systemShadow ?? null;
        this._backdropShadow = style?.backdropShadow ??
            this._systemStyle?.backdropShadow ?? null;
        this._contrastShadow = this._systemStyle?.contrastShadow ?? null;
        this._contrastBackdropShadow =
            this._systemStyle?.contrastBackdropShadow ?? null;
        this._applyTitlebarStyle();
        this._applyFrameStyle();
        this._layout();
    }

    /**
     * The headerbar palette of the installed libadwaita stylesheet. High
     * contrast has its own chrome classes and must not take the normal
     * palette, so the caller gets null there.
     */
    _libadwaitaPalette() {
        if (this._themeMode === 'hc' || !this._systemStyle?.palette)
            return null;
        return this._systemStyle.palette[
            this._themeMode === 'dark' ? 'dark' : 'light'];
    }

    /**
     * Headerbar colours, radius and the libadwaita separator. The capsule
     * floats over the content, so it always uses a full pill radius and keeps
     * its own CSS shadow instead of the headerbar shade.
     */
    _applyTitlebarStyle() {
        if (this._destroyed || !this.titlebar)
            return;
        // High contrast owns the titlebar palette; a user gtk.css must not
        // override the accessible colours.
        const style = this._themeMode === 'hc' ? null : this._userStyle;
        // Sampled content colours are an explicit choice, so they win over
        // the gtk.css headerbar colours. High contrast keeps its own palette.
        const sampled = this._themeMode === 'hc' ? null : this._contentColors;
        // A backdrop window uses libadwaita's headerbar backdrop colour,
        // which is the window background rather than the headerbar colour.
        const focused = Boolean(this.win.appears_focused);
        const userBg = focused ? style?.headerbarBg
            : (style?.headerbarBackdrop ?? style?.headerbarBg);
        const system = this._libadwaitaPalette();
        const systemBg = focused ? system?.headerbarBg
            : (system?.headerbarBackdrop ?? system?.headerbarBg);
        const bg = sampled?.titlebarBg ?? userBg ?? systemBg;
        const fg = sampled?.titlebarFg ?? style?.headerbarFg ??
            system?.headerbarFg;
        const radius = this._floatingBar()
            ? `border-radius: ${Math.round(this.height / 2)}px;`
            : this._flatTitlebar()
                ? 'border-radius: 0;'
                : `border-radius: ${this._radii[0]}px ${this._radii[1]}px 0 0;`;
        const shade = this._floatingBar() ? null : this._titlebarShade();
        // High contrast draws its own separator as a border, so the controls
        // keep the CSS palette there.
        const contrast = this._themeMode === 'hc' ? null : chromeContrast(fg);
        this._setTitlebarContrast(contrast);
        const text = radius +
            (bg ? ` background-color: ${bg};` : '') +
            (fg ? ` color: ${fg};` : '') +
            (shade ? ` box-shadow: inset 0 -1px ${shade};` : '');
        if (this._titlebarStyle !== text) {
            this._titlebarStyle = text;
            this.titlebar.set_style(text);
        }
        const buttonStyle = fg ? `color: ${fg};` : null;
        if (this._buttonStyle !== buttonStyle) {
            this._buttonStyle = buttonStyle;
            for (const button of [this.minimizeButton, this.maximizeButton,
                this.closeButton]) {
                if (button)
                    button.set_style(buttonStyle);
            }
        }
        const info = `bg=${bg ?? 'theme'} fg=${fg ?? 'theme'} ` +
            `shade=${shade ?? 'none'} controls=${contrast ?? 'theme'}`;
        if (this._titlebarInfo !== info) {
            this._titlebarInfo = info;
            console.log(`[ssd-frame-shell] titlebar ${this.win.get_id()} ` +
                info);
        }
    }

    /**
     * libadwaita's 1 px headerbar separator for the current theme. High
     * contrast uses the CSS border instead.
     */
    _titlebarShade() {
        if (this._themeMode === 'hc')
            return null;
        const style = this._systemStyle;
        if (!style)
            return null;
        return this._themeMode === 'dark'
            ? (style.headerbarShadeDark ?? style.headerbarShade)
            : style.headerbarShade;
    }

    /**
     * The window controls draw a circle in their own foreground colour, so
     * the circle follows the sampled or gtk.css headerbar text. Without one,
     * the light/dark theme class owns the controls.
     */
    _setTitlebarContrast(contrast) {
        if (this._destroyed || !this.titlebar)
            return;
        const name = contrast ? `ssd-frame-${contrast}` : null;
        if (this._titlebarContrast === name)
            return;
        if (this._titlebarContrast)
            this.titlebar.remove_style_class_name(this._titlebarContrast);
        this._titlebarContrast = name;
        if (name)
            this.titlebar.add_style_class_name(name);
    }

    _borderMode() {
        return this._chromeMode === 'border';
    }

    /**
     * A titlebar flush with the monitor edge: an overlay strip at the work-area
     * top, or a square maximized/fullscreen window. The sliding bar keeps its
     * rounded corners over the content, and the capsule pill is always round.
     */
    _flatTitlebar() {
        if (this._capsuleMode())
            return false;
        return this._square || (this._overlay && !this._sliding());
    }

    /**
     * A maximized, fullscreen or natively tiled window is square in
     * libadwaita: `window.csd.maximized` and the `.tiled-*` classes drop the
     * radius. Mutter reports edge tiling through the half-maximized flags.
     */
    _squareState() {
        const win = this.win;
        return win.is_maximized() || win.is_fullscreen() ||
            Boolean(win.maximized_horizontally) ||
            Boolean(win.maximized_vertically);
    }

    /**
     * A window flush with the work-area bottom sits on the screen edge like a
     * tiled one, so its bottom corners are square even when the frame snapped
     * it there with move_resize_frame instead of Mutter's tile state.
     */
    _flushBottom() {
        const area = this._workArea();
        if (!area)
            return false;
        const rect = this.win.get_frame_rect();
        return rect.y + rect.height >= area.y + area.height - 1;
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
        if (this._compactMode())
            return [this._radii[0], this._radii[1],
                flush ? 0 : this._radii[2], flush ? 0 : this._radii[3]];
        return [0, 0, flush ? 0 : this._radii[2],
            flush ? 0 : this._radii[3]];
    }

    /** The titlebar is drawn above the client and can change height. */
    _barAbove() {
        return !this._compactMode() && !this._overlay &&
            !this.win.is_maximized() && !this.win.is_fullscreen() &&
            !this.win.minimized;
    }

    _sliding() {
        return this._chromeMode === 'sliding';
    }

    _capsuleMode() {
        return this._chromeMode === 'capsule';
    }

    /**
     * A pill that floats over the content: the capsule's title pill, and the
     * compact border's hover cluster. Both need the pill radius and the
     * floating edge instead of the titlebar corners.
     */
    _floatingBar() {
        return this._capsuleMode() || this._borderMode();
    }

    /** The compact border reveals its controls cluster only while hovered. */
    _borderRevealed() {
        return this._borderMode() &&
            (this._capsuleOpen || this._capsuleClosing);
    }

    /**
     * Border, sliding and capsule chrome reserve no strip: the client keeps
     * the rect Mutter gave it and the frame follows it (with an outline)
     * instead.
     */
    _compactMode() {
        return this._borderMode() || this._sliding() || this._capsuleMode();
    }

    _hoverPollMode() {
        return this._sliding() || this._capsuleMode() || this._borderMode();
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
        return Math.max(1, Math.round(BORDER_WIDTH * this._scale));
    }

    /**
     * Switch the chrome mode live. Border and sliding give the reserved strip
     * back to the client; always reserves it again. Maximized, fullscreen and
     * tiled windows stay where Mutter put them; their own policy owns the
     * geometry.
     */
    _setChromeMode(mode) {
        const next = ['border', 'sliding', 'capsule'].includes(mode)
            ? mode
            : 'always';
        if (next === this._chromeMode)
            return;
        // A drag or snap owning the hidden titlebar must not outlive the mode.
        this._endDrag();
        this._closeSlide(true);
        this._closeCapsule(true);
        this._chromeMode = next;
        this.actor.clip_to_allocation = this._sliding();
        if (this._floatingBar())
            this.titlebar.add_style_class_name('ssd-frame-floating');
        else
            this.titlebar.remove_style_class_name('ssd-frame-floating');
        this.title.visible = this._showTitle && !this._borderMode();
        if (this._compactMode()) {
            this.actor.add_style_class_name('ssd-frame-border');
            this.titlebar.visible = false;
            if (this.reserved && !this._overlay &&
                !this.win.is_maximized() && !this.win.is_fullscreen() &&
                !this.win.minimized) {
                const r = this.win.get_frame_rect();
                this.win.move_frame(true, r.x, r.y - this.height);
            }
            this.reserved = false;
        } else {
            this.actor.remove_style_class_name('ssd-frame-border');
            this.titlebar.visible = true;
            this._reserve();
        }
        this.titlebar.translation_y = 0;
        this.titlebar.opacity = 255;
        this._titlebarStyle = null;
        this._applyTitlebarStyle();
        this._lastLayout = null;
        this._shadowSource = null;
        this._applyFrameStyle();
        this._layout();
        this.restack();
        this.sync();
        if (this._hoverPollMode())
            this._startHoverTimer();
        else
            this._stopHoverTimer();
        console.log(`[ssd-frame-shell] chrome ${this.win.get_id()} ` +
            `${this._chromeMode} reserved=${this.reserved}`);
    }

    setSettings({height, radius, showTitle, panelMerge, chromeMode,
        autoColors}) {
        if (this._destroyed)
            return;
        if (chromeMode !== undefined && chromeMode !== this._chromeMode)
            this._setChromeMode(chromeMode);
        if (autoColors !== undefined && autoColors !== this._autoColors)
            this._setAutoColors(autoColors);
        if (panelMerge !== undefined && panelMerge !== this._panelMerge) {
            this._panelMerge = panelMerge;
            this.sync();
        }
        if (radius !== undefined && radius !== this._settingsRadius) {
            this._settingsRadius = radius;
            this.applyUserStyle(this._userStyle);
        }
        if (showTitle !== undefined && showTitle !== this._showTitle) {
            this._showTitle = showTitle;
            this.title.visible = showTitle && !this._borderMode();
        }
        if (height !== undefined && height !== this._baseHeight) {
            // Reserved mode moved the client down by the old height; move it
            // by the difference so the strip stays exact.
            const newHeight = Math.round(height * this._scale);
            const delta = newHeight - this.height;
            this._baseHeight = height;
            this.height = newHeight;
            if (this._barAbove()) {
                const r = this.win.get_frame_rect();
                // A drag keeps its grab point on the bar, so its baseline
                // moves with the strip as well.
                if (this._drag)
                    this._drag.winY += delta;
                this.win.move_frame(true, r.x, r.y + delta);
            }
            this._lastLayout = null;
            this._layout();
        }
    }

    _setAutoColors(enabled) {
        if (this._destroyed || enabled === this._autoColors)
            return;
        this._autoColors = enabled;
        if (enabled) {
            if (this._contentColors) {
                this._applyTitlebarStyle();
                this._applyFrameStyle();
            } else {
                this._scheduleSample(0);
            }
            return;
        }
        this._cancelSample();
        this._contentColors = null;
        this._resamplePending = false;
        console.log(`[ssd-frame-shell] colours ${this.win.get_id()} off`);
        this._applyTitlebarStyle();
        this._applyFrameStyle();
    }

    /**
     * Sample the content again after the user asks for it. A request that
     * lands while a sample is in flight is folded into one more run.
     */
    resampleColors() {
        if (this._destroyed || !this._autoColors)
            return;
        if (this._sampling) {
            this._resamplePending = true;
            return;
        }
        this._scheduleSample(0);
    }

    _cancelSample() {
        if (!this._sampleId)
            return;
        GLib.source_remove(this._sampleId);
        this._sampleId = 0;
    }

    _scheduleSample(delay = SAMPLE_DELAY_MS, retried = false) {
        if (this._destroyed || !this._autoColors)
            return;
        this._cancelSample();
        this._sampleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._sampleId = 0;
            this._sampleContent(retried);
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * Sample the client content once and derive the chrome palette from it.
     * The first attempt can run before the client committed a texture; a
     * single retry covers that without polling the content.
     */
    async _sampleContent(retried = false) {
        if (this._destroyed || !this._autoColors || this._sampling)
            return;
        this._sampling = true;
        let colour = null;
        try {
            colour = await sampleWindowColor(this.clientActor);
        } finally {
            this._sampling = false;
        }
        if (this._destroyed || !this._autoColors)
            return;
        // A refresh request that arrived during the sample is not lost.
        const resample = this._resamplePending;
        this._resamplePending = false;
        if (!colour) {
            if (resample || !retried)
                this._scheduleSample(SAMPLE_RETRY_MS, !resample);
            return;
        }
        this._contentColors = deriveChromeColors(colour);
        const {dark, titlebarBg, titlebarFg, border} = this._contentColors;
        console.log(`[ssd-frame-shell] colours ${this.win.get_id()} ` +
            `${titlebarBg} ${dark ? 'dark' : 'light'} ` +
            `rgb=${colour.r},${colour.g},${colour.b} border=${border} ` +
            `fg=${titlebarFg}`);
        this._applyTitlebarStyle();
        this._applyFrameStyle();
        if (resample)
            this._scheduleSample(0);
    }

    /**
     * Follow the Shell's colour scheme and high-contrast setting.
     */
    applyTheme() {
        if (this._destroyed || !this.actor)
            return;
        const settings = St.Settings.get();
        const scheme = St.SystemColorScheme;
        const dark = scheme
            ? settings.colorScheme === scheme.PREFER_DARK
            : true;
        const highContrast = Boolean(settings.highContrast);
        for (const name of ['ssd-frame-light', 'ssd-frame-dark',
            'ssd-frame-hc'])
            this.actor.remove_style_class_name(name);
        this.actor.add_style_class_name(highContrast
            ? 'ssd-frame-hc'
            : (dark ? 'ssd-frame-dark' : 'ssd-frame-light'));
        const mode = highContrast ? 'hc' : (dark ? 'dark' : 'light');
        if (this._themeMode !== mode) {
            this._themeMode = mode;
            console.log(`[ssd-frame-shell] theme ${this.win.get_id()} ${mode}`);
        }
        // The sampled palette is skipped in high contrast, so a theme switch
        // has to reapply the titlebar colours as well.
        this._applyTitlebarStyle();
        this._applyFrameStyle();
    }

    /** Keep the frame below the client, or above it in overlay mode. */
    restack() {
        if (this._destroyed || !this.actor)
            return;
        const parent = this.actor.get_parent();
        if (parent !== global.window_group)
            return;
        const actor = this.win.get_compositor_private();
        if (!actor || actor.get_parent() !== parent)
            return;
        // The capsule floats over the content while it is out, so the whole
        // frame (outline included) stays above the client there; the compact
        // border does the same while its hover cluster is out.
        const above = this._overlay || this._capsuleMode() ||
            this._borderRevealed();
        // The poll calls this every 150 ms; reordering an already correct
        // stack would still move the actor and queue a relayout, so check the
        // neighbours first.
        const children = parent.get_children();
        const frameIndex = children.indexOf(this.actor);
        const clientIndex = children.indexOf(actor);
        if (frameIndex < 0 || clientIndex < 0)
            return;
        if (above ? frameIndex === clientIndex + 1
            : frameIndex === clientIndex - 1)
            return;
        try {
            if (above)
                parent.set_child_above_sibling(this.actor, actor);
            else
                parent.set_child_below_sibling(this.actor, actor);
        } catch (_e) {
            // Window actors move between groups during overview transitions.
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._endDrag();
        this._stopHoverTimer();
        this._cancelSample();
        try {
            this.win.disconnectObject(this);
        } catch (_e) {
            // already gone
        }
        this._preview?.destroy();
        this._preview = null;
        this._resizeLayer?.destroy();
        this._resizeLayer = null;
        this._resizeHandles = null;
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
        this.actor?.destroy();
        this.actor = null;
        this._shadowLayers = [];
        this.titlebar = null;
        this.title = null;
        this.controls = null;
        this.dragBox = null;
        this.icon = null;
    }

    /** Move the window back up if the tag disappears before unmanage. */
    release() {
        if (this._destroyed)
            return;
        // An overlay window (tiled or at the work-area top) keeps the rect
        // Mutter gave it, even when an earlier reserved state set the flag:
        // only a client we moved down ourselves may be moved back up.
        if (this.reserved && !this._overlay && !this.win.is_maximized() &&
            !this.win.is_fullscreen() && !this.win.minimized) {
            const r = this.win.get_frame_rect();
            this.win.move_frame(true, r.x, r.y - this.height);
            console.log(`[ssd-frame-shell] release ${this.win.get_id()} ` +
                `y ${r.y} -> ${r.y - this.height}`);
        }
        this.destroy();
    }

    _reserve() {
        if (this.reserved || this._compactMode())
            return;
        if (this.win.is_maximized() || this.win.is_fullscreen() ||
            this.win.minimized)
            return;
        // A tiled or top-edge window has no room above it; keep the content
        // where Mutter put it and draw the bar over the first strip instead.
        if (this._overlayMode())
            return;
        const r = this.win.get_frame_rect();
        this.win.move_frame(true, r.x, r.y + this.height);
        this.reserved = true;
        console.log(`[ssd-frame-shell] reserve ${this.win.get_id()} ` +
            `y ${r.y} -> ${r.y + this.height}`);
    }

    _panelEligible() {
        return this._panelMerge &&
            this.win.is_maximized() &&
            this._monitor() === Main.layoutManager.primaryIndex &&
            this.win === global.display.focus_window &&
            !Main.overview.visible;
    }

    // A window keeps its old monitor number for a moment when a monitor is
    // unplugged, until Mutter moves it onto one that is left. Asking Mutter
    // for the scale or the work area of that stale index trips its own
    // assertions, so clamp it to a monitor that exists.
    _monitor() {
        const count = global.display.get_n_monitors();
        if (count <= 0)
            return -1;
        const monitor = this.win.get_monitor();
        if (monitor >= 0 && monitor < count)
            return monitor;
        return Math.min(Math.max(monitor, 0), count - 1);
    }

    _workArea(monitor = this._monitor()) {
        const count = global.display.get_n_monitors();
        if (monitor < 0 || count <= 0)
            return null;
        // Query the display, not the window: the window-based work area getter
        // walks the window's workspace list, which Mutter has already torn
        // down when a closing window emits its last state signals.
        const index = Math.min(monitor, count - 1);
        const workspace = global.workspace_manager.get_active_workspace();
        return workspace.get_work_area_for_monitor(index);
    }

    _monitorScale() {
        const monitor = this._monitor();
        if (monitor < 0)
            return 1;
        try {
            return Math.max(1, global.display.get_monitor_scale(monitor));
        } catch (_e) {
            return 1;
        }
    }

    _overlayMode() {
        if (this.win.is_fullscreen())
            return false;
        // The sliding bar has no reserved strip; it floats over the content
        // while it is out (or still retracting).
        if (this._sliding())
            return this._slidingOpen || this._slideClosing;
        // Border and capsule modes own no strip; the frame just follows the
        // client rect. The capsule is always drawn as a compact frame and
        // floats its pill on top while it is out.
        if (this._borderMode() || this._capsuleMode())
            return false;
        if (this.win.is_maximized())
            return !this._panelEligible();
        const rect = this.win.get_frame_rect();
        const area = this._workArea();
        if (!area)
            return false;
        return rect.y - this.height < area.y;
    }

    _layout() {
        if (this._destroyed)
            return;
        // Moving the client emits position-changed synchronously; without
        // this guard the nested layout would finish with the pre-move rect
        // and overwrite the corrected one.
        if (this._inLayout) {
            this._layoutPending = true;
            return;
        }
        this._inLayout = true;
        try {
            this._layoutOnce();
        } finally {
            this._inLayout = false;
        }
        if (this._layoutPending) {
            this._layoutPending = false;
            this._layout();
        }
    }

    _layoutOnce() {
        if (this._destroyed)
            return;
        const r = this.win.get_frame_rect();
        const width = Math.max(1, r.width);
        const height = Math.max(1, r.height);

        // The titlebar height is configured in logical pixels; the stage is in
        // device pixels, so a fractional monitor scale changes both the bar and
        // the reserved strip.
        const scale = this._monitorScale();
        if (scale !== this._scale) {
            const oldScale = this._scale;
            this._scale = scale;
            const newHeight = Math.round(this._baseHeight * scale);
            const delta = newHeight - this.height;
            this.height = newHeight;
            console.log(`[ssd-frame-shell] scale ${this.win.get_id()} ` +
                `${oldScale} -> ${scale} bar=${this.height}`);
            if (this._barAbove()) {
                const current = this.win.get_frame_rect();
                // A drag across monitors keeps the grabbed point on the bar;
                // without this the next motion would undo the strip move.
                if (this._drag)
                    this._drag.winY += delta;
                this.win.move_frame(true, current.x, current.y + delta);
            }
        }

        const overlay = this._overlayMode();
        if (overlay !== this._overlay) {
            this._overlay = overlay;
            this.titlebar.remove_style_class_name('ssd-frame-overlay');
            // A tiled/top-edge bar is flush with the monitor edge; a sliding
            // bar keeps its rounded top corners over the content.
            if (overlay && !this._sliding())
                this.titlebar.add_style_class_name('ssd-frame-overlay');
            this.restack();
            this._titlebarStyle = null;
            this._applyTitlebarStyle();
            this._applyFrameStyle();
            console.log(`[ssd-frame-shell] mode ${this.win.get_id()} ` +
                `${overlay ? 'overlay' : 'reserved'}`);
        }

        if (overlay) {
            // No room above the client: draw the bar over the content and put
            // it above the window actor so it stays clickable.
            this.actor.set_position(r.x, r.y);
            this.actor.set_size(width, this.height);
            this._layoutShadowLayers(width, this.height);
        } else if (this._compactMode()) {
            // Compact border: a thin frame just outside the client, with no
            // reserved strip and no titlebar.
            const border = this._borderWidth();
            this.actor.set_position(r.x - border, r.y - border);
            this.actor.set_size(width + 2 * border, height + 2 * border);
            this._layoutShadowLayers(width + 2 * border,
                height + 2 * border);
        } else {
            this.actor.set_position(r.x, r.y - this.height);
            this.actor.set_size(width, height + this.height);
            this._layoutShadowLayers(width, height + this.height);
        }
        if (this._floatingBar()) {
            // A pill floating over the top of the content, inside the outline:
            // the capsule centres the title pill, the compact border keeps a
            // small controls cluster against the top-right (top-left in RTL).
            const border = this._borderWidth();
            const inset = Math.max(2, Math.round(6 * this._scale));
            let pillWidth;
            let x;
            if (this._capsuleMode()) {
                const maxWidth = Math.round(CAPSULE_MAX_WIDTH * this._scale);
                pillWidth = Math.max(1, Math.min(width - 2 * inset,
                    maxWidth));
                x = Math.round((width + 2 * border - pillWidth) / 2);
            } else {
                // The cluster keeps the icon and the controls; its width is
                // fixed in logical pixels, so it grows with the monitor scale.
                pillWidth = Math.max(1, Math.min(width - 2 * inset,
                    Math.round(BORDER_CLUSTER_WIDTH * this._scale)));
                const rtl = this.titlebar.get_text_direction() ===
                    Clutter.TextDirection.RTL;
                x = rtl ? border + inset
                    : width + border - inset - pillWidth;
            }
            this._capsuleGeometry = {x, y: border + inset,
                width: pillWidth, height: this.height};
            this.titlebar.visible = this._capsuleOpen || this._capsuleClosing;
            this.titlebar.set_position(x, border + inset);
            this.titlebar.set_size(pillWidth, this.height);
            this._applyTitlebarStyle();
        } else {
            this.titlebar.visible = !this._compactMode() ||
                (this._sliding() && (this._slidingOpen || this._slideClosing));
            this.titlebar.set_position(0, 0);
            this.titlebar.set_size(width, this.height);
        }
        this._layoutResizeLayer();

        if (this._effect) {
            // Radii are logical pixels; the shader still antialiases at the
            // actor's (possibly larger) resource scale.
            const scale = this._scale;
            const texelScale = this.clientActor.get_resource_scale() || 1;
            // The titlebar hides the top corners; clip only the bottom ones.
            // Compact modes have no fixed titlebar above the content, so all
            // four corners are rounded; a window on the work-area bottom keeps
            // a square bottom edge.
            const radii = this._effectRadii()
                .map(value => Math.round(value * scale));
            this._effect.update(width, height, radii, texelScale);
            const effectEnabled = !this._square;
            if (this._effectAttached !== effectEnabled) {
                // Fullscreen and square states keep the actor effect-free, so
                // Mutter has a clean client buffer for direct scanout; a
                // disabled effect that stays attached still costs the check.
                this._effect.enabled = effectEnabled;
                try {
                    if (effectEnabled)
                        this.clientActor.add_effect(this._effect);
                    else
                        this.clientActor.remove_effect(this._effect);
                    this._effectAttached = effectEnabled;
                } catch (_e) {
                    // the actor is closing
                }
                console.log(`[ssd-frame-shell] effect ${this.win.get_id()} ` +
                    `${effectEnabled ? 'on' : 'off'}`);
            }
            this._effect.enabled = effectEnabled;
        }

        const key = `${this._chromeMode}:${overlay}:` +
            `${r.x},${r.y},${width}x${height}`;
        if (this._lastLayout !== key) {
            this._lastLayout = key;
            const border = this._compactMode() ? this._borderWidth() : 0;
            const left = this._overlay ? r.x : r.x - border;
            const top = this._overlay
                ? r.y
                : (this._compactMode() ? r.y - border : r.y - this.height);
            const outerWidth = width + 2 * border;
            const outerHeight = this._overlay
                ? this.height
                : (this._compactMode() ? height + 2 * border
                    : height + this.height);
            console.log(`[ssd-frame-shell] layout ${this.win.get_id()} ` +
                `${this._chromeMode} ${left},${top} ` +
                `${outerWidth}x${outerHeight}`);
        }
    }

    _applyFrameStyle() {
        if (this._destroyed)
            return;
        const focused = Boolean(this.win.appears_focused);
        const highContrast = Boolean(St.Settings.get().highContrast);
        const shadow = highContrast
            ? (focused
                ? (this._contrastShadow ?? this._shadow)
                : (this._contrastBackdropShadow ?? this._backdropShadow ??
                    this._shadow))
            : (focused
                ? this._shadow
                : (this._backdropShadow ?? this._shadow));
        // A tiled/edge-aligned window is not floating; libadwaita removes the
        // large shadow there, so the overlay strip gets a flat edge instead.
        // The compact border is its own outline and needs no shadow. CSS
        // lengths are logical pixels and St scales them with the monitor, so
        // the border and radii here stay logical; the actor geometry uses the
        // device-pixel width.
        // A maximized or fullscreen window is square, like libadwaita's
        // `window.csd.maximized`; the content effect is off for it too. A
        // window on the work-area bottom gets a square bottom edge.
        const radii = this._frameRadii();
        const border = this._compactMode() ? BORDER_WIDTH : 0;
        const cssRadii = radii.map(value => `${value + border}px`).join(' ');
        let style = `border-radius: ${cssRadii};`;
        // libadwaita draws a 1 px rim with `outline`. The frame has no
        // outline property in St, so the rim becomes a shadow layer; a
        // sampled content colour replaces it in the non-compact modes, which
        // otherwise only tint the titlebar.
        let ring = null;
        if (!this._compactMode() && !this._overlay) {
            const sampled = this._themeMode === 'hc'
                ? null
                : this._contentColors;
            ring = sampled
                ? this._ringColor(sampled.border)
                : (this._themeMode === 'hc'
                    ? (this._systemStyle?.contrastOutline ??
                        this._systemStyle?.outline)
                    : this._systemStyle?.outline);
        }
        let layerCount = 0;
        if (this._compactMode()) {
            const sampled = this._themeMode === 'hc'
                ? null
                : this._contentColors;
            const color = sampled?.border ??
                (this._themeMode === 'hc' ? '#ffffff'
                    : (this._themeMode === 'dark'
                        ? 'rgba(255, 255, 255, 0.14)'
                        : 'rgba(0, 0, 0, 0.20)'));
            this._ensureShadowLayers(0);
            style += ` border: ${border}px solid ${color}; box-shadow: none;`;
        } else if (this._overlay) {
            this._ensureShadowLayers(0);
            style += ' box-shadow: none;';
        } else {
            // One actor per libadwaita layer, because St drops extra shadows
            // from a single box-shadow value.
            const layers = [];
            if (ring)
                layers.push(`0 0 0 1px ${ring}`);
            const shadowText = shadow ?? this._fallbackShadow();
            if (shadowText)
                layers.push(...shadowLayers(shadowText));
            const actors = this._ensureShadowLayers(layers.length);
            for (let i = 0; i < layers.length; i++) {
                const text =
                    `border-radius: ${cssRadii}; box-shadow: ${layers[i]};`;
                const layer = actors[i];
                if (layer._ssdStyle !== text) {
                    layer._ssdStyle = text;
                    layer.set_style(text);
                }
                layer.visible = true;
            }
            layerCount = layers.length;
            style += ' box-shadow: none;';
        }
        this.actor.set_style(style);
        const source = this._compactMode()
            ? 'border'
            : (this._overlay ? 'flat' : (focused ? 'focus' : 'backdrop'));
        const key = `${source} ring=${ring ?? 'none'} layers=${layerCount}`;
        if (this._shadowSource !== key) {
            this._shadowSource = key;
            console.log(`[ssd-frame-shell] shadow ${this.win.get_id()} ` +
                `${source} ring=${ring ?? 'none'} layers=${layerCount}`);
        }
    }

    /**
     * One child actor per shadow layer, inserted below the titlebar. They are
     * allocated to the decorated rect like the frame itself.
     */
    _ensureShadowLayers(count) {
        if (!this.actor)
            return [];
        while (this._shadowLayers.length < count) {
            const layer = new St.Widget({
                style_class: 'ssd-frame-shadow',
                reactive: false,
                visible: false,
            });
            this.actor.insert_child_at_index(layer,
                this._shadowLayers.length);
            this._shadowLayers.push(layer);
        }
        for (let i = count; i < this._shadowLayers.length; i++)
            this._shadowLayers[i].visible = false;
        return this._shadowLayers.slice(0, count);
    }

    _layoutShadowLayers(width, height) {
        for (const layer of this._shadowLayers) {
            layer.set_position(0, 0);
            layer.set_size(Math.max(1, width), Math.max(1, height));
        }
    }

    /** The sampled border as a subtle 1 px rim over the theme hairline. */
    _ringColor(value) {
        const colour = parseCssColor(value);
        return colour
            ? `rgba(${colour.r}, ${colour.g}, ${colour.b}, 0.55)`
            : value;
    }

    /**
     * A shadow for a system without a readable libadwaita stylesheet and
     * without a user gtk.css shadow, so a window never ends up flat.
     */
    _fallbackShadow() {
        if (this._themeMode === 'hc') {
            return '0 0 0 1px #ffffff, ' +
                '0 3px 14px 3px rgba(0, 0, 0, 0.6)';
        }
        if (this._themeMode === 'dark') {
            return '0 0 0 1px rgba(255, 255, 255, 0.07), ' +
                '0 3px 14px 3px rgba(0, 0, 0, 0.45)';
        }
        return '0 0 0 1px rgba(0, 0, 0, 0.10), ' +
            '0 3px 12px 3px rgba(0, 0, 0, 0.22)';
    }

    _syncFocus() {
        if (this._destroyed)
            return;
        const focused = Boolean(this.win.appears_focused);
        if (focused)
            this.titlebar.add_style_class_name('ssd-frame-focused');
        else
            this.titlebar.remove_style_class_name('ssd-frame-focused');
        if (focused)
            this.titlebar.remove_style_class_name('ssd-frame-backdrop');
        else
            this.titlebar.add_style_class_name('ssd-frame-backdrop');
        // libadwaita fades the headerbar's contents to 50 % in the backdrop,
        // while the background keeps the backdrop colour. Dim the handle and
        // the controls, not the titlebar itself.
        const opacity = focused ? 255 : 128;
        if (this.dragBox)
            this.dragBox.opacity = opacity;
        if (this.controls)
            this.controls.opacity = opacity;
        if (this._focused !== focused) {
            this._focused = focused;
            console.log(`[ssd-frame-shell] focus ${this.win.get_id()} ` +
                `${focused ? 'true' : 'false'} handle=${opacity}`);
        }
        // The headerbar background follows focused/backdrop as well.
        this._applyTitlebarStyle();
        this._applyFrameStyle();
    }

    // The sliding bar has no actor to hover while it is hidden, and a stage
    // captured-event would stop arriving after the drag grab. Watch the
    // pointer from a small timeout instead: it also works while another
    // application holds a grab. The capsule uses the same poll.
    _startHoverTimer() {
        if (this._hoverTimerId || !this._hoverPollMode())
            return;
        this._hoverTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            HOVER_POLL_MS, () => {
                if (this._destroyed) {
                    this._hoverTimerId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                if (this._hoverPollMode() && this.actor?.visible) {
                    const [x, y] = global.get_pointer();
                    if (this._sliding())
                        this._updateSlide(x, y);
                    else
                        this._updateCapsule(x, y);
                }
                return GLib.SOURCE_CONTINUE;
            });
    }

    _stopHoverTimer() {
        if (!this._hoverTimerId)
            return;
        GLib.source_remove(this._hoverTimerId);
        this._hoverTimerId = 0;
    }

    _updateSlide(x, y) {
        if (this._destroyed || this._closing || !this._sliding() ||
            this._drag || this._slideClosing)
            return;
        const r = this.win.get_frame_rect();
        const inside = x >= r.x && x < r.x + Math.max(1, r.width);
        if (this._slidingOpen) {
            if (!inside || y < r.y || y >= r.y + this.height)
                this._closeSlide();
            return;
        }
        const trigger = Math.max(2, Math.round(8 * this._scale));
        if (inside && y >= r.y && y < r.y + trigger)
            this._openSlide();
    }

    _openSlide() {
        if (this._destroyed || this._slidingOpen || this._slideClosing)
            return;
        const r = this.win.get_frame_rect();
        this._slidingOpen = true;
        this._lastLayout = null;
        this._layout();
        const animated = this._animationsEnabled();
        this.titlebar.translation_y = animated ? -this.height : 0;
        if (animated) {
            this.titlebar.ease({
                translation_y: 0,
                duration: 140,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        console.log(`[ssd-frame-shell] slide ${this.win.get_id()} open` +
            `${animated ? '' : ' instant'} ` +
            `y=${r.y} bar=${Math.max(1, r.width)}x${this.height}`);
    }

    /**
     * Retract the bar. The frame stays above the client until the transition
     * ends, so the bar does not disappear behind the content mid-slide.
     */
    _closeSlide(immediate = false) {
        if (this._destroyed || (!this._slidingOpen && !this._slideClosing))
            return;
        this._slidingOpen = false;
        if (immediate || !this._animationsEnabled()) {
            this._slideClosing = false;
            this.titlebar.translation_y = 0;
            this._lastLayout = null;
            this._layout();
            if (!immediate) {
                console.log(`[ssd-frame-shell] slide ` +
                    `${this.win.get_id()} close instant`);
            }
            return;
        }
        this._slideClosing = true;
        this.titlebar.ease({
            translation_y: -this.height,
            duration: 120,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this._destroyed || !this.titlebar)
                    return;
                this._slideClosing = false;
                this.titlebar.translation_y = 0;
                this._lastLayout = null;
                this._layout();
                console.log(`[ssd-frame-shell] slide ${this.win.get_id()} close`);
            },
        });
    }

    /**
     * The floating pill of the capsule, or the compact border's controls
     * cluster. It opens when the pointer reaches the window's top edge (or the
     * pill itself) and fades away once the pointer leaves both, so it never
     * costs the client any geometry.
     */
    _updateCapsule(x, y) {
        if (this._destroyed || this._closing || !this._floatingBar() ||
            this._drag || this._capsuleClosing)
            return;
        const r = this.win.get_frame_rect();
        const inside = x >= r.x && x < r.x + Math.max(1, r.width);
        if (this._capsuleOpen) {
            const g = this._capsuleGeometry;
            const overCapsule = g && this.actor &&
                x >= this.actor.x + g.x && x < this.actor.x + g.x + g.width &&
                y >= this.actor.y + g.y && y < this.actor.y + g.y + g.height;
            const band = Math.max(3, Math.round(8 * this._scale));
            if (!inside || (!overCapsule && !(y >= r.y && y < r.y + band)))
                this._closeCapsule();
            return;
        }
        const trigger = Math.max(3, Math.round(6 * this._scale));
        if (inside && y >= r.y && y < r.y + trigger)
            this._openCapsule();
    }

    _openCapsule() {
        if (this._destroyed || this._capsuleOpen || this._capsuleClosing)
            return;
        const r = this.win.get_frame_rect();
        this._capsuleOpen = true;
        this._lastLayout = null;
        this._layout();
        // The compact border keeps the frame under the client while its
        // cluster is hidden; raise it so the pill is clickable.
        this.restack();
        this.titlebar.remove_transition('opacity');
        const animated = this._animationsEnabled();
        this.titlebar.opacity = animated ? 0 : 255;
        if (animated) {
            this.titlebar.ease({
                opacity: 255,
                duration: 120,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        console.log(`[ssd-frame-shell] ${this._pillName()} ` +
            `${this.win.get_id()} open${animated ? '' : ' instant'} ` +
            `y=${r.y} width=${this._capsuleGeometry?.width ?? 0}`);
    }

    _closeCapsule(immediate = false) {
        if (this._destroyed || (!this._capsuleOpen && !this._capsuleClosing))
            return;
        this._capsuleOpen = false;
        this.titlebar?.remove_transition('opacity');
        if (immediate || !this._animationsEnabled()) {
            this._capsuleClosing = false;
            if (this.titlebar) {
                this.titlebar.opacity = 255;
                this.titlebar.visible = false;
            }
            this._lastLayout = null;
            this._layout();
            this.restack();
            if (!immediate) {
                console.log(`[ssd-frame-shell] ${this._pillName()} ` +
                    `${this.win.get_id()} close instant`);
            }
            return;
        }
        this._capsuleClosing = true;
        this.titlebar.ease({
            opacity: 0,
            duration: 120,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this._destroyed || !this.titlebar || !this._capsuleClosing)
                    return;
                this._capsuleClosing = false;
                this.titlebar.opacity = 255;
                this.titlebar.visible = false;
                this._lastLayout = null;
                this._layout();
                // The compact border returns under the client, so the outline
                // no longer sits over the content.
                this.restack();
                console.log(`[ssd-frame-shell] ${this._pillName()} ` +
                    `${this.win.get_id()} close`);
            },
        });
    }

    /** The log name of the floating pill for the current chrome mode. */
    _pillName() {
        return this._borderMode() ? 'cluster' : 'capsule';
    }

    _buildResizeLayer() {
        const layer = new St.Widget({
            reactive: false,
            visible: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        const specs = [
            ['nw', Meta.GrabOp.RESIZING_NW],
            ['n', Meta.GrabOp.RESIZING_N],
            ['ne', Meta.GrabOp.RESIZING_NE],
            ['w', Meta.GrabOp.RESIZING_W],
            ['e', Meta.GrabOp.RESIZING_E],
            ['sw', Meta.GrabOp.RESIZING_SW],
            ['s', Meta.GrabOp.RESIZING_S],
            ['se', Meta.GrabOp.RESIZING_SE],
        ];
        this._resizeHandles = new Map();
        for (const [kind, op] of specs) {
            const handle = new St.Widget({
                style_class: 'ssd-resize-handle',
                reactive: true,
            });
            handle.connect('button-press-event', (_actor, event) => {
                if (event.get_button() !== 1)
                    return Clutter.EVENT_PROPAGATE;
                this.win.activate(global.get_current_time());
                this._beginResize(op, event);
                return Clutter.EVENT_STOP;
            });
            layer.add_child(handle);
            this._resizeHandles.set(kind, handle);
        }
        Main.uiGroup.add_child(layer);
        this._resizeLayer = layer;
    }

    _beginResize(op, event) {
        let sprite = null;
        try {
            const backend = global.stage.get_context().get_backend();
            sprite = backend.get_sprite(global.stage, event);
        } catch (_e) {
            // null sprite
        }
        this.win.begin_grab_op(op, sprite, event.get_time(), null);
    }

    _layoutResizeLayer() {
        if (!this._resizeLayer || this._destroyed)
            return;
        const r = this.win.get_frame_rect();
        const border = this._compactMode() ? this._borderWidth() : 0;
        const top = this._overlay
            ? r.y
            : (this._compactMode() ? r.y - border : r.y - this.height);
        const height = this._overlay
            ? r.height
            : (this._compactMode() ? r.height + 2 * border
                : r.height + this.height);
        const width = Math.max(1, r.width + 2 * border);
        const edge = Math.max(2, Math.round(6 * this._scale));
        const corner = Math.max(3, Math.round(10 * this._scale));
        this._resizeLayer.set_position(r.x - border, top);
        this._resizeLayer.set_size(width, height);
        const rects = {
            nw: [0, 0, corner, corner],
            n: [corner, 0, Math.max(1, width - 2 * corner), edge],
            ne: [width - corner, 0, corner, corner],
            w: [0, corner, edge, Math.max(1, height - 2 * corner)],
            e: [width - edge, corner, edge, Math.max(1, height - 2 * corner)],
            sw: [0, height - corner, corner, corner],
            s: [corner, height - edge, Math.max(1, width - 2 * corner), edge],
            se: [width - corner, height - corner, corner, corner],
        };
        for (const [kind, handle] of this._resizeHandles) {
            const [x, y, w, h] = rects[kind];
            handle.set_position(x, y);
            handle.set_size(w, h);
        }
    }

    sync() {
        if (this._destroyed || this._closing)
            return;
        const win = this.win;
        // Do not call showing_on_its_workspace(): Mutter asserts when the
        // window is being unmanaged and its workspace list is already gone.
        // The client actor is hidden for windows on other workspaces, which
        // is the same signal without touching that state.
        const onScreen = this.clientActor && this.clientActor.visible;
        // A maximized window the panel cannot host (unfocused, or not on the
        // primary monitor) keeps an overlay strip; only the focused primary
        // maximized window gives up its frame to the panel.
        const panel = this._panelEligible();
        const visible = !win.minimized && !win.is_fullscreen() && !panel &&
            !Main.overview.visible && onScreen;
        if (!visible) {
            this._closeSlide(true);
            this._closeCapsule(true);
        }
        if (this.actor.visible !== visible) {
            console.log(`[ssd-frame-shell] state ${this.win.get_id()} ` +
                `visible=${visible} overview=${Main.overview.visible} ` +
                `actor=${onScreen} ` +
                `max=${win.is_maximized()} full=${win.is_fullscreen()} ` +
                `min=${win.minimized}`);
        }
        this.actor.visible = visible;
        if (this.maximizeButton) {
            this.maximizeButton.child.icon_name = this._maximizeIcon();
            this.maximizeButton.accessible_name =
                win.is_maximized() ? 'Restore' : 'Maximize';
        }
        // Maximized, fullscreen and natively tiled windows are square, like
        // libadwaita's maximized window. The frame style follows the change.
        const square = this._squareState();
        const squareChanged = square !== this._square;
        this._square = square;
        this._layout();
        if (squareChanged) {
            this._titlebarStyle = null;
            this._applyTitlebarStyle();
            this._shadowSource = null;
            this._applyFrameStyle();
        }
        if (this._resizeLayer) {
            const resizeVisible = visible &&
                win === global.display.focus_window &&
                !win.is_maximized() && !win.is_fullscreen() &&
                !Main.overview.visible;
            this._resizeLayer.visible = resizeVisible;
        }
    }

    _onPress(event) {
        if (this._destroyed || event.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        const time = event.get_time();
        if (this._lastPress &&
            time - this._lastPress.time < DOUBLE_CLICK_MS &&
            Math.abs(x - this._lastPress.x) < CLICK_DISTANCE &&
            Math.abs(y - this._lastPress.y) < CLICK_DISTANCE) {
            this._lastPress = null;
            this._toggleMaximize();
            return Clutter.EVENT_STOP;
        }
        this._lastPress = {time, x, y};

        try {
            this.win.activate(global.get_current_time());
            this._startDrag(event);
        } catch (e) {
            console.log(`[ssd-frame-shell] drag failed: ${e}`);
        }
        return Clutter.EVENT_STOP;
    }

    // A Mutter move grab anchors the pointer inside the client's frame, and
    // the titlebar is outside that rectangle; the first motion would pull the
    // content top to the pointer. Move the window ourselves instead, keeping
    // the pointer where it was grabbed. Snapping and edge tiling are P1.
    setAccent(accent) {
        this._accent = accent || '#3584e4';
        this._applyAccent();
    }

    _applyAccent() {
        if (!this._preview || this._destroyed)
            return;
        this._preview.set_style(
            `background-color: ${this._accent}; border: 2px solid ${this._accent};`);
        this._preview.opacity = 72;
    }

    _startDrag(event) {
        const [x, y] = event.get_coords();
        const rect = this.win.get_frame_rect();
        this._drag = {x, y, winX: rect.x, winY: rect.y, winW: rect.width,
            overlay: this._overlay};
        if (!this._preview) {
            this._preview = new St.Widget({
                style_class: 'ssd-snap-preview',
                reactive: false,
                visible: false,
            });
            Main.uiGroup.add_child(this._preview);
            this._applyAccent();
        }
        try {
            this._grab = global.stage.grab(this.dragBox);
        } catch (_e) {
            this._grab = null;
        }
        if (!this._grab) {
            // Last resort: let Mutter move the window, accepting the offset.
            let sprite = null;
            try {
                const backend = global.stage.get_context().get_backend();
                sprite = backend.get_sprite(global.stage, event);
            } catch (_e) {
                // null sprite
            }
            this.win.begin_grab_op(Meta.GrabOp.MOVING, sprite,
                event.get_time(), null);
            return;
        }
        this._motionId = this.dragBox.connect('motion-event',
            (_actor, motion) => this._onMotion(motion));
        this._releaseId = this.dragBox.connect('button-release-event',
            () => this._endDrag());
    }

    _onMotion(event) {
        if (!this._drag || this._destroyed)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        let winX = Math.round(this._drag.winX + x - this._drag.x);
        let winY = Math.round(this._drag.winY + y - this._drag.y);

        // Keep the grab area reachable: at least 120 px of the window and its
        // top strip stay on the monitor under the pointer.
        const monitor = this._monitorAt(x, y) ?? this._monitor();
        const area = this._workArea(monitor);
        if (!area)
            return Clutter.EVENT_PROPAGATE;
        const keepVisible = Math.min(120, this._drag.winW);
        winX = Math.min(Math.max(winX, area.x - this._drag.winW + keepVisible),
            area.x + area.width - keepVisible);
        // The grabbed bar keeps its top edge in the work area. A reserved bar
        // sits above the client rect and a top-edge overlay bar over the
        // content, so the client clamp differs by the bar height. The compact
        // modes draw their bar over the content and keep the plain clamp.
        const barOffset = this._compactMode() || this._drag.overlay
            ? 0
            : this.height;
        winY = Math.min(Math.max(winY, area.y + barOffset),
            area.y + area.height - this.height * 2);

        // Leaving the top edge: the bar has to move above the content. Move
        // the client down by the same amount in this motion, otherwise the bar
        // jumps up out from under the pointer and the client keeps no strip.
        if (this._drag.overlay && !this._compactMode() &&
            !this.win.is_maximized() && !this.win.is_fullscreen() &&
            winY >= area.y + this.height) {
            const oldY = winY;
            winY += this.height;
            this._drag.winY += this.height;
            this._drag.overlay = false;
            this.reserved = true;
            console.log(`[ssd-frame-shell] reserve ${this.win.get_id()} ` +
                `y ${oldY} -> ${winY} drag`);
        }
        this.win.move_frame(true, winX, winY);

        this._snap = this._snapTarget(x, y);
        if (this._snap) {
            this._preview.set_position(this._snap.rect.x, this._snap.rect.y);
            this._preview.set_size(this._snap.rect.width, this._snap.rect.height);
            this._preview.visible = true;
        } else {
            this._preview.visible = false;
        }
        return Clutter.EVENT_STOP;
    }

    _snapTarget(x, y) {
        const monitor = this._monitorAt(x, y);
        if (monitor === null)
            return null;
        const area = this._workArea(monitor);
        if (!area)
            return null;
        const threshold = Math.round(SNAP_THRESHOLD * this._scale);
        const nearLeft = x <= area.x + threshold;
        const nearRight = x >= area.x + area.width - threshold;
        const nearTop = y <= area.y + threshold;
        if (!nearLeft && !nearRight && !nearTop)
            return null;

        const halfWidth = Math.round(area.width / 2);
        const halfHeight = Math.round(area.height / 2);
        if (nearTop && !nearLeft && !nearRight)
            return {kind: 'maximize', rect: area};
        if (nearTop && nearLeft)
            return {kind: 'top-left', rect: {x: area.x, y: area.y, width: halfWidth, height: halfHeight}};
        if (nearTop && nearRight)
            return {kind: 'top-right', rect: {x: area.x + halfWidth, y: area.y, width: halfWidth, height: halfHeight}};
        if (nearLeft)
            return {kind: 'left', rect: {x: area.x, y: area.y, width: halfWidth, height: area.height}};
        return {kind: 'right', rect: {x: area.x + halfWidth, y: area.y, width: halfWidth, height: area.height}};
    }

    _monitorAt(x, y) {
        for (let i = 0; i < global.display.get_n_monitors(); i++) {
            const g = global.display.get_monitor_geometry(i);
            if (x >= g.x && x < g.x + g.width &&
                y >= g.y && y < g.y + g.height)
                return i;
        }
        return null;
    }

    _endDrag() {
        if (this._snap) {
            const {kind, rect} = this._snap;
            if (kind === 'maximize') {
                this.win.maximize();
            } else {
                this.win.move_resize_frame(true,
                    rect.x, rect.y, rect.width, rect.height);
            }
            console.log(`[ssd-frame-shell] snap ${kind} ` +
                `${rect.x},${rect.y} ${rect.width}x${rect.height}`);
            this._snap = null;
        }
        if (this._preview)
            this._preview.visible = false;
        if (this._motionId) {
            this.dragBox?.disconnect(this._motionId);
            this._motionId = 0;
        }
        if (this._releaseId) {
            this.dragBox?.disconnect(this._releaseId);
            this._releaseId = 0;
        }
        this._grab?.dismiss();
        this._grab = null;
        this._drag = null;
    }

    _toggleMaximize() {
        if (this.win.is_maximized())
            this.win.unmaximize();
        else
            this.win.maximize();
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

    _button(iconName, styleClass, callback, accessibleName) {
        const button = new St.Button({
            style_class: `ssd-frame-button ${styleClass}`,
            reactive: true,
            track_hover: true,
            can_focus: false,
            accessible_name: accessibleName,
            child: new St.Icon({icon_name: iconName, icon_size: 14}),
        });
        button.connect('clicked', callback);
        return button;
    }

    _makeIcon() {
        try {
            const app = Shell.WindowTracker.get_default()
                .get_window_app(this.win);
            if (app) {
                const icon = app.create_icon_texture(ICON_SIZE);
                icon.y_align = Clutter.ActorAlign.CENTER;
                icon.add_style_class_name('ssd-frame-icon');
                return icon;
            }
        } catch (_e) {
            // fall through to the generic icon
        }
        return new St.Icon({
            icon_name: 'application-x-executable-symbolic',
            icon_size: ICON_SIZE,
            style_class: 'ssd-frame-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
    }

    _title() {
        return this.win.get_title() || this.win.get_wm_class() || '';
    }
}
