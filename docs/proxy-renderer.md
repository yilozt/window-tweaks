# Proxy single-window renderer architecture

Status: proposed target architecture. The current implementation still draws
window chrome with Shell actors and `ClutterEffect`s; this document describes
the path that removes those effects from `Meta.WindowActor`s and records the
rendering, occlusion, and presentation algorithms worth keeping as alternatives.

See [`architecture.md`](architecture.md), [`compositing.md`](compositing.md),
[`performance.md`](performance.md), and [`latency.md`](latency.md) for the
current implementation and its measurements.

## Problem

Mutter's `MetaCullable` pass skips culling for any child that has an enabled
`ClutterEffect`. `has_active_effects()` in `meta-cullable.c` returns true for
the rounded-content, paint-volume, and chrome effects, so a damaged window on
top cannot subtract the opaque interior of every window below it. With eight
overlapping windows, scrolling one window repaints the effect chain of all
visible rounded windows. The GJS effect caches committed in `efeeabf` reduce
per-effect uniform and allocation work, but cannot restore window-level
culling.

Steam Big Picture is an XWayland client. A Wayland buffer proxy does not see
its buffer; X11 and Wayland need separate content paths while sharing the same
ownership model.

## Ownership

The proxy is a per-window pixel renderer, not a nested compositor.

| Owner | Responsibility |
| --- | --- |
| Proxy (`apps/ssd-decoration-proxy`) | Read client pixels or X11 window state; render decoration pixels (titlebar, border, shadow, rounded mask); return a buffer or ARGB texture; emit X11 shape/opaque metadata |
| Extension | Window tracking and policy; theme and settings; transparent input hit regions and titlebar/resize controllers; state/title/focus/hover notifications to the proxy; present proxy textures without `ClutterEffect`s |
| Mutter | Global scene, stacking, compositing, presentation; window management, focus, seat, pointer/keyboard, IME, clipboard, DnD, overview, workspace animations |
| Client | Content and its own CSD; XWayland clients remain normal X11 windows |

Proxy must not own a seat, keyboard/pointer, IME, focus, window stacking,
workspace state, or window-lifecycle policy. Input events and IME continue to
flow through Mutter; the extension keeps the input hit targets for
proxy-rendered chrome.

## X11 and XWayland path

Steam is the primary X11 target. The client window stays a normal X11 window
managed by Xwayland/Mutter. The helper already connects to Xwayland as an
ordinary X11 client, and `apps/ssd-decoration-proxy/src/x11/mod.rs` already
backs up, restores, and reapplies `ShapeInput` rectangles on `ConfigureNotify`.
The visual path extends that mechanism rather than creating another WM.

### Client content: XShape cross plus EGL-clipped client corner patches

1. Keep the client's normal X11 window and let Mutter own Composite
   redirection. The Rust helper obtains its named pixmap with XComposite and
   tracks pixel changes with XDamage; it does not create a replacement window
   or redirect stacking/input.
2. Read only the four corner squares from the named pixmap. Upload each small
   RGBA patch to the helper's surfaceless EGL/GLES context, where a GLSL signed
   distance mask applies the selected `round`, `squircle`, or `continuous`
   shape with per-pixel antialiasing. The helper combines the result with the
   matching shadow/outline patch and sends four compact corner textures to the
   Shell. Damage refreshes only these patches; it never sends a full client
   frame through the render channel.
3. Use XShape `ShapeBounding` for the straight-edge cross outside the corner
   squares only after the EGL corner patches are available. Before then, or
   when Composite, Damage, EGL, or image decoding fails, preserve the client's
   original shape so the window does not lose corner content.
4. Keep `ShapeInput` independent. While the proxy corner patches are ready it
   subtracts the pixel rows outside the shared rounded-corner SDF from the
   client input shape, so corner clicks do not reach the client. Back up the
   client's original bounding/input shapes and restore them on release; handle
   client-authored shape changes, configure/resize events, and helper
   restart.
5. For depth-24 opaque windows, Mutter's `MetaWindowActorX11` uses
   `shape_region` as the opaque region when the texture is otherwise opaque;
   shape cutouts then correctly remain transparent to lower windows. For depth-32
   ARGB windows, set `_NET_WM_OPAQUE_REGION` to the conservative opaque
   interior and back up/restore any original property. Mutter's
   `update_opaque_region()` intersects the client opaque region with the X11
   shape before culling.
6. Remove `RoundedContentEffect` and `RoundedMaskMap` from the X11
   `MetaWindowActor` once this shape path is active. The X11 actor still draws
   its native shape mask and uses the normal culling path.

XShape is a 1-bit, non-antialiased interface ([X Shape extension][xshape]).
The shape must therefore be no larger than the intended visible window. The
inset/gap is filled by the overlay border below.

### Decorations: proxy-rendered ARGB layers

The proxy renders cached ARGB decoration layers with EGL and OpenGL
(OpenGL ES or desktop GL):

- an underlay for shadow and any outer outline;
- an overlay for the titlebar, border, window controls, and the antialiased
  rounded outline;
- optional small state layers for hover/focus changes, rendered only when the
  state changes.

The X11 renderer is GPU-only for border, shadow, rounded outline, and titlebar
surface. Do not add a CPU rasterizer for these layers:

- create an EGL display/context without a visible window (surfaceless or
  device platform, with a GLES/GL context) and render into an offscreen
  FBO/texture;
- port the existing analytic border/shadow/rounded-shape shader math to GLSL
  (`ChromeEffect`/`SurfaceEffect` in the Shell currently define the same
  templates), and render only the decoration region rather than a full client
  frame;
- cache the resulting GPU textures/FBOs and redraw only on title, focus/hover,
  theme, scale, radius/style, or window-state changes;
- shape text with `cosmic-text`/`parley` and upload glyph atlases; border,
  shadow, rounded mask, and titlebar fills remain GPU work;
- prefer a shared GPU texture/dmabuf/EGLImage handoff to the Shell. If the
  Shell/Cogl texture path cannot import it directly, use a PBO/readback only
  when the decoration changes, then upload the texture; never read back a
  client content frame per frame for decoration rendering;
- if EGL initialization fails, fall back to the existing Shell effect (or
  square/frameless presentation), not to a CPU decoration renderer.

The antialiased client patches cover the whole XShape corner cutout, including
the curved edge. The separately rendered decoration texture remains transparent
in those four squares so shadow and outline pixels are not composited twice.
The client image is sampled only for these bounded patches; input routing and
the client window remain under Mutter's ownership.

The client edge is defined by the EGL coverage mask, while the outline remains
part of the decoration texture composited over each client patch. Keep the
outline centered on the same ideal curve and verify the edge at 1x, 1.5x, and
2x scale for `round`, `squircle`, and `continuous` corners.

The extension presents the decoration layer using an ordinary texture actor
or `Clutter.Image`-style content, with no `ClutterEffect`. Existing titlebar
buttons, drag, resize, hover, and hit testing remain invisible/semantic Shell
input actors and controllers. The proxy is notified of state changes
(focus, title, hovered control, maximized/tiled/fullscreen, theme/scale,
radius/corner style) and rerenders only the affected decoration layer.

Decoration actors must not become an unculled overdraw source:

- prefer placing the texture inside the window actor's subtree so the window
  actor's culling hides it with the client;
- where that is not possible, use a conservative extension-side visibility
  test (for example, hide the decoration actor when a higher opaque window
  completely covers its bounds) and never mark shadow/alpha pixels opaque;
- the window actor's own opaque region remains the client/shape region; the
  shadow/outline texture is alpha and must not be added to it.

This is the `XShape` conservative-shape + EGL/OpenGL ARGB border coverage
design. It solves the performance issue without a Mutter patch and without
capturing client pixels.

### X11 alternatives considered

- **Raw XShape only**: cheapest, but visible stair-stepped corners; not the
  default visual path.
- **XShape cross + XComposite corner capture + EGL/GLES corner mask**:
  selected architecture. XShape keeps the straight body, while four small
  GPU-clipped client patches restore and antialias the corners. The helper
  does not take over window presentation or input.
- **Full XComposite redirect + proxy ARGB single-window output**: rejected
  for this path; it would duplicate full client frames and require reconciling
  input, stacking, overview, and animations with Mutter.
- **Native Mutter X11 A8 mask property**: best quality and lowest copy cost if
  a small Mutter patch is acceptable; the compositor can apply an exact mask
  and conservative opaque region to `MetaWindowActorX11`. This is outside the
  pure-extension constraint.
- **Native Wayland Steam**: if Steam can be moved reliably from XWayland to
  native Wayland, use the Wayland path below and avoid XShape's limits.

## Wayland path

Native Wayland clients can use a full-buffer proxy without changing the
window-management surface identity.

### Client buffer to decorated output

 1. Intercept `wl_shm` and `linux-dmabuf` buffer creation and
    `wl_surface.attach` / `commit` / `damage` / `set_opaque_region` /
    `set_input_region`.
 2. Produce a proxy-owned output buffer. In the **content-mask mode**, keep
    the client buffer dimensions and apply the rounded mask at the window
    rectangle offset; `xdg_surface` geometry and pointer coordinates need no
    translation for ordinary CSD content. In the **full-decoration mode**, the
    output buffer includes titlebar/border/shadow margins; the proxy must
    translate `xdg_surface.set_window_geometry`, `xdg_toplevel.configure`,
    damage, `set_opaque_region`, `set_input_region`, and surface-local pointer
    coordinates by the decoration inset. The extension still owns titlebar
    hit targets and window actions; the proxy only adjusts coordinates on its
    existing forwarding path.
 3. Forward the output buffer on the paired `wl_surface`; set
    `set_opaque_region` to the conservative interior (or the cross-shaped
    interior region described below), and translate client damage to output
    damage. Never mark shadow margins or antialiased corner pixels opaque.
 4. Keep client input, `wl_seat`, `text-input`/IME, clipboard, DnD, popups,
    and focus objects untouched. Titlebar hit targets remain transparent Shell
    actors/controllers; proxy rendering is visual only.
 5. For fullscreen, square, tiled/maximized square, or pass-through-capable
    windows, forward the original buffer directly and do not run the renderer.

Buffer lifecycle is part of the contract:

- keep the client buffer alive until the proxy's GPU/CPU read has completed;
- keep the output buffer until the real compositor releases it;
- release the client buffer only after the proxy no longer reads it;
- preallocate a small output pool and avoid per-frame allocations;
- never mutate a client-owned SHM or dmabuf buffer in place.

