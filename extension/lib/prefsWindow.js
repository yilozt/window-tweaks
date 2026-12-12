// The preferences window of the SSD Frame extension.
//
// Kept apart from prefs.js so the window can be built and checked without
// the Shell's prefs runtime: prefs.js only supplies ExtensionPreferences and
// the settings object.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {shellReadyAt} from './sessionStatus.js';

export const RULES_KEY = 'app-rules';
export const SCHEMA_ID = 'org.gnome.shell.extensions.ssd-frame';

const RULE_CHROME_VALUES = ['full', 'none', 'always', 'border', 'sliding',
    'capsule'];
const RULE_CHROME_LABELS = ['Use the default mode', 'No chrome', 'Always',
    'Compact border', 'Sliding titlebar', 'Hover capsule'];
const COLOR_LABELS = ['Sampled', 'Theme'];

export const CHROME_MODES = ['always', 'border', 'sliding', 'capsule'];
const CHROME_MODE_LABELS = ['Always show a titlebar', 'Compact border',
    'Sliding titlebar', 'Hover capsule'];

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

    _rebuild() {
        for (const row of this._rows)
            this._group.remove(row);
        this._rows = [];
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
        const ready = shellReadyAt(GLib.get_user_runtime_dir());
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

    const chromeGroup = new Adw.PreferencesGroup({
        title: 'Window chrome',
        description: 'Changes apply to open windows immediately.',
    });

    const modeRow = new Adw.ComboRow({
        title: 'Chrome mode',
        subtitle: 'Always keeps a titlebar above the content; the compact ' +
            'border draws only a thin frame and reserves no space (move ' +
            'such a window with Super+drag); the sliding titlebar stays ' +
            'hidden until the pointer reaches the top edge; the hover ' +
            'capsule floats a pill over the content and fades it in at the ' +
            'top edge.',
        model: Gtk.StringList.new(CHROME_MODE_LABELS),
        selected: Math.max(0,
            CHROME_MODES.indexOf(settings.get_string('chrome-mode'))),
    });
    modeRow.set_name('ssd-prefs-chrome-mode');
    modeRow.connect('notify::selected', () => {
        settings.set_string('chrome-mode',
            CHROME_MODES[modeRow.selected] ?? 'always');
    });
    chromeGroup.add(modeRow);

    const heightRow = buildSpinRow('ssd-prefs-titlebar-height',
        'Titlebar height',
        'Pixels reserved above the window content.',
        24, 64);
    settings.bind('titlebar-height', heightRow.adjustment, 'value',
        Gio.SettingsBindFlags.DEFAULT);
    chromeGroup.add(heightRow);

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
        subtitle: 'Off keeps only the icon and the window controls.',
    });
    titleRow.set_name('ssd-prefs-show-title');
    settings.bind('show-title', titleRow, 'active',
        Gio.SettingsBindFlags.DEFAULT);
    chromeGroup.add(titleRow);

    const panelRow = new Adw.SwitchRow({
        title: 'Merge maximized titles into the panel',
        subtitle: 'When off, a maximized window keeps an overlay titlebar.',
    });
    panelRow.set_name('ssd-prefs-panel-merge');
    settings.bind('panel-merge', panelRow, 'active',
        Gio.SettingsBindFlags.DEFAULT);
    chromeGroup.add(panelRow);

    const colorsRow = new Adw.SwitchRow({
        title: 'Sample the window colours',
        subtitle: 'Tint the titlebar and the compact border with a colour ' +
            'taken from the window content; light or dark text follows the ' +
            'sampled brightness.',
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
            'wildcards; the first match wins. A rule can keep the default ' +
            'mode, drop the chrome, or give the application its own mode; ' +
            'the colour choice can keep the theme colours when window ' +
            'sampling is on.',
    });
    new RuleEditor(rulesGroup, settings);
    rulesPage.add(rulesGroup);

    window.add(appearancePage);
    window.add(rulesPage);
    window.set_default_size(640, 560);
    return window;
}
