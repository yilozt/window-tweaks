# Shell frame

Status: **P0-P4, P6, P7 and the automated part of P5 are implemented. The
remaining checks need real hardware: fullscreen scanout, a hardware
fractional-scale/RTL pass and a real monitor hotplug.**
The Shell frame is the only SSD backend: the client stays a normal Mutter
window and the Shell draws its chrome. If the extension is unavailable, the
proxy does not advertise server-side decorations and the client stays a normal
Mutter window with its own CSD. There is no fallback to another backend.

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

The earlier nested frame added a composition stage. Its content path could be
made fast for single-surface dmabuf clients (8c), but every non-direct path
still paid the GTK frame, and the nested compositor owned input, IME, popups,
DnD and menus.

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
  native + 2 ms, measured with `extension/script/latency-check.sh` on the
  same session.
- SSD chrome for every tagged toplevel: titlebar, app icon/title, window
  controls, border, shadow, per-corner rounded content, and the user's theme
  colours, control art and states.
- Decoration follows libadwaita and `~/.config/gtk-4.0/gtk.css` (radius,
  outline, box-shadow, headerbar, control size/spacing/opacity/images,
  light/dark, high contrast, accent, backdrop) and the system `button-layout`
  (which side the controls and the icon take).
- Frame updates never block content; when nothing changes the frame does no
  work.
- Fullscreen disables rounded/shadow effects so Mutter can scan out the
  client buffer directly.
- If the extension is unavailable, the proxy withholds server-side
  decorations before the client's first commit; the client keeps its own CSD.
  There is no fallback to a nested frame.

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
ssd-decoration-proxy              advertises xdg-decoration and KDE decoration,
  │                               forwards the stream to Mutter unchanged,
  │                               tags the toplevel ssd-frame:ssd
  ▼
Mutter                            normal Meta.Window, native content,
  │                               native input/IME/DnD
  ▼
Shell extension
  ├─ FrameTracker                 composition root: Meta.Window signals, tag,
  │                               settings/rules and feature dispatch
  ├─ Frame + modes/               window orchestration and chrome-mode geometry
  ├─ FrameView + Stylist          St actors, titlebar/controls, CSS subset
  ├─ WindowChrome + effects       analytic shadow/outline and rounded mask
  ├─ behavior/                    hover, drag, resize, colour sampling
  └─ features/                    style, launch, proxy, disable, list, CSD/mirrors
```

The client never connects to a nested display on this path. The proxy only
rewrites the decoration negotiation and tags the toplevel; it does not render.

## 4. Decoration proxy

An earlier overlay prototype already implemented the contract; P0 revived
it as `apps/ssd-decoration-proxy` (it used to be the overlay probe):

- Advertise `zxdg_decoration_manager_v1` and
  `org_kde_kwin_server_decoration_manager` with `default_mode=SERVER` (or the
  explicit policy) and forward the client's stream to Mutter unchanged.
- Tag each toplevel with `xdg_toplevel_tag_v1`:
  - `ssd-frame:ssd` — client requested or accepted server-side decoration;
  - `ssd-frame:csd` — client keeps client-side decoration, including
    Wine's Wayland driver which binds no decoration protocol but paints its
    own Win32 titlebar and border in the surface (`*.exe` app_id, origin
    geometry);
  - `ssd-frame:none` — no decoration protocol or frameless.
- Keep the existing classification rules: xdg-decoration `set_mode`, KDE
  `request_mode`, geometry-inset detection for KDE-only windows
  (a client that bound xdg-decoration and created no object is frameless;
  a Wine app_id arriving after geometry reopens a provisional origin
  inference and tags CSD), optional launch hint and learned per-app cache.
- Pass the original PID/app id through; the Shell reads
  `Meta.Window.get_tag()`, `get_wm_class()`, `get_gtk_application_id()`.

`SSD_DECORATION_POLICY=gtk-default|explicit` selects the KDE default mode and
the tagging rule; [`../apps/ssd-decoration-proxy/README.md`](../apps/ssd-decoration-proxy/README.md)
has the table. A toplevel has only one tag, so a client that uses
`xdg_toplevel_tag` itself can overwrite ours.

## 5. Shell extension components

Implemented layout under `extension/`:

```
extension.js                 enable/disable
prefs.js                     ExtensionPreferences entry for the settings window
lib/prefsWindow.js           the preferences window (Adw), testable without
                             the Shell prefs runtime
lib/sessionStatus.js         the readiness marker and published window list
                             read by the prefs status row and rule picker
lib/tracker.js               composition root: window table, tag/poll, layout,
                             settings/per-app rules, signal wiring, features
lib/features/feature.js      Feature lifecycle contract and TrackerContext
lib/features/styleWatcher.js libadwaita/gtk.css watching and style reload
lib/features/windowList.js   readiness marker and published window list
lib/features/launchRoute.js  Shell launch-display router feature
lib/features/windowFullscreen.js  window menu entry and panel guard for
                             fullscreen-to-window, SSD and CSD
lib/features/disableGuard.js disable confirmation feature
lib/features/proxySession.js bundled decoration-proxy session feature
lib/features/csdRounder.js   CSD rounding/chrome feature lifecycle
lib/features/workspaceAnimation.js  workspace-slide decoration mirror feature
lib/features/overviewMirror.js  overview preview mirror feature
lib/frame.js                 per-window orchestration: FrameView, active
                             ChromeMode, Stylist, controllers, fullscreen
                             constraint, dormant CSD frame, synchronous layout
