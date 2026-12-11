# SSD Frame — Shell extension

**Status: P1 work in progress.** It draws a real titlebar for windows tagged
`ssd-frame:ssd` by [`apps/ssd-decoration-proxy`](../apps/ssd-decoration-proxy)
and leaves every other window a normal Mutter window. The client is not
wrapped, resized by a nested compositor, or rendered through an offscreen
texture: content latency stays native.

Current behaviour:

- normal windows: the titlebar reserves a 37 px strip, and the client is
  moved down once when the tag appears;
- windows with no room above them (tiled, or moved to the work-area top): the
  frame switches to an overlay strip above the content instead of pushing it
  under the panel;
- maximized windows: the title and window controls move into the top panel
  (focused window, primary monitor) and the frame hides;
- icon, title, minimize/maximize/close (St actors), double-click maximize,
  manual titlebar drag by pointer delta, and edge snapping: a drag near a
  monitor edge shows a preview and lands on the half or quarter, while the
  top edge maximizes;
- invisible strips on all four edges and corners start a native resize grab;
  the top strip sits on the titlebar's outer edge, so the whole decorated
  window resizes like one surface;
- frame follows the window on move/resize, hides in the overview, when
  minimized, fullscreen, off the active workspace, and when the client actor
  is hidden;
- chrome follows the Shell's colour scheme (light, dark, high contrast) with
  libadwaita headerbar colours; there is still no decoration effect, no
  `gtk.css` resolution and no rounded bottom corners.

Tearing down a window must not call `Meta.Window` workspace methods: Mutter
asserts in `meta_window_get_workspaces()` once the workspace state is gone.
Use the client actor's visibility, `win.get_monitor()` and
`Meta.Workspace.get_work_area_for_monitor()` instead.

While enabled, the extension writes
`$XDG_RUNTIME_DIR/ssd-frame-shell-ready` and refreshes it every 30 s; the
decoration proxy withholds server-side decoration when that file is missing
or older than 90 s, so a client keeps its CSD instead of losing its chrome.

Not implemented yet (see [`docs/shell-frame.md`](../docs/shell-frame.md)):

- max/tile policy: a maximized window currently loses its titlebar; tiled
  windows overlap their neighbours; the top edge cannot resize;
- per-corner radius/shadow/outline shader, style from libadwaita and
  `~/.config/gtk-4.0/gtk.css`, light/dark/high-contrast;
- dialogs, per-app rules, settings, real-session packaging.

## Test

```sh
extension/script/smoke-test.sh
```

It starts a private headless GNOME Shell (own D-Bus session, runtime dir and
Wayland socket), loads this extension next to
`extension/test/shell` (the input/screenshot test hook), runs the
decoration proxy around the bundled GTK client and checks:

- the proxy tags `ssd-frame:ssd` and the Shell decorates the window;
- the client is moved down by the titlebar height;
- dragging moves the window by the same delta as the pointer;
- double-click maximizes, the panel title takes over and restore returns the
  frame;
- dragging to the left edge snaps to the left half, switches the frame to
  overlay mode and shows the preview during the drag;
- the right edge and the top edge resize the window;
- the close button closes the client (from the overlay strip).

Screenshots, the shell log and the proxy log stay in
`${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-<name>/`. The test never touches the
running desktop.
