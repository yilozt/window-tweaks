// Shared decoration rendering surface for one window.
//
// Frame and CsdRounder both draw the same stack over a client actor: an
// optional rounded-content effect and paint-volume mask, one analytic
// WindowChrome for the theme shadow/outline, overview buffer retention and
// clone layer description. This module owns that rendering lifecycle; callers
// keep their own geometry, chrome-mode, toolkit, RWC and theme-look policy.

import {stateKey} from '../core/stateKey.js';
import {debugLog} from '../infra/log.js';
import {RoundedMaskMap} from './decorationEffect.js';
import {RoundedContentEffect} from './sharpContentEffect.js';
import {TopSampleEffect} from './topSampleEffect.js';
import {WindowChrome} from './windowChrome.js';

/**
 * The decoration layer a chrome actor contributes to a window clone.
 *
 * @param {?object} chrome - A WindowChrome wrapper.
 * @returns {Array<{actor: object, kind: string, above: boolean}>}
 */
export function chromeLayers(chrome) {
    if (!chrome?.actor || chrome.actor.is_destroyed?.() || !chrome.active)
        return [];
    return [{actor: chrome.actor, kind: 'chrome', above: true}];
}

export class DecorationSurface {
    constructor(actor, options = {}) {
        this._actor = actor;
        this._chrome = options.chrome ?? null;
        this._chromeRole = options.chromeRole ?? 'frame';
        this._ownsChrome = Boolean(options.ownsChrome);
        this._setDecoration = options.setDecoration ?? null;
        this._subscribeDecoration = options.subscribeDecoration ?? null;
        this._setTitlebarTexture = options.setTitlebarTexture ?? null;
        this._onTitlebarProxyActive = options.onTitlebarProxyActive ?? null;
        this._exposeChromeOnClient = Boolean(options.exposeChromeOnClient);
        this._chromeParent = options.chromeParent ?? null;
        this._mask = null;
        this._effect = options.createEffect === false
            ? null
            : new RoundedContentEffect();
        this._effectAttached = false;
        this._decorXid = 0;
        this._decorUnsubscribe = null;
        this._decorKey = '';
        this._titlebar = null;
        this._titlebarProxyActive = false;
        this._titlebarTextRendered = false;
        this._titlebarButtonsRendered = false;
        this._titlebarButtonMask = 0;
        this._topSampler = null;
        this._topSamplerActive = false;
        this._topSamplerAttached = false;
    }

    get actor() {
        return this._actor;
    }

    get effect() {
        return this._effect;
    }

    get chrome() {
        return this._chrome;
    }

    get hasEffect() {
        return Boolean(this._effect);
    }

    get effectAttached() {
        return this._effectAttached;
    }

    get topSampler() {
        return this._topSampler;
    }

    get titlebarProxyActive() {
        return this._titlebarProxyActive;
    }

    get titlebarTextRendered() {
        return this._titlebarTextRendered;
    }

    get titlebarButtonsRendered() {
        return this._titlebarButtonsRendered;
    }

    get titlebarButtonMask() {
        return this._titlebarButtonMask;
    }

    get titlebarText() {
        return this._titlebar?.text ?? null;
    }

    get titlebarButtons() {
        return this._titlebar?.buttons ?? [];
    }

    setTitlebarState(spec) {
        this._titlebar = spec ?? null;
        if (!this._titlebar?.visible) {
            this._titlebarProxyActive = false;
            this._titlebarTextRendered = false;
            this._titlebarButtonsRendered = false;
            this._titlebarButtonMask = 0;
            this._setTitlebarTexture?.(null);
        }
        this.syncDecoration();
    }

    /**
     * Attach or detach the GPU top-band sampler. It is always restacked last
     * so its offscreen ActorNodes paint the raw client content rather than
     * running the rounded-content mask a second time.
     */
    setTopSamplerActive(active) {
        const value = Boolean(active);
        if (this._topSamplerActive === value &&
            (!value || this._topSamplerAttached === value))
            return;
        this._topSamplerActive = value;
        if (!this._actor)
            return;
        if (value) {
            if (!this._topSampler)
                this._topSampler = new TopSampleEffect();
            this._restackTopSampler();
        } else {
            this._detachTopSampler();
            this._topSampler?.suspend();
        }
    }

    _detachTopSampler() {
        if (!this._topSamplerAttached || !this._actor || !this._topSampler) {
            this._topSamplerAttached = false;
            return;
        }
        try {
            this._actor.remove_effect(this._topSampler);
        } catch (_e) {
            // the actor is closing
        }
        this._topSamplerAttached = false;
    }

