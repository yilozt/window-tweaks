// Window, actor and display signal bindings for one Frame.
//
// FrameBindings owns the signal ids that keep the frame in step with
// Meta.Window, its compositor actor and Mutter grab operations. Frame controls
// lifecycle and policy; this module only connects, forwards and disconnects.

import Meta from 'gi://Meta';

/** Mutter grab ops that move the client instead of resizing it. */
function isMoveGrabOp(op) {
    return op === Meta.GrabOp.MOVING ||
        op === Meta.GrabOp.MOVING_UNCONSTRAINED ||
        op === Meta.GrabOp.KEYBOARD_MOVING;
}

export class FrameBindings {
    constructor(frame) {
        this._frame = frame;
        this._windowConnected = false;
        this._clientVisibleId = 0;
        this._damagedId = 0;
        this._damageObserver = false;
        this._grabBeginId = 0;
        this._grabEndId = 0;
    }

    attach() {
        if (this._windowConnected)
            return;
        const frame = this._frame;
        const win = frame.win;
        this._windowConnected = true;
        win.connectObject(
            'position-changed', () => {
                frame.requestLayout();
                // An external move (a tiling round trip, a transient
                // placement) can put a reserved strip above the work area.
                // Clamp it after the layout sees the new rect.
                frame.reservation.sync({allowReserve: false});
            },
            'size-changed', () => frame.requestLayout(),
            'notify::title', () => {
                const view = frame.view;
                if (view?.title)
                    view.title.set_text(frame.titlebar.titleText());
                frame.layoutPass.invalidateSignature();
                frame.requestLayout();
            },
            'notify::appears-focused', () => {
                frame.syncFocus();
                frame.sync();
            },
            'notify::minimized', () => frame.sync(),
            'notify::fullscreen', () =>
                frame.fullscreen.onFullscreenChanged(),
            // Managed frames normalize native flags in TileController.
            'notify::maximized-horizontally', () => {
                if (!frame.tileManaged)
                    frame.sync();
            },
            'notify::maximized-vertically', () => {
                if (!frame.tileManaged)
                    frame.sync();
            },
            'workspace-changed', () => frame.sync(),
            'unmanaged', () => {
                // Mutter tears the workspace state down before the actor;
                // never ask a closing window about its workspace again.
                frame.markClosing();
                frame.destroy();
            },
            this);

        // The Shell hides a window actor when its workspace leaves the
        // active set or the window is otherwise not shown. The frame and its
        // chrome are separate actors in window_group, so they must follow the
        // client's visibility in the same turn instead of waiting for the
        // next poll.
        this._clientVisibleId = frame.clientActor.connect('notify::visible',
            () => {
                if (!frame.destroyed && !frame.closing)
                    frame.sync();
            });
        // An external Mutter move grab owns the position: skip the
        // reserved-strip clamp while it runs and enforce it on release.
        this._grabBeginId = global.display.connect('grab-op-begin',
            (_display, win, op) => {
                if (win !== frame.win || !isMoveGrabOp(op))
                    return;
                frame.setMutterMove(true);
                if (frame.tileState !== 'none') {
                    const r = win.get_frame_rect();
                    frame.tileController?.breakForDrag({x: r.x, y: r.y});
                }
            });
        this._grabEndId = global.display.connect('grab-op-end',
            (_display, win) => {
                if (win !== frame.win || !frame.mutterMove)
                    return;
                frame.setMutterMove(false);
                if (!frame.destroyed && !frame.closing)
                    frame.sync();
            });
        this.syncSamplerDamage();
    }

    /**
     * Attach or drop the surface damage notification for colour sampling.
     * Keeping the handler disconnected while sampling is off or the frame is
     * hidden avoids a JS callback on every frame.
     */
    syncSamplerDamage() {
        const frame = this._frame;
        if (frame.destroyed)
            return;
        const active = frame.autoColors && frame.windowVisible;
        const effect = frame.surface?.effect;
        frame.surface?.setTopSamplerActive?.(active);
        const topSampler = frame.surface?.topSampler ?? null;
        topSampler?.setUpdateCallback?.(active
            ? () => frame.view?.queueSampleRepaint?.() : null);
        topSampler?.setExcludedActor?.(active
            ? frame.view?.actor ?? null : null);
        frame.view?.setSampleSource?.(active ? topSampler : null);
        if (active && effect && !this._damageObserver) {
            effect.setDamageObserver?.(clip => {
                if (!frame.destroyed && !frame.closing)
                    frame.sampler?.onDamagePainted(clip);
            });
            this._damageObserver = true;
        } else if (!active && this._damageObserver) {
            effect?.setDamageObserver?.(null);
            this._damageObserver = false;
        }
        // The redraw clip is available whenever the rounded-content effect
        // paints. If the effect is detached (square/fullscreen) or disabled,
        // fall back to treating every surface damage as top-band damage.
        frame.sampler?.setDamageObservable(Boolean(active && effect &&
            frame.surface.effectAttached && effect.enabled));
        if (active && !this._damagedId) {
            try {
                this._damagedId = frame.clientActor.connect('damaged', () => {
                    if (!frame.destroyed && !frame.closing) {
                        topSampler?.noteSurfaceDamage?.();
                        frame.sampler?.onWindowDamaged();
                    }
                });
            } catch (_e) {
                this._damagedId = 0;
            }
        }
        if (!active && this._damagedId) {
            try {
                frame.clientActor?.disconnect(this._damagedId);
            } catch (_e) {
                // the actor is already gone
            }
            this._damagedId = 0;
        }
        topSampler?.setDamageTracking?.(Boolean(active && this._damagedId));
    }

    disconnect() {
        const frame = this._frame;
        if (this._windowConnected) {
            try {
                frame.win.disconnectObject(this);
            } catch (_e) {
                // already gone
            }
            this._windowConnected = false;
        }
        if (this._clientVisibleId) {
            try {
                frame.clientActor?.disconnect(this._clientVisibleId);
            } catch (_e) {
                // the actor is already gone
            }
            this._clientVisibleId = 0;
        }
        if (this._damagedId) {
            try {
                frame.clientActor?.disconnect(this._damagedId);
            } catch (_e) {
                // the actor is already gone
            }
            this._damagedId = 0;
        }
        frame.surface?.topSampler?.setUpdateCallback?.(null);
        frame.surface?.topSampler?.setDamageTracking?.(false);
        frame.surface?.topSampler?.setExcludedActor?.(null);
        frame.surface?.setTopSamplerActive?.(false);
        frame.view?.setSampleSource?.(null);
        if (this._damageObserver) {
            try {
                frame.surface?.effect?.setDamageObserver?.(null);
            } catch (_e) {
                // the effect is already gone
            }
            this._damageObserver = false;
        }
        for (const id of [this._grabBeginId, this._grabEndId]) {
            if (!id)
                continue;
            try {
                global.display.disconnect(id);
            } catch (_e) {
                // the display is already gone
            }
        }
        this._grabBeginId = 0;
        this._grabEndId = 0;
    }
}
