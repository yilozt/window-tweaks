// Theme and stylesheet application for a frame's view.
//
// The stylist turns resolved theme data (libadwaita + user gtk.css + sampled
// colours) into St styles and classes on a FrameView. It keeps only the
// last-applied style keys as caches, so Frame can stay an orchestrator and
// style changes remain cheap to reapply.

import {debugLog} from '../log.js';
import Clutter from 'gi://Clutter';
import St from 'gi://St';

import {borderOffset, borderShift, chromeContrast, hasVisibleOffset,
    layerBorderOffset, offsetBorderColor, parseCssColor,
    recolourSampledRings, shiftColor} from '../contentColors.js';
import {parseShadowText} from '../windowChrome.js';
import {WindowControl} from '../windowControl.js';

const CAPSULE_GAP = 6;
const CAPSULE_PAD_X = 12;
const CAPSULE_PAD_Y = 6;
const CAPSULE_CONTENT_GAP = 6;

/** Read a CSS padding/margin shorthand as physical top/right/bottom/left. */
function cssBox(value, fallback = {top: 0, right: 0, bottom: 0, left: 0}) {
    if (!value)
        return {...fallback};
    const parts = String(value).trim().split(/\s+/)
        .map(part => Number.parseFloat(part))
        .map(number => Number.isFinite(number) ? number : 0);
    if (parts.length === 0 || parts.length > 4)
        return {...fallback};
    const [top, right = top, bottom = top, left = right] = parts;
    return {top, right, bottom, left};
}

/** One metric box from userStyle.js, or the parsed shorthand text. */
function metricBox(text, box) {
    if (!text || String(text).includes('-'))
        return {top: 0, right: 0, bottom: 0, left: 0};
    if (box && ['top', 'right', 'bottom', 'left']
        .every(side => Number.isFinite(box[side])))
        return box;
    return cssBox(text);
}

function pxLength(value) {
    if (typeof value === 'number')
        return Number.isFinite(value) ? value : 0;
    const match = String(value ?? '').trim().match(
        /^(-?(?:\d+(?:\.\d+)?|\.\d+))(?:px)?$/);
    return match ? Number(match[1]) : 0;
}

function isTransparent(value) {
    if (!value)
        return false;
    const text = value.trim().toLowerCase();
    if (text === 'transparent')
        return true;
    const match = text.match(/^rgba\([^)]*,\s*([\d.]+)\s*\)$/);
    return match ? Number(match[1]) === 0 : false;
}

function controlSpacing(themeStyle) {
    const spacing = themeStyle?.controlsSpacing;
    return Number.isFinite(spacing) ? Math.max(0, Math.round(spacing)) : 3;
}

function controlsSide(view) {
    const count = box => (box?.get_children?.() ?? [])
        .filter(child => child instanceof WindowControl).length;
    return count(view.startBox) > count(view.endBox) ? 'start' : 'end';
}

export class Stylist {
    constructor() {
        this._titlebarStyle = null;
        this._titlePillStyle = null;
        this._controlsPillStyle = null;
        this._titleStyle = null;
        this._appLabelStyle = null;
        this._frameStyle = null;
        this._titlebarContrast = null;
        this._titlebarInfo = null;
        this._iconStyle = null;
        this._shadowSource = null;
        this._shadowLayerCache = new Map();
        this._shadowLastText = null;
        this._shadowLastRing = null;
        this._shadowLastLayers = null;
        this._partitionLayout = null;
        this._themeClasses = null;
        this._accentPreview = null;
        this._accentStyle = null;
        this._controlsThemeStyle = null;
        this._controlsKey = null;
    }

    /** Drop the cached titlebar style; the next pass re-applies it. */
    invalidateTitlebar() {
        this._titlebarStyle = null;
        this._titleStyle = null;
        this._appLabelStyle = null;
        this._controlsThemeStyle = null;
        this._controlsKey = null;
    }

    /** Drop the cached shadow log key; the next pass logs and applies it. */
    invalidateShadow() {
        this._shadowSource = null;
    }

    destroy() {
        this._titlebarStyle = null;
        this._titlePillStyle = null;
        this._controlsPillStyle = null;
        this._titleStyle = null;
        this._appLabelStyle = null;
        this._frameStyle = null;
        this._titlebarContrast = null;
        this._titlebarInfo = null;
        this._iconStyle = null;
        this._shadowSource = null;
        this._shadowLayerCache = null;
        this._shadowLastText = null;
        this._shadowLastRing = null;
        this._shadowLastLayers = null;
        this._partitionLayout = null;
        this._themeClasses = null;
        this._accentPreview = null;
        this._accentStyle = null;
        this._controlsThemeStyle = null;
        this._controlsKey = null;
    }

    libadwaitaPalette(state) {
        if (state.themeMode === 'hc' || !state.systemStyle?.palette)
            return null;
        return state.systemStyle.palette[
            state.themeMode === 'dark' ? 'dark' : 'light'];
    }

