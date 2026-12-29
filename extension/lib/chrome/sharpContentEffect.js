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
import {normalizeCornerStyle} from '../core/cornerStyle.js';
import {debugLog} from '../infra/log.js';

import {
    contentInterior,
    contentOutsideRects,
    contentStripLayout,
    stripRefreshPlan,
} from './contentInterior.js';
import {newContentSnippet} from './decorationEffect.js';
import {clipRectangleOverlap, redrawClip,
    stageAlignedBasis} from './paintClip.js';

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
// Consecutive high-damage paints at least this close together count as an
// animation; an isolated window-wide repaint stays on the strip path.
const FULL_PRESSURE_USEC = 100 * 1000;
// How far from a whole pixel a projected value still counts as whole.
const EPSILON = 1e-3;

const isWhole = v => Math.abs(v - Math.round(v)) < EPSILON;

function samePlace(a, b) {
    return a.key === b.key && a.x1 === b.x1 && a.y1 === b.y1 &&
        a.boundsX1 === b.boundsX1 && a.boundsY1 === b.boundsY1 &&
        a.boundsX2 === b.boundsX2 && a.boundsY2 === b.boundsY2 &&
        a.shiftX === b.shiftX && a.shiftY === b.shiftY &&
        a.width === b.width && a.height === b.height;
}

function sameLayoutPlace(a, b) {
    return a.key === b.key && a.aligned === b.aligned &&
        a.densityX === b.densityX && a.densityY === b.densityY &&
        a.x1 === b.x1 && a.y1 === b.y1 &&
        a.boundsX1 === b.boundsX1 && a.boundsY1 === b.boundsY1 &&
        a.boundsX2 === b.boundsX2 && a.boundsY2 === b.boundsY2 &&
        a.shiftX === b.shiftX && a.shiftY === b.shiftY &&
        a.width === b.width && a.height === b.height &&
        a.texelScale === b.texelScale;
}

