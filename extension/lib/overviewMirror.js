// Give overview window previews the same frame and shadow as the desktop.
//
// The Shell's overview (WindowPreview and workspace thumbnails) draws each
// window through a Clutter.Clone of its Meta.WindowActor. The frame and chrome
// are separate actors, so the preview clone only shows the content. Replace
// that clone's source with the Frame's composite clone-source group (client
// clone + frame clone + chrome clone in client-local coordinates); the
// overview keeps managing the same clone and its allocation, so preview
// layout and scaling stay unchanged.

import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export class OverviewMirror {
    constructor(frameForActor) {
        this._frameForActor = frameForActor;
        this._signals = [];
        this._clones = new Map();
        this._destroyed = false;
    }

    enable() {
        if (this._destroyed)
            return;
        this._signals.push([Main.overview, Main.overview.connect(
            'showing', () => this.sync())]);
        this._signals.push([Main.overview, Main.overview.connect(
            'shown', () => this.sync())]);
        this._signals.push([Main.overview, Main.overview.connect(
            'hidden', () => this._release())]);
        if (Main.overview.visible || Main.overview.closing)
            this.sync();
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
        this._release();
    }

    /**
     * Leave the overview: put every preview back on the plain window actor
     * and destroy the temporary composite clone-source groups.
     */
    _release() {
        const frames = new Set();
        for (const [clone, record] of [...this._clones]) {
            this._restore(clone, record);
            if (record.frame && !record.frame._destroyed)
                frames.add(record.frame);
        }
        this._clones.clear();
        for (const frame of frames)
            frame.releaseOverviewCloneSource?.();
    }

    _sourceOf(clone) {
        return clone.source ?? clone.get_source?.() ?? null;
    }

    _restore(clone, record, disconnect = true) {
        if (disconnect && record.destroyId) {
            try {
                clone.disconnect(record.destroyId);
            } catch (_e) {
                // already gone
            }
            record.destroyId = 0;
        }
        try {
            if (clone.is_destroyed?.())
                return;
            const current = this._sourceOf(clone);
            if (current !== record.original &&
                (current === record.group || current === null ||
                    current?._ssdContentClone)) {
                const original = record.original;
                if (original && !original.is_destroyed?.())
                    clone.source = original;
            }
        } catch (_e) {
            // the preview or the client actor is already gone
        }
    }

    _track(clone, frame, source) {
        if (this._clones.has(clone) || source !== frame.clientActor)
            return;
        if ((frame.overviewLayers?.() ?? []).length === 0)
            return;
        const group = frame.overviewCloneSource?.();
        if (!group)
            return;
        try {
            clone.source = group;
        } catch (_e) {
            frame.releaseOverviewCloneSource?.();
            return;
        }
        const record = {frame, original: source, group, destroyId: 0};
        record.destroyId = clone.connect('destroy', () => {
            if (record.destroyId) {
                try {
                    clone.disconnect(record.destroyId);
                } catch (_e) {
                    // already gone
                }
                record.destroyId = 0;
            }
            this._clones.delete(clone);
            const stillUsed = [...this._clones.values()]
                .some(other => other.frame === record.frame);
            if (!stillUsed)
                record.frame?.releaseOverviewCloneSource?.();
        });
        this._clones.set(clone, record);
    }

    _syncClone(clone, record) {
        if (clone.is_destroyed?.()) {
            this._clones.delete(clone);
            return;
        }
        const frame = record.frame;
        if (!frame || frame._destroyed || !frame.clientActor ||
            frame.clientActor.is_destroyed?.()) {
            this._restore(clone, record);
            this._clones.delete(clone);
            return;
        }
        const layers = frame.overviewLayers?.() ?? [];
        const current = this._sourceOf(clone);
        if (layers.length === 0) {
            if (current !== record.original &&
                (current === record.group || current === null ||
                    current?._ssdContentClone) &&
                !record.original.is_destroyed?.()) {
                clone.source = record.original;
            }
            return;
        }
        const group = frame.overviewCloneSource?.();
        if (group && current !== group)
            clone.source = group;
    }

    /** Replace the source of every window preview clone in the overview. */
    sync() {
        if (this._destroyed || !Main.layoutManager?.overviewGroup)
            return;
        const root = Main.layoutManager.overviewGroup;
        const visit = actor => {
            for (const child of actor.get_children()) {
                if (child instanceof Clutter.Clone) {
                    const source = this._sourceOf(child);
                    if (source?.meta_window) {
                        const frame = this._frameForActor?.(source);
                        if (frame)
                            this._track(child, frame, source);
                    }
                }
                if (child.get_children().length > 0)
                    visit(child);
            }
        };
        visit(root);
        for (const [clone, record] of [...this._clones])
            this._syncClone(clone, record);
    }
}