    effectiveForeground(themeStyle, sampledColors, state) {
        const sampled = state.themeMode === 'hc'
            ? null : sampledColors?.titlebarFg;
        return sampled ?? themeStyle?.headerbarFg ??
            this.libadwaitaPalette(state)?.headerbarFg ?? null;
    }

    /**
     * The sampled sidebar + divider + content layout when it can drive the
     * titlebar. High contrast keeps its palette; a floating pill is narrower
     * than the window and does not align with the content columns.
     */
    partitionData(themeStyle, sampledColors, state) {
        if (state.themeMode === 'hc')
            return null;
        const sampled = sampledColors;
        if (!sampled?.partition || !sampled.uniform ||
            state.titlebarOverlayActive || state.floatingBar)
            return null;
        return sampled.partition;
    }

    titlebarShade(themeStyle, state) {
        if (state.themeMode === 'hc')
            return null;
        return themeStyle?.headerbarShade ??
            state.systemStyle?.headerbarShade ?? null;
    }

    /**
     * The window controls draw a circle in their own foreground colour, so
     * the circle follows the sampled or gtk.css headerbar text. Without one,
     * the light/dark theme class owns the controls.
     */
    setTitlebarContrast(view, contrast) {
        if (!view || view._destroyed || !view.titlebar)
            return;
        const name = contrast ? `ssd-frame-${contrast}` : null;
        if (this._titlebarContrast === name)
            return;
        if (this._titlebarContrast)
            view.titlebar.remove_style_class_name(this._titlebarContrast);
        this._titlebarContrast = name;
        if (name)
            view.titlebar.add_style_class_name(name);
    }

    applyTitleStyle(view, themeStyle, sampledColors, state) {
        if (!view?.title)
            return;
        const style = state.themeMode === 'hc' ? null : themeStyle;
        const title = style?.title;
        const padding = [];
        if (state.capsuleMode) {
            padding.push('padding: 0;');
        } else if (title?.padding) {
            padding.push(`padding: ${title.padding};`);
        } else {
            for (const [name, value] of [
                ['padding-left', title?.paddingLeft],
                ['padding-right', title?.paddingRight],
                ['padding-top', title?.paddingTop],
                ['padding-bottom', title?.paddingBottom],
            ]) {
                if (value)
                    padding.push(`${name}: ${value};`);
            }
        }
        const parts = [...padding];
        if (title?.fontSize)
            parts.push(`font-size: ${title.fontSize};`);
        if (title?.fontWeight)
            parts.push(`font-weight: ${title.fontWeight};`);
        const titleStyle = parts.join(' ');
        if (this._titleStyle !== titleStyle) {
            this._titleStyle = titleStyle;
            view.title.set_style(titleStyle);
        }
        if (view.appLabel) {
            const appStyle = 'padding: 0; font-size: 10px; ' +
                'font-weight: 500;';
            if (this._appLabelStyle !== appStyle) {
                this._appLabelStyle = appStyle;
                view.appLabel.set_style(appStyle);
            }
        }
    }

    /** The theme's window-controls container inset and margin. */
    applyControlBoxStyle(view, themeStyle, state) {
        const metrics = themeStyle?.metrics;
        // St's box layout does not stay stable with a negative outer margin,
        // and a negative padding is invalid CSS. Keep the usable part.
        const padding = metrics?.controlsPadding?.includes('-')
            ? null : metrics?.controlsPadding;
        const margin = metrics?.controlsMargin?.includes('-')
            ? null : metrics?.controlsMargin;
        const spacing = `spacing: ${controlSpacing(themeStyle)}px;`;
        // The theme's `windowcontrols` inset belongs to the box that carries
        // the buttons; an icon-only box must not inherit its negative margin.
        for (const box of [view.startBox, view.endBox]) {
            if (!box)
                continue;
            const value = spacing +
                (box === view.controls
                    ? (padding ? `padding: ${padding};` : '') +
                        (margin ? `margin: ${margin};` : '')
                    : '');
            if (box._boxStyle === value)
                continue;
            box._boxStyle = value;
            box.set_style(value);
        }
    }

