# ssd-decoration-proxy

The decoration proxy of the Shell-frame backend. In its default Wayland mode
it sits between a client and Mutter and does three things:

1. advertises `zxdg_decoration_manager_v1` and the legacy KDE
   `org_kde_kwin_server_decoration_manager`;
2. answers decoration negotiation according to the configured policy;
3. tags each toplevel so the GNOME Shell extension knows whether to draw
   chrome, through `xdg_toplevel_tag_manager_v1` on GNOME Shell 49+ and an
   inherited tag channel on GNOME Shell 46–48.

Everything else is forwarded to Mutter unchanged. The proxy does not render,
buffer frames or own client surfaces. The client remains a normal Mutter
window, and the `window-tweaks@yilozt` extension draws the chrome around
tagged windows. On GNOME Shell 49–51 the same binary also runs as an
[X11 helper](#x11-helper) for existing X11/XWayland windows.

## Use

In normal use the Shell extension owns the proxy. It starts the bundled
`bin/ssd-decoration-proxy` with `--listen wayland-ssd --exit-with-parent` and
forwards to Mutter's original display. The proxy listens on
`$XDG_RUNTIME_DIR/wayland-ssd` and exits with the Shell. On GNOME Shell 49–51
the extension also starts the X11 helper with `--x11-decorations
--exit-with-parent` and its own lifecycle when the `x11-decorations` setting
is on (the default). Turning the setting off stops and restores an active
helper; turning it on starts a helper and reconciles open X11 windows.

For development, run a listening proxy manually or wrap one program:

```sh
WAYLAND_DISPLAY=wayland-0 ssd-decoration-proxy --listen wayland-ssd &
WAYLAND_DISPLAY=wayland-ssd gtk4-demo

# one-program mode on a private socket
tests/run-proxy.sh -- gtk4-demo
```

A liveness probe performs a real Wayland round trip before callers point
clients at the socket:

```sh
ssd-decoration-proxy --check --display wayland-ssd
```

## Decoration policy

`SSD_DECORATION_POLICY` selects what the synthetic globals advertise:

| Value | KDE `default_mode` | Tagged SSD |
| --- | --- | --- |
| `gtk-default` (default) | `SERVER` | a KDE-only window relying on the default, or an explicit xdg/KDE server-side request; a client that bound xdg-decoration and created no object is frameless |
| `explicit` | `CLIENT` | only an explicit request (`request_mode=SERVER` or xdg `set_mode(SERVER_SIDE)`) |

GTK3/GTK4 negotiate through the KDE protocol; Qt, Chromium and SDL3 use
`zxdg_decoration_manager_v1`.

Wine's Wayland driver implements no decoration protocol and paints its own
Win32 non-client frame into the surface. It uses a PE executable name
(`*.exe`) as `app_id` and reports a zero-origin geometry, so such toplevels are
tagged `ssd-frame:csd` to avoid a second titlebar. A later Wine `app_id`
reopens an inferred origin decision; explicit protocol decisions stay locked.

## Tags

A toplevel has one tag:

| Tag | Meaning |
| --- | --- |
| `ssd-frame:ssd` | the client asked for or accepted server-side decoration |
| `ssd-frame:csd` | the client keeps client-side decoration, including Wine's own frame |
| `ssd-frame:none` | no decoration request or a frameless toplevel |

The Shell extension decorates only `ssd-frame:ssd`.
`SSD_DECORATION_NO_TAG=1` disables tagging for debugging.

### Tag channel (GNOME Shell 46–48)

Mutter implements `xdg_toplevel_tag_manager_v1` only from GNOME Shell 49, so
46–48 need a side channel. The Shell extension creates a connected AF_UNIX
socket pair before spawning the proxy, passes one end as descriptor 3 and
sets `SSD_FRAME_TAG_FD=3`; the parent closes its copy after the spawn.

The proxy keeps its live toplevels in memory and a dedicated writer thread
coalesces changes into newline-delimited JSON frames with a version field:

```
{"version":1,"proxy_pid":123,"full":true,"entries":[...]}
{"version":1,"proxy_pid":123,"full":false,"entries":[...],"removed":[[4,9]]}
```

Each entry carries the proxy PID, the client PID read with `SO_PEERCRED`, the
toplevel app-id, title, `xdg_surface.set_window_geometry` rectangle and tag.
Because a proxied Wayland surface belongs to the proxy's connection as far as
Mutter is concerned, `Meta.Window.get_pid()` returns the proxy PID; the
extension matches entries to windows by that PID, app-id/title, and geometry
as a tie-breaker. A client disconnect or toplevel destroy removes entries
immediately, and a closed channel or dead proxy drops that proxy's entries.
The extension subscribes to the channel cache, so re-enabling the extension
while the proxy stays alive restores existing windows without a proxy restart;
a crashed proxy is restarted with a fresh channel. GNOME Shell 49+ uses the
native protocol tag and no channel data is created.

## X11 helper

On GNOME Shell 49–51 the binary also runs as an X11 decoration helper:

```sh
ssd-decoration-proxy --x11-decorations --exit-with-parent
```

It connects to Xwayland's X display through `DISPLAY` and `XAUTHORITY`. It is
an ordinary X11 client, not a window manager, and only changes properties on
managed top-level windows; it does not proxy or render the X11 stream. GNOME
Shell 46–48 has no X11 tag atom, so the helper is not used there and X11
windows remain untouched.

An X11 window is eligible when it has a normal, dialog or modal type, is at
least 120×80, and `_MOTIF_WM_HINTS` does not request `decorations=0`.
Transient dialogs (`_NET_WM_WINDOW_TYPE_DIALOG` or modal with a resolving
`WM_TRANSIENT_FOR` parent) qualify even when Mutter classifies them as
skip-taskbar. Normal windows with `_NET_WM_STATE_SKIP_TASKBAR`,
override-redirect windows and other window types stay untouched. A cyclic or
broken `WM_TRANSIENT_FOR` chain is treated as unresolved.
`_MOTIF_WM_HINTS` is accepted only with the `_MOTIF_WM_HINTS` property type and
exactly five 32-bit words; malformed properties are ignored, and
`_GTK_FRAME_EXTENTS` is not used to infer CSD. For each eligible window the
helper:

1. backs up the original `_MOTIF_WM_HINTS` in `_WINDOW_TWEAKS_ORIG_MOTIF`;
2. writes `_MOTIF_WM_HINTS` with `decorations=0`, so Mutter destroys its own
   X11 frame and `Meta.Window.decorated` becomes false;
3. sets `_NET_WM_WINDOW_TAG=ssd-frame:ssd`.

Mutter reads both as live property changes. The existing native tag source
sees the tag through `Meta.Window.get_tag()`, and the Shell extension draws
the same frame, reserved titlebar, modes, controls, rounded corners/shadow and
colour sampling as for a Wayland window. The client remains a normal
`Meta.Window`/XWayland surface, so input, focus, overview and workspace
clones, drag, resize, maximize, tile and fullscreen reuse the existing paths.

Release reverses the order: clear the tag, then restore the original hints
(or delete the property if the client had none), then delete the backup. A
client that changes `_MOTIF_WM_HINTS` at runtime releases or reacquires the
takeover; if it sets `decorations=0`, the helper clears the tag and restores
the hints. The Shell keeps its frame while `ssd-frame:ssd` remains, so runtime
hint rewrites do not flicker the chrome; clearing the tag is the lifecycle
signal. On startup the helper reconciles existing windows. After a crash it
recovers the original hints from `_WINDOW_TWEAKS_ORIG_MOTIF` and reconciles
again. The Shell extension restarts an unexpectedly exited helper with
bounded backoff.

X11 CSD/frameless windows (`decorations=0`) are left untouched and keep using
the existing CSD rounder where applicable. Override-redirect windows (menus,
popups, docks), normal skip-taskbar windows and other window types are
ignored; transient dialogs are the exception described above.

### Restore

`ssd-decoration-proxy --x11-restore` is a one-shot mode that connects to
Xwayland through `DISPLAY`/`XAUTHORITY` and restores the windows protected by
`_WINDOW_TWEAKS_ORIG_MOTIF` without running a helper. For each window with a
valid backup it deletes `_NET_WM_WINDOW_TAG`, restores the original
`_MOTIF_WM_HINTS` (or deletes the property if there was none), then deletes
the backup. A malformed backup is cleaned up by deleting the tag and backup
and removing the forced `_MOTIF_WM_HINTS` so Mutter's default decoration
applies. Windows without a backup are untouched, and the operation is
idempotent.

On stop or disable, a live helper restores on SIGTERM first. The extension
supervisor also runs `--x11-restore` when the helper is dead, was SIGKILLed,
has a restart pending or was force-exited after hanging, so X11 windows
regain Mutter's decoration even after a helper crash or kill.

## Environment

| Variable | Effect |
| --- | --- |
| `SSD_DECORATION_UPSTREAM` | Mutter's display for `--listen`; defaults to `WAYLAND_DISPLAY` |
| `SSD_DECORATION_POLICY` | `gtk-default` or `explicit` |
| `SSD_DECORATION_REQUIRE_SHELL` | `0` skips the extension readiness check |
| `SSD_FRAME_READY_PATH` | readiness marker path override for a test shell |
| `SSD_DECORATION_NO_TAG` | do not set `xdg_toplevel_tag` or publish entries on the tag channel |
| `SSD_FRAME_TAG_FD` | inherited tag channel descriptor passed by the extension (3) |
| `SSD_DECORATION_DECISION_FILE` | write the latest JSON decision for a toplevel |
| `SSD_DECORATION_CHILD_DEBUG` | keep the client's stdout and stderr attached |
| `DISPLAY`, `XAUTHORITY` | X11 helper and `--x11-restore`: Xwayland display and authentication cookie |

Readiness is checked when each client connects. The extension writes
`$XDG_RUNTIME_DIR/ssd-frame-shell-ready` and refreshes it; while the marker is
missing or stale the proxy withholds both decoration globals and the tag
manager so clients keep client-side decorations. See
[`../../docs/session.md`](../../docs/session.md).

## Limits

- X11/XWayland takeover needs GNOME Shell 49+; 46–48 leave X11 windows
  under Mutter's own decorations.
- The X11 helper is an ordinary X11 client and cannot preempt Mutter's
  `MapRequest`, so a newly mapped window may briefly show Mutter's frame
  before the property changes settle.
- X11 CSD classification follows `_MOTIF_WM_HINTS` only: `decorations=0`
  means the client keeps its own chrome, and `_GTK_FRAME_EXTENTS` is not
  used.
- Wine under X11/XWayland has not been tested with the X11 helper.
- On GNOME Shell 46–48, fallback matching requires a client PID visible to
  the proxy and an app-id/title/geometry combination that identifies each
  window of that client; two identical windows of one process with different
  tags can only be distinguished by geometry. External proxies started
  without the inherited descriptor cannot deliver fallback tags on 46–48.
- A KDE-only frameless window cannot be distinguished from a default-titlebar
  window under `gtk-default`; both are tagged SSD.
- Wine detection expects the default `.exe` `app_id`.
- Decoration decisions are made per toplevel at creation time. Connections are
  not migrated when the extension is enabled or disabled.
