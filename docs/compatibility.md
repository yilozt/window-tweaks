# GNOME Shell 46–51 compatibility

Window Tweaks supports GNOME Shell 46, 47, 48, 49, 50 and 51 from one code
base. The `extension/lib/compat/` directory keeps the version and capability
table, thin API adapters and pure logic. State, I/O and complete fallback
implementations live in the layer that owns them (`behavior/`, `features/`
or `core/`), and the frame, chrome, mode, behavior and preferences modules
otherwise use Shell APIs without version branches.

## Compat boundaries

`compat/` modules fall into one of three groups:

- **Version and capability table**: `version.js` parses the Shell version into
  numeric segments and builds the frozen capability table. `runtime.js` is the
  only module that reads `resource:///org/gnome/shell/misc/config.js`
  (`PACKAGE_VERSION`).
- **Thin API adapters**: `shell.js`, `keyboard.js`, `window.js`, `layout.js`,
  `cursor.js`, `theme.js`, `tags.js`, `render.js` and `prefs.js`. Each selects
  the API shape for the running Shell; pure mapping/parsing lives in the
  matching `*Pure.js` modules (`shellPure.js`, `keyboardPure.js`,
  `layoutPure.js`, `cursorPure.js`, `renderPure.js`). `cursor.js` only exposes
  native `Clutter.CursorType` resolution; the stateful native/legacy cursor
  facade lives in `behavior/cursor.js`. `prefs.js` has no `runtime.js` or
  Shell GI import so the preferences process never loads Shell config.
- **Moved out of compat**: stateful or I/O-heavy implementations live with
  their owner instead of growing a second business layer in `compat/`:
  - legacy cursor simulation (owner, display cursor) is
    `behavior/legacyCursor.js`; the version-selecting facade and cleanup
    registration are `behavior/cursor.js`;
  - the tag channels are `features/proxyTags/channel.js`; tag source
    assembly and implementations are `features/proxyTags/` (with the pure
    frame parser, cache and matcher in `core/tagMatcher.js` and incremental
    entry indexing in `features/proxyTags/entryIndex.js`), shared by the
    Wayland proxy and the 46–48 X11 helper;
  - shader declaration sources are pure modules beside their effects
    (`chrome/decorationShader.js`, `chrome/windowChromeShader.js`,
    `color/topStripShader.js`), so tests validate the real sources without GI.

Every compat module header states whether it depends on `runtime.js`.
`tests/check-boundaries.sh` enforces that no business code references `CAPS`,
`SHELL_VERSION` or `PACKAGE_VERSION`, that the preferences and pure-test import
chains never reach `compat/runtime.js` or Shell GI modules, and that the old
`compat/index.js` barrel stays deleted.

## Capability probing and assembly

The version table and runtime probes have distinct authority:

- The capability table (`CAPS`) selects the expected Shell API family and the
  version-specific declaration/upload path.
- A runtime `typeof` probe is authoritative for the exact method shape that a
  feature needs. A capability entry that is true while the API is missing
  disables the feature rather than failing silently.
  `supportsExternalConstraint` (`CAPS.externalConstraint` plus the
  `Meta.ExternalConstraintInfo.set_rect` runtime probe) is the model.

Capability decisions are made once at the assembly or creation point:

- The tracker includes `WindowFullscreenFeature` in its feature list only when
  `supportsExternalConstraint` is true, so unsupported Shells have no menu
  entry and no panel-visibility hook.
- `createFullscreenController()` chooses the constraint controller or the
  unsupported no-op controller. Unsupported Shells never register a
  `Meta.ExternalConstraint` GObject class or grab handlers, while still
  tracking the remembered normal rect for fullscreen-to-window restore.
- `ResizeController` receives `constraintSupported` at construction and uses
  its own pointer-tracked resize for the top-edge guard when the constraint
  cannot clamp it.
- The tracker creates a `NativeTagSource` on GNOME Shell 49+ or a
  `ProxyTagSource` on 46–48 through `features/proxyTags/index.js`; on 46–48
  the proxy tag source matches entries from every tag channel (the Wayland
  proxy and the X11 helper). Both sources expose the same `enable`, `disable`,
  `tagFor`, `clientPidFor`, `addWindow`, `removeWindow` and `refreshWindow`
  interface. On 49+ the native source still matches the Wayland proxy's
  metadata entries for `clientPidFor` because `Meta.Window.get_pid()` reports
  the proxy's PID for proxied surfaces. Tracker, CSD rounder and disable guard
  only use that interface.