    /**
     * Inputs that determine every control's appearance. Comparing them lets a
     * repeated apply (focus, sync, titlebar relayout) skip the whole group
     * while leaving WindowControl's own hover/active state handling untouched.
     */
    _controlStyleKey(view, themeStyle, sampledColors, state) {
        const styles = state.themeMode === 'hc'
            ? null : themeStyle?.controls;
        const metrics = themeStyle?.metrics;
        const opacity = themeStyle?.contentOpacity ?? 0.5;
        const foreground = this.effectiveForeground(themeStyle,
            sampledColors, state);
        const buttons = [];
        for (const [name, button] of view.buttons) {
            const parent = button.get_parent?.();
            const place = parent === view.startBox ? 's'
                : parent === view.endBox ? 'e'
                    : parent === view.controlsPill ? 'p'
                        : parent === view.controls ? 'c' : 'o';
            buttons.push(`${name}:${button._decorationSide ?? ''}:${place}`);
        }
        const controlsChildren = [];
        for (const child of view.controls?.get_children?.() ?? []) {
            if (child instanceof WindowControl) {
                controlsChildren.push(
                    `${child._control}:${child._decorationSide ?? ''}`);
            }
        }
        const iconParent = view.icon?.get_parent?.();
        const iconPlace = iconParent === view.titlePill ? 'p'
            : iconParent === view.dragBox ? 'd'
                : iconParent === view.capsuleText ? 'c' : 'o';
        return [
            state.themeMode,
            state.focused ? 1 : 0,
            state.maximized ? 1 : 0,
            state.scale ?? '',
            state.capsuleMode ? 1 : 0,
            state.controlsSide ?? '',
            styles ? 1 : 0,
            opacity,
            foreground ?? '',
            metrics?.controlsPadding ?? '',
            metrics?.controlsMargin ?? '',
            controlSpacing(themeStyle),
            view.titlebar?.get_text_direction?.() ?? '',
            view.controls === view.startBox ? 's'
                : view.controls === view.endBox ? 'e'
                    : view.controls === view.controlsPill ? 'p' : 'o',
            view.icon?._decorationSide ?? '',
            iconPlace,
            buttons.join(','),
            controlsChildren.join(','),
        ].join('|');
    }

    applyControlStyles(view, themeStyle, sampledColors, state) {
        if (!view || view._destroyed || !view.buttons)
            return;
        const key = this._controlStyleKey(view, themeStyle,
            sampledColors, state);
        if (this._controlsThemeStyle === themeStyle &&
            this._controlsKey === key)
            return;
        this._controlsThemeStyle = themeStyle;
        this._controlsKey = key;
        this.applyControlBoxStyle(view, themeStyle, state);
        const styles = state.themeMode === 'hc'
            ? null : themeStyle?.controls;
        const opacity = themeStyle?.contentOpacity ?? 0.5;
        const foreground = this.effectiveForeground(themeStyle,
            sampledColors, state);
        const focused = Boolean(state.focused);
        for (const [name, button] of view.buttons) {
            const controlStyle = styles?.[name] ?? null;
            const sideStyle = controlStyle?.sides?.[button._decorationSide] ??
                controlStyle;
            button.setThemeStyle(sideStyle);
            button.setContentOpacity(opacity);
            button.setScale(state.scale);
            button.setForeground(foreground);
            button.setBackdrop(!focused);
            button.setMaximized(name === 'maximize'
                ? Boolean(state.maximized) : false);
        }
        this.applyIconStyle(view, themeStyle, sampledColors, state);
    }

    /**
     * The icon's outer edge lines up with the outer window control: the theme
     * pads and margins the controls box and its buttons, so the icon carries
     * the same inset on its own side instead of sitting on the window edge.
     * The titlebar padding is already on both sides, so only the difference
     * goes onto the icon.
     */
    applyIconStyle(view, themeStyle, sampledColors, state) {
        const icon = view?.icon;
        if (!icon)
            return;
        const styles = state.themeMode === 'hc'
            ? null : themeStyle?.controls;
        // In the split capsule the icon sits inside the title pill; the
        // controls pill has its own padding, so no outer-edge margin is
        // needed to mirror the controls inset.
        if (state.capsuleMode) {
            const style = 'margin-left: 0px; margin-right: 0px;';
            if (this._iconStyle !== style) {
                this._iconStyle = style;
                icon.set_style(style);
            }
            return;
        }
        const metrics = themeStyle?.metrics;
        const padding = cssBox(metrics?.titlebarPadding ?? '0 6px');
        let marginLeft = 0;
        let marginRight = 0;
        const iconSide = icon._decorationSide;
        const parent = icon.get_parent();
        const controlsSideValue = state.controlsSide ?? controlsSide(view);
        const controls = view.controls;
        const isRtl = view.titlebar?.get_text_direction() ===
            Clutter.TextDirection.RTL;
        const physicalLeft = side => (side === 'start') !== isRtl;
        if (parent && iconSide && controlsSideValue &&
            iconSide !== controlsSideValue && controls) {
            const children = parent.get_children();
            const outer = iconSide === 'start' ? children[0]
                : children[children.length - 1];
            if (outer === icon) {
                const controlsPad = metricBox(metrics?.controlsPadding,
                    metrics?.controlsPaddingBox);
                const controlsMargin = metricBox(metrics?.controlsMargin,
                    metrics?.controlsMarginBox);
                const controlsOuter = physicalLeft(controlsSideValue)
                    ? 'left' : 'right';
                const iconOuter = physicalLeft(iconSide) ? 'left' : 'right';
                let buttonMargin = 0;
                const buttons = controls.get_children().filter(child =>
                    child instanceof WindowControl);
                const outerButton = controlsSideValue === 'start'
                    ? buttons[0] : buttons[buttons.length - 1];
                if (outerButton) {
                    const controlStyle = styles?.[outerButton._control] ?? null;
                    const sideStyle = controlStyle?.sides?.[
                        outerButton._decorationSide] ?? controlStyle;
                    const button = sideStyle?.normal?.normal?.button;
                    buttonMargin = pxLength(controlsOuter === 'left'
                        ? button?.marginLeft : button?.marginRight);
                }
                const controlsInset = padding[controlsOuter] +
                    controlsMargin[controlsOuter] +
                    controlsPad[controlsOuter] + buttonMargin;
                const extra = controlsInset - padding[iconOuter];
                if (extra > 0) {
                    if (iconOuter === 'left')
                        marginLeft = extra;
                    else
                        marginRight = extra;
                }
            }
        }
        const style = `margin-left: ${marginLeft}px; ` +
            `margin-right: ${marginRight}px;`;
        if (this._iconStyle === style)
            return;
        this._iconStyle = style;
        icon.set_style(style);
    }

