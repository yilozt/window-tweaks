// One rounded GPU surface drawn by a Clutter.Effect.
//
// The titlebar fill, partition bands, hover capsule pills and compact handle
// use this instead of per-sample St CSS: a single analytic fragment shader
// paints the rounded rectangle, its border, bottom separator and theme
// shadow, then continues painting the actor's children. Geometry and colours
// are uniforms, so a sampled palette changes cost one small pipeline node and
// no CSS cascade/theme-node churn.
//
// The rounded-rect and box-shadow math is shared with WindowChrome; the
// shader templates are cached per Cogl context and corner style.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';

import {getCoglContext} from '../compat/shell.js';
import {normalizeCornerStyle} from '../core/cornerStyle.js';
import {createSnippet} from '../compat/render.js';
import {debugLog} from '../infra/log.js';
import {SURFACE_SHADERS} from './surfaceShader.js';

const MAX_CACHED_CONTEXTS = 4;
const EMPTY = [0, 0, 0, 0];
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
    cache = {context, texture: null, entries: new Map()};
    templateCaches.set(context, cache);
    return cache;
}

function templateFor(context, style) {
    const cache = getTemplateCache(context);
    let entry = cache.entries.get(style);
    if (entry)
        return entry;
    if (!cache.texture) {
        const pixels = new Uint8Array([255, 255, 255, 255]);
        cache.texture = Cogl.Texture2D.new_from_data(context, 1, 1,
            Cogl.PixelFormat.RGBA_8888, 4, pixels);
    }
    const {declarations, code} = SURFACE_SHADERS[style];
    const snippet = createSnippet({declarations, code});
    const template = snippet.createPipeline(context);
    template.set_layer_filters(0, Cogl.PipelineFilter.NEAREST,
        Cogl.PipelineFilter.NEAREST);
    template.set_layer_texture(0, cache.texture);
    entry = {context, template, texture: cache.texture, snippet};
    cache.entries.set(style, entry);
    return entry;
}

function sameValues(a, b) {
    if (a === b)
        return true;
    if (!a || !b || a.length !== b.length)
        return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i])
            return false;
    }
    return true;
}

function numbers(values, length) {
    const out = new Array(length);
    for (let i = 0; i < length; i++)
        out[i] = Number(values?.[i] ?? EMPTY[i]) || 0;
    return out;
}

/**
 * Analytic rounded surface effect. All lengths are actor-local logical
 * pixels; colours are straight `[r, g, b, a]` in 0..1.
 */
