// Preferences preview widgets and cairo drawing.
//
// Pure drawing functions (drawChromePreview, drawCsdPreview) can be rendered
// offscreen by tests; the Gtk.DrawingArea wrappers keep the mode and CSD
// previews in sync with the settings.

import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk?version=4.0';

import {CONTINUOUS_CORNERS, normalizeCornerStyle, scaleCornerRadii}
    from '../core/cornerStyle.js';

// Fallback colours for pure callers and tests that render without a widget.
// The live widgets derive their palette from the GTK style context instead.
const PREVIEW_PALETTES = {
    light: {
        stage: [235 / 255, 235 / 255, 236 / 255, 1],
        stageDot: [0, 0, 0, 0.11],
        stageBorder: [0, 0, 0, 0.08],
        content: [248 / 255, 248 / 255, 249 / 255, 1],
        titlebar: [1, 1, 1, 1],
        text: [0.08, 0.08, 0.09, 1],
        outline: [0, 0, 0, 0.18],
        hairline: [0, 0, 0, 0.10],
        shadow: [0, 0, 0, 0.22],
        circle: [170 / 255, 170 / 255, 174 / 255, 1],
        pointerFill: [1, 1, 1, 1],
        pointerStroke: [0.12, 0.12, 0.13, 1],
        pill: [1, 1, 1, 0.96],
        pillShadow: [0, 0, 0, 0.18],
    },
    dark: {
        stage: [27 / 255, 27 / 255, 29 / 255, 1],
        stageDot: [1, 1, 1, 0.11],
        stageBorder: [1, 1, 1, 0.08],
        content: [38 / 255, 38 / 255, 38 / 255, 1],
        titlebar: [54 / 255, 54 / 255, 54 / 255, 1],
        text: [1, 1, 1, 1],
        outline: [1, 1, 1, 0.26],
        hairline: [1, 1, 1, 0.08],
        shadow: [0, 0, 0, 0.45],
        circle: [210 / 255, 210 / 255, 210 / 255, 1],
        pointerFill: [0.96, 0.96, 0.96, 1],
        pointerStroke: [0.07, 0.07, 0.07, 1],
        pill: [58 / 255, 58 / 255, 58 / 255, 0.96],
        pillShadow: [0, 0, 0, 0.35],
    },
};

function lookupColour(context, name) {
    try {
        const result = context.lookup_color(name);
        const rgba = Array.isArray(result) ? result[1] : result;
        if (!rgba || typeof rgba.red !== 'number')
            return null;
        return [rgba.red, rgba.green, rgba.blue, rgba.alpha];
    } catch (_e) {
        return null;
    }
}

function mixColours(base, tint, amount) {
    const alpha = base[3] ?? 1;
    return [
        base[0] + (tint[0] - base[0]) * amount,
        base[1] + (tint[1] - base[1]) * amount,
        base[2] + (tint[2] - base[2]) * amount,
        alpha,
    ];
}

function overColour(top, bottom) {
    const topAlpha = top[3] ?? 1;
    const bottomAlpha = bottom[3] ?? 1;
    const alpha = topAlpha + bottomAlpha * (1 - topAlpha);
    if (alpha <= 0)
        return [0, 0, 0, 0];
    return [
        (top[0] * topAlpha +
            bottom[0] * bottomAlpha * (1 - topAlpha)) / alpha,
        (top[1] * topAlpha +
            bottom[1] * bottomAlpha * (1 - topAlpha)) / alpha,
        (top[2] * topAlpha +
            bottom[2] * bottomAlpha * (1 - topAlpha)) / alpha,
        alpha,
    ];
}

function colourWithAlpha(colour, alpha) {
    return [colour[0], colour[1], colour[2], alpha];
}

function luminance(colour) {
    return 0.2126 * colour[0] + 0.7152 * colour[1] + 0.0722 * colour[2];
}

/**
 * Build a cairo palette from the colours GTK resolved for the widget. This
 * follows libadwaita and a user's gtk.css, including live colour-scheme
 * changes, instead of guessing a palette from the dark boolean.
 */
