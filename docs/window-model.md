# Window model and geometry

A tagged window keeps its normal Mutter client rectangle. The frame reserves a
titlebar strip above it and draws the surrounding chrome in the Shell.

## Reserved titlebar

```
outer frame rect  = client rect expanded by border and shadow margins
titlebar          = above the client content, height H
client origin     = frame.x + border, frame.y + titlebar + border
```

For a normal floating window the client is moved down once by the titlebar
height and the frame actor fills the strip plus the content rectangle. The
client actor paints above the frame, so the content stays untouched. The
titlebar extends one stage pixel into the content to avoid a fractional-scale
seam.

Mutter has no public API to enlarge a window's frame margins, so the titlebar
always lies outside `Meta.Window.get_frame_rect()`. Tiling, snap zones,
constraints and transient placement therefore work from the client rect, and
the controller adapts the frame to the state Mutter chose.

## Window states

- **Normal floating window:** the reserved strip is active and the client is
  offset below it. Moving the window moves the client and frame together.
- **Window with no room above it:** a tiled, snapped or work-area-top window
  switches to the overlay state instead of pushing the client under a panel.
- **Maximized window:** the client keeps Mutter's rect and the frame draws no
  titlebar; the content fills the work area and the corner radius and content
  effect are dropped.
- **Tiled or snapped window:** the client keeps the exact rect Mutter placed
  and the frame draws no titlebar for half tiles. A quarter tile draws a square
  frame and an overlay titlebar so it can be dragged back out of the tiled
  state; leaving the tiled state restores the reserved strip and the last
  normal window size.
- **Fullscreen window:** the frame hides and the content effect is disabled so
  the client buffer can stay on the direct scanout path. A fullscreen-to-window
  toggle is handled separately in [`compositing.md`](compositing.md).

A left/right or top/bottom half-tiled window, a maximized window and a window
snapped to a half by this extension all hide their titlebar, including the
sliding bar and hover pills. A quarter-tiled window keeps an overlay titlebar:
the frame and content are square, and dragging the bar restores the window to
its last normal size under the pointer. A titlebar at the work-area top sits
flush with the panel edge; a window snapped to the bottom edge keeps square
bottom corners.

## Dragging and snapping

Titlebar drag starts a stage grab and moves the client by the pointer delta.
A native Mutter move grab anchors the pointer inside the client frame, which
sits below the titlebar, so the frame implements the drag itself.

Dragging near a monitor edge shows a translucent snap preview. Releasing at
the left or right edge fills that half, a corner fills a quarter, and the top
edge maximizes. Snapped windows use `move_resize_frame` rather than Mutter's
tile state, keep at least a minimum portion of the window on the monitor, and
draw no titlebar. Moving a snapped window away from the top edge restores the
reserved strip.

Double-clicking the titlebar maximizes or restores the window. The compact
`border` strip and floating hover bars use the same drag, snap and double-click
behavior.

## Resizing

Eight invisible edge and corner handles lie above the decorated rect and start
Mutter's native resize grabs with the matching cursors. The grip extends into
the shadow outside the frame, clamped to the work area so it never covers the
panel or a dock, and keeps a wide band inside the frame edge and corners. The
top handle covers the outer edge of the titlebar, so the whole decorated window
resizes as one surface.

Mutter only knows the client rectangle, so a north-edge resize could push the
client under the panel and leave the frame in overlay mode. The frame applies
an external constraint during a north, north-west or north-east grab to keep
the client below the work-area top. Dragging the whole window to the top edge
still enters the overlay state; only resizing is clamped.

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