export const SurfaceEffect = GObject.registerClass(
class SurfaceEffect extends Clutter.Effect {
    constructor() {
        super();
        this._uniforms = new Map();
        this._state = {
            radii: [0, 0, 0, 0],
            fill: [0, 0, 0, 0],
            border: [0, 0, 0, 0],
            borderWidth: 0,
            separator: [0, 0, 0, 0],
            separatorHeight: 0,
            shadow: [0, 0, 0, 0],
            shadowShape: [0, 0, 0, 0],
            texelScale: 0,
            sampledFill: 0,
        };
        this._cornerStyle = 'round';
        this._template = null;
        this._pipeline = null;
        this._pipelineContext = null;
        this._pipelineStyle = null;
        this._lastOpacity = -1;
        this._lastActorSize = null;
        this._sampleSource = null;
        this._whiteTexture = null;
        this._boundTexture = null;
        this._lastSampledMode = -1;
        this._paintCount = 0;
        this._box = new Clutter.ActorBox();
        this._failed = false;
    }

    /**
     * Update the painted surface. Omitted fields keep their previous value;
     * pass `radii/fill/...` arrays of the documented lengths. Returns whether
     * anything changed.
     */
    setSurface({
        radii, fill, border, borderWidth, separator, separatorHeight,
        shadow, shadowShape, texelScale, cornerStyle, sampledFill,
    } = {}) {
        let changed = false;
        const state = this._state;
        const next = (name, values, length) => {
            if (values === undefined)
                return;
            const list = numbers(values, length);
            if (sameValues(state[name], list))
                return;
            state[name] = list;
            changed = true;
        };
        if (cornerStyle !== undefined) {
            const style = normalizeCornerStyle(cornerStyle);
            if (style !== this._cornerStyle) {
                this._cornerStyle = style;
                changed = true;
                this._pipeline = null;
                this._template = null;
                this._pipelineContext = null;
                this._pipelineStyle = null;
            }
        }
        next('radii', radii, 4);
        next('fill', fill, 4);
        next('border', border, 4);
        if (borderWidth !== undefined) {
            const value = Math.max(0, Number(borderWidth) || 0);
            if (value !== state.borderWidth) {
                state.borderWidth = value;
                changed = true;
            }
        }
        next('separator', separator, 4);
        if (separatorHeight !== undefined) {
            const value = Math.max(0, Number(separatorHeight) || 0);
            if (value !== state.separatorHeight) {
                state.separatorHeight = value;
                changed = true;
            }
        }
        next('shadow', shadow, 4);
        next('shadowShape', shadowShape, 4);
        if (texelScale !== undefined) {
            const value = Math.max(0, Number(texelScale) || 0);
            if (value !== state.texelScale) {
                state.texelScale = value;
                changed = true;
            }
        }
        if (sampledFill !== undefined) {
            const value = Math.min(2, Math.max(0,
                Math.trunc(Number(sampledFill) || 0)));
            if (value !== state.sampledFill) {
                state.sampledFill = value;
                changed = true;
            }
        }
        if (!changed)
            return false;
        this._syncUniforms();
        if (this._pipeline)
            this._uploadAll(this._pipeline);
        this.queue_repaint();
        return true;
    }

    _syncUniforms() {
        const state = this._state;
        this._uniforms.set('radii', [...state.radii]);
        this._uniforms.set('fillColor', [...state.fill]);
        this._uniforms.set('borderColor', [...state.border]);
        this._uniforms.set('borderWidth', [state.borderWidth]);
        this._uniforms.set('separatorColor', [...state.separator]);
        this._uniforms.set('separatorHeight', [state.separatorHeight]);
        this._uniforms.set('shadowColor', [...state.shadow]);
        this._uniforms.set('shadowShape', [...state.shadowShape]);
    }

    _uploadAll(pipeline) {
        for (const [name, values] of this._uniforms)
            this._snippet.setUniform(pipeline, name, values);
    }

    /** Share the GPU top-band average texture with this surface. */
    setSampleSource(source) {
        this._sampleSource = source ?? null;
    }

    _ensurePipeline(actor) {
        if (this._pipeline && this._pipelineStyle === this._cornerStyle &&
            this._pipelineContext)
            return true;
        const context = getCoglContext(actor);
        if (!context)
            return false;
        const shared = templateFor(context, this._cornerStyle);
        this._template = shared.template;
        this._snippet = shared.snippet;
        this._pipeline = shared.template.copy();
        this._whiteTexture = shared.texture;
        this._pipelineContext = context;
        this._pipelineStyle = this._cornerStyle;
        this._boundTexture = null;
        this._lastSampledMode = -1;
        this._lastActorSize = null;
        this._uploadAll(this._pipeline);
        this._lastOpacity = -1;
        return true;
    }

    _hasShape() {
        const state = this._state;
        return state.fill[3] > 0.001 ||
            (state.borderWidth > 0.001 && state.border[3] > 0.001) ||
            (state.separatorHeight > 0.001 && state.separator[3] > 0.001) ||
            state.shadow[3] > 0.001;
    }

    vfunc_paint(node, paintContext, _flags) {
        this._paintCount++;
        const actor = this.get_actor();
        if (!actor)
            return;
        if (!this._hasShape()) {
            node.add_child(Clutter.ActorNode.new(actor, -1));
            return;
        }
        let ready = false;
        try {
            ready = this._ensurePipeline(actor);
        } catch (e) {
            if (!this._failed) {
                this._failed = true;
                debugLog(`[window-tweaks] surface pipeline failed: ${e}`);
            }
        }
        if (!ready) {
            node.add_child(Clutter.ActorNode.new(actor, -1));
            return;
        }
        const state = this._state;
        let sampledMode = state.sampledFill;
        let sampledTexture = null;
        if (sampledMode > 0 && this._sampleSource?.valid)
            sampledTexture = this._sampleSource.averageTexture ?? null;
        if (!sampledTexture)
            sampledMode = 0;
        if (this._boundTexture !== sampledTexture) {
            this._boundTexture = sampledTexture;
            this._pipeline.set_layer_texture(0,
                sampledTexture ?? this._whiteTexture);
            // Replacing a layer texture resets copied snippet uniforms.
            this._uploadAll(this._pipeline);
            this._lastOpacity = -1;
            this._lastScale = NaN;
            this._lastSampledMode = -1;
            this._lastActorSize = null;
        }
        if (this._lastSampledMode !== sampledMode) {
            this._lastSampledMode = sampledMode;
            this._snippet.setUniform(this._pipeline, 'sampledFillMode',
                [sampledMode]);
        }
        const opacity = (actor.get_paint_opacity?.() ?? 255) / 255;
        if (opacity !== this._lastOpacity) {
            this._lastOpacity = opacity;
            this._snippet.setUniform(this._pipeline, 'paintOpacity',
                [opacity]);
        }
        const actorWidth = Math.max(1, actor.width);
        const actorHeight = Math.max(1, actor.height);
        const size = this._lastActorSize;
        if (!size || size[0] !== actorWidth || size[1] !== actorHeight) {
            this._lastActorSize = [actorWidth, actorHeight];
            this._snippet.setUniform(this._pipeline, 'actorSize',
                this._lastActorSize);
        }
        let scale = state.texelScale;
        if (!(scale > 0))
            scale = actor.get_resource_scale?.() || 1;
        if (this._lastScale !== scale) {
            this._lastScale = scale;
            this._snippet.setUniform(this._pipeline, 'texelScale', [scale]);
        }
        const shadow = state.shadow;
        const shape = state.shadowShape;
        let pad = 0;
        if (shadow[3] > 0.001) {
            pad = Math.max(0, Math.abs(shape[0])) + shape[2] +
                4 * Math.max(0, shape[3]) + 2;
            pad = Math.ceil(pad);
        }
        const x1 = -pad;
        const y1 = -pad;
        const x2 = actorWidth + pad;
        const y2 = actorHeight + pad;
        const box = this._box;
        box.init(x1, y1, x2, y2);
        const pipelineNode = Clutter.PipelineNode.new(this._pipeline);
        node.add_child(pipelineNode);
        pipelineNode.add_texture_rectangle(box,
            x1 / actorWidth, y1 / actorHeight,
            x2 / actorWidth, y2 / actorHeight);
        // Paint children after the surface. ActorNode continues the effect
        // chain and then paints the actor's children.
        node.add_child(Clutter.ActorNode.new(actor, -1));
    }

    vfunc_set_actor(actor) {
        this._pipeline = null;
        this._template = null;
        this._pipelineContext = null;
        this._pipelineStyle = null;
        this._lastOpacity = -1;
        this._lastScale = NaN;
        this._lastActorSize = null;
        this._whiteTexture = null;
        this._boundTexture = null;
        this._lastSampledMode = -1;
        super.vfunc_set_actor(actor);
    }
});
