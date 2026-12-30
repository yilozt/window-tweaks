// Theme and stylesheet application for a frame's view.
//
// The stylist turns resolved theme data (libadwaita + user gtk.css + sampled
// colours) into St styles and classes on a FrameView. It keeps only the
// last-applied style keys as caches, so Frame can stay an orchestrator and
// style changes remain cheap to reapply.

import {debugLog} from '../infra/log.js';
import Clutter from 'gi://Clutter';
import St from 'gi://St';

import {borderShift, chromeContrast, parseCssColor,
    shiftColor} from '../style/contentColors.js';
import {usesImplicitCornerShape} from '../core/cornerStyle.js';
import {stateKey} from '../core/stateKey.js';
import {parseShadowText} from '../chrome/windowChrome.js';
import {analyticControlSupported, colorFromCss, visibleColor}
    from './controlPaint.js';
import {WindowControl} from './windowControl.js';

const CAPSULE_GAP = 6;
const CAPSULE_PAD_X = 12;
const CAPSULE_PAD_Y = 6;
const CAPSULE_CONTENT_GAP = 6;
const DEFAULT_TITLE_FONT_SIZE = 13;
const DEFAULT_TITLE_FONT_WEIGHT = 600;
const MAX_TITLE_BYTES = 1024;
const MIN_TITLE_FONT_SIZE = 4;
const MAX_TITLE_FONT_SIZE = 128;
const MAX_TITLE_RECT = 8192;
const MAX_PARSE_CACHE = 16;
const UTF8_ENCODER = new TextEncoder();
const NO_OUTLINE = {parsed: null, shader: [0, 0, 0, 0]};
const BUTTON_STATE_CHAINS = {
    normal: ['normal'],
    hover: ['normal', 'hover'],
    active: ['normal', 'hover', 'active'],
    backdrop: ['normal', 'backdrop'],
    backdropHover: ['normal', 'backdrop', 'backdropHover'],
    backdropActive: ['normal', 'backdrop', 'backdropHover',
        'backdropActive'],
};

function controlDecls(controlStyle, variant, stateName) {
    const variantStyle = controlStyle?.[variant] ?? controlStyle?.normal;
    const button = {};
    const image = {};
    for (const name of BUTTON_STATE_CHAINS[stateName] ?? ['normal']) {
        const entry = variantStyle?.[name];
        if (!entry)
            continue;
        Object.assign(button, entry.button ?? {});
        Object.assign(image, entry.image ?? {});
    }
    return {button, image};
}


function buttonRectWithin(button, titlebar) {
    if (!button?.get_transformed_position || !titlebar)
        return null;
    try {
        const [tx, ty] = titlebar.get_transformed_position();
        const [tw, th] = titlebar.get_transformed_size();
        const [bx, by] = button.get_transformed_position();
        const [bw, bh] = button.get_transformed_size();
        const width = Number(titlebar.width) || 0;
        const height = Number(titlebar.height) || 0;
        const scaleX = width > 0 && tw > 0 ? tw / width : 1;
        const scaleY = height > 0 && th > 0 ? th / height : 1;
        return [(bx - tx) / scaleX, (by - ty) / scaleY,
            bw / scaleX, bh / scaleY];
    } catch (_e) {
        return null;
    }
}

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

/** CSS colour literal to a normalized shader rgba tuple. */
function colorTuple(value, fallbackAlpha = 1) {
    const colour = parseCssColor(value);
    if (!colour)
        return [0, 0, 0, 0];
    return [colour.r / 255, colour.g / 255, colour.b / 255,
        colour.a ?? fallbackAlpha];
}

/** The fixed fallback palette the stylesheet classes used before the GPU
 * surface, when a theme does not resolve a headerbar colour. */
function fallbackBackground(state) {
    if (state.themeMode === 'hc')
        return colorTuple('#000000');
    if (state.themeMode === 'dark')
        return colorTuple('#2e2e32');
    return colorTuple('#ffffff');
}

/** Sample/theme RGB object to a normalized shader rgba tuple. */
function rgbTuple(colour, alpha = 1) {
    if (!colour)
        return [0, 0, 0, 0];
    return [Math.min(Math.max(Number(colour.r) || 0, 0), 255) / 255,
        Math.min(Math.max(Number(colour.g) || 0, 0), 255) / 255,
        Math.min(Math.max(Number(colour.b) || 0, 0), 255) / 255,
        alpha];
}

function controlSpacing(themeStyle) {
    const spacing = themeStyle?.controlsSpacing;
    return Number.isFinite(spacing) ? Math.max(0, Math.round(spacing)) : 3;
}

function titleFontSize(value, fallback = DEFAULT_TITLE_FONT_SIZE) {
    const clamp = size => Math.min(MAX_TITLE_FONT_SIZE,
        Math.max(MIN_TITLE_FONT_SIZE, size));
    if (typeof value === 'number')
        return Number.isFinite(value) && value > 0 ? clamp(value) : clamp(fallback);
    const match = String(value ?? '').trim().match(
        /^(\d+(?:\.\d+)?|\.\d+)(px|pt|em|rem|%)?$/i);
    if (!match)
        return clamp(fallback);
    const number = Number(match[1]);
    if (!Number.isFinite(number) || number <= 0)
        return clamp(fallback);
    const unit = (match[2] ?? '').toLowerCase();
    if (unit === 'pt')
        return clamp(number * 96 / 72);
    if (unit === 'em' || unit === 'rem')
        return clamp(fallback * number);
    if (unit === '%')
        return clamp(fallback * number / 100);
    return clamp(number);
}

