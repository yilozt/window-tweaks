// Titlebar actor content and decoration-layout arrangement for one Frame.
//
// The titlebar owns the control/icon/title placement, mode-specific bar
// visibility, titlebar geometry metrics and the title/icon labels. It edits
// the FrameView actor tree through its public fields and asks Frame/Appearance
// to refresh styles or layout caches.

import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {parseDecorationLayout} from '../core/decorations.js';
import {WindowControl} from '../view/windowControl.js';

const TITLEBAR_OVERLAP = 1;

export class FrameTitlebar {
    constructor(frame) {
        this._frame = frame;
        this._connected = false;
    }

    /** Put controls/icon/title on the sides the user's button-layout names. */
    applyControlLayout() {
        const frame = this._frame;
        const view = frame.view;
        if (!view?.titlebar || !view.buttons)
            return;
        const layout = parseDecorationLayout(frame.decorationLayout,
            view.buttons.keys());
        // Detach managed children first so a mode switch can move them
        // between the normal boxes and the split capsule pills.
        for (const button of view.buttons.values()) {
            if (button.get_parent())
                button.get_parent().remove_child(button);
        }
        for (const actor of [view.icon, view.title, view.appLabel,
            view.capsuleText]) {
            if (actor?.get_parent())
                actor.get_parent().remove_child(actor);
        }

        const start = [];
        const end = [];
        const place = (token, list) => {
            if (token.type === 'control') {
                const button = view.buttons.get(token.name);
                if (button && !start.includes(button) &&
                    !end.includes(button))
                    list.push(button);
            } else if (token.type === 'icon' && view.icon &&
                !start.includes(view.icon) && !end.includes(view.icon)) {
                list.push(view.icon);
            }
        };
        for (const token of layout.start)
            place(token, start);
        for (const token of layout.end)
            place(token, end);
        for (const child of start) {
            view.setDecorationSide(child, 'start');
            view.startBox.add_child(child);
        }
        for (const child of end) {
            view.setDecorationSide(child, 'end');
            view.endBox.add_child(child);
        }

        const arranged = Boolean(
            frame.mode.arrangeControls?.(frame.modeContext));
        if (!arranged)
            view.dragBox.add_child(view.title);

        this.setControlsBox();
        frame.appearance.applyControlStyles();
        this.syncBarContent();
        frame.appearance.invalidateTitlebar();
        frame.layoutPass.invalidate();
    }

    /** Show the titlebar children each chrome mode uses. */
    syncBarContent() {
        const frame = this._frame;
        const view = frame.view;
        if (!view?.titlebar)
            return;
        view.startBox.visible = true;
        view.endBox.visible = true;
        view.dragBox.visible = true;
        if (view.capsuleLayer)
            view.capsuleLayer.visible = false;
        if (view.titlePill)
            view.titlePill.visible = false;
        if (view.controlsPill)
            view.controlsPill.visible = false;
        if (view.capsuleText)
            view.capsuleText.visible = false;
        if (view.appLabel)
            view.appLabel.visible = false;
        if (view.icon)
            view.icon.visible = frame.showIcon;
        view.title.visible = frame.showTitle;
        view.title.x_align = Clutter.ActorAlign.CENTER;
        if (view.appLabel)
            view.appLabel.x_align = Clutter.ActorAlign.START;
        for (const button of view.buttons?.values() ?? [])
            button.visible = true;
        if (view.dragDots)
            view.dragDots.visible = false;
        frame.mode.apply(frame.modeContext);
    }

    /** The side with more buttons is the pill's anchor. */
    setControlsBox() {
        const frame = this._frame;
        const view = frame.view;
        if (!view)
            return;
        const controlsBox = frame.mode.controlsBox?.(frame.modeContext);
        if (controlsBox) {
            view.setControlsClass(controlsBox);
            view.controls = controlsBox;
            return;
        }
        const count = box => (box?.get_children?.() ?? [])
            .filter(child => child instanceof WindowControl).length;
        const startCount = count(view.startBox);
        const endCount = count(view.endBox);
        const primary = endCount > startCount ? view.endBox : view.startBox;
        view.setControlsClass(primary);
        view.controls = primary;
    }

    /** The logical side the controls cluster belongs to. */
    controlsSide() {
        const view = this._frame.view;
        if (!view)
            return 'end';
        const count = box => (box?.get_children?.() ?? [])
            .filter(child => child instanceof WindowControl).length;
        return count(view.startBox) > count(view.endBox) ? 'start' : 'end';
    }

    /**
     * The St theme scale: preferred widths from St are reported in stage
     * pixels with the St theme scale already applied, so divide it out before
     * adding logical CSS padding/spacing, then scale the result back by the
     * same St theme scale so the pill matches the children St lays out.
     */
    themeScale() {
        try {
            const scale = St.ThemeContext.get_for_stage(global.stage)
                .scale_factor;
            return Number.isFinite(scale) && scale > 0 ? scale : 1;
        } catch (_e) {
            return 1;
        }
    }

    /** Extra height the reserved strip overlaps into the client content. */
    overlap() {
        const frame = this._frame;
        if (frame.geometry.compactMode() ||
            frame.geometry.titlebarOverlayActive() || frame.overlay ||
            frame.geometry.currentDecision().tiledTitlebarOverride)
            return 0;
        return TITLEBAR_OVERLAP;
    }

    /** Connect titlebar press handlers once the view tree exists. */
    connectBarHandlers() {
        const frame = this._frame;
        const view = frame.view;
        if (!view)
            return;
        if (this._connected)
            return;
        this._connected = true;
        for (const actor of [view.startBox, view.dragBox,
            view.endBox, view.titlePill,
            view.controlsPill, view.titlebar]) {
            if (actor) {
                actor.connect('button-press-event',
                    (_actor, event) =>
                        frame.dragController.onBarPress(event));
            }
        }
    }

    /** Which window controls the frame offers (dialogs close-only). */
    controlOptions() {
        const frame = this._frame;
        const dialog = Boolean(frame.dialog);
        return {
            minimize: !dialog && frame.win.can_minimize?.() !== false,
            maximize: !dialog && (frame.maximized ||
                frame.win.can_maximize?.() !== false),
            close: frame.win.can_close?.() !== false,
        };
    }

    maximizeIcon() {
        return this._frame.maximized
            ? 'window-restore-symbolic'
            : 'window-maximize-symbolic';
    }

    titleText() {
        const win = this._frame.win;
        return win.get_title() || win.get_wm_class() || '';
    }

    appName() {
        const win = this._frame.win;
        try {
            const app = Shell.WindowTracker.get_default()
                .get_window_app(win);
            const name = app?.get_name?.();
            if (name)
                return name;
        } catch (_e) {
            // no tracker or app not resolved
        }
        return win.get_wm_class?.() ?? '';
    }
}
