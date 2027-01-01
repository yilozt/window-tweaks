// One Shader-drawn chrome actor per window: the theme window shadow (all
// box-shadow layers) and the inner outline, painted in a single analytic
// pass into a ring around the decorated rect.
//
// St keeps only the first layer of a CSS box-shadow, so the frame used to
// spawn one St actor per layer and a separate rim actor. Here a single
// Clutter.Effect paints a handful of non-overlapping strips that cover only
// the shadow reach plus the outline band, using the same GTK box-shadow
// approximation as the CSD path (erfRange/blurCorner). The interior of the
// window is never shaded, so the actor can sit above the client and draw the
// outline inside the window edge without tinting the content.

import {debugLog} from '../infra/log.js';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Mtk from 'gi://Mtk';
import St from 'gi://St';

import {createSnippet} from '../compat/render.js';
import {getCoglContext} from '../compat/shell.js';
import {normalizeCornerStyle} from '../core/cornerStyle.js';
import {shadowLayers} from '../style/adwaitaSyntax.js';

import {buildChromeStrips} from './chromeStrips.js';
import {clipRectangleOverlap, redrawClip} from './paintClip.js';
import {damageActor} from './redraw.js';
import {MAX_SHADOW_LAYERS, WINDOW_CHROME_SHADERS}
    from './windowChromeShader.js';

export {MAX_SHADOW_LAYERS};

const SIGMA_OF_BLUR = blur => blur < 0.01 ? 0 : blur / 2;

