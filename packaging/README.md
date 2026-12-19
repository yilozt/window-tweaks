# Distribution packaging

This directory contains in-tree recipes for Arch Linux and Debian/Ubuntu,
plus Fedora and openSUSE RPM specs and a local openSUSE `osc` layout. All of
them produce one `ssd-frame` package that ships the GNOME Shell extension
`window-tweaks@yilozt` with its bundled decoration proxy
(`bin/ssd-decoration-proxy`), its GSettings schema and documentation.

The extension starts and stops the bundled proxy itself while it is enabled.
No systemd user unit, user preset, login autostart entry or separate session
helper is installed. Each user enables the extension with
`gnome-extensions enable window-tweaks@yilozt`; the proxy is a child of the
Shell extension process and exits when the extension is disabled or the
Shell exits.

The recipes use `https://github.com/yilozt/window-tweaks` as the project
URL. The packaged settings schema is
`org.gnome.shell.extensions.window-tweaks`. If the project gets a different
public origin, update all recipes together; `check-recipes.sh` fails if they
diverge.

## What the package installs

| Path | Purpose |
| --- | --- |
| `/usr/share/gnome-shell/extensions/window-tweaks@yilozt/` | Shell frame extension with its bundled proxy in `bin/ssd-decoration-proxy` |
| `/usr/share/glib-2.0/schemas/org.gnome.shell.extensions.window-tweaks.gschema.xml` | Shell frame settings schema |
| `/usr/share/doc/ssd-frame/` | Shell frame, packaging and latency docs |
| `/usr/share/licenses/ssd-frame/` (Arch/Fedora) or `/usr/share/doc/ssd-frame/` (Debian) | license files |

The settings window is the extension's preferences page: open it from the
GNOME Extensions app or with `gnome-extensions prefs window-tweaks@yilozt`.

`extension/script/install.sh --system` stages the extension from the source
tree. The recipes pass the freshly built proxy with `--bin PATH`; the
installer copies it into the extension's `bin/` directory and stages the
schema XML without writing `gschemas.compiled`. The distribution's GLib
schema trigger compiles `/usr/share/glib-2.0/schemas` when the package is
unpacked. Arch additionally runs it from `ssd-frame.install` for post-install
and post-upgrade.

The package never enables the extension or writes dconf. Removing the
package never deletes the user's dconf values.

## Build and runtime dependencies

The bundled proxy is a pure Rust Wayland client. Release builds in CI target
`x86_64-unknown-linux-musl` (and `aarch64-unknown-linux-musl`) with fat LTO,
`panic=abort`, one codegen unit and stripped symbols, producing a static-pie
binary with no system libc, libgcc or other shared-library dependency.

| Needed for | Arch | Debian/Ubuntu |
| --- | --- | --- |
| Rust workspace, edition 2024 / MSRV 1.89 | `rust`, `pkgconf` | `cargo`, `rustc (>= 1.89)`, `pkgconf` |
| extension schema and GSettings | `glib2`, `dconf` | `libglib2.0-bin`, `dconf-gsettings-backend` |
| Shell integration (optional at runtime) | `gnome-shell` (optdepend) | `gnome-shell` (Recommends) |

GTK, libadwaita, GBM, Smithay, Xwayland, libinput, libseat, Vulkan and the
X11 backends are not dependencies.

## Arch Linux

The recipe lives in `packaging/arch`:

```sh
cd packaging/arch

# Static metadata check, then build and install dependencies.
makepkg --printsrcinfo > .SRCINFO
makepkg -s

# Inspect the staged package before installing it.
bsdtar -tf ssd-frame-0.1.0-1-x86_64.pkg.tar.zst | sort
sudo pacman -U ssd-frame-0.1.0-1-x86_64.pkg.tar.zst
```

`PKGBUILD` builds directly from the checkout that contains this recipe. Its
`prepare()` falls back to a tar copy of the working tree (excluding `.git`,
`target` and `extension/bin`), so local recipe changes are packaged. For a
release, create the source tarball and publish it beside the recipe:

