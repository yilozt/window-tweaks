# Window Tweaks

Window Tweaks is a GNOME Shell extension that adds server-side decorations
and rounded corners to windows.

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

Then install and enable the extension:

```sh
cargo build --release --target x86_64-unknown-linux-musl -p ssd-decoration-proxy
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
