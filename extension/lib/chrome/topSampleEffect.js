// GPU-only sampling of a window's top content band.
//
// Attached as the innermost effect on the client actor while automatic colour
// sampling is active. On a dirty paint whose damage touches the sampled band
// (throttled to the GPU capture cadence, with a trailing repaint queued for a
// skipped one-off damage frame), the effect paints the actor's raw content
// into a small persistent offscreen texture (window width x sampled band
// height), then reduces that texture to a 1 x 1 average texture on the GPU.
// The titlebar SurfaceEffect samples the 1 x 1 texture directly, so continuous
// video/photo content updates the titlebar background without a strip
// GPU->CPU readback.
//
// The sampled band matches the CPU sampler: skip CONTENT_SAMPLE_EDGE logical
// pixels at the top edge, take CONTENT_SAMPLE_BAND logical pixels. The CPU
// sampler remains the fallback when this effect cannot paint (square/fullscreen
// content effects off, clone paints, contexts without Cogl offscreen).

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';

import {getCoglContext} from '../compat/shell.js';
import {createSnippet} from '../compat/render.js';
import {CONTENT_SAMPLE_BAND, CONTENT_SAMPLE_EDGE,
    GPU_CAPTURE_INTERVAL_MS} from '../color/sampleCadence.js';
import {compositeTextureToPixbuf} from '../color/topStripGpu.js';
import {debugLog} from '../infra/log.js';
import {clipTouchesBand, redrawClip} from './paintClip.js';
import {TOP_SAMPLE_REDUCE_SHADER} from './topSampleShader.js';

const DEFAULT_EDGE = CONTENT_SAMPLE_EDGE;
const DEFAULT_BAND = CONTENT_SAMPLE_BAND;

let failureLogged = false;

function logFailure(message, error) {
    if (failureLogged)
        return;
    failureLogged = true;
    debugLog(`[window-tweaks] top sample: ${message}: ${error}`);
}

function newSurface(context, width, height) {
    const texture = Cogl.Texture2D.new_with_size(context, width, height);
    texture.set_components(Cogl.TextureComponents.RGBA);
    texture.allocate();
    const framebuffer = Cogl.Offscreen.new_with_texture(texture);
    if (!framebuffer.allocate())
        throw new Error(`could not allocate ${width}x${height} target`);
    if (typeof framebuffer.set_viewport === 'function')
        framebuffer.set_viewport(0, 0, width, height);
    framebuffer.orthographic(0, 0, width, height, -1, 1);
    return {texture, framebuffer, width, height};
}

