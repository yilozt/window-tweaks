# Window Tweaks — Shell extension

**Status: P0-P4, P6 and P7 implemented; the real-session scanout check is open.**
It draws a real titlebar for windows tagged
`ssd-frame:ssd` by [`apps/ssd-decoration-proxy`](../apps/ssd-decoration-proxy)
and leaves every other window a normal Mutter window. The client is not
wrapped, resized by a nested compositor, or rendered through an offscreen
texture: content latency stays native.

Current behaviour:

- normal windows: the titlebar reserves a 37 px strip, and the client is
  moved down once when the tag appears;
- `chrome-mode=border`: reserves a slim 16 px titlebar strip above the client
  like always, always visible, but shows only three centred drag dots: no
  title, icon or window controls. The strip drags the window (right click
  opens the window menu and double click maximizes), so the compact mode needs
  no keyboard (Super+drag still works, and the edge strips resize it);
- `chrome-mode=sliding`: a compact outline and theme shadow with no reserved
  strip, with a
  hidden titlebar that slides down over the content when the pointer reaches
  the top edge and retracts when the pointer leaves the bar; the frame clips
  the bar to the window while it retracts, masking the sliding strip to the
  titlebar's top corner radii so the visible slice never shows square clipped
  corners; the revealed bar drags, maximizes and closes like the
  reserved one; with the Shell's animations off it appears and retracts at
  once;