export const RoundedContentEffect = GObject.registerClass(
class RoundedContentEffect extends Clutter.Effect {
    constructor(cornerStyle = 'round') {
        super();
        this._cornerStyle = normalizeCornerStyle(cornerStyle);
        this._snippet = newContentSnippet(this._cornerStyle);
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
        // Most recently drawn first; one cached place entry per density key.
        this._buffers = [];
        // Recent target place keys, to allocate a new density only when it settles.
        this._recentKeys = [];
        this._layoutPlace = null;
        this._layout = null;
        this._layoutError = false;
        this._interiorCache = null;
        this._outsideCache = null;
        this._probeRects = [];
        this._clipRect = Mtk.Rectangle.new(0, 0, 1, 1);
        this._refreshIds = new Set();
        this._point = new Graphene.Vec4();
        this._color = new Cogl.Color();
        this._bypass = false;
        this._pruneId = 0;
        this._bufferHold = false;
        // One optional full-window buffer for high-damage paints, released
        // once damage pauses.
        this._full = null;
        this._fullPruneId = 0;
        this._highDamageAt = 0;
        // Geometry updates suppress the full-window route until a resize settles.
        this._geometryChanged = 0;
        this._damageObserver = null;
        // Last placement, reused while the actor and stage view stay put.
        this._placeCache = null;
    }

    /**
     * Observe the redraw clip of dirty paints. The colour sampler uses this
     * to tell whether surface damage reached its sampled top band before
     * reading any pixels back. Pass null to detach. The clip is null when the
     * paint transform is not a simple stage-aligned translation; observers
     * must treat that as "touch everything" to stay conservative.
     */
    setDamageObserver(observer) {
        this._damageObserver = typeof observer === 'function'
            ? observer : null;
    }

    /**
     * Switch the mask corner shape. Cached strip buffers contain pixels
     * masked with the old shader, so drop them before the next paint.
     */
    setCornerStyle(cornerStyle) {
        const style = normalizeCornerStyle(cornerStyle);
        if (style === this._cornerStyle)
            return false;
        this._cornerStyle = style;
        this._snippet = newContentSnippet(style);
        this._release();
        this.queue_repaint();
        return true;
    }

    /**
     * Paint the actor without this effect for one offscreen read, such as the
     * colour sample. Unlike disabling the effect, this keeps its buffers.
     * A synchronous read may skip queueing until it restores the bypass.
     */
    setBypassed(bypass, queueRepaint = true) {
        const value = Boolean(bypass);
        if (value === this._bypass)
            return;
        this._bypass = value;
        if (queueRepaint)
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
            this._disposeFull();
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
        this._disposeFull();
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
        const geometryChanged = !this._windowSet ||
            this._actorWidth !== actorWidth ||
            this._actorHeight !== actorHeight ||
            this._offsetX !== offsetX || this._offsetY !== offsetY ||
            this._width !== width || this._height !== height ||
            this._scale !== scale;
        if (this._windowSet && !geometryChanged && sameRadii)
            return;
        this._placeCache = null;
        this._windowSet = true;
        if (geometryChanged) {
            this._geometryChanged = GLib.get_monotonic_time();
            this._disposeFull();
        }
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

    /**
     * Include the embedded titlebar/frame child in this actor's paint
     * volume. MetaWindowActorX11 overrides get_paint_volume with only the
     * client surface (plus its own shadow, which opaque windows alone have),
     * so an ARGB window without a Mutter shadow would otherwise cull the
     * reserved frame strip entirely.
     */
    vfunc_modify_paint_volume(volume) {
        if (!this._windowSet)
            return true;
        try {
            const origin = new Graphene.Point3D({
                x: this._offsetX, y: this._offsetY, z: 0,
            });
            volume.set_origin(origin);
            volume.set_width(Math.max(1, this._width));
            volume.set_height(Math.max(1, this._height));
        } catch (_e) {
            // Older bindings: keep the actor's own volume.
        }
        return true;
    }

    vfunc_paint(node, paintContext, flags) {
        const actor = this.get_actor();
        if (this._bypass) {
            node.add_child(Clutter.ActorNode.new(actor, -1));
            return;
        }
        const dirty = (flags & Clutter.EffectPaintFlags.ACTOR_DIRTY) !== 0;
        this._prune();
        if (this._full && GLib.get_monotonic_time() - this._full.drawn >=
            KEEP_USEC)
            this._disposeFull();

        const clone = actor.is_in_clone_paint?.() ?? false;
        let position = null;
        let size = null;
        if (!clone) {
            try {
                position = actor.get_transformed_position?.() ?? null;
                size = actor.get_transformed_size?.() ?? null;
            } catch (_e) {
                position = null;
                size = null;
            }
        }
        const framebuffer = paintContext.get_framebuffer();
        const place = this._placementFor(framebuffer, actor, clone,
            position, size);
        const clip = redrawClip(paintContext, actor,
            {aligned: place.stageAligned, inClone: clone, position, size});
        if (dirty && this._damageObserver)
            this._damageObserver(clip);
        if (this._paintInterior(node, place, clip))
            return;
        if (this._paintTiled(node, place, dirty, framebuffer, clip))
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

    // Reuse the last placement while the framebuffer, viewport, actor
    // transform and resource scale are unchanged. The common steady paint
    // then skips the projection matrices, vector transforms and paint-volume
    // query every frame.
    _placementFor(framebuffer, actor, clone, position, size) {
        const scale = actor.get_resource_scale();
        const viewport = framebuffer.get_viewport4fv();
        const cache = this._placeCache;
        if (!clone && position && size && cache &&
            cache.framebuffer === framebuffer &&
            cache.vx === viewport[0] && cache.vy === viewport[1] &&
            cache.vw === viewport[2] && cache.vh === viewport[3] &&
            cache.x === position[0] && cache.y === position[1] &&
            cache.width === size[0] && cache.height === size[1] &&
            cache.scale === scale)
            return cache.place;
        const place = this._placement(framebuffer, actor, scale, viewport);
        if (!clone && position && size) {
            this._placeCache = {
                framebuffer, vx: viewport[0], vy: viewport[1],
                vw: viewport[2], vh: viewport[3],
                x: position[0], y: position[1],
                width: size[0], height: size[1], scale, place,
            };
        } else {
            this._placeCache = null;
        }
        return place;
    }

    // Where the actor is painted, with the density its pixels land on.
    _placement(framebuffer, actor = this.get_actor(), scale = null,
        viewport = null) {
        const modelview = framebuffer.get_modelview_matrix();
        const transform = modelview.multiply(framebuffer.get_projection_matrix());
        const viewport4 = viewport ?? framebuffer.get_viewport4fv();
        const [ox, oy] = this._project(transform, viewport4, 0, 0);
        const [rx, ry] = this._project(transform, viewport4, 100, 0);
        const [dx, dy] = this._project(transform, viewport4, 0, 100);
        const scaleX = (rx - ox) / 100;
        const scaleY = (dy - oy) / 100;

        // Rotated, mirrored and magnified paints are buffered at the actor's resource scale.
        const resourceScale = scale ?? actor.get_resource_scale();
        const aligned = Math.abs(ry - oy) < 0.1 && Math.abs(dx - ox) < 0.1 &&
            scaleX > 0 && scaleY > 0 && Math.max(scaleX, scaleY) <= resourceScale + EPSILON;
        const place = aligned
            ? this._fit(true, scaleX, scaleY, ox, oy)
            : this._fit(false, resourceScale, resourceScale);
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
        // The current effect's own modify_paint_volume is not part of the
        // volume returned during its paint. Include the decorated window
        // rect explicitly so an embedded frame strip above the client is
        // rendered too (MetaWindowActorX11 reports only the client surface
        // for ARGB windows, which have no Mutter shadow volume).
        if (this._windowSet) {
            x1 = Math.min(x1, this._offsetX);
            y1 = Math.min(y1, this._offsetY);
            x2 = Math.max(x2, this._offsetX + this._width);
            y2 = Math.max(y2, this._offsetY + this._height);
        }
        x1 = Math.floor(x1);
        y1 = Math.floor(y1);
        const boundsX2 = Math.ceil(x2);
        const boundsY2 = Math.ceil(y2);
        const startX = ox + densityX * x1;
        const startY = oy + densityY * y1;
        return {
            key: `${densityX.toFixed(4)} ${densityY.toFixed(4)}`,
            aligned, densityX, densityY, x1, y1,
            boundsX1: x1, boundsY1: y1,
            boundsX2, boundsY2,
            shiftX: aligned ? Math.max(0, startX - Math.floor(startX + EPSILON)) : 0,
            shiftY: aligned ? Math.max(0, startY - Math.floor(startY + EPSILON)) : 0,
            width: Math.ceil((boundsX2 - x1) * densityX - EPSILON) + 2,
            height: Math.ceil((boundsY2 - y1) * densityY - EPSILON) + 2,
            texelScale: (densityX + densityY) / 2,
        };
    }

    _interiorFor(place) {
        const offsetX = this._offsetX;
        const offsetY = this._offsetY;
        const width = Math.max(1, this._width);
        const height = Math.max(1, this._height);
        const texelScale = place.texelScale;
        const radii = this._radii;
        const cache = this._interiorCache;
        if (cache &&
            cache.offsetX === offsetX && cache.offsetY === offsetY &&
            cache.width === width && cache.height === height &&
            cache.texelScale === texelScale &&
            cache.radii[0] === radii?.[0] &&
            cache.radii[1] === radii?.[1] &&
            cache.radii[2] === radii?.[2] &&
            cache.radii[3] === radii?.[3])
            return cache;
        const interior = contentInterior(offsetX, offsetY, width, height,
            radii, texelScale);
        const result = cache ?? {
            radii: new Array(4),
            box: new Clutter.ActorBox(),
            interior: null,
        };
        result.offsetX = offsetX;
        result.offsetY = offsetY;
        result.width = width;
        result.height = height;
        result.texelScale = texelScale;
        for (let i = 0; i < 4; i++)
            result.radii[i] = radii?.[i];
        result.interior = interior;
        if (interior)
            result.box.init(interior.x1, interior.y1,
                interior.x2, interior.y2);
        this._interiorCache = result;
        return result;
    }

    _outsideRectsFor(clip, actor, interior, place = null) {
        const cache = this._outsideCache ??
            (this._outsideCache = {rects: null});
        const boundsX1 = Number.isFinite(place?.boundsX1)
            ? place.boundsX1 : 0;
        const boundsY1 = Number.isFinite(place?.boundsY1)
            ? place.boundsY1 : 0;
        const boundsX2 = Number.isFinite(place?.boundsX2)
            ? place.boundsX2 : actor.width;
        const boundsY2 = Number.isFinite(place?.boundsY2)
            ? place.boundsY2 : actor.height;
        if (cache.rects && cache.interior === interior &&
            cache.ox === clip.ox && cache.oy === clip.oy &&
            cache.sx === clip.sx && cache.sy === clip.sy &&
            cache.boundsX1 === boundsX1 && cache.boundsY1 === boundsY1 &&
            cache.boundsX2 === boundsX2 && cache.boundsY2 === boundsY2)
            return cache.rects;
        const rects = contentOutsideRects(
            clip.ox + clip.sx * boundsX1,
            clip.oy + clip.sy * boundsY1,
            clip.sx, clip.sy,
            Math.max(0, boundsX2 - boundsX1),
            Math.max(0, boundsY2 - boundsY1), interior);
        cache.interior = interior;
        cache.ox = clip.ox;
        cache.oy = clip.oy;
        cache.sx = clip.sx;
        cache.sy = clip.sy;
        cache.boundsX1 = boundsX1;
        cache.boundsY1 = boundsY1;
        cache.boundsX2 = boundsX2;
        cache.boundsY2 = boundsY2;
        cache.rects = rects;
        return rects;
    }

    /**
     * Paint a redraw clip that lies wholly inside the mask's opaque interior
     * directly from the client actor. No rounded edge is touched, so this
     * stays exact at fractional scales and subpixel positions while skipping
     * the offscreen buffer and corner work for local damage.
     */
    _paintInterior(node, place, clip) {
        const actor = this.get_actor();
        if (!clip)
            return false;
        const info = this._interiorFor(place);
        const interior = info.interior;
        if (!interior)
            return false;
        try {
            const rects = this._outsideRectsFor(clip, actor, interior,
                place);
            if (rects.length === 0)
                return false;
            const rect = this._clipRect;
            for (const [x1, y1, x2, y2] of rects) {
                rect.x = x1;
                rect.y = y1;
                rect.width = x2 - x1;
                rect.height = y2 - y1;
                if (clip.region.contains_rectangle(rect) !==
                    Mtk.RegionOverlap.OUT)
                    return false;
            }
        } catch (_e) {
            return false;
        }
        const clipNode = Clutter.ClipNode.new();
        clipNode.add_rectangle(info.box);
        clipNode.add_child(Clutter.ActorNode.new(actor, -1));
        node.add_child(clipNode);
        return true;
    }

    /**
     * Paint the client actor once through the direct rectangle and draw the
     * cached rim strips around it. Only strips touched by the redraw clip are
     * re-rendered.
     */
    _paintTiled(node, place, dirty, framebuffer, sharedClip) {
        if (!place || !(place.densityX > 0) || !(place.densityY > 0))
            return false;
        const actor = this.get_actor();
        const settled = this._settledPlace(place, framebuffer);
        this._rememberPlace(place);
        const targetLayout = this._tileLayout(place);
        const clip = dirty ? sharedClip : null;
        // High-damage updates (video, animations) render the client once into
        // one full-window buffer instead of re-entering it per strip.
        if (targetLayout && this._useFullWindow(actor, place, dirty, clip,
            targetLayout, settled)) {
            const full = this._fullFor(place);
            if (full) {
                this._placeFull(full, place);
                const fill = Clutter.LayerNode.new_to_framebuffer(
                    full.framebuffer, full.pipeline);
                node.add_child(fill);
                fill.add_child(Clutter.ActorNode.new(actor, 255));
                const opacity = actor.get_paint_opacity() / 255;
                if (full.colorOpacity !== opacity) {
                    full.colorOpacity = opacity;
                    this._color.init_from_4f(opacity, opacity, opacity, opacity);
                    full.pipeline.set_color(this._color);
                }
                const draw = Clutter.PipelineNode.new(full.pipeline);
                node.add_child(draw);
                const {densityX, densityY, x1, y1, shiftX, shiftY,
                    width, height} = place;
                const left = x1 - shiftX / densityX;
                const top = y1 - shiftY / densityY;
                full.box.init(left, top, left + width / densityX,
                    top + height / densityY);
                draw.add_texture_rectangle(full.box, 0, 0,
                    Math.min(1, width / full.size[0]),
                    Math.min(1, height / full.size[1]));
                for (const cached of this._buffers) {
                    cached.stripIds.clear();
                    cached.layoutKey = '';
                }
                full.drawn = GLib.get_monotonic_time();
                this._scheduleFullPrune();
                if (this._buffers.length > 1)
                    this._scheduleIdlePrune();
                return true;
            }
        }
        const buffer = this._bufferFor(place, settled);
        if (!buffer?.place)
            return false;
        // A buffer at another density is a stopgap while the place settles:
        // request the follow-up paint that allocates the target density.
        if (buffer.place.key !== place.key)
            this.queue_repaint();
        const layout = this._tileLayout(buffer.place);
        if (!layout)
            return false;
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
            return clipRectangleOverlap(clip, this._clipRect, strip.x1,
                strip.y1, strip.x2, strip.y2) !== Mtk.RegionOverlap.OUT;
        };
        const refresh = stripRefreshPlan(layout.strips, buffer.stripIds,
            touches);
        if (refresh.ids.length > 0)
            this._fillStrips(node, buffer, layout, refresh);
        // Fill strips before the direct paint so their background blur
        // samples the clean backdrop; paint the one direct rectangle next,
        // then draw the cached strips over the target framebuffer.
        this._paintDirect(node, layout.direct);
        if (layout.strips.length > 0)
            this._paintStrips(node, buffer, layout);
        const now = GLib.get_monotonic_time();
        buffer.drawn = now;
        if (this._buffers[0] !== buffer) {
            this._buffers = [buffer,
                ...this._buffers.filter(item => item !== buffer)];
        }
        if (layout.strips.length > 0)
            this._scheduleIdlePrune();
        return true;
    }

    /**
     * Cache the left/right corner columns and thin top/bottom rims, and paint
     * the opaque middle through one direct rectangle. A single direct paint
     * keeps compositor background blur from sampling earlier paint output.
     * Every paint avoids a full-window offscreen buffer.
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
        const actor = this.get_actor();
        const boundsX1 = Number.isFinite(place.boundsX1)
            ? place.boundsX1 : 0;
        const boundsY1 = Number.isFinite(place.boundsY1)
            ? place.boundsY1 : 0;
        const boundsX2 = Number.isFinite(place.boundsX2)
            ? place.boundsX2 : actor?.width ?? 0;
        const boundsY2 = Number.isFinite(place.boundsY2)
            ? place.boundsY2 : actor?.height ?? 0;
        const layout = contentStripLayout({
            offsetX: this._offsetX,
            offsetY: this._offsetY,
            width: Math.max(1, this._width),
            height: Math.max(1, this._height),
            radii: this._radii,
            texelScale: place.texelScale,
            densityX: dx,
            densityY: dy,
            baseLeft,
            baseTop,
            boundsX: boundsX1,
            boundsY: boundsY1,
            actorWidth: Math.max(0, boundsX2 - boundsX1),
            actorHeight: Math.max(0, boundsY2 - boundsY1),
        });
        if (!layout)
            return null;
        const strips = layout.strips.map(strip => {
            const box = new Clutter.ActorBox();
            box.init(strip.x1, strip.y1, strip.x2, strip.y2);
            return {...strip, box};
        });
        const rect = layout.direct;
        const direct = rect ? {box: new Clutter.ActorBox()} : null;
        if (direct)
            direct.box.init(rect.x1, rect.y1, rect.x2, rect.y2);
        const key = strips.map(strip =>
            `${strip.id}:${strip.x1},${strip.y1},${strip.x2},${strip.y2}`)
            .join('|') + '#' + (rect ?
            `${rect.x1},${rect.y1},${rect.x2},${rect.y2}` : '');
        const result = {strips, direct, key};
        this._layoutPlace = place;
        this._layout = result;
        return result;
    }

    /**
     * High-damage paints render the client once into one full-window buffer.
     * Local damage stays on the cached rim and direct clipped rectangle.
     */
    _useFullWindow(actor, place, dirty, clip, layout, settled) {
        if (!dirty || !layout || layout.strips.length <= 1 ||
            !place.stageAligned || !place.aligned ||
            actor.is_in_clone_paint?.()) {
            this._highDamageAt = 0;
            return false;
        }
        const now = GLib.get_monotonic_time();
        if ((this._geometryChanged &&
                now - this._geometryChanged < RESIZE_USEC) ||
            (!settled && this._full?.place?.key !== place.key)) {
            this._highDamageAt = 0;
            return false;
        }
        if (clip && !this._clipCoversWindow(clip)) {
            this._highDamageAt = 0;
            return false;
        }
        const previous = this._highDamageAt;
        this._highDamageAt = now;
        if (this._full)
            return true;
        return previous > 0 && now - previous <= FULL_PRESSURE_USEC;
    }

    // A full-window buffer clears and repaints the whole actor, so only use
    // it when the redraw clip itself covers the whole decorated window.
    // Partially damaged animations stay on the tiled path so the stage keeps
    // its existing pixels outside the damage (and child actors outside the
    // clip cannot disappear from the fresh buffer).
    _clipCoversWindow(clip) {
        try {
            const x1 = clip.ox + clip.sx * this._offsetX;
            const y1 = clip.oy + clip.sy * this._offsetY;
            const x2 = x1 + clip.sx * this._width;
            const y2 = y1 + clip.sy * this._height;
            if (!(x2 > x1) || !(y2 > y1) ||
                !Number.isFinite(x1) || !Number.isFinite(y1) ||
                !Number.isFinite(x2) || !Number.isFinite(y2))
                return false;
            const left = Math.floor(x1);
            const top = Math.floor(y1);
            const rect = this._probeRect(0, left, top,
                Math.ceil(x2) - left, Math.ceil(y2) - top);
            return clip.region.contains_rectangle(rect) ===
                Mtk.RegionOverlap.IN;
        } catch (_e) {
            return false;
        }
    }

    _probeRect(index, x, y, width, height) {
        let rect = this._probeRects[index];
        if (!rect) {
            rect = Mtk.Rectangle.new(0, 0, 0, 0);
            this._probeRects[index] = rect;
        }
        rect.x = x;
        rect.y = y;
        rect.width = width;
        rect.height = height;
        return rect;
    }

    _fullFor(place) {
        this._ensureTemplate();
        const width = Math.max(1, Math.ceil(place.width));
        const height = Math.max(1, Math.ceil(place.height));
        let full = this._full;
        if (!full) {
            full = {
                framebuffer: null,
                pipeline: null,
                size: [0, 0],
                place: null,
                box: new Clutter.ActorBox(),
                colorOpacity: -1,
                drawn: 0,
            };
            this._full = full;
        }
        if (!full.pipeline) {
            full.pipeline = this._template.copy();
            full.pipeline.set_layer_filters(0,
                Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
        }
        if (!full.framebuffer || full.size[0] !== width ||
            full.size[1] !== height) {
            const context = getCoglContext(this.get_actor());
            const framebuffer = Cogl.Offscreen.new_with_texture(
                Cogl.Texture2D.new_with_size(context, width, height));
            framebuffer.allocate();
            framebuffer.orthographic(0, 0, width, height, -1, 1);
            full.framebuffer = framebuffer;
            full.size = [width, height];
            full.pipeline.set_layer_texture(0, framebuffer.get_texture());
            // Replacing the layer texture resets copied snippet uniforms;
            // fboMap and texelScale are uploaded per place afterwards.
            this._uploadShared(full.pipeline);
        }
        return full;
    }

    _placeFull(full, place) {
        if (full.place && sameLayoutPlace(full.place, place))
            return;
        const {densityX, densityY, x1, y1, shiftX, shiftY} = place;
        const modelview = new Graphene.Matrix().init_scale(densityX, densityY, 1);
        modelview.translate(new Graphene.Point3D({
            x: shiftX - x1 * densityX,
            y: shiftY - y1 * densityY,
            z: 0,
        }));
        full.framebuffer.set_modelview_matrix(modelview);
        const left = x1 - shiftX / densityX;
        const top = y1 - shiftY / densityY;
        const map = [left, top, full.size[0] / densityX,
            full.size[1] / densityY];
        this._upload(full.pipeline, 'fboMap', map);
        this._upload(full.pipeline, 'texelScale', [place.texelScale]);
        full.place = place;
    }

    _scheduleFullPrune() {
        if (!this._full || this._fullPruneId)
            return;
        this._armFullPrune(IDLE_PRUNE_MS);
    }

    _armFullPrune(delayMs) {
        this._fullPruneId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs,
            () => {
                this._fullPruneId = 0;
                if (!this._full)
                    return GLib.SOURCE_REMOVE;
                const elapsed = GLib.get_monotonic_time() - this._full.drawn;
                if (elapsed < KEEP_USEC) {
                    this._armFullPrune(IDLE_PRUNE_MS);
                    return GLib.SOURCE_REMOVE;
                }
                this._disposeFull();
                return GLib.SOURCE_REMOVE;
            });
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

    _paintDirect(node, direct) {
        if (!direct)
            return;
        // One direct paint into the target framebuffer keeps background blur
        // from sampling pixels an earlier paint of this actor wrote.
        const clipNode = Clutter.ClipNode.new();
        clipNode.add_rectangle(direct.box);
        clipNode.add_child(Clutter.ActorNode.new(this.get_actor(), -1));
        node.add_child(clipNode);
    }

    _fillStrips(node, buffer, layout, refresh) {
        const ids = this._refreshIds;
        ids.clear();
        for (const id of refresh.ids)
            ids.add(id);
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
        const now = GLib.get_monotonic_time();
        const resizing = buffer.resized > 0 &&
            now - buffer.resized < RESIZE_USEC;
        const allocate = !state ||
            state.size[0] < strip.widthPx ||
            state.size[1] < strip.heightPx ||
            (!resizing && (state.size[0] > strip.widthPx + 2 ||
                state.size[1] > strip.heightPx + 2));
        if (allocate) {
            const growth = resizing ? GROWTH : 1;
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
                    matrix: new Graphene.Matrix(),
                    point: new Graphene.Point3D(),
                    modelDensityX: NaN,
                    modelDensityY: NaN,
                    modelX: NaN,
                    modelY: NaN,
                    map: [0, 0, 0, 0],
                    mapX: NaN,
                    mapY: NaN,
                    mapWidth: NaN,
                    mapHeight: NaN,
                    mapDensityX: NaN,
                    mapDensityY: NaN,
                    texelScale: [0],
                    opacity: -1,
                };
                buffer.strips.set(strip.id, state);
            } else {
                state.framebuffer = framebuffer;
                state.size = [width, height];
            }
            state.pipeline.set_layer_texture(0,
                framebuffer.get_texture());
            // A copied pipeline inherits snippet uniforms lazily; replacing
            // its layer texture before writing one drops the shared values
            // (radii, window offset and size), so upload them explicitly.
            this._uploadShared(state.pipeline);
        }
        const modelChanged = state.modelDensityX !== densityX ||
            state.modelDensityY !== densityY ||
            state.modelX !== strip.x1 ||
            state.modelY !== strip.y1;
        if (modelChanged) {
            state.modelDensityX = densityX;
            state.modelDensityY = densityY;
            state.modelX = strip.x1;
            state.modelY = strip.y1;
            state.matrix.init_scale(densityX, densityY, 1);
            state.point.x = -strip.x1 * densityX;
            state.point.y = -strip.y1 * densityY;
            state.point.z = 0;
            state.matrix.translate(state.point);
        }
        if (modelChanged || allocate)
            state.framebuffer.set_modelview_matrix(state.matrix);
        const [width, height] = state.size;
        const mapChanged = state.mapX !== strip.x1 ||
            state.mapY !== strip.y1 ||
            state.mapWidth !== width ||
            state.mapHeight !== height ||
            state.mapDensityX !== densityX ||
            state.mapDensityY !== densityY;
        if (mapChanged) {
            state.mapX = strip.x1;
            state.mapY = strip.y1;
            state.mapWidth = width;
            state.mapHeight = height;
            state.mapDensityX = densityX;
            state.mapDensityY = densityY;
            state.map[0] = strip.x1;
            state.map[1] = strip.y1;
            state.map[2] = width / densityX;
            state.map[3] = height / densityY;
        }
        this._uniforms.set('fboMap', state.map);
        if (mapChanged || allocate)
            this._upload(state.pipeline, 'fboMap', state.map);
        const texelScale = (densityX + densityY) / 2;
        const texelChanged = state.texelScale[0] !== texelScale;
        if (texelChanged)
            state.texelScale[0] = texelScale;
        if (texelChanged || allocate)
            this._upload(state.pipeline, 'texelScale', state.texelScale);
        return state;
    }

    _paintStrips(node, buffer, layout) {
        const actor = this.get_actor();
        const place = buffer.place;
        const opacity = actor.get_paint_opacity() / 255;
        let colorReady = false;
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
            if (state.opacity !== opacity) {
                state.opacity = opacity;
                if (!colorReady) {
                    colorReady = true;
                    this._color.init_from_4f(opacity, opacity, opacity,
                        opacity);
                }
                state.pipeline.set_color(this._color);
            }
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
        this._ensureTemplate();
        const buffer = {
            pipeline: this._template.copy(),
            strips: new Map(),
            place: null,
            resized: 0,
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

    _ensureTemplate() {
        if (this._template)
            return;
        const context = getCoglContext(this.get_actor());
        this._template = this._snippet.createPipeline(context);
        this._template.set_layer_filters(0,
            Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
    }

    _disposeFull() {
        if (this._fullPruneId) {
            GLib.source_remove(this._fullPruneId);
            this._fullPruneId = 0;
        }
        this._highDamageAt = 0;
        if (!this._full)
            return;
        this._full.framebuffer = null;
        this._full.pipeline = null;
        this._full = null;
    }

    _place(buffer, place) {
        const previous = buffer.place;
        if (previous &&
            (previous.width !== place.width ||
                previous.height !== place.height))
            buffer.resized = GLib.get_monotonic_time();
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
        if (this._full?.pipeline)
            this._uploadShared(this._full.pipeline);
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
        this._disposeFull();
        for (const buffer of this._buffers)
            this._disposeBuffer(buffer);
        this._geometryChanged = 0;
        this._template = null;
        this._buffers = [];
        this._recentKeys = [];
        this._layoutPlace = null;
        this._layout = null;
        this._placeCache = null;
        this._windowSet = false;
        // Keep the configured radii: the tiled paint path needs the current
        // shape even when the cached buffers are dropped by reset()/enable
        // transitions before another updateWindow() arrives.
    }
});
