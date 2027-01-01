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
tagged windows. On GNOME Shell 46–51 the same binary also runs as an
[X11 helper](#x11-helper) for existing X11/XWayland windows.

## Use

In normal use the Shell extension owns the proxy. It starts the bundled
`bin/ssd-decoration-proxy` with `--listen wayland-ssd --exit-with-parent` and
forwards to Mutter's original display. The proxy listens on
`$XDG_RUNTIME_DIR/wayland-ssd` and exits with the Shell. On GNOME Shell 46–51
the extension also starts the X11 helper with `--x11-decorations
--exit-with-parent` and its own lifecycle when the `x11-decorations` setting
is on (the default). Turning the setting off stops and restores an active
helper; turning it on starts a helper and reconciles open X11 windows.
X11/XWayland takeover requires `DISPLAY`, the executable binary and a running
helper process.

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

### Tag channel

Mutter implements `xdg_toplevel_tag_manager_v1` and reads the X11
`_NET_WM_WINDOW_TAG` atom only from GNOME Shell 49, so 46–48 need a side
channel for tags. The Shell extension creates a connected AF_UNIX socket pair
for the Wayland proxy on every supported Shell and for the X11 helper on
46–48, passes one end as descriptor 3 with `SSD_FRAME_TAG_FD=3`, and closes
its copy after the spawn. Multiple channels can coexist. On 49+ the Wayland
channel is metadata-only: it carries the client PID read with `SO_PEERCRED`
and toplevel identity so the Shell can inspect the real client process for
built-in rules, while decoration tags travel through the native protocol.

Each publisher keeps its live entries in memory and a dedicated writer
thread coalesces change-only updates into newline-delimited JSON frames with
a version field; the writer waits on channel activity instead of polling
idle and sends incremental frames containing only dirty entries. Wayland
proxy frames have this shape:

```
{"version":1,"proxy_pid":123,"full":true,"entries":[...]}
{"version":1,"proxy_pid":123,"full":false,"entries":[...],"removed":[[4,9]]}
```

Each entry carries a tag plus its identity and geometry. A Wayland proxy
entry includes the proxy PID (what `Meta.Window.get_pid()` reports for
proxied surfaces), the client PID read with `SO_PEERCRED`, the toplevel
app-id, title and `xdg_surface.set_window_geometry` rectangle; its `win` field
is an internal toplevel ID, not an XID. The X11 helper uses the same newline
JSON protocol with XID-only entries: `client=1`, `win=<client XID>`, `pid=0`,
tag `ssd-frame:ssd`, and null `app_id`/`title`/`geometry` metadata; its `win`
field is the client XID. The helper performs no X-Resource PID query. The
Wayland publisher and parser still require a positive client PID; the helper
uses a distinct XID publisher that permits `pid=0`. The extension matches
Wayland entries to `Meta.Window` by proxy PID, then app-id/title and geometry
as tie-breakers. On the 46–48 X11 helper channel it uses `matchBy: 'xid'` and
matches `entry.win` exactly to the client XID read from the undocumented
`MetaWindowX11` GObject property `win.xwindow` (a number, not
`get_xwindow()`, not the frame or toplevel XID; guarded `try/catch` only for
X11 windows). There is no PID fallback for XID entries; unavailable XID 0
never matches, with no NaN/undefined entering matching. `win.xwindow` is
required for 46–48 XID matching (verified GNOME 46–51); if unavailable on a
future Shell (XID 0), X11 windows cannot receive a channel tag and 46–48
takeover should not be relied on without updating the extension/helper. A
broken tag channel makes the helper leave or restore Mutter's decoration and
exit so the supervisor can restart it with a fresh channel; 49–51 native
property tags are unaffected. Title/WM_CLASS/configure changes never
republish helper tag frames; on 49–51 the native tag needs no metadata
refresh. Exact XID matching keeps the Shell frame steady across
title and WM_CLASS changes; title/WM_CLASS changes on XID-matched X11 windows
do not trigger snapshot/rematch or channel frames; only a genuine release or
CSD transition drops it. Configure events reuse cached eligibility without
re-reading every window property. Channel updates are incremental and rematch
only affected entries; XID updates do not expand to same-PID siblings.

A client disconnect or toplevel destroy removes entries immediately, and a
closed channel or dead child drops that child's entries. The extension
subscribes to the channel cache, so re-enabling the extension while the
Wayland proxy stays alive restores existing windows without a proxy restart;
a crashed Wayland proxy is restarted with a fresh channel. On 46–48 an X11
helper crash closes its channel and clears its tags immediately; the
supervisor restarts the helper with a fresh channel, and disable still runs
the one-shot restore. GNOME Shell 49+ uses native protocol and X11 property
tags for decorations; the Wayland proxy channel remains active for client-PID
metadata, and the X11 helper needs no channel.

## X11 helper

On GNOME Shell 46–51 the binary also runs as an X11 decoration helper:

```sh
ssd-decoration-proxy --x11-decorations --exit-with-parent
```

It connects to Xwayland's X display through `DISPLAY` and `XAUTHORITY`. It is
an ordinary X11 client, not a window manager, and only changes properties on
managed top-level windows; it does not proxy or render the X11 stream. On
GNOME Shell 49–51 it writes `_NET_WM_WINDOW_TAG`, which Mutter reads natively;
on 46–48 Mutter has no X11 tag atom, so the helper also publishes its tags
over a tag channel (see Tag channel above). Takeover requires the setting
enabled, an executable `ssd-decoration-proxy` binary, `DISPLAY` and a running
helper; otherwise X11 windows keep Mutter's decorations.

An X11 window is eligible when it has a normal, dialog or modal type, is at
least 120×80, and `_MOTIF_WM_HINTS` does not request `decorations=0`.
Transient dialogs (`_NET_WM_WINDOW_TYPE_DIALOG` or modal with a resolving
`WM_TRANSIENT_FOR` parent) qualify even when Mutter classifies them as
skip-taskbar. A parent resolves when the direct `WM_TRANSIENT_FOR` target is a
managed client and walking that chain neither loops back to the window,
revisits a window nor exceeds the depth limit. A missing `WM_TRANSIENT_FOR`
property, or a 0 or root parent, ends an intermediate chain as valid; a
missing or malformed direct target, a target outside the managed clients, a
cycle or an over-depth chain is unresolved. Normal windows and non-transient
dialogs with explicit `_NET_WM_STATE_SKIP_TASKBAR`, override-redirect windows
and other window types stay untouched. The Shell watches transient X11
dialogs for takeover only while `x11-decorations` is enabled and a live
helper is available; when the helper starts or restarts, the Shell rescans
open windows so a dialog opened while the setting was off or the helper was
unavailable is still picked up.
`_MOTIF_WM_HINTS` is read only with the `_MOTIF_WM_HINTS` property type,
32-bit format and exactly five words. A property with another type, format
or length is treated as absent intent rather than an error: the window can
still be taken over, and the helper deletes the malformed value on release
instead of recreating it. `_GTK_FRAME_EXTENTS` is not used to infer CSD. For
each eligible window the helper:

1. backs up the original `_MOTIF_WM_HINTS` in `_WINDOW_TWEAKS_ORIG_MOTIF`;
2. writes `_MOTIF_WM_HINTS` with `decorations=0`, so Mutter destroys its own
   X11 frame and `Meta.Window.decorated` becomes false;
3. sets `_NET_WM_WINDOW_TAG=ssd-frame:ssd`.

Mutter reads both as live property changes. The helper writes
`_NET_WM_WINDOW_TAG` on every supported GNOME Shell version; on 49–51 the
existing native tag source sees the tag through `Meta.Window.get_tag()`,
while on 46–48 the Shell matches the helper's XID-only tag-channel entries to
the X11 window by exact client XID (`entry.win` against the client XID from
`win.xwindow`). The Shell extension draws the same frame, reserved titlebar,
modes, controls, rounded corners/shadow and colour sampling as for a Wayland
window. The client remains a normal `Meta.Window`/XWayland surface, so input,
focus, overview and workspace
clones, drag, resize, maximize, tile and fullscreen reuse the existing paths.
When a Shell titlebar or visible resize handle overlaps the client rectangle,
the extension sends those rectangles over the control channel and the helper
subtracts them from the client's `ShapeInput`. While the active `bounds` spec
has proxy corner patches ready, the helper also subtracts the pixel rows
outside the rounded corner curve for the selected `round`, `squircle` or
`continuous` corner style, so clicks on transparent corner pixels do not reach
the X11 client; a bounds clear, corner fallback, configure resize or helper
restart recomputes or restores that region. Clearing all exclusions, releasing
the window, shutting down, or `--x11-restore` restores the original input
shape and removes the `_WINDOW_TWEAKS_INPUT_SHAPE` marker. The control channel
also carries `bounds` ShapeBounding requests and `decor` GPU decoration requests
(shadow/outline plus the optional titlebar background and title-text tokens:
`text_visible tx ty tw th rgba font_size font_weight title_hex`). New requests
append optional button data after the title-hex token: `button_count` (0–3)
then 14 tokens per `glyph state x y w h circle_rgba glyph_rgba`, where glyph
is 0 none/1 minimize/2 maximize/3 restore/4 close, state is 0 normal/1
hover/2 pressed, and rects are signed logical coordinates relative to the
titlebar (negative positions clip inside the titlebar). Legacy
base/+11/+22/+23 lines stay accepted. Lines are newline-delimited and capped
at 8192 bytes; titles are capped at 1024 UTF-8 bytes, font sizes are clamped
to 4–128 logical px, and title/button rect coordinates and sizes are bounded;
malformed button counts/codes/fields are rejected. The helper renders title
glyphs with cosmic-text and up to three button pill/circle fills and analytic
glyphs in the GLES titlebar shader before the title text; non-square controls
use a full-radius rounded-box SDF. Version-2 24-byte render headers (`WTRD`,
kind, XID, width, height, flags) report bit 0 for rendered title text, bit 1
for any rendered proxy button, and bits 2–4 for the per-button rendered mask;
legacy 20-byte version-1 headers are accepted with zero flags so older helpers
fall back to St title/controls. The mask is computed before painting and is
conservative: a button is confirmed only when its rect is fully inside the
titlebar, all four rect corners lie inside the rounded titlebar shape (using
the selected corner SDF), and it is not overlapped by a later visible button.
Unconfirmed buttons are left out of the shader draw so their St actor is the
only painter. When no glyphs can be rendered the titlebar background is
still returned with the text flag clear and the Shell keeps its St title
label; the extension hides St button visuals with opacity 0 only for
mask-confirmed proxy buttons. Themed controls fall back to their St actor
unless they resolve to exactly one pill fill (`9999px`) with no image art,
icon sources, icon/background sizes, borders, shadows, button/image padding
or image margin, and image-filled controls also reject explicit button/image
dimensions; unsupported controls still travel in request order with zero
proxy colors so mask indices stay stable. Explicit transparent/zero-alpha
glyph colors are preserved and only absent/unparsable colors use the
fallback. The extension gates
pointer hover/presses by the same visibility as sync (`clientActor.visible`,
window visibility, `Main.overview.visible`) and frame/client or same-window
pick ownership, rejecting Shell UI above the window while allowing a lower
Shell background pick when no higher overlapping window covers the pointer.
Input/layout/accessibility actors stay live and restore on fallback; sliding
and border/compact modes use the full Shell fallback. If a
titlebar/shadow render errors after a previous success, the helper sends a
kind-2 status frame (zero width/height). The extension drops both proxy
textures (no stale titlebar background or baked title glyphs remain), restores
the Shell titlebar effect and St title fallback, and reactivates on a later
successful render. The next decoration input change retries; kind-2 does not
loop on its own. Renderer initialization/render failures are not permanently
latched, so later requests retry. Render-channel writes have a 5 s deadline
and check poll revents; a failed or timed-out write marks the channel failed,
runs the normal X11 shutdown, and exits nonzero so the supervisor restarts the
helper and the extension invalidates proxy textures on render-stream close or
helper exit.

Release reverses the order: clear the tag, then restore the original hints
(or delete the property if the client had none), then delete the backup. A
client that changes `_MOTIF_WM_HINTS` at runtime releases or reacquires the
takeover; if it sets `decorations=0`, the helper clears the tag and restores
the hints. On a graceful SIGTERM shutdown the helper reads the current
`_MOTIF_WM_HINTS` too: it restores the backup only while the hints are still
helper-forced and preserves client-authored hints written while it was
running or queued, matching the one-shot restore. The Shell keeps its frame
while `ssd-frame:ssd` remains, so runtime hint rewrites do not flicker the
chrome; clearing the tag is the lifecycle signal, and a window released to
CSD at runtime is re-adopted by the CSD rounder where applicable. If the
helper hangs and a client makes Mutter decorate the window while the SSD tag
remains, the Shell drops its frame after a short grace timeout so it does not
stack a second titlebar. On startup the helper reconciles existing windows.
After a crash it recovers the original hints from
`_WINDOW_TWEAKS_ORIG_MOTIF` and reconciles again. On 46–48 a helper crash
also closes its tag channel, clearing its tags immediately; the supervisor
restarts the helper with a fresh channel. The Shell extension restarts an
unexpectedly exited helper with bounded backoff.

X11 CSD/frameless windows (`decorations=0`) are left untouched and keep using
the existing CSD rounder where applicable. Override-redirect windows (menus,
popups, docks), normal windows and non-transient dialogs with explicit
skip-taskbar, and other window types are ignored; transient dialogs with a
resolving parent are the exception described above.

### Restore

`ssd-decoration-proxy --x11-restore` is a one-shot mode that connects to
Xwayland through `DISPLAY`/`XAUTHORITY` and restores the windows protected by
`_WINDOW_TWEAKS_ORIG_MOTIF` without running a helper. It scans both
`_NET_CLIENT_LIST`/`_NET_CLIENT_LIST_STACKING` and the root window's children,
so withdrawn or unmapped windows carrying a backup are included.

For each window with a valid backup, the restore reads the current
`_MOTIF_WM_HINTS`. While the current hints are the helper-forced value it
deletes `_NET_WM_WINDOW_TAG`, restores the original `_MOTIF_WM_HINTS` (or
deletes the property when there was none), and deletes the backup. If the
client changed `_MOTIF_WM_HINTS` while the helper was dead or stopped, the
current hints are preserved as the client's intent: the tag and backup are
deleted without overwriting the newer hints with the old decoration. A
malformed backup is cleaned up by deleting the tag and backup and removing
`_MOTIF_WM_HINTS` only when the current hints carry the helper's forced
marker; unmarked client hints are preserved. Windows without a backup are
untouched, and the operation is idempotent.

On stop or disable, a live helper restores on SIGTERM first. The extension
supervisor also runs `--x11-restore` when the helper is dead, was SIGKILLed,
has a restart pending or was force-exited after hanging, so X11 windows
regain Mutter's decoration even after a helper crash or kill. The restore
runs with `--exit-with-parent`; the supervisor force-exits a restore that
hangs after a timeout, keeps a failed or timed-out restore pending and retries
it with bounded backoff, and re-enabling waits for a successful restore
before starting a new helper. While still enabled, a crashed helper is
restarted to reconcile from `_WINDOW_TWEAKS_ORIG_MOTIF` directly without
forcing a one-shot restore first.

## Environment

| Variable | Effect |
| --- | --- |
| `SSD_DECORATION_UPSTREAM` | Mutter's display for `--listen`; defaults to `WAYLAND_DISPLAY` |
| `SSD_DECORATION_POLICY` | `gtk-default` or `explicit` |
| `SSD_DECORATION_REQUIRE_SHELL` | `0` skips the extension readiness check |
| `SSD_FRAME_READY_PATH` | readiness marker path override for a test shell |
| `SSD_DECORATION_NO_TAG` | do not set `xdg_toplevel_tag` or publish entries on any tag channel |
| `SSD_FRAME_TAG_FD` | inherited tag channel descriptor (3) passed by the extension to the Wayland proxy on every Shell and to the X11 helper on GNOME Shell 46–48 |
| `SSD_FRAME_CONTROL_FD` | inherited X11 helper control descriptor (4) carrying `shape`, `bounds` and `decor` commands |
| `SSD_DECORATION_DECISION_FILE` | write the latest JSON decision for a toplevel |
| `SSD_DECORATION_CHILD_DEBUG` | keep the client's stdout and stderr attached |
| `DISPLAY`, `XAUTHORITY` | X11 helper and `--x11-restore`: Xwayland display and authentication cookie |

Readiness is checked when each client connects. The extension writes
`$XDG_RUNTIME_DIR/ssd-frame-shell-ready` and refreshes it; while the marker is
missing or stale the proxy withholds both decoration globals and the tag
manager so clients keep client-side decorations. See
[`../../docs/session.md`](../../docs/session.md).

## Limits

- The headless container image installs `fonts-dejavu-core` so proxy title
  glyph integration tests always have at least one system sans-serif font.

- X11/XWayland takeover requires GNOME Shell 46–51, the `x11-decorations`
  setting enabled, the executable `ssd-decoration-proxy` binary, `DISPLAY`
  and a running helper; otherwise X11 windows keep Mutter's decorations.
- On GNOME Shell 46–48, X11 helper entries are XID-only (`client=1`,
  `win=<client XID>`, `pid=0`, tag `ssd-frame:ssd`, null metadata) and the
  Shell matches `entry.win` exactly to client XID read from the undocumented
  `MetaWindowX11` GObject property `win.xwindow` (a number, not
  `get_xwindow()`, not the frame or toplevel XID; guarded `try/catch` only for
  X11 windows; no PID fallback; unavailable XID 0 never matches, with no
  NaN/undefined). `win.xwindow` is required for 46–48 XID matching (verified
  GNOME 46–51); if unavailable on a future Shell (XID 0), X11 windows cannot
  receive a channel tag and 46–48 takeover should not be relied on without
  updating the extension/helper. The helper performs no X-Resource PID query
  and publishes no `app_id`/`title`/`geometry` metadata. A broken helper tag
  channel restores or leaves Mutter's decoration and exits for helper
  recovery; 49–51 native property tags are unaffected.
- The X11 helper is an ordinary X11 client and cannot preempt Mutter's
  `MapRequest`, so a newly mapped window may briefly show Mutter's frame
  before the property changes settle.
- Proxy title text uses cosmic-text's sans-serif family and system fallback
  fonts; the resolved St/theme `font-family` is not yet carried over the
  control channel, so unusual custom title fonts may render with the closest
  system sans-serif match. Missing glyphs keep the titlebar background and
  leave the St title label visible through the status flag.
- X11 CSD classification follows `_MOTIF_WM_HINTS` only: `decorations=0`
  means the client keeps its own chrome, and `_GTK_FRAME_EXTENTS` is not
  used. Only the `_MOTIF_WM_HINTS` type, 32-bit format and exactly five words
  are interpreted; any other property is treated as absent intent.
- Wine under X11/XWayland has not been tested with the X11 helper.
- On GNOME Shell 46–48, Wayland proxy matching requires the proxy PID the
  Shell sees for proxied surfaces and an app-id/title/geometry combination
  that identifies each window of that proxy; two identical windows of one
  process with different tags can only be distinguished by geometry. External
  proxies started without the inherited descriptor cannot deliver channel
  tags on 46–48. X11 helper entries match by exact client XID, so same-PID or
  duplicate-title sibling windows are distinguished without PID heuristics.
- A KDE-only frameless window cannot be distinguished from a default-titlebar
  window under `gtk-default`; both are tagged SSD.
- Wine detection expects the default `.exe` `app_id`.
- Decoration decisions are made per toplevel at creation time. Connections are
  not migrated when the extension is enabled or disabled.
