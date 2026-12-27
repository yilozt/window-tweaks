// Colour sampling controller for one frame.
//
// Owns the sampling timers and state machine: damage-driven coalesced
// sampling (including the one-readback continuous-damage fast path), the
// two-sample confirmation and the manual resample request. It derives the
// chrome palette and hands it to the frame through a callback; it never
// touches actors or styles itself.

import GLib from 'gi://GLib';
import Mtk from 'gi://Mtk';

import {clipTouchesBand} from '../chrome/paintClip.js';
import {debugLog} from '../infra/log.js';
import {stateKey} from '../core/stateKey.js';
import {sampledChromePalette, toHex} from '../style/contentColors.js';
import {decideSample} from '../color/colourSample.js';
import {CONFIRM_SAMPLE_DELAY_MS, CONTENT_SAMPLE_BAND,
    CONTENT_SAMPLE_EDGE, DAMAGE_SETTLE_MS, GPU_FULL_REFRESH_INTERVAL_MS,
    GPU_SAMPLE_INTERVAL_MS, REALTIME_SAMPLE_MS,
    damageSampleDelay} from '../color/sampleCadence.js';
import {sampleWindowTop} from '../color/windowColors.js';

const SAMPLE_RETRY_MS = 600;
// Retry an unready first sample quickly before falling back to the slow
// retry: a frame created before its client painted must not show the theme
// titlebar for the first paint.
const FIRST_SAMPLE_RETRY_MS = 50;
const FIRST_SAMPLE_RETRIES = 4;
// If the effect never paints a damage frame (it can be bypassed or detached
// between layout passes), sample once rather than losing the update.
const DAMAGE_PAINT_TIMEOUT_MS = DAMAGE_SETTLE_MS * 2;
function nowMs() {
    return Math.floor(GLib.get_monotonic_time() / 1000);
}

export class ColorSampler {
    /**
     * @param {object} options
     * @param {Meta.Window} options.win the decorated window
     * @param {Clutter.Actor} options.clientActor the client painting actor
     * @param {boolean} [options.active] whether sampling starts enabled
     * @param {() => Array<object>} [options.suspendEffects] effects to bypass
     *   during readback
     * @param {() => Array<object>} [options.suspendActors] child actors to hide
     *   during readback
     * @param {() => boolean} [options.isVisible] whether the frame actor is
     *   visible for sampling
     * @param {() => boolean} [options.isClosing] whether the window is closing
     * @param {() => boolean} [options.isGpuFillActive] whether the titlebar
     *   background is painted from the GPU top-band sample
     * @param {() => ?Promise<?{r,g,b,a}>} [options.readGpuAverage] reads the
     *   GPU 1 x 1 average texture for the slow contrast refresh
     * @param {(palette: ?object, changed: boolean) => void} [options.onPalette]
     *   receives every accepted palette, with whether the look changed
     */
    constructor({
        win,
        clientActor,
        active = false,
        suspendEffects = () => [],
        suspendActors = () => [],
        isVisible = () => true,
        isClosing = () => false,
        isGpuFillActive = () => false,
        readGpuAverage = () => null,
        onPalette = () => {},
    }) {
        this.win = win;
        this.clientActor = clientActor;
        this._suspendEffects = suspendEffects;
        this._suspendActors = suspendActors;
        this._isVisible = isVisible;
        this._isClosing = isClosing;
        this._isGpuFillActive = isGpuFillActive;
        this._readGpuAverage = readGpuAverage;
        this._onPalette = onPalette;
        this._active = Boolean(active);
        this._destroyed = false;
        // The safe first look is a reserved strip; a single sample that
        // differs is held until the next one agrees.
        this._sampleKind = 'uniform';
        this._gpuAverageCount = 0;
        this._sampleVotes = 0;
        this._sampleId = 0;
        this._dirtySampleId = 0;
        this._damageWaitId = 0;
        this._dirtyPending = false;
        this._damageAwaitingPaint = false;
        this._observingDamage = false;
        this._sampling = false;
        this._resamplePending = false;
        this._needsSampleOnShow = false;
        this._sampleKey = null;
        this._sampleCount = 0;
        // The previous sample's cells, for the motion check between samples.
        this._sampleCells = null;
        // The cells of the held candidate sample, so a flat strip that
        // repeats after a colour change confirms as a fixed strip and not as
        // moving content.
        this._pendingCells = null;
        // Consecutive empty first samples before stopping retries.
        this._emptySamples = 0;
        // The accepted full sample's trim and (absent) partition, used by
        // continuous-damage updates to skip the summary readback.
        this._fastCache = null;
        // The active sidebar partition, so GPU-average pattern updates never
        // overwrite the per-column bands with a whole-strip palette.
        this._partition = null;
        this._lastFocused = Boolean(win.appears_focused);
        this._lastDamageAt = 0;
        this._lastSampleAt = 0;
        this._burstStartAt = 0;
        this._lastFullSampleAt = 0;
        this._damageProbe = Mtk.Rectangle.new(0, 0, 1, 1);
    }

