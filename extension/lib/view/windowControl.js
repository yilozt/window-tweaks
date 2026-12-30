// One window control, drawn with the user's theme.
//
// libadwaita and a user's gtk.css describe the close/minimize/maximize buttons
// with a button rule (size, padding, margin, background) and a child image
// rule (padding, the circle behind the glyph). Some themes replace the whole
// button with a -gtk-scaled() image. The frame reads those states in
// userStyle.js; this widget applies them and swaps between normal, hover,
// active and backdrop art, exactly like the GTK button would.
//
// With no theme rule (or in high contrast) the stylesheet's own control
// classes keep the accessible fallback look.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';

const STATE_CHAINS = {
    normal: ['normal'],
    hover: ['normal', 'hover'],
    active: ['normal', 'hover', 'active'],
    backdrop: ['normal', 'backdrop'],
    backdropHover: ['normal', 'backdrop', 'backdropHover'],
    backdropActive: ['normal', 'backdrop', 'backdropHover',
        'backdropActive'],
};

function clamp(value, low, high) {
    return Math.min(Math.max(value, low), high);
}

function parseColor(text) {
    if (typeof text !== 'string')
        return null;
    const value = text.trim();
    let match = value.match(/^#([0-9a-f]{3,8})$/i);
    if (match) {
        const hex = match[1];
        if (![3, 4, 6, 8].includes(hex.length))
            return null;
        const step = hex.length <= 4 ? 1 : 2;
        const part = index => hex.slice(index * step, index * step + step);
        const channel = index => parseInt(
            step === 1 ? part(index) + part(index) : part(index), 16);
        return {
            r: channel(0),
            g: channel(1),
            b: channel(2),
            a: (hex.length === 4 || hex.length === 8
                ? channel(3) / 255 : 1),
        };
    }
    match = value.match(
        /^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*(?:[,/]\s*([\d.]+))?\s*\)$/i);
    if (!match)
        return null;
    return {
        r: Number(match[1]),
        g: Number(match[2]),
        b: Number(match[3]),
        a: match[4] === undefined ? 1 : Number(match[4]),
    };
}

function currentColorBackground(alpha, colour) {
    const parsed = parseColor(colour);
    if (!parsed)
        return null;
    return `rgba(${Math.round(parsed.r)}, ${Math.round(parsed.g)}, ` +
        `${Math.round(parsed.b)}, ${(parsed.a * alpha).toFixed(3)})`;
}

function lengthNumber(value, fallback = 16) {
    if (typeof value !== 'string')
        return fallback;
    const match = value.match(/^(-?\d+(?:\.\d+)?)px$/);
    return match ? Number(match[1]) : fallback;
}

/** One state of one control, with normal as its base. */
function resolvedState(controlStyle, variant, state) {
    const variantStyle = controlStyle?.[variant] ??
        controlStyle?.normal;
    const button = {};
    const image = {};
    for (const name of STATE_CHAINS[state] ?? ['normal']) {
        const entry = variantStyle?.[name];
        if (!entry)
            continue;
        Object.assign(button, entry.button ?? {});
        Object.assign(image, entry.image ?? {});
    }
    return {button, image};
}

function styleText(parts) {
    return parts.filter(Boolean).join(' ');
}

function add(parts, name, value) {
    if (value !== null && value !== undefined && value !== '')
        parts.push(`${name}: ${value};`);
}

