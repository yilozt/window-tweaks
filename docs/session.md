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

On GNOME Shell 46–51 the extension supervises an X11 helper with its own
lifecycle when the `x11-decorations` setting is enabled (the default):

```sh
ssd-decoration-proxy --x11-decorations --exit-with-parent
```

The helper connects to Xwayland through `DISPLAY` and `XAUTHORITY`. It does
not proxy streams or own surfaces; it edits X11 properties on managed
top-level windows so Mutter drops its own frame and tags them so the Shell
draws the same frame it uses for Wayland windows. On GNOME Shell 49–51 Mutter
reads the `_NET_WM_WINDOW_TAG` property natively. On 46–48, where Mutter has
no X11 tag atom, the extension also gives the helper a connected tag-channel
descriptor (`SSD_FRAME_TAG_FD=3`) and the tag source matches the helper's
entries to X11 windows by exact client XID. The helper publishes XID-only
channel entries: `client=1`, `win=<client XID>`, `pid=0`, tag
`ssd-frame:ssd`, with no `app_id`, `title` or `geometry` metadata and no
X-Resource PID query. The client XID is read from the undocumented
`MetaWindowX11` GObject property `win.xwindow` (a number, not a
`get_xwindow()` method or the frame/toplevel XID), guarded with `try/catch`
only for X11 windows. There is no PID fallback for XID entries; an
unavailable XID is treated as 0 and cannot receive a channel tag, with no
NaN/undefined entering matching. `win.xwindow` is required for 46–48 XID
matching (verified GNOME 46–51); if it is unavailable on a future Shell,
46–48 X11 takeover should not be relied on without updating the extension
and helper. The helper entry's `win` is the client XID; the Wayland proxy's
`win` field remains its internal toplevel ID. A broken tag channel makes the
helper restore or leave Mutter's decoration and exit so the supervisor
restarts it with a fresh channel;
49–51 native property tags are unaffected. The helper reconciles existing
windows at startup and recovers original hints from
`_WINDOW_TWEAKS_ORIG_MOTIF` after a crash. The extension rescans open X11
windows whenever a helper becomes live, picking up transient dialogs opened
while the setting was off or the helper was unavailable, and restarts an
unexpectedly exited helper with bounded backoff.

The extension also gives the X11 helper a private line-based control channel
(`SSD_FRAME_CONTROL_FD=4`). When a Shell titlebar or a visible resize handle
overlaps the X11 client rectangle, the extension sends those rectangles as
`shape <xid> <count> <x> <y> <width> <height>...` commands and the helper
subtracts them from the client's `ShapeInput`, so presses reach the Shell
instead of the client surface underneath. While the active `bounds` spec has
proxy corner patches ready, the helper also subtracts the pixel rows outside
the rounded corner curve, using the same `round`, `squircle` or `continuous`
corner SDF as the renderer, so transparent corner pixels do not receive input;
a bounds clear, corner fallback, configure resize or helper restart
recomputes or restores that region. When no Shell rectangle or corner
exclusion is active, on release, on helper shutdown, and through
`--x11-restore`, the helper restores the client's original `ShapeInput`
region (or its default region) and deletes the `_WINDOW_TWEAKS_INPUT_SHAPE`
marker property recorded while an exclusion is active.

The same control channel carries the GPU decoration requests. A `decor`
command starts with `<xid> <actor_w> <actor_h> <offset_x> <offset_y>
<window_w> <window_h> <tl_radius> <tr_radius> <br_radius> <bl_radius>
<style> <texel_scale> <outline_r> <outline_g> <outline_b> <outline_a>
<outline_width> <shadow_opacity> <layer_count>` followed by eight tokens per
shadow layer (`<shape_x> <shape_y> <spread> <sigma> <rgba4>`). It may stop
there (19 + 8*layer_count tokens), append the 11 titlebar-background tokens
(`titlebar_visible height fill_rgba separator_rgba separator_height`), or
append those 11 plus the 12 title-text tokens:

`text_visible tx ty tw th color_r color_g color_b color_a font_size font_weight title_hex`
followed by button data: `button_count` (0–3), then 14 tokens per button:
`glyph state x y w h circle_r circle_g circle_b circle_a glyph_r glyph_g
glyph_b glyph_a`. `glyph` is 0 none, 1 minimize, 2 maximize, 3 restore, 4
close; `state` is 0 normal, 1 hover, 2 pressed. Button rects are signed logical
coordinates relative to the titlebar top-left (negative positions draw
clipped inside the titlebar) and colors are normalized RGBA. The extension
resolves circle/glyph colors from the theme control state (falling back to
the light/dark/high-contrast palette, matching St's fallback opacity rather
than dimming HC/fallback buttons for backdrop) and multiplies backdrop alpha
like themed St controls; it sends the optional button extension after a
title-hex token (a placeholder when hidden), while legacy base, +11, +22 and
+23 lines remain accepted. Non-themed buttons may use the fallback palette;
themed controls are drawn analytically only when they resolve to exactly one
pill fill (`9999px`) with no image art, `-gtk-icon-source`, explicit icon
size, background size, border, shadow, button/image padding or image margin;
image-filled controls also reject explicit button/image dimensions because
the St circle belongs to the image child rather than the full button.
Otherwise the button stays on its St actor instead of being approximated;
the request still carries that control in order with zero circle/glyph alpha
so metadata and mask indices stay stable.
Explicit `transparent` and zero-alpha glyph declarations are preserved as
transparent; only absent or unparsable colors use the fallback glyph color.
`tx/ty/tw/th` are logical pixels relative to the titlebar
top-left; colors are normalized RGBA; `title_hex` is lowercase UTF-8 hex
(empty when `text_visible=0`, whose omitted trailing token is also accepted
by the helper). Font size is clamped to 4–128 logical px and title/button
rect positions, width and height to bounded values (≤ 8192) in both the
extension and helper. Button count and glyph/state codes are validated; the
helper rejects malformed lengths/fields and caps titles at 1024 UTF-8 bytes
and control lines at 8192 bytes. `bounds` commands carry the rounded
ShapeBounding spec. The extension coalesces pending control updates per
window, spills overflow to a deferred queue that drains after the active queue,
and writes them asynchronously so render-channel backpressure cannot block the
Shell main loop. Pending entries and clear markers are retired only after a
write succeeds; control-channel failure restarts the helper and replays
authoritative state.

The helper returns GPU-rendered ARGB textures on the render channel
(`SSD_FRAME_RENDER_FD=5`) with a little-endian header: `WTRD`, version, kind
(0 shadow/outline, 1 titlebar, 2 status), XID, width, height, and—in version
2 (24 bytes)—flags. Version 1 headers (20 bytes, no flags) remain accepted
with flags taken as zero so an older helper falls back to St title/controls
instead of restarting. Bit 0 of the v2 flags is set only when the requested
title text was actually rasterized and composited into the titlebar texture;
bit 1 reports that at least one proxy button was painted; bits 2–4 carry a
per-button rendered mask in request order. The helper draws up to three
button pill/circle fills and analytic glyphs in the titlebar GLES shader
before the title text, using rounded-box SDFs so non-square controls match a
full pill radius, using the requested state colors. The helper computes the
per-button mask before uploading any button uniforms: a button is confirmed
only when its rect corners lie inside the titlebar's actual rounded shape
(using the selected corner style SDF), it is fully within the titlebar, and
it is not overlapped by a later visible button. Unconfirmed buttons are
omitted from the shader draw entirely and their mask bit stays clear, so the
St actor is the only painter. The extension keeps St control actors for
input/layout/accessibility but sets opacity 0 only for the buttons whose mask
bit confirms proxy pixels, restoring them per button on fallback or when a
style is not analytically representable; captured hover survives that
per-button fallback. The extension
updates button requests on focus/theme/layout and hover/press state changes
(including captured pointer motion for embedded X11 frames where
opacity-hidden controls cannot receive native hover). Pointer gating uses the
same visibility source as sync (`clientActor.visible`, window visibility and
`Main.overview.visible`), accepts picks owned by the frame/client or the same
`meta_window`, rejects Shell UI above the window, and only allows a Shell
background pick below the client when no higher overlapping window's client
or Shell frame actor covers the pointer; hover/pressed states stay consistent
during press-drag-off and release. Sliding, border/compact and capsule modes keep the full Shell
titlebar/St control fallback and clear cached proxy titlebar state when the
titlebar is hidden; clearing an absent titlebar texture creates no hidden
background actor. The extension keeps the St title label visible
until bit 0 confirms proxy title pixels exist. If a later titlebar/shadow
render fails, the helper sends a kind-2
status frame (zero width/height). The extension invalidates both proxy
textures (clearing the titlebar texture content, setting the proxy titlebar
inactive, and restoring the Shell chrome/titlebar effects plus the St title
label); no stale background or baked title pixels are retained. Kind-2 does
not auto-retry in a tight loop: the next decoration input change sends a fresh
request and reactivates the proxy on success (a helper restart also replays
active requests). Renderer initialization and render errors are not
permanently latched, so later requests retry. Render-channel writes are
bounded (5 s, checking poll revents and timeout); on write failure the helper
marks the render channel failed, runs normal X11 shutdown, and exits nonzero
for supervisor restart. The extension invalidates proxy textures when the
render stream closes or the helper exits.

