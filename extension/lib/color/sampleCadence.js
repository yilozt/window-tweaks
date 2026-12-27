// Timing policy for damage-driven top-strip sampling.
//
// Sampling is event driven: no timer runs while the window is idle. Surface
// damage that touches the sampled top band schedules a readback. A burst is
// coalesced for `DAMAGE_SETTLE_MS` after its first damage; damage that keeps
// arriving is then sampled at `REALTIME_SAMPLE_MS` so a playing video updates
// the sampled tint without a periodic timer. A held candidate is confirmed
// after `CONFIRM_SAMPLE_DELAY_MS`, and the first palette is checked once after
// the same delay in case the client's first paint was partial.
//
// Pure numbers in milliseconds keep this testable without a Shell session.

// Coalesce a burst of damage before reading the top edge.
export const DAMAGE_SETTLE_MS = 50;
// Continuous damage is sampled at about 20 Hz using the fast readback path
// when the GPU background sampler is unavailable.
export const REALTIME_SAMPLE_MS = 50;
// The sampled top band: skip the outer edge rows and average the middle band.
export const CONTENT_SAMPLE_HEIGHT = 10;
export const CONTENT_SAMPLE_BAND = 4;
export const CONTENT_SAMPLE_EDGE =
    (CONTENT_SAMPLE_HEIGHT - CONTENT_SAMPLE_BAND) / 2;
// While the titlebar background is painted from the GPU average texture, the
// CPU refresh only updates the foreground/chrome decision and partition layout
// from the 1 x 1 texture at a low rate.
export const GPU_SAMPLE_INTERVAL_MS = 500;
// GPU top-band capture and titlebar repaint cadence. Every captured frame is
// sampled and reduced entirely on the GPU; this throttles the titlebar redraw
// so a playing video does not repaint the whole titlebar subtree at 60 Hz.
export const GPU_CAPTURE_INTERVAL_MS = 50;
// Periodic full CPU classification while continuous damage keeps the GPU
// average path active, so a fixed strip/partition change cannot be missed.
export const GPU_FULL_REFRESH_INTERVAL_MS = 5000;
// Re-read a held candidate or verify the first palette soon instead of
// leaving a sampled look unconfirmed until the next damage.
export const CONFIRM_SAMPLE_DELAY_MS = 200;

/**
 * How long until the next damage-driven readback.
 *
 * A fresh burst waits `settleMs` from its first damage so a short repaint
 * burst coalesces into one sample. While damage keeps arriving the first
 * sample runs once the burst has lasted that settle window; later samples are
 * paced `intervalMs` from the previous sample. Once damage has been quiet for
 * the settle window the burst is ready immediately.
 *
 * @param {number} now current monotonic time in ms
 * @param {number} lastDamageAt when the most recent top-band damage arrived
 * @param {number} lastSampleAt when the most recent readback completed, or 0
 * @param {number} burstStartAt when the current damage burst started, or 0
 * @param {number} [settleMs] quiet window that coalesces a burst
 * @param {number} [intervalMs] spacing between continuous-damage samples
 * @returns {number} delay in ms; 0 means a sample can run now
 */
export function damageSampleDelay(now, lastDamageAt, lastSampleAt,
    burstStartAt, settleMs = DAMAGE_SETTLE_MS,
    intervalMs = REALTIME_SAMPLE_MS) {
    if (!lastDamageAt)
        return 0;
    if (now - lastDamageAt >= settleMs)
        return 0;
    const burstStart = burstStartAt || lastDamageAt;
    // A sample already ran during this burst: pace the next one. Otherwise
    // let the burst last a settle window before the first sample so a quick
    // repaint coalesces into one readback.
    if (lastSampleAt > 0 && lastSampleAt >= burstStart)
        return Math.max(0, lastSampleAt + intervalMs - now);
    return Math.max(0, burstStart + settleMs - now);
}