function buttonCss(decls) {
    const parts = [];
    add(parts, 'min-width', decls.minWidth);
    add(parts, 'min-height', decls.minHeight);
    add(parts, 'width', decls.width);
    add(parts, 'height', decls.height);
    add(parts, 'padding', decls.padding);
    add(parts, 'padding-top', decls.paddingTop);
    add(parts, 'padding-right', decls.paddingRight);
    add(parts, 'padding-bottom', decls.paddingBottom);
    add(parts, 'padding-left', decls.paddingLeft);
    add(parts, 'margin', decls.margin);
    add(parts, 'margin-top', decls.marginTop);
    add(parts, 'margin-right', decls.marginRight);
    add(parts, 'margin-bottom', decls.marginBottom);
    add(parts, 'margin-left', decls.marginLeft);
    add(parts, 'border-radius', decls.borderRadius);
    add(parts, 'background-color', decls.backgroundColor);
    if (decls.border === null)
        add(parts, 'border', 'none');
    if (decls.borderWidth && decls.borderColor)
        add(parts, 'border', `${decls.borderWidth} ` +
            `${decls.borderStyle ?? 'solid'} ${decls.borderColor}`);
    else if (decls.borderColor)
        add(parts, 'border-color', decls.borderColor);
    add(parts, 'color', decls.color);
    add(parts, 'box-shadow', decls.boxShadow);
    return styleText(parts);
}

function imageCss(decls, foreground) {
    const parts = [];
    add(parts, 'padding', decls.padding);
    add(parts, 'padding-top', decls.paddingTop);
    add(parts, 'padding-right', decls.paddingRight);
    add(parts, 'padding-bottom', decls.paddingBottom);
    add(parts, 'padding-left', decls.paddingLeft);
    add(parts, 'margin', decls.margin);
    add(parts, 'margin-top', decls.marginTop);
    add(parts, 'margin-right', decls.marginRight);
    add(parts, 'margin-bottom', decls.marginBottom);
    add(parts, 'margin-left', decls.marginLeft);
    // GTK draws the circle behind a window-control glyph on the image child,
    // so its radius has to travel with the image; without it the
    // hover/pressed background paints as a square.
    add(parts, 'border-radius', decls.borderRadius);
    if (decls.backgroundColorCurrent !== undefined) {
        const background = currentColorBackground(
            decls.backgroundColorCurrent, decls.color ?? foreground);
        if (background)
            add(parts, 'background-color', background);
    } else {
        add(parts, 'background-color', decls.backgroundColor);
    }
    add(parts, 'color', decls.color);
    add(parts, 'box-shadow', decls.boxShadow);
    return styleText(parts);
}

function imageFor(decls) {
    if (decls.backgroundImage && typeof decls.backgroundImage === 'object')
        return decls.backgroundImage;
    if (decls.iconSource?.image)
        return decls.iconSource.image;
    return null;
}

function chooseImage(image, scale) {
    if (!image)
        return null;
    return scale > 1.01 ? (image.large ?? image.small) : image.small;
}

function giconFor(uri) {
    if (!uri)
        return null;
    try {
        const file = /^[a-z][a-z0-9+.-]*:/i.test(uri)
            ? Gio.File.new_for_uri(uri)
            : Gio.File.new_for_path(uri);
        return new Gio.FileIcon({file});
    } catch (_e) {
        return null;
    }
}

