// Per-application rule parsing and editor widget.

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk?version=4.0';

import {createButtonRow} from '../compat/prefs.js';
import {_, ngettext} from '../infra/i18n.js';
import {readWindowList, windowListFile} from '../infra/sessionStatus.js';
import {RULES_KEY} from './constants.js';

const RULE_CHROME_VALUES = ['full', 'none', 'always', 'border', 'sliding',
    'capsule', 'hover-transparent'];
const RULE_CHROME_LABELS = [
    _('Use default'), _('No decorations'), _('Fixed titlebar'),
    _('Compact titlebar'), _('Sliding titlebar'), _('Hover capsule'),
    _('Transparent titlebar'),
];
const COLOR_LABELS = [_('Window colours'), _('Theme colours')];
const AUTO_HIDE_VALUES = [null, true, false];
const AUTO_HIDE_LABELS = [_('Default'), _('Auto-hide'), _('Visible')];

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
                autoHide: typeof rule.autoHide === 'boolean'
                    ? rule.autoHide
                    : null,
            }));
    } catch (_e) {
        return [];
    }
}

function serializeAppRules(rules) {
    return JSON.stringify(rules.map(rule => {
        const out = {
            glob: rule.glob,
            chrome: rule.chrome,
            colors: rule.colors,
        };
        if (typeof rule.autoHide === 'boolean')
            out.autoHide = rule.autoHide;
        return out;
    }));
}

export class RuleEditor {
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
        this._addRow = createButtonRow({
            title: _('Add rule'),
            startIconName: 'list-add-symbolic',
        });
        this._addRow.set_name('ssd-prefs-add-rule');
        this._addRow.connect('activated', () => {
            const rules = this._read();
            rules.push({glob: '', chrome: 'full', colors: true,
                autoHide: null});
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
            rules.push({glob: key, chrome: 'full', colors: true,
                autoHide: null});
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

            const autoHide = new Gtk.DropDown({
                model: Gtk.StringList.new(AUTO_HIDE_LABELS),
                selected: Math.max(0, AUTO_HIDE_VALUES.indexOf(rule.autoHide)),
                valign: Gtk.Align.CENTER,
                tooltip_text: _('Transparent titlebar auto-hide for this ' +
                    'application'),
            });
            autoHide.set_name('ssd-prefs-rule-auto-hide');
            autoHide.connect('notify::selected', () => {
                const rules = this._read();
                if (!rules[index])
                    return;
                rules[index].autoHide =
                    AUTO_HIDE_VALUES[autoHide.selected] ?? null;
                this._write(rules);
            });
            row.add_suffix(autoHide);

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
