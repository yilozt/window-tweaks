# ssd-decoration-proxy

The Wayland decoration proxy of the Shell-frame backend.

It sits between a client and Mutter and does three things:

1. advertises the two decoration protocols Mutter does not implement:
   `zxdg_decoration_manager_v1` and the legacy KDE
   `org_kde_kwin_server_decoration_manager`;
2. answers the decoration negotiation with server-side decoration (policy
   below);
3. tags each such toplevel with `xdg_toplevel_tag = ssd-frame:ssd`.

Everything else is forwarded to Mutter unchanged. The proxy does not render,
buffer frames, or own the client's surfaces: the client stays a normal Mutter
window, and the `window-tweaks@yilozt` GNOME Shell extension draws the chrome around
it (see [`../../docs/shell-frame.md`](../../docs/shell-frame.md)).

Because Mutter does not provide these two globals, a client can only ask for
SSD through this proxy. A client that never binds them is not tagged and keeps
whatever decorations it draws itself; Wine's Wayland driver is the special
case, because it never binds either protocol yet paints its own Win32
titlebar and border inside the surface, so its PE-app_id toplevels are tagged
`ssd-frame:csd` (see [Decoration policy](#decoration-policy)).

## Usage

The GNOME Shell extension owns the proxy in normal use. The extension
directory carries the binary at `bin/ssd-decoration-proxy`; while the extension
is enabled it starts the proxy with the original Mutter display as
`SSD_DECORATION_UPSTREAM`:

```sh
ssd-decoration-proxy --listen wayland-ssd --exit-with-parent
```

The proxy listens on `$XDG_RUNTIME_DIR/wayland-ssd` (or
`SSD_FRAME_SESSION_DISPLAY`), forwards every client to Mutter, and exits when
GNOME Shell exits (`--exit-with-parent` sets a parent-death signal). The
extension keeps supervising the proxy (restarting a crashed one with bounded
backoff) for the rest of the Shell session. A manual disable with open SSD
clients is intercepted by a confirmation dialog listing the managed apps:
confirming stops the proxy, closing the connected clients (optionally
relaunching desktop apps on Mutter as CSD clients). A disable that bypasses
the prompt only detaches, leaving the proxy alive so connected clients keep
their display connection; while disabled its readiness marker is gone, so
new connections withhold SSD and keep CSD. `route-launches` (default on) sets
`WAYLAND_DISPLAY=wayland-ssd` in the Shell process while the readiness check
answers `--check`, so new application launches get SSD chrome without
changing the rest of the session.

The extension installer places the extension and bundled proxy in the user's
XDG data directory:

```sh
extension/script/install.sh --bin PATH --enable
extension/script/install.sh --uninstall
```

`--bin PATH` is normally the self-contained binary built for the target
architecture with `cargo build --release --target x86_64-unknown-linux-musl
-p ssd-decoration-proxy` (CI builds and bundles it). `--system` stages the
same layout below an absolute prefix for a distribution package, with the
extension schema in `$PREFIX/share/glib-2.0/schemas` and documentation in
`$PREFIX/share/doc/ssd-frame`; it never enables the extension or calls
`gnome-extensions`. There is no systemd user unit, preset, login autostart
entry or separate session helper.

A liveness check performs one real Wayland round trip before a caller points
new clients at the socket; a socket left behind by a crashed proxy fails it:

```sh
ssd-decoration-proxy --check --display wayland-ssd
```

For development, a program can be wrapped in one-proxy mode on a private
socket:

```sh
source /tmp/ssd-frame-test-$(id -u)-<name>/env.sh
apps/ssd-decoration-proxy/run-test.sh gtk
apps/ssd-decoration-proxy/run-test.sh --policy explicit gtk
apps/ssd-decoration-proxy/run-test.sh -- gnome-calculator
```

The bundled GTK client opens one SSD window (`probe-default`) and quits after
12 seconds; set `SSD_DECORATION_TEST_STAY=1` to keep it open, or
`SSD_DECORATION_TEST_SINGLE=1` for a single window.

## Decoration policy

`SSD_DECORATION_POLICY` selects what the synthetic globals advertise:

| value | KDE `default_mode` | tagged SSD |
| --- | --- | --- |
| `gtk-default` (default) | `SERVER` | a KDE-only window that relies on the default without a per-surface request; explicit xdg/KDE server-side requests. A client that bound xdg-decoration and created no object is frameless |
| `explicit` | `CLIENT` | only an explicit request (KDE `create` / `request_mode=SERVER`, xdg `set_mode(SERVER_SIDE)`) |

GTK3/GTK4 still negotiate decorations through the legacy KDE protocol;
Qt, Chromium, SDL3 and others use `zxdg_decoration_manager_v1`.

Wine's Wayland driver does not implement xdg-decoration at all (upstream Wine
11.23 has no server-side decoration support). Instead it paints its own Win32
non-client frame (caption, border, window buttons) into the toplevel surface,
so Wine is a client-side decorated client despite binding no decoration
protocol. It sets `app_id` to the PE executable name (`*.exe`) and reports a
zero-origin window geometry; the proxy tags those toplevels `ssd-frame:csd`
in both policies so the Shell keeps Wine's own titlebar instead of drawing a
second SSD titlebar above it. A Wine toplevel that binds xdg-decoration
without creating an object keeps the frameless rule, and a geometry with a
client shadow inset stays `ssd-frame:csd`. The app_id may arrive after the
geometry; a later Wine app_id reopens the inferred origin decision (explicit
protocol decisions stay locked).

## Tags

A toplevel has exactly one tag. The proxy sets:

| tag | meaning |
| --- | --- |
| `ssd-frame:ssd` | the client asked for, or accepted, server-side decoration |
| `ssd-frame:csd` | the client keeps client-side decoration (including Wine's own Win32 frame) |
| `ssd-frame:none` | no decoration request or a frameless toplevel |

The Shell extension decorates only `ssd-frame:ssd`; everything else stays a
normal Mutter window. `SSD_DECORATION_NO_TAG=1` disables tagging for debugging.

## Environment

| variable | effect |
| --- | --- |
| `SSD_DECORATION_UPSTREAM` | Mutter's display for `--listen`; defaults to `WAYLAND_DISPLAY` |
| `SSD_DECORATION_POLICY` | `gtk-default` or `explicit` |
| `SSD_DECORATION_REQUIRE_SHELL` | `0` skips the extension readiness check |
| `SSD_FRAME_READY_PATH` | use this readiness marker path instead of `$XDG_RUNTIME_DIR/ssd-frame-shell-ready` (a devkit test shell points it at its own state) |
| `SSD_DECORATION_NO_TAG` | do not set `xdg_toplevel_tag` |
| `SSD_DECORATION_DECISION_FILE` | append one JSON decision per toplevel to this path |
| `SSD_DECORATION_CHILD_DEBUG` | keep the client's stdout/stderr attached |

The `SSD_DECORATION_TEST_*` variables belong to the bundled test client
(`test/test-client.c`).

## Limits

- X11/Xwayland clients are not tagged yet (Wine windows on the Wayland driver
  are tagged CSD; Wine under Xwayland is not).
- `gtk-default` cannot tell a frameless KDE-only window from a
  default-titlebar one; both are tagged SSD. A client that binds
  xdg-decoration (Qt, Chromium, SDL) and creates no object is classified as
  frameless.
- Wine detection uses Wine's default app_id of the PE executable name
  (`*.exe`); a Wine window with a custom app_id or a non-`.exe` app is not
  recognized. Upstream Wine has no xdg-decoration support, so Wine windows
  keep their Win32 titlebar rather than getting Shell SSD chrome.
- Toplevels tagged after they map are picked up by the extension's poll, but
  the proxy's decision is per toplevel at creation time.
- Readiness is checked when each client connects: the extension writes
  `$XDG_RUNTIME_DIR/ssd-frame-shell-ready` and refreshes it every 30 s, and
  the proxy withholds both decoration globals (and the tag manager) when the
  file is missing or older than 90 s. A proxy started before the extension
  logs `shell_ready=false` and keeps serving; clients that connect after the
  extension starts are decorated without restarting it. Existing connections
  are never migrated: a confirmed disable stops the proxy and closes them; a
  bypassing disable leaves them connected and alive (undecorated until the
  extension is re-enabled), while connections made while it is disabled
  negotiate CSD.
  `SSD_DECORATION_REQUIRE_SHELL=0` skips the check for tests.
