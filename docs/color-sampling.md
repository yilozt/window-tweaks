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
sample. A shader pass reduces the band to a
per-column summary (median colour, opaque-row count, agreement and row bounds)
and a second pass produces the 16 x 4 grid from the trimmed strip; only those
small textures are read back. If the shader path is unavailable the sampler
falls back to reading the same clipped band as a pixbuf.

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
- A short damage burst coalesces for 50 ms before one full readback.
- Damage that keeps arriving is sampled at about 20 Hz (50 ms). A
  non-partitioned strip uses a one-pass fast update: it reuses the last full
  sample's trim and paints the band into the 16 x 4 grid with one readback,
  skipping the full-width column summary. A settled burst takes the full path
  again.
- A held candidate is confirmed after 200 ms so a menu or a transient frame
  still needs two samples, while a real look change does not wait for new
  damage.
- An immediate resample happens when the `resample-colors` token increases,
  for example from the preferences Refresh button. It forces the full path.

No periodic fallback runs after a palette is accepted. Changes that do not
emit surface damage do not change the sampled pixels, so there is nothing to
poll.

## Sampling loop

```mermaid
flowchart TD
    T1["Frame first shown / auto-colors on / focus change / visible resume"] --> S1["sample now (0 ms); first palette verified once after 200 ms"]
    T2["Client surface damage"] --> D0{"Effect observing?"}
    D0 -->|"yes: wait for dirty paint clip"| D1{"clip intersects sampled top band?"}
    D0 -->|"no: effect detached/disabled"| Q
    D1 -->|"no"| SKIP["skip: top edge unchanged"]
    D1 -->|"yes, or clip unknown"| Q["_queueDamageSample: settle 50 ms; pace continuous damage at 50 ms"]
    D2["resample-colors token"] --> R1["resample: clear palette, motion baseline, pending cells, fast cache; full sample now"]
    Q --> P{"Continuous non-settled damage with a cached non-partition trim?"}
    P -->|"yes"| FAST["fast sample: paint the middle 4 px (rows 3–6) of the top 10 px; single 16x4 grid pass + one readback (cached trim)"]
    P -->|"no (settled burst, first, resample, partition)"| FULL["full sample: column summary + trim + partition + 16x4 grid pass and readback"]
    S1 --> FULL
    R1 --> FULL
    FAST --> AN["analyze: colour families, coverage, transitions, split, parse partition; cell motion vs previous accepted sample"]
    FULL --> AN
    AN -->|"sample null (no texture or no visible pixel)"| RETRY["no palette yet: retry 50 ms x4, then once after 600 ms; otherwise wait for next damage"]
    AN --> V["stripVerdict: motion >= 0.2 turns uniform/unclear into pattern"]
    V --> C{"Structurally uniform and agrees with held pending cells?"}
    C -->|"yes"| U["verdict = uniform"]
    C -->|"no"| K["verdict = uniform / pattern / unclear"]
    U --> D3{"confirmSampleKind"}
    K --> D3
    D3 -->|"same accepted look or unclear"| ACC["accept: update motion baseline; fixed strip -> sampled shade, pattern -> shaded overall average colour"]
    D3 -->|"settled damage burst, uniform, accepted uniform"| ACC
    D3 -->|"differs, first sample"| HOLD["hold: remember pending cells; confirm again after 200 ms"]
    D3 -->|"differs, second sample"| ACC
    HOLD -->|"damage arrives first"| Q
    ACC --> KEY["palette key = titlebar bg, fg, brightness, partition"]
    KEY -->|"changed"| AP["onPalette: update SurfaceEffect uniforms + border set"]
    KEY -->|"unchanged"| QN["no timer; wait for the next damage"]
    AP --> NX{"Pending damage during sample?"}
    NX -->|"yes"| Q
    NX -->|"no, first palette"| VERIFY["one-shot verify after 200 ms"]
    NX -->|"no"| QN
```