export const TopSampleEffect = GObject.registerClass(
class TopSampleEffect extends Clutter.Effect {
    constructor(edge = DEFAULT_EDGE, band = DEFAULT_BAND) {
        super();
        this._edge = Number(edge) || DEFAULT_EDGE;
        this._band = Number(band) || DEFAULT_BAND;
        this._context = null;
        this._capture = null;
        this._average = null;
        this._reduceSnippet = null;
        this._reducePipeline = null;
        this._layerPipeline = null;
        this._unitBox = new Clutter.ActorBox();
        this._clipProbe = {x: 0, y: 0, width: 1, height: 1};
        this._valid = false;
        this._revision = 0;
        this._updateCallback = null;
        this._lastCaptureAt = 0;
        this._projectionKey = '';
        this._captureInterval = GPU_CAPTURE_INTERVAL_MS * 1000;
        this._pendingCapture = false;
        this._trailingId = 0;
    }

    /** Called after each GPU capture so GPU-filled titlebars repaint. */
    setUpdateCallback(callback) {
        this._updateCallback = typeof callback === 'function'
            ? callback : null;
    }

    /** The 1 x 1 average texture, or null before the first capture. */
    get averageTexture() {
        return this._valid ? this._average?.texture ?? null : null;
    }

    /** Whether the average texture reflects the current sampled band. */
    get valid() {
        return Boolean(this._valid && this._average);
    }

    /** Monotonic counter incremented for each captured frame (tests/debug). */
    get revision() {
        return this._revision;
    }

    get edge() {
        return this._edge;
    }

    get band() {
        return this._band;
    }

    _cancelTrailingCapture() {
        if (this._trailingId) {
            GLib.source_remove(this._trailingId);
            this._trailingId = 0;
        }
        this._pendingCapture = false;
    }

    _armTrailingCapture(actor, nowUs) {
        if (this._trailingId)
            return;
        const remainingUs = this._captureInterval -
            (nowUs - this._lastCaptureAt);
        const delay = Math.max(1, Math.ceil(remainingUs / 1000));
        this._trailingId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay,
            () => {
                this._trailingId = 0;
                if (!this._pendingCapture || !this.get_actor())
                    return GLib.SOURCE_REMOVE;
                this._pendingCapture = false;
                try {
                    actor.queue_redraw();
                } catch (_e) {
                    // the actor is closing
                }
                return GLib.SOURCE_REMOVE;
            });
    }

    /** Read the 1 x 1 average back for the slow foreground/contrast refresh. */
    async readAverage() {
        if (!this.valid || !this._average?.texture)
            return null;
        try {
            const pixbuf = await compositeTextureToPixbuf(
                this._average.texture, 1, 1);
            const pixels = pixbuf.get_pixels();
            const channels = pixbuf.get_n_channels();
            return {
                r: pixels[0] ?? 0,
                g: pixels[channels > 1 ? 1 : 0] ?? 0,
                b: pixels[channels > 2 ? 2 : 0] ?? 0,
                a: channels > 3 ? pixels[3] : 255,
            };
        } catch (e) {
            logFailure('average readback failed', e);
            return null;
        }
    }

    /** Drop cached GPU targets; the next paint allocates fresh ones. */
    reset() {
        this._cancelTrailingCapture();
        this._lastCaptureAt = 0;
        this._capture = null;
        this._average = null;
        this._valid = false;
        this._context = null;
        this._reduceSnippet = null;
        this._reducePipeline = null;
        this._layerPipeline = null;
        this._projectionKey = '';
        this.queue_repaint();
    }

    vfunc_set_actor(actor) {
        this.reset();
        super.vfunc_set_actor(actor);
    }

    _ensurePipeline(context) {
        if (this._reducePipeline && this._context === context)
            return;
        const snippet = createSnippet(TOP_SAMPLE_REDUCE_SHADER);
        const pipeline = snippet.createPipeline(context);
        pipeline.set_layer_filters(0, Cogl.PipelineFilter.LINEAR,
            Cogl.PipelineFilter.LINEAR);
        pipeline.set_layer_wrap_mode(0, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
        snippet.setUniform(pipeline, 'captureSize', [16, 4]);
        this._reduceSnippet = snippet;
        this._reducePipeline = pipeline;
        this._layerPipeline = Cogl.Pipeline.new(context);
        this._context = context;
        this._capture = null;
        this._average = null;
        this._valid = false;
    }

    _targetGeometry(actor) {
        const scale = Math.max(1, actor.get_resource_scale?.() || 1);
        return {
            scale,
            width: Math.max(1, Math.ceil((actor.width || 0) * scale)),
            height: Math.max(1, Math.ceil(this._band * scale)),
        };
    }

    _targetsCurrent(actor) {
        if (!this._capture || !this._average)
            return false;
        const {width, height} = this._targetGeometry(actor);
        return this._capture.width === width &&
            this._capture.height === height &&
            this._capture.context === this._context;
    }

    _ensureTargets(context, actor) {
        const {scale, width, height} = this._targetGeometry(actor);
        if (this._capture?.context === context &&
            this._capture.width === width &&
            this._capture.height === height &&
            this._average?.context === context)
            return scale;
        this._ensurePipeline(context);
        const capture = newSurface(context, width, height);
        const average = newSurface(context, 1, 1);
        capture.context = context;
        average.context = context;
        this._capture = capture;
        this._average = average;
        this._reducePipeline.set_layer_texture(0, capture.texture);
        this._projectionKey = '';
        this._valid = false;
        return scale;
    }

    _prepareProjection(actor, scale) {
        const key = `${scale}:${this._edge}`;
        if (this._projectionKey === key)
            return;
        const capture = this._capture;
        const matrix = new Graphene.Matrix().init_scale(scale, scale, 1);
        matrix.translate(new Graphene.Point3D({
            x: 0,
            y: -this._edge * scale,
            z: 0,
        }));
        capture.framebuffer.set_modelview_matrix(matrix);
        this._average.framebuffer.set_modelview_matrix(
            new Graphene.Matrix().init_identity());
        this._projectionKey = key;
    }

    _addCaptureNodes(node, actor) {
        const captureLayer = Clutter.LayerNode.new_to_framebuffer(
            this._capture.framebuffer, this._layerPipeline);
        node.add_child(captureLayer);
        captureLayer.add_child(Clutter.ActorNode.new(actor, 255));

        const averageLayer = Clutter.LayerNode.new_to_framebuffer(
            this._average.framebuffer, this._layerPipeline);
        node.add_child(averageLayer);
        const pass = Clutter.PipelineNode.new(this._reducePipeline);
        this._unitBox.init(0, 0, 1, 1);
        pass.add_texture_rectangle(this._unitBox, 0, 0, 1, 1);
        averageLayer.add_child(pass);
    }

    _touchesBand(paintContext, actor) {
        const clip = redrawClip(paintContext, actor);
        return clipTouchesBand(clip, this._clipProbe,
            Math.max(1, actor.width || 0), this._edge, this._band);
    }

    vfunc_paint(node, paintContext, flags) {
        const actor = this.get_actor();
        if (!actor)
            return;
        try {
            const inClone = actor.is_in_clone_paint?.() ?? false;
            if (!inClone && actor.width > 0 && actor.height > 0) {
                const dirty =
                    (flags & Clutter.EffectPaintFlags.ACTOR_DIRTY) !== 0;
                const nowUs = GLib.get_monotonic_time();
                const due = nowUs - this._lastCaptureAt >=
                    this._captureInterval;
                const needed = !this.valid ||
                    !this._targetsCurrent(actor) ||
                    (dirty && this._touchesBand(paintContext, actor));
                if (needed && (due || !this.valid ||
                    !this._targetsCurrent(actor))) {
                    const fb = paintContext.get_framebuffer?.();
                    const context = fb?.get_context?.() ??
                        getCoglContext(actor);
                    if (context) {
                        this._cancelTrailingCapture();
                        const scale = this._ensureTargets(context, actor);
                        this._prepareProjection(actor, scale);
                        this._addCaptureNodes(node, actor);
                        this._valid = true;
                        this._revision++;
                        this._lastCaptureAt = nowUs;
                        try {
                            this._updateCallback?.();
                        } catch (_e) {
                            // a closed frame may already be gone
                        }
                    } else {
                        this._valid = false;
                    }
                } else if (needed) {
                    this._pendingCapture = true;
                    this._armTrailingCapture(actor, nowUs);
                }
            }
        } catch (e) {
            this._valid = false;
            logFailure('capture failed', e);
        }
        // Continue the normal actor paint after the capture passes. When this
        // effect is the last effect on the actor, ActorNode paints the raw
        // client content; the later titlebar SurfaceEffect samples the 1 x 1
        // average texture bound above.
        node.add_child(Clutter.ActorNode.new(actor, -1));
    }
});
