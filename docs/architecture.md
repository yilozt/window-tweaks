# Architecture

Window Tweaks keeps every application a normal Mutter window and moves only
the decoration chrome into GNOME Shell. The decoration proxy rewrites the
Wayland decoration negotiation and tags toplevels; the Shell extension tracks
those tags and draws the frame.

## Topology

```
client (SSD request)
  │  Wayland
  ▼
ssd-decoration-proxy              advertises xdg-decoration and KDE decoration,
  │                               forwards the stream to Mutter unchanged,
  │                               tags the toplevel ssd-frame:ssd
  ▼
Mutter                            normal Meta.Window, native content,
  │                               native input/IME/DnD/clipboard
  ▼
Shell extension
  ├─ FrameTracker                 window registry, tag tracking, settings/rules,
  │                               feature dispatch and stacking
  ├─ Frame + modes/               per-window orchestration and chrome geometry
  ├─ FrameView + Stylist          St actors, titlebar/controls and styles
  ├─ WindowChrome + effects       analytic shadow/outline and rounded content
  ├─ behavior/                    hover, drag, resize and colour sampling
  └─ features/                    style, session, fullscreen, mirrors, launch
```

## Why a Shell frame

The client never connects to a nested display. It stays a normal Mutter window,
so content commit to presented keeps the native path, and subsurfaces, alpha,
shared memory, IME, clipboard, popups and drag-and-drop need no forwarding.

The proxy changes only the decoration negotiation and the toplevel tag.
On GNOME Shell 49+ the tag travels through `xdg_toplevel_tag_manager_v1`; on
46–48 the proxy writes the same decisions over an inherited tag channel and
the proxy tag source in `features/proxyTags/` matches them to windows. Chrome
lives in `global.window_group` as Shell actors and is painted during the
Shell's normal window composition.

## Decoration proxy

[`apps/ssd-decoration-proxy`](../apps/ssd-decoration-proxy) sits between the
client and Mutter. It advertises the protocols Mutter lacks, answers requests
for server-side decoration, checks the Shell readiness marker, and tags each
toplevel:

| Tag | Meaning |
| --- | --- |
| `ssd-frame:ssd` | the client asked for or accepted server-side decoration |
| `ssd-frame:csd` | the client keeps client-side decoration, including Wine's own Win32 frame |
| `ssd-frame:none` | no decoration request or a frameless toplevel |

The Shell extension decorates only `ssd-frame:ssd`. Everything else is left as
an ordinary Mutter window. See the proxy
[README](../apps/ssd-decoration-proxy/README.md) for protocol policy and
classification rules.

## Extension layout

`extension.js` creates one `FrameTracker` on enable and destroys it on
disable. The rest of the extension is split into explicit layers:

- `lib/tracker.js` is the composition root. It owns the window table, tag
  subscription/matching, layout and stacking, settings and per-app rules, and
  registers features.
- `lib/frame.js` owns one window's frame and coordinates the active
  `ChromeMode`, `FrameView`, `Stylist`, controllers and window signal handlers.
  `lib/frame/` holds its supporting pieces: the mode host context
  (`modeContext.js`), the fullscreen-to-window controller and constraint (`fullscreen.js`) and
  the overview/workspace clone layers (`layers.js`).
- `lib/core/` is pure logic shared across the extension without Shell or GI
  dependencies: geometry decisions, the `ChromeMode` contract and policy
  flags, shared mode box geometry, decoration tags, default sizes,
  decoration-layout parsing and toolkit detection.
- `lib/modes/` contains one strategy per chrome mode. `registry.js` is the
  single source of mode ids, registration and normalization; it lives beside
  the implementations so core stays independent from concrete modes.
- `lib/view/` builds the actor tree (base chrome eagerly, optional pills,
  partition bands, drag dots and resize handles on first use), window controls
  and the cached actor styles computed from theme and sampled colours.
- `lib/behavior/` owns timers and pointer state: hover, drag, resize and
  colour sampling.
- `lib/style/` holds the theme pipeline: libadwaita probing and parsing
  (`libadwaitaProbe.js` with the pure `adwaitaSyntax.js` parser), the CSS
  syntax tree and selector matcher, value grammars, the decoration cascade
  and user `gtk.css` reading/merging.
- `lib/color/` owns the sampling analysis pipeline (CPU and GPU strip
  analysis and window colour readback).
- `lib/chrome/` holds the analytic shadow/outline chrome and the rounded
  content effects and clone sources.
- `lib/features/` holds non-mode responsibilities. Self-contained features are
  single files; features with their own implementation live in a directory
  with the feature lifecycle in `index.js` (CSD rounding, disable guard,
  overview and workspace mirrors) or as a shared domain (`features/proxy/`).
  `windowMenu.js` owns the single Shell window-menu patch; features contribute
  entries through it instead of patching the menu themselves.
- `lib/prefs/` contains the preferences application: window construction,
  previews, rule editor, CSS and shared constants. It is only imported by
  `prefs.js` and prefs tests, never by the Shell extension runtime.
- `lib/compat/` holds only the Shell version/capability table, thin API
  adapters and pure mapping helpers (`version.js`/`runtime.js`, `shell.js`,
  `keyboard.js`, `window.js`, `layout.js`, `cursor.js`, `theme.js`, native
  `tags.js`, `render.js` and prefs-only `prefs.js`). Stateful or I/O-heavy
  fallbacks live outside it: `behavior/legacyCursor.js` (46–49 cursors),
  `features/proxyTags/` (tag source assembly, native/proxy implementations and
  channel) and `core/tagMatcher.js` (pure frame parser/cache/matcher).
  `tests/check-boundaries.sh` enforces that prefs and pure tests stay off the
  Shell runtime and version config.
- `lib/infra/` holds logging, i18n and the session/readiness status files.
- `lib/probe/adw-probe.js` is the short-lived gjs probe that dumps the
  installed libadwaita stylesheet; it ships with the extension and is invoked
  by `style/libadwaitaProbe.js`.

A new chrome mode is a file under `lib/modes/` plus a registry entry and its
policy flags on the mode class. A new non-mode responsibility is a feature
under `lib/features/` plus one entry in the feature list. `Frame` does not
branch on mode names; the active mode provides geometry, titlebar arrangement
and transitions through the host context, and pure decisions consume its
declared policy flags.

## Extension points

`FrameTracker` normalizes modes through `modes/registry.js`; unknown mode ids
fall back to `always`.

Features implement the lifecycle in `features/feature.js` and receive
everything through `TrackerContext`: settings, theme, windows, layout, poll,
sync and restack events. They never import the tracker or frame modules
directly. Features are enabled in order and disabled in reverse.

## Failure behaviour

The extension is optional. If it is missing, disabled or incompatible with the
running Shell, the proxy withholds server-side decorations before the client's
first commit, so the client falls back to client-side decoration or an
undecorated window. There is no fallback to a nested compositor.

See [`session.md`](session.md) for the runtime lifecycle.
