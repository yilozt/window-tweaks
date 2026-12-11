# SSD Frame — Shell extension

**Status: P0 spike.** It draws a real titlebar for windows tagged
`ssd-frame:ssd` by [`apps/ssd-decoration-proxy`](../apps/ssd-decoration-proxy)
and leaves every other window a normal Mutter window. The client is not
wrapped, resized by a nested compositor, or rendered through an offscreen
texture: content latency stays native.

Current behaviour:

- the titlebar reserves a 37 px strip: the client window is moved down once
  when the tag appears;
- icon, title, minimize/maximize/close (St actors), double-click maximize,
  manual titlebar drag;
- frame follows the window on move/resize, hides in the overview, when
  minimized, maximized or fullscreen, and when the window is on another
  workspace;
- no decoration effect, no libadwaita colours, no rounded bottom corners yet.

Not implemented yet (see [`docs/shell-frame.md`](../docs/shell-frame.md)):

- max/tile policy: a maximized window currently loses its titlebar; tiled
  windows overlap their neighbours; the top edge cannot resize;
- the decoration proxy always advertises SSD, even when this extension is
  missing (readiness handshake);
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
- double-click maximizes and hides the frame, restoring brings it back;
- the close button closes the client.

Screenshots, the shell log and the proxy log stay in
`${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-<name>/`. The test never touches the
running desktop.
