// The user's GTK decoration layout.
//
// GTK reads the layout from `org.gnome.desktop.wm.preferences button-layout`
// (the same string GNOME Tweaks edits). It is a start/end pair:
//
//     close,minimize:appmenu
//
// The part before the colon is the start side, the part after it the end side;
// each side keeps its order. Controls are close/minimize/maximize; icon,
// appmenu and menu all name the application icon, which is the only thing the
// Shell frame has in place of a menu button. A side without a control keeps the
// icon on the other side, so the two common arrangements are:
//
//     icon, title, controls      (controls on the end side)
//     controls, title, icon      (controls on the start side)
//
// Unknown tokens are ignored; an empty layout falls back to the libadwaita
// default. This module is pure so check-style.gjs can pin it.

const CONTROL_TOKENS = new Set(['close', 'minimize', 'maximize']);
const ICON_TOKENS = new Set(['icon', 'appmenu', 'menu']);

export const DEFAULT_DECORATION_LAYOUT = 'icon:minimize,maximize,close';

function parseSide(text) {
    const tokens = [];
    for (const raw of String(text ?? '').split(',')) {
        const name = raw.trim().toLowerCase();
        if (CONTROL_TOKENS.has(name))
            tokens.push({type: 'control', name});
        else if (ICON_TOKENS.has(name))
            tokens.push({type: 'icon', name: 'icon'});
    }
    return tokens;
}

/**
 * @param {string} value the `button-layout` setting
 * @param {Set<string>|string[]} [available] controls the window offers; a
 *   minimize token for a window that cannot minimize is dropped
 * @returns {{start: {type: string, name?: string}[],
 *   end: {type: string, name?: string}[],
 *   hasIcon: boolean, controlsSide: 'start'|'end'|null}}
 */
export function parseDecorationLayout(value, available = null) {
    const usable = available
        ? new Set(available)
        : new Set(CONTROL_TOKENS);
    const text = typeof value === 'string' ? value.trim() : '';
    const defaulted = text === '';
    const layout = defaulted ? DEFAULT_DECORATION_LAYOUT : text;
    const colon = layout.indexOf(':');
    const startText = colon < 0 ? '' : layout.slice(0, colon);
    const endText = colon < 0 ? layout : layout.slice(colon + 1);

    const filter = tokens => tokens.filter(token =>
        token.type !== 'control' || usable.has(token.name));
    const start = filter(parseSide(startText));
    const end = filter(parseSide(endText));
    const tokens = [...start, ...end];
    const hasControl = tokens.some(token => token.type === 'control');
    const hasIcon = tokens.some(token => token.type === 'icon');

    if (!hasControl) {
        // No usable control: keep the window closable with the frame's own
        // order instead of drawing a titlebar without any button.
        const fallback = ['minimize', 'maximize', 'close']
            .filter(name => usable.has(name))
            .map(name => ({type: 'control', name}));
        return {
            start: [{type: 'icon', name: 'icon'}],
            end: fallback,
            hasIcon: true,
            controlsSide: fallback.length ? 'end' : null,
        };
    }

    const startControls = start.filter(token => token.type === 'control');
    const endControls = end.filter(token => token.type === 'control');
    let controlsSide = null;
    if (startControls.length || endControls.length) {
        controlsSide = startControls.length >= endControls.length
            ? 'start' : 'end';
    }

    if (!hasIcon) {
        // The icon sits at the outer end of the side without the controls, so
        // a control-first layout reads as buttons, title, icon.
        if (controlsSide === 'start') {
            end.push({type: 'icon', name: 'icon'});
        } else {
            start.unshift({type: 'icon', name: 'icon'});
        }
    }

    return {start, end, hasIcon: true, controlsSide};
}

/** The layout string without the colon, for logs and tests. */
export function formatDecorationLayout(layout) {
    const side = tokens => tokens.map(token =>
        token.type === 'control' ? token.name : 'icon').join(',');
    return `${side(layout.start)}:${side(layout.end)}`;
}
