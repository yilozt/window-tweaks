# Long-term Roadmap: Effect-free Single-window Decoration Rendering

Last updated: 2026-12-31

Status: tracked roadmap for the effect-free single-window renderer work. The
current development context is branch `feat/x11-proxy-renderer` in its local
integration worktree. The X11 shape and decoration-rendering path is
implemented and tested on this branch; shared
texture handoff, decoration occlusion, overview edge cases, Wayland paths and
performance validation remain open.

This file is the repository-tracked version of the long-term TODO. It
records implementation state and remaining work; the architecture and
algorithm survey live in [`proxy-renderer.md`](proxy-renderer.md) and
[`architecture.md`](architecture.md).

## Goal and constraints

- **Final goal**: rounded corners, borders, shadows and titlebars must not
  depend on a `ClutterEffect` attached to `Meta.WindowActor`. Restoring native
  Mutter culling and presentation while keeping visuals and
  input/IME/overview behaviour is the target.
- **Ownership boundaries**:
  - Proxy: per-window pixel rendering (X11 EGL/OpenGL ARGB decoration layers /
    Wayland output buffers). It must not own the seat, input focus, IME,
    window stacking, workspaces or the global scene.
  - Extension: window policy, theme/settings, transparent input hit regions
    and titlebar/resize controllers, state synchronisation and texture
    presentation.
  - Mutter: global composition and presentation, input/focus, IME, window
    management, overview/workspace and culling.
- **Priority**: Steam Big Picture is XWayland, so X11/XWayland is the first
  path. Native Wayland clients are the second path.
- **Forbidden shortcuts**: moving input/IME into the proxy, falling back to a
  full nested compositor, or permanently keeping GJS window effects as the
  final design.
- **Fallback path**: unsupported or failing windows must be able to fall back
  to the existing Shell effect; every new path stays feature/window gated.

## Current state

- [x] Root cause identified: `has_active_effects()` in `meta-cullable.c`
  disables window culling when `ClutterEffect`s are enabled; GJS-side caches
  cannot restore window-level culling.
- [x] GJS effect cache optimization completed (`efeeabf`).
- [x] Patched Mutter + effect-culling API prototype validated in
  podman/headless sessions and documented in issue #6.
- [x] Architecture documentation committed (`docs/proxy-renderer.md`,
  `docs/architecture.md`, `5dc57cc`), including the EGL/OpenGL rendering
  requirement (`5c29886`).
- [x] 2026 algorithm and Rust render/GPU UI ecosystem surveys completed.
- [x] X11 client-corner rendering implemented in the Rust proxy:
  - XComposite named-pixmap capture reads only the client corner patches;
    XDamage refreshes those patches without sending full client frames;
  - EGL/GLES shader clipping applies antialiased `round`, `squircle`, or
    `continuous` coverage, then the Shell presents four small texture actors;
  - ShapeBounding uses the straight-edge cross only while corner patches are
    ready, and preserves the client's original shape during fallback;
  - original-shape backup/restore, `ShapeNotify`/`ConfigureNotify` handling,
    release/helper-crash restore, and rectangle limits remain in place;
  - depth-32 `_NET_WM_OPAQUE_REGION` conservative replacement and
    backup/restore;
  - `ShapeInput` excludes the Shell titlebar and visible resize handles, and
    while proxy corner patches are active subtracts the pixel rows outside
    the rounded corner curve (matching `round`, `squircle` and `continuous`)
    before backing up/restoring the original input shape;
  - `RoundedContentEffect`/`RoundedMaskMap` disabled for X11 while keeping
    fallback paths;
  - EGL/GLES offscreen shadow/outline, titlebar background, cosmic-text
    title text and analytic proxy titlebar controls with per-button fallback
    masks rendered by the Rust helper;
  - extension presents proxy layers with texture actors and no enabled
    `ClutterEffect` on `Meta.WindowActor` in the X11 proxy path.
