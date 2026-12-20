// Decoration clone layers for shell transitions.
//
// Workspace slides and overview previews cannot simply clone the client actor:
// the frame and its chrome are separate actors above it. This helper describes
// which decoration layers a clone needs and builds the temporary composite
// clone source the overview uses for its window previews.

import {CloneSourceGroup} from '../chrome/cloneSource.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export class DecorationLayers {
    constructor(frame) {
        this._frame = frame;
        this._overviewCloneGroup = null;
    }

    /**
     * Whether the decoration actors belong to the window on its own
     * workspace, leaving aside whether that workspace is the active one. A
     * workspace slide clones windows from both sides while their client
     * actors are hidden, so the mirror asks this instead of reading
     * actor.visible. The overview preview also paints windows minimized or
     * hidden by the overview itself, so it keeps their decoration too.
     */
    cloneLayersShown(includeOverview = false) {
        if (this._frame._destroyed || this._frame._closing)
            return false;
        if (this._frame._chromeOnly && !this._frame._chromeActive)
            return false;
        const win = this._frame.win;
        if (!includeOverview && win.minimized)
            return false;
        if (win.is_fullscreen() && !this._frame._fullscreen.enabled)
            return false;
        return includeOverview || !Main.overview.visible;
    }

    /**
     * The decoration actors that must be cloned next to the window actor in a
     * Shell clone, with their stacking side relative to the content. The
     * frame actor's content area is transparent, so putting its clone above
     * the client clone matches the reserved, overlay and compact modes. The
     * chrome actor always paints above both.
     */
    decorationLayers(includeOverview = false) {
        if (!this.cloneLayersShown(includeOverview))
            return [];
        const layers = [];
        const view = this._frame._view;
        if (view?.actor) {
            layers.push({actor: view.actor, kind: 'frame',
                above: this._frame._frameAboveClient()});
        }
        if (view?.chrome?.actor && view.chrome.active)
            layers.push({actor: view.chrome.actor, kind: 'chrome',
                above: true});
        return layers;
    }

    /** Decoration layers for a workspace slide's window clone. */
    animationLayers() {
        return this.decorationLayers(false);
    }

    /** Decoration layers for an overview preview's window clone. */
    overviewLayers() {
        return this.decorationLayers(true);
    }

    /**
     * A temporary composite group used as the source of the Shell's overview
     * window preview clone: a clone of the client actor plus clones of the
     * titlebar/frame (with its border) and chrome (shadow and outline), in
     * the client actor's local coordinates. The group has the content size as
     * its preferred size, so the overview layout keeps the same preferred
     * size as the plain window actor, while the decoration extends outside
     * that box and scales with the preview. It is created only while the
     * overview owns preview clones and destroyed on leaving the overview.
     */
    overviewCloneSource() {
        if (this._frame._destroyed || !this._frame.clientActor ||
            !this._frame._view?.actor)
            return null;
        if (!this._overviewCloneGroup) {
            this._overviewCloneGroup = new CloneSourceGroup(
                this._frame.clientActor, {
                    win: this._frame.win,
                    frame: this._frame,
                    layers: () => this.overviewLayers(),
                });
        }
        this.syncOverviewCloneSource();
        return this._overviewCloneGroup.group;
    }

    syncOverviewCloneSource() {
        if (this._frame._destroyed || !this._overviewCloneGroup)
            return;
        this._overviewCloneGroup.sync();
    }

    /** Destroy the temporary overview clone-source group, if any. */
    releaseOverviewCloneSource() {
        this.destroy();
    }

    destroy() {
        this._overviewCloneGroup?.destroy();
        this._overviewCloneGroup = null;
    }


}