    /** Whether a sample timer or readback is currently pending. */
    get pending() {
        return Boolean(this._sampleId || this._dirtySampleId ||
            this._damageWaitId || this._sampling);
    }

    /** Number of top-edge readbacks that returned a sample. */
    get sampleCount() {
        return this._sampleCount;
    }

    /** Number of slow 1 x 1 GPU-average contrast refreshes. */
    get gpuAverageCount() {
        return this._gpuAverageCount;
    }

    /**
     * Whether the frame's content effect reports which damage reached the
     * top edge. When false, every damage notification triggers a sample.
     */
    setDamageObservable(observable) {
        if (this._destroyed)
            return;
        const next = Boolean(observable);
        if (this._observingDamage === next)
            return;
        this._observingDamage = next;
        if (!next && this._damageAwaitingPaint)
            this._flushUnpaintedDamage();
    }

    /** Enable sampling after an explicit switch-on, resetting confirmation. */
    enable(delay = 0) {
        if (this._destroyed)
            return;
        this._resetConfirmation();
        this._active = true;
        this.scheduleSample(delay);
    }

    /** Disable sampling, cancelling timers and dropping pending requests. */
    disable() {
        if (this._destroyed)
            return;
        this._resetConfirmation();
        this._active = false;
        this._cancelSample();
        this._resamplePending = false;
        this._sampleKey = null;
        this._fastCache = null;
        this._partition = null;
    }

    /** Cancel timers while the frame is hidden; ensureSample() resumes. */
    suspend() {
        if (this._destroyed)
            return;
        this._cancelSample();
        this._resamplePending = false;
        this._fastCache = null;
        this._partition = null;
        this._needsSampleOnShow = true;
    }

    _resetConfirmation() {
        this._sampleKind = 'uniform';
        this._sampleVotes = 0;
        this._sampleCells = null;
        this._pendingCells = null;
        this._emptySamples = 0;
        this._fastCache = null;
        this._partition = null;
        this._damageAwaitingPaint = false;
        this._needsSampleOnShow = false;
        this._cancelDamageWait();
        this._lastFocused = Boolean(this.win.appears_focused);
        this._lastDamageAt = 0;
        this._lastSampleAt = 0;
        this._lastFullSampleAt = 0;
        this._burstStartAt = 0;
    }

    /**
     * Sample the content again after the user asks for it. A request that
     * lands while a sample is in flight is folded into one more run.
     */
    resample() {
        if (this._destroyed || !this._active || !this._isVisible())
            return;
        this._sampleKey = null;
        // A refresh starts a new motion baseline; the content may have
        // changed a lot since the previous sample.
        this._sampleCells = null;
        this._pendingCells = null;
        this._emptySamples = 0;
        this._fastCache = null;
        this._partition = null;
        this._damageAwaitingPaint = false;
        this._cancelDamageWait();
        this._lastDamageAt = 0;
        this._burstStartAt = 0;
        if (this._sampling) {
            this._resamplePending = true;
            this._dirtyPending = true;
            return;
        }
        this._requestSample(0);
    }

    _cancelDamageWait() {
        if (!this._damageWaitId)
            return;
        GLib.source_remove(this._damageWaitId);
        this._damageWaitId = 0;
    }

    _cancelSample() {
        this._cancelDamageWait();
        this._damageAwaitingPaint = false;
        if (this._dirtySampleId) {
            GLib.source_remove(this._dirtySampleId);
            this._dirtySampleId = 0;
        }
        this._dirtyPending = false;
        if (!this._sampleId)
            return;
        GLib.source_remove(this._sampleId);
        this._sampleId = 0;
    }

    /** Run a sample soon, replacing any longer pending timer. */
    _requestSample(delay, fromDamage = false, settled = false) {
        if (this._destroyed || !this._active)
            return;
        if (this._sampling) {
            this._dirtyPending = true;
            return;
        }
        if (this._dirtySampleId) {
            GLib.source_remove(this._dirtySampleId);
            this._dirtySampleId = 0;
        }
        this._dirtyPending = false;
        if (this._sampleId) {
            GLib.source_remove(this._sampleId);
            this._sampleId = 0;
        }
        this.scheduleSample(delay, false, fromDamage, settled);
    }

