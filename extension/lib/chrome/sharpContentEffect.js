// Rounded corners drawn through a buffer at the density the window is shown at.
//
// Clutter's offscreen effect allocates its framebuffer at ceil(resource scale),
// so at 1.25 or 1.6667 the window is rendered at 2x and resampled down: a
// visible softness (mutter#2214, gnome-shell#7903). This effect paints the
// window into its own framebuffer whose pixels line up with the target
// framebuffer at the real density, then draws that buffer 1:1. It is the same
// approach as Rounded Window Corners Native's SharpRoundedCornersEffect, which
// solves the same resampling; the buffer/caching structure is ported from it
// (GPL-3.0-or-later, Ahmet Öztürk) and uses this extension's rounded mask
// shader. Shadows and outlines live in windowChrome.js.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';

import {newContentSnippet} from './decorationEffect.js';

// Buffers kept at once, such as the desktop's, the overview's and a second monitor's.
const BUFFERS = 3;
// Places remembered while none of them is rendered.
const MISSES = 4;
// A non-current buffer left unused this long is dropped; a short grace period
// keeps buffers across an ongoing animation without retaining them once idle.
const IDLE_PRUNE_MS = 300;
const KEEP_USEC = IDLE_PRUNE_MS * 1000;
// A buffer drawn this recently counts as shown.
const SHOWN_USEC = 100 * 1000;
// A window whose size changed this recently counts as being resized, even when frames are slow.
const RESIZE_USEC = 500 * 1000;
// A window being resized that outgrows its buffer gets one this much larger than it needs, so it outgrows few.
const GROWTH = 1.25;
// How far from a whole pixel a projected value still counts as whole.
const EPSILON = 1e-3;

const isWhole = v => Math.abs(v - Math.round(v)) < EPSILON;

function samePlace(a, b) {
    return a.key === b.key && a.x1 === b.x1 && a.y1 === b.y1 &&
        a.shiftX === b.shiftX && a.shiftY === b.shiftY &&
        a.width === b.width && a.height === b.height;
}

