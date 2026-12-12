# SSD Frame — Shell extension

**Status: P0-P4, P6 and P7 implemented; the real-session scanout check is open.**
It draws a real titlebar for windows tagged
`ssd-frame:ssd` by [`apps/ssd-decoration-proxy`](../apps/ssd-decoration-proxy)
and leaves every other window a normal Mutter window. The client is not
wrapped, resized by a nested compositor, or rendered through an offscreen
texture: content latency stays native.

Current behaviour:

- normal windows: the titlebar reserves a 37 px strip, and the client is
  moved down once when the tag appears;
- `chrome-mode=border`: no strip and no titlebar; a 1 px frame follows the
  client rect, all four content corners are rounded and the frame has no
  shadow; hovering the top edge fades in a small icon-and-controls cluster at
  the top right, which drags the window and carries minimize/maximize/close,
  so the compact mode needs no keyboard (Super+drag still works, and the edge
  strips resize it);
- `chrome-mode=sliding`: the same compact outline, with a hidden titlebar that
  slides down over the content when the pointer reaches the top edge and
  retracts when the pointer leaves the bar; the frame clips the bar to the
  window while it retracts, so the hidden part is never painted outside the
  window; the revealed bar drags, maximizes and closes like the reserved one;
  with the Shell's animations off it appears and retracts at once;
