// Colour sampling controller for one frame.
//
// Owns the sampling timers and state machine: the coalesced surface-damage
// sample, the slow periodic fallback, the two-sample confirmation and the
// manual resample request. It derives the chrome palette and hands it to the
// frame through a callback; it never touches actors or styles itself.

import {debugLog} from '../infra/log.js';
import GLib from 'gi://GLib';

import {stateKey} from '../core/stateKey.js';
import {deriveChromeColors, toHex} from '../style/contentColors.js';
import {decideSample} from '../color/colourSample.js';
import {DAMAGE_SAMPLE_DELAY_MS, STABLE_FALLBACK_AFTER, damageSampleDelay,
    periodicFallbackDelay} from '../color/sampleCadence.js';
import {sampleWindowTop} from '../color/windowColors.js';

const SAMPLE_DELAY_MS = 300;
const SAMPLE_RETRY_MS = 600;
// Coalesce damage bursts into one bounded top-edge readback; the delay and
// throttling policy live in sampleCadence.js.
// A sampled titlebar follows the colour of the window's top edge. Continuous
// damage is bounded to this cadence so a playing video does not stale the
// tint while staying far below a per-frame readback; the same interval spaces
// two-sample confirmation and the pre-damage periodic fallback.
const TOP_SAMPLE_MS = 800;
// The sample reads the first six window pixels of the client, not the whole
// strip the titlebar reserves: the bar sits next to that edge, and a toolbar
// lower down is not what it should blend with.
const CONTENT_SAMPLE_HEIGHT = 6;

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
        onPalette = () => {},
    }) {
        this.win = win;
        this.clientActor = clientActor;
        this._suspendEffects = suspendEffects;
        this._suspendActors = suspendActors;
        this._isVisible = isVisible;
        this._isClosing = isClosing;
        this._onPalette = onPalette;
        this._active = Boolean(active);
        this._destroyed = false;
        // The safe first look is a reserved strip; a single sample that
        // differs is held until the next one agrees.
        this._sampleKind = 'uniform';
        this._sampleVotes = 0;
        this._sampleId = 0;
        this._dirtySampleId = 0;
        this._dirtyPending = false;
        this._sampling = false;
        this._resamplePending = false;
        this._sampleKey = null;
        // The previous sample's cells, for the motion check between samples.
        this._sampleCells = null;
        this._damageSeen = false;
        this._stableSamples = 0;
        this._lastFocused = Boolean(win.appears_focused);
        this._lastDamageAt = 0;
        this._lastSampleAt = 0;
        this._burstStartAt = 0;
    }

    /** Whether a sample timer or readback is currently pending. */
    get pending() {
        return Boolean(this._sampleId || this._dirtySampleId ||
            this._sampling);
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
    }

    /** Cancel timers while the frame is hidden; ensureSample() resumes. */
    suspend() {
        if (this._destroyed)
            return;
        this._cancelSample();
        this._resamplePending = false;
    }

    _resetConfirmation() {
        this._sampleKind = 'uniform';
        this._sampleVotes = 0;
        this._sampleCells = null;
        this._damageSeen = false;
        this._stableSamples = 0;
        this._lastFocused = Boolean(this.win.appears_focused);
        this._lastDamageAt = 0;
        this._lastSampleAt = 0;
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
        // changed a lot since the previous timer sample.
        this._sampleCells = null;
        this._stableSamples = 0;
        if (this._sampling) {
            this._resamplePending = true;
            this._dirtyPending = true;
            return;
        }
        this._requestSample(0);
    }

    _cancelSample() {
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

    /**
     * Coalesce a burst of surface damage into one top-edge readback. Keep
     * one timer armed while the burst runs; the callback decides whether the
     * burst settled or continuous damage (a playing video) hit the bounded
     * sampling cadence, instead of recreating the timer on every frame.
     */
    _armDirtySample() {
        if (this._destroyed || this._isClosing() || !this._active ||
            !this._isVisible() || this._dirtySampleId)
            return;
        if (this._sampling) {
            this._dirtyPending = true;
            return;
        }
        this._armDirtyTimer(DAMAGE_SAMPLE_DELAY_MS);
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
            this._lastSampleAt, this._nextSampleDelay(),
            this._burstStartAt);
        if (delay > 0) {
            this._armDirtyTimer(delay);
            return;
        }
        // A burst quiet for the settle delay is a headerbar/tab refresh; a
        // sample forced by the cadence bound during continuous damage must
        // still pass motion detection and two-sample confirmation.
        const settled = now - this._lastDamageAt >= DAMAGE_SAMPLE_DELAY_MS;
        this._dirtyPending = false;
        this._requestSample(0, true, settled);
    }

    /** A coalesced sample request from actor surface damage. */
    onWindowDamaged() {
        if (this._destroyed || this._isClosing() || !this._active ||
            !this._isVisible())
            return;
        const now = nowMs();
        if (!this._burstStartAt ||
            now - this._lastDamageAt > DAMAGE_SAMPLE_DELAY_MS)
            this._burstStartAt = now;
        this._damageSeen = true;
        this._stableSamples = 0;
        this._lastDamageAt = now;
        if (this._sampling) {
            this._dirtyPending = true;
            return;
        }
        // Damage supersedes a pending periodic fallback so only the coalesced
        // damage sample reads the strip for this change.
        if (this._sampleId) {
            GLib.source_remove(this._sampleId);
            this._sampleId = 0;
        }
        this._armDirtySample();
    }

    /** Schedule the periodic fallback and any coalesced damage sample. */
    _scheduleNextSample(delay, retried = false) {
        this.scheduleSample(delay, retried);
        if (this._dirtyPending)
            this._armDirtySample();
    }

    /** Keep exactly one sample timer alive while sampling is on. */
    scheduleSample(delay = SAMPLE_DELAY_MS, retried = false,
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

    /** Schedule a periodic sample when the frame becomes visible. */
    ensureSample() {
        if (!this._active || this._destroyed || !this._isVisible())
            return;
        const focused = Boolean(this.win.appears_focused);
        if (this._lastFocused !== focused) {
            this._lastFocused = focused;
            this._stableSamples = 0;
            this._requestSample(0);
            return;
        }
        if (this._sampleId || this._sampling || this._dirtySampleId)
            return;
        this.scheduleSample(this._nextSampleDelay());
    }

    _nextSampleDelay() {
        return this.win.appears_focused ? TOP_SAMPLE_MS : TOP_SAMPLE_MS * 3;
    }

    /**
     * Read the window's top edge and derive the titlebar palette. A uniform
     * strip tints the reserved bar with its exact colour; a photo, video or
     * translucent strip keeps the theme titlebar. The sample is repeated while
     * the window is visible, because the content can change.
     */
    async _sampleContent(retried = false, fromDamage = false,
        settled = false) {
        if (this._destroyed || !this._active || this._sampling)
            return;
        if (!this._isVisible())
            return;
        this._sampling = true;
        let sample = null;
        // The content texture is allocated at the actor's resource scale (the
        // ceil of the monitor scale), so six window pixels is that many
        // times the scale.
        const strip = Math.max(1, Math.round(CONTENT_SAMPLE_HEIGHT *
            (this.clientActor.get_resource_scale() || 1)));
        try {
            sample = await sampleWindowTop(this.clientActor, strip,
                this._suspendEffects(), this._suspendActors());
        } finally {
            this._sampling = false;
        }
        this._lastSampleAt = nowMs();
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
            if (resample || !retried)
                this._scheduleNextSample(SAMPLE_RETRY_MS, !resample);
            else
                this._scheduleNextSample(this._nextSampleDelay());
            return;
        }
        // A lone different frame is a menu, a blink or a repaint, not a new
        // look. Hold it until the next sample agrees, so the bar does not
        // jump between a sampled and a theme palette. A playing video can
        // look like a fixed band in one frame; comparing the cells with the
        // previous sample tells it apart from a titlebar. Only a settled
        // damage burst fast-accepts a uniform strip in one readback; a
        // forced cadence sample during continuous damage, a periodic sample
        // and a manual resample keep the usual confirmation.
        const {verdict, confirmed} = decideSample(this._sampleKind,
            this._sampleVotes, sample, this._sampleCells, fromDamage,
            settled);
        this._sampleKind = confirmed.kind;
        this._sampleVotes = confirmed.votes;
        if (!confirmed.accept) {
            this._scheduleNextSample(this._nextSampleDelay());
            return;
        }
        // The rejected frame does not become the motion baseline: an odd
        // animation followed by the normal band must not look like two moving
        // samples in a row and flip the bar.
        this._sampleCells = sample.cells ?? null;
        // The accepted look, not the raw sample, decides the palette: an
        // unclear sample only refreshes the current colour.
        const uniform = confirmed.kind === 'uniform';
        const partition = uniform && sample.partition
            ? sample.partition : null;
        const derived = deriveChromeColors(sample.color);
        const titlebarBg = uniform
            ? toHex(sample.color) : 'theme';
        const titlebarFg = derived.dark ? '#ffffff' : '#1e1e1e';
        // A fixed top edge tints the reserved bar. A picture, video or
        // translucent strip keeps the reserved bar and the theme palette;
        // only the explicit hover-transparent mode floats it over content.
        const contentColors = uniform ? {
            ...derived,
            titlebarBg,
            titlebarFg,
            uniform,
            partition,
            coverage: sample.coverage,
            average: sample.average,
        } : null;
        const dark = derived.dark;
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
        const key = stateKey([titlebarBg, titlebarFg, dark, partitionKey]);
        const changed = resample || key !== this._sampleKey;
        if (changed) {
            this._sampleKey = key;
            this._stableSamples = 0;
            debugLog(`[window-tweaks] colours ${this.win.get_id()} ` +
                `${titlebarBg} ${dark ? 'dark' : 'light'} ` +
                `rgb=${sample.color.r},${sample.color.g},${sample.color.b} ` +
                `fg=${titlebarFg} ` +
                `uniform=${uniform ? 'yes' : 'no'} ` +
                `coverage=${sample.coverage.toFixed(2)} ` +
                `colors=${sample.colors ?? '?'} ` +
                `transitions=${sample.transitions ?? '?'} ` +
                `motion=${verdict.motion.toFixed(2)} ` +
                `alpha=${Number(sample.alpha ?? 1).toFixed(2)} ` +
                `strip=${strip}` +
                `${fromDamage ? ' source=damage' : ''}${partitionLog}`);
        } else if (this._stableSamples < STABLE_FALLBACK_AFTER) {
            this._stableSamples++;
        }
        this._onPalette(contentColors, changed);
        this._scheduleNextSample(periodicFallbackDelay(
            this._nextSampleDelay(), this._damageSeen,
            this._stableSamples));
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
        this._damageSeen = false;
        this._stableSamples = 0;
        this._lastDamageAt = 0;
        this._lastSampleAt = 0;
        this._burstStartAt = 0;
    }
}