export const RoundedContentEffect = GObject.registerClass(
class RoundedContentEffect extends Clutter.Effect {
    constructor() {
        super();
        this._snippet = newContentSnippet();
        this._uniforms = new Map();
        this._locations = new Map();
        this._windowSet = false;
        this._actorWidth = 0;
        this._actorHeight = 0;
        this._offsetX = 0;
        this._offsetY = 0;
        this._width = 0;
        this._height = 0;
        this._radii = null;
        this._scale = 1;
        this._template = null;
        // Most recently drawn first.
        this._buffers = [];
        this._misses = [];
        this._last = null;
        this._point = new Graphene.Vec4();
        this._color = new Cogl.Color();
        this._bypass = false;
        this._pruneId = 0;
        this._bufferHold = false;
    }

    /**
     * Paint the actor without this effect for one offscreen read, such as the
     * colour sample. Unlike disabling the effect, this keeps its buffers.
     */
    setBypassed(bypass) {
        const value = Boolean(bypass);
        if (value === this._bypass)
            return;
        this._bypass = value;
        this.queue_repaint();
    }

    /**
     * Keep extra buffers while a multi-place consumer such as the overview is
     * active; releasing the hold schedules the normal idle trim.
     */
    setBufferHold(hold) {
        const value = Boolean(hold);
        if (value === this._bufferHold)
            return;
        this._bufferHold = value;
        if (value) {
            if (this._pruneId) {
                GLib.source_remove(this._pruneId);
                this._pruneId = 0;
            }
        } else {
            this._scheduleIdlePrune();
        }
    }

    /**
     * Drop every cached buffer and derived pipeline, keeping the configured
     * window uniforms. Used after the compositor comes back from a lock
     * screen: an offscreen buffer created before the lock can outlive its
     * stage view or GL context and draw nothing until the next resize
     * recreates it. The next paint allocates a fresh buffer.
     */
    reset() {
        this._release();
        this.queue_repaint();
    }

    /**
     * Drop every cached buffer except the one most recently drawn. Called
     * when a window is hidden or leaves the overview/workspace, and after a
     * quiet period, so a steady window keeps only its current density.
     */
    trimBuffers() {
        if (this._pruneId) {
            GLib.source_remove(this._pruneId);
            this._pruneId = 0;
        }
        if (this._buffers.length <= 1)
            return;
        const [current, ...extra] = this._buffers;
        this._buffers = [current];
        for (const buffer of extra)
            this._disposeBuffer(buffer);
    }

    /** The whole actor is the window (the reserved SSD titlebar case). */
    update(width, height, radii, scale) {
        this.updateWindow(width, height, 0, 0, width, height, radii, scale);
    }

    /**
     * All lengths are actor pixels: a window's frame/buffer rectangles are
     * logical, and the buffer effect converts them with its own density.
     */
    updateWindow(actorWidth, actorHeight, offsetX, offsetY, width, height,
        radii, scale) {
        let sameRadii = this._radii === radii;
        if (!sameRadii && this._radii && radii &&
            this._radii.length === radii.length) {
            sameRadii = true;
            for (let i = 0; i < radii.length; i++) {
                if (this._radii[i] !== radii[i]) {
                    sameRadii = false;
                    break;
                }
            }
        }
        if (this._windowSet &&
            this._actorWidth === actorWidth &&
            this._actorHeight === actorHeight &&
            this._offsetX === offsetX && this._offsetY === offsetY &&
            this._width === width && this._height === height &&
            this._scale === scale && sameRadii)
            return;
        this._windowSet = true;
        this._actorWidth = actorWidth;
        this._actorHeight = actorHeight;
        this._offsetX = offsetX;
        this._offsetY = offsetY;
        this._width = width;
        this._height = height;
        this._radii = radii;
        this._scale = scale;
        this._uniforms.set('actorSize',
            [Math.max(1, actorWidth), Math.max(1, actorHeight)]);
        this._uniforms.set('windowOffset', [offsetX, offsetY]);
        this._uniforms.set('windowSize',
            [Math.max(1, width), Math.max(1, height)]);
        this._uniforms.set('radii', radii);
        this._uniforms.set('texelScale', [scale > 0 ? scale : 1]);
        this._uploadToBuffers();
        this.queue_repaint();
    }

    vfunc_set_actor(actor) {
        this._release();
        super.vfunc_set_actor(actor);
    }

    vfunc_set_enabled(enabled) {
        this._release();
        super.vfunc_set_enabled(enabled);
    }

    vfunc_paint(node, paintContext, flags) {
        if (this._bypass) {
            node.add_child(Clutter.ActorNode.new(this.get_actor(), -1));
            return;
        }
        const dirty = (flags & Clutter.EffectPaintFlags.ACTOR_DIRTY) !== 0;
        if (dirty) {
            for (const buffer of this._buffers)
                buffer.stale = true;
        }
        this._prune();

        const framebuffer = paintContext.get_framebuffer();
        const place = this._placement(framebuffer, dirty);

        // A new buffer may only replace one that isn't shown any more.
        const room = this._buffers.length < BUFFERS ||
            GLib.get_monotonic_time() - this._buffers.at(-1).drawn > SHOWN_USEC;

        // On screen, a density gets a buffer, and a buffer a place, once asked for again, as when an animation ends.
        let buffer = this._buffers.find(b => b.place.key === place.key);
        if (!buffer && room && this._settled(framebuffer, p => p.key === place.key)) {
            this._misses = [];
            buffer = this._newBuffer();
        }
        if (buffer && (buffer.stale || samePlace(buffer.place, place) ||
            this._settled(framebuffer, p => samePlace(p, place)))) {
            this._fill(node, buffer, place);
            this._draw(node, buffer, place.texelScale);
            return;
        }

        // Until then, a sharper buffer is drawn scaled, alike at any position; else its own, or a resource-scale one.
        this._misses = [place, ...this._misses.slice(0, MISSES - 1)];
        const best = this._sharpest(this._buffers);
        let source = buffer;
        if (!buffer || best.place.texelScale > place.texelScale) {
            const scale = this.get_actor().get_resource_scale();
            const from = best && (best.place.texelScale >= place.texelScale || !room)
                ? best.place
                : this._fit(false, scale, scale);
            source = this._buffers.find(b => b.place.key === from.key) ??
                this._newBuffer();
            if (source.stale)
                this._fill(node, source, this._fit(from.aligned, from.densityX, from.densityY));
        }
        this._draw(node, source, place.texelScale);
        // A density without room for a buffer stays scaled, so it isn't asked for again.
        if (buffer || room)
            this.queue_repaint();
    }

    // Whether a matching place was asked for just before, or the paint is off screen, where it's rendered at once.
    _settled(framebuffer, matches) {
        return this._misses.some(matches) ||
            !this.get_actor().get_stage().peek_stage_views()
                .some(view => view.get_framebuffer() === framebuffer);
    }

    _sharpest(buffers) {
        let best = null;
        for (const buffer of buffers) {
            if (!best || buffer.place.texelScale > best.place.texelScale)
                best = buffer;
        }
        return best;
    }

    // Where an actor-local point lands in the framebuffer, in its pixels.
    _project(transform, [vx, vy, vw, vh], x, y) {
        const p = transform.transform_vec4(this._point.init(x, y, 0, 1));
        return [(p.get_x() / p.get_w() / 2 + 0.5) * vw + vx,
            (0.5 - p.get_y() / p.get_w() / 2) * vh + vy];
    }

    // A clean paint through the same transform as the last one keeps its place.
    _placement(framebuffer, dirty) {
        const modelview = framebuffer.get_modelview_matrix();
        const last = this._last;
        if (!dirty && last?.framebuffer === framebuffer &&
            last.modelview.equal_fast(modelview))
            return last.place;

        const transform = modelview.multiply(framebuffer.get_projection_matrix());
        const viewport = framebuffer.get_viewport4fv();
        const [ox, oy] = this._project(transform, viewport, 0, 0);
        const [rx, ry] = this._project(transform, viewport, 100, 0);
        const [dx, dy] = this._project(transform, viewport, 0, 100);
        const scaleX = (rx - ox) / 100;
        const scaleY = (dy - oy) / 100;

        // Rotated, mirrored and magnified paints are buffered at the actor's resource scale.
        const scale = this.get_actor().get_resource_scale();
        const aligned = Math.abs(ry - oy) < 0.1 && Math.abs(dx - ox) < 0.1 &&
            scaleX > 0 && scaleY > 0 && Math.max(scaleX, scaleY) <= scale + EPSILON;
        const place = aligned
            ? this._fit(true, scaleX, scaleY, ox, oy)
            : this._fit(false, scale, scale);
        this._last = {framebuffer, modelview, place};
        return place;
    }

    // The paint volume at a density, in a buffer whose pixels line up with the framebuffer's from ox, oy.
    _fit(aligned, densityX, densityY, ox = 0, oy = 0) {
        const actor = this.get_actor();
        const volume = actor.get_paint_volume();
        let [x1, y1, x2, y2] = [0, 0, actor.width, actor.height];
        if (volume) {
            const origin = volume.get_origin();
            [x1, y1, x2, y2] = [origin.x, origin.y,
                origin.x + volume.get_width(),
                origin.y + volume.get_height()];
        }
        x1 = Math.floor(x1);
        y1 = Math.floor(y1);
        const startX = ox + densityX * x1;
        const startY = oy + densityY * y1;
        return {
            key: `${densityX.toFixed(4)} ${densityY.toFixed(4)}`,
            aligned, densityX, densityY, x1, y1,
            shiftX: aligned ? Math.max(0, startX - Math.floor(startX + EPSILON)) : 0,
            shiftY: aligned ? Math.max(0, startY - Math.floor(startY + EPSILON)) : 0,
            width: Math.ceil((Math.ceil(x2) - x1) * densityX - EPSILON) + 2,
            height: Math.ceil((Math.ceil(y2) - y1) * densityY - EPSILON) + 2,
            texelScale: (densityX + densityY) / 2,
        };
    }

    // In place of the least recently drawn one, once all are taken.
    _newBuffer() {
        if (!this._template) {
            const context = this.get_actor().get_context()
                .get_backend().get_cogl_context();
            this._template = Cogl.Pipeline.new(context);
            this._template.add_snippet(this._snippet);
            this._template.set_layer_filters(0,
                Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
        }
        const buffer = {
            pipeline: this._template.copy(),
            framebuffer: null,
            size: [0, 0],
            box: new Clutter.ActorBox(),
            place: null,
            resized: 0,
            stale: true,
            drawn: 0,
        };
        this._uploadToBuffer(buffer);
        const dropped = this._buffers.slice(BUFFERS - 1);
        this._buffers = [buffer, ...this._buffers.slice(0, BUFFERS - 1)];
        for (const old of dropped)
            this._disposeBuffer(old);
        return buffer;
    }

    _disposeBuffer(buffer) {
        buffer.framebuffer = null;
        buffer.pipeline = null;
    }

    // Renders the window into the buffer, unless it already holds it at that place.
    _fill(node, buffer, place) {
        if (!buffer.place || !samePlace(buffer.place, place) ||
            this._oversized(buffer)) {
            this._place(buffer, place);
            buffer.stale = true;
        }
        if (!buffer.stale)
            return;
        this._uploadToBuffer(buffer);
        const layer = Clutter.LayerNode.new_to_framebuffer(
            buffer.framebuffer, buffer.pipeline);
        node.add_child(layer);
        layer.add_child(Clutter.ActorNode.new(this.get_actor(), 255));
        buffer.stale = false;
    }

    // Larger than its place, once the window is no longer being resized.
    _oversized(buffer) {
        const [width, height] = buffer.size;
        return GLib.get_monotonic_time() - buffer.resized >= RESIZE_USEC &&
            (width > buffer.place.width || height > buffer.place.height);
    }

    // A large enough buffer is kept while the window is being resized, as GJS keeps replaced ones until it collects.
    _place(buffer, place) {
        const {densityX, densityY, x1, y1, shiftX, shiftY, width, height} =
            place;
        const now = GLib.get_monotonic_time();
        const resizing = now - buffer.resized < RESIZE_USEC;
        if (buffer.place?.width !== width || buffer.place?.height !== height)
            buffer.resized = now;
        buffer.place = place;
        const [bufferWidth, bufferHeight] = buffer.size;
        const fits = resizing
            ? bufferWidth >= width && bufferHeight >= height
            : bufferWidth === width && bufferHeight === height;
        if (!fits) {
            const growth = resizing ? GROWTH : 1;
            buffer.size = [Math.ceil(width * growth), Math.ceil(height * growth)];
            const context = this.get_actor().get_context()
                .get_backend().get_cogl_context();
            buffer.framebuffer = Cogl.Offscreen.new_with_texture(
                Cogl.Texture2D.new_with_size(context, ...buffer.size));
            buffer.framebuffer.allocate();
            buffer.framebuffer.orthographic(0, 0, ...buffer.size, -1, 1);
            buffer.pipeline.set_layer_texture(0,
                buffer.framebuffer.get_texture());
        }
        const modelview = new Graphene.Matrix().init_scale(densityX, densityY, 1);
        modelview.translate(new Graphene.Point3D({
            x: shiftX - x1 * densityX,
            y: shiftY - y1 * densityY,
            z: 0,
        }));
        buffer.framebuffer.set_modelview_matrix(modelview);

        const left = x1 - shiftX / densityX;
        const top = y1 - shiftY / densityY;
        const fbo = [left, top, buffer.size[0] / densityX,
            buffer.size[1] / densityY];
        this._uniforms.set('fboMap', fbo);
        this._upload(buffer.pipeline, 'fboMap', fbo);
        const texelScale = (densityX + densityY) / 2;
        this._uniforms.set('texelScale', [texelScale]);
        this._upload(buffer.pipeline, 'texelScale', [texelScale]);
        buffer.box.init(left, top, left + width / densityX,
            top + height / densityY);
    }

    _draw(node, buffer, texelScale) {
        const actor = this.get_actor();
        this._uniforms.set('texelScale', [texelScale]);
        this._upload(buffer.pipeline, 'texelScale', [texelScale]);

        const opacity = actor.get_paint_opacity() / 255;
        this._color.init_from_4f(opacity, opacity, opacity, opacity);
        buffer.pipeline.set_color(this._color);

        // Only the part of the buffer its place takes.
        const pipelineNode = Clutter.PipelineNode.new(buffer.pipeline);
        node.add_child(pipelineNode);
        const {width, height} = buffer.place;
        pipelineNode.add_texture_rectangle(buffer.box, 0, 0,
            width / buffer.size[0], height / buffer.size[1]);

        buffer.drawn = GLib.get_monotonic_time();
        if (this._buffers[0] !== buffer) {
            this._buffers = [buffer,
                ...this._buffers.filter(b => b !== buffer)];
        }
        this._scheduleIdlePrune();
    }

    // Keeps extra buffers only while frames are still being produced; once a
    // transition has been quiet for the grace period, only the current
    // buffer remains.
    _scheduleIdlePrune() {
        if (this._bufferHold || this._buffers.length <= 1 ||
            this._pruneId)
            return;
        this._armIdlePrune(IDLE_PRUNE_MS);
    }

    _armIdlePrune(delayMs) {
        this._pruneId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs,
            () => {
                this._pruneId = 0;
                if (this._buffers.length <= 1)
                    return GLib.SOURCE_REMOVE;
                const elapsed =
                    GLib.get_monotonic_time() - this._buffers[0].drawn;
                if (elapsed < KEEP_USEC) {
                    this._armIdlePrune(Math.max(1,
                        Math.ceil((KEEP_USEC - elapsed) / 1000)));
                    return GLib.SOURCE_REMOVE;
                }
                this.trimBuffers();
                return GLib.SOURCE_REMOVE;
            });
    }

    // Safety net for a paint after a long pause when the idle timer has not
    // run yet: drop stale non-current buffers before choosing a source.
    _prune() {
        if (this._bufferHold || this._buffers.length <= 1)
            return;
        const latest = this._buffers[0].drawn;
        if (GLib.get_monotonic_time() - latest >= KEEP_USEC)
            this.trimBuffers();
    }

    _uploadToBuffers() {
        for (const buffer of this._buffers)
            this._uploadToBuffer(buffer);
    }

    _uploadToBuffer(buffer) {
        for (const [name, values] of this._uniforms) {
            if (name === 'fboMap' || name === 'texelScale')
                continue;
            this._upload(buffer.pipeline, name, values);
        }
    }

    _upload(pipeline, name, values) {
        let location = this._locations.get(name);
        if (location === undefined) {
            location = pipeline.get_uniform_location(name);
            this._locations.set(name, location);
        }
        if (location < 0)
            return;
        pipeline.set_uniform_float(location, values.length, 1, values);
    }

    _release() {
        if (this._pruneId) {
            GLib.source_remove(this._pruneId);
            this._pruneId = 0;
        }
        for (const buffer of this._buffers)
            this._disposeBuffer(buffer);
        this._template = null;
        this._buffers = [];
        this._misses = [];
        this._last = null;
        this._windowSet = false;
        this._radii = null;
    }
});