export function previewPaletteFromContext(context, dark = false) {
    const fallback = PREVIEW_PALETTES[dark ? 'dark' : 'light'];
    const windowBg = lookupColour(context, 'window_bg_color') ??
        lookupColour(context, 'theme_bg_color') ?? fallback.content;
    const viewBg = lookupColour(context, 'view_bg_color') ?? windowBg;
    const headerBg = lookupColour(context, 'headerbar_bg_color') ?? windowBg;
    const windowFg = lookupColour(context, 'window_fg_color') ??
        lookupColour(context, 'theme_fg_color') ?? fallback.text;

    const content = colourWithAlpha(windowBg, 1);
    const titlebar = overColour(colourWithAlpha(headerBg, headerBg[3] ?? 1),
        content);
    const text = colourWithAlpha(windowFg, 1);
    const isDark = luminance(content) < 0.5;
    const stage = mixColours(overColour(viewBg, content), text,
        isDark ? 0.035 : 0.09);

    return {
        stage: colourWithAlpha(stage, 1),
        stageDot: colourWithAlpha(text, 0.11),
        stageBorder: colourWithAlpha(text, 0.08),
        content,
        titlebar,
        text,
        outline: colourWithAlpha(text, isDark ? 0.26 : 0.18),
        hairline: colourWithAlpha(text, isDark ? 0.08 : 0.10),
        shadow: [0, 0, 0, isDark ? 0.45 : 0.22],
        circle: mixColours(titlebar, text, 0.45),
        pointerFill: isDark
            ? [0.96, 0.96, 0.96, 1] : [1, 1, 1, 1],
        pointerStroke: isDark
            ? [0.07, 0.07, 0.07, 1] : [0.12, 0.12, 0.13, 1],
        pill: colourWithAlpha(
            mixColours(titlebar, text, isDark ? 0.06 : 0), 0.96),
        pillShadow: [0, 0, 0, isDark ? 0.35 : 0.18],
    };
}

const ICONS_DIR = (() => {
    try {
        const file = GLib.filename_from_uri(import.meta.url)[0];
        return file
            ? GLib.build_filenamev([
                GLib.path_get_dirname(file), '..', '..', 'icons',
            ])
            : null;
    } catch (_e) {
        return null;
    }
})();

export function registerPreviewIcons() {
    if (!ICONS_DIR)
        return;
    try {
        const display = Gdk.Display.get_default();
        if (!display)
            return;
        const theme = Gtk.IconTheme.get_for_display(display);
        if (!theme.get_search_path?.().includes(ICONS_DIR))
            theme.add_search_path(ICONS_DIR);
    } catch (_e) {
        // a missing icon path must not stop the preferences window
    }
}

function drawPreviewStage(cr, width, height, palette) {
    if (width <= 2 || height <= 2)
        return;
    const x = 0.5;
    const y = 0.5;
    const w = width - 1;
    const h = height - 1;
    roundedPath(cr, x, y, w, h, 9);
    setColour(cr, palette.stage);
    cr.fill();
    cr.save();
    roundedPath(cr, x, y, w, h, 9);
    cr.clip();
    setColour(cr, palette.stageDot);
    for (let gy = 1; gy < height; gy += 12) {
        for (let gx = 1; gx < width; gx += 12) {
            cr.newSubPath();
            cr.arc(gx, gy, 1, 0, Math.PI * 2);
            cr.fill();
        }
    }
    cr.restore();
    roundedPath(cr, x, y, w, h, 9);
    cr.setLineWidth(1);
    setColour(cr, palette.stageBorder);
    cr.stroke();
}

function squircleCorner(cr, ox, oy, sx, sy, radius, from, to) {
    const steps = 8;
    for (let i = 1; i <= steps; i++) {
        const theta = from + (to - from) * (i / steps);
        const dx = radius * (1 - Math.sqrt(Math.max(0, Math.cos(theta))));
        const dy = radius * (1 - Math.sqrt(Math.max(0, Math.sin(theta))));
        cr.lineTo(ox + sx * dx, oy + sy * dy);
    }
}

