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
import Mtk from 'gi://Mtk';

import {getCoglContext} from '../compat/shell.js';
import {debugLog} from '../infra/log.js';

import {
    contentInterior,
    contentOutsideRects,
    contentStripLayout,
    stripRefreshPlan,
} from './contentInterior.js';
import {newContentSnippet} from './decorationEffect.js';
import {redrawClip, stageAlignedBasis} from './paintClip.js';

// Buffers kept at once, such as the desktop's, the overview's and a second monitor's.
const BUFFERS = 3;
// Recent place keys kept to decide when a new density buffer has settled.
const RECENT_PLACES = 4;
// A non-current buffer left unused this long is dropped; a short grace period
// keeps buffers across an ongoing animation without retaining them once idle.
const IDLE_PRUNE_MS = 300;
const KEEP_USEC = IDLE_PRUNE_MS * 1000;
// A window whose size changed this recently counts as being resized, even when frames are slow.
const RESIZE_USEC = 500 * 1000;
// A window being resized that outgrows its buffer gets one this much larger than it needs, so it outgrows few.
const GROWTH = 1.25;
// How far from a whole pixel a projected value still counts as whole.
const EPSILON = 1e-3;
// One full-window scratch buffer shared by all rounded windows. Full
// refreshes draw through it once and leave the strip caches invalid; partial
// damage refills the strips from the actor on its next paint.
let sharedScratch = null;
let scratchGeneration = 0;

const isWhole = v => Math.abs(v - Math.round(v)) < EPSILON;

function samePlace(a, b) {
    return a.key === b.key && a.x1 === b.x1 && a.y1 === b.y1 &&
        a.shiftX === b.shiftX && a.shiftY === b.shiftY &&
        a.width === b.width && a.height === b.height;
}

function sameLayoutPlace(a, b) {
    return a.key === b.key && a.aligned === b.aligned &&
        a.densityX === b.densityX && a.densityY === b.densityY &&
        a.x1 === b.x1 && a.y1 === b.y1 &&
        a.shiftX === b.shiftX && a.shiftY === b.shiftY &&
        a.width === b.width && a.height === b.height &&
        a.texelScale === b.texelScale;
}

