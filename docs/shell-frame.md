# Shell frame

Status: **P0 implemented, P1 in progress.** The nested Adw frame described in
[`nested-frame.md`](nested-frame.md) is the current interim backend and is
removed when this path passes acceptance. It is **not** kept as a fallback:
the Shell frame is the only target SSD backend. If the extension is
unavailable, the proxy does not advertise server-side decorations and the
client stays a normal Mutter window with its own CSD.

The P0 spike is in `apps/ssd-decoration-proxy` (decoration shim + toplevel
tag) and `extension/` (tag tracker, reserved titlebar, buttons, drag,
maximize/restore, headless smoke test). It proves: Mutter accepts the tag
through `xdg_toplevel_tag_manager_v1` and exposes it to the Shell as
`Meta.Window.get_tag()`; a `global.window_group` actor below the client actor
paints and receives pointer input; the client can be moved down by the
titlebar height; and a manual drag keeps the pointer on the titlebar, which a
Mutter move grab cannot do because the titlebar lies outside the client frame
rectangle.

## 1. Why

The nested frame adds a composition stage. Its content path can be made fast
for single-surface dmabuf clients (8c), but every non-direct path still pays
the GTK frame, and the nested compositor owns input, IME, popups, DnD and
menus.

A Shell frame leaves the client as a normal Mutter window:

- content commit → presented is native; no nested render, no `GdkTexture`,
  no GSK frame-clock commit;
- it works for every SSD client, including subsurfaces, alpha, shm and
  multi-window clients, without dmabuf passthrough conditions;
- input, IME, clipboard and DnD are native, because the client really is a
  normal window;
- the frame is static decoration; it does not sit in the content path.

The trade is that all chrome, window geometry and Shell integration move into
a GNOME Shell extension.

## 2. Goals and non-goals

Goals:

- Content latency equal to native Wayland: p50 ≤ native + 1 ms and p95 ≤
  native + 2 ms, measured with `extension/script/latency-check.sh` on
  the same session.
- SSD chrome for every tagged toplevel: titlebar, app icon/title, window
  controls, border, shadow, per-corner rounded content, Adwaita-like colours
  and states.
- Decoration follows libadwaita and `~/.config/gtk-4.0/gtk.css` (radius,
  outline, box-shadow, light/dark, high contrast, accent, backdrop).
- Frame updates never block content; when nothing changes the frame does no
  work.
- Fullscreen disables rounded/shadow effects so Mutter can scan out the
  client buffer directly.
- If the extension is unavailable, the proxy withholds server-side
  decorations before the client's first commit; the client keeps its own CSD.
  There is no fallback to the nested frame.

Non-goals:

- A generic CSS3 engine or full libadwaita widget set in GJS.
- Replacing Mutter or reimplementing its window management.
- Taking over CSD applications; they keep their own headerbar.
- Windowed direct scanout (impossible while Mutter composites the desktop).
- Forwarding IME/DnD/clipboard through the frame; they stay native.

## 3. Topology

```
client (SSD request)
  │  Wayland
  ▼
ssd-decoration-proxy / ssd-probe            advertises xdg-decoration and KDE decoration,
  │                               forwards the stream to Mutter unchanged,
  │                               tags the toplevel ssd-frame:ssd
  ▼
Mutter                            normal Meta.Window, native content,
  │                               native input/IME/DnD
  ▼
Shell extension
  ├─ WindowTracker                Meta.Window signals, tag, toolkit, state
  ├─ FrameActor (St)              titlebar, buttons, border; not a window
  ├─ DecorationEffect             per-corner radius, outline, box-shadow
  ├─ StyleResolver                libadwaita + gtk.css subset
  └─ FrameController              titlebar reservation, stacking, states
```

The client never connects to a nested display on this path. The proxy only
rewrites the decoration negotiation and tags the toplevel; it does not render.

## 4. Decoration proxy

The overlay prototype (`openchamber/ssd-frame-overlay`, `apps/ssd-decoration-proxy`)
already implemented the contract; P0 revived it as
`apps/ssd-decoration-proxy` (it used to be the overlay probe):

