# Colour sampling

With `auto-colors` enabled, the extension samples the top edge of the visible
window and tints the reserved titlebar with a colour sampled from it.
Sampling never changes the window geometry.

## What is sampled

The sampler skips the outer 3 px of the top 10 px of the client and clips the
actor paint to the middle 4 px (rows 3–6), so a top highlight, border or
rounded-corner antialias on the first rows does not decide the colour, while a
toolbar further down is not used. The client's embedded frame child is hidden
during the readback so an overlay titlebar or sliding bar cannot leak into the
sample. A shader pass reduces the band to a per-column summary (median colour,
opaque-row count, agreement and row bounds) and a second pass produces the
16 x 4 grid from the trimmed strip; only those small textures are read back. If
the shader path is unavailable the sampler falls back to reading the same
clipped band as a pixbuf.

The titlebar background's hot path is GPU-only. A `TopSampleEffect` attached
to the client actor paints the window's own shaped texture (excluding the
embedded frame child and compositor background blur) through a hidden proxy
actor into a small persistent offscreen texture when real client surface
damage touches the top band, reduces it on the GPU to a 1 x 1 alpha-weighted
average texture, and the titlebar `SurfaceEffect` samples that texture
directly in its fill shader. Continuous video, a photo or an
animated game never reads the strip back to the CPU. Capture and titlebar
repaint are throttled to the GPU capture cadence (currently 20 Hz, with a
trailing capture so a one-off late damage frame is not lost); the GPU average
texture itself is what the titlebar shader samples. Two persistent 1 x 1
average targets form a front/back pair: the titlebar samples the published
front target while a capture renders only into the back target, then swaps
after the frame through an idle publish. A GPU framebuffer blit copies the
front colour into the back target before reduction, which writes the
premultiplied average with alpha 1 for a non-empty capture and alpha 0 for an
empty one; Cogl's default premultiplied-over blend replaces the copied colour
on alpha 1 and leaves it untouched on alpha 0. Empty captures therefore keep
the last GPU colour without falling back to the CPU palette, and the titlebar
never reads a texture being overwritten in the same frame. Resizing and
temporarily pausing capture keep the published target and its last colour;
only a context reset or before the first opaque GPU sample does the shader
use its initial CPU fill colour.

CPU readbacks remain the fallback and the slow classifier: on first show,
resample, settled bursts, held-candidate confirmation and a periodic full
classification refresh (every 5 s of continuous damage) they paint the same
clipped band into a per-column summary (median colour, opaque-row count,
agreement and row bounds) and a 16 x 4 grid from the trimmed strip; that
refresh reruns the column summary instead of reusing the fast trim, so a
continuously animating pattern that becomes a flat sidebar layout recovers
its sidebar partition. While a
pattern titlebar is GPU-filled, its foreground/light-dark decision is refreshed
from the 1 x 1 GPU average texture at about 2 Hz (a tiny readback, no actor
paint or strip summary) instead of rescanning the full band. If the GPU
top-sample effect is unavailable (for example a clone paint or a context
without offscreen targets) the sampler takes the previous 20 Hz fast/full CPU
path.

At fractional scales Clutter can leave transparent or antialiased padding
around the actor paint after a move or resize. The sampler crops borders that
are much fainter than the strip's strongest alpha and works on the visible
column span, so a uniformly translucent window keeps its whole strip.

## Fixed colour or moving content

A fixed colour strip looks like a horizontal band: one colour family covers a
meaningful share of the strip, there are few competing families, and the colour
changes rarely along the horizontal axis. Close shades are merged into
families so a themed window with several related UI shades still counts as one
background. The leading exact shade becomes the bar colour.

A pattern strip — a photo, a video, a game or another busy top edge — has no
single background shade. Its titlebar uses the sample's overall average colour
shaded for readable text, so the bar follows the content's brightness instead
of falling back to a theme titlebar that may be the opposite brightness. The
brightness also selects the foreground and the light/dark border set.

