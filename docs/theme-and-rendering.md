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

The bar's visible surface is painted by one `SurfaceEffect` shader on the
titlebar actor: the rounded top background, the headerbar separator, the
sampled sidebar partition bands and divider, the hover-capsule pills (fill,
border and shadow) and the clamped full-radius backdrop are Cogl uniforms
rather than inline St CSS. The actor keeps only layout CSS (padding, spacing
and foreground inheritance); changing a sampled colour updates the shader
state and never reparses a style. In sampled mode the shader's fill also
samples the client top-band `TopSampleEffect`'s persistent front 1 x 1 GPU
average texture (double-buffered behind an idle publish, with a GPU blit
keeping the previous colour when a capture is empty instead of falling back
to the CPU palette), so continuous content
updates the background without CPU readback; high contrast
uses the same shader with its own palette and 1 px border. The client actor's
single rounded window mask clips the embedded titlebar together with the
content, and labels/icons/window controls remain normal GPU-composited St
actors whose styles change only with theme, focus or hover, not with each
colour sample.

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
an axis already more than four sigma inside both edges skips its error-function
pair, square corners skip the corner integration, and the per-layer blur scale
is computed once instead of dividing per corner. The corner integration hoists
its constant error term and radius reciprocal out of the eight-sample loop.
Strips outside Clutter's redraw clip (in Stage coordinates) are not submitted.
Tiled and edge-aligned windows use flat edges where appropriate.

The corner-shape setting compiles three analytic template families from the
same sources: round (circular arcs, the default), squircle (an `n=4`
superellipse in the same corner box, using two square roots for its boundary
and a first-order implicit signed distance for antialiasing), and continuous
(a degree-6 implicit fit to the `n≈3.26` continuous-corner superellipse,
evaluated through the symmetric invariants of `w = (q/r)^2`). Squircle radii
are scaled by 1.5 and continuous radii by 1.528665 before reaching the shaders
so switching shapes stays visually comparable to round corners. The blurred
shadow's corner correction integrates the same shape arc, so the shadow,
outline and content mask follow one shape without a new pass. Templates are
cached per Cogl context, corner shape and shadow layer count; switching shape
invalidates only the pipeline and cached content strips, not the actor
geometry.

State and geometry updates compare fields directly instead of serializing
temporary keys. The effect reuses one preallocated `Clutter.ActorBox` per ring
strip across paints and skips uniform uploads when the numeric values did not
change; the frame actor reuses its style string and cached shadow parse as
well.

`SurfaceEffect` uses the same shared shape helpers and the same analytic
`box-shadow` approximation for pills and backdrop shadows. It emits one
pipeline node for the surface and chains to the actor's children, so no
offscreen buffer is allocated for ordinary titlebar repaints; the client's
rounded-content window mask remains the only extra offscreen path.

## Rounded content

