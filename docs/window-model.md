# Window model and geometry

A tagged window keeps its normal Mutter client rectangle. The frame reserves a
titlebar strip above it and draws the surrounding chrome in the Shell.

X11/XWayland windows use the same model after the X11 helper takes them over
on GNOME Shell 46–51 while `x11-decorations` is enabled. Clearing
`_MOTIF_WM_HINTS` decorations makes Mutter destroy its own X11 frame, so
`Meta.Window.decorated` becomes false and the Shell frame wraps the same
client rectangle. The reserved titlebar is added above that client rectangle
and the client is moved down for the reserved strip exactly as for a Wayland
window; no X11 frame border remains to offset. Transient X11 dialogs with a
resolving `WM_TRANSIENT_FOR` parent are taken over under the same model and
get the same frame geometry when a live helper is available; the Shell
rescans open windows when the helper starts or restarts, so a dialog opened
while the setting was off or the helper was unavailable is picked up. On
GNOME Shell 49–51 Mutter reads `_NET_WM_WINDOW_TAG` natively; on 46–48 the
helper publishes XID-only entries (`client=1`, `win=<client XID>`, `pid=0`,
tag `ssd-frame:ssd`, null `app_id`/`title`/`geometry`) over its tag channel
and the Shell matches each entry's `win` exactly to the X11 window's client
XID, read from the undocumented `MetaWindowX11` GObject property
`win.xwindow` (a number, not `get_xwindow()`, not frame/toplevel XID; guarded
`try/catch` only for X11 windows; no PID fallback; XID 0 never matches).
`win.xwindow` is required for 46–48 XID matching (verified GNOME 46–51); if
unavailable on a future Shell, X11 windows cannot receive a channel tag and
46–48 takeover should not be relied on without updating the extension/helper.
The helper performs no X-Resource PID query and publishes no
`app_id`/`title`/`geometry` metadata, and publishes no tag frames for title,
class or configure changes. The Shell keeps its frame while `ssd-frame:ssd`
remains, so a runtime hint rewrite does not flicker it; title/WM_CLASS
changes on XID-matched X11 windows do not trigger snapshot/rematch or channel
frames, exact XID matching keeps the frame steady through title and WM_CLASS
changes, and only a genuine release or CSD transition drops it. If the helper
hangs and Mutter decorates the window while the tag remains, the Shell drops its
frame after a short grace timeout to avoid a double titlebar; when the
takeover releases, the window returns to CSD rounding where applicable.

## Reserved titlebar

```
outer frame rect  = client rect expanded by border and shadow margins
titlebar          = above the client content, height H
client origin     = frame.x + border, frame.y + titlebar + border
```

For a normal floating window the client is moved down once by the titlebar
height; the frame actor is a child of the client actor and extends above the
client buffer by the titlebar strip. The frame child paints above the client
content, and the single rounded mask on the client actor clips both the
content and the titlebar together. The titlebar extends one stage pixel into
the content to avoid a fractional-scale seam.

Mutter has no public API to enlarge a window's frame margins, so the titlebar
always lies outside `Meta.Window.get_frame_rect()`. Tiling, constraints and
transient placement therefore work from the client rect, and the controller
adapts the frame to the state Mutter chose.

## Window states

- **Normal floating window:** the reserved strip is active and the client is
  offset below it. Moving the window moves the client, titlebar and shadow
  together. The reserved modes (`always` and `border`) move the client down to
  keep the strip at the work-area top; the `sliding`, `capsule` and
  `hover-transparent` modes keep their own geometry and titlebar there. No
  mode hides a normal window's titlebar just because it touches the work-area
  top.
- **Maximized window:** Mutter owns the flags and the rectangle. The frame hides
  its titlebar and the frame and content are square with no rounded clipping.
- **Natively tiled window:** Mutter owns edge tiling. A left/right half is
  reported through the vertical maximize flag plus a rectangle anchored to the
  matching work-area edges; the frame reads both and draws the same square,
  unclipped chrome as a maximized window. A top-edge drop is a maximize, not a
  half. The extension keeps no tile state of its own, and a plain window
  resized to the same rectangle (no tile flag) keeps its normal titlebar and
  rounded content.
- **Fullscreen window:** the frame hides and the content effect is disabled so
  the client buffer can stay on the direct scanout path. A fullscreen-to-window
  toggle is handled separately in [`compositing.md`](compositing.md).

