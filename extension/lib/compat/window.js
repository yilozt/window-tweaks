// Meta.Window compatibility: client type, maximized state and external
// constraints.
//
// Runtime: imports runtime.js (CAPS) and GObject/Meta. Capability policy:
// the version table selects the expected API family; the runtime typeof probe
// is authoritative for the exact method shape, so a true capability entry can
// never enable a feature whose API is missing in the running Shell.

import GObject from 'gi://GObject';
import Meta from 'gi://Meta';

import {CAPS} from './runtime.js';

function hasConstraintRuntime() {
    try {
        return Boolean(Meta.ExternalConstraint) &&
            typeof Meta.ExternalConstraintInfo?.prototype?.set_rect ===
                'function';
    } catch (_e) {
        return false;
    }
}

// Meta.ExternalConstraint exists on 50, but its info struct only exposes the
// inout MtkRectangle pointer as a read-only boxed copy. The setter arrives in
// 51, so gate the feature on the runtime API that actually works.
export const supportsExternalConstraint = Boolean(
    CAPS.externalConstraint && hasConstraintRuntime());

/** Whether the window is an X11 (Xwayland or nested X11) client. */
export function isX11Window(win) {
    try {
        const x11 = Meta.WindowClientType?.X11;
        return x11 !== undefined && win?.get_client_type?.() === x11;
    } catch (_e) {
        return false;
    }
}

/** Whether a window is maximized on both axes, without throwing on 46-48. */
export function isWindowMaximized(win) {
    if (!win)
        return false;
    if (CAPS.modernMaximized) {
        try {
            return Boolean(win.is_maximized?.());
        } catch (_e) {
            return false;
        }
    }
    try {
        return Boolean(win.maximized_horizontally) &&
            Boolean(win.maximized_vertically);
    } catch (_e) {
        return false;
    }
}


/**
 * Native maximize flags from Meta.Window across Shell 46-51. The properties
 * exist on every supported release; the flag bitmask is only a fallback for
 * proxies that expose it instead.
 */
export function windowMaximizeFlags(win) {
    const flags = {horizontal: false, vertical: false,
        any: false, both: false};
    if (!win)
        return flags;
    try {
        flags.horizontal = Boolean(win.maximized_horizontally);
        flags.vertical = Boolean(win.maximized_vertically);
    } catch (_e) {
        // fall through to the flag accessor
    }
    if (!flags.horizontal && !flags.vertical) {
        try {
            const value = win.get_maximized?.();
            if (value !== undefined && value !== null) {
                const H = Meta.MaximizeFlags?.HORIZONTAL ?? 0;
                const V = Meta.MaximizeFlags?.VERTICAL ?? 0;
                flags.horizontal = Boolean(value & H);
                flags.vertical = Boolean(value & V);
            }
        } catch (_e) {
            // keep the properties' answer
        }
    }
    flags.any = flags.horizontal || flags.vertical;
    flags.both = flags.horizontal && flags.vertical;
    return flags;
}

/** Clear both native maximize axes under the current Shell API family. */
export function clearMaximizeFlags(win) {
    if (!win || !windowMaximizeFlags(win).any)
        return false;
    return unmaximizeWindow(win);
}

/**
 * Maximize a window on both axes. GNOME Shell 46-48 require the flags on
 * Meta.Window.maximize(); 49+ accept no arguments.
 */
export function maximizeWindow(win) {
    if (!win)
        return false;
    try {
        if (CAPS.modernMaximized)
            win.maximize();
        else
            win.maximize(Meta.MaximizeFlags.BOTH);
        return true;
    } catch (_e) {
        return false;
    }
}

/** Unmaximize a window on both axes across the two GI signatures. */
export function unmaximizeWindow(win) {
    if (!win)
        return false;
    try {
        if (CAPS.modernMaximized)
            win.unmaximize();
        else
            win.unmaximize(Meta.MaximizeFlags.BOTH);
        return true;
    } catch (_e) {
        return false;
    }
}

let constraintSerial = 0;

/**
 * Build a GObject class backing an external window constraint.
 *
 * On 51+ (when the runtime setter is present) the generated class implements
 * Meta.ExternalConstraint and defines vfunc_constrain. Otherwise it is a plain
 * GObject.Object with no vfunc_constrain at all, because GJS rejects that vfunc
 * when the interface is not implemented. The callbacks receive the instance
 * as `this`:
 * `init(...args)` runs after construction and `constrain(window, info)` is
 * the interface method.
 */
export function createExternalConstraintClass({
    name = null,
    init = null,
    constrain = null,
} = {}) {
    const typeName = name ??
        `WindowTweaksExternalConstraint${++constraintSerial}`;
    const properties = {GTypeName: typeName};
    if (supportsExternalConstraint) {
        properties.Implements = [Meta.ExternalConstraint];
        return GObject.registerClass(properties, class extends GObject.Object {
            _init(...args) {
                super._init();
                init?.call(this, ...args);
            }

            vfunc_constrain(window, info) {
                return constrain ? constrain.call(this, window, info) : true;
            }
        });
    }
    return GObject.registerClass(properties, class extends GObject.Object {
        _init(...args) {
            super._init();
            init?.call(this, ...args);
        }
    });
}

/**
 * Add an external constraint when supported, returning whether it was added.
 * The capability guard is defensive: callers are assembled only on supported
 * Shells, but a direct call must not fail on a missing window method.
 */
export function addExternalConstraint(win, constraint) {
    if (!supportsExternalConstraint || !win || !constraint)
        return false;
    try {
        if (typeof win.add_external_constraint !== 'function')
            return false;
        win.add_external_constraint(constraint);
        return true;
    } catch (_e) {
        return false;
    }
}

/** Remove an external constraint when supported. */
export function removeExternalConstraint(win, constraint) {
    if (!supportsExternalConstraint || !win || !constraint)
        return false;
    try {
        if (typeof win.remove_external_constraint !== 'function')
            return false;
        win.remove_external_constraint(constraint);
        return true;
    } catch (_e) {
        return false;
    }
}