```sh
cd packaging/arch
./make-source.sh            # ssd-frame-0.1.0.tar.gz from HEAD
sha256sum ssd-frame-0.1.0.tar.gz
```

`prepare()` prefers that tarball when it exists. `ssd-frame.install` prints
the per-user `gnome-extensions enable window-tweaks@yilozt` instruction and
runs `glib-compile-schemas /usr/share/glib-2.0/schemas` (guarded) after
install, upgrade and removal. It never calls `systemctl`,
`gnome-extensions` or any session process as root.

## Debian / Ubuntu

`dpkg-buildpackage` expects `debian/` at the source root, so copy the recipe
there first:

```sh
# from the repository root
cp -a packaging/debian .
dpkg-buildpackage -us -uc -b
rm -rf debian
```

The resulting `.deb` installs the extension with its bundled proxy, schema
and docs. `debian/rules` builds `ssd-decoration-proxy` with Cargo and passes
the binary to `extension/script/install.sh --system --bin ...`.
`debian/install` lists the GPL/MIT/Apache license files only. See
`packaging/debian/README.source` for offline vendoring and signing notes. A
clean source package needs vendored crates:

```sh
packaging/debian/vendor.sh
```

`debian/rules` detects `debian/vendor` or `packaging/debian/vendor` and
switches Cargo to offline mode with source replacement; the vendor tree is
git-ignored and belongs in a source upload rather than the repository.

## Fedora and openSUSE RPMs

`packaging/rpm/ssd-frame.spec` is the Fedora spec.
`packaging/opensuse/ssd-frame.spec` is the openSUSE variant using
`pkgconf-pkg-config` and openSUSE dependency names. Both build the proxy
with Cargo and call `extension/script/install.sh --system --bin ...`; their
`%files` lists contain only the extension tree, the schema, docs and
licenses, with no `/usr/bin` proxy, systemd unit or autostart entry.

`packaging/opensuse/osc/` is a local `osc` project layout; its spec and
`.changes` copies are kept synchronized with the canonical files by
`packaging/opensuse/make-obs-source.sh`, and `check-recipes.sh` checks they
match. The source service is committed disabled because no public OBS
project or release branch exists. The helper stages the tarball locally and
prints the eventual `osc addremove` / `osc commit` commands; it never
contacts OBS or signs anything.

## Tests and verification

```sh
extension/script/check-install.sh    # user and staged system install/uninstall
packaging/check-recipes.sh           # static recipes + staged package layout
packaging/check-vendor.sh            # slow cold offline vendored build
```

`check-install.sh` verifies that the extension carries its bundled proxy in
`bin/`, compiles the schema, leaves no systemd or autostart files, and
uninstalls cleanly. `check-recipes.sh` checks required files, shell syntax,
PKGBUILD metadata and arguments, Debian control/changelog/rules fields,
spec/osc synchronization and a staged `--system` install with the exact
recipe arguments. `check-vendor.sh` is a separate cold offline build check.

## Remaining distro-specific gaps

- Debian's in-tree source format is `3.0 (native)`. A distribution archive
  should switch to `3.0 (quilt)` with `ssd-frame_0.1.0.orig.tar.gz`, use a
  `0.1.0-1` changelog version and build the first source upload with `-sa`.
- Rust 1.89 or newer may need rustup or a backport on older distro releases.
- The Arch recipe defaults to a checkout build; a repository package must
  publish the tarball, set `source`/`sha256sums` and regenerate `.SRCINFO`.
  The recipe sets `options=('!lto')` because makepkg's C-level `-flto=auto`
  makes the `uapi` C shim a GCC LTO object that rust-lld cannot resolve.
- The Fedora and openSUSE specs are statically checked only; they expect a
  published source tarball and were not built in this repository.
- GNOME extension review and Shell version support must stay in sync with
  `extension/metadata.json`. Enabling the extension is per user; root package
  scripts cannot enable it.
- Version strings in `PKGBUILD`, `debian/changelog`, the RPM specs, the
  openSUSE `.changes` and the Cargo manifests are kept in sync manually;
  `check-recipes.sh` catches the openSUSE copies and Cargo.toml mismatch.
