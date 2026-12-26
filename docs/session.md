# Session lifecycle

The GNOME Shell extension is the only owner of the Wayland decoration proxy
and the X11 helper. There is no systemd user service, socket activation,
preset or login autostart entry.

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

On GNOME Shell 49–51 the extension supervises an X11 helper with its own
lifecycle when the `x11-decorations` setting is enabled (the default):

```sh
ssd-decoration-proxy --x11-decorations --exit-with-parent
```

The helper connects to Xwayland through `DISPLAY` and `XAUTHORITY`. It does
not proxy streams or own surfaces; it edits X11 properties on managed
top-level windows so Mutter drops its own frame and the existing native tag
source sees `ssd-frame:ssd`. It reconciles existing windows at startup and
recovers original hints from `_WINDOW_TWEAKS_ORIG_MOTIF` after a crash. The
extension restarts it with bounded backoff on unexpected exit.

The setting is exposed in the preferences window. Turning it off stops an
active helper and restores its windows; the helper does not start or connect
to Xwayland while off. Turning it on starts the helper, which reconciles and
takes over open X11 windows. The helper connects when it starts, so enabling
`x11-decorations` starts Xwayland in sessions that would otherwise launch it
only for the first X11 client and keeps it resident; users who do not want
X11/XWayland decorations can turn the setting off. GNOME Shell 46–48 has no
X11 tag atom, so no X11 takeover runs there and X11 windows remain untouched.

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
D-Bus activated services stay on Mutter. Routing applies to Wayland clients
only; X11 clients keep using Xwayland's display, and the X11 helper acts on
their windows in place.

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

The Wayland proxy is the display of every connected SSD client, so stopping it
closes those clients. The X11 helper is not a display: stopping it restores
the original X11 tags and hints so Mutter's own decorations return to open
X11 windows, and X11 clients stay running. A live helper restores on SIGTERM.
If the helper is already dead, was SIGKILLed, has a restart pending or is
force-exited after hanging, the supervisor still runs the one-shot
`ssd-decoration-proxy --x11-restore`. The restore is idempotent and leaves
windows without a backup untouched. A manual disable while Wayland SSD
windows are open is intercepted before the Shell disables the extension.

A modal dialog lists the Wayland proxy-managed applications in a scrollable
list with each app's icon, window title and executable path, and warns that
they will close. X11 windows are not listed because they stay open:

- **Cancel** keeps the extension and its running decoration processes
  untouched.
- **Close and Disable** sends SIGTERM to the Wayland proxy, closes connected
  clients and removes the socket. It also stops the X11 helper and restores
  Mutter decorations to open X11 windows without closing X11 clients.
- **Reopen and Disable** does the same, then relaunches desktop applications
  through their desktop entries so they reconnect to Mutter as CSD clients.
  Window-backed processes without a desktop entry are only closed. The
  relaunch covers the Wayland proxy-managed applications; X11 clients stay
  open.

With no managed Wayland SSD windows, disable proceeds directly and stops the
Wayland proxy and, when running, the X11 helper.

GTK negotiates CSD once when a window is realized, so a running SSD window
cannot switch to a client-side titlebar in place. The confirmation dialog is
the clean way to stop it.

A disable that bypasses the confirmation prompt, such as Shell shutdown, a
session-mode change or another extension rebasing this one, only detaches the
Wayland proxy. The proxy stays alive, open clients stay mapped without chrome,
and new clients negotiate CSD because the readiness marker is gone. Re-enabling
reuses the surviving proxy and decorates open windows again.

The X11 helper does not detach: every disable, including a bypassing or
session-mode disable, stops it and runs the one-shot restore when needed, so
original X11 tags and hints return and Mutter's decorations come back to open
X11 windows even after a helper crash or kill. Re-enabling starts a new X11
helper that reconciles open X11 windows.

## Degradation and compatibility

- Extension missing, disabled or older than the Shell: the proxy advertises no
  decoration protocols and applies no tag before the client's first commit. A
  client that can use CSD does so; others stay undecorated.
- X11/XWayland takeover requires GNOME Shell 49–51; Mutter 46–48 has no X11
  tag atom and leaves X11 windows untouched. On 49–51 the helper takes over
  normal and dialog windows at least 120×80, including transient dialogs that
  Mutter classifies as skip-taskbar, and parses `_MOTIF_WM_HINTS` strictly.
  X11 CSD/frameless (`decorations=0`), normal skip-taskbar, override-redirect
  and other window types stay untouched; CSD windows keep using the existing
  CSD rounder where applicable.
- The X11 helper is an ordinary X11 client and cannot preempt Mutter's
  `MapRequest`, so a newly mapped window may briefly show Mutter's frame
  before the property changes settle.
- The extension supports GNOME Shell 46–51. Shell version differences live at
  the `extension/lib/compat/` boundary, with stateful fallbacks owned by
  `behavior/`, `features/` and `core/`; on GNOME Shell 46–50 Fullscreen to
  Window is not registered because it needs
  `Meta.ExternalConstraintInfo.set_rect()` (GNOME Shell 51+). Other features
  remain available where the Shell provides the APIs they need. An unsupported
  Shell gets no SSD chrome, not a nested fallback.
- Wine's Wayland driver paints its own Win32 frame and is tagged CSD, so the
  Shell does not add a second titlebar. Wine under X11/XWayland has not been
  verified with the X11 helper; X11 CSD classification follows
  `_MOTIF_WM_HINTS`.