    _restackTopSampler() {
        if (!this._topSamplerActive || !this._topSampler || !this._actor)
            return;
        this._detachTopSampler();
        try {
            this._actor.add_effect(this._topSampler);
            this._topSamplerAttached = true;
        } catch (_e) {
            // the actor is closing
        }
    }

    get hasChrome() {
        return Boolean(this._chrome);
    }

    get chromeVisible() {
        return Boolean(this._chrome?.actor?.visible);
    }

    /**
     * Register this surface as the decoration client for one X11 window.
     * The GPU renderer returns shadow/outline textures over the inherited
     * render channel; while no texture has arrived the Shell effect remains
     * attached as the fallback.
     */
    setX11DecorationTarget(xid) {
        const next = Number(xid) || 0;
        if (next === this._decorXid)
            return;
        this._decorUnsubscribe?.();
        this._decorUnsubscribe = null;
        if (this._decorXid > 0)
            this._setDecoration?.(this._decorXid, null);
        this._decorXid = next;
        this._decorKey = '';
        this._titlebarProxyActive = false;
        this._titlebarTextRendered = false;
        this._titlebarButtonsRendered = false;
        this._titlebarButtonMask = 0;
        this._setTitlebarTexture?.(null);
        if (next > 0) {
            this._decorUnsubscribe = this._subscribeDecoration?.(next,
                (bytes, width, height, kind, flags) =>
                    this._onDecorationTexture(bytes, width, height, kind,
                        flags));
            this.syncDecoration();
        }
    }

    /**
     * Drop every proxy texture and return to the Shell effect/title fallback.
     * Used for helper render failures and render-channel closure.
     */
    invalidateProxy() {
        const hadTitlebar = this._titlebarProxyActive ||
            this._titlebarTextRendered || this._titlebarButtonsRendered;
        this._titlebarProxyActive = false;
        this._titlebarTextRendered = false;
        this._titlebarButtonsRendered = false;
        this._titlebarButtonMask = 0;
        this._setTitlebarTexture?.(null);
        try {
            this._chrome?.clearProxyTexture?.();
        } catch (e) {
            debugLog(`[window-tweaks] proxy texture clear failed: ${e}`);
        }
        if (hadTitlebar)
            this._onTitlebarProxyActive?.();
        return hadTitlebar;
    }

    _onDecorationTexture(bytes, width, height, kind = 0, flags = 0) {
        if (!this._chrome || !this._actor)
            return;
        // kind 2 is a helper render-failure status; kind 3 is emitted by the
        // supervisor when the render channel closes or the helper exits.
        if (kind === 2 || kind === 3) {
            this.invalidateProxy();
            return;
        }
        if (kind >= 4 && kind <= 7) {
            try {
                if (!this._chrome.setProxyCornerTexture(bytes, width, height,
                    kind - 4))
                    this.invalidateProxy();
            } catch (e) {
                debugLog(`[window-tweaks] proxy corner upload failed: ${e}`);
                this.invalidateProxy();
            }
            return;
        }
        if (kind === 1) {
            const applied = Boolean(
                this._setTitlebarTexture?.(bytes, width, height));
            const active = applied;
            const textRendered = applied && Boolean(flags & 1);
            const buttonMask = applied && Boolean(flags & 2)
                ? (flags >>> 2) & 7 : 0;
            const buttonsRendered = applied && buttonMask !== 0;
            if (active !== this._titlebarProxyActive ||
                textRendered !== this._titlebarTextRendered ||
                buttonsRendered !== this._titlebarButtonsRendered ||
                buttonMask !== this._titlebarButtonMask) {
                this._titlebarProxyActive = active;
                this._titlebarTextRendered = textRendered;
                this._titlebarButtonsRendered = buttonsRendered;
                this._titlebarButtonMask = buttonMask;
                this._onTitlebarProxyActive?.();
            }
            return;
        }
        try {
            this._chrome.setProxyTexture(bytes, width, height);
        } catch (e) {
            debugLog(`[window-tweaks] proxy texture upload failed: ${e}`);
        }
    }

    _clearDecorationRequest() {
        if (!this._decorXid || !this._decorKey)
            return;
        this._decorKey = '';
        this._setDecoration?.(this._decorXid, null);
    }