function truncateTitleBytes(text, maxBytes = MAX_TITLE_BYTES) {
    if (!text)
        return '';
    const parts = [];
    let bytes = 0;
    for (const ch of text) {
        const size = UTF8_ENCODER.encode(ch).length;
        if (bytes + size > maxBytes)
            break;
        parts.push(ch);
        bytes += size;
    }
    return parts.join('');
}

function titleFontWeight(value, fallback = DEFAULT_TITLE_FONT_WEIGHT) {
    if (typeof value === 'number')
        return Number.isFinite(value) ? Math.round(value) : fallback;
    const text = String(value ?? '').trim().toLowerCase();
    if (text === 'bold' || text === 'bolder')
        return 700;
    if (text === 'normal')
        return 400;
    if (text === 'lighter')
        return 300;
    const number = Number.parseFloat(text);
    return Number.isFinite(number) ? Math.round(number) : fallback;
}

function readableForeground(background, state) {
    const [red = 0, green = 0, blue = 0, alpha = 0] = background ?? [];
    if (alpha < 0.5)
        return state?.themeMode === 'light'
            ? [0, 0, 0, 1] : [1, 1, 1, 1];
    const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    return luminance > 0.5 ? [0, 0, 0, 1] : [1, 1, 1, 1];
}

function titleBox(title) {
    if (title?.padding)
        return cssBox(title.padding);
    return {
        top: pxLength(title?.paddingTop ?? 0),
        right: pxLength(title?.paddingRight ?? 4),
        bottom: pxLength(title?.paddingBottom ?? 0),
        left: pxLength(title?.paddingLeft ?? 4),
    };
}

function offsetWithin(actor, ancestor) {
    let x = 0;
    let y = 0;
    let current = actor;
    while (current && current !== ancestor) {
        x += Number(current.x) || 0;
        y += Number(current.y) || 0;
        current = current.get_parent?.() ?? null;
    }
    return current === ancestor ? [x, y] : null;
}

