# Distribution packaging

This directory contains in-tree recipes for Arch Linux and Debian/Ubuntu,
plus Fedora and openSUSE RPM specs and a local openSUSE `osc` layout. All of
them produce one `ssd-frame` package that stages the Shell frame session
route: the `ssd-decoration-proxy`, its per-user session helper, user unit
templates, the login setup entry and the `ssd-frame@local` GNOME Shell
extension with its settings schema.

The frozen nested backend (router, frame and standalone settings app) is still
built and installed by these recipes until that backend is removed, but it no
longer owns the session: the recipes call
`apps/ssd-decoration-proxy/script/install-session.sh --system`, not the old
router installer. They also provide the virtual name `ssd-decoration-proxy`.

The recipes use `https://github.com/yilozt/gnome-ssd-proxy` as the project
URL. The shared schema identity is `org.gnome.shell.extensions.window-tweaks`; the settings
app identity is `org.gnome.shell.extensions.window-tweaks.Settings`. If the project gets a
different public origin, update all recipes together; `check-recipes.sh` fails
if they diverge.

The recipes are packaging only. They do not modify the installer, the
router/frame sources or the long-running session contract described in
`docs/system-packaging.md`.

## What the package installs

The recipes build four binaries and then call the Shell frame installer with
`--system --prefix /usr --sysconfdir /etc --destdir <package root>`:

| Path | Purpose |
| --- | --- |
| `/usr/bin/ssd-decoration-proxy` | Shell-frame decoration proxy (single program or `--listen`) |
| `/usr/bin/ssd-decoration-session` | per-user display setup and launch helper |
| `/usr/lib/systemd/user/ssd-decoration-proxy.{socket,service}` | systemd **user** unit templates |
| `/usr/lib/systemd/user-preset/80-ssd-decoration-proxy.preset` | enables the user socket when presets are applied |
| `/etc/xdg/autostart/ssd-decoration-session-setup.desktop` | records Mutter's display at GNOME login |
| `/usr/share/gnome-shell/extensions/ssd-frame@local/` | Shell frame backend and preferences window |
| `/usr/share/glib-2.0/schemas/org.gnome.shell.extensions.ssd-frame.gschema.xml` | Shell frame settings schema |
| `/usr/share/doc/ssd-frame/` | session, Shell frame, packaging and latency docs |
| `/usr/bin/ssd-decoration-proxy` | legacy nested session router, until the backend is removed |
| `/usr/bin/ssd-frame` | legacy nested compositor, until the backend is removed |
| `/usr/bin/extension/prefs.js` | legacy standalone appearance app |
| `/usr/share/glib-2.0/schemas/org.gnome.shell.extensions.window-tweaks.gschema.xml` | legacy shared appearance schema |
| `/usr/share/applications/org.gnome.shell.extensions.window-tweaks.Settings.desktop` | legacy settings app launcher |
| `/usr/share/icons/hicolor/scalable/apps/org.gnome.shell.extensions.window-tweaks.Settings.svg` | legacy settings app icon |
| `/usr/share/licenses/ssd-frame/` (Arch) or `/usr/share/doc/ssd-frame/` (Debian) | license files |

The recipes fail the build when the legacy settings binary, desktop entry or
icon is missing, so a release package still carries the complete nested
payload while it exists. `install-session.sh --system --destdir` stages the
schema XMLs but deliberately does not write `gschemas.compiled`; the
distribution's GLib schema trigger runs `glib-compile-schemas` on
`/usr/share/glib-2.0/schemas` when the package is unpacked. Arch additionally
runs it from `ssd-frame.install` for post-install and post-upgrade.

The installer never enables or starts a unit and never writes dconf. The
GNU/Linux distribution package only places files. Removing the package never
deletes the user's dconf values.

## Build and runtime dependencies

These are the actual pkg-config/system libraries used by the workspace. The
GTK 4 and libadwaita versions are the crate feature floors (`gtk4` 4.14 and
libadwaita 1.6).

