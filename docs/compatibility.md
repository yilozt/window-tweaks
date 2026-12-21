# GNOME Shell 46–51 compatibility

Window Tweaks supports GNOME Shell 46, 47, 48, 49, 50 and 51 from one code
base. Shell version differences are isolated in `extension/lib/compat/`; the
frame, chrome, mode, behavior and preferences modules use Shell APIs without
version branches.

## Layout

- `version.js` parses the Shell version into numeric segments and builds the
  capability table. It has no GI imports so the unit tests can load it under
  plain gjs.
- `runtime.js` is the only runtime module that reads
  `resource:///org/gnome/shell/misc/config.js` (`PACKAGE_VERSION`).
- `shell.js` resolves the Clutter backend and Cogl context, the grab pointer
  sprite, and `Meta.Window.begin_grab_op()` argument lists.
- `window.js` provides `isWindowMaximized()` and builds the optional
  `Meta.ExternalConstraint` class.
- `tags.js` resolves a window's decoration tag. On GNOME Shell 49+ it reads
  `Meta.Window.get_tag()`; on 46–48 it subscribes to the proxy tag channel
  (`SSD_FRAME_TAG_FD`), caches entries per proxy PID and matches affected
  windows when frames or window identity change. `tagsPure.js` holds the frame
  parser, per-proxy cache and window matcher so plain gjs tests cover them.
- `ui.js` maps `St.BoxLayout` orientation properties, sets resize cursors, and
  reads the system accent colour and theme-change signals.
- `render.js` creates Cogl shader snippets and uploads vector uniforms. On
  versions with broken `set_uniform_float()` array introspection it rewrites
  vector uniforms to scalar uniforms and uploads them with `set_uniform_1f()`.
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
  `get_tag()` / `tag` property. The extension passes the proxy a connected
  tag-channel descriptor; the proxy writes versioned full/incremental JSON
  frames and the compat tag source caches entries per proxy PID, matching
  them to windows by the proxy PID reported by `Meta.Window.get_pid()`,
  app-id/title, and window geometry as a tie-breaker. The capability flag is
  `CAPS.nativeWindowTags` (49+).
- **46–49**: `Meta.ExternalConstraint` is unavailable, so Fullscreen to Window
  is hidden and its panel hook is not installed. Per-actor
  `Clutter.CursorType`/`set_cursor_type()` is absent; resize handles simulate
  their cursor with `Meta.Cursor` and `Meta.Display.set_cursor()`.
- **46–47, 48.0–48.5 and 49.0**: `Cogl.Pipeline.set_uniform_float()` array GI
  annotations are broken. The scalar uniform path is selected for these
  versions. GNOME Shell 48.6+, 49.1+ and 50+ use the direct array path.
- **49–51**: `Meta.Window.begin_grab_op()` uses
  `(window, op, sprite, timestamp, pos_hint)`, and
  `ClutterBackend.get_sprite()` is available. `xdg_toplevel_tag_manager_v1`
  and `Meta.Window.get_tag()` are available, so the proxy tag is delivered
  natively and no tag channel data is created or read.
- **50–51**: `Meta.ExternalConstraint` and native actor cursors are available.
- **51**: `Clutter.get_default_backend()` and `St.BoxLayout:vertical` are
  removed; the compat layer selects the newer APIs only where available.
- **Libadwaita stylesheet layout (46–51)**: libadwaita 1.5–1.7 (GNOME 46–48)
  splits its resources into `base.css` / `base-hc.css` and
  `defaults-light.css` / `defaults-dark.css`; 1.8 (GNOME 49) uses
  `default.css` / `high-contrast.css`; 1.9+ (GNOME 50–51) uses `gtk.css`.
  `extension/lib/probe/adw-probe.js` falls back to those resources and
  `adwaitaStyle.js` reads the older `--window-radius` and high-contrast
  outline names.

`tests/test-compat.gjs` covers version parsing, capability boundaries, uniform
declaration rewriting, grab argument dispatch and the tag-channel frame
parser, cache, incremental updates, disconnect cleanup and matcher. The
default shader path can be forced through the scalar fallback for testing
with `SSD_FRAME_FORCE_SCALAR_UNIFORMS=1`.

## Unsupported

GNOME Shell 45 and earlier are outside this support range. In particular,
GNOME Shell 45 does not expose the Cogl texture constructors used by the
rendering path through GI; older releases also predate the ESM extension API
and would require a separate branch.
