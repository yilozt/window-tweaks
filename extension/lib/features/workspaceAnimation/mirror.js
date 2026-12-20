// Mirror the window decorations into the Shell's workspace-switch animation.
//
// The workspace slide clones each Meta.WindowActor into a WorkspaceGroup and
// never looks at the separate frame/chrome actors in window_group: the window
// would slide alone with its titlebar, border and shadow left behind. For
// every window clone, create a temporary decoration-only CloneSourceGroup
// (frame/titlebar + chrome shadow/outline, or a CSD window's chrome actor),
// add one clone of that group beside the window clone, and destroy the group
// when the Shell tears its animation group down at the end of the switch.

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {CloneSourceGroup} from '../../chrome/cloneSource.js';

const ANIMATION_CLASS = 'workspace-animation';

function hasStyleClass(actor, name) {
    const classes = actor?.get_style_class_name?.();
    return typeof classes === 'string' && classes.split(/\s+/).includes(name);
}

export class WorkspaceAnimationMirror {
    constructor(frameForActor) {
        this._frameForActor = frameForActor;
        this._signals = [];
        this._groups = new Map();
        this._destroyed = false;
    }

    enable() {
        if (this._destroyed)
            return;
        this._signals.push([Main.uiGroup, Main.uiGroup.connect('child-added',
            (_group, child) => this._onChildAdded(child))]);
        for (const child of Main.uiGroup.get_children())
            this._onChildAdded(child);
    }

    destroy() {
        this._destroyed = true;
        for (const [obj, id] of this._signals) {
            try {
                obj.disconnect(id);
            } catch (_e) {
                // already gone
            }
        }
        this._signals = [];
        for (const [actor, record] of this._groups)
            this._disconnectRecord(actor, record);
        this._groups.clear();
    }

    _disconnectRecord(actor, record, disconnectDestroy = true) {
        for (const group of record.groups) {
            try {
                group.destroy();
            } catch (_e) {
                // already gone
            }
        }
        record.groups = [];
        if (record.restackedId) {
            try {
                global.display.disconnect(record.restackedId);
            } catch (_e) {
                // already gone
            }
            record.restackedId = 0;
        }
        if (disconnectDestroy && record.destroyId) {
            try {
                actor.disconnect(record.destroyId);
            } catch (_e) {
                // already gone
            }
            record.destroyId = 0;
        }
    }

    _onChildAdded(actor) {
        if (this._destroyed || !actor || this._groups.has(actor) ||
            !hasStyleClass(actor, ANIMATION_CLASS))
            return;
        const {entries, groups} = this._decorate(actor);
        if (entries.length === 0)
            return;
        const record = {entries, groups, restackedId: 0, destroyId: 0};
        // WorkspaceGroup connected its own `restacked` handler when the group
        // was built, before this clone tree joined the UI group. Connecting
        // here therefore runs after the Shell re-sorted the window clones.
        record.restackedId = global.display.connect('restacked',
            () => this._restack(record));
        record.destroyId = actor.connect('destroy', () => {
            this._disconnectRecord(actor, record, false);
            record.destroyId = 0;
            this._groups.delete(actor);
        });
        this._groups.set(actor, record);
    }

    _collect(actor, out) {
        for (const child of actor.get_children()) {
            if (child instanceof Clutter.Clone) {
                const source = child.source ??
                    child.get_source?.() ?? null;
                const frame = source?.meta_window
                    ? this._frameForActor?.(source) : null;
                if (frame?.animationLayers)
                    out.push({parent: actor, windowClone: child, source,
                        frame});
            }
            if (child.get_children().length > 0)
                this._collect(child, out);
        }
    }

    _decorate(group) {
        const collected = [];
        this._collect(group, collected);
        const entries = [];
        const groups = [];
        for (const item of collected) {
            const {parent, windowClone, source, frame} = item;
            const layers = () => frame.animationLayers?.() ?? [];
            if (layers().length === 0)
                continue;
            const cloneGroup = new CloneSourceGroup(source, {
                name: 'ssd-frame-animation-source',
                includeContent: false,
                win: source.meta_window ?? null,
                frame: frame._destroyed ? null : frame,
                layers,
            });
            cloneGroup.sync();
            const decoClone = new Clutter.Clone({
                source: cloneGroup.group,
                x: windowClone.x,
                y: windowClone.y,
                reactive: false,
            });
            windowClone.bind_property('visible', decoClone, 'visible',
                GObject.BindingFlags.SYNC_CREATE);
            parent.add_child(decoClone);
            parent.set_child_above_sibling(decoClone, windowClone);
            windowClone.connect('destroy', () => {
                try {
                    if (!decoClone.is_destroyed?.())
                        decoClone.destroy();
                } catch (_e) {
                    // the animation group is already gone
                }
            });
            entries.push({parent, windowClone, decoClone});
            groups.push(cloneGroup);
        }
        return {entries, groups};
    }

    _restack(record) {
        if (this._destroyed)
            return;
        const parents = new Map();
        for (const entry of record.entries) {
            if (!entry.windowClone || entry.windowClone.is_destroyed?.())
                continue;
            const parent = entry.windowClone.get_parent();
            if (!parent)
                continue;
            if (!parents.has(parent))
                parents.set(parent, []);
            parents.get(parent).push(entry);
        }
        for (const [parent, entries] of parents) {
            const order = new Map();
            parent.get_children().forEach((child, index) =>
                order.set(child, index));
            entries.sort((a, b) =>
                (order.get(a.windowClone) ?? 0) -
                (order.get(b.windowClone) ?? 0));
            for (const entry of entries) {
                try {
                    if (entry.decoClone &&
                        !entry.decoClone.is_destroyed?.() &&
                        entry.decoClone.get_parent() === parent) {
                        parent.set_child_above_sibling(entry.decoClone,
                            entry.windowClone);
                    }
                } catch (_e) {
                    // The animation group is being torn down.
                }
            }
        }
    }
}