function boxWidth(actor) {
    if (!actor || actor.visible === false)
        return 0;
    const allocated = Number(actor.width) || 0;
    if (allocated > 0)
        return allocated;
    try {
        const [, natural] = actor.get_preferred_width(-1);
        return Math.max(0, Number(natural) || 0);
    } catch (_e) {
        return 0;
    }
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
        this._partitionLayout = null;
        this._themeClasses = null;
        this._controlsThemeStyle = null;
        this._controlsKey = null;
        // Pure parses keyed by raw CSS text; callers only read the values.
        this._shadowCache = new Map();
        this._outlineCache = new Map();
        this._controlInputs = null;
        this._controlStructure = null;
    }

    /**
     * Proxy button rects relative to the titlebar with theme/state colors.
     * Only controls that exist, are visible and have an allocation are sent.
     */
    controlButtons(view, state, themeStyle, sampledColors, height) {
        if (!view?.titlebar?.visible || !view.buttons?.size)
            return [];
        const styles = state.themeMode === 'hc' ? null : themeStyle?.controls;
        const focused = Boolean(state.focused);
        const backdrop = !focused;
        const contentOpacity = Math.max(0,
            Math.min(1, themeStyle?.contentOpacity ?? 0.5));
        const foreground = this.effectiveForeground(themeStyle,
            sampledColors, state);
        const foregroundColor = parseCssColor(foreground);
        const hc = state.themeMode === 'hc';
        const darkSurface = foregroundColor
            ? 0.2126 * foregroundColor.r + 0.7152 * foregroundColor.g +
                0.0722 * foregroundColor.b > 127.5
            : state.themeMode === 'dark';
        const barWidth = Number(state.titlebarWidth) > 0
            ? Number(state.titlebarWidth) : Number(view.titlebar.width) || 0;
        const barHeight = Math.max(1, Math.min(MAX_TITLE_RECT,
            Number(height) || 0));
        if (!(barWidth > 0))
            return [];
        const round = value => Math.max(-MAX_TITLE_RECT,
            Math.min(MAX_TITLE_RECT, Math.round(value * 1000) / 1000));
        const buttons = [];
        for (const [name, button] of view.buttons) {
            if (!button || button.visible === false)
                continue;
            const rect = buttonRectWithin(button, view.titlebar);
            if (!rect || !(rect[2] > 0) || !(rect[3] > 0))
                continue;
            const width = rect[2];
            const heightValue = rect[3];
            if (rect[0] >= barWidth || rect[1] >= barHeight ||
                rect[0] + width <= 0 || rect[1] + heightValue <= 0)
                continue;
            const pressed = Boolean(button.pressedState);
            const hover = Boolean(button.hoverState);
            const stateCode = pressed ? 2 : hover ? 1 : 0;
            const stateName = pressed
                ? (backdrop ? 'backdropActive' : 'active')
                : hover ? (backdrop ? 'backdropHover' : 'hover')
                    : (backdrop ? 'backdrop' : 'normal');
            const controlStyle = styles?.[name] ?? null;
            const sideStyle = controlStyle?.sides?.[
                view.getDecorationSide(button)] ?? controlStyle;
            const variant = name === 'maximize' && state.maximized
                ? 'maximized' : 'normal';
            const decls = controlDecls(sideStyle, variant, stateName);
            let glyphFallback;
            if (hc)
                glyphFallback = stateCode === 1
                    ? [0, 0, 0, 1] : [1, 1, 1, 1];
            else if (darkSurface)
                glyphFallback = [1, 1, 1, stateCode === 0 ? 0.8 : 1];
            else
                glyphFallback = [0, 0, 0, stateCode === 0 ? 0.8 : 0.9];
            const glyphColor = colorFromCss(
                decls.image.color ?? decls.button.color ?? foreground,
                glyphFallback);
            let circle;
            if (hc)
                circle = stateCode === 1 ? [1, 1, 1, 1]
                    : [1, 1, 1, stateCode === 2 ? 0.30 : 0.12];
            else if (darkSurface)
                circle = [1, 1, 1,
                    stateCode === 0 ? 0.10 : stateCode === 1 ? 0.15 : 0.30];
            else
                circle = [0, 0, 0,
                    stateCode === 0 ? 0.08 : stateCode === 1 ? 0.12 : 0.24];
            const currentBase = visibleColor(decls.image.color ??
                decls.button.color ?? foreground);
            const imageBackground = visibleColor(
                decls.image.backgroundColor);
            const buttonBackground = visibleColor(
                decls.button.backgroundColor);
            const currentCircle = decls.image.backgroundColorCurrent !==
                undefined && currentBase &&
                decls.image.backgroundColorCurrent > 0;
            const imageFill = Boolean(currentCircle || imageBackground);
            const buttonFill = Boolean(buttonBackground);
            const themed = Boolean(sideStyle);
            const glyph = name === 'minimize' ? 1
                : name === 'maximize' ? (state.maximized ? 3 : 2)
                    : name === 'close' ? 4 : 0;
            if (!analyticControlSupported(decls, themed,
                {buttonFill, imageFill})) {
                // Keep the control in request order with no proxy paint so
                // the helper mask clears its bit and its St actor stays
                // visible; its captured hover/press state remains reportable.
                buttons.push({
                    name,
                    glyph,
                    state: stateCode,
                    x: round(rect[0]),
                    y: round(rect[1]),
                    width: round(Math.max(0, width)),
                    height: round(Math.max(0, heightValue)),
                    circle: [0, 0, 0, 0],
                    glyphColor: [0, 0, 0, 0],
                });
                continue;
            }
            if (currentCircle) {
                circle = [currentBase.r / 255, currentBase.g / 255,
                    currentBase.b / 255, (currentBase.a ?? 1) *
                        decls.image.backgroundColorCurrent];
            } else if (imageBackground) {
                circle = [imageBackground.r / 255, imageBackground.g / 255,
                    imageBackground.b / 255, imageBackground.a ?? 1];
            } else if (buttonBackground) {
                circle = [buttonBackground.r / 255, buttonBackground.g / 255,
                    buttonBackground.b / 255, buttonBackground.a ?? 1];
            }
            const opacity = themed
                ? (Number.isFinite(decls.button.opacity)
                    ? Math.max(0, Math.min(1, decls.button.opacity))
                    : (backdrop ? contentOpacity : 1))
                : 1;
            circle[3] = Math.max(0, Math.min(1, circle[3] * opacity));
            glyphColor[3] = Math.max(0, Math.min(1,
                glyphColor[3] * opacity));
            buttons.push({
                name,
                glyph,
                state: stateCode,
                x: round(rect[0]),
                y: round(rect[1]),
                width: round(Math.max(0, width)),
                height: round(Math.max(0, heightValue)),
                circle,
                glyphColor,
            });
        }
        return buttons;
    }

    /** Title rect relative to the titlebar, preferring the allocated label. */
    titleRect(view, state, height, themeStyle) {
        if (!view.titlebar?.visible || !view.title?.visible)
            return null;
        const widthValue = Number(state.titlebarWidth) > 0
            ? Number(state.titlebarWidth)
            : (Number(view.titlebar?.width) || 0);
        const barValue = Number(height) || 0;
        const width = Number.isFinite(widthValue) &&
            widthValue > 1 ? widthValue : 0;
        const barHeight = Number.isFinite(barValue) ?
            Math.min(MAX_TITLE_RECT, Math.max(1, barValue)) : 0;
        if (width <= 1 || barHeight <= 1)
            return null;
        const padding = titleBox(themeStyle?.title);
        const titlebar = view.titlebar;
        const title = view.title;
        const drag = view.dragBox;
        if (title?.visible && titlebar?.visible && drag &&
            title.width > 0 && title.height > 0 &&
            drag.height > title.height &&
            Math.abs((Number(titlebar.width) || 0) - width) <= 2 &&
            Math.abs((Number(titlebar.height) || 0) - barHeight) <= 2) {
            const offset = offsetWithin(title, titlebar);
            if (offset) {
                const x = offset[0] + padding.left;
                const y = offset[1];
                const w = title.width - padding.left - padding.right;
                const h = title.height;
                if (Number.isFinite(x) && Number.isFinite(y) &&
                    Number.isFinite(w) && Number.isFinite(h) &&
                    x >= -1 && y >= -1 && w > 1 && h > 1 &&
                    x + w <= width + 2 && y + h <= barHeight + 2) {
                    return [
                        Math.max(0, Math.min(MAX_TITLE_RECT, Math.round(x))),
                        Math.max(0, Math.min(MAX_TITLE_RECT, Math.round(y))),
                        Math.min(MAX_TITLE_RECT, Math.round(w)),
                        Math.min(MAX_TITLE_RECT, Math.round(h)),
                    ];
                }
            }
        }
        const margins = cssBox(themeStyle?.metrics?.titlebarPadding ??
            '0 6px');
        const spacing = controlSpacing(themeStyle);
        const rtl = view.titlebar?.get_text_direction?.() ===
            Clutter.TextDirection.RTL;
        let left = margins.left;
        let right = margins.right;
        const start = boxWidth(view.startBox);
        const end = boxWidth(view.endBox);
        const leftBox = rtl ? end : start;
        const rightBox = rtl ? start : end;
        if (leftBox > 0)
            left += leftBox + spacing;
        if (rightBox > 0)
            right += rightBox + spacing;
        const x = Math.max(0, Math.round(left + padding.left));
        const available = Math.floor(width - left - right -
            padding.left - padding.right);
        if (!Number.isFinite(x) || !Number.isFinite(available) ||
            available < 1 || x >= MAX_TITLE_RECT)
            return null;
        return [
            Math.min(MAX_TITLE_RECT, x),
            0,
            Math.min(MAX_TITLE_RECT, available),
            Math.min(MAX_TITLE_RECT, Math.round(barHeight)),
        ];
    }

    syncTitleOpacity(view, themeStyle, state) {
        if (!view?.title)
            return;
        if (view.proxyTitleText) {
            view.title.opacity = 0;
            return;
        }
        if (state?.capsuleMode) {
            const focused = Boolean(state.focused);
            const contentOpacity = themeStyle?.contentOpacity ?? 0.5;
            view.title.opacity = focused
                ? 255 : Math.round(255 * contentOpacity);
            return;
        }
        view.title.opacity = 255;
    }

    /** Drop the cached titlebar style; the next pass re-applies it. */
    invalidateTitlebar() {
        this._titlebarStyle = null;
        this._titleStyle = null;
        this._appLabelStyle = null;
        this._controlsThemeStyle = null;
        this._controlsKey = null;
        this._controlInputs = null;
        this._controlStructure = null;
    }

    /** Drop the cached shadow log key; the next pass logs and applies it. */
    invalidateShadow() {
        this._shadowSource = null;
        this._shadowCache.clear();
        this._outlineCache.clear();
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
        this._partitionLayout = null;
        this._themeClasses = null;
        this._controlsThemeStyle = null;
        this._controlsKey = null;
        this._shadowCache.clear();
        this._outlineCache.clear();
        this._controlInputs = null;
        this._controlStructure = null;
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
        if (!view || view.destroyed || !view.titlebar)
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

    /** Compare the primitive control-style inputs without building a key. */
    _controlInputsMatch(view, themeStyle, sampledColors, state) {
        const prev = this._controlInputs;
        if (!prev || prev.themeStyle !== themeStyle ||
            this._controlsThemeStyle !== themeStyle)
            return false;
        const styles = state.themeMode === 'hc'
            ? null : themeStyle?.controls;
        const metrics = themeStyle?.metrics;
        const opacity = themeStyle?.contentOpacity ?? 0.5;
        const foreground = this.effectiveForeground(themeStyle,
            sampledColors, state);
        const controlsPlace = view.controls === view.startBox ? 's'
            : view.controls === view.endBox ? 'e'
                : view.controls === view.controlsPill ? 'p' : 'o';
        return prev.themeMode === (state.themeMode ?? '') &&
            prev.focused === (state.focused ? 1 : 0) &&
            prev.maximized === (state.maximized ? 1 : 0) &&
            prev.scale === (state.scale ?? '') &&
            prev.capsuleMode === (state.capsuleMode ? 1 : 0) &&
            prev.controlsSide === (state.controlsSide ?? '') &&
            prev.hasStyles === (styles ? 1 : 0) &&
            prev.opacity === opacity &&
            prev.foreground === (foreground ?? '') &&
            prev.padding === (metrics?.controlsPadding ?? '') &&
            prev.margin === (metrics?.controlsMargin ?? '') &&
            prev.spacing === controlSpacing(themeStyle) &&
            prev.direction ===
                (view.titlebar?.get_text_direction?.() ?? '') &&
            prev.controlsPlace === controlsPlace &&
            prev.iconSide === (view.getDecorationSide(view.icon) ?? '');
    }

    /** Compare control placement without allocating per-call key arrays. */
    _controlStructureMatches(view) {
        const prev = this._controlStructure;
        if (!prev || view.buttons.size !== prev.buttons.length)
            return false;
        let index = 0;
        for (const [name, button] of view.buttons) {
            const entry = prev.buttons[index++];
            if (!entry || entry.name !== name ||
                entry.side !== (view.getDecorationSide(button) ?? ''))
                return false;
            const parent = button.get_parent?.();
            const place = parent === view.startBox ? 's'
                : parent === view.endBox ? 'e'
                    : parent === view.controlsPill ? 'p'
                        : parent === view.controls ? 'c' : 'o';
            if (entry.place !== place)
                return false;
        }
        const controlsChildren = view.controls?.get_children?.() ?? [];
        let childIndex = 0;
        for (const child of controlsChildren) {
            if (!(child instanceof WindowControl))
                continue;
            const entry = prev.controls[childIndex++];
            if (!entry || entry.name !== child.controlName ||
                entry.side !== (view.getDecorationSide(child) ?? ''))
                return false;
        }
        if (childIndex !== prev.controls.length)
            return false;
        const iconParent = view.icon?.get_parent?.();
        const iconPlace = iconParent === view.titlePill ? 'p'
            : iconParent === view.dragBox ? 'd'
                : iconParent === view.capsuleText ? 'c' : 'o';
        return prev.iconPlace === iconPlace;
    }

    /** Record inputs/structure after a control pass for the fast path. */
    _rememberControlState(view, themeStyle, sampledColors, state) {
        const styles = state.themeMode === 'hc'
            ? null : themeStyle?.controls;
        const metrics = themeStyle?.metrics;
        const controls = [];
        for (const child of view.controls?.get_children?.() ?? []) {
            if (child instanceof WindowControl) {
                controls.push({
                    name: child.controlName,
                    side: view.getDecorationSide(child) ?? '',
                });
            }
        }
        const iconParent = view.icon?.get_parent?.();
        const iconPlace = iconParent === view.titlePill ? 'p'
            : iconParent === view.dragBox ? 'd'
                : iconParent === view.capsuleText ? 'c' : 'o';
        this._controlInputs = {
            themeStyle,
            themeMode: state.themeMode ?? '',
            focused: state.focused ? 1 : 0,
            maximized: state.maximized ? 1 : 0,
            scale: state.scale ?? '',
            capsuleMode: state.capsuleMode ? 1 : 0,
            controlsSide: state.controlsSide ?? '',
            hasStyles: styles ? 1 : 0,
            opacity: themeStyle?.contentOpacity ?? 0.5,
            foreground: this.effectiveForeground(themeStyle,
                sampledColors, state) ?? '',
            padding: metrics?.controlsPadding ?? '',
            margin: metrics?.controlsMargin ?? '',
            spacing: controlSpacing(themeStyle),
            direction: view.titlebar?.get_text_direction?.() ?? '',
            controlsPlace: view.controls === view.startBox ? 's'
                : view.controls === view.endBox ? 'e'
                    : view.controls === view.controlsPill ? 'p' : 'o',
            iconSide: view.getDecorationSide(view.icon) ?? '',
        };
        const buttons = [];
        for (const [name, button] of view.buttons) {
            const parent = button.get_parent?.();
            buttons.push({
                name,
                side: view.getDecorationSide(button) ?? '',
                place: parent === view.startBox ? 's'
                    : parent === view.endBox ? 'e'
                        : parent === view.controlsPill ? 'p'
                            : parent === view.controls ? 'c' : 'o',
            });
        }
        this._controlStructure = {buttons, controls, iconPlace};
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
            buttons.push([
                name, view.getDecorationSide(button) ?? '', place,
            ]);
        }
        const controlsChildren = [];
        for (const child of view.controls?.get_children?.() ?? []) {
            if (child instanceof WindowControl) {
                controlsChildren.push([
                    child.controlName, view.getDecorationSide(child) ?? '',
                ]);
            }
        }
        const iconParent = view.icon?.get_parent?.();
        const iconPlace = iconParent === view.titlePill ? 'p'
            : iconParent === view.dragBox ? 'd'
                : iconParent === view.capsuleText ? 'c' : 'o';
        return stateKey([
            state.themeMode ?? '',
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
            view.getDecorationSide(view.icon) ?? '',
            iconPlace,
            buttons,
            controlsChildren,
        ]);
    }

    applyControlStyles(view, themeStyle, sampledColors, state) {
        if (!view || view.destroyed || !view.buttons)
            return false;
        if (this._controlInputsMatch(view, themeStyle, sampledColors,
            state) && this._controlStructureMatches(view))
            return false;
        const key = this._controlStyleKey(view, themeStyle,
            sampledColors, state);
        if (this._controlsThemeStyle === themeStyle &&
            this._controlsKey === key) {
            this._rememberControlState(view, themeStyle, sampledColors,
                state);
            return false;
        }
        this._controlsThemeStyle = themeStyle;
        this._controlsKey = key;
        this._rememberControlState(view, themeStyle, sampledColors, state);
        this.applyControlBoxStyle(view, themeStyle, state);
        const styles = state.themeMode === 'hc'
            ? null : themeStyle?.controls;
        const opacity = themeStyle?.contentOpacity ?? 0.5;
        const foreground = this.effectiveForeground(themeStyle,
            sampledColors, state);
        const focused = Boolean(state.focused);
        for (const [name, button] of view.buttons) {
            const controlStyle = styles?.[name] ?? null;
            const sideStyle = controlStyle?.sides?.[
                view.getDecorationSide(button)] ?? controlStyle;
            button.setThemeStyle(sideStyle);
            button.setContentOpacity(opacity);
            button.setScale(state.scale);
            button.setForeground(foreground);
            button.setBackdrop(!focused);
            button.setMaximized(name === 'maximize'
                ? Boolean(state.maximized) : false);
        }
        this.applyIconStyle(view, themeStyle, sampledColors, state);
        return true;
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
        const iconSide = view.getDecorationSide(icon);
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
                    const controlStyle =
                        styles?.[outerButton.controlName] ?? null;
                    const sideStyle = controlStyle?.sides?.[
                        view.getDecorationSide(outerButton)] ?? controlStyle;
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
        // Match applyTitlebar(): the implicit-corner mask owns the top
        // corners, so the bands must not pre-clip them with a circular radius.
        const implicitClip = usesImplicitCornerShape(state.cornerStyle) &&
            !state.capsuleMode && !state.floatingBar &&
            !state.flatTitlebar && !state.titlebarOverlayActive;
        const radii = state.flatTitlebar || implicitClip ? [0, 0]
            : [state.radii[0], state.radii[1]];
        const empty = [0, 0, 0, 0];
        view.setSurface?.(view.partitionLeft, {
            cornerStyle: state.cornerStyle,
            radii: implicitClip ? [0, 0, 0, 0] : [radii[0], 0, 0, 0],
            fill: rgbTuple(left.color),
            border: empty, borderWidth: 0,
            separator: empty, separatorHeight: 0,
            shadow: empty, shadowShape: empty,
        });
        view.setSurface?.(view.partitionRight, {
            cornerStyle: state.cornerStyle,
            radii: implicitClip ? [0, 0, 0, 0] : [0, radii[1], 0, 0],
            fill: rgbTuple(right.color),
            border: empty, borderWidth: 0,
            separator: empty, separatorHeight: 0,
            shadow: empty, shadowShape: empty,
        });
        view.setSurface?.(view.partitionLine, {
            cornerStyle: state.cornerStyle,
            radii: [0, 0, 0, 0],
            fill: line ? rgbTuple(line.color) : empty,
            border: empty, borderWidth: 0,
            separator: empty, separatorHeight: 0,
            shadow: empty, shadowShape: empty,
        });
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
        if (!view || view.destroyed || !view.titlebar)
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
        // The window mask on the client actor clips the embedded titlebar
        // background, so its shader surface must stay rectangular underneath.
        const implicitClip = usesImplicitCornerShape(state.cornerStyle) &&
            !state.floatingBar && !state.flatTitlebar && !overlayTitlebar;
        const empty = [0, 0, 0, 0];
        // 0 = CPU fillColor, 1 = exact GPU average, 2 = shaded pattern average.
        const sampledFillMode = sampled ? (sampled.uniform ? 1 : 2) : 0;
        let sampledFillActive = false;
        const clearStyle = ' background-color: transparent;' +
            ' border-radius: 0; box-shadow: none; border: 0;';
        const separator = shade
            ? colorTuple(shade)
            : (state.themeMode === 'hc' ? [1, 1, 1, 1] : empty);
        const separatorHeight = separator[3] > 0.001 ? 1 : 0;
        const stripHeight = (state.height ?? 0) +
            (state.titlebarOverlap ?? 0);
        const proxyEligible = Boolean(state.x11Proxy) && !capsule &&
            !overlayTitlebar && !state.floatingBar && !state.flatTitlebar &&
            !partition && !state.sliding && !state.compactMode &&
            !state.borderMode;
        const proxyFill = proxyEligible
            ? (parseCssColor(bg) ? colorTuple(bg) : fallbackBackground(state))
            : empty;
        const title = truncateTitleBytes(view.win?.get_title?.() ||
            view.win?.get_wm_class?.() || '');
        const titleColor = parseCssColor(fg)
            ? colorTuple(fg) : readableForeground(proxyFill, state);
        const titleOpacity = focused ? 1 :
            Math.max(0, Math.min(1, themeStyle?.contentOpacity ?? 0.5));
        titleColor[3] = Math.max(0, Math.min(1, titleColor[3] * titleOpacity));
        const titleStyle = style?.title;
        const titleFont = titleFontSize(titleStyle?.fontSize);
        const titleWeight = titleFontWeight(titleStyle?.fontWeight);
        const titleRect = proxyEligible
            ? this.titleRect(view, state, stripHeight, themeStyle) : null;
        const titleVisible = Boolean(proxyEligible && title && titleRect &&
            state.showTitle !== false && !state.compactMode &&
            view.title?.visible && view.titlebar?.visible);
        const buttons = proxyEligible
            ? this.controlButtons(view, state, themeStyle, sampledColors,
                stripHeight) : [];
        state.updateTitlebar?.(proxyEligible ? {
            visible: true,
            height: stripHeight,
            fill: proxyFill,
            separator: [...separator],
            separatorHeight,
            text: {
                visible: titleVisible,
                x: titleRect?.[0] ?? 0,
                y: titleRect?.[1] ?? 0,
                width: titleRect?.[2] ?? 0,
                height: titleRect?.[3] ?? 0,
                color: [...titleColor],
                fontSize: titleFont,
                fontWeight: titleWeight,
                title: titleVisible ? title : '',
            },
            buttons,
        } : {visible: false});
        const useProxy = proxyEligible && Boolean(state.proxyTitlebar);
        view.proxyTitleText = useProxy && Boolean(state.proxyTitleText) &&
            titleVisible;
        const proxyButtons = useProxy && Boolean(state.proxyButtons) &&
            buttons.length > 0;
        const mask = proxyButtons
            ? (Number(state.proxyButtonMask) || 0) : 0;
        const proxyNames = new Set(buttons
            .filter((_button, index) => mask & (1 << index))
            .map(button => button.name));
        view.proxyButtons = proxyNames.size > 0;
        for (const [name, button] of view.buttons ?? [])
            button.setProxyHidden?.(proxyNames.has(name));
        this.syncTitleOpacity(view, themeStyle, state);
        if (capsule) {
            view.setTitlebarBackdrop?.({visible: false});
            view.setTitlebarProxyVisible?.(false);
            // The outer bar is only a transparent flex row holding the two
            // floating pills; each pill carries its own surface.
            const text = `spacing: ${CAPSULE_GAP}px; padding: 0;` +
                (fg ? `color: ${fg};` : '') + clearStyle;
            if (this._titlebarStyle !== text) {
                this._titlebarStyle = text;
                view.titlebar.set_style(text);
            }
            view.setSurface?.(view.titlebar, {
                cornerStyle: state.cornerStyle,
                radii: empty, fill: empty,
                border: empty, borderWidth: 0,
                separator: separator,
                separatorHeight,
                shadow: empty, shadowShape: empty,
                sampledFill: 0,
            });
            const pillPadding =
                `padding: ${CAPSULE_PAD_Y}px ${CAPSULE_PAD_X}px;`;
            const pillChrome = ' background-color: transparent;' +
                ' border: 1px solid transparent;' +
                ' border-radius: 0; box-shadow: none;';
            const titlePill = `spacing: ${CAPSULE_CONTENT_GAP}px;` +
                pillPadding + (fg ? ` color: ${fg};` : '') + pillChrome;
            const controlsPill =
                `spacing: ${controlSpacing(themeStyle)}px;` +
                pillPadding + (fg ? ` color: ${fg};` : '') + pillChrome;
            if (this._titlePillStyle !== titlePill) {
                this._titlePillStyle = titlePill;
                view.titlePill.set_style(titlePill);
            }
            if (this._controlsPillStyle !== controlsPill) {
                this._controlsPillStyle = controlsPill;
                view.controlsPill.set_style(controlsPill);
            }
            const pillRadius = Math.max(0, Math.round(state.radius));
            let border = [0, 0, 0, 0.10];
            let shadow = [0, 0, 0, 0.28];
            let shadowShape = [0, 2, 1, 4];
            if (state.themeMode === 'hc') {
                border = [1, 1, 1, 1];
                shadow = empty;
                shadowShape = empty;
            } else if (state.themeMode === 'dark') {
                border = [1, 1, 1, 0.10];
                shadow = [0, 0, 0, 0.50];
                shadowShape = [0, 2, 1, 5];
            }
            const pillFill = parseCssColor(bg)
                ? colorTuple(bg) : fallbackBackground(state);
            const pillSurface = {
                cornerStyle: 'round',
                radii: [pillRadius, pillRadius, pillRadius, pillRadius],
                fill: pillFill,
                border, borderWidth: 1,
                separator: empty, separatorHeight: 0,
                shadow, shadowShape,
                sampledFill: sampledFillMode,
            };
            view.setSurface?.(view.titlePill, pillSurface);
            view.setSurface?.(view.controlsPill, pillSurface);
            sampledFillActive = sampledFillMode > 0;
        } else {
            // The bar is the top edge of the window, so its corners must
            // match the window radius the content shader clips below. A
            // headerbar's own radius belongs to an inner headerbar, not to
            // the frame.
            const topR0 = state.radii[0];
            const topR1 = state.radii[1];
            const stripWidth = Number.isFinite(state.titlebarWidth)
                ? state.titlebarWidth : 0;
            const clamped = !state.floatingBar && !state.flatTitlebar &&
                (Math.max(topR0, topR1) > stripHeight ||
                    (stripWidth > 0 && topR0 + topR1 > stripWidth));
            // Sliding mode owns the bar's clip itself; a backdrop actor would
            // stay behind the client while the bar is retracted.
            const moveBg = !useProxy && clamped && Boolean(bg) && !partition &&
                !overlayTitlebar && !state.sliding &&
                typeof view.setTitlebarBackdrop === 'function';
            const topRadii = implicitClip ? [0, 0] : [topR0, topR1];
            if (moveBg) {
                view.setTitlebarBackdrop({
                    visible: true,
                    radii: [topR0, topR1],
                    height: stripHeight,
                    surface: {
                        cornerStyle: state.cornerStyle,
                        radii: [topRadii[0], topRadii[1], 0, 0],
                        fill: parseCssColor(bg) ? colorTuple(bg)
                            : fallbackBackground(state),
                        border: empty, borderWidth: 0,
                        separator: empty, separatorHeight: 0,
                        shadow: empty, shadowShape: empty,
                        sampledFill: sampledFillMode,
                    },
                });
            } else {
                view.setTitlebarBackdrop?.({visible: false});
            }
            const text = `spacing: ${controlSpacing(themeStyle)}px;` +
                padding + (fg ? `color: ${fg};` : '') + clearStyle;
            if (this._titlebarStyle !== text) {
                this._titlebarStyle = text;
                view.titlebar.set_style(text);
            }
            if (useProxy) {
                view.clearSurface?.(view.titlebar);
                view.setTitlebarProxyVisible?.(true);
            } else {
                const titlebarSampledFill =
                    (moveBg || partition || overlayTitlebar) ? 0 : sampledFillMode;
                const fill = (moveBg || partition || overlayTitlebar)
                    ? empty
                    : (parseCssColor(bg) ? colorTuple(bg)
                        : fallbackBackground(state));
                if (moveBg && sampledFillMode > 0)
                    sampledFillActive = true;
                if (titlebarSampledFill > 0)
                    sampledFillActive = true;
                view.setTitlebarProxyVisible?.(false);
                view.setSurface?.(view.titlebar, {
                    cornerStyle: state.cornerStyle,
                    radii: implicitClip ? empty : [topR0, topR1, 0, 0],
                    fill,
                    border: empty, borderWidth: 0,
                    separator, separatorHeight,
                    shadow: empty, shadowShape: empty,
                    sampledFill: titlebarSampledFill,
                });
            }
        }
        view.sampledFillActive = sampledFillActive;
        this.applyTitleStyle(view, themeStyle, sampledColors, state);
        if (this.applyControlStyles(view, themeStyle, sampledColors, state))
            view.scheduleTitleLayoutRefresh?.();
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
     * The theme borders for a sampled titlebar. A dark titlebar uses the
     * current GTK theme's dark-scheme border definition, a light titlebar its
     * light-scheme one. The whole definition stays intact, including every
     * hard border ring the theme draws on the window.
     */
    sampledBorder(themeStyle, sampledColors, state) {
        if (!sampledColors || state.themeMode === 'hc')
            return null;
        const scheme = sampledColors.dark ? 'dark' : 'light';
        return themeStyle?.borders?.[scheme] ?? null;
    }

    /** The selected theme scheme's shadow for the current focus state. */
    sampledBorderShadow(border, focused) {
        if (!border)
            return null;
        return focused ? border.shadow
            : (border.backdropShadow ?? border.shadow);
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

    /** Parse and cache a shadow text value; callers only read its layers. */
    _parseShadow(value) {
        if (typeof value !== 'string' || !value)
            return parseShadowText(value);
        const cached = this._shadowCache.get(value);
        if (cached !== undefined)
            return cached;
        const layers = parseShadowText(value);
        if (this._shadowCache.size >= MAX_PARSE_CACHE)
            this._shadowCache.clear();
        this._shadowCache.set(value, layers);
        return layers;
    }

    /** Parse a CSS outline colour once and cache its shader tuple. */
    _outlineColor(value) {
        if (typeof value !== 'string')
            return NO_OUTLINE;
        const cached = this._outlineCache.get(value);
        if (cached !== undefined)
            return cached;
        const parsed = parseCssColor(value);
        const entry = {
            parsed,
            shader: parsed
                ? [parsed.r / 255, parsed.g / 255, parsed.b / 255, parsed.a]
                : [0, 0, 0, 0],
        };
        if (this._outlineCache.size >= MAX_PARSE_CACHE)
            this._outlineCache.clear();
        this._outlineCache.set(value, entry);
        return entry;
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

    applyFrame(view, themeStyle, sampledColors, state) {
        if (!view || view.destroyed)
            return;
        // The CSD mode frame draws no border and no shadow: the app's own
        // chrome is rounded by the CSD shader, and only the hover capsule is
        // ours.
        if (view.chromeOnly) {
            if (this._frameStyle !== '') {
                this._frameStyle = '';
                view.actor.set_style('');
            }
            if (state.setChromeVisible)
                state.setChromeVisible(false);
            else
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
        const sampledBorder = this.sampledBorder(themeStyle,
            sampledColors, state);
        const sampledShadow = this.sampledBorderShadow(sampledBorder,
            focused);
        let ring = null;
        let layerCount = 0;
        let chromeState;
        if (state.compactMode) {
            const themeRing = this.shiftedRingColor(themeStyle, null,
                state);
            // The compact border is painted outside the client, so a selected
            // theme outline is composited over that scheme's window background
            // instead of landing raw on the desktop. The scheme's shadow
            // layers stay untouched, including every border ring.
            const selectedOutline = sampledBorder
                ? (sampledBorder.outline ?? sampledBorder.borderColor) : null;
            const selectedBackground = sampledBorder?.background ??
                themeStyle?.windowBg;
            const selectedShift = selectedOutline && selectedBackground
                ? borderShift(selectedBackground, selectedOutline) : null;
            const selectedColour = selectedShift
                ? shiftColor(selectedBackground, selectedShift) : null;
            const sampledColour = selectedColour
                ? `rgb(${selectedColour.r}, ${selectedColour.g}, ` +
                    `${selectedColour.b})`
                : null;
            const color = sampledColour ?? themeRing ??
                (state.themeMode === 'hc' ? '#ffffff'
                    : (themeStyle?.outline ??
                        themeStyle?.borderColor ??
                        (state.themeMode === 'dark'
                            ? 'rgba(255, 255, 255, 0.14)'
                            : 'rgba(0, 0, 0, 0.20)')));
            ring = color;
            const {parsed, shader} = this._outlineColor(color);
            // The compact chrome carries the selected theme shadow; only the
            // strip above the content is gone. Its border is the outer outline
            // band, measured in actor pixels so it fills the frame expansion
            // on scaled monitors.
            const layers = this._parseShadow(sampledShadow ?? shadowText);
            chromeState = {
                active: true,
                cornerStyle: state.cornerStyle,
                radii: [
                    radii[0] + compactBorder, radii[1] + compactBorder,
                    radii[2] + compactBorder, radii[3] + compactBorder,
                ],
                outlineColor: shader,
                outlineCss: color,
                outlineWidth: compactBorder,
                layers,
            };
            layerCount = layers.length;
        } else if (state.overlay) {
            chromeState = {
                active: false,
                cornerStyle: state.cornerStyle,
                radii,
                outlineColor: [0, 0, 0, 0],
                outlineCss: '',
                outlineWidth: 0,
                layers: [],
            };
        } else {
            // Sampled mode uses the current GTK theme's dark border
            // definition for a dark titlebar and the light one otherwise.
            // The outline and all hard shadow border rings stay as authored;
            // other themes can draw several borders on the same window.
            const borderColor = sampledBorder
                ? (sampledBorder.outline ?? sampledBorder.borderColor)
                : this.rimColor(themeStyle, state);
            ring = borderColor;
            const layers = this._parseShadow(sampledShadow ?? shadowText);
            const {parsed, shader} = this._outlineColor(borderColor);
            const borderWidth = sampledBorder
                ? Math.max(1, sampledBorder.outlineWidth ?? outlineWidth)
                : outlineWidth;
            chromeState = {
                active: Boolean(parsed || layers.length),
                cornerStyle: state.cornerStyle,
                radii,
                outlineColor: shader,
                outlineCss: borderColor ?? '',
                outlineWidth: parsed ? borderWidth : 0,
                layers,
            };
            layerCount = layers.length;
        }
        if (this._frameStyle !== style) {
            this._frameStyle = style;
            view.actor.set_style(style);
        }
        if (view.chrome) {
            if (state.updateChrome)
                state.updateChrome(chromeState);
            else
                view.chrome.setState(chromeState);
            state.syncChromeFollow?.();
            const visible = Boolean(view.actor.visible) && view.chrome.active;
            if (state.setChromeVisible)
                state.setChromeVisible(visible);
            else
                view.chrome.setVisible(visible);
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
        if (!view || view.destroyed)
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
                this.syncTitleOpacity(view, themeStyle, state);
            if (view.appLabel)
                view.appLabel.opacity = Math.round(opacity * 0.72);
        } else {
            if (view.dragBox)
                view.dragBox.opacity = opacity;
            if (view.icon)
                view.icon.opacity = opacity;
            if (view.title)
                this.syncTitleOpacity(view, themeStyle, state);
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
}
