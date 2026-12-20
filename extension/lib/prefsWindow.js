// The preferences window of the Window Tweaks extension.
//
// Kept apart from prefs.js so the window can be built and checked without
// the Shell's prefs runtime: prefs.js only supplies ExtensionPreferences and
// the settings object.

import Adw from 'gi://Adw';
import cairo from 'gi://cairo';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk?version=4.0';

import {_, ngettext} from './i18n.js';
import {readyFile, readWindowList, shellReadyAt, windowListFile}
    from './sessionStatus.js';

export const RULES_KEY = 'app-rules';
export const SCHEMA_ID = 'org.gnome.shell.extensions.window-tweaks';
export const ROUNDED_CORNERS_UUID = 'rounded-window-corners@ztrahmet.github.io';

/**
 * Known extensions that add their own corners or shadow to the same window
 * actors. The prefs window warns when one is loaded, because the chrome would
 * be drawn twice; the pure list keeps the decision testable.
 */
export function conflictingExtensions(uuids) {
    return Array.isArray(uuids) && uuids.includes(ROUNDED_CORNERS_UUID)
        ? [ROUNDED_CORNERS_UUID]
        : [];
}

const RULE_CHROME_VALUES = ['full', 'none', 'always', 'border', 'sliding',
    'capsule', 'hover-transparent'];
const RULE_CHROME_LABELS = [
    _('Use default'), _('No decorations'), _('Fixed titlebar'),
    _('Compact titlebar'), _('Sliding titlebar'), _('Hover capsule'),
    _('Transparent titlebar'),
];
const COLOR_LABELS = [_('Window colours'), _('Theme colours')];

export const CHROME_MODES = ['always', 'border', 'sliding', 'capsule',
    'hover-transparent'];
const MODE_CHOICES = [
    {value: 'always', title: _('Fixed titlebar'),
        subtitle: _('Always visible'),
        description: _('Shows the window icon, title and controls in a ' +
            'titlebar above the window')},
    {value: 'border', title: _('Compact titlebar'),
        subtitle: _('Slim strip with drag dots'),
        description: _('Slim strip with three centred drag dots')},
    {value: 'sliding', title: _('Sliding titlebar'),
        subtitle: _('Reveals at the top edge'),
        description: _('Slides in from the top edge when the pointer ' +
            'reaches it')},
    {value: 'capsule', title: _('Hover capsule'),
        subtitle: _('Title and controls in two pills'),
        description: _('Shows the title and window controls in two pills ' +
            'that float over the content')},
    {value: 'hover-transparent', title: _('Transparent titlebar'),
        subtitle: _('Reveals over the content'),
        description: _('Transparent titlebar over the content, revealed ' +
            'when the pointer reaches the top edge')},
];

// Colours for the mode preview, in cairo components. They only have to read
// as a light or dark window; the real chrome takes its palette from
// libadwaita.
// The mode preview is a fixed dark thumbnail of a window, matching the
// preferences mock regardless of the app's light or dark colour scheme.
const PREVIEW_PALETTES = {
    light: {
        stage: [27 / 255, 27 / 255, 27 / 255, 1],
        stageDot: [1, 1, 1, 0.07],
        stageBorder: [1, 1, 1, 0.05],
        content: [38 / 255, 38 / 255, 38 / 255, 1],
        titlebar: [54 / 255, 54 / 255, 54 / 255, 1],
        text: [1, 1, 1, 1],
        outline: [1, 1, 1, 0.26],
        hairline: [1, 1, 1, 0.08],
        shadow: [0, 0, 0, 0.45],
        circle: [210 / 255, 210 / 255, 210 / 255, 1],
        pointerFill: [0.96, 0.96, 0.96, 1],
        pointerStroke: [0.07, 0.07, 0.07, 1],
    },
};
PREVIEW_PALETTES.dark = PREVIEW_PALETTES.light;

const ICONS_DIR = (() => {
    try {
        const file = GLib.filename_from_uri(import.meta.url)[0];
        return file
            ? GLib.build_filenamev([GLib.path_get_dirname(file), '..', 'icons'])
            : null;
    } catch (_e) {
        return null;
    }
})();

