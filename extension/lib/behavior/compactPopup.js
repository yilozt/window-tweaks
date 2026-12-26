// Compact titlebar window-actions popup.
//
// Anchored under the border mode's three-dot handle, a small floating panel
// offers split-left, split-right, minimize, maximize/restore, fullscreen and
// close. The popup owns its modal grab, outside-click/Escape handling, keyboard
// navigation, anchor clamping and the theme class (light/dark/high-contrast).
// Window actions stay in Frame through explicit callbacks; this module only
// presents the controls and reports the chosen action.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {boxLayout} from '../compat/layout.js';
import {
    connectThemeSignals,
    disconnectThemeSignals,
} from '../compat/theme.js';
import {debugLog} from '../infra/log.js';

const ICON_SIZE = 16;
const ARROW_WIDTH = 14;
const ARROW_HEIGHT = 7;
// The arrow's base overlaps the panel edge so the fill covers the border.
const ARROW_OVERLAP = 2;
const ARROW_GAP = 1;
const SCREEN_MARGIN = 8;
const ANIMATION_MS = 120;

const ICON_DIR = (() => {
    try {
        const file = GLib.filename_from_uri(import.meta.url)[0];
        return file
            ? GLib.build_filenamev([GLib.path_get_dirname(file), '..', '..',
                'icons', 'hicolor', 'scalable', 'actions'])
            : null;
    } catch (_e) {
        return null;
    }
})();

const ICON_FILES = Object.freeze({
    left: 'window-tweaks-split-left-symbolic.svg',
    right: 'window-tweaks-split-right-symbolic.svg',
    minimize: 'window-tweaks-minimize-symbolic.svg',
    maximize: 'window-tweaks-maximize-symbolic.svg',
    restore: 'window-tweaks-restore-symbolic.svg',
    fullscreen: 'window-tweaks-fullscreen-symbolic.svg',
    exitFullscreen: 'window-tweaks-exit-fullscreen-symbolic.svg',
    close: 'window-tweaks-close-symbolic.svg',
});

const giconCache = new Map();

/** Bundled symbolic icons keep the popup identical across icon themes. */
function popupGicon(key) {
    if (giconCache.has(key))
        return giconCache.get(key);
    let gicon = null;
    const name = ICON_FILES[key];
    if (ICON_DIR && name) {
        try {
            gicon = new Gio.FileIcon({
                file: Gio.File.new_for_path(
                    GLib.build_filenamev([ICON_DIR, name])),
            });
        } catch (_e) {
            gicon = null;
        }
    }
    giconCache.set(key, gicon);
    return gicon;
}

function currentThemeMode() {
    const settings = St.Settings.get();
    const scheme = St.SystemColorScheme;
    const dark = scheme
        ? settings.colorScheme === scheme.PREFER_DARK
        : true;
    return settings.highContrast ? 'hc' : (dark ? 'dark' : 'light');
}

export class CompactPopup {
    /**
     * @param {object} options
     * @param {Meta.Window} options.win
     * @param {() => {x:number,y:number,width:number,height:number}} options.getAnchor
     * @param {(rect: object) => ?{x:number,y:number,width:number,height:number}} options.getWorkArea
     * @param {() => object} options.getCapabilities
     * @param {() => object} options.getState
     * @param {(side: string) => void} options.onTile
     * @param {() => void} options.onMinimize
     * @param {() => void} options.onMaximize
     * @param {() => void} options.onToggleFullscreen
     * @param {() => void} options.onClose
     * @param {() => boolean} options.animationsEnabled
     * @param {() => boolean} options.isDestroyed
     */
    constructor(options = {}) {
        this._win = options.win ?? null;
        this._getAnchor = options.getAnchor ?? null;
        this._getWorkArea = options.getWorkArea ?? null;
        this._getCapabilities = options.getCapabilities ?? (() => ({}));
        this._getState = options.getState ?? (() => ({}));
        this._onTile = options.onTile ?? null;
        this._onMinimize = options.onMinimize ?? null;
        this._onMaximize = options.onMaximize ?? null;
        this._onToggleFullscreen = options.onToggleFullscreen ?? null;
        this._onClose = options.onClose ?? null;
        this._animationsEnabled =
            options.animationsEnabled ?? (() => true);
        this._isDestroyed = options.isDestroyed ?? (() => false);

        this._actor = null;
        this._panel = null;
        this._arrow = null;
        this._separators = [];
        this._buttons = new Map();
        this._actions = new Map();
        this._buttonOrder = [];
        this._open = false;
        this._above = false;
        this._keyIndex = -1;
        this._grab = null;
        this._themeRecords = [];
        this._themeMode = null;
    }

