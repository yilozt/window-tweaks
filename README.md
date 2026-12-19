# Window Tweaks

Window Tweaks gives Wayland applications that ask for **server-side decorations**
an Adwaita-style frame while the application stays a normal Mutter window. A
GNOME Shell extension draws the chrome, so content, input, IME, clipboard and
drag-and-drop stay native and content latency stays at the native floor.
Applications that keep client-side decorations are left alone.

It consists of the Shell frame decoration proxy, the GNOME Shell extension and
the shared Wayland proxy library:

| Component | Purpose |
| --- | --- |
| [`apps/ssd-decoration-proxy`](apps/ssd-decoration-proxy) | Advertises the decoration protocols Mutter lacks, answers server-side decoration, tags toplevels `ssd-frame:ssd`, and forwards everything else to Mutter unchanged. Supports one program and a listening session mode. |
| [`extension/`](extension) | GNOME Shell extension that draws the chrome for tagged windows. Reserved/overlay titlebar, rounded content, shadow, five chrome modes, the user's theme (gtk.css borders, control art, spacing and button layout), top-edge colour sampling, rounded corners for non-libadwaita CSD windows, a preferences window with a chrome preview and an open-window rule picker, and launch routing through the proxy. |
| [`wl-proxy`](wl-proxy) | Wayland proxy library used by the decoration proxy. |

```
client (asks for SSD)
  │  Wayland
  ▼
ssd-decoration-proxy ──▶ Mutter (normal Meta.Window, native content/input)
  │  tags the toplevel ssd-frame:ssd
  ▼
window-tweaks@yilozt Shell extension ──▶ titlebar, controls, border, shadow
```

The extension is optional: without it the proxy withholds server-side
decorations before the client's first commit, and the client keeps its own CSD.

## Install

```sh
# build the self-contained proxy, then install the extension and enable it
cargo build --release --target x86_64-unknown-linux-musl -p ssd-decoration-proxy
extension/script/install.sh \
    --bin target/x86_64-unknown-linux-musl/release/ssd-decoration-proxy \
    --enable
extension/script/install.sh --uninstall

# a package layout below /usr (no enabling, no compiled cache in a staging root)
extension/script/install.sh --system --prefix /usr --destdir /tmp/pkgroot \
    --bin target/x86_64-unknown-linux-musl/release/ssd-decoration-proxy
```