function registerPreviewIcons() {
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

const PREFS_CSS = `
.wt-mode-card-row {
    padding: 0;
    margin: 0;
}
.wt-mode-card {
    background-color: #292929;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
}
.wt-preview-pane {
    background-color: #171717;
    border-radius: 11px 0 0 11px;
    border-right: 1px solid rgba(255, 255, 255, 0.07);
    padding: 10px 12px 8px 12px;
}
.wt-caption-title {
    font-size: 11.5px;
    font-weight: 700;
    color: #f1f1f1;
}
.wt-caption-desc {
    font-size: 10.5px;
    color: #9e9e9e;
}
`;

let prefsCssProvider = null;

function registerPrefsStyle() {
    if (prefsCssProvider)
        return;
    try {
        const display = Gdk.Display.get_default();
        if (!display)
            return;
        const provider = new Gtk.CssProvider();
        provider.load_from_data(PREFS_CSS, -1);
        Gtk.StyleContext.add_provider_for_display(display, provider,
            Gtk.STYLE_PROVIDER_PRIORITY_USER);
        prefsCssProvider = provider;
    } catch (_e) {
        // native theme styling still works without the preview stylesheet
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

function roundedPath(cr, x, y, width, height, radii) {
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

function clamp(value, low, high) {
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
    metrics = {}) {
    const palette = PREVIEW_PALETTES[dark ? 'dark' : 'light'];
    const showIcon = metrics.showIcon !== false;
    const showTitle = metrics.showTitle !== false;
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
        [radius + 1, radius + 1, radius + 1, radius + 1]);
    cr.fill();
    cr.restore();

    setColour(cr, palette.content);
    roundedPath(cr, x, y, winWidth, winHeight, bodyRadii);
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
        roundedPath(cr, x, barY, winWidth, barH, barRadius);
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
            setColourAlpha(cr, [0, 0, 0, 1], 0.35);
            roundedPath(cr, pillX + 1, pillY + 2, pillW, pillHeight,
                pillRadius);
            cr.fill();
            cr.restore();
            setColourAlpha(cr, [58 / 255, 58 / 255, 58 / 255, 1], 0.96);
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
        roundedPath(cr, x, y, winWidth, winHeight, bodyRadii);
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
        bodyRadii.map(value => Math.max(0, value - 0.5)));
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
        };
        this._content = {
            showIcon: metrics.showIcon !== false,
            showTitle: metrics.showTitle !== false,
        };
        this.set_draw_func((_area, cr, width, height) => {
            drawChromePreview(cr, width, height, this._mode, this._dark,
                {...this._metrics, ...this._content});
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
        };
        if (next.titlebarHeight === this._metrics.titlebarHeight &&
            next.radius === this._metrics.radius)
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
    const {radius = 15, shadow = true, enabled = true, dark = false} = options;
    const palette = PREVIEW_PALETTES[dark ? 'dark' : 'light'];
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
            [r + 1, r + 1, r + 1, r + 1]);
        cr.fill();
        cr.restore();
    }

    setColour(cr, palette.content);
    roundedPath(cr, x, y, winWidth, winHeight, radii);
    cr.fill();

    const barHeight = Math.min(32, Math.round(winHeight * 0.25));
    cr.save();
    roundedPath(cr, x, y, winWidth, winHeight, radii);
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
        radii.map(value => Math.max(0, value - 0.6)));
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
        };
        this.set_draw_func((_area, cr, width, height) => {
            drawCsdPreview(cr, width, height, {
                ...this._options,
                dark: this._dark,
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
        };
        if (next.radius === this._options.radius &&
            next.shadow === this._options.shadow &&
            next.enabled === this._options.enabled)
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


export function parseAppRules(text) {
    try {
        const parsed = JSON.parse(text);
        if (!Array.isArray(parsed))
            return [];
        return parsed
            .filter(rule => rule && typeof rule.glob === 'string')
            .map(rule => ({
                glob: rule.glob,
                chrome: RULE_CHROME_VALUES.includes(rule.chrome)
                    ? rule.chrome
                    : 'full',
                colors: rule.colors !== false,
            }));
    } catch (_e) {
        return [];
    }
}

function serializeAppRules(rules) {
    return JSON.stringify(rules);
}

class RuleEditor {
    constructor(group, settings) {
        this._group = group;
        this._settings = settings;
        this._rows = [];
        this._pickRows = [];
        // The expander lists the applications the extension has published, so
        // a rule does not start with a class or application id to look up.
        this._pickRow = new Adw.ExpanderRow({
            title: _('Add rule from an open window'),
            subtitle: _('Choose a running application'),
        });
        this._pickRow.set_name('ssd-prefs-pick-window');
        this._pickRow.connect('notify::expanded', () => {
            if (this._pickRow.expanded)
                this._fillPicker();
        });
        this._addRow = new Adw.ButtonRow({
            title: _('Add rule'),
            start_icon_name: 'list-add-symbolic',
        });
        this._addRow.set_name('ssd-prefs-add-rule');
        this._addRow.connect('activated', () => {
            const rules = this._read();
            rules.push({glob: '', chrome: 'full', colors: true});
            this._write(rules);
            this._rebuild();
        });
        this._rebuild();
    }

    _read() {
        return parseAppRules(this._settings.get_string(RULES_KEY));
    }

    _write(rules) {
        this._settings.set_string(RULES_KEY, serializeAppRules(rules));
    }

    _fillPicker() {
        if (!this._pickRow)
            return;
        for (const row of this._pickRows)
            this._pickRow.remove(row);
        this._pickRows = [];
        const seen = new Map();
        for (const win of readWindowList(windowListFile())) {
            const key = win.wm_class || win.wm_class_instance || win.app_id;
            if (!key)
                continue;
            const entry = seen.get(key);
            if (entry) {
                entry.count++;
                continue;
            }
            seen.set(key, {key, title: win.title, count: 1});
        }
        if (seen.size === 0) {
            const row = new Adw.ActionRow({
                title: _('No open windows'),
                subtitle: _('Open an application, then try again'),
                sensitive: false,
            });
            row.set_name('ssd-prefs-pick-empty');
            this._pickRow.add_row(row);
            this._pickRows.push(row);
            return;
        }
        for (const entry of seen.values()) {
            const windows = ngettext('%d window', '%d windows', entry.count)
                .replace('%d', String(entry.count));
            const row = new Adw.ActionRow({
                title: entry.title || entry.key,
                subtitle: entry.count > 1
                    ? `${entry.key} · ${windows}`
                    : entry.key,
                activatable: true,
            });
            row.set_name('ssd-prefs-pick-entry');
            row.connect('activated', () => this._addWindowRule(entry.key));
            this._pickRow.add_row(row);
            this._pickRows.push(row);
        }
    }

    _addWindowRule(key) {
        const rules = this._read();
        if (!rules.some(rule => rule.glob === key))
            rules.push({glob: key, chrome: 'full', colors: true});
        this._write(rules);
        this._pickRow.expanded = false;
        this._rebuild();
    }

    _rebuild() {
        for (const row of this._rows)
            this._group.remove(row);
        this._rows = [];
        if (this._pickRow.get_parent())
            this._group.remove(this._pickRow);
        if (this._addRow.get_parent())
            this._group.remove(this._addRow);

        for (const [index, rule] of this._read().entries()) {
            const row = new Adw.EntryRow({
                title: _('Application ID'),
                text: rule.glob,
            });
            row.set_name('ssd-prefs-rule');

            const chrome = new Gtk.DropDown({
                model: Gtk.StringList.new(RULE_CHROME_LABELS),
                selected: Math.max(0,
                    RULE_CHROME_VALUES.indexOf(rule.chrome)),
                valign: Gtk.Align.CENTER,
                tooltip_text: _('Titlebar mode for this application'),
            });
            chrome.set_name('ssd-prefs-rule-chrome');
            chrome.connect('notify::selected', () => {
                const rules = this._read();
                if (!rules[index])
                    return;
                rules[index].chrome =
                    RULE_CHROME_VALUES[chrome.selected] ?? 'full';
                this._write(rules);
            });
            row.add_suffix(chrome);

            const colors = new Gtk.DropDown({
                model: Gtk.StringList.new(COLOR_LABELS),
                selected: rule.colors ? 0 : 1,
                valign: Gtk.Align.CENTER,
                tooltip_text: _('Colour source for this application'),
            });
            colors.set_name('ssd-prefs-rule-colors');
            colors.connect('notify::selected', () => {
                const rules = this._read();
                if (!rules[index])
                    return;
                rules[index].colors = colors.selected !== 1;
                this._write(rules);
            });
            row.add_suffix(colors);

            const remove = new Gtk.Button({
                icon_name: 'user-trash-symbolic',
                valign: Gtk.Align.CENTER,
                tooltip_text: _('Remove rule'),
            });
            remove.add_css_class('flat');
            remove.set_name('ssd-prefs-remove-rule');
            remove.connect('clicked', () => {
                const rules = this._read();
                rules.splice(index, 1);
                this._write(rules);
                this._rebuild();
            });
            row.add_suffix(remove);

            row.connect('changed', () => {
                const rules = this._read();
                if (!rules[index])
                    return;
                rules[index].glob = row.text;
                this._write(rules);
            });

            this._group.add(row);
            this._rows.push(row);
        }

        this._group.add(this._pickRow);
        this._group.add(this._addRow);
    }
}

function buildInheritSlider({
    name,
    title,
    inheritSubtitle,
    customLabel,
    key,
    settings,
    group,
    lower,
    upper,
    fallback,
    onChanged = null,
    cleanup = [],
}) {
    const switchRow = new Adw.SwitchRow({
        title,
        subtitle: inheritSubtitle,
    });
    switchRow.set_name(name);

    const detailRow = new Adw.PreferencesRow({
        activatable: false,
        selectable: false,
    });
    detailRow.set_name(`${name}-detail`);
    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 4,
        margin_bottom: 10,
        margin_start: 12,
        margin_end: 12,
    });
    const header = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        spacing: 6,
    });
    const label = new Gtk.Label({
        label: customLabel,
        halign: Gtk.Align.START,
        hexpand: true,
        css_classes: ['caption', 'dim-label'],
    });
    const valueLabel = new Gtk.Label({
        label: '',
        halign: Gtk.Align.END,
        css_classes: ['caption'],
    });
    header.append(label);
    header.append(valueLabel);

    const adjustment = new Gtk.Adjustment({
        lower,
        upper,
        step_increment: 1,
        page_increment: 4,
        value: fallback,
    });
    const scale = new Gtk.Scale({
        orientation: Gtk.Orientation.HORIZONTAL,
        adjustment,
        draw_value: false,
        hexpand: true,
        digits: 0,
    });
    scale.set_name(`${name}-scale`);
    box.append(header);
    box.append(scale);
    detailRow.set_child(box);

    group.add(switchRow);
    group.add(detailRow);

    let syncing = false;
    const currentValue = () => clamp(Math.round(scale.get_value()), lower, upper);
    const apply = () => {
        const inherit = settings.get_user_value(key) === null;
        const value = clamp(settings.get_int(key), lower, upper);
        syncing = true;
        switchRow.active = inherit;
        switchRow.subtitle = inherit ? inheritSubtitle : _('Custom');
        detailRow.visible = !inherit;
        scale.set_value(value);
        valueLabel.label = `${Math.round(value)} px`;
        syncing = false;
        onChanged?.();
    };

    switchRow.connect('notify::active', () => {
        if (syncing)
            return;
        if (switchRow.active)
            settings.reset(key);
        else
            settings.set_int(key, currentValue());
    });

    scale.connect('value-changed', () => {
        if (syncing)
            return;
        const value = currentValue();
        valueLabel.label = `${value} px`;
        if (!switchRow.active)
            settings.set_int(key, value);
        onChanged?.();
    });

    const changedId = settings.connect(`changed::${key}`, apply);
    cleanup.push(() => settings.disconnect(changedId));
    apply();
    return {switchRow, detailRow, scale, apply};
}