function continuousCorner(cr, ox, oy, sx, sy, radius, from, to) {
    const steps = 16;
    const {C, D, E} = CONTINUOUS_CORNERS;
    for (let i = 1; i <= steps; i++) {
        const u = from + (to - from) * (i / steps);
        const w = u * u;
        const a = 1 + D * w + E * w * w;
        const b = C * w - 1 + D * w * w;
        const c = w * w - w;
        const disc = Math.max(b * b - 4 * a * c, 0);
        const z = Math.max(0, 0.5 * (-b + Math.sqrt(disc)) / a);
        const v = Math.sqrt(z);
        cr.lineTo(ox + sx * radius * (1 - u),
            oy + sy * radius * (1 - v));
    }
}

function continuousPath(cr, x, y, width, height, radii) {
    const [tl, tr, br, bl] = scaleCornerRadii(radii, 'continuous');
    const limit = Math.min(width, height) / 2;
    const a = Math.min(Math.max(tl, 0), limit);
    const b = Math.min(Math.max(tr, 0), limit);
    const c = Math.min(Math.max(br, 0), limit);
    const d = Math.min(Math.max(bl, 0), limit);
    cr.newSubPath();
    cr.moveTo(x + a, y);
    cr.lineTo(x + width - b, y);
    if (b > 0)
        continuousCorner(cr, x + width, y, -1, 1, b, 0, 1);
    cr.lineTo(x + width, y + height - c);
    if (c > 0)
        continuousCorner(cr, x + width, y + height, -1, -1, c, 1, 0);
    cr.lineTo(x + d, y + height);
    if (d > 0)
        continuousCorner(cr, x, y + height, 1, -1, d, 0, 1);
    cr.lineTo(x, y + a);
    if (a > 0)
        continuousCorner(cr, x, y, 1, 1, a, 1, 0);
    cr.closePath();
}

function squirclePath(cr, x, y, width, height, radii) {
    const [tl, tr, br, bl] = scaleCornerRadii(radii, 'squircle');
    const limit = Math.min(width, height) / 2;
    const a = Math.min(Math.max(tl, 0), limit);
    const b = Math.min(Math.max(tr, 0), limit);
    const c = Math.min(Math.max(br, 0), limit);
    const d = Math.min(Math.max(bl, 0), limit);
    const halfPi = Math.PI / 2;
    cr.newSubPath();
    cr.moveTo(x + a, y);
    cr.lineTo(x + width - b, y);
    if (b > 0)
        squircleCorner(cr, x + width, y, -1, 1, b, halfPi, 0);
    cr.lineTo(x + width, y + height - c);
    if (c > 0)
        squircleCorner(cr, x + width, y + height, -1, -1, c, 0, halfPi);
    cr.lineTo(x + d, y + height);
    if (d > 0)
        squircleCorner(cr, x, y + height, 1, -1, d, halfPi, 0);
    cr.lineTo(x, y + a);
    if (a > 0)
        squircleCorner(cr, x, y, 1, 1, a, 0, halfPi);
    cr.closePath();
}

function roundedPath(cr, x, y, width, height, radii, shape = 'round') {
    if (shape === 'squircle') {
        squirclePath(cr, x, y, width, height, radii);
        return;
    }
    if (shape === 'continuous') {
        continuousPath(cr, x, y, width, height, radii);
        return;
    }
    const [tl, tr, br, bl] = Array.isArray(radii)
        ? radii
        : [radii, radii, radii, radii];
    const limit = Math.min(width, height) / 2;
    const a = Math.min(tl, limit);
    const b = Math.min(tr, limit);
    const c = Math.min(br, limit);
    const d = Math.min(bl, limit);
    cr.newSubPath();
    cr.moveTo(x + a, y);
    cr.lineTo(x + width - b, y);
    cr.arc(x + width - b, y + b, b, -Math.PI / 2, 0);
    cr.lineTo(x + width, y + height - c);
    cr.arc(x + width - c, y + height - c, c, 0, Math.PI / 2);
    cr.lineTo(x + d, y + height);
    cr.arc(x + d, y + height - d, d, Math.PI / 2, Math.PI);
    cr.lineTo(x, y + a);
    cr.arc(x + a, y + a, a, Math.PI, 1.5 * Math.PI);
    cr.closePath();
}