- [x] Regression coverage exists for the implemented X11 path:
  - `tests/cases/x11-shape.sh`: ShapeBounding and opaque-region
    backup/restore, no-effect assertion, proxy title text, controls,
    focus/hover/press and fallback recovery;
  - `tests/cases/x11-proxy-visual.sh`: proxy shadow/outline and rounded
    titlebar pixels;
  - `tests/cases/x11-csd-visual.sh`: CSD corner client pixels, antialiased
    edge, ShapeBounding fallback/backup and proxy shadow pixels;
  - `tests/run-tests.sh --fast` covers the pure analytic-control and protocol
    contract checks.
- [ ] Not yet implemented: Wayland buffer proxy, shared dmabuf/EGLImage
  texture handoff, application-icon rendering in the proxy, decoration actor
  culling/occlusion hiding, overview/workspace clone edge cases, and
  best-effort performance work. See the phases below.
- [ ] Prototype extension changes remain uncommitted in the
  `feat/effect-culling` worktree and are not merged into this branch; decide
  later whether to retain or discard them.

Known verification caveat: the `xwayland` case has one pre-existing
dialog-close cleanup timeout (`x11-probe closing` for dialog,
setting-dialog and restart-dialog probes); all other X11/XWayland checks pass.

## Open decisions

- [ ] Real Steam Big Picture window properties: X11 depth 24 vs 32, client
  alpha/shape, `_MOTIF_WM_HINTS`, existing extended SSD titlebars, resolution
  and scale, and XWayland vs native Wayland.
- [ ] X11 shape policy for remaining edge cases: 1.5x/2x scales,
  `round`/`squircle`/`continuous` parameter validation and theme fallback when
  no outline is present.
- [ ] X11 decoration GPU handoff: shared dmabuf/EGLImage/GPU texture first;
  otherwise keep the current readback-to-texture path only on decoration
  changes. Validate GNOME Shell 46-51 and preserve the no-CPU-rasterizer rule.
- [ ] Decoration actor placement and culling: place the decoration actor in a
  cullable window actor subtree or implement conservative occlusion hiding for
  window-group siblings; verify hidden-window overdraw.
- [ ] Wayland primary path: full-buffer proxy, decoration subsurface
  experiment, or native Mutter mask/clip; decide whether to keep more than
  one experiment.
- [ ] Wayland GPU backend: `smithay` GlesRenderer/ImportDma/
  OutputDamageTracker versus `wgpu` + `vello_gpu` + `wgpu-dmabuf`.
- [ ] Packaging: dynamic EGL/GL dependencies for X11 and Wayland, dynamic GPU
  proxy or feature-gated builds, runtime EGL/GLES dependency checks, driver
  fallback, and whether the old static-musl proxy remains only as legacy
  fallback. The X11 renderer now loads `libEGL.so.1`/`libGLESv2.so.2` at
  runtime and falls back on failure; static musl builds have no dynamic loader,
  so shipping a native dynamic GPU proxy remains open.
- [ ] Whether to maintain a Mutter upstream patch (native A8 mask/opaque region
  or effect-culling API) as the long-term solution.

## Phase 0: Validation and baseline

- [ ] Confirm the real Steam Big Picture window: X11 depth, visual, shape,
  opaque hint, Motif hints, window type; current extension chrome
  (SSD titlebar/shadow/rounded, square/fullscreen); dimensions, scale,
  refresh rate and buffer type.
- [ ] Record the baseline on real hardware: Mutter main CPU/GPU, frame pacing,
  commit-to-presented, visible-window repaints.
- [ ] Confirm XWayland `ShapeBounding` / `ShapeNotify` / `ConfigureNotify`
  timing and resize/maximize behaviour.
- [ ] Build a reproducible Steam-like 8-window test matrix: same-size
  overlap, nested overlap, fullscreen/square and partial damage.
- [ ] Set acceptance thresholds: no `MetaWindowActor` effect, restored
  culling, p50/p95/p99 latency not regressed, visual screenshots passing.

## Phase 1: X11/XWayland shape foundations

### Helper

- [x] Add straight-edge cross `ShapeBounding` application in
  `apps/ssd-decoration-proxy/src/x11/`.
- [x] Back up/restore the client's original bounding shape (same recovery
  model as `ShapeInput`).
- [x] Handle `ShapeNotify`, `ConfigureNotify`, window release, helper crash
  recovery and restoration on close/disable.
