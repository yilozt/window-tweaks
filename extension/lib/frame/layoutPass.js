// The full layout pass for one window frame.
//
// FrameLayout owns cached geometry queries; FrameLayoutPass owns the layout
// cache signatures, re-entrancy guard and the ordered actor/chrome/effect
// updates that commit a new layout. Frame delegates to this module instead of
// carrying the pass inline.

import {debugLog} from '../infra/log.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {usesImplicitCornerShape} from '../core/cornerStyle.js';
import {snapshotEquals, stateKey} from '../core/stateKey.js';

function sameOwnKeys(object, keys) {
    let count = 0;
    for (const name in object) {
        if (!Object.prototype.hasOwnProperty.call(object, name))
            continue;
        if (!keys.includes(name))
            return false;
        count++;
    }
    return count === keys.length;
}

export class FrameLayoutPass {
    constructor(frame) {
        this._frame = frame;
        this._lastLayout = null;
        this._layoutSignature = null;
        this._inputSnapshot = null;
        this._inputScratch = [];
        this._inputKey = null;
        this._transitionMode = null;
        this._transitionKeys = null;
        this._flushBottomState = null;
        this._inLayout = false;
        this._layoutPending = false;
    }

    get hasLayout() {
        return this._lastLayout != null;
    }

    /** Forget the steady-state cache; the next pass repaints and logs again. */
    invalidate() {
        this._lastLayout = null;
    }

    invalidateSignature() {
        this._layoutSignature = null;
        this._inputSnapshot = null;
        this._inputKey = null;
    }

    /** Clear layout caches when a dormant frame builds its mode tree. */
    reset() {
        this._lastLayout = null;
        this.invalidateSignature();
    }

    run() {
        const frame = this._frame;
        if (frame.destroyed)
            return;
        if (frame.dormant) {
            frame.geometry.withCache(() => {
                frame.rememberNormalRect(frame.geometry.frameRect());
            });
            return;
        }
        // Moving the client emits position-changed synchronously; without
        // this guard the nested layout would finish with the pre-move rect
        // and overwrite the corrected one.
        if (this._inLayout) {
            this._layoutPending = true;
            return;
        }
        this._inLayout = true;
        try {
            frame.geometry.withCache(() => this._runOnce());
        } finally {
            this._inLayout = false;
        }
        if (this._layoutPending) {
            this._layoutPending = false;
            frame.requestLayout();
        }
    }

    /**
     * Every input the full layout consumes. An unchanged signature means the
     * actors, chrome, partition, resize layer, effect state and overview
     * clone source already match, so steady sync/poll passes can skip the
     * whole layout.
     */
    inputSignature({rect, width, height, buffer, decision}) {
        const frame = this._frame;
        const area = frame.geometry.workArea();
        const snapshot = this._inputScratch;
        snapshot.length = 0;
        snapshot.push(
            frame.chromeMode,
            frame.mode?.id ?? '',
            frame.autoHide ? 1 : 0,
            rect.x, rect.y, width, height,
            buffer.x, buffer.y, buffer.width, buffer.height,
            frame.scale,
            area ? 1 : 0,
            area ? area.x : null,
            area ? area.y : null,
            area ? area.width : null,
            area ? area.height : null,
            frame.geometry.monitor(),
            frame.themeScale,
            frame.clientActor?.get_resource_scale?.() || 1,
            decision.borderMode, decision.sliding, decision.capsuleMode,
            decision.transparentHoverMode, decision.floatingBar,
            decision.compactMode, decision.hoverPollMode,
            decision.windowFullActive, decision.titlebarOverlayActive,
            decision.square, decision.sideTiled, decision.halfTiled,
            decision.halfAnchor ?? '', decision.titlebarHidden,
            decision.flushBottom, decision.barAbove, decision.flatTitlebar,
            decision.overlayMode, decision.frameAboveClient,
            frame.overlay,
            frame.height,
            frame.baseHeight,
            frame.appearance.settingsRadius,
            frame.showIcon ? 1 : 0,
            frame.showTitle ? 1 : 0,
            frame.decorationLayout,
            frame.titleText,
            frame.view?.appLabel?.text ?? '',
            frame.chromeOnly ? 1 : 0,
            frame.chromeActive ? 1 : 0,
            frame.fullscreen.enabled ? 1 : 0,
            frame.square ? 1 : 0,
            frame.appearance.borderWidth(),
            frame.titlebarOverlap,
        );
        this._appendTransitionState(snapshot, frame);
        snapshot.push(
            frame.appearance.styleVersion,
            frame.appearance.themeVersion,
            frame.appearance.colorVersion,
            frame.surface.hasEffect ? 1 : 0,
            frame.surface.effectAttached ? 1 : 0,
        );
        if (this._inputSnapshot !== null &&
            snapshotEquals(snapshot, this._inputSnapshot))
            return this._inputKey;
        const signature = stateKey(snapshot);
        const previous = this._inputSnapshot;
        this._inputSnapshot = snapshot;
        this._inputScratch = previous ?? [];
        this._inputKey = signature;
        return signature;
    }