    _realtimeInterval() {
        if (this._sampleKind !== 'pattern')
            return REALTIME_SAMPLE_MS;
        try {
            return this._isGpuFillActive()
                ? GPU_SAMPLE_INTERVAL_MS : REALTIME_SAMPLE_MS;
        } catch (_e) {
            return REALTIME_SAMPLE_MS;
        }
    }

    /**
     * Coalesce a burst of surface damage into one top-edge readback. Keep
     * one timer armed while the burst runs; the callback decides whether the
     * burst settled or continuous damage (a playing video) is ready for its
     * next fast readback, instead of recreating the timer on every frame.
     */
    _armDirtySample() {
        if (this._destroyed || this._isClosing() || !this._active ||
            !this._isVisible() || this._dirtySampleId)
            return;
        if (this._sampling) {
            this._dirtyPending = true;
            return;
        }
        const delay = damageSampleDelay(nowMs(), this._lastDamageAt,
            this._lastSampleAt, this._burstStartAt, DAMAGE_SETTLE_MS,
            this._realtimeInterval());
        this._armDirtyTimer(delay);
    }

    _armDirtyTimer(delay) {
        this._dirtySampleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            Math.max(1, Math.ceil(delay)), () => {
                this._dirtySampleId = 0;
                this._onDirtyTimer();
                return GLib.SOURCE_REMOVE;
            });
    }

    _onDirtyTimer() {
        if (this._destroyed || this._isClosing() || !this._active ||
            !this._isVisible())
            return;
        if (this._sampling) {
            this._dirtyPending = true;
            return;
        }
        const now = nowMs();
        const delay = damageSampleDelay(now, this._lastDamageAt,
            this._lastSampleAt, this._burstStartAt, DAMAGE_SETTLE_MS,
            this._realtimeInterval());
        if (delay > 0) {
            this._armDirtyTimer(delay);
            return;
        }
        // A burst quiet for the settle delay is a headerbar/tab refresh; a
        // sample during continuous damage keeps the motion check and
        // two-sample confirmation.
        const settled = now - this._lastDamageAt >= DAMAGE_SETTLE_MS;
        this._dirtyPending = false;
        this._requestSample(0, true, settled);
    }

    _cancelPendingSampleTimer() {
        if (!this._sampleId)
            return;
        GLib.source_remove(this._sampleId);
        this._sampleId = 0;
    }

    /** Queue a damage-driven sample when the sampled top band changed. */
    _queueDamageSample() {
        if (this._destroyed || this._isClosing() || !this._active ||
            !this._isVisible())
            return;
        const now = nowMs();
        if (!this._burstStartAt ||
            now - this._lastDamageAt > DAMAGE_SETTLE_MS)
            this._burstStartAt = now;
        this._lastDamageAt = now;
        if (this._sampling) {
            this._dirtyPending = true;
            return;
        }
        if (this._dirtySampleId)
            return;
        // Damage supersedes a pending confirmation or retry timer.
        this._cancelPendingSampleTimer();
        this._armDirtySample();
    }

    /** A surface damage notification for this window. */
    onWindowDamaged() {
        if (this._destroyed || this._isClosing() || !this._active ||
            !this._isVisible())
            return;
        if (this._observingDamage) {
            // Wait for the content effect's next dirty paint to tell whether
            // the damage reached the sampled top band.
            this._damageAwaitingPaint = true;
            if (!this._damageWaitId) {
                this._damageWaitId = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT, DAMAGE_PAINT_TIMEOUT_MS, () => {
                        this._damageWaitId = 0;
                        if (!this._destroyed && this._active &&
                            this._damageAwaitingPaint)
                            this._flushUnpaintedDamage();
                        return GLib.SOURCE_REMOVE;
                    });
            }
            return;
        }
        this._queueDamageSample();
    }

    _flushUnpaintedDamage() {
        if (!this._damageAwaitingPaint)
            return;
        this._damageAwaitingPaint = false;
        this._cancelDamageWait();
        this._queueDamageSample();
    }

    /**
     * Called by the content effect's dirty paint with its redraw clip. Only
     * damage overlapping the sampled top band triggers a readback.
     */
    onDamagePainted(clip) {
        if (this._destroyed || !this._active || !this._isVisible() ||
            !this._damageAwaitingPaint)
            return;
        this._damageAwaitingPaint = false;
        this._cancelDamageWait();
        if (!this._touchesSampleBand(clip))
            return;
        this._queueDamageSample();
    }

    _touchesSampleBand(clip) {
        try {
            return clipTouchesBand(clip, this._damageProbe,
                this.clientActor?.width ?? 1, CONTENT_SAMPLE_EDGE,
                CONTENT_SAMPLE_BAND);
        } catch (_e) {
            return true;
        }
    }

    /** Schedule a confirmation/retry timer and any pending damage sample. */
    _scheduleNextSample(delay, retried = false) {
        this.scheduleSample(delay, retried);
        if (this._dirtyPending)
            this._armDirtySample();
    }

    /** Keep exactly one sample timer alive while sampling is on. */
    scheduleSample(delay = 0, retried = false,
        fromDamage = false, settled = false) {
        if (this._destroyed || !this._active || !this._isVisible())
            return;
        if (this._sampleId || this._sampling)
            return;
        if (delay <= 0 && this._dirtySampleId) {
            GLib.source_remove(this._dirtySampleId);
            this._dirtySampleId = 0;
            this._dirtyPending = false;
        }
        this._sampleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._sampleId = 0;
            this._sampleContent(retried, fromDamage, settled);
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Sample once after an enable, focus change or resume from hidden. */
    ensureSample() {
        if (!this._active || this._destroyed || !this._isVisible())
            return;
        const focused = Boolean(this.win.appears_focused);
        if (this._lastFocused !== focused) {
            this._lastFocused = focused;
            this._needsSampleOnShow = false;
            this._requestSample(0);
            return;
        }
        if (this._sampleId || this._sampling || this._dirtySampleId)
            return;
        if (this._needsSampleOnShow) {
            this._needsSampleOnShow = false;
            this._requestSample(0);
            return;
        }
        // A frame first shown has no palette to keep, so read it now
        // instead of showing the theme titlebar until the first damage.
        if (this._sampleKey === null)
            this.scheduleSample(0);
    }

    /**
     * The previous full sample's trim for a one-readback continuous update.
     * Only non-partitioned strips use it, because the grid cannot redetect a
     * sidebar partition; layouts with one take the full path.
     */
    _fastOptions() {
        const cache = this._fastCache;
        if (!cache)
            return null;
        const actor = this.clientActor;
        if (!actor || actor.is_destroyed?.())
            return null;
        const scale = actor.get_resource_scale() || 1;
        const strip = Math.max(1, Math.round(CONTENT_SAMPLE_BAND * scale));
        if (actor.width !== cache.width || actor.height !== cache.height ||
            scale !== cache.scale || strip !== cache.strip)
            return null;
        return {trim: cache.trim, partition: cache.partition};
    }

    _canUseGpuAverage() {
        if (this._sampleKind !== 'pattern' || this._partition ||
            !this._fastCache || this._fastCache.partition !== null)
            return false;
        try {
            if (!this._isGpuFillActive())
                return false;
        } catch (_e) {
            return false;
        }
        return nowMs() - this._lastFullSampleAt <
            GPU_FULL_REFRESH_INTERVAL_MS;
    }

    /**
     * Refresh the CPU foreground/border palette from the GPU 1 x 1 average
     * texture without painting or reading back the client strip. Returns
     * true when handled, false to fall back to the normal CPU sample.
     */
    async _sampleGpuAverage() {
        this._sampling = true;
        let average = null;
        try {
            average = await this._readGpuAverage();
        } catch (_e) {
            average = null;
        } finally {
            this._sampling = false;
        }
        this._lastSampleAt = nowMs();
        if (this._destroyed || !this._active)
            return true;
        if (!this._isVisible()) {
            this._resamplePending = false;
            return true;
        }
        if (!average || this._resamplePending)
            return false;
        this._sampleCount++;
        this._gpuAverageCount++;
        this._emptySamples = 0;
        const uniform = false;
        const sample = {
            color: average,
            average,
            alpha: (Number(average.a ?? 255)) / 255,
            uniform,
            stable: 'pattern',
            coverage: 0,
        };
        this._partition = null;
        const contentColors = sampledChromePalette(sample, uniform, null);
        const titlebarBg = contentColors.titlebarBg;
        const key = stateKey([titlebarBg, contentColors.titlebarFg,
            contentColors.dark, '']);
        const changed = key !== this._sampleKey;
        if (changed) {
            this._sampleKey = key;
            debugLog(`[window-tweaks] colours ${this.win.get_id()} ` +
                `${titlebarBg} ${contentColors.dark ? 'dark' : 'light'} ` +
                `rgb=${average.r},${average.g},${average.b} ` +
                `fg=${contentColors.titlebarFg} ` +
                `uniform=${uniform ? 'yes' : 'no'} ` +
                `alpha=${((Number(average.a ?? 255)) / 255).toFixed(2)} ` +
                `strip=${Math.max(1, Math.round(CONTENT_SAMPLE_BAND *
                    (this.clientActor?.get_resource_scale?.() || 1)))} ` +
                'source=gpu-average');
        }
        this._onPalette(contentColors, changed);
        if (this._dirtyPending) {
            this._dirtyPending = false;
            this._armDirtySample();
        }
        return true;
    }

    /**
     * Read the window's top edge and derive the titlebar palette. A uniform
     * strip tints the reserved bar with its exact colour; a photo, video or
     * other busy strip uses the sampled overall colour so the bar follows the
     * content's brightness. Sampling is driven by surface damage, with the
     * first palette checked once after enabling.
     */
    async _sampleContent(retried = false, fromDamage = false,
        settled = false) {
        if (this._destroyed || !this._active || this._sampling)
            return;
        if (!this._isVisible())
            return;
        if (fromDamage && !settled && !this._resamplePending &&
            this._canUseGpuAverage()) {
            if (await this._sampleGpuAverage())
                return;
            if (this._destroyed || !this._active || !this._isVisible())
                return;
        }
        this._sampling = true;
        let sample = null;
        // The content texture is allocated at the actor's resource scale (the
        // ceil of the monitor scale), so the band is that many times the
        // scale.
        const scale = this.clientActor.get_resource_scale() || 1;
        const strip = Math.max(1, Math.round(CONTENT_SAMPLE_BAND * scale));
        // The periodic full refresh must actually run the column summary:
        // reusing the last fast trim would never redetect a sidebar
        // partition or a changed fixed edge during continuous damage.
        const fullDue = !this._lastFullSampleAt ||
            nowMs() - this._lastFullSampleAt >=
                GPU_FULL_REFRESH_INTERVAL_MS;
        const fast = fromDamage && !settled && !fullDue
            ? this._fastOptions() : null;
        try {
            sample = await sampleWindowTop(this.clientActor, strip,
                this._suspendEffects(), this._suspendActors(),
                CONTENT_SAMPLE_EDGE, fast);
        } finally {
            this._sampling = false;
        }
        this._lastSampleAt = nowMs();
        if (sample && !sample.fast)
            this._lastFullSampleAt = this._lastSampleAt;
        if (this._destroyed || !this._active)
            return;
        if (!this._isVisible()) {
            this._resamplePending = false;
            return;
        }
        // A refresh request that arrived during the sample is not lost.
        const resample = this._resamplePending;
        this._resamplePending = false;
        if (!sample?.color) {
            this._emptySamples++;
            if (this._sampleKey === null &&
                this._emptySamples <= FIRST_SAMPLE_RETRIES) {
                this._scheduleNextSample(FIRST_SAMPLE_RETRY_MS, true);
            } else if (this._sampleKey === null &&
                this._emptySamples === FIRST_SAMPLE_RETRIES + 1) {
                this._scheduleNextSample(SAMPLE_RETRY_MS, true);
            } else if (resample || !retried) {
                this._scheduleNextSample(SAMPLE_RETRY_MS, !resample);
            } else if (this._dirtyPending) {
                this._dirtyPending = false;
                this._armDirtySample();
            }
            return;
        }
        this._sampleCount++;
        this._emptySamples = 0;
        // A lone different frame is a menu, a blink or a repaint, not a new
        // look. Hold it until the next sample agrees, so the bar does not
        // jump between a sampled and a theme palette. A playing video can
        // look like a fixed band in one frame; comparing the cells with the
        // previous sample tells it apart from a titlebar. Only a settled
        // damage burst fast-accepts a uniform strip in one readback; a
        // continuous-damage fast sample and a manual resample keep the usual
        // confirmation.
        const {verdict, confirmed} = decideSample(this._sampleKind,
            this._sampleVotes, sample, this._sampleCells, fromDamage,
            settled, this._pendingCells);
        this._sampleKind = confirmed.kind;
        this._sampleVotes = confirmed.votes;
        if (!confirmed.accept) {
            // Remember the held sample so the next one can tell a persistent
            // flat strip from a moving picture whose next frame differs.
            this._pendingCells = sample.cells ?? null;
            // Confirm soon instead of leaving the look unconfirmed until the
            // next damage; a one-off popup still needs two samples.
            this._scheduleNextSample(CONFIRM_SAMPLE_DELAY_MS);
            return;
        }
        this._pendingCells = null;
        // The rejected frame does not become the motion baseline: an odd
        // animation followed by the normal band must not look like two moving
        // samples in a row and flip the bar.
        this._sampleCells = sample.cells ?? null;
        if (sample.fast) {
            // A one-readback continuous update reused the cached full trim.
        } else if (sample.trim && !sample.partition) {
            this._fastCache = {
                width: this.clientActor.width,
                height: this.clientActor.height,
                scale,
                strip,
                trim: {...sample.trim},
                partition: null,
            };
        } else {
            this._fastCache = null;
        }
        // The accepted look, not the raw sample, decides the palette: an
        // unclear sample only refreshes the current colour.
        const uniform = confirmed.kind === 'uniform';
        const partition = uniform && sample.partition
            ? sample.partition : null;
        this._partition = partition;
        // A fixed top edge tints the reserved bar with its leading shade; a
        // pattern (photo, video, game or busy top edge) uses the sampled
        // overall colour so the bar follows the content's brightness instead
        // of leaving a light theme strip over dark content. Only the explicit
        // hover-transparent mode floats the bar over content.
        const contentColors = sampledChromePalette(sample, uniform,
            partition);
        const titlebarBg = contentColors.titlebarBg;
        const titlebarFg = contentColors.titlebarFg;
        const dark = contentColors.dark;
        const sampledColor = uniform ? sample.color
            : (sample.average ?? sample.color);
        const partitionKey = partition
            ? partition.segments.map(segment => [
                segment.role,
                segment.start.toFixed(4),
                segment.end.toFixed(4),
                [segment.color.r, segment.color.g, segment.color.b],
            ])
            : [];
        const partitionLog = partition
            ? ` partition=${partition.sidebarOnLeft ? 'left' : 'right'} ` +
              `sidebar=${toHex(partition.sidebar.color)} ` +
              `content=${toHex(partition.content.color)} ` +
              `border=${partition.border
                  ? toHex(partition.border.color) : 'none'} ` +
              `segments=${partition.segments.map(segment =>
                  `${segment.start.toFixed(4)}-${segment.end.toFixed(4)}`)
                  .join('/')}`
            : '';
        // Both looks are sampled now: a fixed strip and a pattern's overall
        // colour both change the palette, so the key covers the painted
        // titlebar and its border scheme.
        const key = stateKey([titlebarBg, titlebarFg, dark, partitionKey]);
        const firstPalette = this._sampleKey === null;
        const changed = resample || key !== this._sampleKey;
        if (changed) {
            this._sampleKey = key;
            debugLog(`[window-tweaks] colours ${this.win.get_id()} ` +
                `${titlebarBg} ${dark ? 'dark' : 'light'} ` +
                `rgb=${sampledColor.r},${sampledColor.g},${sampledColor.b} ` +
                `fg=${titlebarFg} ` +
                `uniform=${uniform ? 'yes' : 'no'} ` +
                `coverage=${sample.coverage.toFixed(2)} ` +
                `colors=${sample.colors ?? '?'} ` +
                `transitions=${sample.transitions ?? '?'} ` +
                `motion=${verdict.motion.toFixed(2)} ` +
                `alpha=${Number(sample.alpha ?? 1).toFixed(2)} ` +
                `strip=${strip}` +
                `${fromDamage ? ' source=damage' : ''}${partitionLog}`);
        }
        this._onPalette(contentColors, changed);
        if (this._dirtyPending) {
            this._dirtyPending = false;
            this._armDirtySample();
        } else if (firstPalette) {
            // Verify the very first palette soon: the first paint can still
            // be partial or a transient frame. A different frame is confirmed
            // by the normal hold and quick-confirmation path.
            this._scheduleNextSample(CONFIRM_SAMPLE_DELAY_MS);
        }
    }

    /** Stop all timers and release references. */
    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._cancelSample();
        this._active = false;
        this._resamplePending = false;
        this._sampleKey = null;
        this._sampleCells = null;
        this._pendingCells = null;
        this._fastCache = null;
        this._emptySamples = 0;
        this._lastDamageAt = 0;
        this._lastSampleAt = 0;
        this._burstStartAt = 0;
    }
}