- [x] Preserve the existing `ShapeInput` path: exclude the Shell titlebar and
  visible resize handles, and back up/restore the original input shape.
- [x] Add rounded-corner/button `ShapeInput` exclusion for X11/XWayland
  windows: the bounds spec's corner SDF rows are subtracted while proxy
  corners are ready, with fallback to the original input shape otherwise.
- [x] Compute conservative shapes from radius, corner style, scale, row
  approximation and inset.
- [x] Back up/replace/restore depth-32 `_NET_WM_OPAQUE_REGION`.
- [x] Extend the control protocol for bounding-shape geometry/state; bound
  and validate fields and rectangle counts.
- [x] Limit shape rectangles and handle abnormal/oversized windows.

### Extension

- [x] Disable `RoundedContentEffect` / `RoundedMaskMap` for rounded X11
  windows.
- [x] Keep fallback when XShape is unavailable or disabled.
- [x] Update shapes across focus, maximize, tile, fullscreen, CSD and SSD
  state changes.

### Tests

- [x] 1x conservative `ShapeBounding` backup/restore, opaque-region
  backup/restore, helper-restart/disable recovery and no-effect assertion
  (`x11-shape`, `x11-csd-visual`).
- [x] `ShapeInput` backup/restore, titlebar/handle exclusion, rounded-corner
  point coverage and restore-on-exit coverage (`xwayland`,
  `x11-csd-visual`).
- [ ] 1.5x/2x X11 shape screenshots and pure raw-XShape visual baseline.
- [ ] Confirm X11 `MetaWindowActor` has no effect and opaque-region/culling
  behaviour in the full overlapping-window matrix.

## Phase 2: X11 ARGB decoration layers and presentation

### Design and renderer

- [x] Design and use the proxy decoration input protocol: actor/window
  geometry, title, theme/colors, focus/hover/button state, scale and titlebar
  layout.
- [ ] Extend request metadata for application icon/app_id rendering when the
  icon path is added.
- [x] Create EGL surfaceless/device display plus GLES/GL context with
  offscreen FBO/texture.
- [x] Implement GLSL border, shadow and rounded-outline shaders using the
  analytic Shell shader math, rendering only decoration regions.
- [x] Chose the custom GLES shader path over `femtovg`; split shader,
  vector/analytic and text layers.
- [x] `cosmic-text` title shaping and glyph upload for proxy title text
  (centered/ellipsized, font weight and fallback; `x11-shape` covers rendering,
  rename and backdrop dimming).
- [ ] Explicit BiDi/RTL mixed-script title coverage and theme font matching
  verification for the proxy title path.
- [ ] SVG/application-icon resource preparation (optional
  `resvg`/`usvg`), outside the per-frame CPU path.
- [x] Separate shadow/outline and titlebar output layers (shadow/outline
  texture plus titlebar texture containing background, title and controls).
- [x] Cache keys/invalidation for shadow, outline, titlebar background, title
  text and button state.
- [ ] Application-icon cache and invalidation.
- [x] Parametric outline coverage of the XShape inset band and minimum outline
  width.
- [x] EGL/GLES offscreen render plus texture upload on decoration changes;
  borders and shadows are never CPU-rasterized.
- [ ] Shared dmabuf/EGLImage/GPU texture handoff to avoid readback/upload;
  otherwise keep the change-only PBO/readback fallback and verify across
  GNOME Shell 46-51.
- [x] Fallback to the existing Shell effect or square/frameless presentation
  when EGL is unavailable or the driver fails; never fall back to CPU
  decoration rendering.

### Extension presentation

- [x] Present proxy layers with texture actors and no `ClutterEffect` on the
  X11 `Meta.WindowActor`.
- [x] Keep input hit regions, control actors, drag and resize controllers on
  the existing Shell paths.
- [ ] Place the decoration actor in a cullable window-actor subtree or
  implement conservative occlusion hiding for decoration actors; verify that
  hidden/covered windows stop decoration painting.
- [ ] Handle overview/workspace mirror/clone edge cases, broader
  maximize/tile/fullscreen transitions and hidden windows.
- [x] Assert no `ClutterEffect` is attached to `Meta.WindowActor` in the
  implemented proxy modes (`x11-shape`, `x11-csd-visual`).