- `chrome-mode=capsule`: the same compact outline, with the titlebar drawn as a
  centred pill floating over the top of the content; it fades in when the
  pointer reaches the top edge or the pill and fades out when it leaves both
  (at once with the Shell's animations off);
- `auto-colors`: the titlebar and the compact border take a tint from the
  window content, sampled once when the frame appears (the window actor is
  painted to a small pixbuf and averaged); the preferences window refreshes
  the sample on demand; the sampled brightness picks the
  dark or light chrome with matching text. It overrides a gtk.css headerbar
  colour and adds a subtle sampled rim in place of the libadwaita window
  outline; only the frame shadow follows the Shell theme;
- windows with no room above them (tiled, or moved to the work-area top): the
  frame switches to an overlay strip above the content instead of pushing it
  under the panel; a drag that pulls such a window away from the top edge
  reserves the strip in the same motion, so the bar stays under the pointer;
- maximized windows: the title and window controls move into the top panel
  (focused window, primary monitor) and the frame hides; a frame that stays
  on a maximized window (unfocused, another monitor, or panel merging off) is
  square, a natively tiled window is square too, and a titlebar at the
  work-area top is flush with the panel edge;
- icon, title, minimize/maximize/close (St actors) with
  Minimize/Maximize/Restore/Close accessible names, double-click maximize,
  manual titlebar drag by pointer delta, and edge snapping: a drag near a
  monitor edge shows a preview and lands on the half or quarter, while the
  top edge maximizes; a dialog or transient child carries only the close
  control, and a window the compositor cannot minimize or maximize drops
  those buttons, as libadwaita hides them;
- invisible strips on all four edges and corners start a native resize grab;
  the top strip sits on the titlebar's outer edge, so the whole decorated
  window resizes like one surface;
- frame follows the window on move/resize, hides in the overview, when
  minimized, fullscreen, off the active workspace, and when the client actor
  is hidden; a monitor unplug or re-plug re-lays the frames and clamps the
  window's old monitor number before it reaches Mutter's scale and work-area
  getters;
- chrome follows the Shell's colour scheme (light, dark, high contrast) with
  libadwaita headerbar colours and its 1 px headerbar separator; a focused
  window uses the headerbar colour and a backdrop window
  `headerbar_backdrop_color` (the window background) with its title, icon and
  controls faded to 50 %, as libadwaita fades the window handle; the window
  controls draw libadwaita's control circle in the headerbar text colour
  (10 %, 15 % on hover, 30 % while pressed) with a high-contrast ring, so a
  close button is not red; a short gjs probe reads the installed
  libadwaita stylesheet for the default radius (15 px), its three-layer
  window shadow, the light and dark headerbar palette and separator colour,
  and `~/.config/gtk-4.0/gtk.css` can override
  `window_bg_color`, `window_fg_color`, `headerbar_bg_color`,
  `headerbar_fg_color`, `headerbar_backdrop_color`,
  `accent_bg_color`/`accent_color`, `--window-radius`, a per-corner
  `window.csd { border-radius }` and `window.csd { box-shadow }`; the user
  file may `@import` its palette (every file read is watched), and
  `@define-color`, the `--window-*`/`--headerbar-*` custom properties, named
  colours, GTK's `rgb(r g b / a)`, `hsl()`, `mix()`, `alpha()`, `shade()` and
  `color-mix(in srgb, ...)` are resolved; an import can carry a light or dark
  media query. The light, dark or high-contrast
  media block is selected from the Shell's scheme and the file is read again
  on a scheme switch; a value the file does not define, or a relative colour
  such as `oklab(from ...)`, stays with the Shell theme, and high contrast
  keeps its own palette;
- bottom corners are clipped by a shader on the client actor, with a 1 px
  outline and a shadow from the frame actor (removed in fullscreen and when
  maximized, where a window is square); each libadwaita shadow layer is drawn
  by its own child actor, because St drops all but the first layer of a
  box-shadow; the outline colour comes from the installed libadwaita
  `outline` (raised in high contrast), so the rim follows the Shell theme even
  without a user gtk.css;
- settings: chrome mode, titlebar height, corner radius, panel merge, show
  title, content colour sampling, launch routing and a JSON per-app rule list
  (`{"glob": "*app*", "chrome": "border", "colors": false}`; `chrome` can be
  `full`/`none` or one of the four modes, and `colors: false` keeps the theme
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

## Install

```sh
extension/script/install.sh            # copies into ~/.local/share
extension/script/install.sh --enable   # and enables the extension
extension/script/install.sh --uninstall

# A Shell that was started before the extension was installed does not pick up
# the new directory. Log out and back in once after the first install; then
# `extension/script/check-session.sh` should report the enabled extension and
# a fresh readiness marker.

# a package layout below /usr (no enabling, no compiled cache in a staging root):
extension/script/install.sh --system --prefix /usr --destdir /tmp/pkgroot

# extension + proxy + helper + user socket/service + login setup entry:
apps/ssd-decoration-proxy/script/install-session.sh --no-enable

# the settings window:
gnome-extensions prefs ssd-frame@local
```

`--system` puts the extension in `$PREFIX/share/gnome-shell/extensions` and
the schema XML in `$PREFIX/share/glib-2.0/schemas` instead of a local
`schemas/` copy; the default schema source finds it after the distribution's
GLib trigger compiles the directory. The session installer passes the same
prefix and staging root through when it stages the package layout.

## Test

```sh
extension/script/smoke-test.sh       # 376 checks
extension/script/smoke-monitors.sh   # two virtual monitors, 9 checks
extension/script/smoke-scale.sh      # two monitors, 1/1.25/1.6667 scales, 19 checks
extension/script/smoke-hotplug.sh    # monitor unplug/re-plug, 13 checks
extension/script/smoke-rtl.sh        # forced RTL direction, 8 checks
extension/script/latency-check.sh    # native vs the proxy route
extension/script/check-session.sh    # live session: extension, marker, route
```

It starts a private headless GNOME Shell (own D-Bus session, runtime dir and
Wayland socket), loads this extension next to
`extension/test/shell` (the input/screenshot test hook), runs the
decoration proxy around the bundled GTK client and checks:

- the proxy tags `ssd-frame:ssd` and the Shell decorates the window;
- the client is moved down by the titlebar height;
- switching `chrome-mode` to border gives the strip back to the client and
  opens a small icon-and-controls cluster on a top-edge hover, which drags
  the window;
  switching to sliding keeps the strip free and slides the titlebar out on a
  top-edge hover; switching to capsule keeps it free and fades the pill in on
  a top-edge hover; switching back reserves it again;
- turning on `auto-colors` samples the client's dark blue content, picks the
  dark chrome, draws the sampled frame rim, re-samples when the refresh token
  increases and restores the theme colours and the libadwaita rim when turned
  off; an app rule with `colors: false` keeps the
  theme colours, ignores a refresh and samples again when the rule is removed;
- the colour derivation tests pin the palette, the light/dark boundary and
  the colour arithmetic, and the style parser pins the libadwaita radius,
  shadows, window outline, headerbar shade and the control contrast choice;
- each libadwaita shadow layer has its own actor and the shell logs no St
  "excess values in shadow definition" warning;
- a half-maximized (natively tiled) window draws a square frame and restores
  its radius when the flags clear;
- the titlebar carries the libadwaita headerbar separator and the gtk.css
  headerbar text colour drives the control circles; high contrast drops the
  separator for its border and restores it afterwards; switching the Shell
  colour scheme re-reads the theme file and selects its light or dark palette
  (including an imported palette and a `var()` shadow), high contrast keeps
  its own palette, and an edit to gtk.css or an imported file is applied
  live;
- the same frame sits directly below its client, the revealed sliding bar and
  the compact cluster above it, and the frame returns under the client when
  the cluster closes;
- the real-session check accepts the private shell (version, enabled
  extension, fresh marker, decorated window) and leaves the proxy route for a
  session whose socket exists;
- the panel title appears for a maximized focused window, clears when
  panel-merge is turned off and comes back when it is turned on;
- a normal window keeps minimize, maximize and close, while a modal dialog
  carries only the close control;
- dragging moves the window by the same delta as the pointer;
- disabling the extension releases the reserved strip and logs no error;
  re-enabling decorates the open window once more without moving it down by a
  second strip;
- the extension publishes the open windows next to the readiness marker for
  the preferences picker, marks the decorated ones and removes the list when
  it is disabled;
- double-click maximizes, the panel title takes over and restore returns the
  frame;
- dragging to the left edge snaps to the left half, switches the frame to
  overlay mode and shows the preview during the drag;
- the right edge and the top edge resize the window;
- the close button closes the client (from the overlay strip);
- the session installer writes the user socket, service, login setup entry,
  proxy, helper and compiled extension under a temporary HOME, then enables
  and uninstalls them through fake `systemctl`/`gnome-extensions`;
- the proxy takes its upstream from `SSD_DECORATION_UPSTREAM`, refuses its own
  socket as upstream and serves clients from a systemd-activated socket;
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