function setColour(cr, colour) {
    cr.setSourceRGBA(colour[0], colour[1], colour[2], colour[3]);
}

function setColourAlpha(cr, colour, alpha) {
    cr.setSourceRGBA(colour[0], colour[1], colour[2],
        (colour[3] ?? 1) * alpha);
}

export function clamp(value, low, high) {
    return Math.min(Math.max(value, low), high);
}

function drawPointer(cr, x, y, palette) {
    cr.save();
    setColour(cr, palette.pointerFill);
    cr.moveTo(x, y);
    cr.lineTo(x, y + 13);
    cr.lineTo(x + 3.4, y + 9.6);
    cr.lineTo(x + 6.2, y + 15.4);
    cr.lineTo(x + 8.6, y + 14.2);
    cr.lineTo(x + 5.8, y + 8.6);
    cr.lineTo(x + 10.4, y + 8.1);
    cr.closePath();
    cr.fillPreserve();
    cr.setLineWidth(1.2);
    setColour(cr, palette.pointerStroke);
    cr.stroke();
    cr.restore();
}

/**
 * Draw one chrome mode into a cairo context, matching the preferences
 * preview mock: a dotted stage around a window with a titlebar and content
 * placeholders. Pure so tests can render every mode offscreen.
 */
export function drawChromePreview(cr, width, height, mode, dark = false,
    metrics = {}, palette = null) {
    palette ??= PREVIEW_PALETTES[dark ? 'dark' : 'light'];
    const showIcon = metrics.showIcon !== false;
    const showTitle = metrics.showTitle !== false;
    const cornerShape = normalizeCornerStyle(metrics.cornerStyle);
    drawPreviewStage(cr, width, height, palette);

    const winWidth = Math.round(width * 0.87);
    const winHeight = Math.min(104, Math.round(height * 0.85));
    const x = Math.round((width - winWidth) / 2);
    const y = Math.round((height - winHeight) / 2);
    const radius = clamp(Math.round((metrics.radius ?? 15) * 0.733), 0,
        Math.min(24, winWidth / 2, winHeight / 2));
    const barHeight = clamp(Math.round((metrics.titlebarHeight ?? 37) * 0.676),
        16, Math.min(32, Math.round(winHeight * 0.4)));
    const compact = mode === 'border';
    const stripHeight = compact
        ? Math.max(9, Math.round(barHeight * 0.36))
        : barHeight;
    const bodyRadii = [radius, radius, radius, radius];

    cr.save();
    setColour(cr, palette.shadow);
    roundedPath(cr, x + 1, y + 5, winWidth, winHeight,
        [radius + 1, radius + 1, radius + 1, radius + 1], cornerShape);
    cr.fill();
    cr.restore();

    setColour(cr, palette.content);
    roundedPath(cr, x, y, winWidth, winHeight, bodyRadii, cornerShape);
    cr.fill();

    const contentTop = mode === 'always' || mode === 'border'
        ? y + stripHeight : y;
    const contentX = x + 14;
    const contentW = winWidth - 28;
    const line1Y = contentTop + 13;
    const line2Y = line1Y + 5 + 6;
    const blockY = line2Y + 5 + 6 + 2;
    setColourAlpha(cr, palette.text, 0.13);
    roundedPath(cr, contentX, line1Y, contentW * 0.55, 5, 2.5);
    cr.fill();
    roundedPath(cr, contentX, line2Y, contentW * 0.35, 5, 2.5);
    cr.fill();
    setColourAlpha(cr, palette.text, 0.06);
    roundedPath(cr, contentX, blockY, contentW, 32, 6);
    cr.fill();

    const drawTitlebar = (barY, barRadius, barH = barHeight) => {
        cr.save();
        roundedPath(cr, x, barY, winWidth, barH, barRadius, cornerShape);
        cr.clip();
        setColour(cr, palette.titlebar);
        cr.rectangle(x, barY, winWidth, barH);
        cr.fill();
        cr.restore();
    };
    const drawTitlebarContent = (barX, barY, barWidth) => {
        const mid = barY + barHeight / 2;
        const padX = 9;
        if (showIcon) {
            setColour(cr, palette.circle);
            cr.newSubPath();
            cr.arc(barX + padX + 2.5, mid, 2.5, 0, Math.PI * 2);
            cr.fill();
        }
        if (showTitle) {
            const titleX = barX + padX + (showIcon ? 5 + 4 : 0);
            setColourAlpha(cr, palette.text, 0.45);
            roundedPath(cr, titleX, mid - 2, 34, 4, 2);
            cr.fill();
        }
        setColourAlpha(cr, palette.text, 0.55);
        for (let i = 0; i < 3; i++) {
            cr.newSubPath();
            cr.arc(barX + barWidth - padX - 2 - i * 7, mid, 2,
                0, Math.PI * 2);
            cr.fill();
        }
    };
    const drawPointerAt = () => {
        drawPointer(cr, Math.round(x + winWidth * 0.55), y - 3, palette);
    };

    if (mode === 'always' || compact) {
        drawTitlebar(y, [radius, radius, 0, 0], stripHeight);
        if (compact) {
            const mid = y + stripHeight / 2;
            setColourAlpha(cr, palette.text, 0.8);
            for (let i = -1; i <= 1; i++) {
                cr.newSubPath();
                cr.arc(x + winWidth / 2 + i * 5, mid, 1.25,
                    0, Math.PI * 2);
                cr.fill();
            }
        } else {
            drawTitlebarContent(x, y, winWidth);
        }
        setColour(cr, palette.hairline);
        cr.rectangle(x, y + stripHeight - 1, winWidth, 1);
        cr.fill();
    } else if (mode === 'capsule') {
        const inset = 8;
        const pillHeight = 22;
        const pillY = y + inset;
        const mid = pillY + pillHeight / 2;
        const pillRadius = 11;
        const titleWidth = Math.round(winWidth * 0.45);
        const controlsWidth = Math.round(winWidth * 0.29);
        const drawPill = (pillX, pillW) => {
            cr.save();
            setColour(cr, palette.pillShadow);
            roundedPath(cr, pillX + 1, pillY + 2, pillW, pillHeight,
                pillRadius);
            cr.fill();
            cr.restore();
            setColour(cr, palette.pill);
            roundedPath(cr, pillX, pillY, pillW, pillHeight, pillRadius);
            cr.fill();
            roundedPath(cr, pillX + 0.5, pillY + 0.5, pillW - 1,
                pillHeight - 1, pillRadius);
            cr.setLineWidth(1);
            setColourAlpha(cr, palette.text, 0.10);
            cr.stroke();
        };
        const leftX = x + inset;
        drawPill(leftX, titleWidth);
        if (showIcon) {
            setColour(cr, palette.circle);
            cr.newSubPath();
            cr.arc(leftX + 7 + 2.5, mid, 2.5, 0, Math.PI * 2);
            cr.fill();
        }
        if (showTitle) {
            const stackX = leftX + 7 + (showIcon ? 5 + 4 : 0);
            setColourAlpha(cr, palette.text, 0.82);
            roundedPath(cr, stackX, mid - 4.75, 24, 3.5, 1.75);
            cr.fill();
            setColourAlpha(cr, palette.text, 0.42);
            roundedPath(cr, stackX, mid + 0.75, 16, 2.5, 1.25);
            cr.fill();
        }
        const rightX = x + winWidth - inset - controlsWidth;
        drawPill(rightX, controlsWidth);
        setColourAlpha(cr, palette.text, 0.62);
        for (const cx of [11, Math.round(controlsWidth / 2),
            controlsWidth - 11]) {
            cr.newSubPath();
            cr.arc(rightX + cx, mid, 2, 0, Math.PI * 2);
            cr.fill();
        }
        drawPointerAt();
    } else if (mode === 'sliding') {
        const barY = y - Math.round(barHeight * 0.4);
        cr.save();
        roundedPath(cr, x, y, winWidth, winHeight, bodyRadii, cornerShape);
        cr.clip();
        drawTitlebar(barY, [radius, radius, 0, 0]);
        drawTitlebarContent(x, barY, winWidth);
        cr.restore();
        drawPointerAt();
    } else if (mode === 'hover-transparent') {
        drawTitlebarContent(x, y, winWidth);
        setColourAlpha(cr, palette.text, 0.16);
        cr.rectangle(x, y + barHeight - 1, winWidth, 1);
        cr.fill();
        drawPointerAt();
    }

    setColour(cr, palette.outline);
    cr.setLineWidth(1);
    roundedPath(cr, x + 0.5, y + 0.5, winWidth - 1, winHeight - 1,
        bodyRadii.map(value => Math.max(0, value - 0.5)), cornerShape);
    cr.stroke();
}

