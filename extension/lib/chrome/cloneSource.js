// A temporary composite clone source for a decorated window.
//
// The Shell clones only Meta.WindowActor for overview previews and workspace
// slides. The composite group contains a clone of the client content followed
// by clones of every decoration layer supplied by `layers()` — titlebar/frame
// clone, chrome shadow/outline clone, or a CSD chrome clone — all positioned
// in the client actor's local coordinates. The group has the content size as
// its preferred size, so the Shell's clone allocates and scales it exactly as
// it did the window actor. It sits in uiGroup at zero opacity (mapped and
// allocated, invisible on the desktop); Clutter.Clone overrides its opacity
// when an overview clone paints it.

import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {stateKey} from '../core/stateKey.js';

export class CloneSourceGroup {
    constructor(clientActor, options = {}) {
        this.clientActor = clientActor;
        this._layers = options.layers ?? (() => []);
        this._includeContent = options.includeContent ?? true;
        this._actorIds = new Map();
        this._nextId = 1;
        this._clones = new Map();
        this._watches = [];
        this._orderKey = stateKey([]);
        this.group = new Clutter.Actor({
            name: options.name ?? 'ssd-frame-clone-source',
            reactive: false,
            opacity: 0,
        });
        this.content = this._includeContent
            ? new Clutter.Clone({
                source: clientActor,
                reactive: false,
            })
            : null;
        this.group._debug = {
            cloneGroup: true,
            window: options.win ?? null,
            frame: options.frame ?? null,
            clientActor,
            content: this.content,
            frameClone: null,
            chromeClone: null,
            layers: [],
        };
        if (this.content)
            this.group.add_child(this.content);
        Main.uiGroup.add_child(this.group);
        if (global.window_group?.get_parent() === Main.uiGroup) {
            try {
                Main.uiGroup.set_child_below_sibling(this.group,
                    global.window_group);
            } catch (_e) {
                // the UI group is going away
            }
        }
        try {
            Shell.util_set_hidden_from_pick?.(this.group, true);
        } catch (_e) {
            // older Shell without the helper
        }
        this._watch(clientActor);
    }

    _idOf(actor) {
        let id = this._actorIds.get(actor);
        if (!id) {
            id = this._nextId++;
            this._actorIds.set(actor, id);
        }
        return id;
    }

    _watch(actor) {
        for (const signal of ['notify::x', 'notify::y',
            'notify::width', 'notify::height']) {
            try {
                this._watches.push([actor,
                    actor.connect(signal, () => this.sync())]);
            } catch (_e) {
                // the actor is closing
            }
        }
    }

    _cloneFor(actor) {
        let clone = this._clones.get(actor);
        if (clone)
            return clone;
        clone = new Clutter.Clone({source: actor, reactive: false});
        this._clones.set(actor, clone);
        this.group.add_child(clone);
        this._watch(actor);
        return clone;
    }

    sync() {
        if (this.group.is_destroyed?.() || !this.clientActor ||
            this.clientActor.is_destroyed?.())
            return;
        const width = Math.max(1, this.clientActor.width || 1);
        const height = Math.max(1, this.clientActor.height || 1);
        if (this.group.width !== width || this.group.height !== height)
            this.group.set_size(width, height);
        if (this.content && (this.content.x !== 0 || this.content.y !== 0))
            this.content.set_position(0, 0);
        const active = [];
        const activeActors = new Set();
        let frameClone = null;
        let chromeClone = null;
        for (const layer of this._layers() ?? []) {
            const actor = layer?.actor;
            if (!actor || actor.is_destroyed?.())
                continue;
            const clone = this._cloneFor(actor);
            const x = actor.x - this.clientActor.x;
            const y = actor.y - this.clientActor.y;
            clone.visible = true;
            if (clone.x !== x || clone.y !== y)
                clone.set_position(x, y);
            active.push({layer, clone});
            activeActors.add(actor);
            if (layer.kind === 'frame' && !frameClone)
                frameClone = clone;
            if (layer.kind === 'chrome' && !chromeClone)
                chromeClone = clone;
        }
        for (const [actor, clone] of this._clones) {
            if (!activeActors.has(actor))
                clone.visible = false;
        }
        const debug = this.group._debug;
        debug.frameClone = frameClone;
        debug.chromeClone = chromeClone;
        const key = stateKey(active.map(({layer}) => [
            this._idOf(layer.actor), layer.kind, layer.above ? 1 : 0,
        ]));
        if (key !== this._orderKey) {
            this._orderKey = key;
            const below = active.filter(item => !item.layer.above);
            const above = active.filter(item => item.layer.above);
            if (this.content) {
                let previous = null;
                for (const {clone} of below) {
                    if (previous)
                        this.group.set_child_above_sibling(clone, previous);
                    else
                        this.group.set_child_below_sibling(clone,
                            this.content);
                    previous = clone;
                }
                let anchor = this.content;
                for (const {clone} of above) {
                    this.group.set_child_above_sibling(clone, anchor);
                    anchor = clone;
                }
            } else {
                // Decoration-only group (workspace slide): no content clone,
                // keep the layers in their bottom-to-top order.
                let previous = null;
                for (const {clone} of [...below, ...above]) {
                    if (previous)
                        this.group.set_child_above_sibling(clone, previous);
                    else
                        this.group.set_child_below_sibling(clone, null);
                    previous = clone;
                }
            }
        }
        debug.layers = active.map(({layer, clone}) => ({
            actor: layer.actor,
            kind: layer.kind,
            above: Boolean(layer.above),
            clone,
            visible: Boolean(clone.visible),
            x: clone.x,
            y: clone.y,
        }));
    }

    destroy() {
        for (const [actor, id] of this._watches) {
            try {
                actor.disconnect(id);
            } catch (_e) {
                // already gone
            }
        }
        this._watches = [];
        this._clones.clear();
        if (this.group)
            this.group._debug = null;
        try {
            this.group?.destroy();
        } catch (_e) {
            // already gone
        }
        this.group = null;
        this.content = null;
        this.clientActor = null;
    }
}
