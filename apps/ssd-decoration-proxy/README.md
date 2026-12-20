# ssd-decoration-proxy

The Wayland decoration proxy of the Shell-frame backend. It sits between a
client and Mutter and does three things:

1. advertises `zxdg_decoration_manager_v1` and the legacy KDE
   `org_kde_kwin_server_decoration_manager`;
2. answers decoration negotiation according to the configured policy;
3. tags each toplevel so the GNOME Shell extension knows whether to draw
   chrome.

Everything else is forwarded to Mutter unchanged. The proxy does not render,
buffer frames or own client surfaces. The client remains a normal Mutter
window, and the `window-tweaks@yilozt` extension draws the chrome around
tagged windows.

## Use

In normal use the Shell extension owns the proxy. It starts the bundled
`bin/ssd-decoration-proxy` with `--listen wayland-ssd --exit-with-parent` and
forwards to Mutter's original display. The proxy listens on
`$XDG_RUNTIME_DIR/wayland-ssd` and exits with the Shell.

For development, run a listening proxy manually or wrap one program:

```sh
WAYLAND_DISPLAY=wayland-0 ssd-decoration-proxy --listen wayland-ssd &
WAYLAND_DISPLAY=wayland-ssd gtk4-demo

# one-program mode on a private socket
tests/run-proxy.sh -- gtk4-demo
```

A liveness probe performs a real Wayland round trip before callers point
clients at the socket:

```sh
ssd-decoration-proxy --check --display wayland-ssd
```

## Decoration policy

`SSD_DECORATION_POLICY` selects what the synthetic globals advertise:

| Value | KDE `default_mode` | Tagged SSD |
| --- | --- | --- |
| `gtk-default` (default) | `SERVER` | a KDE-only window relying on the default, or an explicit xdg/KDE server-side request; a client that bound xdg-decoration and created no object is frameless |
| `explicit` | `CLIENT` | only an explicit request (`request_mode=SERVER` or xdg `set_mode(SERVER_SIDE)`) |

GTK3/GTK4 negotiate through the KDE protocol; Qt, Chromium and SDL3 use
`zxdg_decoration_manager_v1`.

Wine's Wayland driver implements no decoration protocol and paints its own
Win32 non-client frame into the surface. It uses a PE executable name
(`*.exe`) as `app_id` and reports a zero-origin geometry, so such toplevels are
tagged `ssd-frame:csd` to avoid a second titlebar. A later Wine `app_id`
reopens an inferred origin decision; explicit protocol decisions stay locked.

## Tags

A toplevel has one tag:

| Tag | Meaning |
| --- | --- |
| `ssd-frame:ssd` | the client asked for or accepted server-side decoration |
| `ssd-frame:csd` | the client keeps client-side decoration, including Wine's own frame |
| `ssd-frame:none` | no decoration request or a frameless toplevel |

The Shell extension decorates only `ssd-frame:ssd`.
`SSD_DECORATION_NO_TAG=1` disables tagging for debugging.

## Environment

| Variable | Effect |
| --- | --- |
| `SSD_DECORATION_UPSTREAM` | Mutter's display for `--listen`; defaults to `WAYLAND_DISPLAY` |
| `SSD_DECORATION_POLICY` | `gtk-default` or `explicit` |
| `SSD_DECORATION_REQUIRE_SHELL` | `0` skips the extension readiness check |
| `SSD_FRAME_READY_PATH` | readiness marker path override for a test shell |
| `SSD_DECORATION_NO_TAG` | do not set `xdg_toplevel_tag` |
| `SSD_DECORATION_DECISION_FILE` | append one JSON decision per toplevel |
| `SSD_DECORATION_CHILD_DEBUG` | keep the client's stdout and stderr attached |

Readiness is checked when each client connects. The extension writes
`$XDG_RUNTIME_DIR/ssd-frame-shell-ready` and refreshes it; while the marker is
missing or stale the proxy withholds both decoration globals and the tag
manager so clients keep client-side decorations. See
[`../../docs/session.md`](../../docs/session.md).

## Limits

- X11 and Xwayland clients are not tagged.
- A KDE-only frameless window cannot be distinguished from a default-titlebar
  window under `gtk-default`; both are tagged SSD.
- Wine detection expects the default `.exe` `app_id`.
- Decoration decisions are made per toplevel at creation time. Connections are
  not migrated when the extension is enabled or disabled.
