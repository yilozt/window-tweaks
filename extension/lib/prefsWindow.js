// The preferences window of the Window Tweaks extension.
//
// Kept apart from prefs.js so the window can be built and checked without
// the Shell's prefs runtime: prefs.js only supplies ExtensionPreferences and
// the settings object.

import Adw from 'gi://Adw';
import cairo from 'gi://cairo';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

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
const RULE_CHROME_LABELS = ['Default', 'No chrome', 'Always', 'Border',
    'Sliding', 'Capsule', 'Transparent'];
const COLOR_LABELS = ['Sampled', 'Theme'];

export const CHROME_MODES = ['always', 'border', 'sliding', 'capsule',
    'hover-transparent'];
const CHROME_MODE_LABELS = ['Always', 'Compact border', 'Sliding titlebar',
    'Hover capsule', 'Hover transparent'];

// The mode row keeps its labels short so the selected value never ellipsizes;
// the group description explains the mode the combo currently shows.
const MODE_HELP = {
    always: 'Reserves a titlebar strip above the content, with the icon, ' +
        'title and window controls. The client sits below it as one window.',
    border: 'Draws only a thin frame around the content and reserves no ' +
        'space, like a compact tablet window. A small centred capsule with ' +
        'three drag dots appears when the pointer reaches the top edge; ' +
        'drag it or use Super+drag to move the window, and the invisible ' +
        'edge strips still resize it.',
    sliding: 'Draws the same compact frame and slides a titlebar out over ' +
        'the content when the pointer reaches the top edge. It retracts by ' +
        'itself when the pointer leaves.',
    capsule: 'Draws the compact frame and splits the floating titlebar into ' +
        'two pills over the top of the content on hover: one with the icon ' +
        'and title, one with the window controls, so the window keeps its ' +
        'full content area.',
    'hover-transparent': 'Reserves no strip and overlays a transparent ' +
        'full-width titlebar on the content. It appears when the pointer ' +
        'reaches the top edge or the bar and hides again when it leaves.',
};

// Colours for the mode preview, in cairo components. They only have to read
// as a light or dark window; the real chrome takes its palette from
// libadwaita.
const PREVIEW_PALETTES = {
    light: {
        content: [0.98, 0.98, 0.99, 1],
        titlebar: [0.91, 0.91, 0.93, 1],
        text: [0.35, 0.35, 0.38, 1],
        outline: [0, 0, 0, 0.22],
        hairline: [0, 0, 0, 0.10],
        shadow: [0, 0, 0, 0.16],
        circle: [0, 0, 0, 0.22],
        pointerFill: [1, 1, 1, 1],
        pointerStroke: [0.1, 0.1, 0.1, 1],
    },
    dark: {
        content: [0.13, 0.13, 0.14, 1],
        titlebar: [0.21, 0.21, 0.23, 1],
        text: [0.75, 0.75, 0.78, 1],
        outline: [1, 1, 1, 0.22],
        hairline: [1, 1, 1, 0.12],
        shadow: [0, 0, 0, 0.55],
        circle: [1, 1, 1, 0.28],
        pointerFill: [1, 1, 1, 1],
        pointerStroke: [0.08, 0.08, 0.08, 1],
    },
};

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
 * Draw one chrome mode into a cairo context. Pure so the preferences test can
 * render every mode offscreen and compare the result. The mode is a
 * `CHROME_MODES` entry, `dark` picks the palette and `metrics` carries the
 * titlebar height and corner radius the drawing should follow.
 */