| Needed for | Arch | Debian/Ubuntu |
| --- | --- | --- |
| Rust workspace, edition 2024 / MSRV 1.89 | `rust` (provides `cargo`, `rustc`) | `cargo`, `rustc (>= 1.89)` |
| pkg-config probes in `-sys` crates | `pkgconf` | `pkgconf` |
| frame UI | `gtk4`, `libadwaita` | `libgtk-4-dev (>= 4.14)`, `libadwaita-1-dev (>= 1.6)` |
| appearance schema, `glib-compile-schemas` and dconf backend | `glib2`, `dconf` | `libglib2.0-bin`, `dconf-gsettings-backend` |
| nested renderer (GBM/DRM) | `mesa` (owns `libgbm`), `libdrm` | `libgbm-dev`, `libdrm-dev` |
| EGL runtime used by Smithay | `mesa` (with `libglvnd`) | `libegl-dev`, `libegl1` |
| keyboard handling | `libxkbcommon` | `libxkbcommon-dev` |
| Wayland session | `wayland` | pulled by GTK/libwayland |
| helpers and user manager | `bash`, `systemd` | `bash`, `systemd` |
| Shell integration (optional at runtime) | `gnome-shell` (optdepend) | `gnome-shell` (Recommends) |

There is no separate Arch `gbm` package: `mesa` owns `libgbm.so`. Do not add a
`gbm` dependency on Arch. Xwayland, libinput, libseat, Vulkan and the X11
Smithay backends are not enabled by `extension/Cargo.toml`, so their
development packages are not build dependencies.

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
`prepare()` falls back to a tar copy of the working tree (excluding `.git` and
`target`), so local recipe changes are packaged. For a release, create the
source tarball and publish it beside the recipe:

```sh
cd packaging/arch
./make-source.sh            # ssd-frame-0.1.0.tar.gz from HEAD
sha256sum ssd-frame-0.1.0.tar.gz
```

`prepare()` prefers that tarball when it exists. Replace `source=()` and
`sha256sums=()` with the published URL and hash, and regenerate `.SRCINFO`, for
a repository package. The generated tarball is intentionally not committed.

`ssd-frame.install` prints per-user instructions and runs
`glib-compile-schemas /usr/share/glib-2.0/schemas` (guarded) after install,
upgrade and removal. It never calls `systemctl`, `systemctl --user`,
`gnome-extensions` or the session helper as root. The schema payload is a
single XML file; no compiled cache is shipped.

## Debian / Ubuntu

`dpkg-buildpackage` expects `debian/` at the source root, so copy the recipe
there first:

```sh
# from the repository root
cp -a packaging/debian .
dpkg-buildpackage -us -uc -b
rm -rf debian
```

The `.deb` is written one directory above (`../ssd-frame_0.1.0_amd64.deb`).
Inspect it with:

```sh
dpkg-deb -c ../ssd-frame_0.1.0_amd64.deb | sort
dpkg-deb -I ../ssd-frame_0.1.0_amd64.deb
```

`debian/install` copies the freshly built binaries (proxy, plus the legacy
router, frame and settings app) from `debian/cargo-target/release/`.
`debian/rules` builds all four cargo packages, calls
`apps/ssd-decoration-proxy/script/install-session.sh --system --prefix /usr
--sysconfdir /etc --destdir $(CURDIR)/debian/ssd-frame`, and skips cargo
tests because the session tests need a live Wayland session. The package
Depends includes `libglib2.0-bin` (schema compiler) and
`dconf-gsettings-backend`; Debian's GLib schema trigger compiles the installed
XML on unpack, so no `gschemas.compiled` is shipped. See `debian/README.source`
for the native-source-format choice, the offline vendor flow and the
`-sa`/signing requirements.

### Offline vendoring

The build uses cargo directly, not `dh-cargo`, so a network-isolated build
needs the `Cargo.lock` crates vendored. Create the vendor tree and the cargo
source replacement with:

```sh
packaging/debian/vendor.sh
```

The default tree is `packaging/debian/vendor`; pass another directory or set
`SSD_VENDOR_DIR` to move it. `SSD_VENDOR_CONFIG` overrides where the generated
`.cargo/config.toml` goes (default: repository root). The script runs
`cargo vendor --locked` and fails with the cargo error plus a cache/network
hint if neither the local cache nor crates.io is usable. Both the vendor tree
and `.cargo/config.toml` are git-ignored.

`debian/rules` detects `debian/vendor` (created by the usual `cp -a
packaging/debian .` step) or `packaging/debian/vendor` in an in-tree build. If
either exists, it exports `CARGO_NET_OFFLINE=true` and passes `--locked
--offline` plus an explicit `source.crates-io` → `vendored-sources`
replacement. Without a vendor tree, the normal registry build is unchanged.
The default `.cargo/config.toml` uses the relative
`packaging/debian/vendor` path so a source tarball stays relocatable.

