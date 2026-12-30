# Architecture

Window Tweaks keeps every application a normal Mutter window and moves only
the decoration chrome into GNOME Shell. The decoration proxy rewrites the
Wayland decoration negotiation and tags toplevels; the Shell extension tracks
those tags and draws the frame.

The proposed effect-free path moves single-window pixel rendering into the
proxy (X11 conservative shape plus EGL/OpenGL-rendered ARGB decoration
layers; Wayland buffer output) while leaving input, IME and global composition
in Mutter. See [`proxy-renderer.md`](proxy-renderer.md) for that architecture
and the algorithm survey behind it.

## Topology

```
Wayland client                    X11/XWayland client
  │  Wayland                       │  X11
  ▼                                ▼
ssd-decoration-proxy              Xwayland ◀── ssd-decoration-proxy
  │  negotiates decoration,        │             --x11-decorations
  │  forwards stream, tags         │             (sets X11 properties)
  │                                │
  ▼                                ▼
Mutter ◀───────────────────────────┘  normal Meta.Window, native content,
  │                                    native input/IME/DnD/clipboard
  ▼
Shell extension
  ├─ FrameTracker                 window registry, tag tracking, settings/rules,
  │                               feature dispatch and stacking
  ├─ Frame + modes/               per-window orchestration and chrome geometry
  ├─ FrameView + Stylist          St actors, GPU titlebar surfaces and styles
  ├─ DecorationSurface + chrome   analytic shadow/outline, rounded content, masks
  ├─ behavior/                    hover, drag, resize and colour sampling
  └─ features/                    style, session, fullscreen, mirrors, launch
```

## Why a Shell frame

The client never connects to a nested display. It stays a normal Mutter window,
so content commit to presented keeps the native path, and subsurfaces, alpha,
shared memory, IME, clipboard, popups and drag-and-drop need no forwarding.