    /** Paint the titlebar column bands and carry the divider through them. */
    applyPartitionStyle(view, themeStyle, sampledColors, state) {
        if (!view)
            return;
        const data = this.partitionData(themeStyle, sampledColors, state);
        if (!data) {
            view.partitionBg?.hide();
            return;
        }
        view.ensurePartition?.();
        const bg = view.partitionBg;
        if (!bg)
            return;
        const segments = data.segments;
        const left = segments[0];
        const right = segments[segments.length - 1];
        const line = segments.length > 2 ? segments[1] : null;
        const radii = state.flatTitlebar ? [0, 0]
            : [state.radii[0], state.radii[1]];
        const rgb = colour =>
            `rgb(${colour.r}, ${colour.g}, ${colour.b})`;
        const leftStyle = `background-color: ${rgb(left.color)}; ` +
            `border-radius: ${radii[0]}px 0 0 0;`;
        const rightStyle = `background-color: ${rgb(right.color)}; ` +
            `border-radius: 0 ${radii[1]}px 0 0;`;
        const lineStyle = line
            ? `background-color: ${rgb(line.color)};` : '';
        if (view.partitionLeft._partitionStyle !== leftStyle) {
            view.partitionLeft._partitionStyle = leftStyle;
            view.partitionLeft.set_style(leftStyle);
        }
        if (view.partitionRight._partitionStyle !== rightStyle) {
            view.partitionRight._partitionStyle = rightStyle;
            view.partitionRight.set_style(rightStyle);
        }
        if (view.partitionLine._partitionStyle !== lineStyle) {
            view.partitionLine._partitionStyle = lineStyle;
            view.partitionLine.set_style(lineStyle);
        }
        view.partitionLine.visible = Boolean(line);
        this.layoutPartition(view, themeStyle, sampledColors, state);
    }

    /** Place the titlebar colour bands inside the frame's full title strip. */
    layoutPartition(view, themeStyle, sampledColors, state) {
        if (!view)
            return;
        const data = this.partitionData(themeStyle, sampledColors, state);
        const width = Math.max(0, Math.round(state.titlebarWidth ?? 0));
        if (!data || width < 2) {
            view.partitionBg?.hide();
            return;
        }
        view.ensurePartition?.();
        const bg = view.partitionBg;
        if (!bg)
            return;
        const height = Math.max(1, state.height + state.titlebarOverlap);
        const segments = data.segments;
        const left = segments[0];
        const right = segments[segments.length - 1];
        const line = segments.length > 2 ? segments[1] : null;
        const leftEnd = Math.max(1, Math.min(width - 1,
            Math.round(left.end * width)));
        let rightStart = Math.max(leftEnd, Math.min(width - 1,
            Math.round(right.start * width)));
        if (line && rightStart <= leftEnd)
            rightStart = Math.min(width - 1, leftEnd + 1);
        const rightWidth = Math.max(1, width - rightStart);
        const lineWidth = Math.max(1, rightStart - leftEnd);
        const visible = Boolean(state.titlebarVisible) &&
            !state.titlebarOverlayActive && !state.floatingBar;
        const hasLine = Boolean(line);
        const layout = this._partitionLayout;
        if (layout &&
            layout.width === width && layout.height === height &&
            layout.leftEnd === leftEnd && layout.rightStart === rightStart &&
            layout.rightWidth === rightWidth &&
            layout.lineWidth === lineWidth && layout.hasLine === hasLine &&
            layout.visible === visible) {
            if (bg.visible !== visible)
                bg.visible = visible;
            return;
        }
        if (!layout) {
            this._partitionLayout = {
                width, height, leftEnd, rightStart, rightWidth, lineWidth,
                hasLine, visible,
            };
        } else {
            layout.width = width;
            layout.height = height;
            layout.leftEnd = leftEnd;
            layout.rightStart = rightStart;
            layout.rightWidth = rightWidth;
            layout.lineWidth = lineWidth;
            layout.hasLine = hasLine;
            layout.visible = visible;
        }
        bg.set_position(0, 0);
        bg.set_size(width, height);
        view.partitionLeft.set_position(0, 0);
        view.partitionLeft.set_size(leftEnd, height);
        view.partitionRight.set_position(rightStart, 0);
        view.partitionRight.set_size(rightWidth, height);
        if (line) {
            view.partitionLine.set_position(leftEnd, 0);
            view.partitionLine.set_size(lineWidth, height);
        }
        bg.visible = visible;
    }

