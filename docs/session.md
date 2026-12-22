# Session lifecycle

The GNOME Shell extension is the only owner of the decoration proxy. There is
no systemd user service, socket activation, preset or login autostart entry.

## Starting the proxy

On enable, the extension captures Mutter's original Wayland display before
launch routing changes the Shell environment. It then starts the bundled proxy
with that display as upstream:

```sh
ssd-decoration-proxy --listen wayland-ssd --exit-with-parent
```

The proxy listens on `$XDG_RUNTIME_DIR/wayland-ssd` (or the configured session
display), forwards clients to Mutter and exits when GNOME Shell exits. The
extension watches the child, restarts it with bounded backoff if it crashes,
and stops or detaches it on disable as described below.

## Readiness

The extension writes `$XDG_RUNTIME_DIR/ssd-frame-shell-ready` while it is
enabled and refreshes it periodically. The proxy checks this marker when a
client connects and withholds the decoration protocols and tag manager while
the marker is missing or stale, so a client connecting during a disabled
period keeps its client-side decoration.

Next to the marker, the extension publishes `ssd-frame-windows.json`: the open
windows with title, class, application id and whether each is decorated. The
preferences rule picker uses that list so a rule can start from a live
application. Both files are removed on disable.

For GNOME Shell 46–48, which lacks `xdg_toplevel_tag_manager_v1`, the
extension creates a connected descriptor before spawning the proxy, passes one
end as descriptor 3 and sets `SSD_FRAME_TAG_FD=3`. The proxy writes versioned
newline-delimited JSON frames (a full snapshot first, then incremental
updates) with its live toplevel entries. The channel and its latest entries
live in the extension's module-level supervisor, so they survive a
disable/re-enable while the proxy stays alive; the tracker subscribes to the
cache and matches entries to `Meta.Window` by the proxy PID (what Mutter
reports for proxied surfaces), app-id/title and geometry. Entries disappear
when a toplevel is destroyed, its client disconnects, or the channel closes;
a crashed proxy is restarted with a fresh channel. GNOME Shell 49+ uses native
protocol tags, so no channel data is created or read.

Existing connections are never migrated. A proxy started before the extension
keeps serving; clients connecting after enable are decorated without a
restart.

## Launch routing

With `route-launches` enabled, the extension sets `WAYLAND_DISPLAY=wayland-ssd`
in the Shell process once the proxy socket is ready. New application launches
from the Shell then go through the proxy. Only the Shell process changes;
D-Bus activated services stay on Mutter.

A proxy started by the extension's own supervisor is followed through its
child lifecycle: after the initial readiness handshake, the supervisor's live
process is the liveness signal, so no periodic `--check` subprocess is spawned
while it stays alive. Proxy spawn/exit events and `route-launches` changes
re-evaluate routing immediately, with a slow socket fallback timer for missed
external changes. An external proxy (not owned by the supervisor) still gets
the `--check` Wayland round-trip probe and failure recovery.

If the socket disappears or the proxy stops answering, or the setting is
turned off, the original Shell display is restored.

## Lock screen

The extension declares `session-modes: ["user", "unlock-dialog"]`, so it stays
enabled when GNOME Shell pushes the lock-screen session mode. Frames, chrome,
the fullscreen-to-window constraint and its window rect survive the lock
instead of being torn down and rebuilt. On unlock the tracker drops the cached
offscreen buffers of every content effect and forces a relayout, so rounded
corners and shadows repaint immediately without waiting for a resize.

## Disabling the extension

The proxy is the Wayland display of every connected SSD client, so stopping it
closes those clients. A manual disable while SSD windows are open is
intercepted before the Shell disables the extension.

A modal dialog lists the managed applications in a scrollable list with each
app's icon, window title and executable path, and warns that they will close:

- **Cancel** keeps the extension and proxy untouched.
- **Close and Disable** sends SIGTERM to the proxy, closes connected clients
  and removes the socket.
- **Reopen and Disable** does the same, then relaunches desktop applications
  through their desktop entries so they reconnect to Mutter as CSD clients.
  Window-backed processes without a desktop entry are only closed.

With no managed SSD windows, disable proceeds directly and stops the proxy.

GTK negotiates CSD once when a window is realized, so a running SSD window
cannot switch to a client-side titlebar in place. The confirmation dialog is
the clean way to stop it.

A disable that bypasses the confirmation prompt, such as Shell shutdown, a
session-mode change or another extension rebasing this one, only detaches. The
proxy stays alive, open clients stay mapped without chrome, and new clients
negotiate CSD because the readiness marker is gone. Re-enabling reuses the
surviving proxy and decorates open windows again.

## Degradation and compatibility

- Extension missing, disabled or older than the Shell: the proxy advertises no
  decoration protocols and applies no tag before the client's first commit. A
  client that can use CSD does so; others stay undecorated.
- X11 and Xwayland windows are out of scope; only Wayland toplevels are tagged.
- The extension supports GNOME Shell 46–51. Shell version differences live at
  the `extension/lib/compat/` boundary, with stateful fallbacks owned by
  `behavior/`, `features/` and `core/`; on GNOME Shell 46–50 Fullscreen to
  Window is not registered because it needs
  `Meta.ExternalConstraintInfo.set_rect()` (GNOME Shell 51+). Other features
  remain available. An unsupported Shell gets no SSD chrome, not a nested
  fallback.
- Wine's Wayland driver paints its own Win32 frame and is tagged CSD, so the
  Shell does not add a second titlebar. Wine under Xwayland is not tagged.
