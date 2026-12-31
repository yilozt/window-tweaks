// The preferences window of the Window Tweaks extension.
//
// Kept apart from prefs.js so the window can be built and checked without
// the Shell's prefs runtime: prefs.js only supplies ExtensionPreferences and
// the settings object. Previews, rule editing and prefs CSS live in sibling
// modules.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';

import {_} from '../infra/i18n.js';
import {readyFile, shellReadyAt} from '../infra/sessionStatus.js';
import {ROUNDED_CORNERS_UUID, RULES_KEY, SCHEMA_ID}
    from './constants.js';
import {registerPrefsStyle} from './css.js';
import {ChromeModePreview, CsdPreview, clamp, registerPreviewIcons}
    from './previews.js';
import {RuleEditor} from './rules.js';
import {CHROME_MODES} from '../modes/registry.js';

export {ROUNDED_CORNERS_UUID, RULES_KEY, SCHEMA_ID} from './constants.js';
export {CHROME_MODES} from '../modes/registry.js';

export function conflictingExtensions(uuids) {
    return Array.isArray(uuids) && uuids.includes(ROUNDED_CORNERS_UUID)
        ? [ROUNDED_CORNERS_UUID]
        : [];
}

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
        subtitle: _('Reveals or stays over the content'),
        description: _('Transparent titlebar over the content, revealed ' +
            'at the top edge or kept visible when auto-hide is off')},
];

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

const CORNER_SHAPE_CHOICES = ['round', 'squircle', 'continuous'];
const CORNER_SHAPE_DESCRIPTIONS = Object.freeze({
    round: _('Circular arcs that follow the corner radius'),
    squircle: _('Uses an n=4 superellipse'),
    continuous: _('Smooth superellipse approximating macOS continuous ' +
        'corners'),
});

const MAXIMIZED_TITLEBAR_MODES = ['inherit', 'sliding'];
const MAXIMIZED_TITLEBAR_LABELS = [
    _('Follow normal behavior'), _('Slide in on hover'),
];
const MAXIMIZED_TITLEBAR_DESCRIPTIONS = [
    _('Keep the normal titlebar behavior when maximized or tiled'),
    _('Overlay a hidden titlebar that slides in at the top edge on hover'),
];

function buildMaximizedTitlebarRow({settings, group, cleanup}) {
    const row = new Adw.ComboRow({
        title: _('Always and compact titlebars when maximized or tiled'),
        model: Gtk.StringList.new(MAXIMIZED_TITLEBAR_LABELS),
    });
    row.set_name('ssd-prefs-maximized-titlebar-mode');
    let syncing = false;
    const apply = () => {
        syncing = true;
        const index = MAXIMIZED_TITLEBAR_MODES.indexOf(
            settings.get_string('maximized-titlebar-mode'));
        const selected = index >= 0 ? index : 0;
        row.selected = selected;
        row.subtitle = MAXIMIZED_TITLEBAR_DESCRIPTIONS[selected];
        syncing = false;
    };
    row.connect('notify::selected', () => {
        if (syncing)
            return;
        settings.set_string('maximized-titlebar-mode',
            MAXIMIZED_TITLEBAR_MODES[row.selected] ?? 'inherit');
    });
    const changedId = settings.connect(
        'changed::maximized-titlebar-mode', apply);
    cleanup.push(() => settings.disconnect(changedId));
    apply();
    group.add(row);
    return row;
}