Every native half tile hides its titlebar, including the sliding bar and hover
pills. A window whose client touches the work-area bottom keeps square bottom
corners.

Maximized and tiled states deliberately draw no titlebar, so the extension owns
no drag target there: the frame only reads Mutter's flags and rectangle and
paints the square, unclipped frame. Restoring or re-tiling is Mutter's own
saved-rectangle and keybinding path; there is no extension-side tile state or
invisible strip to hand back. The frame snapshots the normal window size when
a titlebar press starts a drag, before movement can tile it. Mutter's keyboard
tile path can leave the saved rectangle unset, so unmaximize sends a 0x0
configure and clients such as Chromium keep the tiled size; after the
maximize/tile flags clear, the frame restores the snapshotted size when the
client is still constrained. Dragging a tiled window out of its slot clears
the flags under Mutter's move grab, so the repair runs during the grab and the
normal size is back before the drop.

## Dragging

A titlebar press starts the frame's own stage grab, which keeps the grabbed
point on the bar and handles clicks and double-clicks. The pointer never
leaves the titlebar during a reserved-mode drag: the frame moves the window by
the pointer delta and shows the snap preview itself. On release, a top-edge
drop maximizes the window, a left/right edge drop replays Mutter's
`toggle-tiled-left`/`toggle-tiled-right` keybinding through a synthetic
Clutter virtual-keyboard event, and a plain drop keeps the moved position.
Mutter's keybinding handler owns the resulting tile mode, constraints and
saved rectangle; a corner drop lands in the top-edge zone and maximizes. A
rebound tile shortcut keeps working because the current accelerator is read
from Meta preferences; when that shortcut is unbound the frame neither
previews that half nor tiles the drop, leaving the window where it was
dragged.

Floating titlebars (`sliding`, `capsule`, `hover-transparent` and
fullscreen-to-window) draw over the client rectangle, so their drags are
handed to Mutter's move grab once the pointer leaves a small radius:
`MetaWindowDrag` then owns the pointer, shows the native tile preview, and
applies left/right tiling or a top-edge maximize on release. Reserved titlebars
(`always`, `border`) sit above the client rectangle, where Mutter clamps the
drag anchor to the first client pixel and cannot represent the grabbed titlebar
point without moving the pointer into the content; those modes stay on the
frame's own grab. A window dragged to the work-area top without triggering the
maximize zone is clamped back down, so the reserved bar and shadow stay inside
the work area.

Double-clicking the titlebar maximizes or restores the window. The compact
`border` strip and floating hover bars use the same drag and double-click
behavior. A press on the compact strip's three centered dots becomes a drag
once the pointer moves past a small slop; releasing without moving opens the
compact window-actions popup instead.

## Resizing

Eight invisible edge and corner handles lie above the decorated rect and start
Mutter's native resize grabs with the matching cursors. The grip extends into
the shadow outside the frame, clamped to the work area so it never covers the
panel or a dock, and keeps a wide band inside the frame edge and corners. The
top handle covers the outer edge of the titlebar, so the whole decorated window
resizes as one surface.

A native half tile is anchored to three work-area edges, so only its free side
keeps a resize handle: a left half resizes from the right edge only and a right
half from the left edge only. When the free edge is resized Mutter keeps its
tile flag and the frame keeps the tiled chrome, but the rectangle is no longer
a half, so the remaining handles become available again.

Mutter only knows the client rectangle, so a north-edge resize could push the
client under the panel and leave the reserved titlebar outside the work area.
The frame applies an external constraint during a north, north-west or
north-east grab to keep the client below the work-area top. The reserved modes
(`always` and `border`) keep the reserved titlebar and shadow drawn at the top
edge; the other modes keep their own geometry there.

## Monitor changes

The frame follows the client's monitor, scale and work area. A window moved
across monitors keeps its offset and repaints at the new scale. When a monitor
is unplugged, the frame clamps stale monitor state before Mutter's scale and
work-area getters run, then follows the window to the remaining monitor.

## Teardown

Mutter asserts if `Meta.Window` workspace getters are called once a window's
workspace state is gone. Frame teardown and tracking therefore use the client
actor's visibility, `win.get_monitor()` and
`Meta.Workspace.get_work_area_for_monitor()` instead of querying workspace
membership on a closing window.