Alpha is part of the colour comparison, family grouping, transitions and
motion. A uniformly translucent window therefore still counts as one fixed
colour with its unpremultiplied RGB and sampled alpha; varying opacity splits
families or counts as transitions instead of becoming a pattern. A sample
that disagrees with the accepted look is held until the next one agrees, so a
menu, a blink or a mid-repaint frame cannot make the colour jump. Consecutive
samples also compare their grid cells, so a video that happens to have a
uniform dark band in one frame is recognized as moving content. Two
consecutive structurally uniform strips that agree with each other are a new
fixed top edge (a page or game screen switch), so they confirm the new sampled
colour instead of showing the previous look in between; a moving picture's
next frame changes those cells and still confirms as a pattern.

## Sidebar partition

Some applications have a flat sidebar, a divider and a content column at the
top edge, possibly with the sidebar on either physical side for LTR and RTL
layouts. The sampler detects this flat column layout before the general
colour-family rule.

It keeps the reserved strip and paints the titlebar in the same two physical
colour blocks, plus a thin divider border when one is present. No fixed
sidebar width ratio is assumed; a narrow internal separator inside a
same-colour side folds into that side so it does not stretch across the bar.
A wide third band, such as an active tab between an activity bar and a tab
strip, is not a divider and folds into the side whose colour it resembles, so
the titlebar never paints three colour blocks.

## How the colours are applied

The sampled strip colour supplies the titlebar background and foreground.
Text luminance chooses light or dark text. Geometry, spacing and control art
remain theme-provided. The background, corners, separator, partition bands
and hover pill surfaces are GPU shader uniforms on the titlebar's
`SurfaceEffect`; an accepted palette change does not write inline St CSS for
them.

When the GPU top-band sample is valid, the titlebar/backdrop/capsule surfaces
set `sampledFill` mode: fixed strips use the GPU average directly, while
pattern surfaces derive the dark/light shade from it in the fragment shader
(matching `deriveChromeColors`). The CPU palette still supplies the foreground
colour, light/dark theme border set and partition layout, and its fill colour
is the fallback when the GPU sample is absent. During continuous pattern
damage the CPU pair is refreshed at about 2 Hz from the 1 x 1 GPU average
texture (plus a full CPU classification every 5 s); first paint, settled
bursts and explicit resamples still read back promptly. The GPU background
capture cadence is 20 Hz, so the titlebar follows content without any CPU
strip readback.

The border comes from the same GTK theme's matching scheme rather than being
tinted from the sampled colour. A dark sampled titlebar uses the theme's dark
border definition; a light sampled titlebar uses the light one. The border is
taken intact, so a theme that draws several borders on one window — an inner
outline plus multiple hard `box-shadow` rings — keeps every line, colour,
alpha and width. The compact border composites the selected outline over that
scheme's window background because it sits outside the client.

High contrast keeps its own palette and does not sample.

A sampled titlebar draws no headerbar separator.

## Refresh cadence

Sampling is event driven. No timer wakes the Shell while the window is idle.

- A frame is sampled immediately when it is first shown, when auto-colors is
  switched on, when focus changes and when a hidden/fullscreen frame returns.
  An unready first sample retries after 50 ms up to four times, then once
  after 600 ms. The first palette is checked once again after 200 ms in case
  the client's first paint was partial.
- Surface damage is the normal trigger. When the content effect is attached,
  its paint redraw clip says whether the damage intersects the sampled middle
  band; damage elsewhere in the window (a scrolling page, a bottom panel) is
  ignored. Detached or disabled effects fall back to every surface damage.
- Top-band client surface damage drives the GPU capture at a 50 ms cadence
  (20 Hz), with a trailing capture queued for skipped one-off damage. Internal
  titlebar repaints do not count as damage, and CPU/offscreen paints never
  capture. It updates the back 1 x 1 average target, publishes the front
  target after the frame and repaints the GPU-filled titlebar surfaces; no
  strip summary or paint_to_content readback is involved.
