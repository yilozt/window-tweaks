# Colour sampling

With `auto-colors` enabled, the extension samples the top edge of the visible
window and tints the reserved titlebar with a fixed colour sampled from it.
Sampling never changes the window geometry.

## What is sampled

The sampler clips the actor paint to the first few window pixels, so only that
top strip is rendered offscreen. The client's embedded frame child is hidden
during the readback so an overlay titlebar or sliding bar cannot leak into the
sample. A shader pass reduces the strip to a
per-column summary (median colour, opaque-row count, agreement and row bounds)
and a second pass produces the 16 x 4 grid from the trimmed strip; only those
small textures are read back. That is the edge the titlebar sits next to, so a
toolbar further down is not used. If the shader path is unavailable the
sampler falls back to reading the same clipped strip as a pixbuf.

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

Alpha is part of the colour comparison, family grouping, transitions and
motion. A uniformly translucent window therefore still counts as one fixed
colour with its unpremultiplied RGB and sampled alpha; varying opacity splits
families or counts as transitions instead of forcing the theme titlebar. A
photo, video or game still has many families or changes along the top edge. It
keeps the reserved strip and the theme titlebar. A sample that disagrees with
the accepted look is held until the next sample agrees, so a menu, a blink or
a mid-repaint frame cannot make the colour jump. Consecutive samples also
compare their grid cells, so a video that happens to have a uniform dark band
in one frame is recognized as moving content.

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
remain theme-provided.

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

Sampling runs while the window is visible:

- a coalesced sample shortly after surface damage settles, so a tab or
  headerbar recolour appears in real time;
- a bounded sample at the regular cadence while damage keeps arriving (a
  playing video), instead of reading back after every frame;
- an immediate resample when the `resample-colors` token increases, for
  example from the preferences Refresh button;
- a fresh sample on focus and when the setting is turned on.

Once a window has delivered surface damage, periodic readback drops to a slow
safety fallback and any damage cancels it, so active changes do not pay for a
full-window top-edge sample on a timer. After three unchanged accepted samples
the fallback stretches further to 12 s; damage, focus or a manual refresh
resets it. Before damage has been observed the regular focused/idle cadence
remains in place. Close damage samples keep a short spacing gap, and two-sample
confirmation and colour changes keep their existing cadence and verdicts.

## Opting out

An application rule with `colors: false` keeps the theme colours for that
application even when `auto-colors` is on. The preference window can also turn
sampling off globally.