lib/core/geometry.js         pure WindowState -> FrameDecision geometry
lib/core/mode.js             pure ChromeMode contract
lib/core/modeRegistry.js     static mode registry (unknown -> always)
lib/modes/always.js          reserved-strip titlebar mode
lib/modes/border.js          slim 16 px three-dot mode
lib/modes/sliding.js         hover sliding-bar mode
lib/modes/capsule.js         hover split-pill capsule mode
lib/modes/hoverTransparent.js  hover transparent overlay mode
lib/view/frameView.js        actor tree construction and stable handles
lib/view/stylist.js          theme/sampled-color state -> actor styles
lib/behavior/colorSampler.js content colour sampling timer and confirmation
lib/behavior/hoverController.js  hover poll and pointer dispatch
lib/behavior/dragController.js   titlebar drag, snap, menu and maximize
lib/behavior/resizeController.js edge strips and window resize grabs
lib/windowControl.js         one themed window control (states and images)
lib/decorations.js           button-layout → start/end sides and icon side
lib/windowChrome.js          analytic shadow/outline chrome actor
lib/csdRounder.js            rounded CSD window actors, toolkit/RWC aware
lib/cloneSource.js           transient composite clone source (content + layers)
lib/workspaceAnimation.js    temporary decoration groups in the workspace slide
lib/overviewMirror.js        composite clone source for overview previews
lib/toolkit.js               process-map toolkit probe (libadwaita/libhandy)
lib/decorationEffect.js      rounded-corner shader, snippet and shadow room
lib/sharpContentEffect.js    sharp content buffer at the shown density
lib/contentColors.js         chrome palette from the sampled content colour
lib/colourSample.js          pixbuf strip analysis (fixed colour vs mask)
lib/windowColors.js          window/top-strip pixbuf sampling through the Shell
lib/userStyle.js             GTK CSS value reader and decoration cascade
lib/cssSyntax.js             CSS rules, at-rules, declarations and media blocks
lib/cssSelector.js           selector parser, matcher and specificity
lib/adwaitaStyle.js          installed libadwaita radius, shadow and palette
lib/accent.js                desktop accent for the chrome
lib/launchRoute.js           route new Shell launches at the proxy socket
lib/disableGuard.js          disable confirmation intercept and dialog
lib/proxyProcess.js          bundled proxy supervisor and session socket
stylesheet.css               theme classes, shadow, backdrop, snap preview
schemas/                     extension GSettings schema
tools/adw-probe.js           print the installed libadwaita stylesheet
script/smoke-test.sh         private headless Shell; state and input checks
script/smoke-monitors.sh     two-monitor checks
script/smoke-scale.sh        live fractional-scale checks
script/smoke-hotplug.sh      monitor unplug and re-plug checks
script/smoke-rtl.sh          forced RTL titlebar check
script/set-monitor-layout.gjs  keep a subset of the test monitors
script/set-monitor-scale.gjs   apply DisplayConfig scales to the test monitors
script/check-colors.gjs      content-palette and strip-motion checks
script/check-style.gjs       libadwaita and gtk.css parser checks
script/check-prefs.gjs       preferences window checks
script/check-shot.gjs        stage screenshot pixel checks (corners, shading)
script/test-geometry.gjs     pure geometry decision checks
script/test-modes.gjs        pure mode contract and registry checks
script/latency-check.sh      native vs the proxy route
script/check-session.sh      live session: Shell, extension, marker, route
script/install.sh            user install/uninstall
test/run-test-shell.sh       private headless/devkit Shell for the tests
test/shell/                  input/screenshot test extension and hook
test/build-probe.sh          deterministic Wayland latency probe
test/client-probe.c          raw Wayland client used by the probe
test/latency-report.py       p50/p95/p99 from the JSONL traces
README.md                    behaviour, settings, limits, tests
```

`FrameTracker` is the composition root: it registers the mode classes (through
`core/modeRegistry.js`) and the features in `FEATURE_CLASSES`, forwards
settings/theme/poll/sync/window events through `TrackerContext`, and disables
features in reverse order. A new chrome mode is a new file under `lib/modes/`
plus one registry entry; a new non-mode responsibility is a new file under
`lib/features/` plus one entry in `FEATURE_CLASSES`. `Frame` owns only the
per-window assembly (view, active mode, stylist, controllers, constraint and
layout) and does not branch on mode names; the active mode supplies geometry,
titlebar arrangement and transitions, while `lib/behavior/` owns timers and
pointer/input state. `lib/core/` has no GI/Shell dependency so the geometry and
mode tests can run without a Shell.

The test shell observes live frames through one debug entry: frame actors carry
`actor._debug` (`frame`, `window`, `chrome`, `resizeLayer`,
`windowFullscreen`), `Frame.debugState()` returns the frame geometry and
partition snapshot, and chrome/clone-source actors carry `_debug`
(`windowChrome` or clone-group fields). No ad-hoc `actor._ssd*` test hook
fields remain. The style subset is still `userStyle.js` plus the shader's
corner SDF; the theme geometry lives in `core/geometry.js` and the active mode
files, not in the old frame-mode predicates.

Outside the window-menu and panel hooks documented for fullscreen-to-window,
the extension uses public Shell/Meta/St API, as the reference extensions do.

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

Model A is the target. It requires the `Frame` state machine:

- `position-changed` / `size-changed`: keep the client at frame origin +
  titlebar; ignore the feedback loop caused by our own move.
- Maximize/tile/snap: keep the client at the geometry Mutter chose and draw
  no titlebar over the content; never resize the client to make room (see the
  state policy below).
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
- **Maximized:** do not move the client and draw no titlebar, so the content
  fills the work area and nothing fights Mutter's maximize geometry.
- **Tiled / snapped:** keep the client rect exactly as Mutter or the snap
  placed it and draw no titlebar either, whether the split is left/right,
  top/bottom, a quarter or our own edge snap. The overlay state keeps the
  square frame chrome without painting a bar over the content. If a reserved
  strip is required later, the controller moves the client after Mutter
  settles and re-applies on `size-changed`, accepting a visible correction.

P1 implements this policy: a window with no room above it (maximized, tiled,
snapped or at the work-area top) switches the frame to its overlay state above
the client, but draws no titlebar in any tiled, snapped or maximized state.
The reserved strip stays below the client only for normal floating windows.

A manual drag shows a translucent preview near a monitor edge and, on release,
applies the left/right half, a quarter, or maximize for the top edge. The
target uses `move_resize_frame`, not Mutter's tile state, and the snapped
window draws no titlebar. The client is clamped so at least 120 px stay on the
monitor. A reserved window keeps its bar at the work-area top while it is
dragged up; moving a snapped window off the top edge restores the reserved
strip and its titlebar.

A top-edge resize stops when the reserved titlebar reaches the work-area top.
Mutter only knows the client rectangle, so an external constraint (the one
"fullscreen to window" uses) keeps the client `bar` pixels below the work area
for the duration of a north/north-west/north-east grab. Without it the client
is resized under the panel, the frame has no room above it, switches to the
overlay state and hides its titlebar over the content until the window is
moved down again. Dragging the whole window to the top edge still enters the
overlay state; only the resize is clamped.

`chrome-mode=border` reserves a slim 16 px titlebar strip above the client,
just like `always` but much shorter, and moves the client down by that strip.
The titlebar is always visible and carries only three centred drag dots: no
title, icon or window controls. It keeps the normal reserved-titlebar shadow,
outline and theme colours. The strip drags the window; right click opens the
window menu and double click maximizes, so the compact titlebar stays usable
with a mouse; Super+drag still works too.

`chrome-mode=sliding` reserves no strip and draws a compact outline and theme
shadow around the content. Its
titlebar stays hidden until the pointer reaches the top edge of the content:
the frame polls the pointer every 50 ms, re-inserts itself above the client
and slides the bar down over the top strip (a 140 ms ease-out), then retracts
it (120 ms) when the pointer leaves the bar. With the Shell's animations
disabled (the reduced-motion setting) the bar appears and retracts at once.
The frame clips its children to
the window allocation, so the part of the bar that is still above the window
is not painted; during the slide the strip is also masked to the titlebar's
top corner radii, so the partially revealed bar keeps rounded top corners
instead of square clipped corners. The revealed bar drags, maximizes and closes like the reserved
one; the window keeps its rect while the bar is out. Overview, minimize and
fullscreen close the bar.

`chrome-mode=capsule` draws the compact outline too but splits the floating
titlebar into two pills pinned to the left and right sides of the content
(mirrored in RTL), inset by 10 logical pixels from the outline. The title
pill carries the application icon and a two-line text stack with the title
above the application name; its label width is capped at 280 logical pixels
and both lines ellipsize. The controls pill carries the window controls. Both
pills follow the theme's window corner radius (or the user's corner-radius
adjustment), use fixed capsule padding independent of the theme titlebar
padding, and are sized to their own content: their width and height come from
the content plus capsule padding, independent of the theme's titlebar height,
and convert St's theme-scaled preferred widths back to logical pixels before
adding padding and spacing and scaling the result by the St theme scale
again. They
are hidden until the pointer reaches the window's top edge or either pill;
they fade in (120 ms) and fade out once the pointer leaves both, or appear at
once when the Shell's animations are disabled. The frame actor sits above the
client in this mode so the pills stay clickable, while its outline stays a
1 px border and the content keeps the exact rect Mutter gave it. A maximized,
tiled or snapped window keeps the compact outline but draws no hover pills.

`chrome-mode=hover-transparent` reserves no strip: the frame follows the full
client rect with the normal rounded window outline and shadow, and the
titlebar is a transparent full-width overlay at the top of the content. It is
hidden until the pointer reaches the window's top edge or the bar, then fades
in over the content and hides again when the pointer leaves; the bar drags
and carries the window controls. Fullscreen to Window uses the same overlay
geometry and transparent bar for both SSD and CSD windows.

`auto-colors` tints the titlebar with the colour of the window's top edge.
The reader paints the window actor to an offscreen pixbuf (the same call the
Shell's screenshot UI uses) and reads only the first six window pixels,
scaled to 16x4. At fractional monitor scales Clutter paints the actor at
ceil(size * resource scale) and can leave a transparent or antialiased
padding column/row on the edge (more so after a move or resize changes the
subpixel offset). The sampler therefore crops non-opaque borders, works
on the opaque column span, ignores leading/trailing transition columns and
tolerates half-opaque rows per column before reducing the visible strip. Before
the 16x4 reduction a column pass also looks for a flat sidebar + divider +
content layout: each column's median colour must be vertically flat
(ignoring a horizontal hairline or text row), and after ignoring 1–3 px edge
artifacts the strip must consist of two flat colour bands or three with a
divider band between them. A 1 px separator inside one flat side (an editor's
activity bar and active tab sharing a colour) folds that same-colour band into
the side, so only the real transition stays a divider and never stretches
across the titlebar. No sidebar or
content width ratio is assumed: the band count decides, whether the sidebar
is 10 %, 50 % or wider than the content. That layout is a fixed colour even
when the two columns are close dark shades; the sampler keeps the reserved
strip, paints the titlebar in the same physical left/right bands (so an RTL
right-hand sidebar works too) and draws the inherited divider through the
titlebar with the sampled divider colour and width. While sampling, the
window border is computed from the sampled colour as well: the rim outline
keeps the theme's width with the theme outline shift applied to the sampled
bar, the hard zero-blur border-ring shadow layers are recoloured with that
border colour (keeping their widths and alpha), and blurred drop shadows keep
the theme colours. High contrast still keeps its own palette. Pixels within 12 levels per channel
join one colour cluster.
Shades within 32 levels per channel join one colour family, so a Solarized
window's teal titlebar, active tab, sidebar and editor background are one
background rather than eight competing colours. The strip is a fixed colour
when it is opaque and looks like a horizontal band: one family covers at
least 40 % of the pixels, at most four families have a meaningful share, the
family changes along x in at most five columns (the second-calmest row), and
the strip is not a near 50/50 split of two different families. The leading
exact shade is the bar colour, so a busy titlebar with a 44 % background and
a family of close UI shades both pick one main colour, while a photo with a
dominant sky still keeps a mask because its clouds are a different family and
change the colour along x, and a 50/50 split has no leader. The bar then
takes that exact colour and
keeps the reserved strip, so an app's own header is never covered. A photo,
a video or a translucent window with no opaque colour keeps the reserved
strip and the theme titlebar; sampling never changes the window geometry. A
single sample that disagrees with the accepted look is held until the next
sample agrees, so a menu, a blink or a frame caught mid-repaint cannot make
the colour jump. A single frame cannot tell a fixed band from a video whose
top edge is a dark scene, so consecutive samples also compare their cells:
when at least a fifth of the 16x4 cells moved by more than 12 levels per
channel, the strip is a moving picture and keeps the theme titlebar. A
titlebar that repaints a label or a spinner changes only a few cells; the
same two-sample confirmation keeps a one-off animation from moving the bar.
A sample that only sits near the edges of the structural rule (40 % family
coverage, four families, five changes along x) does not even vote: the
accepted look stays put and only its colour is refreshed, so a tab bar whose
cluster shares move by a fraction between samples cannot oscillate. Either
way no headerbar separator is drawn. The sample repeats while the window is
visible: every 800 ms while it has focus and every 2.4 s otherwise, and a
coalesced damage-driven sample runs about 50 ms after a burst of surface
damage settles. A fixed-strip look that has only changed colour (a headerbar
or tab recolour) is applied in that sample immediately, without waiting for
the periodic fallback; a change between fixed and moving looks still keeps
the two-sample confirmation. A continuously repainting window (a playing
video) keeps the periodic cadence instead of being sampled after every frame.
`paint_to_content()` forces a client repaint; the cadence is the compromise
between following the content and not sampling every frame.
The preferences window's Refresh button increases the `resample-colors` token,
which samples every open window again at once. The strip luminance picks the
text colour (white on dark, dark on light). The rim keeps the theme's
outline/background shift, applied to the sampled bar, so its contrast still
follows the theme; geometry, spacing and control art also stay the theme's.
The transparent overlay is an explicit chrome mode (`hover-transparent`), not
an automatic response to a picture.

## 7. Stacking

The frame is an St actor, not a window:

- insert it in `global.window_group` directly below the client's
  `Meta.WindowActor` (`set_child_below_sibling`);
- re-insert on `restacked`, window creation/destruction, workspace and
  overview changes;
- if another window covers the client, it also covers the frame because the
  frame sits immediately below the client;
- each window has one non-reactive `ssd-frame-chrome` actor directly above
  its frame/client (and below any higher window). It paints every libadwaita
  shadow layer and the inner outline analytically in one shader pass, emitting
  only strips around the shadow reach and outline band so the content is never
  shaded. It follows the decorated rect and the same stacking rules;
- the frame has no window identity: no alt-tab, overview or focus entry;
- hide it in overview/fullscreen/minimized/off-workspace states. The frame
  and chrome also follow the client actor's `notify::visible` in the same
  turn and `active-workspace-changed` syncs and restacks every frame
  immediately, so the original actors never leave a ghost frame when the
  slide hides their client;
- the workspace slide only clones each `Meta.WindowActor`, so
  `lib/workspaceAnimation.js` watches `Main.uiGroup` for the Shell's
  `workspace-animation` groups (keyboard, swipe and overview switches alike).
  For every cloned window whose actor has decoration, it builds one temporary
  decoration-only `lib/cloneSource.js` group with the frame/titlebar, border
  and chrome shadow/outline clones (and the CSD chrome actor for CSD windows),
  adds one clone of that group beside the window clone with the same offset,
  binds its visibility to the window clone and re-applies the order when
  `restacked` re-sorts the clones. The group is created when the switch
  animation starts and destroyed when the Shell tears the animation group
  down at switch end. The titlebar, border and shadow therefore move with the
  window through the whole slide; decoration clones follow the source actor's
  `x`/`y`, so a focus or shadow-pad change during the slide does not shift the
  chrome against the window;
- the overview previews and workspace thumbnails also draw through a
  `Clutter.Clone` of the window actor, so the frame exposes a composite clone
  source built by `lib/cloneSource.js`: a zero-opacity, mapped group in
  `uiGroup` holding a clone of the client content plus clones of every
  decoration layer — the SSD titlebar/frame (which carries the titlebar,
  controls and border) and the chrome actor (shadow and outline), or a CSD
  window's own content titlebar plus its CSD chrome actor for the rounded
  shadow and outline — in the client actor's local coordinates and fixed to
  the content size. The overview therefore keeps its original preview
  allocation while the titlebar, border and shadow extend outside it and
  scale with the preview. `lib/overviewMirror.js` replaces each overview
  preview clone's source with that group on `showing`/`shown` and while the
  overview is open; the composite group is created only for the overview
  session and destroyed when the preview clones are destroyed on leaving the
  overview (or when the extension is disabled), restoring the plain client
  actor source first; fullscreen windows without a frame keep the plain
  clone;
- in overlay mode (tiled windows and windows at the work-area top) insert it
  directly above the client actor instead, so its strip paints over the
  content and stays clickable.

The reserved titlebar extends one stage pixel below its reserved strip and
sits above the client actor, so its own background covers the top pixel of the
client content. In the normal shape that is the sampled bar colour when
sampling is on and the theme headerbar background when it is off; there is no
separate overlap actor. The theme headerbar separator stays aligned with the
theme as a 1 px logical `border-bottom` line at the bottom of the extended
bar. The extension is disabled in overlay and compact shapes, where the frame
already sits over the content or reserves no strip.

The frame and its chrome actor are positioned with a
`Clutter.BindConstraint` to the client `Meta.WindowActor`, with the decorated
origin (titlebar height, compact outline, shadow pads) as the offset. A constraint is
resolved in the same allocation pass as the actor it follows, so when the
compositor moves a dragged window the chrome paints with the content instead
of one frame behind it: the `Meta.Window` rectangle can lead or trail the
actor's allocation for a frame, and a Chrome positioned from that rectangle
alone would show a visible tear. A fixed position is still set for
`get_x()`/`get_transformed_position()` while a relayout is pending; the
constraint replaces it when the actor is allocated.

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

Implemented for the SSD frame:

- content corners: `lib/sharpContentEffect.js` is a `Clutter.Effect` on the
  client actor that draws the per-corner rounded-rect SDF through a buffer at
  the density the window is shown at, so a fractional scale does not resample
  the content through Clutter's `ceil(resource scale)` offscreen buffer; the
  top corners stay square (the titlebar sits above them) and the bottom corners
  follow the resolved radius, antialiased at the buffer's density; radii,
  offsets and sizes are actor pixels (logical), and the shader maps its own
  buffer (`fboMap`) exactly to the frame rect; sliding and capsule compact
  modes have no fixed titlebar, so all four corners are rounded;
- shadow and outline: one non-reactive `WindowChrome` actor per window with a
  non-offscreen `Clutter.Effect` (`lib/windowChrome.js`). Its Cogl fragment
  snippet evaluates every libadwaita `box-shadow` layer with GTK's
  `erfRange`/`blurCorner` approximation and paints the inner theme outline in
  the same pass. The actor is larger than the decorated rect by the per-side
  shadow reach and submits only four non-overlapping ring strips (top, bottom,
  left, right) with a 1x1 white texture, so no window interior pixel is
  shaded. St's one-layer `box-shadow` limit no longer needs one actor per
  layer, and there are no shadow textures or offscreen buffers. Focused,
  backdrop, high-contrast and dialog variants come from the stylesheet; fully
  transparent layers are dropped and up to eight layers fit the uniform slots.
  Tiled/edge-aligned windows use a flat edge without shadow; compact modes
  draw the whole compact outline and the theme shadow ring; without a
  readable libadwaita style and a user
  shadow the frame falls back to two layers;
- window outline: the installed libadwaita `window.csd` outline (1 px, raised
  to 30 % white in high contrast) is an inner band of the same chrome shader,
  landing inside the window edge over the titlebar/content exactly where GTK
  draws it. The theme's `box-shadow` layers stay outside the frame: a theme
  that closes its shadow with a hard 1 px ring (Tahoe uses
  `@headerbar_darker_shade_color` at 90 %) keeps both the light outline and
  the dark ring outside it. The compact stroke composites a translucent
  outline over the theme background (or the sampled titlebar colour with
  `auto-colors`) instead of letting it land on the desktop. Geometry, spacing
  and control art also stay the theme's;
- square states: a maximized, fullscreen or natively tiled window drops every
  frame radius, like libadwaita's `window.csd.maximized` and `.tiled-*`
  (its content effect is off too; Mutter reports edge tiling through the
  half-maximized flags). A half-tiled window keeps Mutter's rect and gets the
  overlay state even when the tile is not at the work-area top; the reserve
  path treats it as square and never moves it. A left/right or top/bottom
  half-tiled window, a maximized window and our own snapped window draw no
  titlebar (including the sliding bar and hover pills). A titlebar that sits at the
  work-area
  top is flush with the panel edge; a window the frame snapped to the work-area
  bottom keeps square bottom corners even though Mutter has no tile state for
  it; a capsule pill stays round, and the sliding bar keeps its rounded
  corners over the content;
- titlebar: the bar takes its background, foreground and backdrop from the
  merged theme. A transparent `headerbar` (as a user gtk.css often sets for
  its top-level headerbar) resolves against the window background. The bar's
  top corners use the window radius the content shader clips with, never the
  theme's inner headerbar radius, so the top edge and the clipped bottom
  corners match. Its left and right padding also add the theme's `window`
  padding to the headerbar and content insets, and the icon side mirrors the
  opposite controls box's padding, margin and outer control margin, so the
  icon and controls keep the same inset from the window edge; the top and
  bottom are the headerbar's own and are not counted twice. The
  backdrop uses `headerbar_backdrop_color`, fades the title and icon by the
  theme's content opacity (50 % by default), and each control applies its own
  `:backdrop` state and opacity;
- titlebar states: the separator is the theme's headerbar `border-bottom` or
  `inset` shadow colour, drawn 1 px logical at the bar bottom; a sampled bar
  draws none. `button-layout` from
  `org.gnome.desktop.wm.preferences` splits the bar into start and end sides;
  each side keeps its token order, and `icon`/`appmenu` place the application
  icon, so the two orders are icon/title/controls and controls/title/icon. A
  control the window cannot use is dropped; a missing icon token puts the icon
  opposite the controls. The controls are themed widgets: the reader follows
  `windowcontrols` with CSS specificity, and keeps each
  control's normal/hover/active/backdrop/maximized state: size, padding,
  margins, radius, background, border, one box-shadow, colour, opacity,
  `-gtk-icon-source`, and `-gtk-scaled()` background images (the 2x asset on a
  scaled monitor). GTK4 builds a control as `button.image-button.<control>`
  and never adds the GTK3 `titlebutton` class, so a theme's old
  `button.titlebutton` block is not painted on a GTK4 window; St has no
  percentage lengths, so a `border-radius: 100%` circle becomes the full pill
  it can draw instead of a square background;
  that radius is applied to the glyph image too, so the circle behind a
  control stays round on hover and press. St's box layout also cannot take a
  negative margin: a theme pads a hovered control and pulls the layout back
  with one (`padding: 2px; margin: -2px 0`), so the reader keeps the padding
  but drops the margin and centres each control, which grows the circle
  without stretching the cluster. A
  theme that ships traffic-light PNGs and one that draws coloured circles both
  come through unchanged; high contrast keeps its own accessible ring and
  border;
- resize: eight invisible handles above the decorated rect cover the edges
  and corners, carry the matching `nw`/`n`/`ne`/`w`/`e`/`sw`/`s`/`se` cursors
  and start Mutter's resize grab, including the top edge of the titlebar;
- `lib/userStyle.js` is the decoration cascade. `lib/cssSyntax.js` parses the
  stylesheet structure (comments, strings, qualified rules, declarations,
  `@media`/`@supports`/`@define-color`/`@import`), and `lib/cssSelector.js`
  parses and matches real selectors against the virtual GTK tree
  (`window > headerbar > windowhandle > box > windowcontrols > button >
  image`, plus the title label). The cascade applies origin, `!important`,
  specificity and source order, expands `padding`/`margin`/`border`/
  `outline`/`border-radius`/`background`/`font` shorthands, inherits custom
  properties and resolves `var()`, `@define-color`, named colours, GTK's
  `rgb(r g b / a)`, `hsl()`, `mix()`, `alpha()`, `shade()`,
  `lighter()`/`darker()` and `color-mix(in srgb, ...)`. Every colour
  expression in a `box-shadow` layer is resolved, not just the first: a value
  left partly unresolved is either handed back whole or not at all, so St
  never receives an unknown colour token it would paint opaque black. It
  follows the `@import` chain (watching every file) and selects the light,
  dark or high-contrast media block from the Shell's scheme. A user normal
  value wins
  over libadwaita's, an important value wins over a normal one, and inside one
  origin specificity and order decide. A relative colour expression such as
  `oklab(from ...)` is left unresolved rather than guessed; a `:has()` or
  pseudo-element selector does not match the virtual tree;
- `lib/adwaitaStyle.js` runs `tools/adw-probe.js` at enable to read the
  installed libadwaita stylesheet. Its full CSS becomes the base layer for the
  same reader (and stays cached per scheme), so the default radius, shadows,
  headerbar palette, control geometry and image states come from the installed
  libadwaita version rather than a hard-coded copy; the curated probe values
  still supply the high-contrast and message-dialog shadows. The probe names
  the library it dumped, and the tracker watches that file and its directory:
  an upgraded or replaced libadwaita sheet is re-probed and every open frame is
  laid out again. An explicit user gtk.css value wins, then an explicitly set
  `corner-radius`, then libadwaita, then the schema default;
- `lib/windowColors.js` paints the client actor to an offscreen content and
  composites the window's first six pixels to a pixbuf (the Shell's own
  window screenshot path). `lib/colourSample.js` clusters it to 16x4 and
  merges close shades into colour families (32 levels per channel). An opaque
  strip with one family at 40 % or more, at most four meaningful families, at
  most five family changes along x in the second-calmest row and no near
  50/50 split means a fixed colour, and the leading exact shade is the bar
  colour; many families, a busy x axis, only low shares or a split mean a
  transparent mask. A flat two-colour or sidebar/divider/content column
  layout is a fixed partition regardless of its widths and is handled by the
  partition pass before this colour-family rule. Consecutive samples also compare their 16x4 cells, so a
  video whose top edge is one dark band in a frame is still a moving picture
  and floats. A different sample is confirmed by the next one, and a
  sample near the structural thresholds does not vote, before the geometry
  changes. The sample repeats while
  the window is visible (800 ms focused, 2.4 s otherwise), on focus, on
  `resample-colors`, and about 50 ms after the window actor reports surface
  damage, so top-edge colour changes refresh in real time. `lib/contentColors.js` turns the strip colour into
  the titlebar background, foreground and border, and picks white or dark text
  by sRGB luminance;
- sampled geometry: a fixed top edge keeps the reserved strip and only tints
  the bar; a photo, a video or a translucent top keeps the reserved strip and
  the theme titlebar, so sampling never changes the window geometry. A video
  with a dark, uniform top band is recognized because its cells move between
  samples, not because one frame has many colours. The sample reads the first
  six window pixels (the texture's resource scale converts them), so the
  decision is made on the exact edge and not on a header or toolbar further
  down. A half-tiled window still hides its titlebar, its reserved flag
  survives the tile so un-tiling does not reserve a second strip, and leaving
  maximize/fullscreen restores the reserved strip. A separator is not drawn;
- the content effect is disabled in fullscreen and for maximized windows
  (square corners, no effect), so fullscreen keeps the scanout path;
- CSD rounding: `lib/csdRounder.js` watches untagged client-side decorated
  windows and attaches the same rounded-rectangle shader to their window
  actor. The shader maps Clutter's offscreen framebuffer to actor coordinates
  and receives the frame rect inside it, so the mask sits exactly on the
  visible window instead of a few pixels short of its edge; radii are actor
  pixels (logical), and the resource scale only antialiases them. The app's
  square CSD shadow is dropped from the buffer and the shader draws the theme's
  rounded box-shadow instead, so a square corner cannot leave a dark block or
  a strip of content outside the cut. Maximized, tiled and fullscreen windows
  stay square; a bare undecorated surface (no client shadow) stays square.
  `lib/toolkit.js` reads `/proc/<pid>/maps`; libadwaita and libhandy already
  round their own windows and are skipped. While Rounded Window Corners is
  enabled, the tracker suspends itself (the two shaders would clip the same
  actor) and follows that extension's state through the Shell extension
  service. The `round-csd-windows` setting and its preferences switch control
  the feature.

Open: accent-coloured widget states and fractional-scale verification on real
hardware. The parser and cascade cover the decoration subtree, not a GTK
renderer: headerbar background images and gradients are not painted (the
background colour is), the window's own `padding` is the client's content
inset and is not applied to the frame geometry, a negative `windowcontrols`
margin is ignored because St's box layout becomes unstable with it, and a
relative colour expression such as `oklab(from ...)` stays unresolved. An
unknown pseudo-class or a pseudo-element does not match; `:has()`, arbitrary
app-specific widget paths and `@supports` features outside the decoration
subset are not evaluated. The CSD shader no longer keeps the app's own CSD
shadow: the mask effect is clipped to the visible frame rect (the app's
square shadow margin is dropped from the paint volume and buffer) and a
matching chrome actor above the window draws the theme's rounded box-shadow
and inner outline in the same single-pass shader. When Rounded Window Corners
is enabled it owns CSD rounding, including that shadow; disabling it hands CSD
rounding to this extension. A sandboxed app whose
process map cannot be read and which draws a CSD shadow is rounded unless its
toolkit is known. The content effect renders through its own buffer at the
density the window is shown at (`lib/sharpContentEffect.js`), because Clutter's
offscreen effect would allocate a `ceil(resource scale)` buffer and resample
the window at 1.25 or 1.6667 (mutter#2214, gnome-shell#7903). This is the same
sharp path as Rounded Window Corners' `sharp-windows` setting (off by default
there); measured text sharpness is the same as with the effect off at both
1.25 and 1.6667.

A full GTK renderer is unnecessary: the structure parser, the selector tree
and the decoration cascade already cover what the chrome consumes, while St
owns the actual painting. GTK CSS is not browser CSS, and the value layer only
needs the colour, length, shadow and image grammar themes use.

## 9. Input and window controls

- The client content keeps native input; the frame only claims the titlebar
  and border. Normal toplevels, dialogs and modal dialogs are tracked.
- Titlebar drag → a stage grab plus `move_frame` by pointer delta (a Mutter
  move grab anchors the pointer inside the client frame, which is below the
  titlebar; P0 found the content jumps on the first motion).
- Double-click titlebar → maximize/restore; buttons → close/minimize/maximize,
  with Minimize/Maximize/Restore/Close accessible names. A dialog or transient
  child carries only the
  close control (GTK and libadwaita draw dialogs without minimize/maximize),
  and `Meta.Window.can_minimize()`/`can_maximize()` hide a control the
  compositor would refuse.
- Right-click titlebar → the Shell's window menu at the pointer. The frame
  emits the window manager's `show-window-menu` signal with a zero-sized
  `Mtk.Rectangle` at the event coordinates, the same anchor Mutter passes for
  a client's `xdg_toplevel.show_window_menu` or `_GTK_SHOW_WINDOW_MENU`, so
  the Shell's `WindowMenuManager` owns the popup, its grab and its items
  (screenshot, hide, maximize/restore, move, resize, above, stick, workspaces,
  monitors, close). A right press over a control still opens the menu,
  as a GTK headerbar does; the control only reacts to the primary button.
- Fullscreen to Window (window menu, after maximize/restore) pins a fullscreen
  toplevel to the window instead of the monitor. The client keeps the
  fullscreen state, so its fullscreen video or page fills the window rect;
  the frame keeps its rounded corners, and a transparent full-width titlebar
  overlays the content on top-edge hover so the window can still be dragged
  by the bar and resized by the edge strips, while the top panel stays
  visible while the only fullscreen window on the monitor is in this mode.
  The frame registers a `Meta.ExternalConstraint`: Mutter's fullscreen
  constraint runs first and sets the monitor rect, then the external
  constraint (the highest priority) replaces it with the remembered normal
  rect, clamped to the work area. Dragging updates that rect before the move,
  a manual resize replaces Mutter's grab while the client is fullscreen, and
  the last normal rect is captured on every layout so a fullscreen entered
  from a maximized window still gets a window-sized rect. Turning the entry
  on or off while the client is already fullscreen shrinks or expands it at
  once; leaving fullscreen restores the window where the user left it.
  `lib/features/windowFullscreen.js` splices the entry into the Shell's window menu
  (the build step sees the `Meta.Window`) and keeps the panel visible when
  Mutter marks the monitor in-fullscreen only for one of these windows.
  CSD windows use the entry too. Their first menu open gives them a dormant
  mode frame (no actor, no effect, no geometry), and turning the mode on
  activates the transparent hover titlebar for dragging and the window
  controls, plus the eight edge strips. The frame draws no border, no shadow
  and no content effect there; the existing CSD rounding shader keeps the
  corners and the theme shadow, and it is allowed to stay on in fullscreen
  while the mode is active (a fullscreen CSD window normally has square
  corners). The dormant frame is destroyed when the window closes, loses its
  `ssd-frame:csd` tag or a rule drops the chrome.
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

Measure with `extension/script/latency-check.sh` (private headless Shell,
same probe twice):

- native Wayland (probe)
- Shell frame (same probe through the decoration proxy)

Measured on the current build (`extension/script/latency-check.sh`, 180
frames, Shell 51.2, private headless 1280x800, decorated probe tagged
`ssd-frame:ssd`):

| route | p50 | p95 | p99 |
| --- | --- | --- | --- |
| native Wayland | 16.62 ms | 16.70 ms | 17.93 ms |
| Shell frame via proxy | 16.59 ms | 16.76 ms | 17.14 ms |

The numbers move by a few tenths between runs; the acceptance budget below is
the check that matters.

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
  client that cannot stays an undecorated normal window. No other backend is
  started and the session does not silently drop to a slower path.
- Disabling while SSD clients are open: the proxy is the Wayland display of
  those clients, so stopping it closes them. The extension intercepts a
  manual disable through a guard on the Shell extension settings (Shell
  applies the setting on an idle callback, so the change can be reverted
  synchronously): it restores the enabled state and shows a modal dialog
  showing the managed applications in a scrollable list with each app's icon,
  window title and executable path. The dialog asks
  the user to save work first and offers Cancel, Close and Disable, and
  Reopen and Disable. Cancel keeps the extension and proxy untouched. The two
  confirm choices hand a pending stop to the tracker, which sends SIGTERM to
  the proxy so every connected SSD client is closed and the socket is removed
  for a clean lifecycle; Reopen additionally waits for the disable, restores
  the Shell display, and launches each desktop application through its
  desktop entry so it reconnects to Mutter directly as a CSD client.
  Window-backed processes with no desktop entry are close-only. With no
  managed SSD windows the disable proceeds directly and stops the proxy.
  A disable that bypasses the settings guard (Shell shutdown, session-mode
  change, another extension's rebase) only detaches: the proxy stays
  supervised, open clients remain mapped without chrome, new launches get CSD
  from the restored Shell display or the proxy's readiness check, and
  re-enabling reuses the running proxy and re-decorates surviving windows.
  Switching an already realized GTK window back to CSD in place remains
  impossible: GTK decides CSD once at realization.
- Readiness is checked when each client connects: the extension writes
  `$XDG_RUNTIME_DIR/ssd-frame-shell-ready` and refreshes it every 30 s; the
  proxy withholds both decoration globals (and the tag manager) when the file
  is missing or older than 90 s. Next to it the extension writes
  `ssd-frame-windows.json`, the open windows for the preferences rule picker,
  with the same refresh and removed on disable. A proxy started before the
  extension logs
  `shell_ready=false`; a client that connects after the extension is enabled
  is still decorated, and an existing connection is never migrated. The smoke
  test covers the late-enable case.
- CSD: no tag/frame; normal Mutter window.
- Disabling the extension releases every reserved titlebar strip before it
  destroys the frames and drops its per-window signal handlers; re-enabling
  decorates the open windows again once, without the client drifting down by
  another strip.
- X11/Xwayland: out of scope for the first version; tag via X11 decoration
  hints only if needed later.
- Shell major upgrades: pin the extension to `shell-version`; the public
  `Meta.WindowActor`, St and settings APIs used by the reference are the
  supported surface. An unsupported Shell means no SSD chrome, not a nested
  fallback.
- Settings: the Shell extension has its own schema
  (`org.gnome.shell.extensions.window-tweaks`): `chrome-mode`
  (`always`|`border`|`sliding`|`capsule`|`hover-transparent`), `titlebar-height`,
  `corner-radius`, `show-title`, `auto-colors`,
  `resample-colors` and a JSON `app-rules` list
  matched against wm_class/instance/application ids, where an entry can drop
  the chrome (`"chrome": "none"`), give the application its own mode
  (`"chrome": "border"`; `"full"` follows the global mode) or keep the theme
  colours for that app (`"colors": false`). The schema keys are
  edited in the extension's preferences window (`prefs.js` → `lib/prefsWindow.js`):
  a status row that reads the readiness marker, a short mode picker with a
  live drawing of the selected chrome that follows the mode, the titlebar
  height, the radius and the light/dark choice, spin rows for the height and
  the radius, switches for the title and colour sampling, a
  refresh action that increases `resample-colors`, a reset that drops the
  radius override so libadwaita applies, and an add/remove rule editor that
  writes the JSON list, including a per-rule Sampled/Theme colour choice. The
  window also warns when Rounded Window Corners is loaded, because both
  extensions would add corners and a shadow to the same windows. The rule
  editor also
  expands a picker of the applications that are open now: the Shell publishes
  them as `ssd-frame-windows.json` next to the readiness marker, so a rule
  starts from a real window instead of a class name the user has to look up.

## 12. Milestones

- **P0 — proxy + tag + static frame. Done.** The decoration proxy and the
  tag round-trip through Mutter work; the frame actor sits directly below the
  client actor, paints, takes input, reserves the titlebar strip, drags by
  pointer delta, maximizes on double-click, and closes from its button. The
  headless smoke test includes a run without the extension where the proxy
  withholds SSD.
- **P1 — geometry.** Done: maximized, tiled and snapped windows keep the
  content rect and draw no titlebar; a window with no room above it switches
  the frame to the overlay state without painting a bar over the content; the
  client actor's visibility replaces
  the teardown-unsafe `showing_on_its_workspace()`. Edge snapping with a
  preview and all edge/corner resizes (including the top edge through the
  titlebar's outer strip) are done. Open: the remaining move/resize edge cases and
  real-session multi-monitor coverage. A monitor unplugged or re-plugged on
  the headless two-monitor shell no longer reaches Mutter's scale and
  work-area getters with the window's stale monitor number, and the frame
  follows the window onto the remaining monitor and back without a Mutter
  assertion. A titlebar drag that crosses a scale boundary keeps its grab
  point on the bar: the strip move updates the drag baseline, and a reentrant
  position-changed from the strip move is folded into one more layout pass.
- **P2 — visuals. Done, with limits.** Rounded bottom corners, the
  libadwaita radius and three-layer window shadow (focused and backdrop,
  with gtk.css radius and per-corner radius overrides), outline,
  light/dark/high-contrast, focused/backdrop titlebar, the libadwaita
  headerbar separator and window-control circles, and
  effect-off in fullscreen/maximized are in. The titlebar, reserved strip,
  resize edges and snap threshold follow the monitor scale, including a move
  between monitors at 1, 1.25 and 1.6667. Open: the remaining libadwaita CSS
  (accent states and the parser beyond the window.csd/headerbar rules) and
  real-hardware fractional-scale verification.
- **P3 — controls. Done.** Titlebar buttons, drag/double-click, all edge
  resizes, settings (`titlebar-height`, `corner-radius`,
  `show-title`, `auto-colors`, `app-rules`) with live updates, a per-app skip
  rule and a per-app chrome mode, dialog/modal toplevels, and the extension's
  preferences window (Adw pages for the chrome keys and an add/remove per-app
  rule editor).
- **P4 — latency + session route. Done.** The package and session integration
  is complete. The latency check meets p50 ≤ native + 1 ms and p95 ≤ native
  + 2 ms with the decorated probe. The distribution recipes build only the
  proxy and stage the Shell frame session route. The proxy has a listening
  session mode and the extension owns its process: on enable it captures
  Mutter's display, spawns the bundled `bin/ssd-decoration-proxy` with
  `--listen wayland-ssd --exit-with-parent` and `SSD_DECORATION_UPSTREAM`,
  watches and restarts it with bounded backoff, and shows a confirmation
  dialog listing the managed apps before a manual disable; confirming stops
  the proxy cleanly and closes the SSD clients, with an option to reopen
  desktop apps as CSD clients, while a bypassing disable leaves the proxy
  running for the Shell session. No systemd unit, preset or login autostart
  entry is installed. The extension
  has a `route-launches` setting (default on): while the proxy answers
  `--check --display wayland-ssd`, it sets `WAYLAND_DISPLAY` in the Shell
  process so new application launches get SSD chrome; it restores the
  previous display when the proxy stops or the setting is turned off, and
  D-Bus activated services stay on Mutter. The extension installer stages
  the extension with its bundled proxy, schema and docs below a prefix and
  never touches the caller's home; `check-install.sh` covers the user and
  `--system` layouts.
- **P5 — tests. Mostly done.** Headless Shell smoke test (696 checks, including
  a dialog child in a CSD app, a modal dialog whose titlebar carries only the
  close control while a normal window keeps all three, the libadwaita and
  theme-derived sampled rims, a proxy started before the extension, a
  high-contrast toggle, minimize and workspace switching, including the slide
  animation carrying an aligned frame, chrome and outline with each window
  clone and the overview previews drawing the aligned frame, chrome and
  shadow through the transient composite clone source, created on entering
  the overview and destroyed on exit, the titlebar extending over the content, an
  extension
  disable that releases the strip and a re-enable without drift, the session
  bundled extension-owner proxy, the isolated installer layout, the proxy connectivity check, launch
  routing through the Shell environment and its restore, colour sampling of a
  live window and its per-app opt-out, the leading-colour cluster and the
  two-sample confirmation, the titlebar radius matching the window radius,
  the window side padding, the glyph circle and the eight resize cursors, the
  damage-driven real-time colour refresh, the colour derivation and
  libadwaita style parsing checks, the headerbar shade and control contrast
  of a decorated window and its high-contrast fallback, a drag
  out of the top-edge overlay and back, a chrome release that leaves a tiled
  overlay window in place, the compact 16 px titlebar strip's centred drag
  dots and its drag, the split hover capsule's title and control pills, and the
  preferences window driven row by row with
  all five chrome previews rendered offscreen),
  Qt client,
  two-monitor test,
  fractional-scale test, monitor unplug/re-plug test, fullscreen/overview
  state checks, latency check,
  plus separate fractional-scale and RTL scripts.
  A live-session check (`check-session.sh`) covers the installed extension,
  the readiness marker, the published window list and the proxy route; the
  remaining real-session items are visual hardware checks (scanout,
  fractional scale, RTL and hotplug).
- **P6 — chrome modes and window colours. Done.** `chrome-mode`
  selects `always` (the reserved titlebar), `border` (a slim 16 px reserved
  titlebar strip, always visible, showing only three centred drag dots and no
  title, icon or controls), `sliding` (a compact outline and shadow with no
  reserved strip, with a titlebar that slides
  out over the content when the pointer reaches the top edge and retracts when
  it leaves), `capsule` (the same compact outline and shadow with no reserved
  strip, with two floating pills that carry the icon and title over the
  application name and the window
  controls, revealed on hover) or
  `hover-transparent` (a transparent full-width titlebar over the full client
  rect, revealed on top-edge hover). An app rule can select one of those
  modes for that application alone. The preferences window has the mode row,
  and the smoke test switches all five ways, checks the strip, the
  re-reservation, the sliding, capsule and transparent open/close. The
  fullscreen-to-window mode uses the same transparent overlay bar.
  `auto-colors` samples the
  window content once and tints the titlebar and rim from it,
  picking the dark or light chrome by luminance; the preferences window has
  the switch and the smoke test checks the sampled RGB, the dark choice, a
  refresh of the sample and the restore. A per-app rule can set
  `"colors": false` to keep the theme colours for that application, and a
  colour refresh leaves it alone; the preferences rule editor has the choice
  and the smoke test covers the opt-out and its removal.
- **P7 — chrome polish. Done.** The installed libadwaita window outline is
  parsed and drawn as the frame rim in every mode, with its high-contrast
  colour. The
  libadwaita `box-shadow` layers and the outline are evaluated in one chrome
  actor's analytic shader pass, so the three-layer window shadow is actually
  drawn without St's one-layer limit or warning; the capsule reuses the same
  outline ring and keeps its own single CSS shadow. A dialog or
  transient child now offers only the close control and non-resizable windows
  drop their maximize button, as libadwaita hides them. The preferences mode
  picker uses short labels (the selected value no longer ellipsizes) with the
  mode explanation in the group description and a live drawing of the chosen
  chrome that follows the system light/dark choice, the titlebar height and
  the radius; the per-app rule dropdowns
  use short labels too, and a picker expands the applications that are open
  now so a rule starts from a real window. Maximized, fullscreen and natively
  tiled frames lose their rounded corners, and maximized/tiled/snapped
  windows draw no titlebar; the compact titlebar strip scales its height on
  scaled monitors and sliding and capsule draw the compact outline and theme
  window shadow too. The dialog controls, the theme and
  theme-derived sampled rims, the split shadow
  layers, the square states, the published window list and its removal, and
  the preview drawing are covered by the smoke and preferences checks. The
  gtk.css reader follows `@import`, variables and the colour functions themes
  use, selects the media block for the current light, dark or high-contrast
  scheme, re-reads on a scheme switch and watches the imported files and the
  libadwaita library; the smoke test switches the scheme, edits the imported
  file and the libadwaita sheet, and the style check pins the parsing.

## 13. Tests

- `extension/script/smoke-test.sh`: private headless Shell on a plain white
  test background; 696 checks across
  the tag, reserved strip, compact titlebar, sliding and capsule switches, a
  per-app rule that selects one of the modes, the workspace-slide decoration
  group aligned and stacked with the window clone, the overview previews
  replacing the plain clone with the aligned client + frame + chrome composite
  group and destroying the group again on leaving the overview, the 1 px
  titlebar extension over the content, colour sampling of
  a live window and the theme-shifted rim, flat sidebar + divider + content top
  edges in LTR and RTL that keep the reserved strip, partition the titlebar
  colour bands and inherit the divider as the titlebar border (sampled and
  painted stage pixels, plus a side band split by an internal 1 px separator
  that folds back into the side, and transparent subpixel-padding and
  edge-column fixtures), the sampled rim and hard border rings computed from the sampled
  colour while blurred shadows keep the theme colours, a fixed top edge that
  keeps the reserved
  strip, a tabbar-like top with a leading colour and a 44 % background that
  still keeps the strip, the two-sample confirmation that holds a lone odd
  sample, the deadband that ignores a sample sitting on the threshold, a
  top-edge resize that stops at the work area instead of covering the tab bar,
  a photo-like top that keeps the reserved strip and theme titlebar, a
  sampled frame that leaves the content unshaded, the titlebar radius matching
  the window radius against a theme headerbar radius, the theme outline's
  background shift applied to a sampled rim, a themed glyph circle, the
  window side padding added to the titlebar, the compact titlebar strip whose
  three dots stay centred and inside it, and the split hover-capsule pills, a high-contrast photo window that stays reserved, a
  half-tiled photo that keeps its tile rect, hides its titlebar and keeps the
  reserved position on un-tile, the hover-transparent mode open/close, and the
  fullscreen-to-window transparent overlay bar, and the eight resize cursors,
  the libadwaita rim and its
  high-contrast
  colour, one chrome actor compiling every shadow layer and the absence of
  St shadow warnings,
  a square CSD window whose shader draws the theme shadow and clips its
  corner text, with corner pixels read from the captured stage, and its chrome
  hiding and returning with the client on a workspace switch,
  the published window list for the rules picker, a half-maximized (natively
  tiled) window that turns square and gets its radius back and hides its
  titlebar for both split directions, the headerbar
  shade and control contrast, the light/dark scheme switch and its gtk.css
  re-read, the high-contrast titlebar palette, a live edit of gtk.css and of an
  imported palette file, drag,
  maximize/restore, fullscreen,
  edge resizes, snap preview, a drag out of the overlay and back, a chrome
  release on a tiled overlay window, the compact titlebar's three centred drag
  dots and its drag, the split hover capsule's title and control pills, the
  square bottom corners of a snapped window, settings,
  app rule, dialog controls, close, Qt client, backdrop,
  a disable confirmation dialog showing a scrollable icon/title/path list, Cancel keeping the
  proxy and client alive, Close and Disable stopping the proxy and killing
  the client, Reopen and Disable relaunching the app as CSD, a fresh proxy on
  re-enable with a bypassing disable keeping the proxy alive, dialog
  decoration, the extension-managed proxy (spawn, restart after a crash,
  reuse), the proxy
  connectivity check, the upstream override and its self-socket guard, an
  inherited supervisor socket, launch routing and its restore when disabled,
  the no-extension readiness run and the preferences window.
- `extension/script/check-install.sh`: isolated install/uninstall of the
  extension with its bundled proxy, compiled schema and docs under a
  temporary HOME and XDG tree; the smoke test runs it too. It also stages the
  `--system` package layout (`--prefix /usr --destdir`), checks the schema
  split without a compiled cache, the untouched home and a clean uninstall.
- `extension/script/check-colors.gjs`: the pure content-colour palette —
  dark/light choice, titlebar background and foreground, border, luminance
  order, mix and hex clamping, the top-strip structure and the motion between
  samples, plus the CSS colour parsing and the control contrast choice; the
  smoke test runs it and counts its checks.
- `extension/script/check-style.gjs`: the libadwaita style parser over a
  fixture stylesheet — radius, the three shadow layers and their backdrop,
  contrast and dialog variants, the outline and its high-contrast colour, the
  shadow layer split, the light and dark headerbar background, foreground,
  backdrop and shade, the `@name` reference resolution, a user gtk.css with
  its `@import` chain, custom-property and `@name` references, named and
  space-separated and `hsl()` colours, `mix()`/`alpha()`/`shade()`/
  `color-mix()`, the light/dark/contrast media selection (also on imports),
  variable radii and shadows, the nested at-rules (`@media { :root { ... } }`,
  `@keyframes`) that used to swallow the rules after them, a user
  `@define-color` replacing the theme's name inside theme rules, the
  percentage control radius St cannot take, the GTK4 `image-button` control
  that has no GTK3 `titlebutton` class, a negative hover margin St cannot
  take, and the GTK
  `RGB(r g b / a%)` conversion; the smoke test runs it and counts its checks.
  The smoke test also edits the copy of the libadwaita sheet the probe reads
  and checks that the chrome is reloaded.
- `extension/script/check-prefs.gjs`: builds the preferences window under
  the private shell's Wayland display, drives each row and compares the
  GSettings values, including the readiness status row, the mode picker with
  its live preview description and its height and radius metrics, the
  compatibility conflict check, the colour sampling switch, the per-app rule
  editor with its per-rule mode choice and its open-window picker, renders
  all five chrome previews offscreen and compares their pixels; the smoke test
  runs it and then opens the installed window through
  `gnome-extensions prefs`.
- `extension/script/smoke-monitors.sh`: two virtual monitors; the frame
  follows to the second monitor and maximizes with a hidden titlebar (9
  checks).
- `extension/script/smoke-scale.sh`: two virtual monitors at scales 1 and
  1.25 through Mutter's DisplayConfig, then a live change to the closest
  supported scale above 1.6 (1.6667); the titlebar and reserved strip become
  round(37 * scale) stage pixels, moving a window between the monitors and
  changing the scale under it updates both and back, a titlebar drag across
  the scale boundary keeps its grab point, the compact titlebar reserves a
  scaled 16 px strip while the frame follows the client width, the content
  radii stay logical actor pixels while only the mask antialiases at the
  resource scale, a sidebar + divider + content top edge stays partitioned
  after moving to the fractional monitor at resource scale 2, and the compact
  titlebar spans the window with three dots (19 checks). The sharp
  content buffer is measured separately at 1.25 and 1.6667: text sharpness
  matches the same window with the effect off.
- `extension/script/smoke-hotplug.sh`: unplugs the second virtual monitor
  through DisplayConfig while a decorated window sits on it, then plugs it
  back; the frame follows onto the remaining monitor and back, the window and
  its reserved strip stay aligned, and neither step logs a Mutter assertion
  (13 checks). `set-monitor-layout.gjs` applies the kept monitor subset.
- `extension/script/smoke-rtl.sh`: forces Clutter's text direction to RTL
  (no RTL locale needed); the controls move to the left and the title/icon to
  the right; the compact titlebar is always visible full width with centred dots
  and the split capsule mirrors controls left and title right (8 checks).
- `extension/script/check-session.sh`: the live-session acceptance check —
  GNOME Shell 51+, the installed and enabled extension, a fresh readiness
  marker, the published window list with a decorated window and the bundled
  proxy round trip when its socket exists. It
  prints the visual checks only a human can make. The smoke test runs it in
  the private shell.
- `extension/script/latency-check.sh`: native vs the decoration-proxy route
  with the raw presentation probe, 180 frames, pass/fail on the acceptance
  budget.
- `extension/script/install.sh`: user install/uninstall of the extension.
- Real session: fullscreen 4K playback and scanout on hardware are still an
  opt-in manual check. A devkit Shell inside the live session at scale 1.3333
  (host GPU) rendered the reserved titlebar, its controls and corners and all
  five chrome modes; it is still a nested Shell, so direct scanout and a real
  monitor hotplug remain open.

## 14. Risks and open questions

- Reserving titlebar space without fighting Mutter's maximize/tile/snap: the
  panel/overlay policy avoids moving maximized windows, and the remaining
  risk is real multi-monitor edge cases.
- Overview/workspace animations: the frame and chrome are wrapped in a
  temporary decoration-only `CloneSourceGroup` next to every window clone in
  the Shell's `workspace-animation` groups, so the titlebar, outline and
  shadow slide with the window; in the overview the preview/thumbnail clone
  source is replaced by the frame's composite client + frame + chrome group
  (or content + CSD chrome for CSD windows), so the titlebar and shadow appear
  scaled with the preview while the overview layout keeps the content size.
  The composite overview group is created on entering the overview and
  destroyed when its preview clones are destroyed on exit, and the
  workspace-slide decoration groups are destroyed with the Shell's animation
  group when the switch completes. The originals still follow the client
  actor's visibility and hide with it at the slide end, so no ghost frame
  lingers. The mirrors follow the Shell's animation and preview clone actor
  layout and restacked order; a Shell change there would drop the decorated
  clone while keeping the hide/show sync. The stacking re-insert runs on
  `restacked`, workspace changes and the poll. Monitor unplug and re-plug are
  covered on the virtual shell; real-hardware hotplug remains untested.
- Input on window-group actors works when the actors are reactive and
  allocated; no `Main.uiGroup` input layer is used.
- Double decoration with libadwaita/GTK CSD clients: toolkit detection and
  the `ssd-frame:ssd` tag must be reliable; otherwise skip the frame.
- Effects and scanout: disabled in fullscreen and maximized; real hardware
  scanout is not verified (headless only).
- Multi-monitor, fractional scale and RTL are tested on the virtual shell
  (two monitors at 1/1.25/1.6667, forced RTL direction, unplug/re-plug);
  real-hardware scale/contrast and hotplug remain untested.
- Teardown ordering: a window's workspace state disappears before
  `unmanaged`; avoid `Meta.Window` workspace getters in signal handlers,
  polls and layout.
- Licensing: Rounded Window Corners Native is GPL-3.0-or-later and this
  project is GPL-3.0; code reuse is compatible with attribution, or
  reimplement the documented algorithms.
- Both Rounded Window Corners Native and this extension add a shader effect
  and a shadow to a window actor. With both enabled, a decorated window gets
  two effects; blacklist the SSD applications in that extension's settings or
  disable it for the Shell frame session.
- Shell 51+ only; an older Shell means no SSD chrome, never a nested
  fallback.

## 15. Relationship to the current implementation

- `apps/ssd-decoration-proxy` is the Shell-frame route: it rewrites the
  decoration negotiation, tags each toplevel and forwards everything to
  Mutter. It has a single-program mode (`-- program`) and a listening session
  mode (`--listen wayland-ssd`).
- The Shell-frame extension owns its bundled `bin/ssd-decoration-proxy`; it
  spawns it with the original Mutter display while enabled and stops it on
  disable. The distribution recipes stage the extension, schema and docs with
  `extension/script/install.sh --system`, and no systemd or autostart entry is
  installed.
- The proxy withholds SSD when the extension is missing. There is no nested
  host fallback.
- CSD clients are unaffected.
- `docs/latency.md` documents the Shell-frame route check and the native
  floor.
