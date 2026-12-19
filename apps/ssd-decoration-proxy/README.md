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

One program (the proxy spawns it on a private socket):

```sh
source /tmp/ssd-frame-test-$(id -u)-<name>/env.sh
apps/ssd-decoration-proxy/run-test.sh gtk
apps/ssd-decoration-proxy/run-test.sh --policy explicit gtk
apps/ssd-decoration-proxy/run-test.sh -- gnome-calculator
```

A whole session (listens on a fixed socket, one connection per client):

```sh
WAYLAND_DISPLAY=wayland-0 ssd-decoration-proxy --listen wayland-ssd &
WAYLAND_DISPLAY=wayland-ssd gtk4-demo
```

[`session/ssd-decoration-proxy.socket`](session/ssd-decoration-proxy.socket)
owns `%t/wayland-ssd` and starts
[`session/ssd-decoration-proxy.service`](session/ssd-decoration-proxy.service)
on the first client, so a crashed proxy leaves the socket in place and the
next connection activates a fresh one. The service reads
`SSD_DECORATION_UPSTREAM` from `%t/ssd-decoration-session/env`, written by the
session helper at login; without that file it falls back to the user
manager's `WAYLAND_DISPLAY`, and it refuses an upstream that is its own
socket. The inherited listening descriptor arrives through systemd socket
activation (`LISTEN_FDS`), so the service does not create or unlink the path.

[`session/ssd-decoration-session-setup.desktop`](session/ssd-decoration-session-setup.desktop)
is the login autostart entry: it runs `ssd-decoration-session --setup
--no-start` to record Mutter's display before the socket first activates the
proxy.

A liveness check performs one real Wayland round trip before a caller points
new clients at the socket; a socket left behind by a crashed proxy fails it:

```sh
ssd-decoration-proxy --check --display wayland-ssd
```

The Shell extension uses this check for its `route-launches` setting and sets
`WAYLAND_DISPLAY` in the Shell process while it passes, so new application
launches get SSD chrome without changing the rest of the session.

A per-user installer sets the helper, the listening proxy, the socket,
service, login entry and the extension up:

```sh
apps/ssd-decoration-proxy/script/install-session.sh --no-enable
apps/ssd-decoration-proxy/script/install-session.sh --uninstall
```

`--no-enable` only writes the files (extension, proxy, helper and user
units); without it the installer records the current display, retires the old
`ssd-decoration-proxy` route (stops and disables its user units, hides its login setup
entry and disables its launch extension), enables the extension and starts
the user socket. It does not change the global WAYLAND_DISPLAY. A user
`ssd-decoration-proxy` setup entry and the launch extension's enabled state are saved
and restored by `--uninstall`; a packaged entry below `/etc/xdg` only gets a
hiding override that uninstall removes. `script/check-install.sh` runs the
file-only and enabled paths, including both old-entry cases, under a
temporary HOME and XDG tree with fake
`systemctl`/`gnome-extensions`, so the installer is covered without touching
the real session; the headless smoke test runs it too.

A `--system` install stages the distribution layout instead of enabling
anything:

```sh
apps/ssd-decoration-proxy/script/install-session.sh --system \
    --prefix /usr --sysconfdir /etc --destdir /tmp/pkgroot
```

It writes the proxy and helper below `$PREFIX/bin`, the user unit templates
and `80-ssd-decoration-proxy.preset` below `$PREFIX/lib`, the login entry
below `$SYSCONFDIR/xdg/autostart` (omit it with `--no-autostart`), the
extension below `$PREFIX/share/gnome-shell/extensions/window-tweaks@yilozt` with
its schema in `$PREFIX/share/glib-2.0/schemas`, and the docs. The extension
keeps no local `schemas/` copy, so `Extension.getSettings()` uses the default
schema source; a staging root never gets `gschemas.compiled`, which the
distribution's GLib trigger compiles. `--no-enable` omits the user preset. A
system install never calls `systemctl`, `gnome-extensions` or dconf, never
returns the user to the old route and never reads the caller's home, so it is
safe for a package build; `check-install.sh` covers the staged layout and its
uninstall, including the removal of nested-payload files left by a
transitional package. The settings window is the extension's preferences
page (`gnome-extensions prefs window-tweaks@yilozt`), not a separate app.

A session helper runs clients through the proxy without touching the global
environment:

```sh
apps/ssd-decoration-proxy/script/ssd-decoration-session --setup
apps/ssd-decoration-proxy/script/ssd-decoration-session --run -- gtk4-demo
apps/ssd-decoration-proxy/script/ssd-decoration-session --status
apps/ssd-decoration-proxy/script/ssd-decoration-session --stop
```

It remembers Mutter's display in `$XDG_RUNTIME_DIR/ssd-decoration-session/`
(`upstream` for the helper, `env` for the service), starts the listening
proxy through an already-active user socket or detached (or `--no-start` to
only record the display and let the socket activate the proxy) and launches
apps with `WAYLAND_DISPLAY=wayland-ssd`, falling back to Mutter when the proxy
does not answer the liveness check (a missing socket, or one left behind by a
crashed proxy). `--setup`, `--run`, `--print-env` and `--status` all use the
check when the proxy binary is available.

`run-test.sh` builds the proxy, starts it on a private socket, points
`WAYLAND_DISPLAY` at it and runs the client. The bundled GTK client opens one
SSD window (`probe-default`) and quits after 12 seconds; set
`SSD_DECORATION_TEST_STAY=1` to keep it open, or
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
  extension starts are decorated without restarting it.
  `SSD_DECORATION_REQUIRE_SHELL=0` skips the check for tests.