The Wayland proxy changes only the decoration negotiation and the toplevel
tag. On GNOME Shell 49+ the Wayland tag travels through
`xdg_toplevel_tag_manager_v1`; on 46–48 the proxy writes the same decisions
over an inherited tag channel and the proxy tag source in
`features/proxyTags/` matches them to windows. On every supported Shell the
Wayland proxy also publishes its per-toplevel client PID, app-id, title and
geometry over that channel; on 49+ it supplies metadata rather than tags so
the Shell can resolve the real Wayland client PID behind the proxy (Mutter
reports the proxy's PID). The proxy tag source can read entries from multiple
channels, so the 46–48 X11 helper's channel coexists with the Wayland proxy's.
Publishers send change-only incremental frames and wake their writers on
channel activity instead of idle polling. Channel
updates apply those incremental frames with deterministic ordering and
rematch only affected entries; XID updates do not expand to same-PID
siblings. Wayland entries match by proxy PID with app-id/title and geometry
tie-breaks, and the Wayland publisher/parser still require a positive client
PID while the helper uses a distinct XID publisher that permits `pid=0`; X11
helper entries are XID-only and use `matchBy: 'xid'` to match
`entry.win` exactly to the client XID read from the undocumented
`MetaWindowX11` GObject property `win.xwindow` (a number, not `get_xwindow()`,
not the frame/toplevel XID; guarded `try/catch` for X11 windows). XID entries
have no PID fallback; unavailable XID 0 never matches, so `win.xwindow` is
required for 46–48 XID matching (verified GNOME 46–51; on a future Shell
without it, update extension/helper before relying on 46–48 takeover).
Title/WM_CLASS changes on XID-matched X11 windows do not trigger
snapshot/rematch or channel frames. Exact XID matching keeps the Shell frame
steady through title and WM_CLASS changes; genuine releases and CSD
transitions still drop it. Configure events reuse cached eligibility without
re-reading window properties; helper publishes no tag frames for title, class
or configure changes.

On GNOME Shell 46–51 the same model covers eligible X11/XWayland windows. The
X11 helper marks an eligible window undecorated through `_MOTIF_WM_HINTS` and
writes `_NET_WM_WINDOW_TAG=ssd-frame:ssd`; Mutter applies both as live
property changes, drops its own X11 frame and `Meta.Window.decorated` becomes
false. On GNOME Shell 49–51 the existing native tag source reads the tag
through `get_tag()`. On 46–48, where Mutter has no X11 tag atom, the helper
also publishes XID-only tag entries over a tag channel (`client=1`,
`win=<client XID>`, `pid=0`, tag `ssd-frame:ssd`) without `app_id`, `title`
or `geometry` metadata and without X-Resource PID queries; the proxy tag
source matches `entry.win` exactly to `Meta.Window`'s client XID from
`win.xwindow`. A broken tag channel makes it restore or leave Mutter's
decoration and exit for recovery, while 49–51 native property tags are
unaffected. The Shell draws its normal frame, reserved titlebar, modes,
controls, rounded corners/shadow and colour sampling around the client.
Transient dialogs with a resolving `WM_TRANSIENT_FOR` parent qualify even when
Mutter marks them skip-taskbar; they are tracked and framed like any other
tagged window while `x11-decorations` is enabled and a live helper is
available, and the Shell rescans open windows when the helper starts or
restarts so a dialog opened while it was off or unavailable is picked up.
Normal windows and non-transient dialogs with explicit skip-taskbar,
override-redirect windows and other window types stay untouched. The client
stays a normal `Meta.Window`/XWayland surface, so input, focus, overview and
workspace clones, drag, resize, maximize, tile and fullscreen reuse the
existing paths.

The frame actor is a child of the client `Meta.WindowActor`; the analytic
chrome actor and resize handles live in `global.window_group` as Shell actors
and are painted during the Shell's normal window composition.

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
an ordinary Mutter window.

On GNOME Shell 46–51 the same binary also runs as an X11 helper
(`--x11-decorations --exit-with-parent`) when the `x11-decorations` setting
is on (the default). It connects to Xwayland through `DISPLAY`/`XAUTHORITY`
as an ordinary X11 client, not a window manager or stream proxy. Takeover
requires an executable binary, `DISPLAY` and a running helper process. It
backs up `_MOTIF_WM_HINTS` in `_WINDOW_TWEAKS_ORIG_MOTIF`, clears the X11
frame request and writes `_NET_WM_WINDOW_TAG=ssd-frame:ssd`; release clears
the tag before restoring the hints. A graceful shutdown inspects the current
hints and preserves client-authored ones, matching the one-shot restore. On
49–51 Mutter reads the tag natively; on 46–48 the helper also publishes the
tag over its tag channel as XID-only entries (`client=1`, `win=<client XID>`,
`pid=0`) with no metadata or X-Resource PID query, and exits for recovery if
the channel breaks. Normal and dialog windows at least 120×80 are eligible,
including transient dialogs with a resolving
`WM_TRANSIENT_FOR` parent that Mutter marks skip-taskbar; normal windows and
non-transient dialogs with explicit skip-taskbar, override-redirect and other
window types are left untouched. A runtime hint rewrite does not flicker the
Shell frame while the SSD tag remains; if the helper hangs and Mutter
decorates the window under a stale tag, the Shell drops its frame after a
short grace timeout to avoid a double titlebar, and a window released to CSD
is re-adopted by the CSD rounder. Startup reconciles existing windows, crash
recovery restores hints from the backup property, and the extension restarts
an unexpectedly exited helper with bounded backoff while enabled; a helper
restart creates a new tag channel on 46–48. On disable the supervisor stops
the helper and runs the one-shot `--x11-restore` when needed, so tags and
hints are restored even if the helper is dead or force-exited. Restore
preserves hints changed by a client while the helper was dead or stopped,
scans withdrawn or unmapped windows carrying a backup, times out hung
restores, and keeps failed or timed-out restores pending with retries,
blocking helper startup until a restore succeeds. A helper crash while
enabled restarts it to reconcile from the backup without forcing a one-shot
restore first. See the proxy
[README](../apps/ssd-decoration-proxy/README.md) for the full rules and
[`session.md`](session.md) for lifecycle and disable behavior.

## Extension layout

`extension.js` creates one `FrameTracker` on enable and destroys it on
disable. The rest of the extension is split into explicit layers:

- `lib/tracker.js` is the composition root. It owns the window table, tag
  subscription/matching, layout and stacking, settings and per-app rules, and
  registers features.
- `lib/frame.js` is the per-window coordinator and public host facade; it
  composes collaborators, exposes the facade used by frame support modules
  and features, and owns frame lifecycle. `lib/frame/` holds its focused
  collaborators: geometry cache and monitor/work-area decisions
  (`layout.js`), the full layout pass and layout cache (`layoutPass.js`),
  frame visibility/state sync
  (`syncPass.js`), theme/style state and Stylist application (`appearance.js`),
  mode/settings/style-update transitions (`configuration.js`), titlebar
  content and control arrangement (`titlebar.js`), reserved-strip movement
  (`reservation.js`), actor-follow constraints (`follow.js`), signal wiring
  (`bindings.js`), the mode host context (`modeContext.js`), fullscreen
  (`fullscreen.js`) and the overview/workspace clone layers (`layers.js`).
- `lib/core/` is pure logic shared across the extension without Shell or GI
  dependencies: geometry decisions, the `ChromeMode` contract and policy
  flags, shared mode box geometry, decoration tags, default sizes,
  decoration-layout parsing, toolkit detection and deterministic cache-key /
  snapshot comparison helpers (`stateKey.js`).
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
- `lib/color/` owns the sampling analysis pipeline (CPU/GPU strip analysis
  and the window-colour fallback readback).
- `lib/chrome/` holds the analytic shadow/outline chrome, the `SurfaceEffect`
  GPU titlebar/pill/partition shapes, the `TopSampleEffect` GPU top-band
  capture/reduction, the rounded content effects, the paint-volume mask and
  clone sources. `decorationSurface.js`
  owns the shared per-window rendering stack used by both `Frame` and the CSD
  rounder: `RoundedContentEffect` attachment and geometry, the `RoundedMaskMap`
  paint-volume clip, `WindowChrome` state/layout/visibility and restacking,
  overview buffer hold/trim and chrome clone-layer description. Frame keeps
  its chrome-mode, reserved-strip and fullscreen policy; the CSD rounder keeps
  its toolkit, Rounded Window Corners deferral, radius and shadow-look policy.
- `lib/features/` holds non-mode responsibilities. Self-contained features are
  single files; features with their own implementation live in a directory
  with the feature lifecycle in `index.js` (CSD rounding, disable guard, Steam
  game rules, X11 decorations, overview and workspace mirrors) or as a shared
  domain (`features/proxy/`). `features/steamGames/` owns the `/proc/<pid>/maps`
  probes and pure matcher for the built-in Steam game SSD rule and exposes it
  through the `steamGames` service.
  `windowMenu.js` owns the single Shell window-menu patch; features contribute
  entries through its `windowMenu` service instead of patching the menu
  themselves. `features/contracts.js` holds the pure service registry, theme
  state and disable-handoff contracts. The CSD rounder follows the tracker's
  window-added/removed/sync/restack events instead of keeping a second global
  window-created lifecycle.
- `lib/prefs/` contains the preferences application: window construction,
  previews, rule editor, CSS and shared constants. It is only imported by
  `prefs.js` and prefs tests, never by the Shell extension runtime.
- `lib/compat/` holds only the Shell version/capability table, thin API
  adapters and pure mapping helpers (`version.js`/`runtime.js`, `shell.js`,
  `keyboard.js`, `window.js`, `layout.js`, `cursor.js`, `theme.js`, native
  `tags.js`, `render.js` and prefs-only `prefs.js`). Stateful or I/O-heavy
  fallbacks live outside it: `behavior/cursor.js` + `behavior/legacyCursor.js`
  (46–49 cursor facade and simulation), `features/proxyTags/` (tag source
  assembly, native/proxy implementations, incremental entry indexing and the
  channels used by the Wayland proxy and 46–48 X11 helper) and
  `core/tagMatcher.js` (pure frame parser/cache/matcher).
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
everything through `TrackerContext`: settings, read-only window/frame/tag
queries (`watchedWindows()`, `isWatched()`, `isDecorated()`, `allFrames()`,
`allCsdFrames()`, `frameForWindow()`, `lookupFrame()`, `frameForClientActor()`,
`tagForWindow()`), services, poll, sync and restack events. They never import
the tracker or frame modules directly and never traverse the tracker's raw
window/frame maps. Features are enabled in order and disabled in reverse.

Cross-feature services are declared with `static requires` and `static
provides` on the feature class. The context validates requirements before each
feature enables and verifies that providers registered what they declared;
providers revoke their service on disable, after their consumers are disabled.
Current services are `theme` (StyleWatcher), `windowMenu` (WindowMenu),
`csdRounder` (CsdRounder) and `disableIntent` (DisableGuard). Consumers resolve
them with `ctx.require(name)`; the tracker uses `ctx.getService(name)` only for
optional runtime lookups.

The disable handoff is an explicit contract: DisableGuard owns a
`DisableHandoff` service and records `{stopProxy, relaunch}` when a disable is
confirmed (or no managed apps are open). Because DisableGuard is registered
before ProxySession and ProxySession requires `disableIntent`, reverse disable
order lets ProxySession read `stopProxy` to stop or detach the proxy first;
DisableGuard then reads `relaunch`, clears the handoff and schedules relaunches
after teardown.

## Failure behaviour

The extension is optional. If it is missing, disabled or incompatible with the
running Shell, the proxy withholds server-side decorations before the client's
first commit, so the client falls back to client-side decoration or an
undecorated window. There is no fallback to a nested compositor.

The X11 helper is optional in the same way and is gated by the
`x11-decorations` setting. X11/XWayland takeover requires GNOME Shell 46–51,
`DISPLAY`, an executable helper binary and a running helper; where the
setting is off, the binary is missing or not executable, `DISPLAY` is
unavailable, or the helper is stopped, X11 windows keep Mutter's decorations.
Stopping the helper clears its tags and restores Mutter's decorations while
leaving X11 clients running; the one-shot `--x11-restore` covers a dead,
killed or force-exited helper. Failed or timed-out restores stay pending with
retries, and helper crashes while enabled restart the helper to reconcile
from its backup without forcing a one-shot restore. Shutdown and one-shot
restore both preserve client-authored hints changed while the helper was
running or dead.

See [`session.md`](session.md) for the runtime lifecycle.
