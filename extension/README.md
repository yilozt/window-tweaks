# Window Tweaks extension

The `window-tweaks@yilozt` GNOME Shell extension adds server-side decorations and rounded corners to windows, adapting automatically to the system theme. It supports GNOME Shell 46–51; Fullscreen to Window requires the `Meta.ExternalConstraintInfo.set_rect` API in GNOME Shell 51+, and the other features remain available on 46–50 through the compatibility layer. On GNOME Shell 46–51 it also takes over X11/XWayland decorations through the X11 helper: the `x11-decorations` setting controls takeover, which runs while a live helper is available.

The compatibility layer in `extension/lib/compat/` owns only the version/capability table, thin Shell API adapters and pure mapping helpers. Stateful or I/O-heavy fallbacks live in their owning layer: cursor selection and legacy simulation in `lib/behavior/cursor.js` / `lib/behavior/legacyCursor.js`, the tag channels in `lib/features/proxyTags/` (decoration tags on 46–48, the Wayland proxy's client-PID metadata on 49+) with pure parsing/matching in `lib/core/tagMatcher.js`, and the Steam game rule in `lib/features/steamGames/` with pure map matching in `detect.js`. Capability decisions are resolved once at assembly: the tracker and frame choose the constraint or no-op fullscreen implementation, `ResizeController` receives `constraintSupported`, and the tag source factory selects native `Meta.Window.get_tag()` (49+) or tag-channel matching (46–48). On 46–48 both the Wayland proxy and the X11 helper publish entries over their channels: Wayland entries match by proxy PID, while the X11 helper publishes XID-only entries matched by client XID read from the undocumented `MetaWindowX11` property `win.xwindow` (no PID fallback). See [`../docs/compatibility.md`](../docs/compatibility.md) for the module boundaries and capability policy.

## Settings

The schema is `org.gnome.shell.extensions.window-tweaks`:

| Key | Default | Purpose |
| --- | --- | --- |
| `chrome-mode` | `always` | `always`, `border`, `sliding`, `capsule` or `hover-transparent` |
| `maximized-titlebar-mode` | `inherit` | Maximized/tiled behavior for `always` and compact `border`: `inherit` follows normal behavior, `sliding` slides in on hover; other modes ignore it |
| `titlebar-height` | `37` | Titlebar height in logical pixels; follows the theme until changed |
| `corner-radius` | `15` | Explicit window corner radius override; follows the theme radius when unset |
| `show-icon` | `true` | Show the window icon |
| `show-title` | `true` | Show the window title |
| `hover-transparent-auto-hide` | `true` | Hide the transparent titlebar until the pointer reaches the top edge; off keeps it visible |
| `steam-games` | `true` | Built-in Steam game rule: transparent titlebar without auto-hide, or compact dotted overlay when `chrome-mode` is `border` |
| `auto-colors` | `false` | Tint the titlebar from the window's top edge |
| `resample-colors` | `0` | Increment to refresh sampled colours immediately |
| `round-csd-windows` | `true` | Round non-libadwaita CSD windows |
| `csd-theme-shadow` | `true` | Draw the theme shadow around rounded CSD windows |
| `csd-corner-radius` | `15` | CSD corner radius override; follows `corner-radius` until changed |
| `route-launches` | `true` | Route new Shell launches through the session proxy |
| `x11-decorations` | `true` | Take over X11/XWayland decorations on GNOME Shell 46–51 |
| `debug-logging` | `false` | Write detailed extension and proxy diagnostics to the journal |
| `app-rules` | `[]` | Per-app rules |

Per-app rules match `wm_class`, instance and application ids:

```json
[
  {"glob": "*firefox*", "chrome": "border"},
  {"glob": "*game*", "chrome": "none"},
  {"glob": "*photos*", "colors": false},
  {"glob": "*video*", "chrome": "hover-transparent", "autoHide": false}
]
```

`chrome` can be `full`, `none` or one of the five mode names. `none` drops all
Shell chrome and also suppresses CSD rounding and the theme shadow.
`colors: false` keeps the theme colours when `auto-colors` is enabled.
`autoHide: true` or `false` overrides auto-hide for the transparent titlebar;
omitting it follows `hover-transparent-auto-hide`.

Built-in rules apply when no user rule sets an explicit mode or `none`. The
`steam-games` switch enables the Steam game rule: a window whose process maps
a `.so` or `.dll` under a Steam runtime/game tree such as `steamapps/`,
`steam-runtime*` or `SteamLinuxRuntime*` uses the `hover-transparent` overlay
titlebar with auto-hide off. `chrome: 'full'` still follows that default.

## Install

```sh
cargo build --release --target x86_64-unknown-linux-musl -p ssd-decoration-proxy
scripts/install.sh \
    --bin target/x86_64-unknown-linux-musl/release/ssd-decoration-proxy \
    --enable
```

Log out and back in once, then open the preferences window:

```sh
gnome-extensions prefs window-tweaks@yilozt
```

See [`../docs/`](../docs) for chrome modes, theming, colour sampling, the proxy
lifecycle, packaging and tests.
