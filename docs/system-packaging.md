# System and distribution packaging

The default install is per user. Packaging uses the same installer with
`--system` to stage a distribution layout below an absolute prefix.

## Per-user install

```sh
scripts/install.sh --bin PATH --enable
scripts/install.sh --uninstall
```

The installer writes the `window-tweaks@yilozt` extension, its compiled
settings schema and its bundled proxy at `bin/ssd-decoration-proxy` into the
user's XDG data directory. Enabling is opt-in; `--enable` does it for the
caller. No systemd unit, preset, login autostart entry or session helper is
installed.

After the first install, log out and back in once so a running GNOME Shell
loads the new extension. Then enable it per user:

```sh
gnome-extensions enable window-tweaks@yilozt
```

## System layout

```sh
scripts/install.sh --system \
    --prefix /usr --destdir "$PWD/pkgroot" \
    --bin target/x86_64-unknown-linux-musl/release/ssd-decoration-proxy
```

With the default prefix `/usr`:

| Path | Purpose |
| --- | --- |
| `/usr/share/gnome-shell/extensions/window-tweaks@yilozt/` | extension files and bundled `bin/ssd-decoration-proxy` |
| `/usr/share/glib-2.0/schemas/org.gnome.shell.extensions.window-tweaks.gschema.xml` | extension settings schema |

No files are installed in `/usr/bin`, `/usr/lib/systemd/user`,
`/usr/lib/systemd/user-preset` or `/etc/xdg/autostart`. The system layout keeps
no local `schemas/` copy, so the extension uses the default schema source. A
staging root never gets `gschemas.compiled`; the distribution's GLib trigger
compiles the schema.

`--destdir` writes files below a package root. The Markdown documentation
under `docs/` is not installed by the installer. `--uninstall` removes only
files the installer owns, never calls `gnome-extensions` for a staged layout
and never deletes user dconf values.

## Bundled proxy

`--bin PATH` copies the built proxy into the extension's `bin/` directory. A
package recipe builds `ssd-decoration-proxy` for its architecture and passes
that binary through `--bin`; the extension directory carries the matching
binary for that architecture.

The release profile uses fat LTO, one codegen unit, `panic = "abort"` and
stripped symbols. Static musl binaries are self-contained and need no system
libc or libgcc:

```sh
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
scripts/build-proxy.sh x86_64-unknown-linux-musl
scripts/build-proxy.sh aarch64-unknown-linux-musl
```

The script selects `clang` as the target C compiler, uses the Rust toolchain's
`rust-lld` linker and passes the target triple to C dependencies. Verify the
result is static with no `NEEDED` entries before bundling it. Distribution
recipes may use a musl toolchain instead of clang if they prefer.

The X11 GPU decoration renderer loads `libEGL.so.1` and `libGLESv2.so.2` at
runtime instead of linking them. A native glibc build uses the host EGL/GLES
runtime and falls back to Shell chrome when a library, driver or surfaceless
context is unavailable. A static musl binary has no dynamic loader for those
libraries, so its proxy uses the same Shell-effect fallback; packaging a
dynamic GPU proxy or feature-gated build is tracked in `docs/roadmap.md`.

## Extension zip

`scripts/build-release.sh` builds the static proxy (unless `--bin PATH` is
passed) and packages a GNOME extension zip with `metadata.json` at the archive
root and the GPLv3 license text at `LICENSE`, ready for
`gnome-extensions install`:

```sh
scripts/build-release.sh x86_64-unknown-linux-musl
gnome-extensions install --force dist/window-tweaks-x86_64-unknown-linux-musl.zip
```

CI runs the same script for both x86_64 and aarch64 and uploads the resulting
`window-tweaks-<TARGET>.zip` artifacts. Each release note names the source tree
for the tagged version, alongside the `LICENSE` bundled in the zip.

## Distributor notes

- Keep the extension's GNOME Shell support in sync with `metadata.json`.
- Enabling an extension is a per-user action; a root package script cannot do
  it for the user.
- The extension reads its settings from the installed schema and uses
  standard GNOME Shell extension APIs only.
