// Colour sampling controller for one frame.
//
// Owns the sampling timers and state machine: the periodic top-edge readback,
// the coalesced surface-damage sample, the two-sample confirmation and the
// manual resample request. It derives the chrome palette and hands it to the
// frame through a callback; it never touches actors or styles itself.

import {debugLog} from '../infra/log.js';
import GLib from 'gi://GLib';

import {deriveChromeColors, toHex} from '../style/contentColors.js';
import {confirmSampleKind, stripVerdict} from '../color/colourSample.js';
import {sampleWindowTop} from '../color/windowColors.js';

const SAMPLE_DELAY_MS = 300;
const SAMPLE_RETRY_MS = 600;
// Coalesce damage bursts into one top-edge readback; a titlebar/tab colour
// change lands within a frame or two instead of waiting for the periodic
// sample, while a playing video does not trigger a readback per frame.
const DAMAGE_SAMPLE_DELAY_MS = 50;
// A sampled titlebar follows the colour of the window's top edge. A new sample
// every eight hundred milliseconds keeps a video from staling the tint while
// staying far below a per-frame readback.
const TOP_SAMPLE_MS = 800;
// The sample reads the first six window pixels of the client, not the whole
// strip the titlebar reserves: the bar sits next to that edge, and a toolbar
// lower down is not what it should blend with.
const CONTENT_SAMPLE_HEIGHT = 6;

export class ColorSampler {
    /**
     * @param {object} options
     * @param {Meta.Window} options.win the decorated window
     * @param {Clutter.Actor} options.clientActor the client painting actor
     * @param {boolean} [options.active] whether sampling starts enabled
     * @param {() => Array<object>} [options.suspendEffects] effects to bypass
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
        isVisible = () => true,
        isClosing = () => false,
        onPalette = () => {},
    }) {
        this.win = win;
        this.clientActor = clientActor;
        this._suspendEffects = suspendEffects;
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

    _resetConfirmation() {
        this._sampleKind = 'uniform';
        this._sampleVotes = 0;
        this._sampleCells = null;
    }

    /**
     * Sample the content again after the user asks for it. A request that
     * lands while a sample is in flight is folded into one more run.
     */
    resample() {
        if (this._destroyed || !this._active)
            return;
        this._sampleKey = null;
        // A refresh starts a new motion baseline; the content may have
        // changed a lot since the previous timer sample.
        this._sampleCells = null;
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
    _requestSample(delay, fromDamage = false) {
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
        this.scheduleSample(delay, false, fromDamage);
    }

    /**
     * Coalesce a burst of surface damage into one top-edge readback. Reset
     * the timer on every damage event so a continuously repainting window
     * (a playing video) keeps its periodic cadence instead of being sampled
     * after every frame; a single headerbar or tab change settles in 50 ms.
     */
    _armDirtySample() {
        if (this._destroyed || this._isClosing() || !this._active ||
            !this._isVisible())
            return;
        if (this._dirtySampleId)
            GLib.source_remove(this._dirtySampleId);
        this._dirtySampleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            DAMAGE_SAMPLE_DELAY_MS, () => {
                this._dirtySampleId = 0;
                if (this._destroyed || this._isClosing() || !this._active ||
                    !this._isVisible())
                    return GLib.SOURCE_REMOVE;
                if (this._sampling) {
                    this._dirtyPending = true;
                    return GLib.SOURCE_REMOVE;
                }
                this._dirtyPending = false;
                this._requestSample(0, true);
                return GLib.SOURCE_REMOVE;
            });
    }

    /** A coalesced sample request from actor surface damage. */
    onWindowDamaged() {
        if (this._destroyed || this._isClosing() || !this._active ||
            !this._isVisible())
            return;
        if (this._sampling) {
            this._dirtyPending = true;
            return;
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
        fromDamage = false) {
        if (this._destroyed || !this._active)
            return;
        if (this._sampleId || this._sampling)
            return;
        this._sampleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._sampleId = 0;
            this._sampleContent(retried, fromDamage);
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Schedule a periodic sample when the frame becomes visible. */
    ensureSample() {
        if (!this._active || this._destroyed || !this._isVisible())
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
    async _sampleContent(retried = false, fromDamage = false) {
        if (this._destroyed || !this._active || this._sampling)
            return;
        if (!this._isVisible()) {
            this.scheduleSample(TOP_SAMPLE_MS * 2);
            return;
        }
        this._sampling = true;
        let sample = null;
        // The content texture is allocated at the actor's resource scale (the
        // ceil of the monitor scale), so six window pixels is that many
        // times the scale.
        const strip = Math.max(1, Math.round(CONTENT_SAMPLE_HEIGHT *
            (this.clientActor.get_resource_scale() || 1)));
        try {
            sample = await sampleWindowTop(this.clientActor, strip,
                this._suspendEffects());
        } finally {
            this._sampling = false;
        }
        if (this._destroyed || !this._active)
            return;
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
        // previous sample tells it apart from a titlebar.
        const verdict = stripVerdict(sample, this._sampleCells);
        let confirmed = confirmSampleKind(this._sampleKind,
            this._sampleVotes, sample.uniform, verdict.stable);
        // A damage-driven readback that still has the accepted fixed-strip
        // look is a titlebar/tab colour refresh, not a moving picture: the
        // whole strip colour changing moved every cell, but the bar must
        // follow it in real time rather than wait for the periodic fallback
        // to confirm. Geometry changes and periodic samples keep the usual
        // two-sample confirmation.
        if (fromDamage && sample.uniform && this._sampleKind === 'uniform')
            confirmed = {kind: 'uniform', votes: 0, accept: true};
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
            ? partition.segments.map(segment =>
                `${segment.role}:${segment.start.toFixed(4)}:` +
                `${segment.end.toFixed(4)}:` +
                `${segment.color.r},${segment.color.g},${segment.color.b}`)
                .join('|')
            : '';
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
        const key = `${titlebarBg}:${titlebarFg}:${dark}:${partitionKey}`;
        const changed = resample || key !== this._sampleKey;
        if (changed) {
            this._sampleKey = key;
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
        }
        this._onPalette(contentColors, changed);
        this._scheduleNextSample(this._nextSampleDelay());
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
    }
}
