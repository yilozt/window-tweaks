<h1 align="center">Window Tweaks</h1>

<p align="center"><em>Adds server-side decorations and rounded corners to GNOME Shell 51 windows.</em></p>

![Window Tweaks before and after](assets/window-tweaks-comparison.svg)

> [!NOTE]
> Only GNOME Shell 51 is supported currently.

## Features

- Adds SSD decorations to windows and takes its colours from the system theme.
- Samples colours from window content to build a matching colour scheme.
- Provides several window frame modes.
- Puts a fullscreen app's content inside a normal window, so you can watch a
  video while doing something else.
- Adds rounded corners to CSD apps.

## Install

> [!IMPORTANT]
> Build the bundled proxy first. It is required to act as the Wayland
> connection proxy between applications and Mutter.

The proxy build needs the static musl target and `clang` as its C compiler:

```sh
rustup target add x86_64-unknown-linux-musl
sudo pacman -S clang   # or: sudo apt install clang
```

You can point the script at another compiler with `CC=...`. See
[`docs/system-packaging.md`](docs/system-packaging.md) for other targets,
musl toolchains and packaging details.

Then install and enable the extension:

```sh
scripts/build-proxy.sh
scripts/install.sh \
    --bin target/x86_64-unknown-linux-musl/release/ssd-decoration-proxy \
    --enable
```

Log out and back in once after the first install so a running GNOME Shell loads
the extension. Open the settings window with:

```sh
gnome-extensions prefs window-tweaks@yilozt
```

For system packages, build requirements and uninstall details, see
[`docs/system-packaging.md`](docs/system-packaging.md). More documentation is
under [`docs/`](docs), including the development and test guide at
[`docs/development.md`](docs/development.md).

## Acknowledgements

- [Rounded Window Corners Native](https://github.com/ztrahmet/rounded-window-corners):
  its shader-based rounded window effects and GTK CSS reader were the reference
  for this extension's rendering.
- [wl-proxy](https://github.com/mahkoh/wl-proxy): its Wayland connection proxy
  library handles the protocol forwarding underneath the decoration proxy.

## License

Window Tweaks is licensed under the GNU General Public License v3.0; see
[`LICENSE`](LICENSE).

The bundled [wl-proxy](https://github.com/mahkoh/wl-proxy) crate in `wl-proxy/`
is licensed under either the MIT License or the Apache License 2.0, at your
option; see [`wl-proxy/LICENSE-MIT`](wl-proxy/LICENSE-MIT) and
[`wl-proxy/LICENSE-APACHE`](wl-proxy/LICENSE-APACHE).