The frame actor is a child of the client actor, so one `Clutter.Effect` on the
client actor clips the client content and the titlebar/frame together to the
per-corner rounded window. The frame actor is kept stacked above the client's
surface actors (including XWayland surfaces attached after decoration), so an
overlay titlebar is not painted behind its own content. A separate
`TopSampleEffect` is attached last while automatic colour sampling is
active: it paints the raw top band into a small persistent texture, reduces it
to the front 1 x 1 average of a double-buffered pair on the GPU (copying the
previous front into the back target first so an empty capture keeps it), and
queues the
GPU-filled titlebar surfaces for repaint. It paints the window's own shaped
texture through an invisible proxy hosted by the frame actor, so neither the
embedded frame child nor compositor background blur (which samples the stage
behind the surface) leaks into the sampled band. Capture is gated on real
client surface damage so titlebar repaints cannot trigger more captures; it
does not run in clone or offscreen CPU paints and is detached when sampling
or visibility turns off.
Every paint partitions the
actor and its frame child on the paint target's pixel grid into cached rim
strips and one direct rectangle: the left and right strips cover the corner
columns over the full height, the top and bottom strips carry the thin
antialias rim above and below, and the opaque middle is painted directly from
the client subtree through one ClipNode. A single direct paint matters for
clients with compositor background blur: each paint samples the target
framebuffer, so a second direct paint of the same actor would blur pixels the
first paint already wrote into the rim. Windows with no fully opaque interior
(such as an 8x8 window with radius 4) fall back to one full-actor offscreen
strip.
The cached rim is stored in per-strip offscreen buffers per density, with
per-strip validity. Only strips touched by the redraw clip, in Stage
coordinates, are refreshed: each touched strip renders the actor once into
its buffer, then all strips are drawn as texture sub-rectangles. A full
redraw renders the actor into each strip buffer. Strip buffers allocate at
their exact size on first use and keep growth headroom only while a resize is
active; an oversized strip shrinks back when it next refreshes after the
resize settles. Strip buffers are filled before the direct paint and drawn
after it, so both the strip fills and the direct rectangle see the clean
frame backdrop rather than a previous paint of the client. A redraw clip
wholly inside the mask's fully opaque interior is painted directly from the
client at any scale, so local damage skips the offscreen buffers and edge
work without touching a rounded edge.
When a multi-strip layout receives repeated whole-window damage paints,
geometry has settled and the paint is not a clone, the effect renders the
client once into one full-window buffer and draws the masked result in one
rectangle instead of re-entering the client per strip and direct paint. The
full-window route needs the redraw clip to cover the whole decorated window
and consecutive high-damage paints within 100 ms; partial-damage animations
stay on the rim/direct path so pixels and child actors outside the clip are
never dropped from a freshly cleared buffer, and an isolated whole-window
repaint also stays on the rim path. A single-strip layout stays there because
it already renders the client once. The full-window buffer is released once
high-damage painting pauses, and strip validity is cleared so the next
partial paint refills the strips.
Corners are antialiased at the paint density. A new target density reuses the
sharper cached strips and queues a follow-up paint that allocates its buffer
once the place settles, so scale animations do not churn buffers and a static
window still sharpens its cached strips. The mask uses the full decorated
window rect, including the reserved titlebar strip, so a radius taller than
the strip is not clamped to half the titlebar height; compact modes round all
four corners. Sliding mode keeps its background on the sliding titlebar and
clips it to the frame strip while the same window mask rounds the visible
titlebar and content together, so no titlebar backdrop lingers behind the
rounded content when the bar is retracted. Floating capsule pills and
transparent overlay bars keep their own styling. Switching the shape drops
strip buffers baked with the previous mask before repainting.

Fullscreen and extension-managed tiled windows (maximized, left or right) drop
the content effect and stay square. Those tiled states and fullscreen use the
theme's square state rules; CSD and untagged windows keep Mutter's native
maximize and tiling states. SSD frames and the CSD rounder drive the rounded
content effect, paint-volume mask, chrome actor and overview buffer retention
through the shared `chrome/decorationSurface.js` surface; geometry, chrome mode,
toolkit and theme-look policy stay at the callers. CSD windows have no frame
child, so their effect masks only the client actor as before.

## Lazy actor construction

A frame's base titlebar and window controls are built with its view, while
mode- or data-specific pieces are created on first use: sampled partition
bands appear only when a window actually supplies a partition layout, capsule
pills and the title/app stack only in capsule mode, compact drag dots only in
border mode, the compact window-actions popup only on the first dots click,
and resize handles on the first active layout. A dormant CSD "Fullscreen to
Window" frame builds only its hidden root actor and title label until the mode
is actually enabled.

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
the window's own shadow. Extension-managed tiled windows (maximized, left or
right) and fullscreen windows remain square, with no quarter tiles; CSD and
untagged windows follow Mutter's native maximize and tiling states. On GNOME
Shell 46–51, a window that leaves SSD framing for CSD at runtime is picked up
by the CSD rounder again. An app rule with
`chrome: none` suppresses CSD rounding and the theme shadow for that
application.

## Accent and high contrast

High contrast keeps its own accessible palette, border and control ring. The
theme's accent and control states are read where the stylesheet defines them;
unresolved accent expressions stay on the Shell theme fallback.

The frame actor is embedded in the client actor. MetaWindowActorX11 reports only the client surface (and its own shadow) in its paint volume, so an ARGB X11 window has no shadow volume covering the reserved titlebar strip; the rounded-content effect therefore includes the decorated window rect in its own placement and paint volume, keeping the embedded frame strip rendered. Wayland actors already union their children and are unchanged.