    /** Whether the popup is currently shown and holds the modal grab. */
    get isOpen() {
        return this._open;
    }

    /** The popup's root actor once built; for test/debug inspection. */
    get actor() {
        return this._actor;
    }

    open() {
        if (this._open || this._isDestroyed())
            return false;
        if (!this._build())
            return false;
        this._applyTheme();
        if (!this._syncButtons())
            return false;
        this._keyIndex = -1;
        this._updateKeyboardFocus();

        const root = this._actor;
        this._open = true;
        root.visible = true;
        root.opacity = 0;
        root.scale_x = 1;
        root.scale_y = 1;

        this._panel.ensure_style();
        const [, panelW] = this._panel.get_preferred_width(-1);
        const [, panelH] = this._panel.get_preferred_height(panelW);
        if (!(panelW > 0) || !(panelH > 0)) {
            this._abortOpen();
            return false;
        }
        if (!this._position(panelW, panelH)) {
            this._abortOpen();
            return false;
        }

        let grab = null;
        try {
            grab = Main.pushModal(root, {
                actionMode: Shell.ActionMode.POPUP,
            });
        } catch (e) {
            debugLog(`[window-tweaks] compact popup grab failed: ${e}`);
        }
        if (!grab) {
            this._abortOpen();
            return false;
        }
        this._grab = grab;

        if (this._animationsEnabled()) {
            root.set_pivot_point(this._arrowPivotX, this._above ? 1 : 0);
            root.scale_x = 0.96;
            root.scale_y = 0.96;
            root.ease({
                opacity: 255,
                scale_x: 1,
                scale_y: 1,
                duration: ANIMATION_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            root.opacity = 255;
        }

        const rect = this._positionedRect;
        debugLog(`[window-tweaks] compact popup ` +
            `${this._win?.get_id?.() ?? 0} open ` +
            `${rect.x},${rect.y} ${rect.width}x${rect.height} ` +
            `above=${this._above}`);
        return true;
    }

    close() {
        if (!this._open)
            return;
        this._open = false;
        this._keyIndex = -1;
        this._updateKeyboardFocus();
        const grab = this._grab;
        this._grab = null;
        if (grab) {
            try {
                Main.popModal(grab);
            } catch (_e) {
                // The Shell already released the modal grab.
            }
        }
        if (this._actor) {
            this._actor.remove_all_transitions();
            this._actor.opacity = 0;
            this._actor.scale_x = 1;
            this._actor.scale_y = 1;
            this._actor.hide();
        }
        debugLog(`[window-tweaks] compact popup ` +
            `${this._win?.get_id?.() ?? 0} close`);
    }

    destroy() {
        this.close();
        disconnectThemeSignals(this._themeRecords);
        this._themeRecords = [];
        if (this._actor) {
            this._actor.destroy();
            this._actor = null;
        }
        this._panel = null;
        this._arrow = null;
        this._separators = [];
        this._buttons.clear();
        this._actions.clear();
        this._buttonOrder = [];
        this._win = null;
        this._getAnchor = null;
        this._getWorkArea = null;
        this._getCapabilities = null;
        this._getState = null;
        this._onTile = null;
        this._onMinimize = null;
        this._onMaximize = null;
        this._onToggleFullscreen = null;
        this._onClose = null;
        this._animationsEnabled = null;
        this._isDestroyed = null;
    }

    _abortOpen() {
        this._open = false;
        if (this._actor) {
            this._actor.hide();
            this._actor.opacity = 0;
        }
    }

    /* actor construction */

    _build() {
        if (this._actor)
            return true;
        const panel = new St.BoxLayout(boxLayout({
            style_class: 'ssd-compact-popup',
            reactive: true,
            x_expand: false,
            y_expand: false,
        }));
        const arrow = new St.DrawingArea({
            style_class: 'ssd-compact-popup-arrow',
            width: ARROW_WIDTH,
            height: ARROW_HEIGHT,
            reactive: false,
        });
        const root = new St.Widget({
            style_class: 'ssd-compact-popup-root',
            reactive: true,
            visible: false,
            width: 1,
            height: 1,
            layout_manager: new Clutter.FixedLayout(),
        });
        arrow.connect('repaint', area => this._drawArrow(area));
        root.add_child(panel);
        root.add_child(arrow);
        root.connect('captured-event', (_actor, event) =>
            this._onCapturedEvent(event));
        Main.uiGroup.add_child(root);

        this._actor = root;
        this._panel = panel;
        this._arrow = arrow;

        const addButton = (key, {iconKey, accessible = '',
            action = null}) => {
            const icon = new St.Icon({
                gicon: popupGicon(iconKey),
                icon_size: ICON_SIZE,
                style_class: 'ssd-compact-popup-icon',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const button = new St.Button({
                style_class: 'ssd-compact-popup-button',
                reactive: true,
                track_hover: true,
                can_focus: false,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                accessible_name: accessible,
                child: icon,
            });
            button.connect('clicked', () => this._activate(action));
            panel.add_child(button);
            this._buttons.set(key, {button, icon});
            this._actions.set(button, action);
            this._buttonOrder.push(button);
        };

        const addSeparator = () => {
            const sep = new St.Widget({
                style_class: 'ssd-compact-popup-sep',
                reactive: false,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            panel.add_child(sep);
            this._separators.push(sep);
        };

        addButton('left', {
            iconKey: 'left',
            accessible: 'Tile left',
            action: 'left',
        });
        addButton('right', {
            iconKey: 'right',
            accessible: 'Tile right',
            action: 'right',
        });
        addSeparator();
        addButton('minimize', {
            iconKey: 'minimize',
            accessible: 'Minimize',
            action: 'minimize',
        });
        addButton('maximize', {
            iconKey: 'maximize',
            accessible: 'Maximize',
            action: 'maximize',
        });
        addButton('fullscreen', {
            iconKey: 'fullscreen',
            accessible: 'Fullscreen',
            action: 'fullscreen',
        });
        addSeparator();
        addButton('close', {
            iconKey: 'close',
            accessible: 'Close',
            action: 'close',
        });

        this._applyTheme();
        this._themeRecords = connectThemeSignals(St.Settings.get(),
            () => this._onThemeChanged());
        return true;
    }

    /* theme */

    _applyTheme() {
        if (!this._actor)
            return;
        const mode = currentThemeMode();
        if (mode !== this._themeMode) {
            this._themeMode = mode;
            for (const name of ['ssd-frame-light', 'ssd-frame-dark',
                'ssd-frame-hc'])
                this._actor.remove_style_class_name(name);
            this._actor.add_style_class_name(`ssd-frame-${mode}`);
        }
        this._arrow?.queue_repaint();
    }

    _onThemeChanged() {
        if (!this._actor)
            return;
        this._applyTheme();
        if (this._open)
            this._relayout();
    }

    _drawArrow(area) {
        const [width, height] = area.get_surface_size();
        const cr = area.get_context();
        const color = area.get_theme_node().get_foreground_color();
        cr.setSourceColor(color);
        if (this._above) {
            cr.moveTo(0, 0);
            cr.lineTo(width / 2, height);
            cr.lineTo(width, 0);
        } else {
            cr.moveTo(0, height);
            cr.lineTo(width / 2, 0);
            cr.lineTo(width, height);
        }
        cr.closePath();
        cr.fill();
        cr.$dispose();
    }

    /* button state */

    _syncButtons() {
        const caps = this._getCapabilities() ?? {};
        const state = this._getState() ?? {};
        const show = {
            left: Boolean(caps.tileLeft),
            right: Boolean(caps.tileRight),
            minimize: Boolean(caps.minimize),
            maximize: Boolean(caps.maximize),
            fullscreen: Boolean(caps.fullscreen),
            close: caps.close !== false,
        };
        const setVisible = (key, visible) => {
            const entry = this._buttons.get(key);
            if (entry)
                entry.button.visible = visible;
        };
        setVisible('left', show.left);
        setVisible('right', show.right);
        setVisible('minimize', show.minimize);
        setVisible('maximize', show.maximize);
        setVisible('fullscreen', show.fullscreen);
        setVisible('close', show.close);
        const splitVisible = show.left || show.right;
        const middleVisible = show.minimize || show.maximize || show.fullscreen;
        this._separators[0].visible = splitVisible && middleVisible;
        this._separators[1].visible =
            show.close && (splitVisible || middleVisible);

        const max = this._buttons.get('maximize');
        if (max) {
            const maximized = Boolean(state.maximized);
            max.icon.gicon = popupGicon(maximized
                ? 'restore' : 'maximize');
            max.button.accessible_name = maximized ? 'Restore' : 'Maximize';
        }
        const full = this._buttons.get('fullscreen');
        if (full) {
            const fullscreen = Boolean(state.fullscreen);
            full.icon.gicon = popupGicon(fullscreen
                ? 'exitFullscreen' : 'fullscreen');
            full.button.accessible_name =
                fullscreen ? 'Exit fullscreen' : 'Fullscreen';
        }
        const half = state.halfAnchor ?? null;
        for (const side of ['left', 'right']) {
            const entry = this._buttons.get(side);
            if (!entry)
                continue;
            const active = half === side;
            if (active)
                entry.button.add_style_class_name(
                    'ssd-compact-popup-button-active');
            else
                entry.button.remove_style_class_name(
                    'ssd-compact-popup-button-active');
            entry.button.accessible_name = active
                ? `Untile ${side}` : `Tile ${side}`;
        }
        return Object.values(show).some(Boolean);
    }

    _visibleButtons() {
        return this._buttonOrder.filter(button => button.visible);
    }

    _updateKeyboardFocus() {
        for (const entry of this._buttons.values()) {
            if (entry.button.has_style_class_name(
                'ssd-compact-popup-button-keyboard'))
                entry.button.remove_style_class_name(
                    'ssd-compact-popup-button-keyboard');
        }
        if (!this._open || this._keyIndex < 0)
            return;
        const buttons = this._visibleButtons();
        const button = buttons[this._keyIndex % buttons.length];
        button?.add_style_class_name('ssd-compact-popup-button-keyboard');
    }

    /* positioning */

    _position(panelW, panelH) {
        const anchor = this._getAnchor?.();
        if (!anchor)
            return false;
        const stageW = global.stage.width;
        const stageH = global.stage.height;
        let area = null;
        try {
            area = this._getWorkArea?.(anchor) ?? null;
        } catch (_e) {
            area = null;
        }
        if (!area) {
            area = {x: 0, y: 0,
                width: Number.isFinite(stageW) ? stageW : panelW,
                height: Number.isFinite(stageH) ? stageH : panelH};
        }
        const areaX = Number.isFinite(area.x) ? area.x : 0;
        const areaY = Number.isFinite(area.y) ? area.y : 0;
        const areaW = Number.isFinite(area.width) ? area.width : panelW;
        const areaH = Number.isFinite(area.height) ? area.height : panelH;
        const margin = SCREEN_MARGIN;
        const centerX = anchor.x + anchor.width / 2;
        const rootH = panelH + ARROW_HEIGHT - ARROW_OVERLAP;
        const panelY = ARROW_HEIGHT - ARROW_OVERLAP;
        const below = Math.round(anchor.y + anchor.height + ARROW_GAP);
        const above = Math.round(anchor.y - rootH - ARROW_GAP);
        const fitsBelow = below + rootH <= areaY + areaH - margin;
        const fitsAbove = above >= areaY + margin;
        const useAbove = !fitsBelow && fitsAbove;
        let top = useAbove ? above : below;
        if (!useAbove)
            top = Math.min(top,
                Math.max(areaY + margin, areaY + areaH - rootH - margin));
        top = Math.max(areaY + margin, top);
        let left = Math.round(centerX - panelW / 2);
        left = Math.min(Math.max(left, areaX + margin),
            Math.max(areaX + margin, areaX + areaW - panelW - margin));

        this._above = useAbove;
        const arrowCenter = Math.min(
            Math.max(Math.round(centerX - left), 16),
            Math.max(16, panelW - 16));
        const arrowY = useAbove ? panelH - ARROW_OVERLAP : 0;
        const root = this._actor;
        root.set_size(panelW, rootH);
        root.set_position(left, top);
        this._panel.set_position(0, useAbove ? 0 : panelY);
        this._panel.set_size(panelW, panelH);
        this._arrow.set_position(arrowCenter - ARROW_WIDTH / 2, arrowY);
        this._arrow.set_size(ARROW_WIDTH, ARROW_HEIGHT);
        this._arrowPivotX = arrowCenter / panelW;
        this._positionedRect = {x: left, y: top,
            width: panelW, height: rootH};
        this._arrow.queue_repaint();
        return true;
    }

    _relayout() {
        if (!this._open || !this._panel)
            return;
        this._panel.ensure_style();
        const [, panelW] = this._panel.get_preferred_width(-1);
        const [, panelH] = this._panel.get_preferred_height(panelW);
        if (panelW > 0 && panelH > 0)
            this._position(panelW, panelH);
    }

    /* input and actions */

    _onCapturedEvent(event) {
        if (!this._open)
            return Clutter.EVENT_PROPAGATE;
        const type = event.type();
        if (type === Clutter.EventType.KEY_PRESS)
            return this._onKeyPress(event);
        if (type === Clutter.EventType.BUTTON_PRESS ||
            type === Clutter.EventType.TOUCH_BEGIN) {
            let target = null;
            try {
                target = global.stage.get_event_actor(event);
            } catch (_e) {
                target = event.get_source?.() ?? null;
            }
            if (!target || !this._actor.contains(target)) {
                this.close();
                return Clutter.EVENT_STOP;
            }
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _onKeyPress(event) {
        const symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_Escape) {
            this.close();
            return Clutter.EVENT_STOP;
        }
        const buttons = this._visibleButtons();
        if (!buttons.length)
            return Clutter.EVENT_PROPAGATE;
        if (symbol === Clutter.KEY_Left || symbol === Clutter.KEY_Up ||
            symbol === Clutter.KEY_Right || symbol === Clutter.KEY_Down ||
            symbol === Clutter.KEY_Home || symbol === Clutter.KEY_End) {
            const backwards = symbol === Clutter.KEY_Left ||
                symbol === Clutter.KEY_Up;
            if (symbol === Clutter.KEY_Home) {
                this._keyIndex = 0;
            } else if (symbol === Clutter.KEY_End) {
                this._keyIndex = buttons.length - 1;
            } else if (this._keyIndex < 0) {
                this._keyIndex = backwards ? buttons.length - 1 : 0;
            } else {
                const step = backwards ? -1 : 1;
                this._keyIndex =
                    (this._keyIndex + step + buttons.length) % buttons.length;
            }
            this._updateKeyboardFocus();
            return Clutter.EVENT_STOP;
        }
        if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter ||
            symbol === Clutter.KEY_space) {
            if (this._keyIndex >= 0) {
                const button = buttons[this._keyIndex % buttons.length];
                const action = this._actions.get(button);
                if (action)
                    this._activate(action);
            }
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _activate(action) {
        if (!this._open || !action)
            return;
        this.close();
        debugLog(`[window-tweaks] compact popup ` +
            `${this._win?.get_id?.() ?? 0} action ${action}`);
        let callback = null;
        switch (action) {
        case 'left':
        case 'right':
            callback = () => this._onTile?.(action);
            break;
        case 'minimize':
            callback = () => this._onMinimize?.();
            break;
        case 'maximize':
            callback = () => this._onMaximize?.();
            break;
        case 'fullscreen':
            callback = () => this._onToggleFullscreen?.();
            break;
        case 'close':
            callback = () => this._onClose?.();
            break;
        default:
            break;
        }
        if (!callback)
            return;
        try {
            callback();
        } catch (e) {
            debugLog(`[window-tweaks] compact popup action ${action} ` +
                `failed: ${e}`);
        }
    }
}