/**
 * The mode picker's live preview. A plain drawing area keeps the widget small;
 * `setMode` repaints it when the row changes.
 */
export const ChromeModePreview = GObject.registerClass(
class ChromeModePreview extends Gtk.DrawingArea {
    constructor(mode = 'always', dark = false, metrics = {}) {
        super({
            height_request: 136,
            hexpand: true,
            vexpand: true,
            valign: Gtk.Align.FILL,
        });
        this.set_name('ssd-prefs-preview');
        this._mode = mode;
        this._dark = dark;
        this._metrics = {
            titlebarHeight: clamp(metrics.titlebarHeight ?? 37, 0, 64),
            radius: clamp(metrics.radius ?? 15, 0, 32),
            cornerStyle: normalizeCornerStyle(metrics.cornerStyle),
        };
        this._content = {
            showIcon: metrics.showIcon !== false,
            showTitle: metrics.showTitle !== false,
        };
        this.set_draw_func((area, cr, width, height) => {
            const palette = previewPaletteFromContext(
                area.get_style_context(), this._dark);
            drawChromePreview(cr, width, height, this._mode, this._dark,
                {...this._metrics, ...this._content}, palette);
        });
    }

    setMode(mode) {
        if (mode === this._mode)
            return;
        this._mode = mode;
        this.queue_draw();
    }

    getMode() {
        return this._mode;
    }

    setDark(dark) {
        if (dark === this._dark)
            return;
        this._dark = dark;
        this.queue_draw();
    }

    setMetrics(metrics = {}) {
        const next = {
            titlebarHeight: clamp(metrics.titlebarHeight ?? 37, 0, 64),
            radius: clamp(metrics.radius ?? 15, 0, 32),
            cornerStyle: normalizeCornerStyle(metrics.cornerStyle),
        };
        if (next.titlebarHeight === this._metrics.titlebarHeight &&
            next.radius === this._metrics.radius &&
            next.cornerStyle === this._metrics.cornerStyle)
            return;
        this._metrics = next;
        this.queue_draw();
    }

    getMetrics() {
        return {...this._metrics};
    }

    setContent(content = {}) {
        const next = {
            showIcon: content.showIcon !== undefined
                ? Boolean(content.showIcon) : this._content.showIcon,
            showTitle: content.showTitle !== undefined
                ? Boolean(content.showTitle) : this._content.showTitle,
        };
        if (next.showIcon === this._content.showIcon &&
            next.showTitle === this._content.showTitle)
            return;
        this._content = next;
        this.queue_draw();
    }

    getContent() {
        return {...this._content};
    }
});

