// GPU-only sampling of a window's top content band.
//
// Attached as the innermost effect on the client actor while automatic colour
// sampling is active. On real client surface damage whose paint touches the
// sampled band (throttled to the GPU capture cadence, with a trailing repaint
// queued for a skipped one-off damage frame), the effect paints the window's
// own shaped texture into a small persistent offscreen texture (window width x
// sampled band height), then reduces that texture into one of two persistent
// 1 x 1 average targets on the GPU. Painting the shaped texture through a
// hidden proxy actor excludes the embedded decoration frame and compositor
// background blur, which would otherwise mix the stage behind the window into
// the sample. The titlebar always samples the published front target while a
// capture writes the back target, so it never reads a texture being rendered
// in the same frame. Before reduction the back target receives a GPU blit of
// the front target; the premultiplied reduction then replaces it on alpha 1
// and leaves it untouched on alpha 0. Empty captures therefore retain the
// previous GPU colour without falling back to the CPU palette, and the swap
// happens after the frame via an idle publish. Continuous video/photo content
// updates the titlebar background without a strip GPU->CPU readback.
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
        // Two 1 x 1 average targets: titlebar surfaces sample the published
        // front target while the next capture renders into the back target.
        // The swap happens after the frame, so a titlebar can never sample a
        // texture that is being overwritten or was just cleared.
        this._averages = [];
        this._frontIndex = 0;
        this._backIndex = 1;
        this._reduceSnippet = null;
        this._reducePipeline = null;
        this._layerPipeline = null;
        this._unitBox = new Clutter.ActorBox();
        this._clipProbe = {x: 0, y: 0, width: 1, height: 1};
        this._valid = false;
        this._revision = 0;
        this._updateCallback = null;
        this._excludedActor = null;
        this._lastCaptureAt = 0;
        this._forceCapture = false;
        this._projectionKey = '';
        this._captureInterval = GPU_CAPTURE_INTERVAL_MS * 1000;
        this._pendingCapture = false;
        this._trailingId = 0;
        this._publishId = 0;
        this._publishPending = false;
        this._capturedSurfaces = 0;
        this._excludedSkipped = false;
        this._surfaceDamage = false;
        this._damageTracked = false;
        this._proxyTexture = null;
        this._proxyWidth = 0;
        this._proxyHeight = 0;
        this._surfaceProxy = new Clutter.Actor({
            reactive: false,
            opacity: 0,
        });
    }

    /** Called after each GPU capture so GPU-filled titlebars repaint. */
    setUpdateCallback(callback) {
        this._updateCallback = typeof callback === 'function'
            ? callback : null;
    }

    /**
     * The embedded frame child must not leak an overlay titlebar or sliding
     * bar into the captured client band. It also hosts the hidden proxy actor
     * that paints the window's shaped texture, so the proxy is mapped and
     * allocated without changing the frame's visibility during stage paint.
     */
    setExcludedActor(actor) {
        this._excludedActor = actor ?? null;
        this._syncSurfaceProxy();
    }

    /**
     * Gate recapture on real client surface damage once the window's damaged
     * signal is connected. Internal titlebar repaints also dirty the client
     * actor, so treating their redraw clip as damage would recapture forever.
     */
    setDamageTracking(tracked) {
        const next = Boolean(tracked);
        if (this._damageTracked === next)
            return;
        this._damageTracked = next;
        if (!next)
            this._surfaceDamage = false;
    }

    /** Note a client surface damage event; internal chrome repaints omit it. */
    noteSurfaceDamage() {
        this._surfaceDamage = true;
    }

    _syncSurfaceProxy() {
        if (!this._surfaceProxy)
            return;
        const parent = this._excludedActor;
        if (parent && this._surfaceProxy.get_parent?.() !== parent) {
            try {
                parent.add_child(this._surfaceProxy);
            } catch (_e) {
                // the frame actor is going away
            }
        } else if (!parent && this._surfaceProxy.get_parent?.()) {
            try {
                this._surfaceProxy.get_parent().remove_child(this._surfaceProxy);
            } catch (_e) {
                // the frame actor is already disposed
            }
        }
    }

    /** The published 1 x 1 average texture, or null before the first capture. */
    get averageTexture() {
        if (!this._valid)
            return null;
        return this._averages[this._frontIndex]?.texture ?? null;
    }

    /** Whether a completed GPU capture has been published. */
    get valid() {
        return Boolean(this._valid && this._averages[this._frontIndex]);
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

    /** Number of visible client surface children painted by the last capture. */
    get captureSurfaceCount() {
        return this._capturedSurfaces;
    }

    /** Whether the embedded frame child was present and excluded. */
    get excludedSkipped() {
        return this._excludedSkipped;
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
        const texture = this.averageTexture;
        if (!this.valid || !texture)
            return null;
        try {
            const pixbuf = await compositeTextureToPixbuf(texture, 1, 1);
            const pixels = pixbuf.get_pixels();
            const channels = pixbuf.get_n_channels();
            const alpha = channels > 3 ? pixels[3] : 255;
            // The average target starts transparent until the first capture
            // has written an opaque colour; an empty sample leaves it alone.
            if (alpha < 128)
                return null;
            return {
                r: pixels[0] ?? 0,
                g: pixels[channels > 1 ? 1 : 0] ?? 0,
                b: pixels[channels > 2 ? 2 : 0] ?? 0,
                a: alpha,
            };
        } catch (e) {
            logFailure('average readback failed', e);
            return null;
        }
    }

    _cancelPublish() {
        if (this._publishId) {
            GLib.source_remove(this._publishId);
            this._publishId = 0;
        }
        this._publishPending = false;
    }

    /**
     * Temporarily stop capturing without discarding the last published
     * average texture. Reattaching reuses that colour until a fresh capture
     * lands, instead of flashing the CPU palette.
     */
    suspend() {
        this._cancelTrailingCapture();
        this._cancelPublish();
        this._lastCaptureAt = 0;
        this._capture = null;
        this._surfaceDamage = false;
        this._projectionKey = '';
        this._forceCapture = true;
        this.queue_repaint();
    }

    /** Drop cached GPU targets; the next paint allocates fresh ones. */
    reset() {
        this._cancelTrailingCapture();
        this._cancelPublish();
        this._lastCaptureAt = 0;
        this._capture = null;
        this._surfaceProxy?.set_content(null);
        this._proxyTexture = null;
        this._proxyWidth = 0;
        this._proxyHeight = 0;
        this._surfaceDamage = false;
        this._syncSurfaceProxy();
        this._averages = [];
        this._frontIndex = 0;
        this._backIndex = 1;
        this._valid = false;
        this._forceCapture = false;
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
        if (this._context !== context) {
            this._capture = null;
            this._averages = [];
            this._frontIndex = 0;
            this._backIndex = 1;
            this._valid = false;
            this._projectionKey = '';
        }
        const snippet = createSnippet(TOP_SAMPLE_REDUCE_SHADER);
        const pipeline = snippet.createPipeline(context);
        for (const layer of [0, 1]) {
            pipeline.set_layer_filters(layer, Cogl.PipelineFilter.LINEAR,
                Cogl.PipelineFilter.LINEAR);
            pipeline.set_layer_wrap_mode(layer,
                Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
        }
        this._reduceSnippet = snippet;
        this._reducePipeline = pipeline;
        this._layerPipeline = Cogl.Pipeline.new(context);
        this._context = context;
        this._publishPending = false;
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
        if (!this._capture || this._averages.length !== 2)
            return false;
        const {width, height} = this._targetGeometry(actor);
        return this._capture.width === width &&
            this._capture.height === height &&
            this._capture.context === this._context &&
            this._averages[0].context === this._context &&
            this._averages[1].context === this._context;
    }

    _ensureTargets(context, actor) {
        this._ensurePipeline(context);
        const {scale, width, height} = this._targetGeometry(actor);
        if (!this._capture || this._capture.context !== context ||
            this._capture.width !== width ||
            this._capture.height !== height) {
            const capture = newSurface(context, width, height);
            capture.context = context;
            this._capture = capture;
            // A resize only changes the capture target. Keep the published
            // average texture as the titlebar background until the next
            // capture completes, instead of flashing a fallback colour.
            this._projectionKey = '';
        }
        if (this._averages.length !== 2 ||
            this._averages[0].context !== context ||
            this._averages[1].context !== context) {
            const first = newSurface(context, 1, 1);
            const second = newSurface(context, 1, 1);
            first.context = context;
            second.context = context;
            this._averages = [first, second];
            this._frontIndex = 0;
            this._backIndex = 1;
            this._valid = false;
        }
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
        const identity = new Graphene.Matrix().init_identity();
        for (const average of this._averages)
            average.framebuffer.set_modelview_matrix(identity);
        this._projectionKey = key;
    }

    _schedulePublish() {
        this._publishPending = true;
        if (this._publishId)
            return;
        // Publish after this frame's capture pass has been submitted so the
        // titlebar repaint samples the completed 1 x 1 average target.
        this._publishId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._publishId = 0;
            if (!this._publishPending)
                return GLib.SOURCE_REMOVE;
            this._publishPending = false;
            if (!this.get_actor() || this._averages.length !== 2)
                return GLib.SOURCE_REMOVE;
            this._frontIndex = this._backIndex;
            this._backIndex = this._frontIndex === 0 ? 1 : 0;
            this._valid = true;
            this._revision++;
            try {
                this._updateCallback?.();
            } catch (_e) {
                // a closed frame may already be gone
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _addCaptureNodes(node, actor) {
        const capture = this._capture;
        const front = this._averages[this._frontIndex];
        const back = this._averages[this._backIndex];
        const blitPrevious = typeof Clutter.BlitNode?.new === 'function';
        // Replacing a layer texture resets copied snippet uniforms, so the
        // reduction uniforms are uploaded again for this capture.
        this._reducePipeline.set_layer_texture(0, capture.texture);
        this._reduceSnippet.setUniform(this._reducePipeline, 'captureSize',
            [16, 4]);
        this._reduceSnippet.setUniform(this._reducePipeline, 'hasPrevious',
            [!blitPrevious && this._valid ? 1 : 0]);
        if (!blitPrevious)
            this._reducePipeline.set_layer_texture(1, front.texture);

        const captureLayer = Clutter.LayerNode.new_to_framebuffer(
            capture.framebuffer, this._layerPipeline);
        node.add_child(captureLayer);
        const children = actor.get_children?.() ?? [];
        const surfaces = children.filter(child =>
            child !== this._excludedActor && child !== this._surfaceProxy &&
            child.visible !== false);
        this._excludedSkipped = Boolean(this._excludedActor &&
            children.includes(this._excludedActor));
        const texture = actor.get_texture?.();
        const useProxy = Boolean(texture &&
            this._surfaceProxy?.get_parent?.());
        this._capturedSurfaces = useProxy ? 1 : surfaces.length;
        if (useProxy) {
            // Paint the window's own shaped texture, not its surface actor:
            // the surface actor's compositor background blur samples the
            // stage behind it and would mix the desktop into the sample.
            const proxy = this._surfaceProxy;
            const width = Math.max(1, actor.width || 0);
            const height = Math.max(1, actor.height || 0);
            if (this._proxyTexture !== texture) {
                this._proxyTexture = texture;
                proxy.set_content(texture);
            }
            const colorState = actor.get_color_state?.();
            if (colorState && proxy.get_color_state?.() !== colorState)
                proxy.set_color_state(colorState);
            if (this._proxyWidth !== width || this._proxyHeight !== height) {
                this._proxyWidth = width;
                this._proxyHeight = height;
                proxy.set_size(width, height);
            }
            const alloc = proxy.get_allocation_box?.();
            if (proxy.mapped && (!alloc ||
                alloc.x2 - alloc.x1 !== width ||
                alloc.y2 - alloc.y1 !== height)) {
                proxy.allocate(new Clutter.ActorBox({
                    x1: 0, y1: 0, x2: width, y2: height,
                }));
            }
            captureLayer.add_child(Clutter.ActorNode.new(proxy, 255));
        } else if (surfaces.length > 0) {
            for (const child of surfaces)
                captureLayer.add_child(Clutter.ActorNode.new(child, 255));
        } else {
            captureLayer.add_child(Clutter.ActorNode.new(actor, 255));
        }

        const averageLayer = Clutter.LayerNode.new_to_framebuffer(
            back.framebuffer, this._layerPipeline);
        node.add_child(averageLayer);
        if (blitPrevious && this._valid) {
            // Copy the published front colour into the back target without
            // a shader sampler dependency. The reduction's premultiplied-over
            // blend then keeps this copy when a capture has no pixels.
            const blit = Clutter.BlitNode.new(front.framebuffer);
            blit.add_blit_rectangle(0, 0, 0, 0, 1, 1);
            averageLayer.add_child(blit);
        }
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
                const offscreen = paintContext.get_redraw_clip?.() == null;
                let damage = false;
                if (!offscreen) {
                    if (this._damageTracked) {
                        if (this._surfaceDamage) {
                            this._surfaceDamage = false;
                            damage = this._touchesBand(paintContext, actor);
                        }
                    } else if (dirty) {
                        damage = this._touchesBand(paintContext, actor);
                    }
                }
                const nowUs = GLib.get_monotonic_time();
                const due = nowUs - this._lastCaptureAt >=
                    this._captureInterval;
                const needed = !offscreen &&
                    (this._forceCapture || !this.valid ||
                        !this._targetsCurrent(actor) ||
                        damage || this._pendingCapture);
                if (needed && (due || this._forceCapture || !this.valid ||
                    !this._targetsCurrent(actor))) {
                    const fb = paintContext.get_framebuffer?.();
                    const context = fb?.get_context?.() ??
                        getCoglContext(actor);
                    if (context) {
                        this._cancelTrailingCapture();
                        const scale = this._ensureTargets(context, actor);
                        this._prepareProjection(actor, scale);
                        this._addCaptureNodes(node, actor);
                        this._surfaceDamage = false;
                        this._forceCapture = false;
                        this._lastCaptureAt = nowUs;
                        this._schedulePublish();
                    }
                } else if (needed) {
                    this._pendingCapture = true;
                    this._armTrailingCapture(actor, nowUs);
                }
            }
        } catch (e) {
            logFailure('capture failed', e);
        }
        // Continue the normal actor paint after the capture passes. When this
        // effect is the last effect on the actor, ActorNode paints the raw
        // client content; the later titlebar SurfaceEffect samples the
        // published front texture selected above.
        node.add_child(Clutter.ActorNode.new(actor, -1));
    }
});