    /**
     * Headerbar colours, radius and the libadwaita separator. The capsule
     * floats over the content, so it always uses a full pill radius and keeps
     * its own CSS shadow instead of the headerbar shade.
     */
    applyTitlebar(view, themeStyle, sampledColors, state) {
        if (!view || view._destroyed || !view.titlebar)
            return;
        // High contrast owns the titlebar palette; a user gtk.css must not
        // override the accessible colours.
        const style = state.themeMode === 'hc' ? null : themeStyle;
        // Sampled content colours are an explicit choice, so they win over
        // the theme colours. High contrast keeps its own palette.
        const sampled = state.themeMode === 'hc' ? null : sampledColors;
        // A backdrop window uses libadwaita's headerbar backdrop colour,
        // which is the window background rather than the headerbar colour.
        const focused = Boolean(state.focused);
        const themeBg = focused ? style?.headerbarBg
            : (style?.headerbarBackdrop ?? style?.headerbarBg);
        const system = this.libadwaitaPalette(state);
        const systemBg = focused ? system?.headerbarBg
            : (system?.headerbarBackdrop ?? system?.headerbarBg);
        const partition = this.partitionData(themeStyle, sampledColors, state);
        const overlayTitlebar = state.titlebarOverlayActive;
        let bg = sampled?.titlebarBg ?? themeBg ?? systemBg;
        // A transparent headerbar means "let the window background show", as
        // GTK does. A reserved strip has no client under it, so it takes the
        // window colour; the overlay titlebar really shows the content.
        if (overlayTitlebar) {
            bg = 'transparent';
        } else if (partition) {
            // The partition background widgets paint the column bands.
            bg = 'transparent';
        } else if (bg === 'transparent' || isTransparent(bg)) {
            bg = style?.windowBg ?? system?.windowBg ??
                state.systemStyle?.palette?.[state.themeMode === 'dark'
                    ? 'dark' : 'light']?.windowBg ?? bg;
        }
        const fg = sampled?.titlebarFg ?? style?.headerbarFg ??
            system?.headerbarFg;
        const metrics = style?.metrics;
        const capsule = state.capsuleMode;
        const padding = `padding: ${metrics?.titlebarPadding ?? '0 6px'};`;
        // A sampled bar takes the colour of the content's top edge, so the
        // seam is invisible and no separator is drawn.
        const shade = state.floatingBar || state.autoColors ||
            overlayTitlebar ? null : this.titlebarShade(themeStyle, state);
        // High contrast draws its own separator as a border, so the controls
        // keep the CSS palette there.
        const contrast = state.themeMode === 'hc' ? null : chromeContrast(fg);
        this.setTitlebarContrast(view, contrast);
        if (capsule) {
            // The outer bar is only a transparent flex row holding the two
            // floating pills; each pill carries its own background, radius
            // and CSS edge/shadow.
            const text = `spacing: ${CAPSULE_GAP}px; padding: 0; ` +
                `border-radius: 0; background-color: transparent;` +
                (fg ? ` color: ${fg};` : '') + ' box-shadow: none;';
            if (this._titlebarStyle !== text) {
                this._titlebarStyle = text;
                view.titlebar.set_style(text);
            }
            const pillRadius = `border-radius: ` +
                `${Math.max(0, Math.round(state.radius))}px;`;
            const pillPadding =
                `padding: ${CAPSULE_PAD_Y}px ${CAPSULE_PAD_X}px;`;
            const pill = pillPadding + pillRadius +
                (bg ? ` background-color: ${bg};` : '') +
                (fg ? ` color: ${fg};` : '');
            const titlePill = `spacing: ${CAPSULE_CONTENT_GAP}px;` + pill;
            const controlsPill =
                `spacing: ${controlSpacing(themeStyle)}px;` + pill;
            if (this._titlePillStyle !== titlePill) {
                this._titlePillStyle = titlePill;
                view.titlePill.set_style(titlePill);
            }
            if (this._controlsPillStyle !== controlsPill) {
                this._controlsPillStyle = controlsPill;
                view.controlsPill.set_style(controlsPill);
            }
        } else {
            // The bar is the top edge of the window, so its corners must
            // match the window radius the content shader clips below. A
            // headerbar's own radius (a MacTahoe theme keeps it square, for
            // instance) belongs to an inner headerbar, not to the frame.
            const radius = state.floatingBar
                ? `border-radius: ${Math.round(state.height / 2)}px;`
                : state.flatTitlebar
                    ? 'border-radius: 0;'
                    : `border-radius: ${state.radii[0]}px ` +
                        `${state.radii[1]}px 0 0;`;
            const text = `spacing: ${controlSpacing(themeStyle)}px;` +
                padding + radius +
                (bg ? ` background-color: ${bg};` : '') +
                (fg ? ` color: ${fg};` : '') +
                // St's inset offset paints one extra pixel; a negative spread
                // keeps the theme's headerbar border at its 1 px logical width.
                (shade ? ` box-shadow: inset 0 -1px 0 -1px ${shade};` : '');
            if (this._titlebarStyle !== text) {
                this._titlebarStyle = text;
                view.titlebar.set_style(text);
            }
        }
        this.applyTitleStyle(view, themeStyle, sampledColors, state);
        this.applyControlStyles(view, themeStyle, sampledColors, state);
        this.applyPartitionStyle(view, themeStyle, sampledColors, state);
        const info = `bg=${bg ?? 'theme'} fg=${fg ?? 'theme'} ` +
            `shade=${shade ?? 'none'} controls=${contrast ?? 'theme'}`;
        if (this._titlebarInfo !== info) {
            this._titlebarInfo = info;
            const winId = state.winId ?? view.win?.get_id?.() ?? 0;
            debugLog(`[window-tweaks] titlebar ${winId} ${info}`);
        }
    }