- Advertise `zxdg_decoration_manager_v1` and
  `org_kde_kwin_server_decoration_manager` with `default_mode=SERVER` (or the
  explicit policy) and forward the client's stream to Mutter unchanged.
- Tag each toplevel with `xdg_toplevel_tag_v1`:
  - `ssd-frame:ssd` — client requested or accepted server-side decoration;
  - `ssd-frame:csd` — client keeps client-side decoration;
  - `ssd-frame:none` — no decoration protocol or frameless.
- Keep the existing classification rules: xdg-decoration `set_mode`, KDE
  `request_mode`, geometry-inset detection for GTK/KDE windows, optional
  launch hint and learned per-app cache.
- Pass the original PID/app id through; the Shell reads
  `Meta.Window.get_tag()`, `get_wm_class()`, `get_gtk_application_id()`.

`SSD_DECORATION_POLICY=gtk-default|explicit` selects the KDE default mode and
the tagging rule; [`../apps/ssd-decoration-proxy/README.md`](../apps/ssd-decoration-proxy/README.md)
has the table. A toplevel has only one tag, so a client that uses
`xdg_toplevel_tag` itself can overwrite ours.

## 5. Shell extension components

P0 layout under `extension/`:

```
extension.js                 enable/disable
lib/tracker.js               Meta.Window tag/poll ↔ Frame lifecycle; stacking
lib/frame.js                 titlebar, buttons, reserved strip, drag, states
stylesheet.css               P0 fixed light chrome
script/smoke-test.sh         private headless Shell; tag, geometry, input
README.md                    behaviour, limits, test
```

P1–P2 add `lib/frameController.js` (maximize/tile policy),
`lib/decorationEffect.js` (rounded corners + box-shadow shader),
`lib/styleResolver.js`, `lib/cssParse.js`, `lib/cssValues.js`,
`lib/shadowProfile.js`, `lib/settings.js` and `schemas/`.

The extension must not patch Shell methods; it only uses public Shell/Meta/St
API, as the reference extensions do.

## 6. Window model and geometry

A tagged window has:

```
outer frame rect  = client frame rect expanded by border and shadow margins
titlebar          = above the client content, height H
client origin     = frame.x + border, frame.y + titlebar + border
```

Two models are possible:

- **A. Reserved titlebar (target).** The client window is moved down by H
  (and its height reduced where needed); the frame actor behind/around it
  covers the titlebar and margins. Content and chrome behave as one window.
- **B. Overlay bar (overlay prototype).** The bar floats over the client's
  top strip; no client resize. It is cheaper but covers content, makes the
  top edge unusable for resize, and only the focused window has chrome. This
  is why the overlay route was abandoned.

Model A is the target. It requires a `FrameController` state machine:

- `position-changed` / `size-changed`: keep the client at frame origin +
  titlebar; ignore the feedback loop caused by our own move.
- Maximize/tile/snap: keep the client at the geometry Mutter chose and draw
  the title as an overlay strip or in the top panel; never resize the client
  to make room (see the state policy below).
- Fullscreen: hide the frame, restore the client to full monitor geometry, and
  disable decoration effects.
- Workspace/overview/minimize: hide or move the frame actor with the window.
- Multi-monitor: follow the client's monitor, scale and work area; move across
  monitors without losing the offset.
- Move/resize from the frame: call `Meta.Window.move_resize_frame()` or
  `begin_grab_op()` on the client, not on the frame.

A Mutter fork is **not** required for model A: the extension moves the
`Meta.Window`, not Mutter's frame. Validate this in the P0/P1 spike before
building the rest; maximize/tile feedback loops are the main risk.

There is no public API to enlarge a window's frame margins, so the titlebar
always lies outside `Meta.Window.get_frame_rect()`: Mutter's own tiling, snap
zones, constraints and the client's transient/dialog placement all use the
client rect, not the decorated rect. The controller therefore treats the
titlebar per window state:

- **Normal / moved by the user:** move the client to `frame + H`; the frame
  actor owns the strip above it. This is the only state where the client and
  the chrome must be moved together.
- **Maximized:** do not move the client. Draw the title merged into the top
  panel (the overlay prototype already does this) and keep the content flush
  with the monitor, so nothing fights Mutter's maximize geometry.
- **Tiled / snapped:** prefer a compact overlay strip over the top `H` pixels
  of the content for the same reason; the client rect stays exactly the tile
  rect, so Mutter's tile state does not need to be corrected. If a reserved
  strip is required later, the controller moves the client after Mutter
  settles and re-applies on `size-changed`, accepting a visible correction.

P1 implements this policy: a maximized, focused tagged window on the primary
monitor shows its title and controls in the top panel and the frame hides; a
window with no room above it (tiled or at the work-area top) switches the
frame to an overlay strip above the content. The overlay strip is inserted
above the client actor, the reserved strip below it.

A manual drag shows a translucent preview near a monitor edge and, on release,
applies the left/right half, a quarter, or maximize for the top edge. The
target uses `move_resize_frame`, not Mutter's tile state, so the window can be
dragged away again; the client is clamped so at least 120 px stay on the
monitor.

## 7. Stacking

The frame is an St actor, not a window:

- insert it in `global.window_group` directly below the client's
  `Meta.WindowActor` (`set_child_below_sibling`);
- re-insert on `restacked`, window creation/destruction, workspace and
  overview changes;
- if another window covers the client, it also covers the frame because the
  frame sits immediately below the client;
- the frame has no window identity: no alt-tab, overview or focus entry;
- hide it in overview/fullscreen/minimized/off-workspace states;
- in overlay mode (tiled windows and windows at the work-area top) insert it
  directly above the client actor instead, so its strip paints over the
  content and stays clickable.

P0 proved that a window-group child below the client actor paints and receives
pointer input; the earlier "window-group actors get no input" note was an
implementation bug, and no extra input layer in `Main.uiGroup` is needed.

Do not ask a closing `Meta.Window` for `showing_on_its_workspace()` or the
window-based work area: Mutter asserts in `meta_window_get_workspaces()` once
the workspace state is gone. The tracker uses the client actor's visibility,
`win.get_monitor()` and `Meta.Workspace.get_work_area_for_monitor()`.

## 8. Decoration rendering

The installed **Rounded Window Corners Native 51.2**
(`~/.local/share/gnome-shell/extensions/rounded-window-corners@ztrahmet.github.io`)
is the reference implementation:

- `lib/roundedCornersEffect.js` / `sharpRoundedCornersEffect.js`: a
  `Clutter.ShaderEffect` on the `Meta.WindowActor`, with a port of GTK's
  `gskgpuboxshadow.glsl` for exact box-shadow layers, rounded-rect SDF,
  outline, per-corner radii and clipping.
- `lib/roundedCornersEffect.js` `ShadowRoomEffect` expands the actor's paint
  volume (`vfunc_modify_paint_volume`) so shadows are drawn outside the
  window allocation.
- `lib/windowTracker.js` recomputes from `get_buffer_rect()` /
  `get_frame_rect()`, `notify::size`, `damaged`, focus/backdrop, tiling,
  fullscreen and overview.
- `lib/styleResolver.js` reads libadwaita (through a `gjs` subprocess so the
  Shell does not register the stylesheet) and `~/.config/gtk-4.0/gtk.css`,
  then `lib/cssParse.js`/`cssValues.js` parse the window-relevant subset:
  `@define-color`, `var()`, `color-mix()`, media queries, `box-shadow`,
  `outline`, `border-radius`, `:backdrop`, `.tiled`/`.maximized`.
- `lib/shadowProfile.js` compiles box-shadow layers into shader slots;
  `FALLBACK_CSS` matches libadwaita when the stylesheet cannot be read.

Use the same split for the SSD frame:

- content corners and shadow: an effect on the client `Meta.WindowActor`;
  top corners stay square where the titlebar meets the content, bottom
  corners rounded (open);