export const WindowControl = GObject.registerClass({
    GTypeName: 'SsdFrameWindowControl',
}, class WindowControl extends St.Button {
    _init({control, iconName, accessibleName, onActivate}) {
        const icon = new St.Icon({
            icon_name: iconName,
            icon_size: 16,
            y_align: Clutter.ActorAlign.CENTER,
        });
        super._init({
            style_class: `ssd-frame-button ssd-frame-${control}`,
            reactive: true,
            track_hover: true,
            can_focus: false,
            // A control keeps its own height, like GTK's headerbar buttons:
            // the hover padding grows the control a few pixels, and its
            // neighbours in the cluster must not stretch with it (St's
            // box layout fills the cross axis by default).
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: accessibleName,
            child: icon,
        });
        this._control = control;
        this._icon = icon;
        this._fallbackIcon = iconName;
        this._controlStyle = null;
        this._contentOpacity = 0.5;
        this._foreground = null;
        this._scale = 1;
        this._backdrop = false;
        this._maximized = false;
        this._hover = false;
        this._active = false;
        this._proxyHidden = false;
        this._lastApplied = false;
        this._lastResolved = null;
        this._lastScale = NaN;
        this._lastForeground = null;
        this._lastBackdrop = false;
        this._lastContentOpacity = NaN;
        this._lastFallbackIcon = null;
        this._lastIconStyle = null;
        this._resolvedSource = null;
        this._resolvedVariant = null;
        this._resolvedState = null;
        this._resolved = null;

        this.connect('notify::hover', () => {
            if (this._proxyHidden)
                return;
            const hover = Boolean(this.hover);
            if (hover === this._hover)
                return;
            this._hover = hover;
            this._apply();
        });
        this.connect('button-press-event', () => {
            this.setPressed(true);
            return 0; // Clutter.EVENT_PROPAGATE
        });
        this.connect('button-release-event', () => {
            this.setPressed(false);
            return 0;
        });
        if (onActivate)
            this.connect('clicked', onActivate);
        this._apply();
    }

    /** Stable control identity for layout and style caches. */
    get controlName() {
        return this._control;
    }

    /** Which decoration-layout side currently owns this control. */
    get decorationSide() {
        return this._decorationSide ?? null;
    }

    set decorationSide(side) {
        this._decorationSide = side ?? null;
    }

    /** Current pointer/keyboard style state, exposed read-only for caches. */
    get hoverState() {
        return Boolean(this._hover);
    }

    get pressedState() {
        return Boolean(this._active);
    }

    /** Hide the St painting while the proxy titlebar texture owns the button. */
    setProxyHidden(hidden) {
        const value = Boolean(hidden);
        if (value === this._proxyHidden)
            return;
        this._proxyHidden = value;
        if (value) {
            this.opacity = 0;
            return;
        }
        // Captured hover was tracked while the proxy owned the control; do not
        // let a native hover event that was ignored in the meantime clear it.
        if (this.hover)
            this._hover = true;
        this._lastApplied = false;
        this._apply();
    }

    /** Update hover state while the St painting is opacity-hidden. */
    setProxyHover(hover) {
        const value = Boolean(hover);
        if (value === this._hover)
            return false;
        this._hover = value;
        this._apply();
        return true;
    }

    /** Update the active visual state while a press is held. */
    setPressed(pressed) {
        const value = Boolean(pressed);
        if (value === this._active)
            return;
        this._active = value;
        this._apply();
    }

    get backdropState() {
        return Boolean(this._backdrop);
    }

    get maximizedState() {
        return Boolean(this._maximized);
    }

    /** The control map from userStyle.js, or null for the CSS fallback. */
    setThemeStyle(controlStyle) {
        const next = controlStyle ?? null;
        if (next === this._controlStyle)
            return;
        this._controlStyle = next;
        this._apply();
    }

    setScale(scale) {
        if (scale === this._scale)
            return;
        this._scale = scale;
        this._apply();
    }

    setContentOpacity(opacity) {
        const value = Number(opacity);
        if (!Number.isFinite(value) || value === this._contentOpacity)
            return;
        this._contentOpacity = clamp(value, 0, 1);
        this._apply();
    }

    setForeground(colour) {
        const value = colour ?? null;
        if (value === this._foreground)
            return;
        this._foreground = value;
        this._apply();
    }

    setBackdrop(backdrop) {
        const value = Boolean(backdrop);
        if (value === this._backdrop)
            return;
        this._backdrop = value;
        this._apply();
    }

    setMaximized(maximized) {
        const value = Boolean(maximized);
        if (value === this._maximized)
            return;
        this._maximized = value;
        this._apply();
    }

    setFallbackIcon(iconName) {
        if (iconName === this._fallbackIcon)
            return;
        this._fallbackIcon = iconName;
        this._apply();
    }

    _state() {
        if (this._active)
            return this._backdrop ? 'backdropActive' : 'active';
        if (this._hover)
            return this._backdrop ? 'backdropHover' : 'hover';
        return this._backdrop ? 'backdrop' : 'normal';
    }

    _apply() {
        if (!this._icon)
            return;
        const state = this._state();
        const variant = this._maximized ? 'maximized' : 'normal';
        if (!this._controlStyle) {
            this._clearTheme();
            this.opacity = this._proxyHidden ? 0 : 255;
            return;
        }
        if (this._resolvedSource !== this._controlStyle ||
            this._resolvedVariant !== variant ||
            this._resolvedState !== state) {
            this._resolved = resolvedState(this._controlStyle, variant, state);
            this._resolvedSource = this._controlStyle;
            this._resolvedVariant = variant;
            this._resolvedState = state;
        }
        const {button, image} = this._resolved;
        if (this._lastApplied &&
            this._lastResolved === this._resolved &&
            this._lastScale === this._scale &&
            this._lastForeground === this._foreground &&
            this._lastBackdrop === this._backdrop &&
            this._lastContentOpacity === this._contentOpacity &&
            this._lastFallbackIcon === this._fallbackIcon)
            return;
        this._lastApplied = true;
        this._lastResolved = this._resolved;
        this._lastScale = this._scale;
        this._lastForeground = this._foreground;
        this._lastBackdrop = this._backdrop;
        this._lastContentOpacity = this._contentOpacity;
        this._lastFallbackIcon = this._fallbackIcon;

        const imageSpec = imageFor(button) ?? imageFor(image);
        const imageMode = Boolean(imageSpec);
        const fallbackName = image.iconSource?.iconName ??
            button.iconSource?.iconName;
        const iconColour = image.color ?? button.color ?? this._foreground;
        const declaredSize = image.iconSize ?? button.iconSize;
        const imageSize = image.backgroundSize?.height ??
            button.backgroundSize?.height ?? button.minHeight ??
            image.minHeight;
        const iconSize = imageMode
            ? Math.max(1, Math.round(imageSize !== undefined &&
                imageSize !== null
                ? lengthNumber(imageSize, 16) : (declaredSize ?? 16)))
            : Math.max(1, Math.round(declaredSize ?? 16));

        this.add_style_class_name('ssd-frame-button-themed');
        if (imageMode)
            this.add_style_class_name('ssd-frame-button-image');
        else
            this.remove_style_class_name('ssd-frame-button-image');

        const buttonStyle = buttonCss(button);
        this.set_style(buttonStyle);
        const iconStyle = imageCss(image, iconColour);
        if (iconStyle !== this._lastIconStyle) {
            this._lastIconStyle = iconStyle;
            this._icon.set_style(iconStyle);
        }
        this._icon.icon_size = iconSize;

        if (imageMode) {
            const uri = chooseImage(imageSpec, this._scale);
            const gicon = giconFor(uri);
            if (gicon) {
                this._icon.gicon = gicon;
            } else {
                this._icon.gicon = null;
                this._icon.icon_name = fallbackName ?? this._fallbackIcon;
            }
        } else {
            this._icon.gicon = null;
            this._icon.icon_name = fallbackName ?? this._fallbackIcon;
        }

        let opacity = button.opacity;
        if (opacity === undefined)
            opacity = this._backdrop ? this._contentOpacity : 1;
        this.opacity = this._proxyHidden ? 0 :
            Math.round(clamp(opacity, 0, 1) * 255);
    }

    _clearTheme() {
        this.remove_style_class_name('ssd-frame-button-themed');
        this.remove_style_class_name('ssd-frame-button-image');
        this.set_style('');
        this._icon.set_style('');
        this._icon.gicon = null;
        this._icon.icon_name = this._fallbackIcon;
        this._icon.icon_size = 16;
        this._lastApplied = false;
        this._lastResolved = null;
        this._lastScale = NaN;
        this._lastForeground = null;
        this._lastBackdrop = false;
        this._lastContentOpacity = NaN;
        this._lastFallbackIcon = null;
        this._lastIconStyle = null;
        this._resolvedSource = null;
        this._resolvedVariant = null;
        this._resolvedState = null;
        this._resolved = null;
        this._icon.opacity = 255;
        this.opacity = this._proxyHidden ? 0 : 255;
    }
});