export const RoundedContentEffect = GObject.registerClass(
class RoundedContentEffect extends Clutter.Effect {
    constructor() {
        super();
        this._snippet = newContentSnippet();
        this._uniforms = new Map();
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
        this._scratchPipeline = null;
        this._scratchGeneration = -1;
        // Most recently drawn first; one cached place buffer per density key.
        this._buffers = [];
        // Recent target place keys, to allocate a new density only when it settles.
        this._recentKeys = [];
        this._layoutPlace = null;
        this._layout = null;
        this._layoutError = false;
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
        sharedScratch = null;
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
        for (const buffer of this._buffers) {
            buffer.stripIds.clear();
            buffer.layoutKey = '';
        }
        this._layoutPlace = null;
        this._layout = null;
        this._uploadToBuffers();
        if (this._scratchPipeline)
            this._uploadShared(this._scratchPipeline);
        this._layoutError = false;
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
        this._prune();

        const framebuffer = paintContext.get_framebuffer();
        const place = this._placement(framebuffer);
        if (this._paintInterior(node, paintContext, place))
            return;
        if (this._paintTiled(node, paintContext, place, dirty,
            framebuffer))
            return;

        // Degenerate geometry has no strip layout; still paint the client.
        if (!this._layoutError) {
            this._layoutError = true;
            debugLog('[window-tweaks] rounded content layout unavailable');
        }
        node.add_child(Clutter.ActorNode.new(this.get_actor(), -1));
    }

    _rememberPlace(place) {
        const index = this._recentKeys.indexOf(place.key);
        if (index !== -1)
            this._recentKeys.splice(index, 1);
        this._recentKeys.unshift(place.key);
        if (this._recentKeys.length > RECENT_PLACES)
            this._recentKeys.length = RECENT_PLACES;
    }

    // Whether the place was asked for recently, or the paint is off screen and
    // rendered at once, so a new-density buffer can be allocated without
    // churning buffers on every frame of a scale animation.
    _settledPlace(place, framebuffer) {
        if (this._recentKeys.includes(place.key))
            return true;
        try {
            const views = this.get_actor().get_stage()
                ?.peek_stage_views?.() ?? [];
            return !views.some(view => view.get_framebuffer() === framebuffer);
        } catch (_e) {
            return false;
        }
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

    // Where the actor is painted, with the density its pixels land on.
    _placement(framebuffer) {
        const modelview = framebuffer.get_modelview_matrix();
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
        // The clip helper only maps actor-local boxes by translation, so it
        // needs the exact framebuffer basis rather than the looser buffer
        // alignment tolerance above.
        place.stageAligned = stageAlignedBasis(ox, oy, rx, ry, dx, dy);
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

    /**
     * Paint a redraw clip that lies wholly inside the mask's opaque interior
     * directly from the client actor. No rounded edge is touched, so this
     * stays exact at fractional scales and subpixel positions while skipping
     * the offscreen buffer and corner work for local damage.
     */
    _paintInterior(node, paintContext, place) {
        const actor = this.get_actor();
        const clip = redrawClip(paintContext, actor,
            {aligned: place.stageAligned});
        if (!clip)
            return false;
        const interior = contentInterior(this._offsetX, this._offsetY,
            Math.max(1, this._width), Math.max(1, this._height),
            this._radii, place.texelScale);
        if (!interior)
            return false;
        try {
            const rects = contentOutsideRects(clip.ox, clip.oy,
                clip.sx, clip.sy, actor.width, actor.height, interior);
            if (rects.length === 0)
                return false;
            for (const [x1, y1, x2, y2] of rects) {
                const rect = Mtk.Rectangle.new(x1, y1, x2 - x1, y2 - y1);
                if (clip.region.contains_rectangle(rect) !==
                    Mtk.RegionOverlap.OUT)
                    return false;
            }
        } catch (_e) {
            return false;
        }
        const innerBox = new Clutter.ActorBox();
        innerBox.init(interior.x1, interior.y1, interior.x2, interior.y2);
        const clipNode = Clutter.ClipNode.new();
        clipNode.add_rectangle(innerBox);
        clipNode.add_child(Clutter.ActorNode.new(actor, -1));
        node.add_child(clipNode);
        return true;
    }

    /**
     * Draw the straight middle directly from the client actor and the strip
     * ring through cached strip buffers. Only strips touched by the redraw
     * clip are re-rendered. A full refresh renders the actor once into a
     * scratch buffer, copies the strip regions into their caches and draws
     * the window from the scratch buffer in one paint.
     */
    _paintTiled(node, paintContext, place, dirty, framebuffer) {
        if (!place || !(place.densityX > 0) || !(place.densityY > 0))
            return false;
        const actor = this.get_actor();
        const settled = this._settledPlace(place, framebuffer);
        this._rememberPlace(place);
        // Square-cornered, pixel-aligned windows have no strips to cache;
        // painting the clipped interior directly needs no offscreen buffer.
        const direct = this._tileLayout(place);
        if (direct && direct.strips.length === 0) {
            if (direct.middle) {
                const clipNode = Clutter.ClipNode.new();
                const box = new Clutter.ActorBox();
                box.init(direct.middle.x1, direct.middle.y1,
                    direct.middle.x2, direct.middle.y2);
                clipNode.add_rectangle(box);
                clipNode.add_child(Clutter.ActorNode.new(actor, -1));
                node.add_child(clipNode);
            }
            return true;
        }
        const buffer = this._bufferFor(place, settled);
        if (!buffer?.place)
            return false;
        const layout = this._tileLayout(buffer.place);
        if (!layout)
            return false;
        const clip = dirty
            ? redrawClip(paintContext, actor,
                {aligned: place.stageAligned})
            : null;
        if (buffer.layoutKey !== layout.key) {
            buffer.stripIds.clear();
            buffer.layoutKey = layout.key;
            for (const [id, state] of buffer.strips) {
                if (layout.strips.some(strip => strip.id === id))
                    continue;
                state.framebuffer = null;
                state.pipeline = null;
                buffer.strips.delete(id);
            }
        }
        const touches = strip => {
            if (!dirty)
                return false;
            if (!clip)
                return true;
            return !this._stripOutsideClip(strip, clip);
        };
        const refresh = stripRefreshPlan(layout.strips, buffer.stripIds,
            touches);
        const fullDamage = !dirty || !clip ||
            this._clipCoversActor(clip, actor);
        if (refresh.all && fullDamage) {
            this._refreshScratch(node, buffer);
        } else {
            if (refresh.ids.length > 0)
                this._fillStrips(node, buffer, layout, refresh);
            // Paint the clipped actor before the cached strips: a client's
            // compositor background blur samples the target framebuffer, so
            // strips drawn first would bleed into the blur near the seam.
            if (layout.middle) {
                const clipNode = Clutter.ClipNode.new();
                const box = new Clutter.ActorBox();
                box.init(layout.middle.x1, layout.middle.y1,
                    layout.middle.x2, layout.middle.y2);
                clipNode.add_rectangle(box);
                clipNode.add_child(Clutter.ActorNode.new(actor, -1));
                node.add_child(clipNode);
            }
            if (layout.strips.length > 0)
                this._paintStrips(node, buffer, layout);
        }
        const now = GLib.get_monotonic_time();
        buffer.drawn = now;
        if (this._buffers[0] !== buffer) {
            this._buffers = [buffer,
                ...this._buffers.filter(item => item !== buffer)];
        }
        this._scheduleIdlePrune();
        return true;
    }

    /**
     * Pixel-aligned windows use two top/bottom corner strips with a full-width
     * direct middle; fractional/subpixel and transformed paints add left/right
     * edge strips to keep edge antialiasing on the paint target's pixel grid.
     * Partial paints avoid a full-window offscreen buffer; full refreshes use
     * one reusable scratch buffer and refill the strip caches from it.
     */
    _tileLayout(place) {
        if (!place || !(place.densityX > 0) || !(place.densityY > 0))
            return null;
        if (this._layoutPlace && sameLayoutPlace(this._layoutPlace, place))
            return this._layout;
        const dx = place.densityX;
        const dy = place.densityY;
        const baseLeft = place.x1 - place.shiftX / dx;
        const baseTop = place.y1 - place.shiftY / dy;
        const x0 = this._offsetX;
        const y0 = this._offsetY;
        const x1 = x0 + Math.max(1, this._width);
        const y1 = y0 + Math.max(1, this._height);
        const nearInt = value =>
            Math.abs(value - Math.round(value)) <= EPSILON;
        const pixelAligned = place.aligned &&
            [(x0 - baseLeft) * dx, (x1 - baseLeft) * dx,
                (y0 - baseTop) * dy, (y1 - baseTop) * dy].every(nearInt);
        const layout = contentStripLayout({
            offsetX: x0,
            offsetY: y0,
            width: Math.max(1, this._width),
            height: Math.max(1, this._height),
            radii: this._radii,
            texelScale: place.texelScale,
            densityX: dx,
            densityY: dy,
            baseLeft,
            baseTop,
            pixelAligned,
        });
        if (!layout)
            return null;
        const strips = layout.strips.map(strip => {
            const box = new Clutter.ActorBox();
            box.init(strip.x1, strip.y1, strip.x2, strip.y2);
            return {...strip, box};
        });
        const key = strips.map(strip =>
            `${strip.id}:${strip.x1},${strip.y1},${strip.x2},${strip.y2}`)
            .join('|');
        const result = {strips, middle: layout.middle, key};
        this._layoutPlace = place;
        this._layout = result;
        return result;
    }

    _stripOutsideClip(strip, clip) {
        try {
            const left = clip.ox + clip.sx * strip.x1;
            const top = clip.oy + clip.sy * strip.y1;
            const right = clip.ox + clip.sx * strip.x2;
            const bottom = clip.oy + clip.sy * strip.y2;
            if (!Number.isFinite(left) || !Number.isFinite(top) ||
                !Number.isFinite(right) || !Number.isFinite(bottom) ||
                right <= left || bottom <= top)
                return false;
            const x = Math.floor(left);
            const y = Math.floor(top);
            const rect = Mtk.Rectangle.new(x, y,
                Math.max(1, Math.ceil(right) - x),
                Math.max(1, Math.ceil(bottom) - y));
            return clip.region.contains_rectangle(rect) ===
                Mtk.RegionOverlap.OUT;
        } catch (_e) {
            return false;
        }
    }

    // In place of the least recently drawn one, once all are taken.
    _bufferFor(place, settled) {
        let buffer = null;
        for (const item of this._buffers) {
            if (item.place?.key === place.key) {
                buffer = item;
                break;
            }
        }
        if (buffer) {
            if (!samePlace(buffer.place, place))
                this._place(buffer, place);
            return buffer;
        }
        const best = this._sharpest(this._buffers);
        if (best && !settled)
            return best;
        buffer = this._makeBuffer();
        this._place(buffer, place);
        this._buffers.unshift(buffer);
        while (this._buffers.length > BUFFERS)
            this._disposeBuffer(this._buffers.pop());
        return buffer;
    }

    _clipCoversActor(clip, actor) {
        try {
            const left = clip.ox;
            const top = clip.oy;
            const right = clip.ox + clip.sx * actor.width;
            const bottom = clip.oy + clip.sy * actor.height;
            if (!Number.isFinite(left) || !Number.isFinite(top) ||
                !Number.isFinite(right) || !Number.isFinite(bottom) ||
                right <= left || bottom <= top)
                return false;
            const x = Math.floor(left);
            const y = Math.floor(top);
            const rect = Mtk.Rectangle.new(x, y,
                Math.max(1, Math.ceil(right) - x),
                Math.max(1, Math.ceil(bottom) - y));
            return clip.region.contains_rectangle(rect) ===
                Mtk.RegionOverlap.IN;
        } catch (_e) {
            return false;
        }
    }

    // Full refresh: render the actor once into the shared scratch buffer and
    // draw the whole window from it. Strip caches are invalidated and refilled
    // from the actor on the next partial damage, avoiding a copy per frame.
    _refreshScratch(node, buffer) {
        const actor = this.get_actor();
        const place = buffer.place;
        const scratch = this._scratchFor(buffer, place.width, place.height);
        const {densityX, densityY, x1, y1, shiftX, shiftY} = place;
        const left = x1 - shiftX / densityX;
        const top = y1 - shiftY / densityY;
        const modelview = new Graphene.Matrix().init_scale(densityX, densityY, 1);
        modelview.translate(new Graphene.Point3D({
            x: shiftX - x1 * densityX,
            y: shiftY - y1 * densityY,
            z: 0,
        }));
        scratch.framebuffer.set_modelview_matrix(modelview);
        const [scratchWidth, scratchHeight] = sharedScratch.size;
        const map = [left, top, scratchWidth / densityX,
            scratchHeight / densityY];
        this._uniforms.set('fboMap', map);
        this._upload(scratch.pipeline, 'fboMap', map);
        this._upload(scratch.pipeline, 'texelScale', [place.texelScale]);
        buffer.stripIds.clear();
        // The layer node copies the pipeline, so fill it with opaque content
        // and apply the actor opacity once when drawing the scratch texture.
        this._color.init_from_4f(1, 1, 1, 1);
        scratch.pipeline.set_color(this._color);
        const fill = Clutter.LayerNode.new_to_framebuffer(
            scratch.framebuffer, scratch.pipeline);
        node.add_child(fill);
        fill.add_child(Clutter.ActorNode.new(actor, 255));
        const opacity = actor.get_paint_opacity() / 255;
        this._color.init_from_4f(opacity, opacity, opacity, opacity);
        scratch.pipeline.set_color(this._color);
        const draw = Clutter.PipelineNode.new(scratch.pipeline);
        node.add_child(draw);
        const box = new Clutter.ActorBox();
        box.init(left, top, left + place.width / densityX,
            top + place.height / densityY);
        draw.add_texture_rectangle(box, 0, 0,
            place.width / scratchWidth, place.height / scratchHeight);
    }

    _scratchFor(buffer, width, height) {
        if (!sharedScratch) {
            sharedScratch = {
                framebuffer: null,
                size: [0, 0],
                generation: 0,
            };
        }
        if (!sharedScratch.framebuffer || sharedScratch.size[0] < width ||
            sharedScratch.size[1] < height) {
            const growth = buffer.resizing ? GROWTH : 1;
            const scratchWidth = Math.max(width,
                Math.ceil(width * growth));
            const scratchHeight = Math.max(height,
                Math.ceil(height * growth));
            const context = getCoglContext(this.get_actor());
            const framebuffer = Cogl.Offscreen.new_with_texture(
                Cogl.Texture2D.new_with_size(context, scratchWidth,
                    scratchHeight));
            framebuffer.allocate();
            framebuffer.orthographic(0, 0, scratchWidth, scratchHeight, -1, 1);
            sharedScratch.framebuffer = framebuffer;
            sharedScratch.size = [scratchWidth, scratchHeight];
            sharedScratch.generation = ++scratchGeneration;
        }
        if (!this._scratchPipeline) {
            this._scratchPipeline = this._template.copy();
            this._scratchPipeline.set_layer_filters(0,
                Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
            this._uploadShared(this._scratchPipeline);
        }
        if (this._scratchGeneration !== sharedScratch.generation) {
            this._scratchPipeline.set_layer_texture(0,
                sharedScratch.framebuffer.get_texture());
            this._scratchGeneration = sharedScratch.generation;
        }
        return {
            framebuffer: sharedScratch.framebuffer,
            pipeline: this._scratchPipeline,
        };
    }

    _fillStrips(node, buffer, layout, refresh) {
        const ids = new Set(refresh.ids);
        const actor = this.get_actor();
        for (const strip of layout.strips) {
            if (!ids.has(strip.id))
                continue;
            const state = this._stripFor(buffer, strip);
            const layer = Clutter.LayerNode.new_to_framebuffer(
                state.framebuffer, state.pipeline);
            node.add_child(layer);
            layer.add_child(Clutter.ActorNode.new(actor, 255));
            buffer.stripIds.add(strip.id);
        }
    }

    // A strip buffer is only as large as the cached edge band, which keeps
    // the middle of the window out of offscreen memory and fill work.
    _stripFor(buffer, strip) {
        const {densityX, densityY} = buffer.place;
        let state = buffer.strips.get(strip.id);
        if (!state || state.size[0] < strip.widthPx ||
            state.size[1] < strip.heightPx) {
            const growth = buffer.resizing ? GROWTH : 1;
            const width = Math.max(strip.widthPx,
                Math.ceil(strip.widthPx * growth));
            const height = Math.max(strip.heightPx,
                Math.ceil(strip.heightPx * growth));
            const context = getCoglContext(this.get_actor());
            const framebuffer = Cogl.Offscreen.new_with_texture(
                Cogl.Texture2D.new_with_size(context, width, height));
            framebuffer.allocate();
            framebuffer.orthographic(0, 0, width, height, -1, 1);
            if (!state) {
                state = {
                    framebuffer,
                    pipeline: buffer.pipeline.copy(),
                    size: [width, height],
                };
                buffer.strips.set(strip.id, state);
            } else {
                state.framebuffer = framebuffer;
                state.size = [width, height];
            }
            state.pipeline.set_layer_texture(0,
                framebuffer.get_texture());
        }
        const modelview = new Graphene.Matrix().init_scale(densityX, densityY, 1);
        modelview.translate(new Graphene.Point3D({
            x: -strip.x1 * densityX,
            y: -strip.y1 * densityY,
            z: 0,
        }));
        state.framebuffer.set_modelview_matrix(modelview);
        const [width, height] = state.size;
        const map = [strip.x1, strip.y1, width / densityX, height / densityY];
        this._uniforms.set('fboMap', map);
        this._upload(state.pipeline, 'fboMap', map);
        const texelScale = (densityX + densityY) / 2;
        this._upload(state.pipeline, 'texelScale', [texelScale]);
        return state;
    }

    _paintStrips(node, buffer, layout) {
        const actor = this.get_actor();
        const place = buffer.place;
        const opacity = actor.get_paint_opacity() / 255;
        this._color.init_from_4f(opacity, opacity, opacity, opacity);
        const {densityX, densityY, x1, y1, shiftX, shiftY} = place;
        const left = x1 - shiftX / densityX;
        const top = y1 - shiftY / densityY;
        const placeWidth = place.width / densityX;
        const placeHeight = place.height / densityY;
        for (const strip of layout.strips) {
            if (!buffer.stripIds.has(strip.id))
                continue;
            const state = buffer.strips.get(strip.id);
            if (!state?.framebuffer)
                continue;
            const ax1 = Math.max(strip.x1, left);
            const ay1 = Math.max(strip.y1, top);
            const ax2 = Math.min(strip.x2, left + placeWidth);
            const ay2 = Math.min(strip.y2, top + placeHeight);
            if (ax2 <= ax1 || ay2 <= ay1)
                continue;
            state.pipeline.set_color(this._color);
            const pipelineNode = Clutter.PipelineNode.new(state.pipeline);
            node.add_child(pipelineNode);
            strip.box.init(ax1, ay1, ax2, ay2);
            const [width, height] = state.size;
            const u1 = Math.min(1, Math.max(0,
                (ax1 - strip.x1) * densityX / width));
            const v1 = Math.min(1, Math.max(0,
                (ay1 - strip.y1) * densityY / height));
            const u2 = Math.min(1, Math.max(0,
                (ax2 - strip.x1) * densityX / width));
            const v2 = Math.min(1, Math.max(0,
                (ay2 - strip.y1) * densityY / height));
            pipelineNode.add_texture_rectangle(strip.box, u1, v1, u2, v2);
        }
    }

    _makeBuffer() {
        if (!this._template) {
            const context = getCoglContext(this.get_actor());
            this._template = this._snippet.createPipeline(context);
            this._template.set_layer_filters(0,
                Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
        }
        const buffer = {
            pipeline: this._template.copy(),
            strips: new Map(),
            place: null,
            resized: 0,
            resizing: false,
            drawn: 0,
            stripIds: new Set(),
            layoutKey: '',
        };
        this._uploadShared(buffer.pipeline);
        return buffer;
    }

    _disposeBuffer(buffer) {
        for (const state of buffer.strips.values()) {
            state.framebuffer = null;
            state.pipeline = null;
        }
        buffer.strips.clear();
        buffer.pipeline = null;
    }

    _place(buffer, place) {
        const now = GLib.get_monotonic_time();
        buffer.resizing = buffer.place !== null &&
            now - buffer.resized < RESIZE_USEC;
        if (buffer.place?.width !== place.width ||
            buffer.place?.height !== place.height)
            buffer.resized = now;
        buffer.place = place;
        buffer.stripIds.clear();
        buffer.layoutKey = '';
    }

    // Keeps extra buffers only while frames are still being produced; once a
    // transition has been quiet for the grace period, only the current
    // buffer remains.
    _latestDraw() {
        return this._buffers[0]?.drawn ?? 0;
    }

    _scheduleIdlePrune() {
        if (this._bufferHold || this._pruneId ||
            this._buffers.length <= 1)
            return;
        this._armIdlePrune(IDLE_PRUNE_MS);
    }

    _armIdlePrune(delayMs) {
        this._pruneId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs,
            () => {
                this._pruneId = 0;
                if (this._buffers.length <= 1)
                    return GLib.SOURCE_REMOVE;
                const elapsed = GLib.get_monotonic_time() - this._latestDraw();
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
        const latest = this._latestDraw();
        if (GLib.get_monotonic_time() - latest >= KEEP_USEC)
            this.trimBuffers();
    }

    _uploadToBuffers() {
        for (const buffer of this._buffers)
            this._uploadToBuffer(buffer);
    }

    _uploadToBuffer(buffer) {
        this._uploadShared(buffer.pipeline);
        for (const state of buffer.strips.values())
            this._uploadShared(state.pipeline);
    }

    _uploadShared(pipeline) {
        for (const [name, values] of this._uniforms) {
            if (name === 'fboMap' || name === 'texelScale')
                continue;
            this._upload(pipeline, name, values);
        }
    }

    _upload(pipeline, name, values) {
        this._snippet.setUniform(pipeline, name, values);
    }

    _release() {
        if (this._pruneId) {
            GLib.source_remove(this._pruneId);
            this._pruneId = 0;
        }
        this._scratchPipeline = null;
        this._scratchGeneration = -1;
        for (const buffer of this._buffers)
            this._disposeBuffer(buffer);
        this._template = null;
        this._buffers = [];
        this._recentKeys = [];
        this._layoutPlace = null;
        this._layout = null;
        this._windowSet = false;
        // Keep the configured radii: the tiled paint path needs the current
        // shape even when the cached buffers are dropped by reset()/enable
        // transitions before another updateWindow() arrives.
    }
});