/**
 * Draw the CSD rounding preview: a client-side decorated window with the
 * chosen corner radius, optional theme shadow and square fallback when
 * rounding is off. Pure so tests can render it offscreen.
 */
export function drawCsdPreview(cr, width, height, options = {}) {
    const {radius = 15, shadow = true, enabled = true, dark = false,
        cornerStyle = 'round'} = options;
    const cornerShape = normalizeCornerStyle(cornerStyle);
    const palette = options.palette ?? PREVIEW_PALETTES[dark ? 'dark' : 'light'];
    drawPreviewStage(cr, width, height, palette);
    const winWidth = Math.round(Math.max(120, Math.min(width - 64, 300)));
    const winHeight = Math.round(Math.max(90, Math.min(height - 44, 150)));
    const x = Math.round((width - winWidth) / 2);
    const y = Math.round((height - winHeight) / 2) + 2;
    const r = enabled
        ? clamp(Number(radius) || 0, 0, Math.min(winWidth, winHeight) / 2)
        : 0;
    const radii = [r, r, r, r];

    if (enabled && shadow) {
        cr.save();
        setColour(cr, palette.shadow);
        roundedPath(cr, x + 1, y + 7, winWidth, winHeight,
            [r + 1, r + 1, r + 1, r + 1], cornerShape);
        cr.fill();
        cr.restore();
    }

    setColour(cr, palette.content);
    roundedPath(cr, x, y, winWidth, winHeight, radii, cornerShape);
    cr.fill();

    const barHeight = Math.min(32, Math.round(winHeight * 0.25));
    cr.save();
    roundedPath(cr, x, y, winWidth, winHeight, radii, cornerShape);
    cr.clip();
    setColour(cr, palette.titlebar);
    cr.rectangle(x, y, winWidth, barHeight);
    cr.fill();

    const mid = y + barHeight / 2;
    setColour(cr, palette.circle);
    cr.newSubPath();
    cr.arc(x + 16, mid, 4.2, 0, Math.PI * 2);
    cr.fill();
    setColourAlpha(cr, palette.text, 0.5);
    roundedPath(cr, x + 26, mid - 2.5, Math.min(70, winWidth * 0.3), 5, 2.5);
    cr.fill();
    for (let i = 0; i < 3; i++) {
        cr.newSubPath();
        cr.arc(x + winWidth - 16 - i * 16, mid, 3.7, 0, Math.PI * 2);
        cr.fill();
    }

    setColourAlpha(cr, palette.text, 0.16);
    roundedPath(cr, x + 18, y + barHeight + 18, winWidth * 0.42, 6, 3);
    cr.fill();
    setColourAlpha(cr, palette.text, 0.10);
    roundedPath(cr, x + 18, y + barHeight + 32, winWidth * 0.65, 26, 6);
    cr.fill();

    setColour(cr, palette.hairline);
    cr.rectangle(x, y + barHeight - 1, winWidth, 1);
    cr.fill();
    cr.restore();

    setColour(cr, palette.outline);
    cr.setLineWidth(1.2);
    roundedPath(cr, x + 0.6, y + 0.6, winWidth - 1.2, winHeight - 1.2,
        radii.map(value => Math.max(0, value - 0.6)), cornerShape);
    cr.stroke();
}

