// Timing policy for damage-driven top-strip sampling.
//
// Surface damage is the primary trigger for a colour refresh: a headerbar or
// tab change settles quickly, while a continuously repainting window (a video)
// has no quiet gap at all. The policy separates those two cases so damage
// bursts coalesce into one readback and continuous damage is bounded to the
// regular sampling cadence (`maxIntervalMs`, 800 ms focused / 2400 ms
// unfocused) instead of sampling every frame. The slower periodic safety net
// used after damage has been seen is `FALLBACK_SAMPLE_MS` (3200 ms); after
// repeated unchanged samples it backs off further to
// `STABLE_FALLBACK_SAMPLE_MS` (12 s) so a static window stays cheap.
//
// Pure numbers in milliseconds keep this testable without a Shell session.

// Wait for a burst of damage to go quiet before reading the top edge.
export const DAMAGE_SAMPLE_DELAY_MS = 50;
// Do not run two settled damage samples closer together than this.
export const DAMAGE_SAMPLE_MIN_MS = 200;
// Once damage has been observed, periodic readback is only a slow safety net;
// active damage cancels it before it can run.
export const FALLBACK_SAMPLE_MS = 3200;
// Unchanged accepted samples needed before using the long stable fallback.
export const STABLE_FALLBACK_AFTER = 3;
// Slow safety-net cadence for a window whose sampled look has settled.
export const STABLE_FALLBACK_SAMPLE_MS = 12000;

/**
 * How long to wait before the next damage-driven readback.
 *
 * @param {number} now current monotonic time in ms
 * @param {number} lastDamageAt when the most recent damage event arrived
 * @param {number} lastSampleAt when the most recent readback completed, or 0
 * @param {number} maxIntervalMs the regular sampling cadence
 * @param {number} burstStartAt when the current damage burst started, or 0
 * @returns {number} delay in ms; 0 means the sample can run now
 */
export function damageSampleDelay(now, lastDamageAt, lastSampleAt,
    maxIntervalMs, burstStartAt = 0) {
    const quietLeft = lastDamageAt + DAMAGE_SAMPLE_DELAY_MS - now;
    if (quietLeft > 0) {
        // Damage is still arriving. A playing video keeps resetting the quiet
        // window, so bound the wait to the regular cadence. Before the first
        // readback, and for a burst that starts after an idle gap, the cadence
        // counts from the burst start: the burst still settles, while a
        // continuous stream is sampled once the cadence expires.
        const anchor = Math.max(lastSampleAt, burstStartAt);
        const maxLeft = anchor > 0
            ? anchor + maxIntervalMs - now : maxIntervalMs;
        if (maxLeft <= 0)
            return 0;
        return Math.max(1, Math.min(quietLeft, maxLeft));
    }
    // The burst has settled: take one readback after the short spacing gap.
    if (lastSampleAt > 0 && now - lastSampleAt < DAMAGE_SAMPLE_MIN_MS)
        return Math.max(1, lastSampleAt + DAMAGE_SAMPLE_MIN_MS - now);
    return 0;
}

/**
 * Periodic fallback delay. Before damage has been observed the normal
 * cadence stays in place; afterwards it is stretched to the safety interval,
 * and further once repeated samples leave the palette unchanged.
 *
 * @param {number} baseDelay regular focused/idle sampling cadence
 * @param {boolean} damageSeen whether surface damage has been observed
 * @param {number} [stableSamples] consecutive unchanged accepted samples
 * @returns {number} next periodic sample delay
 */
export function periodicFallbackDelay(baseDelay, damageSeen,
    stableSamples = 0) {
    if (!damageSeen)
        return baseDelay;
    const fallback = stableSamples >= STABLE_FALLBACK_AFTER
        ? STABLE_FALLBACK_SAMPLE_MS : FALLBACK_SAMPLE_MS;
    return Math.max(baseDelay, fallback);
}