    /**
     * The compact border's colour. The compact stroke sits outside the client
     * over the desktop, so a raw translucent outline would be composited on
     * the wrong surface; composite it over the theme background (or over the
     * sampled titlebar colour under `auto-colors`) instead. High contrast
     * keeps its own opaque ring.
     */
    shiftedRingColor(themeStyle, background, state) {
        if (state.themeMode === 'hc')
            return null;
        const outline = themeStyle?.outline ??
            themeStyle?.borderColor ?? state.systemStyle?.outline;
        const base = background ?? themeStyle?.windowBg ??
            state.systemStyle?.windowBg;
        const shift = borderShift(base, outline);
        const colour = shiftColor(base, shift);
        return colour
            ? `rgb(${colour.r}, ${colour.g}, ${colour.b})`
            : null;
    }

    /**
     * The theme's titlebar background for the current focus state. This is
     * the reference colour a sampled border is transformed from.
     */
    themeTitlebarColor(themeStyle, state) {
        const style = state.themeMode === 'hc' ? null : themeStyle;
        const focused = Boolean(state.focused);
        const system = this.libadwaitaPalette(state);
        const themeBg = focused ? style?.headerbarBg
            : (style?.headerbarBackdrop ?? style?.headerbarBg);
        const systemBg = focused ? system?.headerbarBg
            : (system?.headerbarBackdrop ?? system?.headerbarBg);
        let bg = parseCssColor(themeBg) ? themeBg
            : (parseCssColor(systemBg) ? systemBg : null);
        if (!bg) {
            const fallback = style?.windowBg ?? system?.windowBg ??
                state.systemStyle?.windowBg;
            bg = parseCssColor(fallback) ? fallback : null;
        }
        return bg;
    }

    /**
     * The theme titlebar-to-border offset in HSL. The outline is composited
     * over the theme titlebar so a translucent outline yields its visible
     * colour; if it is invisible there (a white outline over a white
     * headerbar), the hard shadow border ring supplies the offset instead.
     */
    _themeBorderOffset(themeStyle, state, shadowText) {
        const titlebar = this.themeTitlebarColor(themeStyle, state);
        if (!titlebar)
            return null;
        const offset = borderOffset(titlebar,
            this.rimColor(themeStyle, state));
        if (hasVisibleOffset(offset))
            return offset;
        for (const layer of parseShadowText(shadowText ?? '')) {
            const [dx = 0, dy = 0, spread = 0, sigma = 0] = layer.shape ?? [];
            if (dx !== 0 || dy !== 0 || sigma !== 0 || spread <= 0)
                continue;
            const ringOffset = layerBorderOffset(titlebar, layer.color);
            if (hasVisibleOffset(ringOffset))
                return ringOffset;
        }
        return null;
    }

    /**
     * The rim in sampling mode: the theme's titlebar-to-border HSL offset
     * applied to the sampled titlebar colour.
     */
    sampledRingColor(themeStyle, sampledColors, state, shadowText = null) {
        if (!sampledColors || state.themeMode === 'hc')
            return null;
        const offset = this._themeBorderOffset(themeStyle, state, shadowText);
        return offsetBorderColor(sampledColors.titlebarBg, offset);
    }

    /** The theme outline the rim paints inside the window edge. */
    rimColor(themeStyle, state) {
        if (state.themeMode === 'hc') {
            return state.systemStyle?.contrastOutline ??
                state.systemStyle?.outline;
        }
        return themeStyle?.outline ?? themeStyle?.borderColor ??
            state.systemStyle?.outline;
    }

