// Static chrome-mode registry.
//
// Modes are registered by class and looked up by their static id. Unknown or
// absent ids fall back to the always mode, matching the settings normalizer in
// core/geometry.js. Registration is eager for the built-in default so a caller
// can use getMode() without importing every mode file first.

import {AlwaysMode} from '../modes/always.js';
import {BorderMode} from '../modes/border.js';
import {SlidingMode} from '../modes/sliding.js';
import {CapsuleMode} from '../modes/capsule.js';
import {HoverTransparentMode} from '../modes/hoverTransparent.js';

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

registerMode(AlwaysMode);
registerMode(BorderMode);
registerMode(SlidingMode);
registerMode(CapsuleMode);
registerMode(HoverTransparentMode);