    /** Ask the proxy to re-render the shadow/outline layer when its inputs change. */
    syncDecoration() {
        if (!this._decorXid)
            return;
        const chrome = this._chrome;
        const state = chrome?.state;
        const rect = chrome?.frameRect;
        if ((!state?.active && !this._titlebar?.visible) ||
            !this.chromeVisible || !rect) {
            this._clearDecorationRequest();
            return;
        }
        const pads = chrome.pads ?? {left: 0, right: 0, top: 0, bottom: 0};
        const actorWidth = Math.max(1,
            Math.round(rect.width) + pads.left + pads.right);
        const actorHeight = Math.max(1,
            Math.round(rect.height) + pads.top + pads.bottom);
        const spec = {
            actorWidth,
            actorHeight,
            offsetX: pads.left,
            offsetY: pads.top,
            windowWidth: Math.max(1, Math.round(rect.width)),
            windowHeight: Math.max(1, Math.round(rect.height)),
            radii: [...state.radii],
            cornerStyle: state.cornerStyle,
            texelScale: Number(chrome._texelScale) || 1,
            outlineColor: [...state.outlineColor],
            outlineWidth: state.outlineWidth,
            shadowOpacity: state.layers.length ? 1 : 0,
            layers: state.layers.map(layer => ({
                shape: [...layer.shape],
                color: [...layer.color],
            })),
            titlebar: this._titlebar
                ? {
                    visible: Boolean(this._titlebar.visible),
                    height: Number(this._titlebar.height) || 0,
                    fill: Array.isArray(this._titlebar.fill)
                        ? [...this._titlebar.fill] : [0, 0, 0, 0],
                    separator: Array.isArray(this._titlebar.separator)
                        ? [...this._titlebar.separator] : [0, 0, 0, 0],
                    separatorHeight:
                        Number(this._titlebar.separatorHeight) || 0,
                    text: this._titlebar.text
                        ? {
                            visible: Boolean(this._titlebar.text.visible),
                            x: Number(this._titlebar.text.x) || 0,
                            y: Number(this._titlebar.text.y) || 0,
                            width: Number(this._titlebar.text.width) || 0,
                            height: Number(this._titlebar.text.height) || 0,
                            color: Array.isArray(this._titlebar.text.color)
                                ? [...this._titlebar.text.color]
                                : [1, 1, 1, 1],
                            fontSize:
                                Number(this._titlebar.text.fontSize) || 0,
                            fontWeight:
                                Number(this._titlebar.text.fontWeight) || 600,
                            title: typeof this._titlebar.text.title === 'string'
                                ? this._titlebar.text.title : '',
                        }
                        : {visible: false},
                    buttons: Array.isArray(this._titlebar.buttons)
                        ? this._titlebar.buttons.map(button => ({
                            glyph: Number(button.glyph) || 0,
                            state: Number(button.state) || 0,
                            x: Number(button.x) || 0,
                            y: Number(button.y) || 0,
                            width: Number(button.width) || 0,
                            height: Number(button.height) || 0,
                            circle: Array.isArray(button.circle)
                                ? [...button.circle] : [0, 0, 0, 0],
                            glyphColor: Array.isArray(button.glyphColor)
                                ? [...button.glyphColor] : [1, 1, 1, 1],
                        }))
                        : [],
                }
                : {visible: false},
        };
        const key = stateKey(spec);
        if (key === this._decorKey)
            return;
        this._decorKey = key;
        this._setDecoration?.(this._decorXid, spec);
    }

    /**
     * Lazily create the effects a caller needs. Frame creates its content
     * effect upfront; the CSD rounder creates both the paint-volume mask and
     * the content effect on the first sync that needs them.
     *
     * @param {{mask?: boolean}} options
     * @returns {boolean} whether a new content effect was created
     */
    ensureContent({mask = false} = {}) {
        if (!this._actor)
            return false;
        let changed = false;
        if (mask && !this._mask) {
            this._mask = new RoundedMaskMap();
            this._actor.add_effect(this._mask);
            changed = true;
        }
        if (!this._effect) {
            this._effect = new RoundedContentEffect();
            this._actor.add_effect(this._effect);
            this._effectAttached = true;
            changed = true;
        }
        if (changed && this._topSamplerActive)
            this._restackTopSampler();
        return changed;
    }

