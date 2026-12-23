# Theme and rendering

The frame draws the user's theme rather than a fixed palette. Theme values come
from the installed libadwaita stylesheet and `~/.config/gtk-4.0/gtk.css`, and
are painted by St actors and analytic shaders in the Shell.

## Theme sources

At enable the extension probes the installed libadwaita stylesheet with a small
gjs helper. That stylesheet forms the base layer. User files and their
`@import` chain are layered over it, and the Shell's light, dark or
high-contrast scheme selects the matching media blocks.

File watches cover the user stylesheet, every imported file and the probed
libadwaita stylesheet. An edit or a libadwaita upgrade reloads the style and
re-lays every open frame without restarting the Shell.

Precedence is:

1. an explicit corner-radius setting override;
2. explicit user `gtk.css`/theme values;
3. installed libadwaita values;
4. schema defaults.

## CSS cascade

`lib/style/` turns the stylesheets into the frame style: `adwaitaSyntax.js`
parses the libadwaita probe output, `cssSyntax.js` parses
the structure, `cssSelector.js` matches selectors, `styleValues.js` evaluates
value grammars, `chromeStyle.js` runs the cascade and `userStyle.js` reads and
merges the user's `gtk.css` over the libadwaita base. The cascade targets a
small virtual GTK tree:

```
window > headerbar > windowhandle > box > windowcontrols > button > image
```

The parser handles the CSS structure themes use: comments, strings, qualified
rules, declarations, `@media`, `@supports`, `@define-color` and `@import`.
The cascade applies origin, `!important`, specificity and source order, expands
the common shorthands, inherits custom properties, and resolves `var()`,
named colours, GTK colour functions and `color-mix(in srgb, ...)`.

The reader consumes the window radius and outline, every `box-shadow` layer,
headerbar background, foreground, backdrop and separator, title padding and
weight, and control art in normal, hover, active, backdrop and maximized
states. Values the theme does not define, or relative expressions such as
`oklab(from ...)`, stay unresolved and fall back to the Shell theme.

This is not a full GTK renderer. It covers the decorations the frame consumes;
arbitrary widget paths, `:has()`, pseudo-elements, headerbar background images
and gradients, and the client's own content padding are outside the subset.

## Titlebar

The titlebar takes its background, foreground and backdrop from the merged
theme. A transparent top-level `headerbar` resolves against the window
background. The bar's top corners use the same window radius as the content
clip, and its horizontal padding adds the theme's window padding so icon and
controls keep the intended inset from the edge.

`button-layout` from `org.gnome.desktop.wm.preferences` splits the bar into
start and end sides. Each side keeps its token order; `icon` and `appmenu`
place the application icon. A dialog or transient child carries only the close
control, and controls the compositor refuses to act on are dropped.

Window controls are themed St widgets. The reader follows `windowcontrols`
selectors and keeps size, padding, radius, background, border, shadow, colour,
opacity, icon source and `-gtk-scaled()` images in each state. GTK4 builds
controls as `button.image-button.<control>`, so old GTK3 `button.titlebutton`
rules are not applied. St cannot take negative margins, so a theme that pulls
a hovered control back with a negative margin keeps its padding and centers
the control without stretching the cluster.

The headerbar separator is drawn as a 1 px logical line at the bar bottom when
the theme defines one. A sampled bar draws no separator.

## Shadow and outline

Each window gets one non-reactive `WindowChrome` actor behind its chrome. A
single analytic shader pass evaluates every libadwaita `box-shadow` layer and
paints the inner theme outline in the same pass. The actor covers the decorated
rect plus the shadow reach and emits only non-overlapping ring strips, so the
window interior is never shaded. Rounded top and bottom bands are split into
corner blocks plus a thin straight-edge strip; the corner block keeps the deep
radius square while the straight span between corners stays only as deep as
the outline band. Square windows keep four strips.

