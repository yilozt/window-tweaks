// Chrome-mode registry and mode-id source of truth.
//
// Modes register by class and are looked up by their static id. The registry
// lives beside the implementations instead of in core/, so core geometry
// stays independent from concrete modes.

import {AlwaysMode} from './always.js';
import {BorderMode} from './border.js';
import {SlidingMode} from './sliding.js';
import {CapsuleMode} from './capsule.js';
import {HoverTransparentMode} from './hoverTransparent.js';
import {CompactOverlayMode} from './compactOverlay.js';
import {normalizeMaximizedTitlebarMode, resolveTitlebarBehaviors}
    from '../core/mode.js';

const modes = new Map();

export function registerMode(ctor) {
    if (!ctor || typeof ctor.id !== 'string' || !ctor.id)
        throw new TypeError('registerMode requires a mode class with an id');
    modes.set(ctor.id, ctor);
    return ctor;
}

export function getMode(id) {
    return modes.get(id) ?? modes.get('always');
}

export function hasMode(id) {
    return modes.has(id);
}

export function normalizeChromeMode(mode) {
    return modes.has(mode) ? mode : 'always';
}

export function modePolicyFor(mode) {
    return getMode(mode).policy;
}

export function modeTitlebarBehaviorsFor(mode, maximizedTitlebarMode = 'inherit') {
    return resolveTitlebarBehaviors(modePolicyFor(mode), maximizedTitlebarMode);
}

export {normalizeMaximizedTitlebarMode};

registerMode(AlwaysMode);
registerMode(BorderMode);
registerMode(SlidingMode);
registerMode(CapsuleMode);
registerMode(HoverTransparentMode);
registerMode(CompactOverlayMode);

export const CHROME_MODES = Object.freeze([...modes.keys()]);
