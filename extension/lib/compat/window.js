// Meta.Window compatibility: maximized state and external constraints.

import GObject from 'gi://GObject';
import Meta from 'gi://Meta';

import {CAPS} from './runtime.js';

function hasConstraintRectSetter() {
    try {
        return typeof Meta.ExternalConstraintInfo?.prototype?.set_rect ===
            'function';
    } catch (_e) {
        return false;
    }
}

// Meta.ExternalConstraint exists on 50, but its info struct only exposes the
// inout MtkRectangle pointer as a read-only boxed copy. The setter arrives in
// 51, so gate the feature on the capability that actually works.
export const supportsExternalConstraint = Boolean(
    CAPS.externalConstraint && hasConstraintRectSetter());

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
 * On 50+ the generated class implements Meta.ExternalConstraint and defines
 * vfunc_constrain. On 46-49 it is a plain GObject.Object with no
 * vfunc_constrain at all, because GJS rejects that vfunc when the interface
 * is not implemented. The callbacks receive the instance as `this`:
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
    if (CAPS.externalConstraint && Meta.ExternalConstraint) {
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

/** Add an external constraint when supported, returning whether it was added. */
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