Verify the whole offline path (cold build, empty `CARGO_HOME`, scratch
`CARGO_TARGET_DIR`) with:

```sh
packaging/check-vendor.sh
```

It is not part of the fast `check-recipes.sh`; it takes a full release build.
For a distro archive, use `3.0 (quilt)`, include the vendor tree in the
uploaded source tarball, and build the first source upload with `-sa`; see
`debian/README.source`. No signing key is created here.

`rustc (>= 1.89)` is deliberate: the workspace edition and `wl-proxy` MSRV
require it.

## Per-user setup boundary

The integration is per login session, so the package deliberately ships no
system-manager unit (`/etc/systemd/system` is not used). The units in
`/usr/lib/systemd/user` are templates instantiated by each user's
`systemd --user`; the preset enables the socket when a login hook applies user
presets; `/etc/xdg/autostart/ssd-decoration-session-setup.desktop` records
Mutter's display once per user at GNOME login.

Package installation does nothing on behalf of a user. After install each user
either relies on the next login autostart entry or runs:

```sh
/usr/bin/ssd-decoration-session --setup
systemctl --user enable --now ssd-decoration-proxy.socket
```

`ssd-decoration-session --setup` records that user's Mutter display in
`$XDG_RUNTIME_DIR/ssd-decoration-session/env` and starts the user socket. The
service reads that file optionally; a missing file or an upstream that is the
proxy's own socket falls back to the user manager's display instead of
looping. A Shell reload or logout/login may be needed before the extension
takes effect.

The Shell extension is installed at
`/usr/share/gnome-shell/extensions/ssd-frame@local`; `/usr/share` is in the
default `XDG_DATA_DIRS`. A custom prefix would require the packager to add
`$PREFIX/share` to `XDG_DATA_DIRS`. It is enabled per user; the package does
not write dconf. The shipped session starts the Shell frame socket and the
extension routes Shell launches at the proxy.

The appearance schema is system-wide, but every value is per user. The
`extension/prefs.js` app writes only through `gio::Settings` (dconf); the
package does not seed values, and `pacman -R`, `apt remove` or `rpm -e` only
remove the schema file. Existing dconf values are kept and apply again if the
package is reinstalled.

Distributions that prefer their own login hook can pass `--no-autostart` to
the installer and drop the `/etc/xdg/autostart` entry. `--no-enable` omits the
user preset. Neither changes the per-user boundary or enables anything at
package-install time. The autostart entry is configuration: the Arch recipe
lists it in `backup=()` and Debian in `debian/conffiles`.

## Fedora / RPM

An RPM spec is provided at `packaging/rpm/ssd-frame.spec`. It expects the
release tarball produced by `packaging/arch/make-source.sh` in the RPM SOURCES
directory:

```sh
packaging/arch/make-source.sh ssd-frame-0.1.0.tar.gz
rpmbuild -ba packaging/rpm/ssd-frame.spec
```

The spec uses the same `--system --prefix /usr --sysconfdir /etc --destdir`
Shell frame installer path and installs systemd **user** unit templates, not a
system-manager unit. It requires `glib2` and `dconf` and lists the Shell frame
schema, the legacy appearance schema, the settings desktop entry and icon;
`glib2`'s file trigger compiles the schemas. The BuildRequires are listed in
the spec for Fedora's `gtk4-devel`, `libadwaita-devel`, `mesa-libgbm-devel`,
`wayland-devel` and `wayland-protocols-devel` names; they still cover the
transitional nested payload.

## openSUSE and local osc

`packaging/opensuse/ssd-frame.spec` and `ssd-frame.changes` are the canonical
openSUSE recipe. `packaging/opensuse/osc/` is a local `osc` project layout; its
spec/changes are synchronized copies (checked byte-for-byte), and its
`_service` is committed with every service `mode="disabled"` because there is
no public source branch/release for the fork yet.

Stage exactly what an `osc add`/`osc commit` would upload:

```sh
packaging/opensuse/make-obs-source.sh
# -> packaging/opensuse/osc/{ssd-frame.spec,ssd-frame.changes,_service,
#                             ssd-frame-0.1.0.tar.gz}
```

The script reads the version from `extension/Cargo.toml`, copies the
canonical spec/changes, creates the tarball with
`packaging/arch/make-source.sh` (git `HEAD`, no network), prints the sha256 and
the eventual `osc addremove` / `osc commit` commands. It does not run `osc`,
contact an OBS server or sign anything.

