# Changelog

## Version 6

- Excludes overlapping titlebar and resize-handle rectangles from X11 client
  input shapes, so sliding titlebars, context menus, and edge/corner resizes
  reach the Shell while each client's original input shape is restored when
  idle. The original region is backed up in the marker property and restored
  on release, helper shutdown and `--x11-restore`; clients without helper
  ownership are left untouched.
- Clears supervisor input-shape state when the X11 helper is stopped and
  resyncs active frames after a restart, so stale rectangles are not replayed.
- Shows the resize cursor as soon as the pointer hovers an X11 resize handle
  on pure X11 GNOME Shell 46-48: the hovered handle is temporarily added to
  the Shell stage input region so the stage window receives the pointer and
  its cursor changes before any button press.
- Adds optional squircle (`n=4` superellipse) and continuous (degree-6 implicit
  fit to the `n≈3.26` continuous-corner superellipse) window corner shapes for
  frames, shadows and CSD rounding, with style-aware shader template caching and
  per-style radius compensation for visual parity with round corners.
- Fixes squircle titlebar corners being clamped to half the titlebar height,
  including the sliding titlebar backdrop/clip paths.
- Skips saturated shadow error-function axes and hoists invariants out of the
  shadow corner integration.
- Keeps rounded content strips filled when a strip buffer is created during
  a window open animation: the copied Cogl pipeline now receives the shared
  mask uniforms after its layer texture is bound, so the window content no
  longer exposes the desktop through a rounded corner until the next resize.
- Adds a built-in Steam game rule in `features/steamGames/`: a window whose
  process memory map contains a Steam runtime or game `.so`/`.dll` uses the
  `hover-transparent` overlay titlebar with auto-hide off. The rule can be
  disabled with the `steam-games` setting, and `hover-transparent-auto-hide`
  (plus per-rule `autoHide`) controls whether the transparent titlebar hides.
  User rules with an explicit mode, `none` or auto-hide override it; the
  Wayland proxy publishes client-PID metadata on GNOME Shell 49+ so the real
  client process can be inspected behind the proxy.
- Adds server-side decorations for X11 and XWayland windows on GNOME Shell
  46–51, with an `x11-decorations` preference to opt out.
- Matches X11 helper tags on GNOME Shell 46–48 by exact client XID through the
  undocumented `MetaWindowX11` `win.xwindow` property. The helper publishes
  XID-only entries (`client=1`, `win=<client XID>`, `pid=0`, tag
  `ssd-frame:ssd`) with no `app_id`/`title`/`geometry` metadata, no X-Resource
  PID query and no PID fallback; the Wayland proxy channel and 49–51 native
  tags are unchanged.
- Keeps X11 Shell frames steady across title and WM_CLASS changes on GNOME
  Shell 46–48 through exact XID matching: title/WM_CLASS changes on
  XID-matched X11 windows do not trigger snapshot/rematch or channel frames,
  and XID updates do not expand to same-PID siblings; genuine releases and CSD
  transitions still drop the frame.
- Requires `win.xwindow` for 46–48 XID matching (verified GNOME 46–51;
  undocumented `MetaWindowX11` property read safely for X11 windows). If it is
  unavailable on a future Shell (XID 0), windows cannot receive a channel tag
  and 46–48 X11 takeover should not be relied on without updating the
  extension and helper.
- Caches X11 window eligibility and handles configure changes without
  re-reading window properties; the helper publishes no tag frames for title,
  class or configure changes.
- Publishes change-only tag-channel updates from dirty entries with
  event-driven wakeups instead of idle polling or full-map copies.
- Restores Mutter's decorations and leaves X11 clients open on disable, even
  when the X11 helper has crashed or been killed.
- Preserves X11 hints changed by clients while the helper was running or dead,
  and restores withdrawn or unmapped windows that still carry a helper backup.
- Keeps failed or timed-out X11 restores pending with retries, blocks helper
  startup until a restore succeeds, and restarts a crashed helper directly
  without a forced one-shot restore.
- Keeps the Shell frame steady while a live X11 helper re-forces decoration
  hints, drops it after a short grace timeout when a hung helper leaves a
  stale tag over a Mutter-decorated window, and returns released windows to
  the CSD rounder.
- On GNOME Shell 46–48, keeps X11 windows decorated when the helper tag channel
  breaks, and recovers the helper after a broken channel; 49–51 native tags are
  unaffected.
- Rescans open X11 windows when the helper becomes live, so transient dialogs
  opened while `x11-decorations` was off or the helper was unavailable are
  framed.
- Takes over transient X11 dialogs while `x11-decorations` is enabled and a
  live helper is available so they get the same Shell frame as other decorated
  windows.
- Extends `chrome: none` app rules to CSD windows: the rule suppresses CSD
  rounding and the theme shadow in addition to the Shell frame.

## Version 5

- Restores edge snapping for reserved titlebars: dragging to the top maximizes,
  and dragging to a side edge shows a preview and replays Mutter's current tile
  shortcut on release.
- Keeps floating titlebar drags on Mutter's native move grab.
- Restores the normal window size when a tiled or maximized window is dragged
  out of its slot, including clients such as Chromium that keep the tiled size.
- Fixes repeated rustup target installs when the target is already present.

## Version 4

- Adds GNOME Shell 46–51 support.
- Limits Fullscreen to Window to GNOME Shell 51+.
- Fixes theme radius, shadow and outline defaults on GNOME Shell 46–49.
- Hands titlebar drags to Mutter for native tiling and maximize.
- Drops the extension-side snap preview and quarter-tile snap restore.
- Fixes titlebar visibility at the work-area top.

## Version 3

- Fixes sampled titlebar colours: borders derive from the theme's HSL offset
  and follow the matching light or dark border set.
- Fixes the frame geometry for quarter-tiled windows.
- Keeps chrome effects across screen lock and unlock.
- Hardens the decoration proxy's socket handling and client lifecycle, and
  moves it to the upstream `wl-proxy` crate.
- Reorganizes the extension and proxy modules for maintainability.

## Version 2

- Adds i18n support with a Simplified Chinese translation.
- Refreshes the preferences window wording and page titles for clarity.

## Version 1

- Adds server-side decorations and rounded corners to GNOME Shell 51 windows.
- Provides five titlebar modes, theme and content-sampled colours, and
  per-application rules.
- Bundles a static Wayland decoration proxy with fullscreen-to-window mode,
  CSD rounding, and a debug logging switch in the preferences window.