export const CsdPreview = GObject.registerClass(
class CsdPreview extends Gtk.DrawingArea {
    constructor(options = {}) {
        super({
            height_request: 190,
            hexpand: true,
            valign: Gtk.Align.FILL,
        });
        this.set_name('ssd-prefs-csd-preview');
        this._dark = Boolean(options.dark);
        this._options = {
            radius: clamp(options.radius ?? 15, 0, 32),
            shadow: options.shadow !== false,
            enabled: options.enabled !== false,
            cornerStyle: normalizeCornerStyle(options.cornerStyle),
        };
        this.set_draw_func((area, cr, width, height) => {
            drawCsdPreview(cr, width, height, {
                ...this._options,
                dark: this._dark,
                palette: previewPaletteFromContext(
                    area.get_style_context(), this._dark),
            });
        });
    }

    setOptions(options = {}) {
        const next = {
            radius: clamp(options.radius ?? this._options.radius, 0, 32),
            shadow: options.shadow !== undefined
                ? Boolean(options.shadow) : this._options.shadow,
            enabled: options.enabled !== undefined
                ? Boolean(options.enabled) : this._options.enabled,
            cornerStyle: options.cornerStyle !== undefined
                ? normalizeCornerStyle(options.cornerStyle)
                : this._options.cornerStyle,
        };
        if (next.radius === this._options.radius &&
            next.shadow === this._options.shadow &&
            next.enabled === this._options.enabled &&
            next.cornerStyle === this._options.cornerStyle)
            return;
        this._options = next;
        this.queue_draw();
    }

    getOptions() {
        return {...this._options};
    }

    setDark(dark) {
        if (dark === this._dark)
            return;
        this._dark = Boolean(dark);
        this.queue_draw();
    }
});