**Not done here:** there is no remote OBS/osc project, no OBS account, no
package upload and no GPG signing key. `rpmbuild`/`osc build` is not available
in this environment either, so the openSUSE spec is still only statically
checked. Enabling the disabled `_service` before a real public branch exists
would fetch unrelated upstream sources; see `packaging/opensuse/osc/README.md`.

## Checks

Run these checks before shipping a recipe change:

```sh
TMPDIR=${TMPDIR:-/tmp} apps/ssd-decoration-proxy/script/check-install.sh
packaging/check-recipes.sh
packaging/check-vendor.sh             # slow offline cold build; after Cargo.lock changes
```

`packaging/check-recipes.sh` is static and fast: required files, `bash -n`
syntax, PKGBUILD metadata and `package()` arguments, Debian
control/changelog/rules fields (including the vendored/offline flags and
README.source requirements), openSUSE spec/osc synchronization and the local
staging helper, plus a staged install using the exact recipe arguments. It
uses `makepkg --printsrcinfo` and `dpkg-parsechangelog` when those tools are
installed but does not require them. It never calls `makepkg`,
`dpkg-buildpackage`, `cargo vendor`, `osc` or `rpmbuild`, and it installs no
packages.

`packaging/check-vendor.sh` is the separate, slower end-to-end offline check:
it copies the tree, vendors or reuses the vendor tree, builds both packages
with `--locked --offline` and an empty `CARGO_HOME`, and reports the elapsed
time and binary paths. Run it after changing `Cargo.lock`, the vendor helper or
`debian/rules`.

The existing `apps/ssd-decoration-proxy/script/check-install.sh` is the
authoritative test of the Shell frame installer's staged layout, permissions,
uninstall behaviour and per-user no-touch contract. The legacy
`packaging/check-recipes.sh` still covers the frozen nested
installer until that backend is removed.

## Remaining distro-specific gaps

**Not done here:** a live remote osc/OBS project, GPG signing of packages or
repositories, and an RPM build (`rpmbuild`/`osc build` was unavailable). No key
was generated and nothing was uploaded.

- Debian's native source format remains convenient for this combined tree. A
  distribution archive should switch to `3.0 (quilt)` with
  `ssd-frame_0.1.0.orig.tar.gz`, a `0.1.0-1` changelog version and a first
  source upload built with `-sa`; vendor the crates in the uploaded source
  (see `debian/README.source`). Signing is a release step, not part of these
  recipes.
- Rust 1.89 or newer is not available in every stable Debian/Ubuntu release;
  older distros need rustup, a backport, or a newer suite.
- The Arch recipe defaults to a checkout build. A repository package must
  publish the tarball, set `source`/`sha256sums`, regenerate `.SRCINFO` and
  sign the package/repository. It sets `options=('!lto')` because makepkg's
  C-level `-flto=auto` produces a GCC LTO object in `uapi` that rust-lld
  cannot link; the real build still leaks a `$srcdir` path into
  `usr/bin/ssd-frame`, so a reproducible repository package should add
  `remap-path-prefix` and re-check.
- The Fedora and openSUSE RPM specs are statically checked only; no RPM build
  environment was available here. They expect a published source tarball and
  distro-specific dependency names.
- The openSUSE osc layout is local. The `_service` is disabled until a public
  source branch/release exists; there is no OBS project and no signer.
- The package does not run the session or Shell extension tests at build
  time; those need a private headless GNOME Shell (`extension/script`,
  `apps/ssd-decoration-proxy/script`). Run them in distro CI separately.
- GNOME extension review and Shell version support must follow
  `extension/metadata.json`. Extensions are enabled per user; root package
  scripts cannot do that.
- Version strings in `PKGBUILD`, `debian/changelog`, the RPM specs, the
  openSUSE `.changes` and the Cargo manifests are kept in sync manually.
  Update them together with a new release; `check-recipes.sh` catches the
  openSUSE copies and `Cargo.toml` mismatch, not every combination.
- The recipes still require `extension/`,
  `data/org.gnome.shell.extensions.window-tweaks.Settings.desktop` and
  `data/icons/hicolor/scalable/apps/org.gnome.shell.extensions.window-tweaks.Settings.svg`
  because the transitional package ships the nested payload. Remove those
  requirements together with that backend.
