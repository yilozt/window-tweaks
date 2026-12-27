// Actor-follow constraints and last-layout frame bookkeeping for one Frame.
//
// The analytic chrome actor is a window_group sibling of the client actor;
// the frame actor is a child of the client actor and follows it directly.
// BindConstraints copy the client's painted origin; the last layout supplies
// the per-layout offset from the client's buffer rectangle and the shadow pads.

import Clutter from 'gi://Clutter';

export class FrameFollow {
    constructor(frame) {
        this._frame = frame;
        this._entries = [];
        this._lastLayoutFrame = null;
    }

    /**
     * Bind the chrome actor's origin to the client actor so a window moved by
     * the compositor during a grab cannot paint its chrome one frame behind
     * its content.
     */
    bind(actor) {
        const frame = this._frame;
        const x = Clutter.BindConstraint.new(frame.clientActor,
            Clutter.BindCoordinate.X, 0);
        const y = Clutter.BindConstraint.new(frame.clientActor,
            Clutter.BindCoordinate.Y, 0);
        actor.add_constraint(x);
        actor.add_constraint(y);
        this._entries.push({actor, x, y});
    }

    followActor(actor, offsetX, offsetY) {
        for (const entry of this._entries) {
            if (entry.actor !== actor)
                continue;
            if (entry.x.offset !== offsetX)
                entry.x.offset = offsetX;
            if (entry.y.offset !== offsetY)
                entry.y.offset = offsetY;
        }
    }

    setLayoutFrame(layoutFrame) {
        this._lastLayoutFrame = layoutFrame;
    }

    /** Keep the chrome actor aligned with the decorated window plus its pads. */
    syncChromeFollow() {
        const chrome = this._frame.view?.chrome;
        if (!chrome || !this._lastLayoutFrame)
            return;
        const {chrome: chromeRect, buffer} = this._lastLayoutFrame;
        const pads = chrome.pads;
        const chromeX = Math.round(chromeRect.x) - pads.left;
        const chromeY = Math.round(chromeRect.y) - pads.top;
        this.followActor(chrome.actor,
            chromeX - buffer.x, chromeY - buffer.y);
    }

    destroy() {
        this._entries = [];
        this._lastLayoutFrame = null;
    }
}
