// St.BoxLayout compatibility across Shell 46-51.
//
// Runtime: imports runtime.js (CAPS) and Clutter. The property mapping itself
// is pure and lives in layoutPure.js.

import Clutter from 'gi://Clutter';

import {CAPS} from './runtime.js';
import {mapBoxLayoutProps} from './layoutPure.js';

/** BoxLayout props with `orientation` on 48+ and `vertical` on 46-47. */
export function boxLayout(props = {}) {
    return mapBoxLayoutProps(props, CAPS.boxOrientation, Clutter.Orientation);
}
