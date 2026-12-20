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
Chrome lives in `global.window_group` as Shell actors and is painted during
the Shell's normal window composition.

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
  polling, layout and stacking, settings and per-app rules, and registers
  features.
- `lib/frame.js` owns one window's frame: it assembles `FrameView`, the active
  `ChromeMode`, `Stylist`, controllers, the fullscreen-to-window constraint and
  window signal handlers.
- `lib/core/` is pure logic with no Shell dependency: geometry decisions, the
  `ChromeMode` contract and the static mode registry.
- `lib/modes/` contains one strategy per chrome mode.
- `lib/view/` builds the actor tree (base chrome eagerly, optional pills,
  partition bands, drag dots and resize handles on first use) and turns theme
  and sampled colours into cached actor styles.
- `lib/behavior/` owns timers and pointer state: hover, drag, resize and
  colour sampling.
- `lib/features/` holds non-mode responsibilities: theme watching, readiness
  files, launch routing, bundled proxy supervision, disable guard, CSD
  rounding, workspace and overview mirrors and fullscreen-to-window.

A new chrome mode is a file under `lib/modes/` plus a registry entry. A new
non-mode responsibility is a feature under `lib/features/` plus one entry in
the feature list. `Frame` does not branch on mode names; the active mode
provides geometry, titlebar arrangement and transitions.

## Extension points

`FrameTracker` registers modes through `core/modeRegistry.js` and features
through a fixed class list. Unknown mode ids fall back to `always`.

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