- `chrome-mode=capsule`: the same compact outline and theme shadow with no
  reserved strip, with the floating titlebar split into two pills pinned to
  the left and right sides of the content: one carries the application icon
  and the title above the application name, the other the window controls;
  they fade in together when the pointer reaches the top
  edge or either pill and fade out when it leaves both (at once with the
  Shell's animations off);
- `chrome-mode=hover-transparent`: reserves no strip and overlays a
  transparent full-width titlebar on the content; it appears when the pointer
  reaches the top edge or the bar and hides when the pointer leaves;
- `auto-colors`: sample the window's first six pixels while it is visible
  and follow the top edge. A fixed colour keeps the reserved strip and tints
  the titlebar; a leading colour that is clearly ahead of the rest counts as
  fixed even when it is only about 40 % of the strip, and one odd sample is
  held until the next sample agrees, so a single repaint cannot change it. A
  photo, a video or a translucent strip keeps the reserved strip and the
  theme titlebar. Either
  way no headerbar separator is drawn. A flat application layout of
  sidebar + divider + content (sidebar on either physical side, so LTR and
  RTL both work) is recognized even when the columns use close dark shades:
  the sampler trims non-opaque subpixel padding Clutter leaves around a
  fractional-scale actor paint, measures the opaque column span and its
  dividing line, tints the titlebar in the same sidebar/content bands and
  carries the sampled divider up through the titlebar as its own border. A
  same-colour side split by a 1 px internal separator (an editor's activity
  bar and active tab, for instance) folds into that side, so the separator
  stays narrow instead of stretching across the titlebar. The sampled colours replace the
  titlebar colours. The window border is computed from the sampled colour too:
  the inner rim keeps the theme's outline width with the theme outline shift
  applied to the sampled bar, and the theme's hard border-ring box-shadow
  layers take that colour while blurred drop shadows keep the theme colours,
  so the border keeps the theme's contrast and width; geometry, spacing and
  control art are the theme's too. The sample repeats on its timer and about
  50 ms after a burst of surface damage settles; a same-shape colour change
  is applied immediately from the damage sample, so a headerbar or tab
  recolour refreshes the chrome in real time while geometry changes keep the
  two-sample confirmation and a continuously repainting window keeps the
  periodic cadence. The preferences window refreshes the sample on demand;
- windows with no room above them (tiled, snapped, or moved to the work-area
  top): the frame switches to its overlay state instead of pushing the client
  under the panel, and a tiled or snapped window draws no titlebar at all, so
  the split keeps its content rect unobstructed; moving a snapped window off
  the top edge restores the reserved strip and its titlebar;
- maximized windows: the client keeps its rect and draws no titlebar either,
  so the content fills the work area; a maximized or natively tiled frame is
  square, and a titlebar at the work-area top is flush with the panel edge;
- icon, title and the window controls follow
  `org.gnome.desktop.wm.preferences button-layout`; the colon splits the start
  and end sides, each side keeps its order, and `icon`/`appmenu` place the
  application icon. The usual orders are icon, title, controls and controls,
  title, icon. A dialog or transient child carries only the close control, and
  a window the compositor cannot minimize or maximize drops those buttons;
  double-click maximizes, and a drag near a monitor edge shows a preview and
  lands on the half or quarter, while the top edge maximizes;
- right-clicking the titlebar opens the Shell's window menu at the pointer:
  take screenshot, hide, maximize/restore, move, resize, always on top, stick,
  move to a workspace or a monitor, and close. It is the same popup a GTK
  headerbar requests through `show_window_menu`, so the Shell owns its items,
  their sensitivity and the grab;
- the window menu's "Fullscreen to Window" entry pins a fullscreen toplevel to
  its window instead of the monitor: the client keeps the fullscreen state,
  so a fullscreen video or page fills the window rect, while a transparent
  full-width titlebar overlays it on top-edge hover for dragging and controls,
  the rounded corners and edge resizing stay, and the top panel stays
  visible. The frame enforces the window rect with a
  `Meta.ExternalConstraint`, which runs after Mutter's fullscreen constraint;
  toggling the entry while the client is already fullscreen takes effect at
  once, and leaving fullscreen restores the moved and resized window. CSD
  windows are covered too: the first menu open gives them a dormant mode
  frame, and the mode activates the same transparent hover titlebar for
  dragging, the controls and the edge strips, while the CSD rounding shader
  keeps their corners and theme shadow;
- invisible strips on all four edges and corners start a native resize grab;
  the top strip sits on the titlebar's outer edge, so the whole decorated
  window resizes like one surface;
- frame follows the window on move/resize, hides in the overview, when
  minimized, fullscreen, off the active workspace, and in the same turn the
  client actor is hidden or shown; active workspace changes also re-sync and
  restack every frame. The normal reserved titlebar itself extends 1 px below
  its strip and sits above the client, so its background covers the top of
  the content: the sampled colour with `auto-colors` and the theme headerbar
  background without it. No separate overlap actor is painted, and the theme
  headerbar separator stays a 1 px logical border-bottom line at the bottom of
  the extended bar. The
  workspace slide only clones the window actor, so the
  extension creates a temporary decoration-only clone-source group (frame /
  titlebar, border and chrome shadow / outline, or the CSD chrome actor for
  CSD windows) when the animation group appears, adds one clone of it beside
  the window clone at the same offset, and destroys the group with the Shell's
  animation group when the switch completes: the titlebar, outline and shadow
  move with the window through the slide instead of disappearing, while the
  original actors hide with the client when the slide ends. Overview previews
  and workspace thumbnails use a temporary composite clone source (client
  content clone plus the same decoration layers, including the CSD chrome
  actor) created on entering the overview and destroyed when leaving it,
  instead of the bare window actor, so their frame, border and shadow are
  drawn and scaled with the preview; the original actors hide in the overview
  while the preview keeps the decorated window. A monitor unplug or re-plug
  re-lays the frames and clamps the window's old monitor number before it
  reaches Mutter's scale and work-area getters;
- chrome follows the user's theme, not a built-in palette. A short gjs probe
  dumps the installed libadwaita stylesheet and `~/.config/gtk-4.0/gtk.css`
  (and its `@import` chain, watched file by file) is layered over it, so the
  user's file wins. The probe names the library it read, so the extension
  watches that file and its directory: a package update or theme replacement
  re-probes the stylesheet and re-lays every open frame without a Shell
  restart. The stylesheets go through a real structure parser and a selector
  matcher against the virtual window/headerbar/windowcontrols tree; the
  parser counts braces, so nested at-rules (`@media { :root { ... } }`,
  `@keyframes`) do not swallow the rules after them. The cascade uses origin,
  `!important`, specificity and source order, expands
  shorthands, inherits custom properties and evaluates colour/URL values. The
  reader resolves:
  the window radius (a uniform `border-radius`, a per-corner one or
  `--window-radius`), the `window`/`window.csd` outline and every box-shadow
  layer, the headerbar background/foreground/backdrop and its separator,
  the title padding and weight, and the close/minimize/maximize buttons in
  their normal, hover, active, backdrop and maximized (restore) states. The
  icon side mirrors the `windowcontrols` padding, margin and outer control
  margin of the controls box on the opposite side, so both ends of the bar
  keep the same inset however the theme spaces its controls. Each
  control keeps its theme size, padding, margins, radius, background, shadow,
  opacity and `-gtk-scaled()` image (the 2x asset is picked on a scaled
  monitor); a percentage image radius (libadwaita's `100%` circle) is drawn
  as the pill St can express; a theme whose controls are coloured circles and
  a theme that ships traffic-light PNGs both work. GTK4 builds a control as
  `button.image-button.<control>` and never gives it the GTK3 `titlebutton`
  class, so an old `button.titlebutton` block in gtk.css is not painted on the
  frame; St cannot take a negative margin, so a theme's hover padding
  (`padding: 2px; margin: -2px 0`) grows the circle and centres the control
  instead of stretching the whole cluster. `@define-color`, the `--window-*` and
  `--headerbar-*` custom properties, named colours, GTK's `rgb(r g b / a)`,
  `hsl()`, `mix()`, `alpha()`, `shade()` and `color-mix(in srgb, ...)` are
  resolved; a value the file does not define, or a relative colour such as
  `oklab(from ...)`, stays with the Shell theme, and high contrast keeps its
  own accessible palette. The Shell's light, dark or high-contrast scheme
  selects the matching media block and re-reads the file on a switch;
- bottom corners are clipped by a shader on the client actor (removed in
  fullscreen and when maximized, where a window is square); the effect draws
  through its own buffer at the density the window is shown at, so a 1.25 or
  1.6667 monitor does not resample the content (Clutter's offscreen buffer
  would use `ceil(resource scale)`; this is the sharp path of RWC's
  `sharp-windows`). The shader masks the visible frame only;
- window shadow and outline: one non-reactive `ssd-frame-chrome` actor above
  each window paints every libadwaita `box-shadow` layer and the inner theme
  outline in a single analytic shader pass (`lib/windowChrome.js`), without
  per-layer actors, shadow textures or an offscreen buffer. The actor covers
  the decorated rect plus the shadow reach and only emits non-overlapping
  strips around the shadow and outline band, so the window interior is never
  shaded; it sits directly above the frame/client and below higher windows,
  and follows the decorated rect with a `BindConstraint`. Transparent shadow
  layers are dropped and the four-to-eight uniform slots cover the theme;
- CSD rounding: non-libadwaita client-side decorated windows get the same
  rounded-rectangle mask shader at the theme's window radius. The mask effect
  is clipped to the visible frame rect, so the app's square CSD shadow margin
  is neither buffered nor rendered, and the same kind of chrome actor draws
  the theme's rounded box-shadow and inner outline above the window.
  Maximized, tiled and fullscreen windows stay square. libadwaita and libhandy
  are detected from the process maps and left to round themselves; bare
  undecorated surfaces and frameless windows stay square. While Rounded Window
  Corners is enabled, that extension owns CSD rounding and this tracker stays
  out of its way; the `round-csd-windows` switch can turn the feature off;
- settings: chrome mode, titlebar height, corner radius, show
  title, content colour sampling, launch routing and a JSON per-app rule list
  (`{"glob": "*app*", "chrome": "border", "colors": false}`; `chrome` can be
  `full`/`none` or one of the five modes, and `colors: false` keeps the theme
  colours for that app) update the live chrome; the extension's preferences
  window (`prefs.js`, built by `lib/prefsWindow.js`) edits all of them, shows
  a short mode picker with a live drawing of the selected chrome (it
  follows the height, radius and light/dark choice), keeps the
  per-app rules as an add/remove list with a mode and a Sampled/Theme colour
  choice and a picker for the applications that are open now, can refresh the
  sampled colours, can drop the corner-radius override
  to follow libadwaita again, shows whether the readiness marker says the
  Shell frame is answering, and warns when Rounded Window Corners is loaded
  (the two extensions would draw the corners and shadow twice);
- `route-launches` (default on): while the listening decoration proxy answers
  `ssd-decoration-proxy --check --display wayland-ssd`, the extension sets
  `WAYLAND_DISPLAY` in the Shell process, so new application launches get the
  proxy. Only the Shell process changes; D-Bus activated services stay on
  Mutter. The previous display is restored when the socket disappears or
  stops answering (the check runs again every 30 s), the setting is turned
  off or the extension is disabled.

Tearing down a window must not call `Meta.Window` workspace methods: Mutter
asserts in `meta_window_get_workspaces()` once the workspace state is gone.
Use the client actor's visibility, `win.get_monitor()` and
`Meta.Workspace.get_work_area_for_monitor()` instead.

While enabled, the extension writes
`$XDG_RUNTIME_DIR/ssd-frame-shell-ready` and refreshes it every 30 s; the
decoration proxy withholds server-side decoration when that file is missing
or older than 90 s, so a client keeps its CSD instead of losing its chrome.
Next to it, `ssd-frame-windows.json` lists the open windows (title, class and
application id, and whether each one is decorated) for the preferences rule
picker; it is refreshed with the readiness marker and removed when the
extension is disabled.

Every SSD client is connected to the proxy socket and would lose its Wayland
display if the proxy exited. A user-initiated disable while SSD windows are
open is therefore intercepted before Shell disables the extension: a modal
dialog shows the managed applications in a scrollable list with each app's
icon, window title and executable path, and warns that they will be closed. Save work before continuing. Cancel keeps the extension
enabled; Close and Disable stops the proxy cleanly and closes the connected
clients; Reopen and Disable does the same and then relaunches the desktop
applications (through their desktop entries) on Mutter with client-side
decorations. Window-backed processes without a desktop entry are closed only.
With no managed SSD windows the disable proceeds directly and the proxy is
stopped cleanly.

GTK negotiates CSD once when a window is realized, so a running SSD window
cannot draw a client-side titlebar retroactively; the confirmation is the
clean way to stop it. A disable path that bypasses the settings prompt (for
example Shell shutdown, a session-mode change or another extension's rebase)
only detaches from the proxy: open SSD windows stay mapped without chrome and
regain their frame on the next enable with the same proxy, while new launches
get CSD from the restored Shell display or the readiness check.

Not implemented yet (see [`docs/shell-frame.md`](../docs/shell-frame.md)):

- fullscreen scanout is only checked as "effect off, frame hidden" in the
  headless shell, not on real hardware;
- monitor hotplug and the direct-scanout path still need the real session. A
  devkit shell in the live session checked the chrome at scale 1.3333 on the
  host GPU.

Rounded Window Corners Native adds its own shader effect and shadow to normal
windows. If it is enabled next to this extension, both effects apply to a
decorated window; blacklist the SSD applications in that extension's settings
or disable it while the Shell frame is in use.

## Architecture

`extension.js` only creates the `FrameTracker` on enable and destroys it on
disable. The code under `lib/` is split into small, explicit layers:

- `lib/tracker.js` is the composition root: it owns the window table, tag
  polling, stacking, button-layout and settings/per-app rules, and registers
  the features. Settings, theme, poll, sync and window events are forwarded
  through `TrackerContext`; features are disabled in reverse order.
- `lib/features/` holds the non-mode lifecycle pieces: `feature.js` (the
  `Feature` contract and `TrackerContext`), `styleWatcher.js`,
  `windowList.js`, `launchRoute.js`, `windowFullscreen.js`,
  `disableGuard.js`, `proxySession.js`, `csdRounder.js`,
  `workspaceAnimation.js` and `overviewMirror.js`. Their underlying
  implementations stay in the existing root modules (`adwaitaStyle.js`,
  `userStyle.js`, `proxyProcess.js`, `csdRounder.js`, `cloneSource.js` and
  so on); adding a feature means adding a file and registering it in
  `FEATURE_CLASSES` without growing `FrameTracker.destroy()` or its event
  handlers.
- `lib/frame.js` is the per-window orchestrator. It composes `FrameView`,
  the active `ChromeMode`, `Stylist`, the color/hover/drag/resize
  controllers, the fullscreen-to-window constraint and the window signal
  handlers. `_layout()`/`_layoutOnce()` stay synchronous with the existing
  reentrancy guard; the frame and chrome actors follow the client through
  `BindConstraint` offsets, and teardown never calls `Meta.Window`
  workspace methods.
- `lib/core/` is pure logic: `geometry.js` maps a plain `WindowState` to a
  `FrameDecision`, `mode.js` defines the `ChromeMode` contract and
  `modeRegistry.js` registers modes (unknown ids fall back to `always`).
- `lib/modes/` contains one file per chrome mode: `always.js`, `border.js`,
  `sliding.js`, `capsule.js` and `hoverTransparent.js`. A new mode adds a
  file and registers it in the registry.
- `lib/view/` contains `frameView.js` (actor tree and stable handles) and
  `stylist.js` (theme, sampled colors and state to actor styles).
- `lib/behavior/` contains `colorSampler.js`, `hoverController.js`,
  `dragController.js` and `resizeController.js`; modes describe state
  transitions while these controllers own timers, pointer dispatch and
  input grabs.
- Supporting modules remain focused: `windowChrome.js` (analytic shadow and
  outline actor), `windowControl.js`, `decorations.js`, `cloneSource.js`,
  `csdRounder.js`, `workspaceAnimation.js`, `overviewMirror.js`,
  `proxyProcess.js`, `userStyle.js` and its CSS parser pieces,
  `adwaitaStyle.js`, `contentColors.js`, `colourSample.js`,
  `windowColors.js`, `decorationEffect.js`, `sharpContentEffect.js` and
  `launchRoute.js`.

The test shell reads live frame state through one debug entry: frame actors
expose `actor._debug` (`view`, `window`, `frame`, `chrome`, `resizeLayer`,
`windowFullscreen`), `Frame.debugState()` returns the frame's geometry and
partition snapshot, and chrome/clone-source actors expose `_debug` with
`windowChrome` or the clone-group fields. There are no ad-hoc
`actor._ssd*` test hooks in the extension.

## Install

```sh
# build the bundled proxy, then install and enable the extension
cargo build --release --target x86_64-unknown-linux-musl -p ssd-decoration-proxy
extension/script/install.sh \
    --bin target/x86_64-unknown-linux-musl/release/ssd-decoration-proxy \
    --enable
extension/script/install.sh --uninstall

# A Shell that was started before the extension was installed does not pick up
# the new directory. Log out and back in once after the first install; then
# `extension/script/check-session.sh` should report the enabled extension and
# a fresh readiness marker.

# a package layout below /usr (no enabling, no compiled cache in a staging root):
extension/script/install.sh --system --prefix /usr --destdir /tmp/pkgroot \
    --bin target/x86_64-unknown-linux-musl/release/ssd-decoration-proxy

# the settings window:
gnome-extensions prefs window-tweaks@yilozt
```

`install.sh` copies the extension, its schema and `bin/ssd-decoration-proxy`
into the extension directory. The extension starts and supervises its proxy
itself; a confirmed disable stops it cleanly after listing the affected apps,
and a bypassing disable leaves it alive for connected SSD clients so they are
not silently killed. No systemd service, preset, login autostart entry or
helper is installed.
`--system` puts the extension in `$PREFIX/share/gnome-shell/extensions` and
the schema XML in `$PREFIX/share/glib-2.0/schemas` instead of a local
`schemas/` copy; the default schema source finds it after the distribution's
GLib trigger compiles the directory.

## Test

```sh
extension/script/smoke-test.sh       # 696 checks
extension/script/smoke-monitors.sh   # two virtual monitors, 8 checks
extension/script/smoke-scale.sh      # two monitors, 1/1.25/1.6667 scales, 19 checks
extension/script/smoke-hotplug.sh    # monitor unplug/re-plug, 13 checks
extension/script/smoke-rtl.sh        # forced RTL direction, 8 checks
gjs -m extension/script/test-geometry.gjs  # pure geometry, 132 checks
gjs -m extension/script/test-modes.gjs     # mode contract and registry, 186 checks
extension/script/latency-check.sh    # native vs the proxy route
extension/script/check-session.sh    # live session: extension, marker, route
```

It starts a private headless GNOME Shell (own D-Bus session, runtime dir and
Wayland socket) on a plain white test background, loads this extension next to
`extension/test/shell` (the input/screenshot test hook), runs the
decoration proxy around the bundled GTK client and checks:

- the proxy tags `ssd-frame:ssd` and the Shell decorates the window;
- the client is moved down by the titlebar height;
- a right click on the titlebar opens the Shell's window menu at the pointer,
  and its "Fullscreen to Window" entry keeps the fullscreen client at the
  window rect with the frame, rounded corners and the top panel, overlays a
  transparent hover titlebar for dragging and keeps the edge strips for
  resizing, expands it back to the monitor when the entry is turned off, and
  restores the moved window when the client leaves fullscreen; the same entry
  works for a CSD window (a dormant mode frame, the transparent hover bar as
  the drag handle and the CSD rounding shader kept in fullscreen);
- switching `chrome-mode` to border keeps a slim 16 px titlebar strip
  always visible above the client with three centred drag dots, which drags
  the window;
  switching to sliding keeps the strip free and slides the titlebar out on a
  top-edge hover; switching to capsule keeps it free and fades in the two
  split pills (icon with title over app name, window controls) on a top-edge hover; switching
  to hover-transparent overlays a transparent
  full-width titlebar revealed on a top-edge hover; switching back reserves
  the 37 px strip again;
- turning on `auto-colors` keeps the reserved strip for the client's dark blue
  fixed top edge, picks that colour, draws no separator, re-samples when the
  refresh token increases and restores the theme colours when turned off; a
  tab-bar top with a 44 % leading colour still counts as fixed, a lone odd
  sample is held until the next one agrees, and a photo-like or moving top
  keeps the reserved strip and theme titlebar; an app
  rule with `colors: false` keeps the theme colours, ignores a refresh and
  samples again when the rule is removed;
- the titlebar keeps the window radius instead of a theme headerbar radius,
  its left and right padding adds the theme's `window` padding, the compact
  titlebar stays 16 px tall and full width with centred dots, the glyph
  image keeps the theme's circle radius, the sampled rim keeps the theme
  outline's background shift, high contrast keeps a photo window reserved, and
  the eight resize handles carry the edge cursors;
- the colour tests pin the palette, the light/dark boundary, the colour
  arithmetic and the sampled-bar decision (solid, translucent and two-tone
  strips); the style parser pins the window radius/rim/shadow, headerbar
  shade, control sizes, spacing, hover, backdrop and theme images;
- the control layout follows `button-layout`: the tests switch to
  `close,minimize:appmenu` and check the two controls on the left, the title
  between them and the icon on the right, then restore the three-control
  icon-first order; the icon's outer margin matches the controls inset on
  the opposite side, a themed button carries the gtk.css background, radius,
  size and hover art, a GTK3 `button.titlebutton` rule is not painted, and a
  hovered control keeps its size without stretching its neighbours;
- all libadwaita shadow layers and the outline are compiled into one chrome
  actor and the shell logs no St "excess values in shadow definition" warning;
- flat sidebar + divider + content top edges are sampled in both LTR and RTL
  orientation, keep the reserved strip, paint the sampled sidebar, divider and
  content bands in the titlebar and inherit the divider colour; transparent
  subpixel padding and edge columns do not lose the partition, including at a
  fractional monitor scale after moving and resizing, and a same-colour side
  split by an internal 1 px separator folds into the side so the divider stays
  narrow;
- the sampled frame leaves the content's own colours untouched (a captured
  stage pixel, not just an actor state), so the chrome shader cannot tint the
  client again;
- a square CSD window gets the rounded mask and a single chrome actor with the
  theme shadow, its content stays inside the radius, and the captured corner
  pixels keep neither the content nor the corner text or a square shadow
  block; its chrome hides and returns in the same turn as the client actor
  across a workspace switch;
- a left/right or top/bottom half-tiled window, a maximized window and a
  snapped window all hide their titlebar; tiled and maximized windows draw a
  square frame and restore the radius when the flags clear;
- the reserved titlebar keeps its own background across the 1 px it extends
  over the content and draws the theme headerbar separator 1 px logical at its
  bottom; the gtk.css headerbar text colour drives the control circles, high
  contrast uses its border, and switching the Shell
  colour scheme re-reads the theme file and selects its light or dark palette
  (including an imported palette and a `var()` shadow), high contrast keeps
  its own palette, and an edit to gtk.css, an imported file or the libadwaita
  sheet itself is applied live;
- the same frame sits directly below its client; the revealed sliding bar and
  hover capsule pills stack above it, and the frame returns under the client
  when the capsule closes;
- the real-session check accepts the private shell (version, enabled
  extension, fresh marker, decorated window) and sees the extension's bundled
  proxy answering on wayland-ssd;
- a maximized window hides its titlebar and keeps its frame square;
- a normal window keeps minimize, maximize and close, while a modal dialog
  carries only the close control;
- dragging moves the window by the same delta as the pointer;
- disabling the extension releases the reserved strip and logs no error;
  re-enabling decorates the open window once more without moving it down by a
  second strip;
- the extension publishes the open windows next to the readiness marker for
  the preferences picker, marks the decorated ones and removes the list when
  it is disabled;
- double-click maximizes and hides the titlebar, and restore returns the
  reserved frame with its titlebar;
- dragging to the left edge snaps to the left half, switches the frame to
  overlay mode, hides the titlebar and shows the preview during the drag;
- the right edge and the top edge resize the window;
- the close button closes the client from the reserved titlebar;
- the extension installer writes the extension, bundled proxy and compiled
  schema under a temporary HOME and removes them on uninstall, with no
  systemd or autostart files;
- the extension starts its proxy on enable, restarts it after a crash, routes
  Shell launches while `route-launches` is on, intercepts a disable with a
  confirmation dialog listing the managed apps, keeps everything running on
  Cancel, stops the proxy and closes connected clients on Close and Disable,
  relaunches desktop apps on Reopen and Disable so they return as CSD, starts
  a fresh proxy on re-enable, and keeps the proxy alive on a bypassing disable;
- the proxy takes its upstream from `SSD_DECORATION_UPSTREAM`, refuses its own
  socket as upstream and can inherit a supervisor-owned socket;
- the preferences window builds, each row writes its key, the mode picker
  updates its description and preview drawing, all four previews render
  differently, the per-app rule editor adds, edits, switches and removes
  rules and its open-window picker adds a rule for an application class, and
  `gnome-extensions prefs` opens the installed window.

The latency check starts the same private shell and runs the raw presentation
probe twice: directly (native) and through the decoration proxy. The decorated
probe is tagged `ssd-frame:ssd`, so the chrome is active during the
measurement; the acceptance is p50 <= native + 1 ms and p95 <= native + 2 ms.

Screenshots, the shell log and the proxy log stay in
`${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-<name>/`. The tests never touch the
running desktop.
