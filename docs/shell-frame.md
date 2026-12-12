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
ssd-decoration-proxy / router     advertises xdg-decoration and KDE decoration,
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
  ├─ FrameController              titlebar reservation, stacking, states
  └─ LaunchRoute                  Shell launch display, gated on `--check`
```

The client never connects to a nested display on this path. The proxy only
rewrites the decoration negotiation and tags the toplevel; it does not render.

## 4. Decoration proxy

The overlay prototype (`openchamber/ssd-frame-overlay`) already implemented
the contract; P0 revived it as `apps/ssd-decoration-proxy` (it used to be the
overlay probe):

- Advertise `zxdg_decoration_manager_v1` and
  `org_kde_kwin_server_decoration_manager` with `default_mode=SERVER` (or the
  explicit policy) and forward the client's stream to Mutter unchanged.
- Tag each toplevel with `xdg_toplevel_tag_v1`:
  - `ssd-frame:ssd` — client requested or accepted server-side decoration;
  - `ssd-frame:csd` — client keeps client-side decoration;
  - `ssd-frame:none` — no decoration protocol or frameless.
- Keep the existing classification rules: xdg-decoration `set_mode`, KDE
  `request_mode`, geometry-inset detection for KDE-only windows
  (a client that bound xdg-decoration and created no object is frameless),
  optional launch hint and learned per-app cache.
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
lib/tracker.js               tag/poll ↔ Frame lifecycle, stacking, settings,
                             readiness marker, theme and gtk.css reload
lib/frame.js                 titlebar, buttons, reserved/overlay strip, drag,
                             snapping, resize strips, panel eligibility
lib/panelTitle.js            maximized title and controls in the top panel
lib/decorationEffect.js      rounded-bottom-corner shader on the client actor
lib/contentColors.js         chrome palette from the sampled content colour
lib/windowColors.js          average window colour through a pixbuf sample
lib/userStyle.js             window colours/radius/headerbar subset of gtk.css
lib/adwaitaStyle.js          installed libadwaita radius, shadow and palette
lib/accent.js                desktop accent for the chrome
lib/launchRoute.js           route new Shell launches at the proxy socket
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
script/check-colors.gjs      content-palette checks
script/check-style.gjs       libadwaita and gtk.css parser checks
script/check-prefs.gjs       preferences window checks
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

`lib/frameController.js`, a full `lib/styleResolver.js`/`cssParse.js`
libadwaita parser and `lib/shadowProfile.js` were not separated: the state
machine lives in `frame.js`/`tracker.js`, and the style subset is
`userStyle.js` plus the shader's corner SDF.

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
monitor. A reserved window keeps its bar at the work-area top while it is
dragged up, and a window pulled out of the top-edge overlay gains the reserved
strip in the same motion, so the bar always follows the pointer.

`chrome-mode=border` skips the titlebar reservation entirely: the client keeps
the rect Mutter gave it and the frame actor draws a 1 px outline around the
content, with all four corners rounded by the content shader and no shadow.
The titlebar actor stays hidden until the pointer reaches the top edge; then a
small pill with the application icon and the window controls fades in at the
top-right (top-left in RTL), like a tablet window, and fades out when the
pointer leaves it. The icon end of the pill is a drag area, so the compact
mode stays usable with a mouse; Super+drag still works too.

`chrome-mode=sliding` also reserves no strip and keeps the same outline. Its
titlebar stays hidden until the pointer reaches the top edge of the content:
the frame polls the pointer every 50 ms, re-inserts itself above the client
and slides the bar down over the top strip (a 140 ms ease-out), then retracts
it (120 ms) when the pointer leaves the bar. With the Shell's animations
disabled (the reduced-motion setting) the bar appears and retracts at once.
The frame clips its children to
the window allocation, so the part of the bar that is still above the window
is not painted. The revealed bar drags, maximizes and closes like the reserved
one; the window keeps its rect while the bar is out. Overview, minimize and
fullscreen close the bar.

`chrome-mode=capsule` keeps the compact outline too but draws the titlebar as
a centred pill that floats over the top of the content, capped at 460 logical
pixels and inset from the outline. The pill is hidden until the pointer
reaches the window's top edge or the pill itself; it fades in (120 ms) and
fades out once the pointer leaves both, or appears at once when the Shell's
animations are disabled. The frame actor sits above the client
in this mode so the pill stays clickable, while its outline stays a 1 px
border and the content keeps the exact rect Mutter gave it. A maximized window
still merges its title into the panel when it is focused on the primary
monitor; otherwise the capsule keeps its outline and hover pill.

`auto-colors` samples the client content once when the frame appears (and when
the option is turned on) and tints the titlebar and the compact border with
that colour. The preferences window's Refresh button increases the
`resample-colors` token, which samples every open window again after its
content changed. The sample is the average of the opaque pixels of the window
actor painted to an offscreen pixbuf (the same call the Shell's screenshot UI
uses), scaled down to 8x8, so no other window can leak into it. Its sRGB
luminance picks the chrome variant: dark content gets a darker titlebar with
white text and a lighter border, light content a lighter titlebar with dark
text and a darker border. An explicit gtk.css headerbar colour is overridden;
the Shell theme still owns the shadow and the high-contrast variant. The
averaged sample is stable to a few RGB steps on a label-heavy window;
re-sampling on every damage would force a client repaint and is deliberately
not done.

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

Implemented for the SSD frame:

- content corners: `lib/decorationEffect.js` is a small `Clutter.ShaderEffect`
  on the client actor with a per-corner rounded-rect SDF; the top corners stay
  square (the titlebar sits above them) and the bottom corners follow the
  resolved radius, antialiased with the actor's resource scale; compact border
  mode has no titlebar, so all four corners are rounded;
- shadow and outline: one child actor of the frame per libadwaita
  `box-shadow` layer, all allocated to the decorated rect below the
  titlebar (St keeps only one shadow per `box-shadow` property and drops the
  rest with a warning), so the three-layer window shadow is really drawn and
  no window gets a double shadow; focused, backdrop, high-
  contrast and dialog variants come from the installed libadwaita stylesheet;
  a tiled/edge-aligned window uses a flat edge instead of the large shadow;
  the frame actor spans the decorated rect, which also makes overlay mode
  work; without a readable libadwaita style and a user shadow the frame uses
  a two-layer fallback;
- window rim: the installed libadwaita `window.csd` outline (1 px, raised to
  30 % white in high contrast) becomes the first shadow layer outside the
  decorated rect, because St has no outline property. With `auto-colors` the
  rim takes a 55 % sampled content border instead, so the whole frame edge,
  not only the compact stroke, follows the window colour;
- square states: a maximized, fullscreen or natively tiled window drops every
  frame radius, like libadwaita's `window.csd.maximized` and `.tiled-*`
  (its content effect is off too; Mutter reports edge tiling through the
  half-maximized flags), and a titlebar that sits at the work-area top is
  flush with the panel edge; a window the frame snapped to the work-area
  bottom keeps square bottom corners even though Mutter has no tile state for
  it; a capsule pill stays round, and the sliding bar keeps its rounded
  corners over the content;
- titlebar: St CSS with light, dark and high-contrast classes, a focused and
  a backdrop variant, and the headerbar background, foreground and backdrop
  colour read from the installed libadwaita stylesheet (the backdrop uses
  `headerbar_backdrop_color`, which libadwaita points at the window
  background, and fades the icon, title and controls to 50 % like the
  libadwaita window handle);
- titlebar states: the bar draws libadwaita's 1 px `headerbar_shade_color`
  separator (`inset 0 -1px`, light and dark palette read by the probe), and
  the window controls draw the libadwaita control circle in the headerbar
  text colour (10 % at rest, 15 % on hover, 30 % while pressed), picked from
  the sampled or gtk.css foreground so a sampled titlebar keeps readable
  controls; a close button is the same neutral circle, not a red hover, and
  high contrast keeps its own ring and border;
- `lib/userStyle.js` reads the window colours, accent, `--window-radius`, a
  per-corner `window.csd { border-radius }`, the headerbar and its backdrop
  colour, and a `window.csd` box-shadow from
  `~/.config/gtk-4.0/gtk.css`, following the `@import` chain (a light or
  dark media query on an import is honoured) and watching every file it read; it resolves `@define-color` and the `--window-*` /
  `--headerbar-*` custom properties, named colours and GTK's
  `rgb(r g b / a)`, `hsl()`, and evaluates `mix()`, `alpha()`, `shade()`,
  `lighter()`/`darker()` and `color-mix(in srgb, ...)`; the light, dark and
  high-contrast media blocks are selected from the Shell's scheme, and a
  scheme switch re-reads the file. A value the file does not define, or a
  relative colour expression such as `oklab(from ...)`, stays with the Shell
  theme, and high contrast keeps its own palette;
- `lib/adwaitaStyle.js` runs `tools/adw-probe.js` once at enable to read the
  installed libadwaita stylesheet: the default 15 px radius, the
  three-layer `window.csd` shadow (focused, backdrop, high contrast), the
  message-dialog shadow and the headerbar separator colour of both colour
  schemes, converted from GTK's `RGB(r g b / a%)` to `rgba()`.
  An explicit user gtk.css value wins, then an explicitly set
  `corner-radius`, then libadwaita, then the schema default;
- `auto-colors`: `lib/windowColors.js` paints the client actor to an
  offscreen content, composites it to a pixbuf (the Shell's own window
  screenshot path), scales it to 8x8 and averages the opaque pixels;
  `lib/contentColors.js` turns that colour into the titlebar background,
  foreground and border, and picks the dark or light chrome by sRGB
  luminance. The sample runs once when the frame appears, when the option is
  enabled and when the `resample-colors` token increases, never on damage;
- the content effect is disabled in fullscreen and for maximized windows
  (square corners, no effect), so fullscreen keeps the scanout path.

Open: accent-coloured widget states and fractional-scale verification on real
hardware. The user gtk.css reader covers the window-relevant subset (the
`@import` chain, custom properties, the colour functions themes use and the
scheme media blocks), not a general CSS3 engine; a relative colour expression
it cannot evaluate stays with the Shell theme.

A full CSS3 engine is unnecessary: the reference's targeted window-CSS parser
plus St's own CSS covers the chrome. GTK CSS is not CSS3 and St is a different
subset; a generic engine would be slower and harder to keep matching
libadwaita.

## 9. Input and window controls

- The client content keeps native input; the frame only claims the titlebar
  and border. Normal toplevels, dialogs and modal dialogs are tracked; the
  panel title is only used for normal maximized windows.
- Titlebar drag → a stage grab plus `move_frame` by pointer delta (a Mutter
  move grab anchors the pointer inside the client frame, which is below the
  titlebar; P0 found the content jumps on the first motion).
- Double-click titlebar → maximize/restore; buttons → close/minimize/maximize,
  with Minimize/Maximize/Restore/Close accessible names; the panel entry's
  controls carry the same names. A dialog or transient child carries only the
  close control (GTK and libadwaita draw dialogs without minimize/maximize),
  and `Meta.Window.can_minimize()`/`can_maximize()` hide a control the
  compositor would refuse.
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
| native Wayland | 16.63 ms | 16.69 ms | 18.25 ms |
| Shell frame via proxy | 16.61 ms | 16.66 ms | 16.87 ms |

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
  (`org.gnome.shell.extensions.ssd-frame`): `chrome-mode`
  (`always`|`border`|`sliding`|`capsule`), `titlebar-height`,
  `corner-radius`, `panel-merge`, `show-title`, `auto-colors`,
  `resample-colors` and a JSON `app-rules` list
  matched against wm_class/instance/application ids, where an entry can drop
  the chrome (`"chrome": "none"`), give the application its own mode
  (`"chrome": "border"`; `"full"` follows the global mode) or keep the theme
  colours for that app (`"colors": false`). The schema keys are
  edited in the extension's preferences window (`prefs.js` → `lib/prefsWindow.js`):
  a status row that reads the readiness marker, a short mode picker with a
  live drawing of the selected chrome that follows the mode, the titlebar
  height, the radius and the light/dark choice, spin rows for the height and
  the radius, switches for the title, panel merge and colour sampling, a
  refresh action that increases `resample-colors`, a reset that drops the
  radius override so libadwaita applies, and an add/remove rule editor that
  writes the JSON list, including a per-rule Sampled/Theme colour choice. The
  window also warns when Rounded Window Corners is loaded, because both
  extensions would add corners and a shadow to the same windows. The rule
  editor also
  expands a picker of the applications that are open now: the Shell publishes
  them as `ssd-frame-windows.json` next to the readiness marker, so a rule
  starts from a real window instead of a class name the user has to look up.
  The retired nested backend's chrome keys do not apply to this path.

## 12. Milestones

- **P0 — proxy + tag + static frame. Done.** The decoration proxy and the
  tag round-trip through Mutter work; the frame actor sits directly below the
  client actor, paints, takes input, reserves the titlebar strip, drags by
  pointer delta, maximizes on double-click, and closes from its button. The
  headless smoke test includes a run without the extension where the proxy
  withholds SSD.
- **P1 — geometry.** Done: maximized windows show their title and controls in
  the top panel (focused, primary monitor) with the frame hidden; a window
  with no room above it (tiled or at the work-area top) switches the frame to
  an overlay strip above the content; the client actor's visibility replaces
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
  resizes, settings (`titlebar-height`, `corner-radius`, `panel-merge`,
  `show-title`, `app-rules`) with live updates, a per-app skip rule and a
  per-app chrome mode, dialog/modal toplevels, and the extension's
  preferences window (Adw pages for the chrome keys and an add/remove per-app
  rule editor). `panel-merge=false` keeps a maximized window on the overlay
  strip instead of the panel.
- **P4 — latency + switchover. Done.** The package and session switchover is
  complete and the nested sources are deleted. The
  latency check meets p50 ≤ native + 1 ms and p95 ≤ native + 2 ms with the
  decorated probe. The recipes build only the proxy and stage the Shell frame
  session route; no package ships a nested host. The proxy has
  a listening session mode, a systemd user socket that activates the service
  on the first client, a session helper
  (`ssd-decoration-session --setup/--run`) and a per-user installer
  (`install-session.sh`). The socket keeps `wayland-ssd` across proxy
  restarts, the service reads Mutter's display from
  `$XDG_RUNTIME_DIR/ssd-decoration-session/env` (written by `--setup` and
  repeated by the login autostart entry) and refuses an upstream that is its
  own socket. The installer also stages a package layout: `--system` with
  `--prefix`, `--sysconfdir` and `--destdir` writes the helpers below the
  prefix, the user unit templates and the `80-ssd-decoration-proxy.preset`
  below `$PREFIX/lib`, the login entry below `$SYSCONFDIR/xdg/autostart`, the
  extension below `$PREFIX/share/gnome-shell/extensions` with its schema in
  `$PREFIX/share/glib-2.0/schemas` (no local `schemas/` copy, no compiled
  cache in a staging root), plus the docs. It never calls `systemctl`,
  `gnome-extensions` or dconf there, and never inspects the caller's home.
  `check-install.sh` exercises the installer in an isolated XDG tree:
  `--no-enable` writes the units, proxy, helper, login entry and compiled
  extension, the enabled path records the display and starts the socket
  through fake `systemctl`/`gnome-extensions`, and `--uninstall` removes them,
  and a staged `--system` install/`--uninstall` checks the logical `/usr`
  paths, the schema split, the absent nested payload and the untouched user
  state. An enabled install also retires the old
  `ssd-decoration-proxy` route before the Shell frame socket claims `wayland-ssd`: it
  stops and disables the old user socket and service, hides the old login
  setup entry (both a user entry and a packaged `/etc/xdg` one), disables the
  old launch extension, and saves the entry and the extension's enabled state
  so `--uninstall` restores them; a router entry rewritten after the takeover
  is kept, not overwritten. The isolated check covers the user and packaged
  entry cases and the restore. The extension
  has a `route-launches` setting (default on): while the proxy answers
  `ssd-decoration-proxy --check --display wayland-ssd`, it sets
  `WAYLAND_DISPLAY` in the Shell process so new application launches get SSD
  chrome; it restores the previous display when the socket disappears or
  stops answering, the setting is turned off or the extension is disabled,
  and D-Bus activated services stay on Mutter. The session helper
  uses the same probe for `--setup`, `--run` and `--print-env`, so a socket
  left behind by a crashed proxy falls back to Mutter instead of being
  reported as listening. The installer's enabled path now switches the
  session default away from the old router (its units, login entry and launch
  extension are retired), while non-Shell launchers use
  `ssd-decoration-session --run`. The distribution recipes now build only the
  proxy and call the Shell frame `--system` installer, so packages ship the
  proxy, helper, units, login entry, extension and its schema instead of the
  nested router/frame/settings payload; `--uninstall` still removes the
  appearance schema, settings launcher and icon a transitional install left.
  The retired nested sources, their docs and their checks are deleted.
- **P5 — tests. Mostly done.** Headless Shell smoke test (376 checks, including
  a dialog child in a CSD app, a modal dialog whose titlebar carries only the
  close control while a normal window keeps all three, the libadwaita and
  sampled frame rims, a proxy started before the extension, a
  high-contrast toggle, minimize and workspace switching, an extension
  disable that releases the strip and a re-enable without drift, the session
  helper, the isolated installer layout, the proxy connectivity check, launch
  routing through the Shell environment and its restore, colour sampling of a
  live window and its per-app opt-out, the colour derivation and
  libadwaita style parsing checks, the headerbar shade and control contrast
  of a decorated window and its high-contrast fallback, a drag
  out of the top-edge overlay and back, a chrome release that leaves a tiled
  overlay window in place, the compact border's hover cluster and its drag,
  and the preferences window driven row by row with
  all four chrome previews rendered offscreen),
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
  selects `always` (the reserved titlebar), `border` (a 1 px frame around the
  content with no reserved strip, all four content corners rounded, no shadow
  and a small icon-and-controls cluster on a top-edge hover), `sliding` (the
  same compact outline, with a titlebar that slides
  out over the content when the pointer reaches the top edge and retracts when
  it leaves) or `capsule` (the same compact outline with a centred titlebar
  pill that floats over the content and fades in on hover). An app rule can
  select one of those modes for that application alone. The preferences
  window has the mode row, and the smoke test
  switches all four ways, checks the strip, the re-reservation, the
  sliding open/close and the capsule open/close. `auto-colors` samples the
  window content once and tints the titlebar and compact border from it,
  picking the dark or light chrome by luminance; the preferences window has
  the switch and the smoke test checks the sampled RGB, the dark choice, a
  refresh of the sample and the restore. A per-app rule can set
  `"colors": false` to keep the theme colours for that application, and a
  colour refresh leaves it alone; the preferences rule editor has the choice
  and the smoke test covers the opt-out and its removal.
- **P7 — chrome polish. Done.** The installed libadwaita window outline is
  parsed and drawn as the frame rim, with its high-contrast colour; a sampled
  border replaces it in the compact and non-compact modes alike. The
  libadwaita `box-shadow` layers are split across child actors, because St
  renders only the first layer of a `box-shadow` list, so the three-layer
  window shadow is actually drawn and the St warning is gone; the capsule
  drops its second layer for a 1 px border. A dialog or
  transient child now offers only the close control and non-resizable windows
  drop their maximize button, as libadwaita hides them. The preferences mode
  picker uses short labels (the selected value no longer ellipsizes) with the
  mode explanation in the group description and a live drawing of the chosen
  chrome that follows the system light/dark choice, the titlebar height and
  the radius; the per-app rule dropdowns
  use short labels too, and a picker expands the applications that are open
  now so a rule starts from a real window. Maximized, fullscreen and natively
  tiled frames and top-edge overlay titlebars lose their rounded corners; the
  compact border draws one logical CSS pixel on scaled monitors (the frame
  geometry uses the device-pixel width). The dialog controls, the theme and
  sampled rims, the split shadow
  layers, the square states, the published window list and its removal, and
  the preview drawing are covered by the smoke and preferences checks. The
  gtk.css reader follows `@import`, variables and the colour functions themes
  use, selects the media block for the current light, dark or high-contrast
  scheme, re-reads on a scheme switch and watches the imported files; the
  smoke test switches the scheme and the style check pins the parsing.

## 13. Tests

- `extension/script/smoke-test.sh`: private headless Shell; 376 checks across
  the tag, reserved strip, compact border, sliding and capsule switches, a
  per-app rule that selects one of the modes, colour sampling of a live
  window and the sampled frame rim, the libadwaita rim and its high-contrast
  colour, one actor per shadow layer and the absence of St shadow warnings,
  the published window list for the rules picker, a half-maximized (natively
  tiled) window that turns square and gets its radius back, the headerbar
  shade and control contrast, the light/dark scheme switch and its gtk.css
  re-read, the high-contrast titlebar palette, a live edit of gtk.css and of an
  imported palette file, drag,
  maximize/panel/restore, fullscreen,
  edge resizes, snap preview, a drag out of the overlay and back, a chrome
  release on a tiled overlay window, the compact border's hover cluster and
  its drag, the square bottom corners of a snapped window, the panel title
  following the panel-merge switch, settings,
  app rule, dialog controls, close, Qt client, backdrop,
  a disabled/re-enabled extension, dialog decoration, the session installer,
  the proxy connectivity check, the upstream override and its self-socket
  guard, a systemd-activated socket, launch routing and its restore after a
  stop and after a crash that leaves a stale socket (the helper falls back to
  Mutter), the no-extension readiness run and the preferences window.
- `apps/ssd-decoration-proxy/script/check-install.sh`: isolated install/
  uninstall of the user socket, service, login setup entry, proxy, session
  helper and extension under a temporary HOME and XDG tree, with fake
  `systemctl`/`gnome-extensions`; the smoke test runs it too. It also stages
  the `--system` package layout twice (`--prefix /usr --destdir`), checks the
  logical unit/desktop paths, the schema split without a compiled cache, the
  untouched home, the user-preset and autostart switches and a clean
  uninstall.
- `extension/script/check-colors.gjs`: the pure content-colour palette —
  dark/light choice, titlebar background and foreground, border, luminance
  order, mix and hex clamping, plus the CSS colour parsing and the control
  contrast choice; the smoke test runs it and counts its checks.
- `extension/script/check-style.gjs`: the libadwaita style parser over a
  fixture stylesheet — radius, the three shadow layers and their backdrop,
  contrast and dialog variants, the outline and its high-contrast colour, the
  shadow layer split, the light and dark headerbar background, foreground,
  backdrop and shade, the `@name` reference resolution, a user gtk.css with
  its `@import` chain, custom-property and `@name` references, named and
  space-separated and `hsl()` colours, `mix()`/`alpha()`/`shade()`/
  `color-mix()`, the light/dark/contrast media selection (also on imports),
  variable radii and shadows, and the GTK
  `RGB(r g b / a%)` conversion; the smoke test runs it and counts its checks.
- `extension/script/check-prefs.gjs`: builds the preferences window under
  the private shell's Wayland display, drives each row and compares the
  GSettings values, including the readiness status row, the mode picker with
  its live preview description and its height and radius metrics, the
  compatibility conflict check, the colour sampling switch, the per-app rule
  editor with its per-rule mode choice and its open-window picker, renders
  all four chrome previews offscreen and compares their pixels; the smoke test
  runs it and then opens the installed window through
  `gnome-extensions prefs`.
- `extension/script/smoke-monitors.sh`: two virtual monitors; the frame
  follows to the second monitor, maximizes as an overlay strip and does not
  use the primary panel title (9 checks).
- `extension/script/smoke-scale.sh`: two virtual monitors at scales 1 and
  1.25 through Mutter's DisplayConfig, then a live change to the closest
  supported scale above 1.6 (1.6667); the titlebar and reserved strip become
  round(37 * scale) stage pixels, moving a window between the monitors and
  changing the scale under it updates both and back, a titlebar drag across
  the scale boundary keeps its grab point, and the compact border stays one
  logical CSS pixel while the frame grows by the scaled width per side and
  the compact hover cluster (19 checks).
- `extension/script/smoke-hotplug.sh`: unplugs the second virtual monitor
  through DisplayConfig while a decorated window sits on it, then plugs it
  back; the frame follows onto the remaining monitor and back, the window and
  its reserved strip stay aligned, and neither step logs a Mutter assertion
  (13 checks). `set-monitor-layout.gjs` applies the kept monitor subset.
- `extension/script/smoke-rtl.sh`: forces Clutter's text direction to RTL
  (no RTL locale needed); the controls move to the left and the title/icon to
  the right; the compact cluster opens on the left (8 checks).
- `extension/script/check-session.sh`: the live-session acceptance check —
  GNOME Shell 51+, the installed and enabled extension, a fresh readiness
  marker, the published window list with a decorated window, the session
  proxy round trip when its socket exists and the session helper status. It
  prints the visual checks only a human can make. The smoke test runs it in
  the private shell.
- `extension/script/latency-check.sh`: native vs the decoration-proxy route
  with the raw presentation probe, 180 frames, pass/fail on the acceptance
  budget.
- `extension/script/install.sh`: user install/uninstall of the extension.
- Real session: fullscreen 4K playback and scanout on hardware are still an
  opt-in manual check. A devkit Shell inside the live session at scale 1.3333
  (host GPU) rendered the reserved titlebar, its controls and corners and all
  four chrome modes; it is still a nested Shell, so direct scanout and a real
  monitor hotplug remain open.

## 14. Risks and open questions

- Reserving titlebar space without fighting Mutter's maximize/tile/snap: the
  panel/overlay policy avoids moving maximized windows, and the remaining
  risk is real multi-monitor edge cases.
- Overview/workspace animations: the frame follows the client actor and
  hides with the overview; the stacking re-insert runs on `restacked` and the
  poll. Monitor unplug and re-plug are covered on the virtual shell;
  real-hardware hotplug remains untested.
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
- The Shell-frame installer's enabled path is the session default switch: it
  retires the old router units, login entry and launch extension when they are
  present, then owns `wayland-ssd`. The distribution recipes call its
  `--system` path and build only `ssd-decoration-proxy`, so packages stage the
  Shell frame layout only. The nested sources and their separate installer are
  deleted; only the takeover/cleanup paths for a previous install remain.
- The proxy withholds SSD when the extension is missing. There is no fallback
  to a nested host, because none ships.
- CSD clients are unaffected.
- `docs/latency.md` documents the Shell-frame route check and the native
  floor.