- titlebar/border: St CSS (`background`, `border-radius`, `box-shadow`,
  `color`) with the same resolved style tokens; P2 started with light, dark
  and high-contrast classes and libadwaita headerbar colours; reading
  `gtk.css` and the box-shadow shader are still open;
- one owner for the shadow (effect or frame actor) to avoid double shadows;
- do not apply the content effect in fullscreen; it would disable scanout.

A full CSS3 engine is unnecessary: the reference's targeted window-CSS parser
plus St's own CSS covers the chrome. GTK CSS is not CSS3 and St is a different
subset; a generic engine would be slower and harder to keep matching
libadwaita.

## 9. Input and window controls

- The client content keeps native input; the frame only claims the titlebar
  and border.
- Titlebar drag → `Meta.Window.begin_grab_op(MOVE)` (or the Shell equivalent
  with a real `Clutter.Sprite`; the overlay branch documents the Shell 51
  `begin_grab_op` requirement).
- Double-click titlebar → maximize/restore; buttons → close/minimize/maximize.
- Edges/corners are invisible St strips in `Main.uiGroup` above the window;
  they start a native `begin_grab_op(RESIZING_*)`, including the top strip on
  the titlebar's outer edge, so the decorated window resizes as one surface.
- The titlebar is a normal St actor: focus, hover, keyboard focus ring, RTL
  and high contrast follow St CSS.
- No IME, clipboard or DnD bridge is needed on this path.

## 10. Latency and acceptance

Content is a normal Mutter window, so the floor is native. The frame actor
and effects do not add a frame to the content; they run in the Shell's
existing window composition. Effects are disabled in fullscreen so the
client can scan out.

Measure with the existing baseline, adding a `shell-frame` run:

- native Wayland (probe)
- Xwayland (Present probe)
- nested Adw + 8c (interim backend, recorded for comparison only; it is
  removed at switchover)
- Shell frame (same probe through the decoration proxy)

Acceptance:

- content commit → presented p50 ≤ native + 1 ms, p95 ≤ native + 2 ms;
- frame title/hover/button updates do not delay content;
- fullscreen 4K playback keeps scanout (no shader/rounding);
- move/resize/maximize/tile/overview/fullscreen do not break the frame
  position or leave a ghost actor;
- CSD clients are byte-for-byte normal Mutter clients.

## 11. Degradation and compatibility

- Extension missing, disabled or older than the Shell: the proxy withholds
  `zxdg_decoration_manager_v1` and the KDE decoration manager and applies no
  tag before the client's first commit. A client that can use CSD does so; a
  client that cannot stays an undecorated normal window. The nested host is
  not started and the session does not silently drop to the slower path.
- Readiness is decided once, early: the extension writes
  `$XDG_RUNTIME_DIR/ssd-frame-shell-ready` and refreshes it every 30 s; the
  proxy withholds both decoration globals (and the tag manager) when the file
  is missing or older than 90 s. Mid-session extension crashes are not
  recovered by switching backends.
- CSD: no tag/frame; normal Mutter window.
- X11/Xwayland: out of scope for the first version; tag via X11 decoration
  hints only if needed later.
- Shell major upgrades: pin the extension to `shell-version`; the public
  `Meta.WindowActor`, St and settings APIs used by the reference are the
  supported surface. An unsupported Shell means no SSD chrome, not the
  nested frame.
- Settings: reuse `org.gnome.shell.extensions.window-tweaks` keys where they map
  (`frame-mode`, buttons, colours) and add Shell-specific keys (titlebar
  height, shadow, per-app rules) in the extension schema.

## 12. Milestones

- **P0 — proxy + tag + static frame. Done.** The decoration proxy and the
  tag round-trip through Mutter work; the frame actor sits directly below the
  client actor, paints, takes input, reserves the titlebar strip, drags by
  pointer delta, maximizes on double-click, and closes from its button. The
  headless smoke test passes 20/20, including a run without the extension