- `CAPS.nativeWindowTags` selects native tags on 49+ and the channel backend on
  46–48 for both Wayland and X11/XWayland tags. On 49+ the Wayland proxy still
  receives a channel descriptor for client-PID/toplevel metadata (the Shell
  uses it to resolve the real client process behind the proxy for built-in
  rules), while the X11 helper publishes tags only over the 46–48 channel.
  On 49+ Mutter reads the X11
  `_NET_WM_WINDOW_TAG` atom; on 46–48 the X11 helper publishes XID-only tags
  over a tag channel (`client=1`, `win=<client XID>`, `pid=0`, tag
  `ssd-frame:ssd`) and the Shell matches entry `win` exactly to the client XID
  read from the undocumented `MetaWindowX11` GObject property `win.xwindow`
  (a number, not `get_xwindow()`, not the frame or toplevel XID; guarded
  `try/catch` for X11 windows). XID entries have no PID fallback; unavailable
  XID 0 never matches, so `win.xwindow` is required for 46–48 XID matching
  (verified GNOME 46–51; if unavailable on a future Shell, update the
  extension/helper before relying on 46–48 takeover). The helper performs no
  X-Resource PID query and publishes no `app_id`, `title` or `geometry`
  metadata. Takeover needs `DISPLAY`, the bundled binary and a running helper
  process; on 46–48 a broken tag channel exits the helper for recovery, while
  49+ native property tags do not depend on the channel.

Defensive checks remain in the compat adapters (for example
`addExternalConstraint()`/`removeExternalConstraint()` guard missing window
methods) because they can be called directly, not only through the assembled
feature graph.

## Module layout

- `shell.js` resolves the Clutter backend and Cogl context, the grab pointer
  sprite, and `Meta.Window.begin_grab_op()` argument lists.
- `keyboard.js` replays a named Mutter keybinding through a Clutter virtual
  keyboard; `keyboardPure.js` parses its accelerator label into keysym names.
- `window.js` provides `isWindowMaximized()`, the external-constraint
  capability probe and the optional `Meta.ExternalConstraint` class.
- `tags.js` exposes native tag support (`supportsNativeWindowTags`), X11
  takeover support (`supportsX11Decorations`) and reads `Meta.Window.get_tag()`
  (`readNativeWindowTag`).
- `layout.js` maps `St.BoxLayout` orientation properties (`orientation` on
  48+, `vertical` on 46–47); `layoutPure.js` holds the pure mapping.
- `cursor.js` resolves native `Clutter.CursorType` values on 50+ and
  `cursorPure.js` holds cursor-key normalization and the 46–47 enum aliases.
  `behavior/cursor.js` selects the native path or `behavior/legacyCursor.js`
  on 46–49 and owns cleanup registration for both.
- `theme.js` reads the system accent colour and connects/disconnects
  theme-change signals, omitting `accent-color` on 46.
- `render.js` creates Cogl shader snippets and uploads vector uniforms. On
  versions with broken `set_uniform_float()` array introspection it rewrites
  vector uniforms to scalar uniforms and uploads them with `set_uniform_1f()`.
  Declaration rewriting rejects unsupported formats and `createSnippet()`
  verifies every uniform declaration is present in the parsed layout.
  Per-pipeline location caches hold the whole layout's component locations,
  with a scalar fast path and no per-frame descriptor allocations.
- `prefs.js` is imported only by the preferences process and falls back from
  `Adw.ButtonRow` to `Adw.ActionRow` on GNOME Shell 46.

## Version boundaries

- **46–47**: `St.BoxLayout` has only `vertical`, not `orientation`. GNOME 46
  has no `Clutter.Actor.get_context()`, `St.SystemAccentColor`,
  `St.Settings.accent-color`, or `Adw.ButtonRow`.
- **46–48**: `Meta.Window.is_maximized()` is unavailable. The compat helper
  checks `maximized_horizontally && maximized_vertically`. The legacy
  `Meta.Window.begin_grab_op()` takes six arguments including the window:
  `(window, op, device, sequence, timestamp, pos_hint)`. In addition, Mutter
  does not implement `xdg_toplevel_tag_manager_v1` and `Meta.Window` has no
  `get_tag()` / `tag` property. The extension passes each publishing child
  (the Wayland proxy and, when enabled, the X11 helper) a connected
  tag-channel descriptor (`features/proxyTags/channel.js`); the children write
  versioned full/incremental JSON frames, and `ProxyTagSource` applies
  incremental updates with deterministic ordering, caching entries per
  channel/owner and matching them to windows. Wayland proxy entries match by
  the proxy PID reported by `Meta.Window.get_pid()` for proxied surfaces,
  with app-id/title and geometry tie-breaks; the Wayland publisher and parser
  still require a positive client PID. X11 helper entries are XID-only
  (`client=1`, `win=<client XID>`, `pid=0`, tag `ssd-frame:ssd`) and use
  `matchBy: 'xid'` to match `entry.win` exactly to the client XID read from
  the undocumented `MetaWindowX11` GObject property `win.xwindow` (guarded
  `try/catch` for X11 windows; no PID fallback; unavailable XID 0 never
  matches, with no NaN/undefined entering matching). The helper uses a
  distinct XID publisher that permits `pid=0`; the helper entry's `win` is
  the client XID and the Wayland proxy's `win` is its internal toplevel ID.
  Mutter also has no X11 `_NET_WM_WINDOW_TAG` support, so X11/XWayland windows
  rely on the X11 helper's tag channel on 46–48: the helper performs no
  X-Resource PID query and publishes no `app_id`, `title` or `geometry`
  metadata. `win.xwindow` is required for 46–48 XID matching (verified GNOME
  46–51); if unavailable on a future Shell (XID 0), X11 windows cannot receive
  a channel tag and 46–48 takeover should not be relied on without updating
  the extension/helper. XID updates do not expand to same-PID siblings, and
  title/WM_CLASS/configure changes on XID-matched X11 windows do not trigger
  snapshot/rematch or channel frames; the helper publishes no tag frames for
  title, class or configure changes. Exact XID matching keeps the Shell frame
  steady across title and WM_CLASS changes; only a genuine release or CSD
  transition drops it. On 46–48 a broken tag channel makes the helper restore
  or leave Mutter's decoration and exit for supervisor recovery. The
  capability flag is `CAPS.nativeWindowTags` (49+), which selects native tags
  versus the channel backend.