    /**
     * Update the rounded-content effect and optional mask clip. When attached
     * is false the effect stays off the actor (fullscreen/square scanout);
     * enabled is the shader's own no-radius switch.
     *
     * @param {object} options
     * @returns {boolean} whether the actor attachment state changed
     */
    updateContent({attached = true, enabled = true, actorWidth, actorHeight,
        offsetX, offsetY, width, height, radii, texelScale,
        clip = null, cornerStyle} = {}) {
        if (!this._effect)
            return false;
        if (cornerStyle !== undefined)
            this._effect.setCornerStyle?.(cornerStyle);
        if (attached) {
            this._effect.updateWindow(actorWidth, actorHeight, offsetX,
                offsetY, width, height, radii, texelScale);
        }
        this._effect.enabled = Boolean(enabled);
        let attachChanged = false;
        if (this._effectAttached !== Boolean(attached)) {
            attachChanged = true;
            try {
                if (attached)
                    this._actor.add_effect(this._effect);
                else
                    this._actor.remove_effect(this._effect);
                this._effectAttached = Boolean(attached);
            } catch (_e) {
                // the actor is closing
            }
        }
        if (attachChanged && this._topSamplerActive)
            this._restackTopSampler();
        if (this._mask && clip) {
            if (this._mask.setClip(clip)) {
                try {
                    this._actor.invalidate_paint_volume();
                } catch (_e) {
                    // actor is closing
                }
            }
        }
        return attachChanged;
    }

    /** Create and parent the chrome actor on the first sync that needs it. */
    ensureChrome() {
        if (this._chrome)
            return this._chrome;
        if (!this._actor)
            return null;
        const chrome = new WindowChrome(this._chromeRole);
        this._chrome = chrome;
        const parent = this._chromeParent ?? global.window_group;
        parent.add_child(chrome.actor);
        if (this._exposeChromeOnClient) {
            if (!this._actor._debug)
                this._actor._debug = {};
            this._actor._debug.windowChrome = chrome;
        }
        return chrome;
    }

    /** Update the chrome look and layout together when both change. */
    updateChrome(state, rect, options = {}) {
        const chrome = this._chrome;
        if (!chrome)
            return false;
        if (state !== null && state !== undefined)
            chrome.setState(state);
        if (rect !== null && rect !== undefined)
            chrome.layout(rect, options);
        this.syncDecoration();
        return true;
    }

    layoutChrome(rect, options = {}) {
        if (this._chrome) {
            this._chrome.layout(rect, options);
            this.syncDecoration();
        }
    }

    setChromeVisible(visible) {
        this._chrome?.setVisible(visible);
        this.syncDecoration();
    }

    restackChrome(anchor) {
        this._chrome?.restackAbove(anchor);
    }

    /** Keep extra content buffers during overview; trim them when idle. */
    syncBuffers({overviewActive = false, overviewClosed = false,
        visible = true, minimized = false} = {}) {
        if (!this._effect)
            return;
        this._effect.setBufferHold(overviewActive);
        if (!overviewActive && (overviewClosed || !visible || minimized))
            this._effect.trimBuffers();
    }

    /** Recreate cached offscreen buffers after a lock-screen round trip. */
    reset() {
        this._effect?.reset();
        this._topSampler?.reset();
        this._chrome?.effect?.queueRepaint?.();
    }

    /** Clone layers contributed by the chrome actor. */
    layers() {
        return chromeLayers(this._chrome);
    }

    /** Remove rendered effects/chrome while keeping the surface reusable. */
    clear() {
        this._clearDecorationRequest();
        this._removeContent();
        this._clearChrome();
    }

    destroy() {
        this._decorUnsubscribe?.();
        this._decorUnsubscribe = null;
        if (this._decorXid > 0)
            this._setDecoration?.(this._decorXid, null);
        this._decorXid = 0;
        this._decorKey = '';
        this.clear();
        this._actor = null;
    }

    _removeContent() {
        const actor = this._actor;
        this._detachTopSampler();
        this._topSamplerActive = false;
        if (this._mask || this._effect) {
            try {
                if (this._mask)
                    actor?.remove_effect(this._mask);
                if (this._effect && this._effectAttached)
                    actor?.remove_effect(this._effect);
            } catch (_e) {
                // the actor is gone
            }
        }
        this._mask = null;
        this._effect = null;
        this._effectAttached = false;
        this._topSampler?.reset();
        this._topSampler = null;
    }

    _clearChrome() {
        const chrome = this._chrome;
        if (!chrome)
            return;
        if (this._ownsChrome) {
            if (this._exposeChromeOnClient &&
                this._actor?._debug?.windowChrome === chrome) {
                delete this._actor._debug.windowChrome;
            }
            chrome.destroy();
        }
        this._chrome = null;
    }
}