- [ ] Validate hidden/minimized/off-workspace window draw suppression and
  culling restoration in the performance matrix.

### Visual and behaviour tests

- [x] Screenshot pixel checks for rounded shadow/outline, titlebar
  background, title text and button pixels (`x11-proxy-visual`,
  `x11-shape`).
- [x] CSD rounded-shape and proxy-shadow pixel regression
  (`x11-csd-visual`).
- [ ] Border coverage of XShape stair steps across radius/corner styles,
  scales and themes without an outline (current cases cover representative
  round 1x geometry).
- [ ] Full wire matrix for title/app_id changes, focus/hover, maximize/tile/
  fullscreen, drag and resize (title rename, focus/backdrop, hover/press,
  drag-off and compact/sliding fallback are covered in `x11-shape`).
- [ ] Overview/workspace animations without residue or double images.
- [ ] Full compatibility matrix for original client shapes, ARGB and depth-24
  windows (current tests cover depth-32 ARGB and CSD shape cases).

## Phase 3: Wayland path (after X11 validation)

### 3A SHM prototype

- [ ] Extend `wl-proxy` to intercept `wl_shm`/`wl_shm_pool`/`wl_buffer` and
  surface attach/commit/damage/opaque/input.
- [ ] Implement memfd output buffer pool, buffer lifetime/release ordering and
  delayed input-buffer release.
- [ ] Same-size content-mask mode; full-decoration geometry/configure/input
  and pointer coordinate conversion.
- [ ] Rounded alpha mask, conservative interior opaque region and damage
  mapping.
- [ ] Transparent extension input hit layer; do not touch seat/IME/clipboard/
  focus.
- [ ] Screenshots, partial damage, resize, CSD/SSD, fullscreen pass-through
  and performance baseline.

### 3B GPU/dmabuf production path

- [ ] Select GPU backend: `smithay` GlesRenderer/ImportDma/
  OutputDamageTracker (preferred) or `wgpu` + `vello_gpu` + `wgpu-dmabuf`.
- [ ] Negotiate dmabuf formats/modifiers, import/export, single/multi-plane
  formats.
- [ ] Output dmabuf pool, GBM/EGLImage path, explicit sync
  (`wp_linux_drm_syncobj_v1`) and fallback.
- [ ] Internal blit plus corner-tile mask shader only; avoid full-frame
  shaders and CPU readback.
- [ ] `EGL_EXT_buffer_age`, partial update, damage accumulation and rectangle
  cap.
- [ ] Evaluate `wp_commit_timing_manager_v1`, `wp_fifo_manager_v1` and
  `wp_presentation`.
- [ ] Fullscreen/square/maximized pass-through while preserving direct scanout.
- [ ] Fall back to the existing effect or pass-through for unsupported
  formats/backends.
- [ ] Packaging: dynamic GPU proxy binary or feature-gated build; verify EGL/GL
  dependencies for X11 and Wayland; keep static-musl proxy only as legacy
  fallback if needed.

### 3C Alternative experiments