/** A CSS rgba()/rgb()/hex colour as [r, g, b, a] in 0..1. */
export function parseShadowColor(text) {
    if (typeof text !== 'string')
        return null;
    let match = text.match(/rgba?\(([^)]*)\)/i);
    if (match) {
        const parts = match[1].replace(/\//g, ' ')
            .split(/[\s,]+/).filter(Boolean);
        const channel = value => Math.min(Math.max(parseFloat(value), 0), 255);
        const alpha = value => {
            if (value === undefined)
                return 1;
            const number = parseFloat(value);
            return Math.min(Math.max(value.includes('%') ? number / 100 : number,
                0), 1);
        };
        return [channel(parts[0]) / 255, channel(parts[1]) / 255,
            channel(parts[2]) / 255, alpha(parts[3])];
    }
    match = text.match(/#([0-9a-f]{3,8})/i);
    if (!match)
        return null;
    const hex = match[1];
    const step = hex.length <= 4 ? 1 : 2;
    const channel = index => {
        const part = hex.slice(index * step, index * step + step);
        return parseInt(step === 1 ? part + part : part, 16) / 255;
    };
    return [channel(0), channel(1), channel(2),
        hex.length === 4 || hex.length === 8 ? channel(3) : 1];
}

/**
 * One `box-shadow` layer as the shader slots expect it.
 *
 * @param {string} text - A single layer, e.g. `0 3px 14px 3px rgba(0,0,0,.45)`.
 * @returns {?{shape: number[], color: number[]}}
 */
export function parseShadowLayer(text) {
    const color = parseShadowColor(text);
    if (!color)
        return null;
    const lengths = [];
    const rest = text.replace(/rgba?\([^)]*\)|#[0-9a-f]+/gi, ' ');
    for (const token of rest.trim().split(/\s+/)) {
        const match = token.match(/^(-?(?:\d*\.)?\d+)(?:px)?$/);
        if (!match || lengths.length >= 4)
            break;
        lengths.push(parseFloat(match[1]));
    }
    const [dx = 0, dy = 0, blur = 0, spread = 0] = lengths;
    return {shape: [dx, dy, spread, SIGMA_OF_BLUR(blur)], color};
}

/**
 * Compile a GTK `box-shadow` value into shader layer slots. Fully transparent
 * layers (libadwaita's backdrop shadow starts with one) and unreadable layers
 * are dropped, and the list is capped at the shader's uniform slots.
 *
 * @param {?string} value
 * @returns {Array<{shape: number[], color: number[]}>}
 */
export function parseShadowText(value) {
    if (!value)
        return [];
    const layers = [];
    for (const text of shadowLayers(value)) {
        const layer = parseShadowLayer(text);
        if (layer && layer.color[3] > 0)
            layers.push(layer);
        if (layers.length >= MAX_SHADOW_LAYERS)
            break;
    }
    return layers;
}

/** How far, per side, the compiled shadow layers reach outside the window. */
export function shadowReach(layers) {
    let left = 0;
    let right = 0;
    let top = 0;
    let bottom = 0;
    if (!layers?.length)
        return {left: 0, right: 0, top: 0, bottom: 0};
    for (const layer of layers) {
        const [dx = 0, dy = 0, spread = 0, sigma = 0] = layer.shape ?? [];
        const reach = spread + 3 * sigma;
        left = Math.max(left, reach - dx);
        right = Math.max(right, reach + dx);
        top = Math.max(top, reach - dy);
        bottom = Math.max(bottom, reach + dy);
    }
    // One extra pixel covers the antialiased outer edge of the last layer.
    const pad = value => Math.max(0, Math.ceil(value) + 1);
    return {left: pad(left), right: pad(right), top: pad(top),
        bottom: pad(bottom)};
}


// A 1x1 white texture and the per-layer-count snippet/pipeline templates,
// isolated by Cogl context. The small context cap bounds retained pipelines
// when actors move between contexts.
const MAX_CACHED_CONTEXTS = 4;
const templateCaches = new Map();

function getTemplateCache(context) {
    let cache = templateCaches.get(context);
    if (cache)
        return cache;
    if (templateCaches.size >= MAX_CACHED_CONTEXTS) {
        const [oldContext, oldCache] = templateCaches.entries().next().value;
        oldCache.entries.clear();
        oldCache.texture = null;
        templateCaches.delete(oldContext);
    }
    cache = {
        context,
        texture: null,
        entries: new Map(),
    };
    templateCaches.set(context, cache);
    return cache;
}

function ensureTemplate(context, cornerStyle, layerCount) {
    const style = normalizeCornerStyle(cornerStyle);
    const count = Math.min(MAX_SHADOW_LAYERS, Math.max(0,
        Math.trunc(Number(layerCount) || 0)));
    const cache = getTemplateCache(context);
    const key = `${style}:${count}`;
    let entry = cache.entries.get(key);
    if (entry)
        return entry;
    if (!cache.texture) {
        const pixels = new Uint8Array([255, 255, 255, 255]);
        cache.texture = Cogl.Texture2D.new_from_data(context, 1, 1,
            Cogl.PixelFormat.RGBA_8888, 4, pixels);
    }
    const {declarations, code} = WINDOW_CHROME_SHADERS[style][count];
    const snippet = createSnippet({declarations, code});
    const template = snippet.createPipeline(context);
    template.set_layer_filters(0, Cogl.PipelineFilter.NEAREST,
        Cogl.PipelineFilter.NEAREST);
    template.set_layer_texture(0, cache.texture);
    entry = {context, template, texture: cache.texture, snippet};
    cache.entries.set(key, entry);
    return entry;
}

function shadowSlotForName(name) {
    if (typeof name !== 'string')
        return -1;
    if (name.startsWith('shadowShape'))
        return Number(name.slice('shadowShape'.length));
    if (name.startsWith('shadowColor'))
        return Number(name.slice('shadowColor'.length));
    return -1;
}

/**
 * The analytic shadow + outline fragment shader on a non-offscreen effect.
 * It emits a few textured rectangles (ring strips) through a Cogl pipeline;
 * no offscreen buffer, blur texture or per-layer actor is involved.
 */
export const ChromeEffect = GObject.registerClass(
class ChromeEffect extends Clutter.Effect {
    constructor() {
        super();
        this._uniforms = new Map();
        this._template = null;
        this._snippet = null;
        this._pipeline = null;
        this._pipelineContext = null;
        this._pipelineLayerCount = -1;
        this._pipelineCornerStyle = null;
        this._layerCount = 0;
        this._cornerStyle = 'round';
        this._strips = [];
        this._boxes = [];
        this._lastOpacity = -1;
        this._clipRect = Mtk.Rectangle.new(0, 0, 1, 1);
    }

    setShadowLayerCount(count) {
        const value = Math.min(MAX_SHADOW_LAYERS, Math.max(0,
            Math.trunc(Number(count) || 0)));
        if (value === this._layerCount)
            return;
        this._layerCount = value;
        // Drop slots that the new specialized shader no longer declares, so
        // lowering the layer count cannot leave old colours behind.
        for (let i = value; i < MAX_SHADOW_LAYERS; i++) {
            this._uniforms.delete(`shadowShape${i}`);
            this._uniforms.delete(`shadowColor${i}`);
        }
        this._invalidatePipeline();
    }

    setCornerStyle(cornerStyle) {
        const style = normalizeCornerStyle(cornerStyle);
        if (style === this._cornerStyle)
            return;
        this._cornerStyle = style;
        this._invalidatePipeline();
    }

    _invalidatePipeline() {
        this._pipeline = null;
        this._template = null;
        this._snippet = null;
        this._pipelineContext = null;
        this._pipelineLayerCount = -1;
        this._pipelineCornerStyle = null;
        this._lastOpacity = -1;
    }

    setUniform(name, values) {
        const length = values?.length ?? 0;
        const old = this._uniforms.get(name);
        if (old && old.length === length) {
            let same = true;
            for (let i = 0; i < length; i++) {
                if (old[i] !== (Number(values[i]) || 0)) {
                    same = false;
                    break;
                }
            }
            if (same)
                return;
        }
        const list = new Array(length);
        for (let i = 0; i < length; i++)
            list[i] = Number(values[i]) || 0;
        this._uniforms.set(name, list);
        if (this._pipeline)
            this._upload(this._pipeline, name, list);
    }

    setStrips(strips) {
        const list = strips ?? [];
        this._strips = list;
        const boxes = this._boxes;
        for (let i = 0; i < list.length; i++) {
            let box = boxes[i];
            if (!box) {
                box = new Clutter.ActorBox();
                boxes[i] = box;
            }
            box.init(...list[i].box);
            list[i]._box = box;
        }
    }

    queueRepaint() {
        this.queue_repaint();
    }

    _ensurePipeline(actor) {
        const count = this._layerCount;
        const style = this._cornerStyle;
        // The cached pipeline is invalidated on vfunc_set_actor() and on a
        // layer-count or corner-style change, so the fast path needs no GI
        // context query on every paint.
        if (this._pipeline && this._pipelineLayerCount === count &&
            this._pipelineCornerStyle === style)
            return;
        const context = getCoglContext(actor);
        if (this._pipeline && this._pipelineContext === context &&
            this._pipelineLayerCount === count &&
            this._pipelineCornerStyle === style)
            return;
        const shared = ensureTemplate(context, style, count);
        this._template = shared.template;
        this._snippet = shared.snippet;
        this._pipeline = shared.template.copy();
        this._pipelineContext = context;
        this._pipelineLayerCount = count;
        this._pipelineCornerStyle = style;
        for (const [name, values] of this._uniforms)
            this._upload(this._pipeline, name, values);
        this._lastOpacity = -1;
    }

    _upload(pipeline, name, values) {
        const slot = shadowSlotForName(name);
        if (slot >= 0 && slot >= this._layerCount)
            return;
        this._snippet.setUniform(pipeline, name, values);
    }

    _stripOutsideClip(box, clip) {
        const [x1, y1, x2, y2] = box;
        return clipRectangleOverlap(clip, this._clipRect, x1, y1,
            x2, y2) === Mtk.RegionOverlap.OUT;
    }

    _clipCoversActor(actor, clip) {
        return clipRectangleOverlap(clip, this._clipRect, 0, 0,
            actor.width, actor.height) === Mtk.RegionOverlap.IN;
    }

    vfunc_paint(node, paintContext, flags) {
        const actor = this.get_actor();
        if (!actor || !this._strips.length)
            return;
        try {
            this._ensurePipeline(actor);
        } catch (e) {
            if (!this._pipelineError) {
                this._pipelineError = true;
                debugLog(`[window-tweaks] chrome pipeline failed: ${e}`);
            }
            return;
        }
        if (!this._pipeline)
            return;
        const opacity = (actor.get_paint_opacity?.() ?? 255) / 255;
        if (opacity !== this._lastOpacity) {
            this._lastOpacity = opacity;
            this._upload(this._pipeline, 'paintOpacity', [opacity]);
        }
        // Chrome actors are only translated, never rotated or scaled; clone
        // paints are declined by redrawClip itself.
        const clip = redrawClip(paintContext, actor);
        const coversActor = clip && this._clipCoversActor(actor, clip);
        let pipelineNode = null;
        for (let i = 0; i < this._strips.length; i++) {
            const strip = this._strips[i];
            if (clip && !coversActor &&
                this._stripOutsideClip(strip.box, clip))
                continue;
            if (!pipelineNode) {
                pipelineNode = Clutter.PipelineNode.new(this._pipeline);
                node.add_child(pipelineNode);
            }
            const box = strip._box ?? this._boxes[i];
            pipelineNode.add_texture_rectangle(box, ...strip.uv);
        }
    }

    vfunc_set_actor(actor) {
        this._invalidatePipeline();
        super.vfunc_set_actor(actor);
    }
});

/**
 * The chrome actor of one window. It holds the decorative state (radii,
 * outline, shadow layers), computes the per-side shadow pads and lays out the
 * ring strips around the given decorated window rect.
 */
export class WindowChrome {
    constructor(role = 'frame') {
        this.role = role;
        this.actor = new St.Widget({
            style_class: role === 'csd' ? 'ssd-frame-chrome ssd-frame-csd-chrome' : 'ssd-frame-chrome',
            reactive: false,
            visible: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        this._proxyCornerActors = Array.from({length: 4}, () => {
            const corner = new St.Widget({reactive: false, visible: false});
            this.actor.add_child(corner);
            return corner;
        });
        this.effect = new ChromeEffect();
        this.actor.add_effect(this.effect);
        // The test hook reads the live state through the actor's debug entry.
        this.actor._debug = {windowChrome: this};
        this.state = null;
        this.pads = {left: 0, right: 0, top: 0, bottom: 0};
        this.frameRect = null;
        this._visible = false;
        this._stateVersion = 0;
        this._geometry = {
            x: NaN, y: NaN, width: NaN, height: NaN,
            state: null, texelScale: NaN,
        };
        this._stripStateVersion = -1;
        this._stripWidth = -1;
        this._stripHeight = -1;
        this._actorSize = [0, 0];
        this._texelScale = 1;
        this._proxyActive = false;
    }

    _sameState(state) {
        const old = this.state;
        if (!old)
            return false;
        const cornerStyle = normalizeCornerStyle(state.cornerStyle);
        if (old.cornerStyle !== cornerStyle)
            return false;
        const rawRadii = state.radii;
        for (let i = 0; i < 4; i++) {
            const value = Math.max(0, Number(rawRadii?.[i] ?? 0) || 0);
            if (old.radii[i] !== value)
                return false;
        }
        const rawOutline = state.outlineColor;
        for (let i = 0; i < 4; i++) {
            const value = Math.min(Math.max(
                Number(rawOutline?.[i] ?? 0) || 0, 0), 1);
            if (old.outlineColor[i] !== value)
                return false;
        }
        const outlineWidth = Math.max(0, Number(state.outlineWidth) || 0);
        if (old.outlineWidth !== outlineWidth ||
            old.outlineCss !== (state.outlineCss ?? ''))
            return false;
        const rawLayers = state.layers ?? [];
        const limit = Math.min(rawLayers.length, MAX_SHADOW_LAYERS);
        let accepted = 0;
        for (let i = 0; i < limit; i++) {
            const layer = rawLayers[i];
            if (!layer)
                continue;
            const rawColor = layer.color;
            const alpha = Math.min(Math.max(
                Number(rawColor?.[3] ?? 0) || 0, 0), 1);
            if (alpha <= 0)
                continue;
            const previous = old.layers[accepted];
            if (!previous)
                return false;
            const rawShape = layer.shape;
            for (let j = 0; j < 4; j++) {
                const value = Number(rawShape?.[j] ?? 0) || 0;
                if (previous.shape[j] !== value)
                    return false;
                const colour = j === 3 ? alpha : Math.min(Math.max(
                    Number(rawColor?.[j] ?? 0) || 0, 0), 1);
                if (previous.color[j] !== colour)
                    return false;
            }
            accepted++;
        }
        if (accepted !== old.layers.length)
            return false;
        const active = Boolean(state.active) &&
            (old.hasOutline || accepted > 0);
        return old.active === active;
    }

    _normalizeState(state) {
        const radii = new Array(4);
        for (let i = 0; i < 4; i++)
            radii[i] = Math.max(0, Number(state.radii?.[i] ?? 0) || 0);
        const outlineColor = new Array(4);
        for (let i = 0; i < 4; i++) {
            outlineColor[i] = Math.min(Math.max(
                Number(state.outlineColor?.[i] ?? 0) || 0, 0), 1);
        }
        const outlineWidth = Math.max(0, Number(state.outlineWidth) || 0);
        const rawLayers = state.layers ?? [];
        const layers = [];
        for (let i = 0; i < rawLayers.length &&
            layers.length < MAX_SHADOW_LAYERS; i++) {
            const layer = rawLayers[i];
            if (!layer)
                continue;
            const color = new Array(4);
            for (let j = 0; j < 4; j++) {
                color[j] = Math.min(Math.max(
                    Number(layer.color?.[j] ?? 0) || 0, 0), 1);
            }
            if (color[3] <= 0)
                continue;
            const shape = new Array(4);
            for (let j = 0; j < 4; j++)
                shape[j] = Number(layer.shape?.[j] ?? 0) || 0;
            layers.push({shape, color});
        }
        const hasOutline = outlineColor[3] > 0 && outlineWidth > 0;
        const active = Boolean(state.active) && (hasOutline ||
            layers.length > 0);
        return {
            active,
            cornerStyle: normalizeCornerStyle(state.cornerStyle),
            radii,
            outlineColor,
            outlineCss: state.outlineCss ?? '',
            outlineWidth,
            layers,
            hasOutline,
        };
    }

    /**
     * Replace the analytic Shell effect with a proxy-rendered RGBA texture.
     * The texture uses the same actor rectangle (frame plus shadow pads);
     * transparent interior pixels leave the client untouched.
     */
    setProxyTexture(bytes, width, height) {
        if (!this.actor || !bytes || width <= 0 || height <= 0)
            return false;
        const expected = width * height * 4;
        if (bytes.length < expected) {
            debugLog(`[window-tweaks] proxy texture short ${bytes.length} < ${expected}`);
            return false;
        }
        const context = getCoglContext(this.actor);
        if (!context) {
            debugLog('[window-tweaks] proxy texture: no Cogl context');
            return false;
        }
        const pixels = bytes instanceof Uint8Array
            ? bytes.subarray(0, expected) : new Uint8Array(bytes, 0, expected);
        const texture = Cogl.Texture2D.new_from_data(context, width, height,
            Cogl.PixelFormat.RGBA_8888, width * 4, pixels);
        const content = Clutter.TextureContent.new_from_texture(texture, null);
        this._clearProxyCornerTextures();
        this.actor.set_content(content);
        if (!this._proxyActive) {
            try {
                this.actor.remove_effect(this.effect);
                this._proxyActive = true;
            } catch (_e) {
                // keep the effect if the actor is being disposed
            }
        }
        return true;
    }

    setProxyCornerTexture(bytes, width, height, cornerIndex) {
        const corner = this._proxyCornerActors?.[cornerIndex];
        if (!corner || !bytes || width <= 0 || height <= 0)
            return false;
        const expected = width * height * 4;
        if (bytes.length < expected) {
            debugLog(`[window-tweaks] proxy corner texture short ${bytes.length} < ${expected}`);
            return false;
        }
        const context = getCoglContext(this.actor);
        if (!context) {
            debugLog('[window-tweaks] proxy corner: no Cogl context');
            return false;
        }
        const pixels = bytes instanceof Uint8Array
            ? bytes.subarray(0, expected) : new Uint8Array(bytes, 0, expected);
        const texture = Cogl.Texture2D.new_from_data(context, width, height,
            Cogl.PixelFormat.RGBA_8888, width * 4, pixels);
        corner.set_content(Clutter.TextureContent.new_from_texture(texture, null));
        this._updateProxyCornerGeometry();
        return true;
    }

    _clearProxyCornerTextures() {
        let changed = false;
        for (const corner of this._proxyCornerActors ?? []) {
            if (!corner.get_content?.())
                continue;
            corner.set_content(null);
            corner.visible = false;
            changed = true;
        }
        return changed;
    }

    _updateProxyCornerGeometry() {
        const rect = this.frameRect;
        const radii = this.state?.radii ?? [];
        for (let index = 0; index < 4; index++) {
            const corner = this._proxyCornerActors?.[index];
            if (!corner)
                continue;
            const radius = Math.max(0, Number(radii[index]) || 0);
            if (!rect || radius <= 0 || !corner.get_content?.()) {
                corner.visible = false;
                continue;
            }
            const right = index === 1 || index === 2;
            const bottom = index === 2 || index === 3;
            const x = this.pads.left + (right ? rect.width - radius : 0);
            const y = this.pads.top + (bottom ? rect.height - radius : 0);
            corner.set_position(x, y);
            corner.set_size(radius, radius);
            corner.visible = true;
        }
    }

    /**
     * Drop a proxy-rendered texture and restore the analytic Shell effect.
     */
    clearProxyTexture() {
        if (!this.actor) {
            this._proxyActive = false;
            return false;
        }
        let changed = false;
        changed = this._clearProxyCornerTextures() || changed;
        try {
            if (this.actor.get_content?.()) {
                this.actor.set_content(null);
                changed = true;
            }
        } catch (_e) {
            // actor is being disposed
        }
        if (this._proxyActive) {
            changed = true;
            this._proxyActive = false;
            try {
                const effects = this.actor.get_effects?.() ?? [];
                if (this.effect && !effects.includes(this.effect))
                    this.actor.add_effect(this.effect);
            } catch (_e) {
                // keep the effect if the actor is being disposed
            }
        }
        if (!changed)
            return false;
        try {
            this.effect?.queueRepaint?.();
        } catch (_e) {
            // already disposed
        }
        return true;
    }

    /**
     * @param {{active?: boolean, radii?: number[],
     *   outlineColor?: number[], outlineCss?: string, outlineWidth?: number,
     *   layers?: Array<{shape: number[], color: number[]}>}} state
     */
    setState(state) {
        if (this._sameState(state))
            return false;
        const next = this._normalizeState(state);
        this.state = next;
        this._stateVersion++;
        this.pads = next.active
            ? shadowReach(next.layers)
            : {left: 0, right: 0, top: 0, bottom: 0};
        this._uploadState();
        this._updateGeometry();
        this._updateProxyCornerGeometry();
        return true;
    }

    _uploadState() {
        const state = this.state;
        if (!state)
            return;
        const effect = this.effect;
        const count = state.layers.length;
        effect.setShadowLayerCount(count);
        effect.setCornerStyle(state.cornerStyle);
        effect.setUniform('radii', state.radii);
        effect.setUniform('outlineColor', state.outlineColor);
        effect.setUniform('outlineWidth', [state.outlineWidth]);
        effect.setUniform('shadowOpacity', [count ? 1 : 0]);
        for (let i = 0; i < count; i++) {
            const layer = state.layers[i];
            effect.setUniform(`shadowShape${i}`, layer.shape);
            effect.setUniform(`shadowColor${i}`, layer.color);
        }
    }

    /**
     * Place the actor around a decorated window rect. The actor is expanded
     * by the shadow pads; the window rect itself stays at frameRect.
     *
     * @param {{x: number, y: number, width: number, height: number}} rect
     * @param {{texelScale?: number}} [options]
     */
    layout(rect, options = {}) {
        const frame = this.frameRect ?? {
            x: 0, y: 0, width: 0, height: 0,
        };
        frame.x = rect.x;
        frame.y = rect.y;
        frame.width = rect.width;
        frame.height = rect.height;
        this.frameRect = frame;
        this._texelScale = Number(options.texelScale) || 1;
        const changed = this._updateGeometry();
        this._updateProxyCornerGeometry();
        return changed;
    }

    _updateGeometry() {
        const rect = this.frameRect;
        const state = this.state;
        if (!rect || !state) {
            damageActor(this.actor);
            this.actor.visible = false;
            this.effect.enabled = false;
            return false;
        }
        const pads = this.pads;
        const x = Math.round(rect.x) - pads.left;
        const y = Math.round(rect.y) - pads.top;
        const width = Math.max(1, Math.round(rect.width) + pads.left +
            pads.right);
        const height = Math.max(1, Math.round(rect.height) + pads.top +
            pads.bottom);
        const geometry = this._geometry;
        if (geometry.x === x && geometry.y === y &&
            geometry.width === width && geometry.height === height &&
            geometry.state === state &&
            geometry.texelScale === this._texelScale)
            return false;
        geometry.x = x;
        geometry.y = y;
        geometry.width = width;
        geometry.height = height;
        geometry.state = state;
        geometry.texelScale = this._texelScale;
        // The size is only set when it changes; moves update the fixed origin
        // (the BindConstraint replaces it during allocation).
        if (this._actorSize[0] !== width || this._actorSize[1] !== height) {
            this._actorSize[0] = width;
            this._actorSize[1] = height;
            this.actor.set_size(width, height);
        }
        this.actor.set_position(x, y);
        const effect = this.effect;
        effect.setUniform('actorSize', [width, height]);
        effect.setUniform('windowOffset', [rect.x - x, rect.y - y]);
        effect.setUniform('windowSize', [rect.width, rect.height]);
        effect.setUniform('texelScale', [this._texelScale]);
        if (this._stripStateVersion !== this._stateVersion ||
            this._stripWidth !== width || this._stripHeight !== height) {
            this._stripStateVersion = this._stateVersion;
            this._stripWidth = width;
            this._stripHeight = height;
            effect.setStrips(this._buildStrips(width, height, state));
        }
        this._applyVisibility();
        this._updateProxyCornerGeometry();
        if (this.actor.visible)
            effect.queueRepaint();
        return true;
    }

    _applyVisibility() {
        const visible = this._visible && Boolean(this.state?.active) &&
            this.effect._strips.length > 0;
        if (this.actor.visible && !visible)
            damageActor(this.actor);
        this.actor.visible = visible;
        this.effect.enabled = visible;
    }

    _buildStrips(width, height, state) {
        if (!state.active || (state.layers.length === 0 &&
            !state.hasOutline))
            return [];
        const rects = buildChromeStrips(width, height, this.pads,
            state.radii, state.outlineWidth);
        return rects.map(([x1, y1, x2, y2]) => ({
            box: [x1, y1, x2, y2],
            uv: [x1 / width, y1 / height, x2 / width, y2 / height],
        }));
    }

    setVisible(visible) {
        const value = Boolean(visible);
        if (value === this._visible)
            return;
        this._visible = value;
        this._applyVisibility();
        if (this.actor.visible)
            this.effect.queueRepaint();
    }

    get active() {
        return Boolean(this.state?.active);
    }

    /**
     * Keep this window's chrome directly above the given actor (the upper of
     * the client and the frame/titlebar) and below every higher window.
     */
    restackAbove(anchor) {
        const actor = this.actor;
        const parent = actor.get_parent();
        if (!parent || parent !== global.window_group || !anchor ||
            anchor.get_parent() !== parent)
            return;
        const children = parent.get_children();
        const index = children.indexOf(actor);
        const anchorIndex = children.indexOf(anchor);
        if (index < 0 || anchorIndex < 0 || index === anchorIndex + 1)
            return;
        try {
            parent.set_child_above_sibling(actor, anchor);
        } catch (_e) {
            // Window actors move between groups during overview transitions.
        }
    }

    destroy() {
        if (this.effect)
            this.effect._invalidatePipeline();
        if (this.actor) {
            damageActor(this.actor);
            if (this.actor._debug?.windowChrome === this)
                delete this.actor._debug.windowChrome;
            this.actor.destroy();
        }
        this.actor = null;
        this.effect = null;
        this.state = null;
    }
}