    _appendTransitionState(out, frame) {
        const mode = frame.mode;
        const transition = mode?.transitionState?.() ?? null;
        if (!transition)
            return;
        let keys = this._transitionKeys;
        if (this._transitionMode !== mode || keys === null ||
            !sameOwnKeys(transition, keys)) {
            keys = Object.keys(transition).sort();
            this._transitionMode = mode;
            this._transitionKeys = keys;
        }
        for (const name of keys)
            out.push(name, transition[name] ? 1 : 0);
    }

    _runOnce() {
        const frame = this._frame;
        const view = frame.view;
        if (frame.destroyed || !view || frame.dormant)
            return;
        if (!frame.geometry.hasCache())
            return frame.geometry.withCache(() => this._runOnce());
        const geometry = frame.geometry;
        const appearance = frame.appearance;
        const r = geometry.frameRect();
        const width = Math.max(1, r.width);
        const height = Math.max(1, r.height);
        geometry.setLayoutRect({x: r.x, y: r.y, width, height});

        frame.rememberNormalRect(r, width, height);

        const scale = geometry.monitorScale();
        if (scale !== frame.scale)
            frame.updateScale(scale);

        let decision = geometry.decision();
        const overlay = decision.overlayMode;
        if (this._lastLayout != null && overlay === frame.overlay) {
            const buffer = geometry.bufferRect();
            if (this.inputSignature({rect: r, width, height,
                buffer, decision}) === this._layoutSignature) {
                // Steady state: keep the cheap actor followers and overview
                // mirror consistent without rebuilding the layout.
                frame.syncChromeFollow();
                frame.layers.syncOverviewCloneSource();
                return;
            }
        }

        if (overlay !== frame.overlay) {
            frame.setOverlay(overlay);
            // A tiled/top-edge bar is flush with the monitor edge; modes with
            // a floating bar can override the class.
            view.setOverlayClass(frame.mode.overlayClass(overlay));
            frame.restack();
            appearance.invalidateTitlebar();
            appearance.applyTitlebar();
            appearance.applyFrame();
            debugLog(`[window-tweaks] mode ${frame.win.get_id()} ` +
                `${overlay ? 'overlay' : 'reserved'}`);
        }

        decision = geometry.decision();
        // A tile state Mutter owns changes through position/size signals,
        // which only re-run layout. Keep the cached square state and its
        // styles in step in the same pass instead of waiting for the next
        // full sync.
        if (Boolean(decision.square) !== frame.square) {
            frame.setSquare(Boolean(decision.square));
            decision = geometry.decision();
            appearance.invalidateTitlebar();
            appearance.invalidateShadow();
            appearance.applyTitlebar();
            appearance.applyFrame();
            if (!Main.overview.visible)
                frame.restack();
        }
        const flushBottom = Boolean(decision.flushBottom);
        if (flushBottom !== this._flushBottomState) {
            this._flushBottomState = flushBottom;
            appearance.invalidateShadow();
            appearance.applyFrame();
        }
        const titlebarHidden = decision.titlebarHidden;
        const titlebarOverlap = frame.titlebarOverlap;
        const titlebarHeight = frame.height + titlebarOverlap;
        const border = appearance.borderWidth();
        const overlayTitlebar = decision.titlebarOverlayActive;
        const modeGeometry = frame.mode.geometry({
            ...frame.geometryState(),
            rect: {x: r.x, y: r.y, width, height},
            height: frame.height,
            overlay,
            titlebarHidden,
            titlebarOverlayActive: overlayTitlebar,
            borderWidth: border,
        });
        const frameX = modeGeometry.x;
        const frameY = modeGeometry.y;
        const frameWidth = modeGeometry.width;
        const frameHeight = modeGeometry.height;
        // The fixed origin keeps get_x()/get_transformed_position() and the
        // CSS-visible geometry sane while a relayout is pending; the
        // BindConstraint replaces it during allocation with the position the
        // client actor is actually painted at.
        view.actor.set_position(frameX, frameY);
        view.actor.set_size(frameWidth, frameHeight);
        // The compact chrome always outlines the whole decorated client,
        // even when the frame actor itself is only the floating title strip
        // of an open sliding bar (overlay branch above).
        const chromeRect = decision.compactMode
            ? {x: r.x - border, y: r.y - border,
                width: width + 2 * border,
                height: height + 2 * border}
            : {x: frameX, y: frameY, width: frameWidth, height: frameHeight};
        // The client actor paints at its buffer rectangle; the decorated
        // origin is that rectangle plus the mode offset. Taking the offset
        // from the buffer rectangle, not from the actor's current allocation,
        // keeps it stable while a move is still queued for the next frame.
        const buffer = geometry.bufferRect();
        frame.titlebarWidth = width;
        frame.setChromeLayoutFrame({x: frameX, y: frameY, buffer,
            chrome: chromeRect});
        frame.followActor(view.actor, frameX - buffer.x, frameY - buffer.y);
        if (view.chrome) {
            const texelScale = frame.clientActor.get_resource_scale() || 1;
            frame.surface.layoutChrome(chromeRect, {texelScale});
            frame.syncChromeFollow();
        }
        const modeLaysOutTitlebar =
            typeof frame.mode.layoutTitlebar === 'function';
        if (!modeLaysOutTitlebar) {
            if (overlayTitlebar) {
                // Fallback transparent overlay bar (fullscreen to window in
                // modes that do not lay out their own overlay titlebar).
                const overlayVisible = frame.hoverController.layoutFallback(
                    width, frame.height);
                view.titlebar.visible = !titlebarHidden && overlayVisible;
                view.titlebar.set_position(0, 0);
                view.titlebar.set_size(width, frame.height);
            } else {
                view.titlebar.visible = !titlebarHidden;
                view.titlebar.set_position(0, 0);
                view.titlebar.set_size(width, titlebarHeight);
            }
        }
        const backdropInfo = view.layoutTitlebarBackdrop?.(
            width, titlebarHeight);
        frame.mode.layoutTitlebar?.(frame.modeContext,
            {width, height, titlebarHidden});
        frame.mode.apply(frame.modeContext);
        appearance.layoutPartition();

        // Non-circular titlebar backgrounds are masked by the content shader;
        // the circular path keeps the plain CSS radius.
        const topRadii = frame.effectRadii();
        const clipTitlebar = usesImplicitCornerShape(frame.cornerStyle) &&
            !decision.capsuleMode && !decision.floatingBar &&
            !decision.flatTitlebar && !decision.sliding &&
            !decision.titlebarOverlayActive &&
            (topRadii[0] > 0 || topRadii[1] > 0);
        let clipActor = null;
        let clipWidth = width;
        let clipHeight = titlebarHeight;
        if (clipTitlebar) {
            if (view.partitionBg?.visible) {
                clipActor = view.partitionBg;
            } else if (view.titlebarBackdrop?.visible && backdropInfo) {
                clipActor = view.titlebarBackdrop;
                clipWidth = backdropInfo.width;
                clipHeight = backdropInfo.height;
            } else if (view.titlebar?.visible) {
                clipActor = view.titlebar;
            }
        }
        view.setTitlebarCornerClip?.({
            actor: clipActor,
            width: clipWidth,
            height: clipHeight,
            // The mask uses the full-window rect so a corner radius taller
            // than the titlebar is not clamped to half the strip height.
            windowWidth: width,
            windowHeight: height + frame.height,
            radii: [topRadii[0], topRadii[1], 0, 0],
            texelScale: frame.clientActor.get_resource_scale() || 1,
            cornerStyle: frame.cornerStyle,
        });
        if (!view.resizeLayer)
            view.ensureResizeLayer?.();
        frame.resizeController.layout();

        if (frame.surface.hasEffect) {
            // Radii are actor pixels, like the frame and buffer rectangles; the
            // theme radius is logical, so it is not multiplied by the monitor
            // scale. The shader antialiases at the actor's resource scale.
            const texelScale = frame.clientActor.get_resource_scale() || 1;
            // Reserved modes put a titlebar strip above the client. The outer
            // rounded window starts at that strip, so a corner radius larger
            // than the strip extends into the client and clips it there too.
            const reservedBar = !decision.compactMode &&
                !decision.titlebarOverlayActive && !overlay ?
                frame.height : 0;
            const windowRadii = frame.effectRadii()
                .map(value => Math.max(0, value));
            // Without a reserved strip the window starts at the client; with
            // one, only a radius taller than the strip reaches the client.
            const topClip = reservedBar > 0
                ? Math.max(windowRadii[0], windowRadii[1]) > reservedBar
                : windowRadii[0] > 0 || windowRadii[1] > 0;
            const radii = topClip
                ? windowRadii
                : [0, 0, windowRadii[2], windowRadii[3]];
            const clipBar = reservedBar > 0 && topClip ? reservedBar : 0;
            // A zero effective radius leaves nothing for the shader to mask,
            // so disable the effect to avoid its full-window buffer. Keep it
            // attached outside the square state so the rounded-content effect
            // stays observable with its zero radii.
            const effectEnabled = !frame.square &&
                radii.some(radius => radius > 0);
            const effectAttached = !frame.square;
            // The window actor can be larger than its frame when the client
            // still paints a CSD shadow; mask the visible frame, not the
            // shadow margins. The buffer rectangle is where the actor
            // paints, so the offset does not depend on a queued allocation.
            const attachChanged = frame.surface.updateContent({
                attached: effectAttached,
                enabled: effectEnabled,
                actorWidth: Math.max(1, buffer.width),
                actorHeight: Math.max(1, buffer.height),
                offsetX: Math.round(r.x - buffer.x),
                offsetY: Math.round(r.y - clipBar - buffer.y),
                width,
                height: height + clipBar,
                radii,
                texelScale,
                cornerStyle: frame.cornerStyle,
            });
            if (attachChanged) {
                debugLog(`[window-tweaks] effect ${frame.win.get_id()} ` +
                    `${effectAttached ? 'on' : 'off'}`);
            }
        }

        const key = `${frame.chromeMode}:${overlay}:` +
            `${r.x},${r.y},${width}x${height}`;
        if (this._lastLayout !== key) {
            this._lastLayout = key;
            const layoutBorder = decision.compactMode ? border : 0;
            const left = frame.overlay ? r.x : r.x - layoutBorder;
            const top = frame.overlay
                ? r.y
                : (decision.compactMode
                    ? r.y - layoutBorder : r.y - frame.height);
            const outerWidth = width + 2 * layoutBorder;
            const outerHeight = frame.overlay
                ? frame.height
                : (decision.compactMode ? height + 2 * layoutBorder
                    : height + frame.height);
            debugLog(`[window-tweaks] layout ${frame.win.get_id()} ` +
                `${frame.chromeMode} ${left},${top} ` +
                `${outerWidth}x${outerHeight}`);
        }
        this._layoutSignature = this.inputSignature({
            rect: r, width, height, buffer, decision: geometry.decision(),
        });
        frame.hoverController?.invalidate();
        frame.layers.syncOverviewCloneSource();
        if (!frame.directionLogged && view.titlebar)
            frame.scheduleDirectionLog();
    }
}