The installer puts the extension, its schema and its bundled
`bin/ssd-decoration-proxy` in the extension directory. There is no systemd
service, socket, preset or login autostart entry: while the extension is
enabled it starts the proxy on `$XDG_RUNTIME_DIR/wayland-ssd` and restarts it
if it exits. Disabling while SSD windows are open is intercepted with a
confirmation dialog with a scrollable list of the managed applications
(application icon, window title and executable path): Cancel keeps the
extension enabled, Close and Disable stops the proxy cleanly (closing the
connected SSD clients), and Reopen and Disable stops it and relaunches the
applications as CSD clients. With no managed SSD windows the disable proceeds
directly and stops the proxy. A disable that bypasses the prompt (Shell
shutdown, session mode, another extension's rebase) only detaches and leaves
the proxy alive so clients are not silently killed; new clients still
negotiate CSD because the readiness marker is removed. The original Mutter
display is captured before `route-launches` (on by default) points new Shell
launches at `wayland-ssd`; D-Bus activated services stay on Mutter.

Log out and back in once after the first extension install: a GNOME Shell that
was already running when the extension directory appeared does not load it.
`extension/script/check-session.sh` then reports the enabled extension, the
fresh readiness marker, the published windows and the bundled proxy.

## Build

Requirements are the Rust toolchain (edition 2024, MSRV 1.89), pkg-config and
the C toolchain. The proxy is a pure Rust Wayland client and links no GTK,
libadwaita, DRM, GBM, EGL or xkbcommon library; the chrome runs in the Shell.
The release profile uses fat LTO, one codegen unit, `panic = "abort"` and
stripped symbols. CI builds self-contained static musl binaries for the
extension artifact:

```sh
rustup target add x86_64-unknown-linux-musl
CC_x86_64_unknown_linux_musl=clang \
CFLAGS_x86_64_unknown_linux_musl='--target=x86_64-unknown-linux-musl' \
    cargo build --release --target x86_64-unknown-linux-musl -p ssd-decoration-proxy
```

## Use

```sh
# normal use: enable the extension; it starts its bundled proxy on wayland-ssd
gnome-extensions enable window-tweaks@yilozt

# manual listening proxy or one-program mode for development
WAYLAND_DISPLAY=wayland-0 ssd-decoration-proxy --listen wayland-ssd &
WAYLAND_DISPLAY=wayland-ssd gtk4-demo
# or: ssd-decoration-proxy -- gtk4-demo
```

The chrome modes and colours are edited in the extension's preferences window:

```sh
gnome-extensions prefs window-tweaks@yilozt
```

- `chrome-mode=always`: a reserved titlebar above the content;
- `chrome-mode=border`: a slim 16 px titlebar strip always visible above the
  content, like always but with no title, icon or buttons; only three centred
  drag dots;
- `chrome-mode=sliding`: a compact outline and theme shadow with no reserved
  strip, with a titlebar
  that slides out over the content when the pointer reaches the top edge;
- `chrome-mode=capsule`: the same compact outline and shadow with no reserved
  strip, with two floating pills at the left and right sides of the window
  that fade in on hover: one with the application icon and the title above
  the application name, and one with the window controls;
- `chrome-mode=hover-transparent`: no reserved strip; a transparent full-width
  titlebar overlays the content and is revealed from the top edge on hover;
  Fullscreen to Window uses the same transparent overlay titlebar;
- `auto-colors`: sample the window's first six pixels while it is visible
  and follow the top edge: only a fixed colour (including a leading colour
  clearly ahead of the rest) tints the reserved titlebar; a photo, a video or
  a translucent strip keeps the theme titlebar and reserved strip. One odd
  sample is confirmed by the next before the colour changes; no headerbar
  separator is drawn. A flat sidebar + divider + content top edge (either
  physical side, so LTR and RTL) partitions the titlebar into the sampled
  sidebar and content bands and carries the divider through it as a border;
- titlebar height, corner radius, title visibility, launch routing
  and per-app rules (give one application its own mode, skip the chrome, or
  keep the theme colours for it). The preferences window shows a short mode
  picker with a live drawing of the selected chrome that follows the
  height, radius and light/dark choice, and warns when Rounded Window
  Corners is enabled next to it.

Maximized, tiled and snapped windows keep their content rect instead of a
reserved strip and draw no titlebar. Normal windows follow Mutter's geometry;
fullscreen and maximized windows draw no decoration effect.

See [`extension/README.md`](extension/README.md) for the full behaviour and
settings list, and
[`apps/ssd-decoration-proxy/README.md`](apps/ssd-decoration-proxy/README.md)
for the proxy contract.

## Tests

```sh
extension/script/smoke-test.sh       # 696 checks, private headless Shell
extension/script/smoke-monitors.sh   # two virtual monitors, 9 checks
extension/script/smoke-scale.sh      # two monitors, 1/1.25/1.6667 scales, 19 checks
extension/script/smoke-hotplug.sh    # monitor unplug/re-plug, 13 checks
extension/script/smoke-rtl.sh        # forced RTL direction, 8 checks
extension/script/latency-check.sh    # native vs the proxy route
extension/script/check-session.sh    # live session: extension, marker, route
```

The tests start their own headless GNOME Shell, D-Bus session, runtime dir and
Wayland socket on a plain white test background; they never touch the running
desktop. `check-session.sh` runs
inside the live session (the installed extension, its readiness marker, the
published windows and the proxy socket); fullscreen scanout and hardware
fractional-scale/RTL checks remain opt-in manual checks, and the script
prints that checklist.

## Documentation

- [`docs/shell-frame.md`](docs/shell-frame.md) — goals, topology, geometry,
  stacking, decoration, input, settings, milestones and risks.
- [`docs/latency.md`](docs/latency.md) — the commit → presented path, the
  acceptance budget and the measured Shell frame numbers.
- [`docs/system-packaging.md`](docs/system-packaging.md) — system and
  distribution packaging.
- [`extension/README.md`](extension/README.md) — extension behaviour,
  settings, install and test details.

## License

`wl-proxy` is dual licensed under MIT and Apache 2.0. Everything else in this
repository is licensed under the GNU General Public License v3.0.