where the proxy withholds SSD.
- **P1 — geometry.** Done: maximized windows show their title and controls in
  the top panel (focused, primary monitor) with the frame hidden; a window
  with no room above it (tiled or at the work-area top) switches the frame to
  an overlay strip above the content; the client actor's visibility replaces
  the teardown-unsafe `showing_on_its_workspace()`. Edge snapping with a
  preview and all edge/corner resizes (including the top edge through the
  titlebar's outer strip) are done. Open: the move/resize feedback loops and
  real-session multi-monitor coverage.
- **P2 — visuals.** Theme classes (light, dark, high contrast) and libadwaita
  headerbar colours are in. Open: shader rounded bottom corners/shadow/
  outline, StyleResolver and the gtk.css subset, backdrop, accent and
  fractional scale.
- **P3 — controls.** Titlebar buttons, drag/double-click, edge resize,
  per-app/toolkit rules and settings.
- **P4 — latency + switchover.** Baseline comparison, fullscreen scanout,
  deletion of the nested route and `ssd-frame` host packaging, docs and the
  single-backend session policy. The readiness handshake is already in
  place.
- **P5 — tests.** Headless Shell smoke test, tagged GTK/Qt/probe clients,
  maximize/tile/overview/fullscreen, real-session fullscreen scanout opt-in.

## 13. Tests

- `extension/script/smoke-test.sh`: private headless Shell; start a tagged
  probe through the decoration proxy; assert frame actor, titlebar, buttons,
  move/resize/maximize; screenshot.
- `extension/script/test-shell-frame.sh`: same clients as
  `extension/script/smoke-test.sh`, with the Shell backend; CSD
  untouched.
- Latency: `extension/script/latency-check.sh` with a `shell-frame`
  run; compare p50/p95 against native and the historical nested 8c numbers.
- Real session: `SSD_FRAME_TEST_REAL_SCANOUT=1` fullscreen 4K playback, check
  the primary plane and that effects are off.

## 14. Risks and open questions

- Reserving titlebar space without fighting Mutter's maximize/tile/snap is
  the largest unknown; a Mutter fork is not planned, but the P0/P1 spike must
  prove the window move/resize approach.
- Overview/workspace animations: the frame actor must hide or follow the
  window actor exactly; the window group's stacking and `restacked` events
  need careful handling.
- Input on window-group actors: verify the earlier failure was an
  implementation bug (reactive/allocation) before adding an input overlay.
- Double decoration with libadwaita/GTK CSD clients: toolkit detection and
  the `ssd-frame:ssd` tag must be reliable; otherwise skip the frame.
- Effects and scanout: disable in fullscreen; test on Intel/AMD/NVIDIA.
- Multi-monitor, hotplug, fractional scale, RTL, high contrast.
- Teardown ordering: a window's workspace state disappears before
  `unmanaged`; avoid `Meta.Window` workspace getters in signal handlers,
  polls and layout.
- Licensing: Rounded Window Corners Native is GPL-3.0-or-later and this
  project is GPL-3.0; code reuse is compatible with attribution, or
  reimplement the documented algorithms.
- Shell 51+ only; an older Shell means no SSD chrome, never the nested
  frame.

## 15. Relationship to the current implementation

- `ssd-decoration-proxy` remains, but only as the decoration proxy: it rewrites the
  decoration negotiation, classifies each toplevel and applies the
  `ssd-frame:ssd` tag. It does not render.
- `ssd-frame` (the nested host) is the current interim backend and the
  development harness. It is frozen: no further latency work, and P4 deletes
  it together with its packaging and the router's nested route. The 8c
  host-subsurface numbers stay in [`latency.md`](latency.md) as the historical
  comparison.
- There is exactly one SSD backend at a time. During P0–P3 the nested route
  remains the shipped behaviour and the Shell frame is enabled on test
  sessions; the extension is never a per-client fallback for the nested host,
  and the nested host is never a fallback for a missing extension. At P4 the
  switch is one-way.
- CSD clients are unaffected in both phases.
- `docs/latency.md` documents the nested measurements; this document defines
  the Shell-frame target and its acceptance.