There are no per-layer shadow actors, shadow textures or offscreen buffers.
A shared 9-slice shadow texture would need density-specific offscreen buffers
and resampling at fractional scales, so the analytic path stays in one pass for
every Shell version. Transparent layers are dropped, and the shader supports
the theme's shadow layer count through uniform slots. Fully interior fragments
skip shadow evaluation, each layer is skipped outside its blur support box,
square corners skip the corner integration, and the per-layer blur scale is
computed once instead of dividing per corner. Strips outside Clutter's redraw
clip (in Stage coordinates) are not submitted. Tiled
and edge-aligned windows use flat edges where appropriate.

State and geometry updates compare fields directly instead of serializing
temporary keys. The effect reuses one preallocated `Clutter.ActorBox` per ring
strip across paints and skips uniform uploads when the numeric values did not
change; the frame actor reuses its style string and cached shadow parse as
well.

## Rounded content

A `Clutter.Effect` on the client actor clips the content to the per-corner
rounded rectangle. Every paint partitions the actor on the paint target's
pixel grid: cached top/bottom corner strips carry the antialiased mask, and
the straight middle is painted directly from the client through a ClipNode.
Pixel-aligned windows need only those two strips; fractional, subpixel and
transformed paints add left/right edge strips so vertical edges stay
antialiased without falling back to a full-window buffer. That edge-strip
partition applies only when the mask has a fully opaque interior; windows
with no fully opaque interior (very small or short rounded windows, such as
an 8x8 window with radius 4) still use a single full-actor offscreen strip.
The strip ring is cached in one offscreen place buffer per density, with
per-strip validity. Only strips touched by the redraw clip, in Stage
coordinates, are refreshed: a clipped pass renders the actor once into the
buffer for just those strips, then all strips are drawn as texture
sub-rectangles from that buffer. A full redraw renders the actor once into
the buffer. A redraw clip wholly inside the mask's fully opaque interior is
painted directly from the client at any scale, so local damage skips the
offscreen buffer and edge work without touching a rounded edge.
Corners are antialiased at the paint density; a density increase allocates its
buffer on the same paint instead of asking for an extra repaint. The top
corners stay square while a reserved titlebar sits above them; compact modes
round all four corners.

Fullscreen, maximized and natively tiled windows drop the content effect and
stay square. Maximized, natively tiled and fullscreen states use the theme's
square state rules. SSD frames and the CSD rounder drive the rounded content
effect, paint-volume mask, chrome actor and overview buffer retention through
the shared `chrome/decorationSurface.js` surface; geometry, chrome mode,
toolkit and theme-look policy stay at the callers.

## Lazy actor construction

A frame's base titlebar and window controls are built with its view, while
mode- or data-specific pieces are created on first use: sampled partition
bands appear only when a window actually supplies a partition layout, capsule
pills and the title/app stack only in capsule mode, compact drag dots only in
border mode, and resize handles on the first active layout. A dormant CSD
"Fullscreen to Window" frame builds only its hidden root actor and title label
until the mode is actually enabled.

## CSD rounding

Non-libadwaita client-side decorated windows can receive the same rounded mask
and a theme shadow/outline actor. The mask clips to the visible frame rect, so
the application's square CSD shadow margin is dropped instead of leaving a dark
block around the corners.

libadwaita and libhandy applications round their own windows and are skipped.
Bare undecorated surfaces stay square. While the Rounded Window Corners
extension is enabled, that extension owns CSD rounding and this feature pauses;
the `round-csd-windows` setting controls the feature. `csd-corner-radius`
overrides the radius for these windows and follows `corner-radius` when reset,
and `csd-theme-shadow` controls whether the theme shadow and outline replace
the window's own shadow. Maximized, tiled, quarter-tiled and fullscreen windows
remain square.

## Accent and high contrast

High contrast keeps its own accessible palette, border and control ring. The
theme's accent and control states are read where the stylesheet defines them;
unresolved accent expressions stay on the Shell theme fallback.