function buildCornerShapeRow({settings, group, cleanup}) {
    const row = new Adw.ComboRow({
        title: _('Corner shape'),
        model: Gtk.StringList.new([
            _('Round'), _('Squircle'), _('Continuous'),
        ]),
    });
    row.set_name('ssd-prefs-corner-shape');
    let syncing = false;
    const apply = () => {
        syncing = true;
        const index = CORNER_SHAPE_CHOICES.indexOf(
            settings.get_string('corner-shape'));
        const selected = index >= 0 ? index : 0;
        row.selected = selected;
        row.subtitle = CORNER_SHAPE_DESCRIPTIONS[
            CORNER_SHAPE_CHOICES[selected]];
        syncing = false;
    };
    row.connect('notify::selected', () => {
        if (syncing)
            return;
        settings.set_string('corner-shape',
            CORNER_SHAPE_CHOICES[row.selected] ?? 'round');
    });
    const changedId = settings.connect('changed::corner-shape', apply);
    cleanup.push(() => settings.disconnect(changedId));
    apply();
    group.add(row);
    return row;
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
    const statusRow = new Adw.ActionRow({
        title: _('Window Tweaks is inactive'),
        subtitle: _('Enable the extension, then reopen the application.'),
    });
    statusRow.set_name('ssd-prefs-shell-status');
    const checkAgainButton = new Gtk.Button({
        label: _('Check again'),
        valign: Gtk.Align.CENTER,
    });
    checkAgainButton.set_name('ssd-prefs-shell-check');
    const updateStatus = () => {
        const ready = shellReadyAt(readyFile());
        statusRow.visible = !ready;
        statusGroup.visible = !ready;
    };
    checkAgainButton.connect('clicked', updateStatus);
    statusRow.add_suffix(checkAgainButton);
    statusGroup.add(statusRow);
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
            cornerStyle: settings.get_string('corner-shape'),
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
        cornerStyle: settings.get_string('corner-shape'),
    });
    for (const key of ['titlebar-height', 'corner-radius', 'corner-shape']) {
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
    buildCornerShapeRow({settings, group: sizeGroup, cleanup});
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

    const autoHideRow = new Adw.SwitchRow({
        title: _('Auto-hide transparent titlebar'),
        subtitle: _('Hides it until the pointer reaches the top edge; ' +
            'off keeps it visible over the content'),
    });
    autoHideRow.set_name('ssd-prefs-hover-transparent-auto-hide');
    settings.bind('hover-transparent-auto-hide', autoHideRow, 'active',
        Gio.SettingsBindFlags.DEFAULT);
    titlebarGroup.add(autoHideRow);
    buildMaximizedTitlebarRow({settings, group: titlebarGroup, cleanup});

    const colorsRow = new Adw.SwitchRow({
        title: _('Match window colours'),
        subtitle: _('Tints the titlebar from the window\'s top edge. ' +
            'Images and video use the sampled overall colour; translucent ' +
            'content follows its sampled shade.'),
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

    const x11Group = new Adw.PreferencesGroup({
        title: _('X11 and XWayland'),
        description: _('Applies the Shell frame to eligible X11 windows. ' +
            'Turning this off restores Mutter\'s decorations and avoids ' +
            'starting the helper that connects to Xwayland.'),
    });
    const x11Row = new Adw.SwitchRow({
        title: _('Decorate X11 windows'),
        subtitle: _('Takes over Mutter\'s frame for eligible X11 windows'),
    });
    x11Row.set_name('ssd-prefs-x11-decorations');
    settings.bind('x11-decorations', x11Row, 'active',
        Gio.SettingsBindFlags.DEFAULT);
    x11Group.add(x11Row);
    windowPage.add(x11Group);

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
            cornerStyle: settings.get_string('corner-shape'),
        });
    };
    for (const key of ['round-csd-windows', 'csd-theme-shadow',
        'corner-radius', 'csd-corner-radius', 'corner-shape']) {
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

    const builtinGroup = new Adw.PreferencesGroup({
        title: _('Built-in rules'),
        description: _('Recognizes running applications by the libraries ' +
            'mapped in their process.'),
    });
    const steamRow = new Adw.SwitchRow({
        title: _('Steam games'),
        subtitle: _('Transparent titlebar that stays visible over the game'),
    });
    steamRow.set_name('ssd-prefs-steam-games');
    settings.bind('steam-games', steamRow, 'active',
        Gio.SettingsBindFlags.DEFAULT);
    builtinGroup.add(steamRow);
    rulesPage.add(builtinGroup);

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
