# Colour sampling

With `auto-colors` enabled, the extension samples the top edge of the visible
window and tints the reserved titlebar with a fixed colour sampled from it.
Sampling never changes the window geometry.

## What is sampled

The sampler clips the actor paint to the first few window pixels, so only that
top strip is rendered offscreen. A shader pass reduces the strip to a
per-column summary (median colour, opaque-row count, agreement and row bounds)
and a second pass produces the 16 x 4 grid from the trimmed strip; only those
small textures are read back. That is the edge the titlebar sits next to, so a
toolbar further down is not used. If the shader path is unavailable the
sampler falls back to reading the same clipped strip as a pixbuf.

At fractional scales Clutter can leave transparent or antialiased padding
around the actor paint after a move or resize. The sampler crops non-opaque
borders and works on the opaque column span.

## Fixed colour or moving content

A fixed colour strip looks like a horizontal band: one colour family covers a
meaningful share of the strip, there are few competing families, and the colour
changes rarely along the horizontal axis. Close shades are merged into
families so a themed window with several related UI shades still counts as one
background. The leading exact shade becomes the bar colour.

A photo, video, game or translucent strip has many families, changes along the
top edge, or lacks an opaque background. It keeps the reserved strip and the
theme titlebar. A sample that disagrees with the accepted look is held until
the next sample agrees, so a menu, a blink or a mid-repaint frame cannot make
the colour jump. Consecutive samples also compare their grid cells, so a video
that happens to have a uniform dark band in one frame is recognized as moving
content.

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

The border is derived from the theme's titlebar-to-border relationship rather
than tinting the sampled colour with the outline directly. The theme's
titlebar background and its rendered border (the outline composited over that
titlebar) are converted to HSL; the signed hue, saturation and lightness
offsets between them are applied to the sampled titlebar colour. Near-grey
theme colours do not contribute a hue direction. If the outline is invisible
over the theme titlebar, such as a white outline on a white headerbar, the
theme's hard shadow border ring supplies the offset instead.

The rim keeps the theme outline width and shadow geometry. The inner outline
and the hard shadow border rings are recoloured with the derived border while
keeping their alpha and width; blurred drop shadows keep the theme colours.
High contrast keeps its own palette and does not sample.

A sampled titlebar draws no headerbar separator.

## Refresh cadence

Sampling runs while the window is visible:

- a periodic sample while the window is focused or idle;
- a coalesced sample shortly after surface damage settles, so a tab or
  headerbar recolour appears in real time;
- an immediate resample when the `resample-colors` token increases, for
  example from the preferences Refresh button;
- a fresh sample on focus and when the setting is turned on.

A continuously repainting window keeps the periodic cadence instead of being
read back after every frame.

## Opting out

An application rule with `colors: false` keeps the theme colours for that
application even when `auto-colors` is on. The preference window can also turn
sampling off globally.