function buildModeSelector({initialMode, preview, settings, cleanup}) {
    const row = new Adw.PreferencesRow({
        activatable: false,
        selectable: false,
    });
    row.set_name('ssd-prefs-chrome-mode');
    row.add_css_class('wt-mode-card-row');

    const card = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        spacing: 0,
        homogeneous: true,
    });
    card.add_css_class('wt-mode-card');

    const previewCol = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 7,
        hexpand: true,
    });
    previewCol.add_css_class('wt-preview-pane');
    previewCol.append(preview);

    const caption = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 1,
    });
    const titleLabel = new Gtk.Label({
        label: '',
        halign: Gtk.Align.START,
        xalign: 0,
        css_classes: ['wt-caption-title'],
    });
    titleLabel.set_name('ssd-prefs-mode-caption');
    const descLabel = new Gtk.Label({
        label: '',
        halign: Gtk.Align.START,
        xalign: 0,
        wrap: true,
        max_width_chars: 30,
        css_classes: ['wt-caption-desc'],
    });
    descLabel.set_name('ssd-prefs-mode-description');
    caption.append(titleLabel);
    caption.append(descLabel);
    previewCol.append(caption);

    const list = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 2,
        valign: Gtk.Align.CENTER,
        hexpand: true,
        margin_top: 6,
        margin_bottom: 6,
        margin_start: 6,
        margin_end: 6,
    });

    const checks = new Map();
    let group = null;
    let syncing = false;

    const update = value => {
        const choice = MODE_CHOICES.find(entry => entry.value === value) ??
            MODE_CHOICES[0];
        preview.setMode(choice.value);
        titleLabel.label = choice.title;
        descLabel.label = choice.description;
        return choice;
    };

    const select = value => {
        const choice = update(value);
        const check = checks.get(choice.value);
        if (check && !check.active) {
            syncing = true;
            check.active = true;
            syncing = false;
        }
    };

    for (const choice of MODE_CHOICES) {
        const check = new Gtk.CheckButton({
            valign: Gtk.Align.CENTER,
        });
        check.set_name(`ssd-prefs-mode-${choice.value}`);
        if (group)
            check.set_group(group);
        else
            group = check;
        const labels = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 0,
        });
        labels.append(new Gtk.Label({
            label: choice.title,
            halign: Gtk.Align.START,
        }));
        labels.append(new Gtk.Label({
            label: choice.subtitle,
            halign: Gtk.Align.START,
            css_classes: ['caption', 'dim-label'],
        }));
        check.set_child(labels);
        check.connect('toggled', () => {
            if (syncing || !check.active)
                return;
            settings.set_string('chrome-mode', choice.value);
            update(choice.value);
        });
        list.append(check);
        checks.set(choice.value, check);
    }

    card.append(previewCol);
    card.append(list);
    row.set_child(card);

    const settingsId = settings.connect('changed::chrome-mode', () => {
        select(settings.get_string('chrome-mode'));
    });
    cleanup.push(() => settings.disconnect(settingsId));

    const initial = MODE_CHOICES.find(entry =>
        entry.value === initialMode) ?? MODE_CHOICES[0];
    select(initial.value);
    return {row, select, checks};
}