### Wayland alternative: decoration subsurfaces

`wl-proxy`'s proposed emulated-SSD design intercepts xdg toplevels, adds
decoration subsurfaces around the toplevel, adjusts `xdg_toplevel.configure` /
`xdg_surface.set_window_geometry`, and commits decoration updates with the
parent ([wl-proxy issue #14][wlproxy-ssd]). Wayland explicitly allows
subsurfaces to extend outside the parent surface's bounds
([wayland.xml `wl_subsurface`][wayland-subsurface]).

This avoids copying the client content, but decoration subsurfaces cannot by
themselves remove or round the client surface's own square corners; Wayland
has no standard per-surface rounded clip protocol. Keep it as:

- a useful experiment for titlebar/border/shadow on clients that already have
  rounded or transparent content;
- a candidate for a future compositor protocol that provides a rounded mask;
- not a complete replacement for content masking on arbitrary Wayland clients.

### Native compositor mask direction

The best long-term Wayland design is still native mask/clip support in
Mutter/Clutter: the proxy or extension supplies a cross/corner mask
and opaque region, and the compositor applies it in its native surface path.
No full-window copy is needed and no `ClutterEffect` is attached. This needs a
Mutter patch/upstream protocol and is tracked as an alternative, not a
prerequisite for the X11-first path.

## Research survey: algorithms and prior art

The candidates below are selected for a small number of desktop windows
(typically 1–16), not large 3D scenes. Measure before adding complexity.

### Occlusion and culling

**Front-to-back opaque-region subtraction.** This is Mutter's `MetaCullable`
model, and the same structure appears in Hyprland's reverse pass
simplification (`CRenderPass::simplify()`): walk top to bottom with remaining
damage, discard an element whose bounds miss the remaining damage, subtract
its claimed opaque region, and pass the remaining damage to lower elements
 ([Hyprland `Pass.cpp`][hypr-pass], [`SurfacePassElement.cpp`][hypr-surface]).
 Mir implements the same idea with a coverage rectangle list
 ([Mir `occlusion.cpp`][mir-occlusion]); KWin's workspace scene has a
 region-clipped simple paint path ([KWin scene][kwin-scene]); wlroots scene
 visibility and damage handling use scene-node bounds and opaque regions
 ([wlroots scene docs][wlroots-scene]). For 8 windows this is cheaper and more
 accurate than GPU occlusion queries.

**Conservative rounded occluders.** An antialiased rounded edge is not opaque.
Hyprland's `SurfacePassElement::opaqueRegion()` conservatively shrinks the
window box by the maximum rounding radius before claiming opacity. Chromium
Viz has a tighter 3-rectangle rounded-rectangle occluder (top band, full-width
middle, bottom band) and a 0.3-radius inset fallback
([`occlusion_culler.cc`][chromium-occlusion]). For proxy output and X11
shape/opaque regions, use a conservative cross or 3-rect region:

- top band: width minus top corner radii, height up to the start of the
  straight side;
- middle: full width;
- bottom band: width minus bottom corner radii.

All coordinates round inward; never include antialiased edge pixels or shadow
alpha. This is tighter than a single uniformly inset rectangle and matches the
existing `contentInterior()` idea.

**Rectangle splitting and front-to-back builders.** WebRender's
`rectangle_occlusion.rs` splits partially visible rectangles into up to four
fragments against accumulated opaque items, with separate opaque and alpha
lists and an explicit tradeoff between overdraw and rectangle count
([WebRender `rectangle_occlusion.rs`][webrender-occlusion]). It is useful
when many transformed or irregular items need culling, but its opaque-item
count is quadratic. For the current 8-window scene, region subtraction is
enough; use the splitting model only for extension-side decoration/chrome
visibility or if window counts grow.

**Tile-based visibility.** WebRender's tile cache and wlroots scene
visibility represent visible regions per tile/node
([WebRender `picture.rs`][webrender-picture], [wlroots scene][wlroots-scene]).
This is attractive for a future compositor with many layers because tile
bitmasks are cheap to test and map well to GPU compute/render passes. At eight
desktop windows it adds bookkeeping without a demonstrated win.

**Damage simplification.** Damage regions can fragment into many small
rectangles (the "Swiss cheese" problem). Simon Ser's wlroots damage tracking
notes recommend merging/capping rectangles and falling back to a larger or
full damage rectangle when the rectangle count becomes excessive
([damage tracking][emersion-damage]). Apply a rectangle cap to proxy output
damage and decoration updates; measure the cap on the real scroll workload.

**Chrome visual overdraw.** Mutter's `MetaCullable` traversal applies to
Cullable window actors; a non-Cullable St chrome actor on `window_group` is
not occluded by that pass. Keep decoration actors inside the window actor
subtree where possible, or compute a conservative screen-space visibility
test against higher window rectangles/opaque regions and hide the actor when
fully covered. Use the same front-to-back rectangle model; do not add a second
GPU scene graph.

### Rendering and damage

 **Frame damage vs buffer damage and buffer age.** Client commits describe
 frame damage; reusing a buffer requires redrawing the damage accumulated since
 that buffer was last presented. EGL exposes this as [`EGL_EXT_buffer_age`][buffer-age]
 and partial updates as [`EGL_KHR_partial_update`][partial-update]. See the
 damage-tracking article and Smithay's `OutputDamageTracker`
 ([Smithay damage][smithay-damage]).
Proxy output should accumulate output damage per buffer and avoid clearing or
copying untouched regions.

**Layer caching.** Separate the decoration layer from client content:

- cache titlebar/shadow/outline per window size, theme, scale, focus/hover
  state, and corner style;
- redraw only the titlebar region on title/title hover changes;
- redraw only client-damaged regions in the content layer;
- share glyph atlases and theme assets across windows;
- keep the output buffer persistent across frames where buffer age allows.

This is the same damage/layer split used by modern compositors, applied at
per-window scale.

**Rounded-corner coverage and shadows.**

- Exact rounded-box signed distance fields give cheap analytic antialiasing
  in a fragment shader and generalize to squircle/continuous shapes
  ([Inigo Quilez 2D distance functions][iq-sdf]). Evaluate only the corner
  tiles; cover the interior with a fast blit/copy.
- Analytic blurred rounded rectangles avoid allocating a full shadow texture.
  Raph Levien's `erf`-based approximation computes the blurred rounded-box
  cross-section directly from a distance field
  ([blurred rounded rects][raph-shadow]). The existing Shell `ChromeEffect`
  uses this family of math; the proxy can reuse the same shape/shadow
  templates in GLSL or precompute scale-specific 9-slice/atlas textures once
  and sample them on the GPU.
- Never use smoothed edge alpha to claim an opaque region. Opaque regions are
  conservative geometric interiors; alpha coverage is rendered separately.

 **GPU composition paths.** For dmabuf clients, use the compositor's
 advertised [`linux-dmabuf`][linux-dmabuf] feedback and format/modifier list;
 import with [`EGL_EXT_image_dma_buf_import_modifiers`][dmabuf-import] or
 Vulkan external-memory extensions, render into a proxy-owned GBM/Vulkan
 dmabuf, and export it without CPU readback. Keep an SHM backend for software
 clients and fallback cases. Reject or pass through unsupported
 formats/modifiers rather than silently changing color or alpha semantics.

**CPU path.** For SHM, use `memfd_create` output pools, preallocated damage
rectangles, SIMD copy for the interior, and analytic/SIMD mask work only in
corner tiles. Do not run the full mask shader on the interior. Avoid an extra
thread hop when the copy is small; use a worker only when release
backpressure or GPU fences would otherwise block the Wayland dispatch thread.

### Presentation, synchronization, and latency

**Explicit synchronization.** GPU work is asynchronous. The proxy must not
release a client buffer or attach an output buffer before its producer work is
complete. `linux-drm-syncobj-v1` provides acquire and release timeline points
for dmabuf buffers; Xaver Hugl's explicit-sync writeup explains why implicit
sync can delay or drop frames and why explicit points are needed for Vulkan
and NVIDIA interoperability ([explicit sync][explicit-sync],
[syncobj protocol][syncobj]). Mutter implements this protocol; use it where
advertised and keep a safe implicit-sync fallback otherwise.

**Commit timing and FIFO.** `wp_commit_timing_manager_v1` lets a producer state
that a commit should be presented no earlier than a target presentation-clock
timestamp, and `wp_fifo_manager_v1` adds refresh-cycle barriers so a newer
update cannot overtake a not-yet-latched one. They are useful when a proxy has
multiple stages or wants to avoid bursty commits; check protocol support in
the running Mutter version and preserve client frame-callback semantics
([commit timing][commit-timing], [FIFO][fifo]). Do not add a proxy-side queue
that increases commit-to-presented latency.

**Presentation feedback and frame pacing.** Use `wp_presentation` (where
available) and the existing test probes to measure actual commit-to-presented
latency, not only CPU/GPU utilization. Keep at most two or three in-flight
output frames. Release input buffers after the renderer has consumed them,
not after the output buffer is released, unless the driver/format requires a
stricter fence. A proxy renderer must be faster in end-to-end latency than the
effect path it replaces, not just lower in aggregate CPU.

**Direct scanout and KMS planes.** Mutter can direct-scan a fullscreen client
onto a primary plane when no composition is needed; it also has support for
cropped/scaled scanout
([Mutter direct-scanout MR][mutter-scanout], [KMS planes][drm-kms]). A
rounded/alpha proxy output or an external shadow prevents that path. Preserve
the existing policy: fullscreen, square, and maximized-square windows bypass
the proxy and remain eligible for scanout. Measure actual primary-plane
assignment on a real session with `drm_info`; headless shells only prove
eligibility.


## Rust renderer candidates (2026 survey)

The proxy is currently a small static-musl Rust binary with no graphics stack.
The X11 path renders cached decoration layers (titlebar, border, shadow) with
EGL/OpenGL; the Wayland path needs the same GPU stack to import and export
client buffers frame by frame. Versions below are a snapshot checked on
2026-12-30; re-check current releases before pinning.

| Crate / stack | Rendering | dmabuf import/export | Text / vector support | Fit | Main tradeoff |
| --- | --- | --- | --- | --- | --- |
| [`tiny-skia`][tiny-skia] 0.12 + [`cosmic-text`][cosmic-text] 0.19 + [`resvg`][resvg] 0.51 | CPU | None | Good 2D paths, shaping, SVG | Reference/test only; not selected for X11 runtime | CPU rasterization violates the GPU-only X11 requirement ([benchmarks][tiny-skia-benches]) |
| [`femtovg`][femtovg] 0.29 + EGL/GLES | GPU OpenGL ES | Through Slint-style EGL/GBM plumbing; not built into the renderer | Antialiased paths, text, layers, masks | **Preferred high-level X11 GPU vector renderer**; [Slint LinuxKMS][slint-femtovg-dmabuf] has a dmabuf reference | Manual context/EGL/GBM integration; verify text/theme fidelity |
| [`smithay`][smithay] 0.7 renderer subset (`GlesRenderer`, [`ImportDma`][smithay-import-dma], `OutputDamageTracker`) | GPU EGL/GLES | Imports dmabuf; output export uses EGL/GBM plumbing | Texture/element blitting; no high-level UI toolkit | **Most mature Rust stack for Wayland dmabuf proxy** | Large compositor-oriented API and EGL/GBM dependencies; not static-musl friendly |
| [`wgpu`][wgpu] 31 + [`vello_gpu`][vello-gpu] 0.5 (+ [`wgpu-dmabuf`][wgpu-dmabuf] 0.1) | GPU compute/2D vector | `wgpu-dmabuf` imports/exports dmabuf, modifiers and sync_file; Vulkan only | High-quality vector/text/glyph runs; new sparse-strip GPU pipeline | Promising modern high-level GPU spike; easiest safe-ish 2D API | Young dmabuf bridge/API; synchronization and backend maturity must be tested |
| [`skia-safe`][skia-safe] 0.159 | CPU/GPU (Skia) | No built-in dmabuf integration | Best-in-class 2D/text/SVG; HarfBuzz/ICU | Prototype/reference only | Large C++ build/binary, native dependencies, static-musl hostile |
| [`cairo-rs`][cairo-rs] 0.22 + [`pangocairo`][pangocairo] 0.22 | CPU | None | Exact GTK/Pango text shaping and theme metrics | Optional text-metric reference only | CPU rendering; native C/GLib/Pango dependencies; not for border/shadow |
| [`khronos-egl`][khronos-egl] 6 + [`glow`][glow] 0.18 + custom GLSL | GPU EGL/GLES | Manual `EGLImage`/`ExportDMABUFImageMESA`/GBM | None; bring GLSL shaders and glyph atlas | **Selected X11 shader path when exact analytic border/shadow is required** | Most unsafe glue to write and maintain; port and validate shaders |

### Recommended combinations

1. **X11/XWayland decoration renderer**: **EGL + OpenGL/GLES offscreen FBO**,
   with GLSL shaders ported from the Shell's analytic `ChromeEffect` /
   `SurfaceEffect` templates.
   - Use `khronos-egl` + `glow` (or another GL loader) for direct GLSL control,
     or `femtovg` on an EGL/GLES context for higher-level vector/text drawing;
   - create a surfaceless/device EGL context and render border, shadow,
     rounded outline, and titlebar fills into a cached FBO texture; no CPU
     rasterizer is allowed for these layers;
   - shape text with `cosmic-text` (or `parley`/`fontique`) and upload glyph
     atlases; SVG icon preparation may happen once at asset load time, but
     the titlebar/border/shadow pass stays on the GPU;
   - redraw only on title, focus/hover, theme, scale, corner style, or
     window-state changes; cache FBOs/textures and avoid per-frame readback;
   - prefer GPU texture/dmabuf/EGLImage sharing with the Shell; if the
     GJS/Cogl texture path cannot import it directly, use a PBO/readback only
     on decoration changes and upload the resulting texture;
   - the X11 client content itself is clipped by XShape, so this path does not
     need a client-buffer GPU renderer; an EGL failure falls back to the
     existing Shell effect or square/frameless presentation, never CPU
     decoration rendering.

2. **Wayland SHM-first prototype**: use the same EGL/GLES renderer with SHM
   input uploaded to a GPU texture and a final transfer to the SHM output
   buffer.
   - Validates geometry, damage, opaque-region, and ARGB semantics without
     dmabuf plumbing;
   - SHM output requires a final GPU-to-SHM copy/readback because SHM is CPU
     memory; keep this as a protocol/test fallback, not the production path
     for 4K/high-refresh clients.

3. **Wayland GPU production candidate**: `smithay` GlesRenderer/ImportDma +
   `OutputDamageTracker` first, because it already has `linux-dmabuf` import,
   EGL image/modifier handling, damage tracking, and production users. Use only
   the backend/renderer and dmabuf protocol pieces, not the full compositor
   stack. Verify output dmabuf export through GBM/EGL; it is plumbing rather
   than one high-level call.

4. **Modern high-level experiment**: `wgpu` + `vello_gpu` + `wgpu-dmabuf`.
   - [Vello][vello] 0.12.x and `vello_gpu` 0.5 (December 2026) provide GPU glyph
     runs and vector/blurred-rounded-rectangle primitives suitable for
     decorations;
   - `wgpu-dmabuf` 0.1 provides the missing import/export, DRM modifier and
     sync_file bridge, but is very new and Vulkan-only;
   - keep behind a feature flag and compare against Smithay before shipping.

5. **FemtovG option**: if EGL/GLES is preferred over Smithay's full renderer
   surface, `femtovg` plus `khronos-egl`/`gbm` is a good vector-first path;
   Slint's `linuxkms` backend has an existing femtovg dmabuf implementation to
   study. It still requires manual buffer export and fence handling.

### GPU UI frameworks (2026)

Popular Rust GPU UI toolkits were also evaluated. They are full application
frameworks: they bring their own windowing/event loops, widget trees, input,
IME and accessibility layers, which this design deliberately leaves to
Mutter and the extension. They are useful as renderer references, not as the
proxy runtime.

| Project | 2026 snapshot | GPU/render stack | Relevance to the proxy |
| --- | --- | --- | --- |
| [egui][egui] / eframe | 0.38.1; far the most downloaded Rust UI toolkit | immediate mode; glow or wgpu | Mature and easy, but per-frame immediate UI and full app loop are a poor fit for cached per-window chrome |
| [Iced][iced] | 0.14 (Dec 2026): reactive rendering, animations, headless `iced_wgpu` mode | wgpu | Best general-purpose retained/Elm-style option; headless mode is worth watching, but app/runtime overhead is large for a titlebar texture |
| [GPUI][gpui] | 0.3.0, moved to its own repository (Dec 2026); Linux renderer moved from Blade to [wgpu][gpui-wgpu] (Jan/Feb 2026) | Metal, DirectX 11, wgpu, WebAssembly | High-performance production UI (Zed), TAFFY layout and shader elements; pre-1.0, large dependency tree, and no headless dmabuf proxy path, so not embeddable as-is |
| [Slint][slint] | 1.19.1 | FemtoVG (default), Skia/software/wgpu opt-in, LinuxKMS | FemtoVG/LinuxKMS dmabuf reference is valuable; full DSL+runtime is heavy for decoration-only rendering |
| [Makepad][makepad] | 1.0 crate line / 2.0 development | custom shader DSL and GPU renderer | Strong live-coding visualization stack, but custom design language and no fit for GNOME titlebar/theme fidelity |
| [Xilem / Masonry][xilem] | 0.5.0 (Dec 2026), experimental | Vello/wgpu | Use the Vello renderer components, not the experimental widget architecture, for proxy output |
| [Floem][floem] | 0.3.0 | Vello-derived renderer plus tiny-skia fallback | Reactive app framework; still maturing, not a headless decoration renderer |
| [Dioxus Native / Blitz][dioxus], [Freya][freya], [Ribir][ribir] | alpha/experimental 2026 lines | Vello (Blitz), Skia (Freya), wgpu (Ribir) | Useful renderer ideas; not stable targets for this proxy |

The [2026 ecosystem survey][gui-benchmark] finds convergence below the
framework layer: wgpu is the common GPU abstraction, HarfRust is replacing
older shapers in cosmic-text,
parley, and egui, and text layout remains split between cosmic-text,
parley/fontique, and platform stacks. That supports keeping the proxy's
rendering backend and text/layout stack behind small internal traits rather
than adopting a full UI framework. For the X11 path, an EGL/GLES renderer
(`glow` or `femtovg`) plus a shaping stack (`cosmic-text`, or
`parley`/`fontique` if starting fresh) is considerably smaller than any of
these toolkits and keeps border/shadow rendering on the GPU.

### Packaging consequences

Both target paths now require EGL/OpenGL/GLES: the X11 decoration renderer must
not regress to CPU rasterization, and the Wayland production path needs
dmabuf/GPU support. The existing static-musl proxy target cannot assume
dlopen of system libc-linked EGL, GL, GBM, or Vulkan drivers. Build the GPU
proxy as a dynamic binary (or separate GPU helper) with explicit EGL/GL
dependencies; keep the old static proxy only as a legacy/fallback artifact if
needed. Validate startup, EGL context creation, texture sharing, and failure
fallback on both X11/XWayland and Wayland sessions.

## Decision matrix

| Option | X11 Steam | Wayland apps | Visual quality | Cost / risk | Recommendation |
| --- | --- | --- | --- | --- | --- |
| XShape cross + XComposite corner patches + EGL/GLES mask | Yes | No | Antialiased client corners and decoration edge | Medium: shape backup, named pixmap/Damage lifecycle, EGL/GLES patch handoff | **Primary X11 path** |
| Raw XShape only | Yes | No | Stair-stepped corners | Low | Fallback/testing only |
| Full-window XComposite redirect + ARGB output | Yes | No | Fully antialiased content | High: full-frame bandwidth and presentation/input/stacking integration | Rejected for the corner-only path |
| Full-buffer Wayland proxy with cached decoration + damage | No | Yes | Full antialiased content and chrome | High: dmabuf, format negotiation, sync, buffer lifecycle | **Primary Wayland path** if content must be rounded |
| Decoration subsurfaces via proxy | No | Partial | Decoration AA; client content still needs a mask/alpha | Medium: xdg geometry/configure translation; no content corner mask | Experiment / future protocol bridge |
| Mutter native A8 mask + opaque-region API | Yes | Yes | Best | Requires Mutter patch/upstream | Long-term ideal; benchmark reference |
| `LD_PRELOAD` hook into Mutter | Partial | Partial | Can suppress effects | Extreme ABI and crash risk; not portable | Validation only, reject as product |

## Validation and milestones

### Functional checks

- X11: rounded screenshot at 1x, 1.5x, 2x for `round`, `squircle`, and
  `continuous`; shape staircase hidden by outline/shadow; no click-through at
  rounded corners; client-authored shapes restored; resize/maximize/tile/fullscreen;
  depth-24 and depth-32 windows; ARGB `_NET_WM_OPAQUE_REGION` round-trip.
- Wayland: alpha corners, opaque interior, shadow/titlebar edges, partial
  damage, resize, fractional scale, CSD/SSD, popups/subsurfaces, fullscreen
  pass-through, unsupported dmabuf fallback.
- Shell integration: overview/workspace animations, clones, hide/minimize,
  focus/hover transitions, and no `ClutterEffect` attached to a proxied
  `MetaWindowActor`.

### Performance checks

Use the existing headless 8-window probes and real-session trace tooling to
record:

- Mutter main-thread CPU and GPU engine time (effect vs proxy vs pass-through);
- proxy CPU, GPU, VRAM/GTT, buffer release latency, and allocation rate;
- `p50`/`p95`/`p99` commit-to-presented latency for full and 64×64 damage;
- frames with the proxy renderer disabled on fullscreen/square windows;
- culling behavior: accepted opaque regions and the number of windows painted
  per frame, not only aggregate CPU.

Workloads: 7 static windows behind one 60fps Steam-like window, 8 same-size
windows, partial-damage scroll, titlebar hover/drag, overview transition, and
fullscreen scanout eligibility.

### Milestones

1. **X11 shape foundation**: add `ShapeBounding` backup/reapply beside the
   existing `ShapeInput` path; remove X11 `RoundedContentEffect`; verify shape
   events, culling, and screenshots with raw XShape.
2. **X11 EGL/OpenGL decoration renderer**: render shadow/titlebar/border
   layers into an EGL/GLES offscreen FBO with GLSL shaders (port the Shell
   analytic templates); cache GPU textures; present them from the extension
   without effects; keep input controllers; expose state/theme IPC; verify
   conservative outline coverage, texture handoff/readback cost, and no
   hidden-window decoration overdraw. No CPU rasterizer for these layers.
3. **Wayland renderer**: implement the full-buffer proxy with damage pools and
   explicit sync; add decoration layer caching and pass-through states.
4. **Optional experiments**: decoration subsurfaces (geometry/configure
   translation), XComposite full-window capture, or a Mutter native mask
   protocol, compared against the milestone-2/3 baselines.
5. **Upstream reference**: keep the native mask/effect-culling design as the
   quality/latency baseline if Mutter changes are acceptable later.

## Open questions

- Confirm the actual Steam Big Picture window depth (24 vs 32), GTK/Motif
  decoration state, and whether its content already has any client alpha.
- Confirm Xwayland shape-event timing under resize and maximize, and whether
  Mutter consistently rebuilds the X11 mask and opaque region on every shape
  change.
- Choose the X11 decoration presentation API: shared GPU texture/dmabuf/EGLImage
  versus `Clutter.Image` bytes or a cached file/St texture, and verify update
  cost, readback policy, and scale behavior across Shell 46–51.
- Verify EGL surfaceless/device context creation in the proxy on X11/XWayland
  and Wayland sessions, including fallback behavior when EGL is unavailable.
- Decide the conservative inset/outline width policy per theme/style. The
  inset must be large enough to hide XShape stairs but small enough not to
  clip visible content.
- Decide whether non-Cullable decoration actors can stay as siblings or must
  become window-actor children; measure hidden-window overdraw before relying
  on either layout.

## References

- [Mutter `meta-cullable.c` (culling/effects gate)][mutter-cullable] and
  [`meta-window-actor-x11.c` (X11 shape/mask/opaque region)][mutter-x11-actor]
- [X Shape extension][xshape]
- [X11 `_NET_WM_OPAQUE_REGION` / Mutter window props][mutter-window-props]
- [wl-proxy issue #14: emulated SSD via proxy][wlproxy-ssd] and
  [`wl-proxy`][wlproxy]
- [Wayland protocol specification: `wl_subsurface`][wayland-subsurface]
- [Hyprland render pass simplification][hypr-pass] and
  [`SurfacePassElement::opaqueRegion`][hypr-surface]
- [Mir occlusion culling][mir-occlusion]
- [Chromium Viz occlusion culler][chromium-occlusion]
- [WebRender rectangle occlusion][webrender-occlusion] and
  [tile visibility][webrender-picture]
- [wlroots scene graph][wlroots-scene] and
  [Smithay damage tracking][smithay-damage]
- [Introduction to damage tracking][emersion-damage]
- [Inigo Quilez 2D distance functions][iq-sdf]
- [Raph Levien: blurred rounded rectangles][raph-shadow]
- [Explicit sync][explicit-sync], [`linux-drm-syncobj-v1`][syncobj]
- [`wp_commit_timing_manager_v1`][commit-timing],
  [`wp_fifo_manager_v1`][fifo], and [Wayland content updates][wayland-updates]
- [`wp_presentation`][presentation]
- [Mutter direct scanout][mutter-scanout] and [DRM KMS planes][drm-kms]
- [XWayland application support][xwayland]

[mutter-cullable]: https://gitlab.gnome.org/GNOME/mutter/-/blob/main/src/compositor/meta-cullable.c
[mutter-x11-actor]: https://gitlab.gnome.org/GNOME/mutter/-/blob/main/src/compositor/meta-window-actor-x11.c
[mutter-window-props]: https://gitlab.gnome.org/GNOME/mutter/-/blob/main/src/x11/window-props.c
[xshape]: https://xorg.freedesktop.org/archive/current/doc/libXext/shapelib.html
[xwayland]: https://wayland.freedesktop.org/docs/book/Xwayland.html
[wlproxy-ssd]: https://github.com/mahkoh/wl-proxy/issues/14
[wlproxy]: https://github.com/mahkoh/wl-proxy
[wayland-subsurface]: https://gitlab.freedesktop.org/wayland/wayland/-/blob/main/protocol/wayland.xml
[hypr-pass]: https://github.com/hyprwm/Hyprland/blob/main/src/render/pass/Pass.cpp
[hypr-surface]: https://github.com/hyprwm/Hyprland/blob/main/src/render/pass/SurfacePassElement.cpp
[mir-occlusion]: https://github.com/canonical/mir/blob/main/src/server/compositor/occlusion.cpp
[chromium-occlusion]: https://chromium.googlesource.com/chromium/src/+/main/components/viz/service/display/occlusion_culler.cc
[webrender-occlusion]: https://github.com/servo/webrender/blob/main/webrender/src/rectangle_occlusion.rs
[webrender-picture]: https://github.com/servo/webrender/blob/main/webrender/src/picture.rs
[wlroots-scene]: https://wlroots.pages.freedesktop.org/wlroots/wlr/types/wlr_scene.h.html
[smithay-damage]: https://github.com/Smithay/smithay/blob/master/src/backend/renderer/damage/mod.rs
[emersion-damage]: https://emersion.fr/blog/2019/intro-to-damage-tracking
[iq-sdf]: https://www.shadertoy.com/view/4llXD7
[raph-shadow]: https://raphlinus.github.io/graphics/2020/04/21/blurred-rounded-rects.html
[explicit-sync]: https://zamundaaa.github.io/wayland/2024/04/05/explicit-sync.html
[syncobj]: https://wayland.app/protocols/linux-drm-syncobj-v1
[commit-timing]: https://wayland.app/protocols/commit-timing-v1
[fifo]: https://wayland.app/protocols/fifo-v1
[wayland-updates]: https://blog.sebastianwick.net/posts/wayland-content-updates
[presentation]: https://wayland.app/protocols/presentation-time
[mutter-scanout]: https://gitlab.gnome.org/GNOME/mutter/-/merge_requests/3177
[drm-kms]: https://docs.kernel.org/gpu/drm-kms.html
[buffer-age]: https://registry.khronos.org/EGL/extensions/EXT/EGL_EXT_buffer_age.txt
[partial-update]: https://registry.khronos.org/EGL/extensions/KHR/EGL_KHR_partial_update.txt
[dmabuf-import]: https://registry.khronos.org/EGL/extensions/EXT/EGL_EXT_image_dma_buf_import_modifiers.txt
[linux-dmabuf]: https://wayland.app/protocols/linux-dmabuf-v1
[tiny-skia]: https://github.com/linebender/tiny-skia
[tiny-skia-benches]: https://github.com/linebender/tiny-skia/blob/main/benches/README.md
[cosmic-text]: https://github.com/pop-os/cosmic-text
[resvg]: https://github.com/linebender/resvg
[femtovg]: https://github.com/femtovg/femtovg
[slint-femtovg-dmabuf]: https://github.com/slint-ui/slint/blob/master/internal/backends/linuxkms/renderer/femtovg_dmabuf.rs
[smithay]: https://github.com/Smithay/smithay
[smithay-import-dma]: https://docs.rs/smithay/latest/smithay/backend/renderer/trait.ImportDma.html
[vello]: https://github.com/linebender/vello
[vello-gpu]: https://github.com/linebender/vello/blob/main/vello_gpu/README.md
[wgpu-dmabuf]: https://github.com/oneilltomhq/wgpu-dmabuf
[skia-safe]: https://github.com/rust-skia/rust-skia
[cairo-rs]: https://github.com/gtk-rs/gtk-rs-core
[pangocairo]: https://github.com/gtk-rs/gtk-rs-core
[khronos-egl]: https://github.com/timothee-haudebourg/khronos-egl
[glow]: https://github.com/grovesNL/glow
[wgpu]: https://github.com/gfx-rs/wgpu
[kwin-scene]: https://github.com/KDE/kwin/blob/master/src/scene/workspacescene.cpp
[egui]: https://github.com/emilk/egui
[iced]: https://github.com/iced-rs/iced
[gpui]: https://github.com/zed-industries/gpui
[gpui-wgpu]: https://github.com/zed-industries/zed/pull/46758
[slint]: https://github.com/slint-ui/slint
[makepad]: https://github.com/makepad/makepad
[xilem]: https://github.com/linebender/xilem
[floem]: https://github.com/lapce/floem
[dioxus]: https://github.com/DioxusLabs/dioxus
[freya]: https://github.com/freya-rs/freya
[ribir]: https://github.com/RibirX/Ribir
[gui-benchmark]: https://goldstrikearch.github.io/rust-gui-desktop-ecosystem-state/