    /**
     * A shadow for a system without a readable libadwaita stylesheet and
     * without a user gtk.css shadow, so a window never ends up flat.
     */
    fallbackShadow(state) {
        if (state.themeMode === 'hc') {
            return '0 0 0 1px #ffffff, ' +
                '0 3px 14px 3px rgba(0, 0, 0, 0.6)';
        }
        if (state.themeMode === 'dark') {
            return '0 0 0 1px rgba(255, 255, 255, 0.07), ' +
                '0 3px 14px 3px rgba(0, 0, 0, 0.45)';
        }
        return '0 0 0 1px rgba(0, 0, 0, 0.10), ' +
            '0 3px 12px 3px rgba(0, 0, 0, 0.22)';
    }

    /** Parse and recolour a shadow for a sampled border, cached by both. */
    _sampledShadowLayers(shadowText, sampledRing) {
        if (this._shadowLastLayers !== null &&
            this._shadowLastText === shadowText &&
            this._shadowLastRing === sampledRing)
            return this._shadowLastLayers;
        const key = `${shadowText ?? ''}\u0000${sampledRing ?? ''}`;
        let layers = this._shadowLayerCache?.get(key);
        if (!layers) {
            layers = recolourSampledRings(parseShadowText(shadowText),
                sampledRing);
            if (!this._shadowLayerCache)
                this._shadowLayerCache = new Map();
            if (this._shadowLayerCache.size >= 16)
                this._shadowLayerCache.clear();
            this._shadowLayerCache.set(key, layers);
        }
        this._shadowLastText = shadowText;
        this._shadowLastRing = sampledRing;
        this._shadowLastLayers = layers;
        return layers;
    }

    applyFrame(view, themeStyle, sampledColors, state) {
        if (!view || view._destroyed)
            return;
        // The CSD mode frame draws no border and no shadow: the app's own
        // chrome is rounded by the CSD shader, and only the hover capsule is
        // ours.
        if (view.chromeOnly) {
            if (this._frameStyle !== '') {
                this._frameStyle = '';
                view.actor.set_style('');
            }
            view.chrome?.setVisible(false);
            return;
        }
        const focused = Boolean(state.focused);
        const highContrast = Boolean(St.Settings.get().highContrast);
        const shadow = highContrast
            ? (focused
                ? (state.contrastShadow ?? state.shadow)
                : (state.contrastBackdropShadow ?? state.backdropShadow ??
                    state.shadow))
            : (focused
                ? state.shadow
                : (state.backdropShadow ?? state.shadow));
        const shadowText = shadow ?? this.fallbackShadow(state);
        // A tiled/edge-aligned window is not floating; libadwaita removes the
        // large shadow there, so the overlay strip gets a flat edge instead.
        // The compact border is its own outline and needs no shadow. CSS
        // lengths are logical pixels and St scales them with the monitor, so
        // the border and radii here stay logical; the actor geometry uses the
        // device-pixel width.
        // A maximized or fullscreen window is square, like libadwaita's
        // `window.csd.maximized`; the content effect is off for it too. A
        // window on the work-area bottom gets a square bottom edge.
        const radii = state.frameRadii;
        const outlineWidth = Math.max(1, themeStyle?.outlineWidth ?? 1);
        const compactBorder = state.compactMode ? state.borderWidth : 0;
        const border = state.compactMode ? outlineWidth : 0;
        const cssBorder = border;
        const cssRadii = `${radii[0] + cssBorder}px ` +
            `${radii[1] + cssBorder}px ${radii[2] + cssBorder}px ` +
            `${radii[3] + cssBorder}px`;
        // The frame actor stays a transparent container for the titlebar;
        // geometry and the CSS radius remain visible to the test hook. All
        // shadow layers and the inner outline are painted by the one chrome
        // actor through ChromeEffect.
        const style = `border-radius: ${cssRadii}; box-shadow: none;`;
        const sampledRing = this.sampledRingColor(themeStyle,
            sampledColors, state, shadowText);
        const themeRing = this.shiftedRingColor(themeStyle, null, state);
        const rimColor = this.rimColor(themeStyle, state);
        let ring = null;
        let layerCount = 0;
        let chromeState;
        if (state.compactMode) {
            // The compact border is painted outside the client, so it keeps
            // the composited colour: a raw translucent outline would land on
            // the desktop instead of on a window surface. High contrast keeps
            // its own opaque ring.
            const color = sampledRing ?? themeRing ??
                (state.themeMode === 'hc' ? '#ffffff'
                    : (themeStyle?.outline ??
                        themeStyle?.borderColor ??
                        (state.themeMode === 'dark'
                            ? 'rgba(255, 255, 255, 0.14)'
                            : 'rgba(0, 0, 0, 0.20)')));
            ring = color;
            const parsed = parseCssColor(color);
            // The compact chrome carries the same theme shadow as the
            // reserved one; only the strip above the content is gone. Its
            // border is the outer outline band, measured in actor pixels so
            // it fills the frame expansion on scaled monitors.
            const layers = this._sampledShadowLayers(
                shadowText, sampledRing);
            chromeState = {
                active: true,
                radii: [
                    radii[0] + compactBorder, radii[1] + compactBorder,
                    radii[2] + compactBorder, radii[3] + compactBorder,
                ],
                outlineColor: parsed ? [parsed.r / 255, parsed.g / 255,
                    parsed.b / 255, parsed.a] : [0, 0, 0, 0],
                outlineCss: color,
                outlineWidth: compactBorder,
                layers,
            };
            layerCount = layers.length;
        } else if (state.overlay) {
            chromeState = {
                active: false,
                radii,
                outlineColor: [0, 0, 0, 0],
                outlineCss: '',
                outlineWidth: 0,
                layers: [],
            };
        } else {
            // In sampled mode the window border is derived from the theme's
            // titlebar-to-border relationship: the theme titlebar and its
            // rendered border give an HSL offset, applied to the sampled
            // titlebar. The inner outline and the hard border-ring shadow
            // layers use that colour; blurred drop shadows keep the theme's.
            const borderColor = sampledRing ?? rimColor;
            ring = borderColor;
            const layers = this._sampledShadowLayers(shadowText, sampledRing);
            const parsed = parseCssColor(borderColor);
            chromeState = {
                active: Boolean(parsed || layers.length),
                radii,
                outlineColor: parsed ? [parsed.r / 255, parsed.g / 255,
                    parsed.b / 255, parsed.a] : [0, 0, 0, 0],
                outlineCss: borderColor ?? '',
                outlineWidth: parsed ? outlineWidth : 0,
                layers,
            };
            layerCount = layers.length;
        }
        if (this._frameStyle !== style) {
            this._frameStyle = style;
            view.actor.set_style(style);
        }
        if (view.chrome) {
            view.chrome.setState(chromeState);
            state.syncChromeFollow?.();
            view.chrome.setVisible(Boolean(view.actor.visible) &&
                view.chrome.active);
        }
        const source = state.compactMode
            ? 'border'
            : (state.overlay ? 'flat' : (focused ? 'focus' : 'backdrop'));
        const key = `${source} ring=${ring ?? 'none'} layers=${layerCount}`;
        if (this._shadowSource !== key) {
            this._shadowSource = key;
            const winId = state.winId ?? view.win?.get_id?.() ?? 0;
            debugLog(`[window-tweaks] shadow ${winId} ` +
                `${source} ring=${ring ?? 'none'} layers=${layerCount}`);
        }
    }