- [ ] Decoration subsurface prototype (`wl-proxy` issue #14): adjust xdg
  configure/geometry/commit; verify whether it is only suitable for non-rounded
  content.
- [ ] Evaluate a native Mutter A8 mask/opaque-region API (optional upstream
  patch) and compare quality/latency/CPU with the proxy path.

## Phase 4: Occlusion, damage and presentation optimization

- [ ] X11 decoration-actor occlusion hiding: conservative front-rectangle/
  window opaque-region tests; avoid hidden drawing for non-cullable siblings.
- [ ] Rounded opaque region: conservative three-rectangle/cross geometry and
  validation against Chromium/Hyprland approaches.
- [ ] Damage complex-region cap and automatic expansion policy.
- [ ] Titlebar/decoration layer caching; redraw only affected rectangles on
  state changes.
- [ ] Persistent/pooled output buffers and input/output release fences.
- [ ] In-flight frame cap and latency measurements (p50/p95/p99).
- [ ] Compare GPU copy, PBO/SHM fallback, video/game and UI clients; X11
  decoration borders/shadows stay GPU-rendered.
- [ ] Decide when to enable the proxy and when to fall back/pass through.

## Phase 5: Tests, CI, release and upstream

- [x] Add X11 shape/ARGB and proxy decoration visual regression cases
  (`x11-shape`, `x11-proxy-visual`, `x11-csd-visual`).
- [ ] Add the Wayland buffer-proxy tests and the broader X11 matrix above.
- [ ] Extend the headless 8-window performance/latency/screenshot matrix.
- [ ] Validate in a real session (drm_info, direct scanout, DMA-BUF, Steam
  Big Picture regression).
- [x] Document the X11 proxy implementation in `docs/session.md`,
  `docs/testing.md` and `apps/ssd-decoration-proxy/README.md`.
- [ ] Audit `docs/architecture.md`, `docs/compositing.md`,
  `docs/performance.md`, `docs/latency.md` and
  `docs/theme-and-rendering.md` to keep implemented behaviour distinct from
  target/proposed architecture.
- [ ] Update `docs/proxy-renderer.md` implementation status, chosen options
  and remaining risks for the completed X11 path.
- [ ] Install/uninstall/upgrade/downgrade and crash-recovery tests (X11 shape
  restore, proxy fallback).
- [ ] Decide whether to retain the `feat/effect-culling` prototype branch,
  release switches and default policy based on results.
- [ ] If a long-term Mutter solution is allowed: submit an issue/MR with
  effect-culling/native-mask benchmarks and design.

## Performance and functional acceptance

- [ ] Eight overlapping same-size windows plus Steam-like 60 fps scrolling:
  Mutter main CPU/GPU significantly below baseline with no stutter.
- [ ] Nested-overlap scene: covered windows stop decoration/effect painting.
- [ ] All target windows have no enabled `ClutterEffect` on
  `Meta.WindowActor`.
- [ ] Visible-window count, opaque regions and repaint counts match
  expectations.
- [ ] Rounded-corner/border/shadow/titlebar screenshots pass.
- [ ] Input, focus, IME, clipboard, drag, overview and workspace animations
  do not regress.
- [ ] Fullscreen/square direct-scanout eligibility is preserved.
- [ ] Commit-to-presented p50/p95/p99 stays within budget.
- [ ] X11 borders/shadows/corners/titlebar are rendered by EGL/OpenGL FBOs
  with no CPU rasterizer.
- [ ] Proxy CPU/GPU/memory/frame release shows no leak; abnormal formats/EGL
  failures fall back.
- [ ] Close/uninstall/crash cleanup restores X11 shapes, opaque regions,
  processes and temporary resources.

## Risks and things to watch

- Steam may remain XWayland/non-native Wayland; the Wayland proxy does not
  cover X11.
- XShape's 1-bit staircase edge depends on border/shadow coverage; themes
  without an outline and different DPIs need visual verification.
- Non-cullable decoration actors can cause hidden overdraw; actor ownership
  and occlusion hiding must be validated.
- GPU output dmabufs, modifiers, multi-plane formats, explicit sync and
  NVIDIA/AMD/Intel driver differences can significantly increase complexity.
- `wgpu-dmabuf`, Vello GPU/Hybrid are still young and may change APIs.
- Extra proxy copies/passes add latency; measure end-to-end rather than only
  integer CPU metrics.
- X11 EGL/OpenGL and Wayland EGL/GBM/Vulkan introduce dynamic graphics-driver
  dependencies; validate build, packaging and EGL context availability before
  dropping static-musl support.

## Related links

- Architecture and algorithm survey: [`proxy-renderer.md`](proxy-renderer.md)
- Current architecture: [`architecture.md`](architecture.md)
- X11 proxy helper: `apps/ssd-decoration-proxy/`
- X11 tests: `tests/cases/x11-shape.sh`,
  `tests/cases/x11-proxy-visual.sh`, `tests/cases/x11-csd-visual.sh`
- Issue #6: https://github.com/yilozt/window-tweaks/issues/6
- Local Mutter effect-culling prototype patch (temporary, outside the
  repository; may not survive reboot/cleanup)
- Existing local `feat/effect-culling` prototype worktree
  (uncommitted/unmerged; outside this branch)
- Rust renderer and algorithm references: see [`proxy-renderer.md`](proxy-renderer.md)