- **46–49**: `Meta.ExternalConstraint` is unavailable, so Fullscreen to Window
  is not registered and its panel hook is not installed. Per-actor
  `Clutter.CursorType`/`set_cursor_type()` is absent; resize handles simulate
  their cursor with `Meta.Cursor` and `Meta.Display.set_cursor()`.
- **46–50**: `Meta.ExternalConstraintInfo.set_rect()` is missing, so the
  external constraint is not usable and Fullscreen to Window stays hidden even
  where `Meta.ExternalConstraint` itself exists.
- **46–47, 48.0–48.5 and 49.0**: `Cogl.Pipeline.set_uniform_float()` array GI
  annotations are broken. The scalar uniform path is selected for these
  versions. GNOME Shell 48.6+, 49.1+ and 50+ use the direct array path.
- **49–51**: `Meta.Window.begin_grab_op()` uses
  `(window, op, sprite, timestamp, pos_hint)`, and
  `ClutterBackend.get_sprite()` is available.
  `xdg_toplevel_tag_manager_v1`, `Meta.Window.get_tag()` and X11
  `_NET_WM_WINDOW_TAG` are available, so both Wayland and X11/XWayland tags
  are read natively. The Wayland proxy still publishes client-PID/toplevel
  metadata over its tag channel so built-in rules can inspect the real client
  process; the X11 helper needs no channel. The X11 decoration helper runs on
  46–51; on 49–51 Mutter reads its `_NET_WM_WINDOW_TAG` property natively,
  while 46–48 match the helper's XID-only entries from its tag channel.
- **50–51**: `Meta.ExternalConstraint` and native actor cursors are available
  (`createExternalConstraintClass()` still requires the runtime `set_rect`
  probe, so the feature registers on 51+).
- **51**: `Clutter.get_default_backend()` and `St.BoxLayout:vertical` are
  removed; the compat layer selects the newer APIs only where available.
- **Libadwaita stylesheet layout (46–51)**: libadwaita 1.5–1.7 (GNOME 46–48)
  splits its resources into `base.css` / `base-hc.css` and
  `defaults-light.css` / `defaults-dark.css`; 1.8 (GNOME 49) uses
  `default.css` / `high-contrast.css`; 1.9+ (GNOME 50–51) uses `gtk.css`.
  `extension/lib/probe/adw-probe.js` falls back to those resources and
  `adwaitaSyntax.js` reads the older `--window-radius` and high-contrast
  outline names.

`tests/test-compat.gjs` covers version parsing, capability boundaries, uniform
declaration rewriting/validation for every real shader source, grab argument
dispatch, layout/cursor pure mapping and the tag-channel frame parser, cache,
incremental updates, disconnect cleanup and matcher. `tests/check-boundaries.sh`
checks the compat/prefs/pure-test dependency boundaries. The default shader
path can be forced through the scalar fallback for testing with
`SSD_FRAME_FORCE_SCALAR_UNIFORMS=1`.

## Adding a version difference

A new Shell version difference must land in one of three places:

1. a capability entry in `compat/version.js` when the whole API family changes;
2. a thin adapter or pure mapping helper in `compat/` when only the call shape
   changes;
3. a feature-level fallback or implementation in `behavior/`, `features/` or
   `core/` when it needs state, I/O or a complete alternative behaviour, with
   assembly selecting it once.

## Unsupported

GNOME Shell 45 and earlier are outside this support range. In particular,
GNOME Shell 45 does not expose the Cogl texture constructors used by the
rendering path through GI; older releases also predate the ESM extension API
and would require a separate branch.