export function drawChromePreview(cr, width, height, mode, dark = false,
    metrics = {}) {
    const palette = PREVIEW_PALETTES[dark ? 'dark' : 'light'];
    const winWidth = Math.round(Math.max(120, Math.min(width - 48, 430)));
    const winHeight = Math.round(Math.max(90, Math.min(height - 30, 150)));
    const x = Math.round((width - winWidth) / 2);
    const y = Math.round((height - winHeight) / 2) + 3;
    const radius = clamp(Math.round((metrics.radius ?? 15) * 0.9), 0, 24);
    const barHeight = clamp(Math.round((metrics.titlebarHeight ?? 37) * 0.72),
        16, 38);
    const pillHeight = Math.max(14, barHeight - 2);

    cr.save();
    // A soft drop shadow under the mock window.
    setColour(cr, palette.shadow);
    roundedPath(cr, x + 1, y + 6, winWidth, winHeight, radius + 1);
    cr.fill();
    cr.restore();

    const bodyRadii = [radius, radius, radius, radius];
    setColour(cr, palette.content);
    roundedPath(cr, x, y, winWidth, winHeight, bodyRadii);
    cr.fill();

    const drawTitlebar = (barY, barRadius) => {
        cr.save();
        roundedPath(cr, x, barY, winWidth, barHeight, barRadius);
        cr.clip();
        setColour(cr, palette.titlebar);
        cr.rectangle(x, barY, winWidth, barHeight);
        cr.fill();
        cr.restore();
    };
    const drawTitlebarContent = (barX, barY, barWidth) => {
        const mid = barY + barHeight / 2;
        // App dot, a title placeholder and the window controls at the right.
        setColour(cr, palette.circle);
        cr.newSubPath();
        cr.arc(barX + 15, mid, 4.5, 0, Math.PI * 2);
        cr.fill();
        setColour(cr, palette.text);
        cr.save();
        cr.globalAlpha = 0.55;
        roundedPath(cr, barX + 25, mid - 2.5,
            Math.min(74, barWidth * 0.3), 5, 2.5);
        cr.fill();
        cr.restore();
        for (let i = 0; i < 3; i++) {
            cr.newSubPath();
            cr.arc(barX + barWidth - 16 - i * 16, mid, 4, 0, Math.PI * 2);
            cr.fill();
        }
    };

    if (mode === 'always') {
        drawTitlebar(y, [radius, radius, 0, 0]);
        drawTitlebarContent(x, y, winWidth);
        setColour(cr, palette.hairline);
        cr.rectangle(x, y + barHeight - 1, winWidth, 1);
        cr.fill();
    } else {
        // The compact modes keep the whole content area and draw a 1 px rim
        // around it instead of a reserved strip.
        setColour(cr, palette.outline);
        cr.setLineWidth(1.4);
        roundedPath(cr, x + 0.7, y + 0.7, winWidth - 1.4, winHeight - 1.4,
            bodyRadii.map(value => Math.max(0, value - 1)));
        cr.stroke();

        if (mode === 'capsule') {
            // The hover capsule splits into two pills: the icon and title on
            // the left, the window controls on the right, with a small gap.
            const titleWidth = Math.round(Math.min(winWidth * 0.36, 108));
            const controlsWidth = Math.round(Math.min(winWidth * 0.26, 76));
            const gap = 8;
            const total = titleWidth + gap + controlsWidth;
            const startX = Math.round(x + (winWidth - total) / 2);
            const pillY = y + 9;
            const mid = pillY + pillHeight / 2;
            const drawPillBody = (pillX, pillWidth) => {
                cr.save();
                setColour(cr, palette.shadow);
                roundedPath(cr, pillX + 1, pillY + 3, pillWidth, pillHeight,
                    pillHeight / 2);
                cr.fill();
                cr.restore();
                setColour(cr, palette.titlebar);
                roundedPath(cr, pillX, pillY, pillWidth, pillHeight,
                    pillHeight / 2);
                cr.fill();
            };
            drawPillBody(startX, titleWidth);
            setColour(cr, palette.circle);
            cr.newSubPath();
            cr.arc(startX + 14, mid, 4.2, 0, Math.PI * 2);
            cr.fill();
            setColour(cr, palette.text);
            cr.save();
            cr.globalAlpha = 0.55;
            roundedPath(cr, startX + 24, mid - 2.5,
                Math.max(16, titleWidth - 38), 5, 2.5);
            cr.fill();
            cr.restore();
            const controlsX = startX + titleWidth + gap;
            drawPillBody(controlsX, controlsWidth);
            setColour(cr, palette.text);
            for (let i = 0; i < 3; i++) {
                cr.newSubPath();
                cr.arc(controlsX + controlsWidth - 15 - i * 15, mid, 4,
                    0, Math.PI * 2);
                cr.fill();
            }
            drawPointer(cr, Math.round(x + winWidth / 2) - 20, y - 2,
                palette);
        } else if (mode === 'border') {
            // The compact border shows one small centred pill with only the
            // three drag dots while the pointer is at the top edge.
            const pillWidth = Math.round(Math.min(winWidth * 0.25, 52));
            const pillX = Math.round(x + (winWidth - pillWidth) / 2);
            const pillY = y + 9;
            const mid = pillY + pillHeight / 2;
            cr.save();
            setColour(cr, palette.shadow);
            roundedPath(cr, pillX + 1, pillY + 3, pillWidth, pillHeight,
                pillHeight / 2);
            cr.fill();
            cr.restore();
            setColour(cr, palette.titlebar);
            roundedPath(cr, pillX, pillY, pillWidth, pillHeight,
                pillHeight / 2);
            cr.fill();
            setColour(cr, palette.text);
            for (let i = -1; i <= 1; i++) {
                cr.newSubPath();
                cr.arc(pillX + pillWidth / 2 + i * 7.5, mid, 2.2,
                    0, Math.PI * 2);
                cr.fill();
            }
            drawPointer(cr, Math.round(pillX + pillWidth / 2) + 28, y - 2,
                palette);
        } else if (mode === 'sliding') {
            // Show the bar halfway out so the slide reads as motion.
            const reveal = Math.round(barHeight * 0.82);
            const barY = y - barHeight + reveal;
            cr.save();
            roundedPath(cr, x, y, winWidth, winHeight, bodyRadii);
            cr.clip();
            drawTitlebar(barY, [radius, radius, 0, 0]);
            drawTitlebarContent(x, barY, winWidth);
            cr.restore();
            drawPointer(cr, Math.round(x + winWidth / 2) + 14, y - 2,
                palette);
        } else if (mode === 'hover-transparent') {
            // The strip is transparent: the content shows through, with only
            // the title content and a faint bottom edge over it.
            drawTitlebarContent(x, y, winWidth);
            setColour(cr, palette.hairline);
            cr.rectangle(x, y + barHeight - 1, winWidth, 1);
            cr.fill();
            drawPointer(cr, Math.round(x + winWidth / 2) + 14, y - 2,
                palette);
        }
    }
}

