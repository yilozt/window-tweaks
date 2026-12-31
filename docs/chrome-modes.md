# Chrome modes

The extension selects a chrome mode per window from the global `chrome-mode`
setting or a matching per-app rule. Every mode uses the same theme styles,
controls and shadow rendering; they differ in how much space they reserve and
how the titlebar is revealed.

Tiling is extension-owned and applies only to decorated SSD windows (a tagged
frame). CSD and untagged windows keep Mutter's native maximize and tiling. A
window is `none` (floating), `maximized`, `left` or `right`; the target outer
rectangle is the current monitor work area or its exact left/right half
(floor/remainder split, with no gaps). Extension-managed tiles have no quarter
states, no gaps and no resize handles. Dragging a tiled titlebar breaks back to
floating. Tiled windows keep square corners and drop the rounded-content
effect.

Every chrome mode has a normal (floating) behavior and a maximized/tiled
behavior; by default the maximized/tiled behavior is the same as its normal
behavior. The `maximized-titlebar-mode` setting overrides only the `always` and
compact `border` modes:

- `inherit` (the default) keeps their normal behavior: the reserved titlebar
  strip stays inside the tile target, offsetting the client down by the bar
  height so the titlebar is fully visible and interactive within the work area.
- `sliding` gives them a hover-sliding overlay titlebar inside the full tile
  target: the client fills the target, the titlebar stays hidden until the
  pointer reaches the top edge, and the tiled window stays square with no
  rounded-content effect. When the window floats again, the normal reserved
  strip returns.

Other modes (`sliding`, `capsule`, `hover-transparent` and the internal
`compact-overlay` mode) ignore `maximized-titlebar-mode` and keep their normal
overlay/hover behavior in every state. Without an override, reserved modes use
their strip inside the tile target and overlay/hover modes use the full target
as the client. See [`window-model.md`](window-model.md) for the geometry and
restore rules.

## Mode contract

Each mode is a small strategy registered under `lib/modes/`:

- whether it reserves a titlebar strip above the client;
- the titlebar height;
- the geometry for floating, tiled, overlay and fullscreen-to-window states;
- actor state for transitions and compact shapes.

Unknown mode names fall back to `always`. A new mode is a new file plus one
entry in the mode registry; the frame actor code does not branch on mode names.

## Modes

### `always`

Reserves a titlebar strip above the client and moves the client down by its
height. The titlebar is always visible and carries the application icon, title
and window controls. When tiled, the strip is reserved inside the tile target
so the titlebar stays visible and interactive within the work area by default;
`maximized-titlebar-mode: 'sliding'` replaces it with a hover-sliding overlay
on the full tile target.

### `border`

Reserves a slim strip above the client, like `always` but shorter. The bar is
always visible and shows only three centered drag dots: no title, icon or
window controls. It still drags, opens the window menu on right click and
maximizes on double click, so the compact bar remains usable with a mouse.

Clicking the dots without dragging opens a compact window-actions popup
anchored under the strip. It offers icon buttons for left and right split,
minimize, maximize/restore, fullscreen and close. Split tiles the window to the
corresponding half; the popup follows the light, dark and high-contrast theme
classes, closes on an outside click or Escape, and navigates its buttons with
the arrow keys and Return. When tiled, the slim strip is reserved inside the
tile target like `always` by default; `maximized-titlebar-mode: 'sliding'`
replaces it with the same hover-sliding overlay. A native fullscreen window
that uses the compact mode hides the frame as well, but a small floating
three-dot pill peeks briefly at the top centre and reappears when the pointer
reaches the top edge or the pill's corridor. Its popup offers exit fullscreen
(and the remaining valid actions) so fullscreen is never a one-way state.

### `sliding`

Reserves no strip. The frame draws a compact outline and theme shadow around
the content. The titlebar stays above the window until the pointer reaches the
top edge, then slides down over the top strip of the content. When the pointer
leaves, it retracts. With Shell animations disabled it appears and retracts at
once.

The frame clips the bar to the window allocation, so a partially revealed bar
does not paint outside the window, while the client actor's rounded window
mask rounds the visible titlebar and content together. The revealed bar drags,
maximizes and closes like a reserved one. Overview, minimize and fullscreen
close it.

### `capsule`

Reserves no strip and uses the same compact outline and shadow as `sliding`.
The floating titlebar is split into two pills pinned to the left and right
sides of the content, inset from the outline and mirrored in RTL.

One pill contains the application icon and a two-line stack with the window
title above the application name. The other contains the window controls. Both
pills size to their content with fixed capsule padding rather than inheriting
the theme's titlebar padding or height, and follow the theme's window corner
radius.

Both pills appear together when the pointer reaches the top edge. Once open
they stay visible while the pointer moves through the top strip down to the
bottom of the pills or hovers either pill, so a diagonal approach from the top
edge to a window control does not close them midway; they fade out once the
pointer leaves both. They fade at once when Shell animations are disabled.
The revealed top strip is itself a drag surface: dragging it moves the window,
double-clicking maximizes, and right-clicking opens the window menu. When
tiled, the frame uses the full tile target as the client and keeps the normal
hover-revealed pills.

### `hover-transparent`

Reserves no strip. The frame follows the full client rect with the rounded
outline and shadow, and a transparent full-width titlebar overlays the top of
the content. With `hover-transparent-auto-hide` on (the default) it appears
when the pointer reaches the top edge or the bar and hides when the pointer
leaves; with it off the titlebar stays visible over the content and pointer
polling is disabled. The bar drags the window and carries the window controls.
Fullscreen-to-window uses the same overlay geometry for SSD and non-SSD (CSD or
untagged) windows.

## Compact outline

`sliding`, `capsule` and the fullscreen-to-window overlay use the compact
shape: the frame follows the client rect, has a 1 px outline and the theme
shadow, and rounds all four content corners because no fixed titlebar sits
above them. The frame actor is a child of the client actor and paints above
the content, so hover pills or the sliding bar stay clickable.

## Per-app rules

The `app-rules` setting is a JSON list matched against `wm_class`, instance and
application ids. Each entry can:

- override the chrome mode for one application;
- use `full` to follow the default mode or `none` to drop all Shell chrome for
  that application, also suppressing CSD rounding and the CSD theme shadow;
- set `colors: false` to keep the theme titlebar colours when colour sampling
  is enabled globally;
- set `autoHide: true` or `autoHide: false` to choose whether the transparent
  titlebar hides until the pointer reaches the top edge; omitting it follows
  the global setting or the built-in rule.

A built-in Steam game rule in `features/steamGames/` recognizes games from the
window process's memory map: when a mapped `.so` or `.dll` comes from a Steam
runtime or game tree (`steamapps/`, `steam-runtime*` or
`SteamLinuxRuntime*`), the window overlays its titlebar over the game content
with auto-hide off. Normally that is the full `hover-transparent` titlebar.
When the selected chrome mode is the compact `border` titlebar, the game uses
the internal `compact-overlay` mode instead: the same whole-client overlay
geometry, a 16 px full-width strip, the centred three-dot drag handle and the
compact window-actions popup, with the normal title, icon and controls hidden.
The `steam-games` switch in preferences enables or disables this rule. A user
rule with an explicit mode, `none` or `autoHide` overrides the built-in choice;
`chrome: 'full'` without `autoHide` keeps following the default, including the
built-in rule.

The preferences window edits the list and can add a rule from the applications
that are currently open.
