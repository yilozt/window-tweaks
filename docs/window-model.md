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
outer frame rect  = client rect expanded by border and shadow margins (floating)
titlebar          = above the client content, height H
client origin     = frame.x + border, frame.y + titlebar + border
```

For a normal floating window the client is moved down once by the titlebar
height; the frame actor is a child of the client actor and extends above the
client buffer by the titlebar strip. The frame child paints above the client
content, and the single rounded mask on the client actor clips both the
content and the titlebar together. The titlebar extends one stage pixel into
the content to avoid a fractional-scale seam.

Mutter has no public API to enlarge a window's frame margins, so the floating
titlebar lies outside `Meta.Window.get_frame_rect()`. For a tiled window let T
be the allocation budget: the current monitor work area for `maximized` or its
exact left/right half for `left`/`right`. Extension-managed tiles clamp the
frame/chrome allocation to T. Reserved modes normally place the client inside
T inset down by the titlebar height H
(`client = (T.x, T.y + H, T.width, T.height - H)`), so the strip fits within
T; when `always` or compact `border` uses `maximized-titlebar-mode: 'sliding'`,
it follows the overlay layout and sets `client = T`, as do the overlay/hover
modes. The frame outline and chrome paint inside T and never cross into an
adjacent half, panel or monitor; shadows may be clipped or omitted at T edges.
Constraints and transient placement still work from the client rect.

## Window states

- **Floating window:** the default state (`none`). The reserved strip is active
  and the client is offset below it. Moving the window moves the client,
  titlebar and shadow together. The reserved modes (`always` and `border`) move
  the client down to keep the strip at the work-area top; the `sliding`,
  `capsule` and `hover-transparent` modes keep their own geometry and titlebar
  there. No mode hides a normal window's titlebar just because it touches the
  work-area top.
- **Maximized window:** an extension-owned `maximized` state. Only decorated
  SSD windows (a tagged frame) are taken over; CSD and untagged windows keep
  Mutter's native maximize and tiling. T is the current monitor work area.
  Reserved modes (`always`, `border`) normally reserve their titlebar strip
  inside T, offsetting the client down by the bar height so the titlebar is
  fully visible and interactive within the work area; with
  `maximized-titlebar-mode: 'sliding'` they use a hover-sliding overlay on the
  full target (`client = T`) that stays hidden until the pointer reaches the
  top edge. Overlay/hover modes (`sliding`, `capsule`, `hover-transparent`)
  always use the full target as the client and reveal or overlay the titlebar
  as normal. Tiled windows stay square and drop the rounded-content effect.
- **Half-tiled window:** extension-owned `left` and `right` states. T is the
  exact left or right half of the current monitor work area (the left half
  takes `floor(width / 2)` and the right half the remainder, with no gaps).
  Extension-managed tiles have no quarter states, no gaps and no resize handles;
  CSD and untagged windows keep Mutter's native maximize and tiling. Dragging
  a tiled titlebar breaks back to floating. Reserved and overlay modes lay out
  the client inside T as described above, following the mode's normal behavior
  or the `always`/`border` override.
- **Fullscreen window:** the frame hides and the content effect is disabled so
  the client buffer can stay on the direct scanout path. A fullscreen-to-window
  toggle is handled separately in [`compositing.md`](compositing.md).

Tiled windows keep square corners and drop the rounded-content effect even when
`always` or `border` uses the hover-sliding override; a window whose client
touches the work-area bottom keeps square bottom corners. Every mode's
maximized/tiled behavior defaults to its normal behavior; the
`maximized-titlebar-mode` setting overrides only `always` and compact `border`,
where `inherit` keeps the reserved strip inside T and `sliding` uses the
hidden-until-hover overlay on the full target. Other modes ignore the setting.

The extension owns the restore rectangle and the tile state. It restores the
floating geometry when the window is untiled, dragged out of a tile, when the
extension is disabled, or when the tag is lost. Native or external maximize and
tile requests — including keyboard maximize/restore and left/right split
shortcuts — are converted immediately and normalized back into the extension's
`maximized`, `left` or `right` state; the final state is extension-owned with
no Mutter maximize/tile flags retained. Fullscreen and minimize suspend the
geometry updates while retaining the tile state, so leaving either restores
the same tile target. A window already maximized or tiled when first managed
has no pre-tile rectangle available from Mutter; until restored once, Restore
uses a centered 70% work-area fallback rectangle clamped to the active chrome
mode.

## Dragging

A titlebar press starts the drag, keeps the grabbed point on the bar and
handles clicks and double-clicks. On release, a top-edge drop enters the
`maximized` state, a left/right edge drop enters the corresponding half-tile
state, and a plain drop leaves the window floating at the moved position. A
corner drop lands in the top-edge zone and maximizes. Dragging a tiled window's
titlebar breaks it back to floating and follows the pointer from the restored
geometry; the extension owns the tile state and restore rectangle rather than
Mutter's maximize/tile flags.

Reserved titlebars (`always`, `border`) sit above the client rectangle, where
Mutter clamps the drag anchor to the first client pixel and cannot represent
the grabbed titlebar point without moving the pointer into the content.
Floating titlebars (`sliding`, `capsule`, `hover-transparent` and
fullscreen-to-window) draw over the client rectangle and cannot rely on
Mutter's move grab either, because the extension owns the tile states and
restore rectangle. All extension-managed SSD frames therefore use their own
stage grabs: the grabbed point stays on the bar and the frame moves the window
by the pointer delta, showing the snap preview itself. Only CSD frames, which
are not managed by the extension and keep Mutter's native maximize/tiling, fall
back to Mutter's move grab. A window dragged to the work-area top without
triggering the maximize zone is clamped back down, so the reserved bar and
shadow stay inside the work area.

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

Tiled windows have no resize handles; the eight handles are shown only for
floating windows. Untiling or dragging a tiled window back to floating restores
the resize handles.

Mutter only knows the client rectangle, so a north-edge resize could push the
client under the panel and leave the reserved titlebar outside the work area.
The frame applies an external constraint during a north, north-west or
north-east grab to keep the client below the work-area top. The reserved modes
(`always` and `border`) keep the reserved titlebar and shadow drawn at the top
edge; the other modes keep their own geometry there.

## Monitor changes

The frame follows the client's monitor, scale and work area. A window moved
across monitors keeps its offset and repaints at the new scale; tile targets
are recomputed from the current monitor's work area. When a monitor is
unplugged, the frame clamps stale monitor state before Mutter's scale and
work-area getters run, then follows the window to the remaining monitor.

## Teardown

Mutter asserts if `Meta.Window` workspace getters are called once a window's
workspace state is gone. Frame teardown and tracking therefore use the client
actor's visibility, `win.get_monitor()` and
`Meta.Workspace.get_work_area_for_monitor()` instead of querying workspace
membership on a closing window.