On pure X11 GNOME Shell 46-48, hovering a focused window's resize handle also
temporarily adds that handle to the Shell stage input region through
`Main.layoutManager.trackChrome`. The stage window then receives the pointer
and its cursor shows the edge resize shape before a button press; leaving,
hiding, losing focus or destroying the handle untracks it. Wayland/XWayland
and GNOME Shell 49+ are unchanged.

The setting is exposed in the preferences window. Turning it off stops an
active helper and restores its windows; the helper does not start or connect
to Xwayland while off. Transient X11 dialogs are watched for Shell takeover
only while `x11-decorations` is enabled and a live helper is available; when
the helper starts or restarts, open X11 windows are rescanned so a dialog
opened while the setting was off or the helper was unavailable is taken
over. Turning it on starts the helper, which reconciles and takes over open
X11 windows. The helper connects when it starts, so enabling
`x11-decorations` starts Xwayland in sessions that would otherwise launch it
only for the first X11 client and keeps it resident; users who do not want
X11/XWayland decorations can turn the setting off.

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

The extension creates a connected descriptor pair for the Wayland proxy on
every supported Shell and passes one end as descriptor 3 with
`SSD_FRAME_TAG_FD=3`. On GNOME Shell 46–48, which lacks
`xdg_toplevel_tag_manager_v1` and the X11 tag atom, the X11 helper also gets a
channel when enabled; multiple channels coexist. The enabled X11 helper
additionally receives a separate descriptor 4 with
`SSD_FRAME_CONTROL_FD=4` for ShapeInput exclusion commands. On 49–51 the
Wayland channel does not carry decoration tags; it carries the proxy's
per-toplevel client PID and identity metadata so the Shell can inspect the
real Wayland client process for built-in rules (`Meta.Window.get_pid()`
reports the proxy's PID).
The children write versioned newline-delimited JSON frames (a full snapshot
first, then change-only incremental updates) with their live entries. Each
publisher wakes its writer from channel activity rather than polling idle,
and incremental frames carry only dirty entries without cloning or diffing
the whole map. Wayland proxy entries carry the proxy PID (what Mutter reports
for proxied surfaces), the client PID read with `SO_PEERCRED`, app-id, title
and geometry; X11 helper entries are XID-only (`client=1`, `win=<client
XID>`, `pid=0`, tag `ssd-frame:ssd`) with null `app_id`, `title` and
`geometry` metadata. The Wayland publisher and parser still require a
positive client PID; the helper uses a distinct XID publisher that permits
`pid=0`. The channels and their latest entries live in the extension's
module-level supervisor, so they survive a disable/re-enable while the child
stays alive; the tracker subscribes to the cache. Wayland entries match
`Meta.Window` by proxy PID with app-id/title and geometry tie-breaks; X11
helper entries use the channel's `matchBy: 'xid'`
mode and match `entry.win` exactly to the window's client XID with no PID
fallback. Channel updates are incremental and rematch only affected entries;
XID updates do not expand to same-PID siblings. Title/WM_CLASS changes on
XID-matched X11 windows do not trigger snapshot/rematch or channel frames.
Exact XID matching keeps the Shell frame steady through title and WM_CLASS
changes; only a genuine release or CSD transition drops it. Configure events
reuse cached eligibility without re-reading window properties; the helper
publishes no tag frames for title, class or configure changes.
Entries disappear when a window is destroyed, its client disconnects, or its
channel closes; a restarted child gets a fresh channel. An X11 helper crash
closes its channel and clears its tags immediately; the supervisor restarts
the helper with a fresh channel, and disable still runs the one-shot restore.
GNOME Shell 49+ uses native protocol and X11 property tags for decorations;
the Wayland proxy's metadata channel still provides the client PID behind
proxied Wayland windows, while the X11 helper needs no channel.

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
closes those clients. The X11 helper is not a display: stopping it clears its
tags and restores the X11 decoration hints so Mutter's own decorations return
to open X11 windows, and X11 clients stay running. A live helper restores on
SIGTERM; like the one-shot restore it reads the current `_MOTIF_WM_HINTS`,
restores the backup only while the hints are still helper-forced, and
preserves client-authored hints written while the helper was running or
queued. If the helper is already dead, was SIGKILLed, has a restart pending
or is force-exited after hanging, the supervisor still runs the one-shot
`ssd-decoration-proxy --x11-restore`. The restore scans client lists and the
root window's children for windows carrying `_WINDOW_TWEAKS_ORIG_MOTIF`; it
restores the original hints only when the current `_MOTIF_WM_HINTS` are still
helper-forced, and otherwise preserves hints changed by the client while the
helper was dead or stopped, deleting the tag and backup. Invalid backups are
cleaned up without overwriting unmarked client hints. The restore is
idempotent and leaves windows without a backup untouched. The supervisor
force-exits a hung restore after a timeout, keeps a failed or timed-out
restore pending, blocks helper startup, and retries with bounded backoff; a
re-enable waits for a successful restore before starting a new helper. A
helper crash while enabled restarts and reconciles from
`_WINDOW_TWEAKS_ORIG_MOTIF` directly without forcing a one-shot restore first.
A manual disable while Wayland SSD windows are open is intercepted before the
Shell disables the extension.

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
X11 windows even after a helper crash or kill. Re-enabling waits for any
pending restore to succeed, then starts a new X11 helper that reconciles open
X11 windows and, on 46–48, gets a new tag channel.

## Degradation and compatibility

- Extension missing, disabled or older than the Shell: the proxy advertises no
  decoration protocols and applies no tag before the client's first commit. A
  client that can use CSD does so; others stay undecorated.
- X11/XWayland takeover is supported on GNOME Shell 46–51 when the
  `x11-decorations` setting is on, the bundled `ssd-decoration-proxy` binary
  is executable, `DISPLAY` is available, and the helper is running. On 49–51
  Mutter reads `_NET_WM_WINDOW_TAG` natively; on 46–48 the helper publishes
  XID-only channel entries (`client=1`, `win=<client XID>`, `pid=0`, tag
  `ssd-frame:ssd`, null `app_id`/`title`/`geometry`) and the Shell matches
  `entry.win` exactly to the client XID from the undocumented
  `MetaWindowX11` GObject property `win.xwindow` (a number, not
  `get_xwindow()`, not frame/toplevel XID; guarded `try/catch` only for X11
  windows; no PID fallback; unavailable XID 0 never matches). `win.xwindow`
  is required for 46–48 XID matching (verified GNOME 46–51); if unavailable
  on a future Shell, X11 windows cannot receive a channel tag and 46–48
  takeover should not be relied on without updating the extension/helper.
  The helper performs no X-Resource PID query and publishes no
  app_id/title/geometry metadata. A broken helper tag channel restores or
  leaves Mutter's decoration and exits for supervisor recovery, while 49–51
  native property tags are unaffected. The helper takes over normal and dialog
  windows at least 120×80, including transient dialogs with a resolving
  `WM_TRANSIENT_FOR` parent that Mutter classifies as
  skip-taskbar; normal windows and non-transient dialogs with explicit
  skip-taskbar, override-redirect and other window types stay untouched. The
  extension watches transient X11 dialogs only while `x11-decorations` is
  enabled and a live helper is available; when the helper starts or restarts,
  open X11 windows are rescanned so dialogs opened while it was off or
  unavailable are taken over. X11 CSD/frameless (`decorations=0`) windows
  keep using the CSD rounder where applicable, and a window released back to
  CSD at runtime is picked up by the rounder again. `_MOTIF_WM_HINTS` is
  parsed strictly: only the `_MOTIF_WM_HINTS` type, 32-bit format and exactly
  five words are read; any other type, format or length is treated as absent
  intent, so the helper may override it and restore deletes the property
  rather than recreating the malformed value.
- The Shell keeps the X11 frame while `ssd-frame:ssd` remains, so runtime
  hint rewrites do not flicker the chrome; clearing the tag is the lifecycle
  signal. If the helper hangs and a client makes Mutter decorate the window
  while the tag remains, the Shell drops its frame after a short grace timeout
  to avoid stacking a second titlebar. On 46–48 a helper crash closes its tag
  channel and clears its published tags immediately; on 49–51 the restarted
  helper or one-shot restore reconciles the native property tag.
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