    /**
     * Apply focus/backdrop classes, opacities and button backdrop state.
     * Returns the effective handle opacity for the focus log.
     */
    applyFocus(view, themeStyle, sampledColors, state) {
        if (!view || view._destroyed)
            return 255;
        const focused = Boolean(state.focused);
        const titlebar = view.titlebar;
        if (titlebar) {
            if (focused)
                titlebar.add_style_class_name('ssd-frame-focused');
            else
                titlebar.remove_style_class_name('ssd-frame-focused');
            if (focused)
                titlebar.remove_style_class_name('ssd-frame-backdrop');
            else
                titlebar.add_style_class_name('ssd-frame-backdrop');
        }
        // libadwaita fades the headerbar's contents to 50 % in the backdrop,
        // while the background keeps the backdrop colour. The buttons carry
        // the theme's own :backdrop opacity and art.
        const contentOpacity = themeStyle?.contentOpacity ?? 0.5;
        const opacity = focused ? 255
            : Math.round(255 * contentOpacity);
        if (state.capsuleMode) {
            // The title pill has its own background, so dim only its
            // contents (the icon and label), not the pill itself.
            if (view.dragBox)
                view.dragBox.opacity = 255;
            if (view.titlePill)
                view.titlePill.opacity = 255;
            if (view.icon)
                view.icon.opacity = opacity;
            if (view.title)
                view.title.opacity = opacity;
            if (view.appLabel)
                view.appLabel.opacity = Math.round(opacity * 0.72);
        } else {
            if (view.dragBox)
                view.dragBox.opacity = opacity;
            if (view.icon)
                view.icon.opacity = opacity;
            if (view.title)
                view.title.opacity = 255;
            if (view.appLabel)
                view.appLabel.opacity = 255;
        }
        for (const box of [view.startBox, view.endBox]) {
            if (box)
                box.opacity = 255;
        }
        for (const button of view.buttons?.values() ?? [])
            button.setBackdrop(!focused);
        return opacity;
    }

    /** Toggle the light/dark/high-contrast frame classes. */
    applyThemeClasses(view, mode) {
        if (!view?.actor || this._themeClasses === mode)
            return;
        this._themeClasses = mode;
        for (const name of ['ssd-frame-light', 'ssd-frame-dark',
            'ssd-frame-hc'])
            view.actor.remove_style_class_name(name);
        view.actor.add_style_class_name(`ssd-frame-${mode}`);
    }

    /** Style the snap preview rectangle with the accent colour. */
    applyAccent(preview, accent) {
        if (!preview)
            return;
        const style = `background-color: ${accent}; ` +
            `border: 2px solid ${accent};`;
        if (this._accentPreview === preview && this._accentStyle === style)
            return;
        this._accentPreview = preview;
        this._accentStyle = style;
        preview.set_style(style);
        preview.opacity = 72;
    }
}