/**
 * The mode picker's live preview. A plain drawing area keeps the widget small;
 * `setMode` repaints it when the row changes.
 */
export const ChromeModePreview = GObject.registerClass(
class ChromeModePreview extends Gtk.DrawingArea {
    constructor(mode = 'always', dark = false, metrics = {}) {
        super({
            height_request: 132,
            hexpand: true,
            valign: Gtk.Align.FILL,
        });
        this.set_name('ssd-prefs-preview');
        this._mode = mode;
        this._dark = dark;
        this._metrics = {
            titlebarHeight: clamp(metrics.titlebarHeight ?? 37, 0, 64),
            radius: clamp(metrics.radius ?? 15, 0, 32),
        };
        this.set_draw_func((_area, cr, width, height) => {
            drawChromePreview(cr, width, height, this._mode, this._dark,
                this._metrics);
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
            title: 'Add a rule for an open window',
            subtitle: 'Choose an application that is running now.',
        });
        this._pickRow.set_name('ssd-prefs-pick-window');
        this._pickRow.connect('notify::expanded', () => {
            if (this._pickRow.expanded)
                this._fillPicker();
        });
        this._addRow = new Adw.ButtonRow({
            title: 'Add a rule',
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
                title: 'No open windows',
                subtitle: 'Open an application, then look again.',
                sensitive: false,
            });
            row.set_name('ssd-prefs-pick-empty');
            this._pickRow.add_row(row);
            this._pickRows.push(row);
            return;
        }
        for (const entry of seen.values()) {
            const row = new Adw.ActionRow({
                title: entry.title || entry.key,
                subtitle: entry.count > 1
                    ? `${entry.key} · ${entry.count} windows`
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
                title: 'Application id',
                text: rule.glob,
            });
            row.set_name('ssd-prefs-rule');

            const chrome = new Gtk.DropDown({
                model: Gtk.StringList.new(RULE_CHROME_LABELS),
                selected: Math.max(0,
                    RULE_CHROME_VALUES.indexOf(rule.chrome)),
                valign: Gtk.Align.CENTER,
                tooltip_text: 'Use the default mode, drop the chrome, or give ' +
                    'this application its own mode',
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
                tooltip_text: 'Tint this application from its window colours, ' +
                    'or keep the theme colours',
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
                tooltip_text: 'Remove the rule',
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

function buildSpinRow(name, title, subtitle, lower, upper) {
    const adjustment = new Gtk.Adjustment({
        lower,
        upper,
        step_increment: 1,
        page_increment: 4,
    });
    const row = new Adw.SpinRow({
        title,
        subtitle,
        adjustment,
        digits: 0,
    });
    row.set_name(name);
    return row;
}

export function buildPreferencesWindow(window, settings) {
    const appearancePage = new Adw.PreferencesPage({
        title: 'Appearance',
        icon_name: 'applications-graphics-symbolic',
    });

    const statusGroup = new Adw.PreferencesGroup({
        title: 'Status',
    });
    const statusRow = new Adw.ActionRow({
        title: 'Shell frame',
    });
    statusRow.set_name('ssd-prefs-shell-status');
    const checkButton = new Gtk.Button({
        label: 'Check',
        valign: Gtk.Align.CENTER,
        tooltip_text: 'Read the readiness marker again',
    });
    checkButton.set_name('ssd-prefs-check-status');
    const updateStatus = () => {
        const ready = shellReadyAt(readyFile());
        statusRow.subtitle = ready
            ? 'Answering: new application windows get the shell frame.'
            : 'Not answering: new windows keep their own decorations. ' +
                'Enable the extension and open the application again.';
    };
    checkButton.connect('clicked', updateStatus);
    statusRow.add_suffix(checkButton);
    statusGroup.add(statusRow);
    updateStatus();
    appearancePage.add(statusGroup);

    // A loaded Rounded Window Corners adds a second corner and shadow pass to
    // the same windows. It is a common setup, so name the conflict instead of
    // leaving the double decoration as a surprise.
    const compatibilityGroup = new Adw.PreferencesGroup({
        title: 'Compatibility',
    });
    compatibilityGroup.set_name('ssd-prefs-compat-group');
    compatibilityGroup.visible = false;
    appearancePage.add(compatibilityGroup);
    let closed = false;
    window.connect('close-request', () => {
        closed = true;
    });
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
                    const row = new Adw.ActionRow({
                        title: 'Rounded Window Corners is enabled',
                        subtitle: 'It adds its own corners and shadow to CSD ' +
                            'windows, so Window Tweaks leaves CSD rounding to it. ' +
                            'Turn it off to let Window Tweaks round ' +
                            'non-libadwaita CSD windows.',
                    });
                    row.set_name('ssd-prefs-rounded-corners-warning');
                    row.add_prefix(new Gtk.Image({
                        icon_name: 'dialog-warning-symbolic',
                    }));
                    const openButton = new Gtk.Button({
                        label: 'Open',
                        valign: Gtk.Align.CENTER,
                        tooltip_text: 'Open the Rounded Window Corners ' +
                            'preferences',
                    });
                    openButton.set_name('ssd-prefs-open-rounded-corners');
                    openButton.connect('clicked', () => {
                        try {
                            Gio.Subprocess.new([
                                'gnome-extensions', 'prefs',
                                ROUNDED_CORNERS_UUID,
                            ], Gio.SubprocessFlags.NONE);
                        } catch (_e) {
                            // the CLI is missing; the user can open the
                            // Extensions app instead
                        }
                    });
                    row.add_suffix(openButton);
                    compatibilityGroup.add(row);
                    compatibilityGroup.visible = true;
                } catch (_e) {
                    // no Shell on this bus; nothing to warn about
                }
            });
    } catch (_e) {
        // no session bus (for example in a plain test process)
    }

    const chromeGroup = new Adw.PreferencesGroup({
        title: 'Window chrome',
        description: 'Changes apply to open windows immediately.',
    });
    chromeGroup.set_name('ssd-prefs-chrome-group');

    const initialMode = Math.max(0,
        CHROME_MODES.indexOf(settings.get_string('chrome-mode')));
    const preview = new ChromeModePreview(CHROME_MODES[initialMode] ??
        'always', false, {
        titlebarHeight: settings.get_int('titlebar-height'),
        radius: settings.get_int('corner-radius'),
    });
    // Follow the system light/dark choice while the window is open.
    const styleManager = Adw.StyleManager.get_default();
    preview.setDark(styleManager.get_dark());
    let darkId = styleManager.connect('notify::dark',
        () => preview.setDark(styleManager.get_dark()));
    const metricsSignal = () => preview.setMetrics({
        titlebarHeight: settings.get_int('titlebar-height'),
        radius: settings.get_int('corner-radius'),
    });
    const heightId = settings.connect('changed::titlebar-height',
        metricsSignal);
    const radiusId = settings.connect('changed::corner-radius',
        metricsSignal);

    const modeRow = new Adw.ComboRow({
        title: 'Chrome mode',
        model: Gtk.StringList.new(CHROME_MODE_LABELS),
        selected: initialMode,
    });
    modeRow.set_name('ssd-prefs-chrome-mode');
    const updateMode = () => {
        const mode = CHROME_MODES[modeRow.selected] ?? 'always';
        chromeGroup.description = MODE_HELP[mode];
        preview.setMode(mode);
    };
    modeRow.connect('notify::selected', () => {
        settings.set_string('chrome-mode',
            CHROME_MODES[modeRow.selected] ?? 'always');
        updateMode();
    });
    chromeGroup.add(modeRow);

    // A small drawing of the selected mode, so the combo's name is not the
    // only thing that explains the chrome.
    const previewRow = new Adw.PreferencesRow({
        activatable: false,
        selectable: false,
    });
    previewRow.set_name('ssd-prefs-preview-row');
    const previewBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        margin_top: 6,
        margin_bottom: 6,
    });
    previewBox.append(preview);
    previewRow.set_child(previewBox);
    chromeGroup.add(previewRow);
    updateMode();
    window.connect('close-request', () => {
        if (darkId)
            styleManager.disconnect(darkId);
        darkId = 0;
        settings.disconnect(heightId);
        settings.disconnect(radiusId);
    });

    const heightRow = buildSpinRow('ssd-prefs-titlebar-height',
        'Titlebar height',
        'Follows the theme headerbar until you change it.',
        24, 64);
    settings.bind('titlebar-height', heightRow.adjustment, 'value',
        Gio.SettingsBindFlags.DEFAULT);
    chromeGroup.add(heightRow);

    const resetHeight = new Adw.ActionRow({
        title: 'Follow the theme titlebar height',
        subtitle: 'Drop the override and use the theme headerbar again.',
    });
    const resetHeightButton = new Gtk.Button({
        label: 'Reset',
        valign: Gtk.Align.CENTER,
    });
    resetHeightButton.set_name('ssd-prefs-reset-height');
    resetHeightButton.connect('clicked',
        () => settings.reset('titlebar-height'));
    resetHeight.add_suffix(resetHeightButton);
    chromeGroup.add(resetHeight);

    const radiusRow = buildSpinRow('ssd-prefs-corner-radius',
        'Window corner radius',
        'Follows the libadwaita radius until you change it.',
        0, 32);
    settings.bind('corner-radius', radiusRow.adjustment, 'value',
        Gio.SettingsBindFlags.DEFAULT);
    chromeGroup.add(radiusRow);

    const resetRadius = new Adw.ActionRow({
        title: 'Follow the system radius',
        subtitle: 'Drop the override and use libadwaita again.',
    });
    const resetRadiusButton = new Gtk.Button({
        label: 'Reset',
        valign: Gtk.Align.CENTER,
    });
    resetRadiusButton.set_name('ssd-prefs-reset-radius');
    resetRadiusButton.connect('clicked', () => settings.reset('corner-radius'));
    resetRadius.add_suffix(resetRadiusButton);
    chromeGroup.add(resetRadius);

    const titleRow = new Adw.SwitchRow({
        title: 'Show the window title',
        subtitle: 'Off keeps only the icon and the window controls. The ' +
            'compact border always uses a three-dot drag capsule.',
    });
    titleRow.set_name('ssd-prefs-show-title');
    settings.bind('show-title', titleRow, 'active',
        Gio.SettingsBindFlags.DEFAULT);
    chromeGroup.add(titleRow);

    const csdRow = new Adw.SwitchRow({
        title: 'Round CSD windows',
        subtitle: 'Apply the theme radius to non-libadwaita client-side ' +
            'decorated windows, including their shadow margins. Deferred ' +
            'while Rounded Window Corners is enabled.',
    });
    csdRow.set_name('ssd-prefs-round-csd');
    settings.bind('round-csd-windows', csdRow, 'active',
        Gio.SettingsBindFlags.DEFAULT);
    chromeGroup.add(csdRow);

    const colorsRow = new Adw.SwitchRow({
        title: 'Sample the window colours',
        subtitle: 'Follow the window\'s top edge. A fixed colour tints the ' +
            'reserved titlebar strip; a photo, a video or a translucent ' +
            'strip keeps the theme titlebar. Use the hover transparent ' +
            'chrome mode for a bar over the content. The theme still owns ' +
            'the geometry, spacing and control art.',
    });
    colorsRow.set_name('ssd-prefs-auto-colors');
    settings.bind('auto-colors', colorsRow, 'active',
        Gio.SettingsBindFlags.DEFAULT);
    chromeGroup.add(colorsRow);

    const resampleRow = new Adw.ActionRow({
        title: 'Refresh the window colours',
        subtitle: 'Sample the open windows again, for example after their ' +
            'content changed.',
    });
    const resampleButton = new Gtk.Button({
        label: 'Refresh',
        valign: Gtk.Align.CENTER,
    });
    resampleButton.set_name('ssd-prefs-resample');
    // Sampling has to be on for a refresh to change anything.
    settings.bind('auto-colors', resampleButton, 'sensitive',
        Gio.SettingsBindFlags.GET | Gio.SettingsBindFlags.NO_SENSITIVITY);
    resampleButton.connect('clicked', () => {
        // Wrap instead of overflowing the signed int key after a long life.
        const next = (settings.get_int('resample-colors') + 1) % 2147483647;
        settings.set_int('resample-colors', next);
    });
    resampleRow.add_suffix(resampleButton);
    chromeGroup.add(resampleRow);

    appearancePage.add(chromeGroup);

    const rulesPage = new Adw.PreferencesPage({
        title: 'Applications',
        icon_name: 'applications-utilities-symbolic',
    });

    const launchGroup = new Adw.PreferencesGroup({
        title: 'Application launches',
        description: 'Only the Shell process changes: new application ' +
            'launches use the decoration proxy while it is running, and the ' +
            'previous display comes back when it stops. D-Bus activated ' +
            'services stay on Mutter.',
    });
    const launchRow = new Adw.SwitchRow({
        title: 'Route new application launches',
        subtitle: 'Set WAYLAND_DISPLAY in the Shell while the decoration ' +
            'proxy answers.',
    });
    launchRow.set_name('ssd-prefs-route-launches');
    settings.bind('route-launches', launchRow, 'active',
        Gio.SettingsBindFlags.DEFAULT);
    launchGroup.add(launchRow);
    rulesPage.add(launchGroup);

    const rulesGroup = new Adw.PreferencesGroup({
        title: 'Per-application rules',
        description: 'A rule matches the window class, instance or application ' +
            'id (for example firefox or org.gnome.Nautilus). * and ? are ' +
            'wildcards; the first match wins. Expand the picker to add a rule ' +
            'for an application that is running now. A rule can keep the ' +
            'default mode, drop the chrome, or give the application its own ' +
            'mode; the colour choice can keep the theme colours when window ' +
            'sampling is on.',
    });
    new RuleEditor(rulesGroup, settings);
    rulesPage.add(rulesGroup);

    window.add(appearancePage);
    window.add(rulesPage);
    window.set_default_size(640, 560);
    return window;
}