- CPU sampling is coalesced for 50 ms on a short damage burst. While a pattern
  titlebar is GPU-filled, continuous damage only refreshes the CPU
  foreground/border palette every 500 ms (about 2 Hz) from the 1 x 1 GPU
  average texture, and runs a full CPU classification every 5 s.
- Without the GPU fill (or before a pattern is confirmed), continuous damage
  uses the previous 20 Hz path: a non-partitioned strip reuses the last full
  sample's trim and runs one grid readback; a settled burst takes the full
  summary + grid path.
- A held candidate is confirmed after 200 ms so a menu or a transient frame
  still needs two samples, while a real look change does not wait for new
  damage.
- An immediate resample happens when the `resample-colors` token increases,
  for example from the preferences Refresh button. It forces the full CPU
  path.

No periodic fallback runs after a palette is accepted. Changes that do not
emit surface damage do not change the sampled pixels, so there is nothing to
poll.

## Sampling loop

```mermaid
flowchart TD
    T1["Frame first shown / auto-colors on / focus change / visible resume"] --> S1["CPU full sample now; first palette verified once after 200 ms"]
    T2["Client surface damage"] --> D0{"Content effect paint observing clip?"}
    D0 -->|"yes: wait for dirty paint clip"| D1{"clip intersects sampled top band?"}
    D0 -->|"no: effect detached/disabled"| G2
    D1 -->|"no"| SKIP["skip: top edge unchanged"]
    D1 -->|"yes, or clip unknown"| G2["TopSampleEffect (50 ms cadence + trailing): GPU capture raw band -> 1x1 average texture; repaint GPU-filled titlebar"]
    G2 --> Q["_queueDamageSample: settle 50 ms; continuous damage paced at 500 ms when pattern GPU fill is active, else 50 ms"]
    D2["resample-colors token"] --> R1["resample: clear palette, motion baseline, pending cells, fast cache; CPU full sample now"]
    Q --> P{"Continuous pattern fill eligible for GPU-average refresh?"}
    P -->|"yes, within 5 s of last full CPU sample"| GA["read 1x1 GPU average texture -> derive palette directly; update SurfaceEffect/fg; wait for next damage"]
    P -->|"no, or 5 s full classification due"| F{"Cached trim and non-settled fast path?"}
    F -->|"yes"| FAST["CPU fast sample: 16x4 grid + one readback"]
    F -->|"no (settled/first/resample/partition)"| FULL["CPU full sample: column summary + trim + partition + grid"]
    S1 --> FULL
    R1 --> FULL
    FAST --> AN["analyze colour families, coverage, transitions, split, partition, cell motion"]
    FULL --> AN
    AN -->|"sample null (no texture/no visible pixel)"| RETRY["no palette: retry 50 ms x4, then once after 600 ms; otherwise wait for damage"]
    AN --> V["stripVerdict: motion >= 0.2 turns uniform/unclear into pattern"]
    V --> C{"Structurally uniform and agrees with held pending cells?"}
    C -->|"yes"| U["verdict = uniform"]
    C -->|"no"| K["verdict = uniform / pattern / unclear"]
    U --> D3{"confirmSampleKind"}
    K --> D3
    D3 -->|"same accepted look or unclear"| ACC["accept: update motion baseline; fixed strip -> exact shade, pattern -> shaded average"]
    D3 -->|"settled damage burst, uniform, accepted uniform"| ACC
    D3 -->|"differs, first sample"| HOLD["hold: remember pending cells; confirm again after 200 ms"]
    D3 -->|"differs, second sample"| ACC
    HOLD -->|"damage arrives first"| Q
    ACC --> KEY["palette key = titlebar bg, fg, brightness, partition"]
    KEY -->|"changed"| AP["onPalette: update SurfaceEffect sampledFill mode/uniforms + border set; CPU fill fallback"]
    KEY -->|"unchanged"| QN["no timer; wait for next damage"]
    AP --> NX{"Pending damage during sample?"}
    NX -->|"yes"| Q
    NX -->|"no, first palette"| VERIFY["one-shot verify after 200 ms"]
    NX -->|"no"| QN
```