export function buildPreferencesWindow(window, settings) {
    registerPreviewIcons();
    registerPrefsStyle();
    const cleanup = [];
    let closed = false;
    window.connect('close-request', () => {
        closed = true;
        for (const fn of cleanup.splice(0))
            fn();
    });

    const styleManager = Adw.StyleManager.get_default();

    const windowPage = new Adw.PreferencesPage({
        title: _('Window decorations'),
        icon_name: 'window-tweaks-window-symbolic',
    });
    const csdPage = new Adw.PreferencesPage({
        title: _('Rounded corners'),
        icon_name: 'window-tweaks-csd-symbolic',
    });
    const rulesPage = new Adw.PreferencesPage({
        title: _('Applications'),
        icon_name: 'window-tweaks-applications-symbolic',
    });
    windowPage.set_name('ssd-prefs-window-page');
    csdPage.set_name('ssd-prefs-csd-page');
    rulesPage.set_name('ssd-prefs-rules-page');

    const statusGroup = new Adw.PreferencesGroup();
    const statusBanner = new Adw.Banner({
        revealed: false,
        title: _('Window Tweaks is active'),
        button_label: _('Check again'),
    });
    statusBanner.set_name('ssd-prefs-shell-status');
    const updateStatus = () => {
        const ready = shellReadyAt(readyFile());
        statusBanner.title = ready
            ? _('Window Tweaks is active')
            : _('Window Tweaks is inactive. Enable the extension, then ' +
                'reopen the application.');
        statusBanner.revealed = !ready;
        statusGroup.visible = !ready;
    };
    statusBanner.connect('button-clicked', updateStatus);
    statusGroup.add(statusBanner);
    updateStatus();
    windowPage.add(statusGroup);

    // A loaded Rounded Window Corners adds a second corner and shadow pass to
    // the same windows. It owns CSD rounding while enabled, so warn on the
    // page that controls that rounding.
    const compatGroup = new Adw.PreferencesGroup();
    const compatBanner = new Adw.Banner({
        revealed: false,
        title: _('Corner rounding is paused while Rounded Window Corners ' +
            'is active'),
        button_label: _('Open settings'),
    });
    compatBanner.set_name('ssd-prefs-compat-banner');
    compatBanner.connect('button-clicked', () => {
        try {
            Gio.Subprocess.new([
                'gnome-extensions', 'prefs', ROUNDED_CORNERS_UUID,
            ], Gio.SubprocessFlags.NONE);
        } catch (_e) {
            // the CLI is missing; the user can open Extensions instead
        }
    });
    compatGroup.add(compatBanner);
    compatGroup.visible = false;
    csdPage.add(compatGroup);

    const initialModeValue = settings.get_string('chrome-mode');
    const initialMode = CHROME_MODES.includes(initialModeValue)
        ? initialModeValue : 'always';
    const preview = new ChromeModePreview(initialMode,
        styleManager.get_dark(), {
            titlebarHeight: settings.get_int('titlebar-height'),
            radius: settings.get_int('corner-radius'),
            showIcon: settings.get_boolean('show-icon'),
            showTitle: settings.get_boolean('show-title'),
        });
    const csdPreview = new CsdPreview({dark: styleManager.get_dark()});
    const darkId = styleManager.connect('notify::dark', () => {
        preview.setDark(styleManager.get_dark());
        csdPreview.setDark(styleManager.get_dark());
    });
    cleanup.push(() => {
        styleManager.disconnect(darkId);
    });

    const metricsSignal = () => preview.setMetrics({
        titlebarHeight: settings.get_int('titlebar-height'),
        radius: settings.get_int('corner-radius'),
    });
    for (const key of ['titlebar-height', 'corner-radius']) {
        const id = settings.connect(`changed::${key}`, metricsSignal);
        cleanup.push(() => settings.disconnect(id));
    }
    const contentSignal = () => preview.setContent({
        showIcon: settings.get_boolean('show-icon'),
        showTitle: settings.get_boolean('show-title'),
    });
    for (const key of ['show-icon', 'show-title']) {
        const id = settings.connect(`changed::${key}`, contentSignal);
        cleanup.push(() => settings.disconnect(id));
    }

    const chromeGroup = new Adw.PreferencesGroup({title: _('Titlebar mode')});
    chromeGroup.set_name('ssd-prefs-chrome-group');
    const modeSelector = buildModeSelector({
        initialMode,
        preview,
        settings,
        cleanup,
    });
    chromeGroup.add(modeSelector.row);
    windowPage.add(chromeGroup);

    const sizeGroup = new Adw.PreferencesGroup({title: _('Size and shape')});
    buildInheritSlider({
        name: 'ssd-prefs-titlebar-height',
        title: _('Titlebar height'),
        inheritSubtitle: _('Uses the theme headerbar height'),
        customLabel: _('Custom height'),
        key: 'titlebar-height',
        settings,
        group: sizeGroup,
        lower: 24,
        upper: 64,
        fallback: 37,
        cleanup,
    });
    buildInheritSlider({
        name: 'ssd-prefs-corner-radius',
        title: _('Window corner radius'),
        inheritSubtitle: _('Uses the system corner radius'),
        customLabel: _('Custom radius'),
        key: 'corner-radius',
        settings,
        group: sizeGroup,
        lower: 0,
        upper: 32,
        fallback: 15,
        cleanup,
    });
    windowPage.add(sizeGroup);

    const titlebarGroup = new Adw.PreferencesGroup({title: _('Titlebar')});
    const iconRow = new Adw.SwitchRow({
        title: _('Show window icon'),
        subtitle: _('Shows the application icon on the left'),
    });
    iconRow.set_name('ssd-prefs-show-icon');
    settings.bind('show-icon', iconRow, 'active',
        Gio.SettingsBindFlags.DEFAULT);
    titlebarGroup.add(iconRow);

    const titleRow = new Adw.SwitchRow({
        title: _('Show window title'),
        subtitle: _('Compact titlebar mode always hides it'),
    });
    titleRow.set_name('ssd-prefs-show-title');
    settings.bind('show-title', titleRow, 'active',
        Gio.SettingsBindFlags.DEFAULT);
    titlebarGroup.add(titleRow);

    const colorsRow = new Adw.SwitchRow({
        title: _('Match window colours'),
        subtitle: _('Tints the titlebar from the window\'s top edge. ' +
            'Images, video and translucent content keep the theme ' +
            'titlebar.'),
    });
    colorsRow.set_name('ssd-prefs-auto-colors');
    settings.bind('auto-colors', colorsRow, 'active',
        Gio.SettingsBindFlags.DEFAULT);
    const resampleButton = new Gtk.Button({
        icon_name: 'view-refresh-symbolic',
        valign: Gtk.Align.CENTER,
        tooltip_text: _('Refresh window colours'),
    });
    resampleButton.add_css_class('flat');
    resampleButton.set_name('ssd-prefs-resample');
    settings.bind('auto-colors', resampleButton, 'sensitive',
        Gio.SettingsBindFlags.GET | Gio.SettingsBindFlags.NO_SENSITIVITY);
    resampleButton.connect('clicked', () => {
        // Wrap instead of overflowing the signed int key after a long life.
        const next = (settings.get_int('resample-colors') + 1) % 2147483647;
        settings.set_int('resample-colors', next);
    });
    colorsRow.add_suffix(resampleButton);
    titlebarGroup.add(colorsRow);
    windowPage.add(titlebarGroup);

    const diagnosticsGroup = new Adw.PreferencesGroup({
        title: _('Diagnostics'),
        description: _('Detailed extension and proxy events for ' +
            'troubleshooting. Enabling this can write many lines to the ' +
            'system journal.'),
    });
    const debugLoggingRow = new Adw.SwitchRow({
        title: _('Debug logging'),
        subtitle: _('Writes layout, mode transitions, colour sampling and ' +
            'proxy events to the journal'),
    });
    debugLoggingRow.set_name('ssd-prefs-debug-logging');
    settings.bind('debug-logging', debugLoggingRow, 'active',
        Gio.SettingsBindFlags.DEFAULT);
    diagnosticsGroup.add(debugLoggingRow);
    windowPage.add(diagnosticsGroup);

    const updateCsdPreview = () => {
        const radius = settings.get_user_value('csd-corner-radius') !== null
            ? settings.get_int('csd-corner-radius')
            : settings.get_int('corner-radius');
        csdPreview.setOptions({
            radius,
            shadow: settings.get_boolean('csd-theme-shadow'),
            enabled: settings.get_boolean('round-csd-windows'),
        });
    };
    for (const key of ['round-csd-windows', 'csd-theme-shadow',
        'corner-radius', 'csd-corner-radius']) {
        const id = settings.connect(`changed::${key}`, updateCsdPreview);
        cleanup.push(() => settings.disconnect(id));
    }

    const previewGroup = new Adw.PreferencesGroup({title: _('Preview')});
    const csdPreviewRow = new Adw.PreferencesRow({
        activatable: false,
        selectable: false,
    });
    csdPreviewRow.set_name('ssd-prefs-csd-preview-row');
    const csdPreviewBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
    });
    csdPreviewBox.append(csdPreview);
    csdPreviewRow.set_child(csdPreviewBox);
    previewGroup.add(csdPreviewRow);
    csdPage.add(previewGroup);

    const csdGroup = new Adw.PreferencesGroup({title: _('Corner rounding')});
    const csdRow = new Adw.SwitchRow({
        title: _('Round client-side windows'),
        subtitle: _('Adds rounded corners and the theme shadow to windows ' +
            'that draw their own titlebar'),
    });
    csdRow.set_name('ssd-prefs-round-csd');
    settings.bind('round-csd-windows', csdRow, 'active',
        Gio.SettingsBindFlags.DEFAULT);
    csdGroup.add(csdRow);

    const csdShadowRow = new Adw.SwitchRow({
        title: _('Window shadow'),
        subtitle: _('Replaces the window\'s own shadow with the theme shadow'),
    });
    csdShadowRow.set_name('ssd-prefs-csd-theme-shadow');
    settings.bind('csd-theme-shadow', csdShadowRow, 'active',
        Gio.SettingsBindFlags.DEFAULT);
    csdGroup.add(csdShadowRow);

    buildInheritSlider({
        name: 'ssd-prefs-csd-corner-radius',
        title: _('Corner radius'),
        inheritSubtitle: _('Uses the window corner radius'),
        customLabel: _('Custom radius'),
        key: 'csd-corner-radius',
        settings,
        group: csdGroup,
        lower: 0,
        upper: 32,
        fallback: 15,
        onChanged: updateCsdPreview,
        cleanup,
    });
    csdPage.add(csdGroup);
    updateCsdPreview();

    try {
        Gio.DBus.session.call(
            'org.gnome.Shell.Extensions',
            '/org/gnome/Shell/Extensions',
            'org.gnome.Shell.Extensions',
            'ListExtensions',
            null, null, Gio.DBusCallFlags.NONE, -1, null,
            (connection, result) => {
                if (closed)
                    return;
                try {
                    const [extensions] =
                        connection.call_finish(result).deep_unpack();
                    const enabled = Object.entries(extensions ?? {})
                        .filter(([, info]) => info?.state === 1)
                        .map(([uuid]) => uuid);
                    const conflicts = conflictingExtensions(enabled);
                    if (conflicts.length === 0)
                        return;
                    compatBanner.revealed = true;
                    compatGroup.visible = true;
                } catch (_e) {
                    // no Shell on this bus; nothing to warn about
                }
            });
    } catch (_e) {
        // no session bus (for example in a plain test process)
    }

    const launchGroup = new Adw.PreferencesGroup({
        title: _('Application launches'),
        description: _('Applications launched from the Shell use the Window ' +
            'Tweaks proxy while it is running. D-Bus services are not ' +
            'affected.'),
    });
    const launchRow = new Adw.SwitchRow({
        title: _('Launch applications through the proxy'),
    });
    launchRow.set_name('ssd-prefs-route-launches');
    settings.bind('route-launches', launchRow, 'active',
        Gio.SettingsBindFlags.DEFAULT);
    launchGroup.add(launchRow);
    rulesPage.add(launchGroup);

    const rulesGroup = new Adw.PreferencesGroup({
        title: _('Per-application rules'),
        description: _('Rules match the window class, instance or ' +
            'application ID. Use * and ? as wildcards; the first match ' +
            'wins.'),
    });
    new RuleEditor(rulesGroup, settings);
    rulesPage.add(rulesGroup);

    window.add(windowPage);
    window.add(csdPage);
    window.add(rulesPage);
    window.set_default_size(600, 700);
    return window;
}
