# System and distribution packaging

The default installer is per user:

```sh
apps/ssd-decoration-proxy/script/install-session.sh
```

> **Legacy route.** The distribution recipes in `packaging/` now stage the
> Shell frame layout through
> `apps/ssd-decoration-proxy/script/install-session.sh --system`; see
> [`shell-frame.md`](shell-frame.md). This document describes the frozen
> nested router installer that remains until that backend is removed.

The opt-in `--system` path stages a distribution layout below an absolute
prefix. Always stage it first:

```sh
apps/ssd-decoration-proxy/script/install-session.sh --system --destdir "$PWD/pkgroot"
sudo apps/ssd-decoration-proxy/script/install-session.sh --system
```

## What `--system` installs

With the default `--prefix /usr` and `--sysconfdir /etc`:

| Path | Purpose |
| --- | --- |
| `/usr/bin/ssd-decoration-session` | per-user session helper (`--setup`, `--run`, ...) |
| `/usr/bin/ssd-decoration-proxy` | `ExecStart` wrapper for the user service |
| `/usr/lib/systemd/user/ssd-decoration-proxy.socket` | **user** socket unit template |
| `/usr/lib/systemd/user/ssd-decoration-proxy.service` | **user** service unit template |
| `/usr/lib/systemd/user-preset/80-ssd-decoration-proxy.preset` | enables the socket when user presets are applied |
| `/etc/xdg/autostart/ssd-decoration-session-setup.desktop` | runs per-user `--setup` at GNOME login |
| `/usr/share/gnome-shell/extensions/window-tweaks@yilozt/` | Shell launch integration |
| `/usr/share/glib-2.0/schemas/org.gnome.shell.extensions.window-tweaks.gschema.xml` | shared appearance schema |
| `/usr/share/applications/org.gnome.shell.extensions.window-tweaks.Settings.desktop` | settings app launcher, when present in the tree |
| `/usr/share/icons/hicolor/scalable/apps/org.gnome.shell.extensions.window-tweaks.Settings.svg` | settings app icon, when present in the tree |
| `/usr/share/doc/ssd-frame/*.md` | router, frame, session and packaging documentation |
| `/usr/share/doc/ssd-frame/ssd-decoration-session/env` | example per-user runtime env file |

`--system` also installs `$BIN_DIR/extension/prefs.js` when a local
`target/release` (or `target/debug`) build exists. Distribution recipes install
the release binary themselves before calling the installer.

`--bin-dir` overrides where the helpers go, `--sysconfdir` overrides `/etc`,
and `--prefix` moves the payload (for example `/opt/ssd`). The autostart entry
defaults to `/etc` because it is in the default `XDG_CONFIG_DIRS` even when the
payload lives elsewhere. A non-`/usr` prefix requires the packager to add
`$PREFIX/share` to `XDG_DATA_DIRS` so GNOME Shell finds the extension and
GSettings finds the schema.

`--no-enable` omits the user preset, `--no-autostart` omits the autostart
entry, and `--uninstall` removes the files the installer owns, including the
schema XML, settings desktop entry and icon. `--uninstall` leaves separately
packaged `ssd-decoration-proxy`/`ssd-frame`/`extension/prefs.js` binaries alone, never
runs `systemctl` or `gnome-extensions`, and never deletes user dconf values.

`--destdir` is a staging root: files are written below `$DESTDIR`, while unit
`ExecStart=`, `Documentation=`, `Exec=` and documentation paths keep their
logical locations.

The schema is staged as
`$PREFIX/share/glib-2.0/schemas/org.gnome.shell.extensions.window-tweaks.gschema.xml`. A live
user or system install runs `glib-compile-schemas` on that directory when the
tool is available. A `--destdir` install deliberately does not write
`gschemas.compiled`: distribution GLib triggers compile the real system schema
directory on unpack, and a package must not ship a cache built from a partial
schema set. Arch's `ssd-frame.install` also runs the compiler directly after
install, upgrade and removal.

## Why no system-manager unit

The integration is per login session:

- the upstream is Mutter's per-login Wayland socket, discovered by the session
  helper;
- the router needs the user's `$XDG_RUNTIME_DIR`, so `wayland-ssd` lives in
  `/run/user/$UID`;
- the Shell extension writes the user's dconf and only affects that user's
  Shell process;
- the service is socket-activated by that user's `systemd --user` manager.

A unit in `/etc/systemd/system` has none of those values. `--system` therefore
ships **user** unit templates in `/usr/lib/systemd/user`, not system units.
Nothing is enabled or started at package-install time; each user opts in at
login.

For the same reason no `tmpfiles.d` rule is shipped. All mutable state is
per-user (`$XDG_RUNTIME_DIR/ssd-decoration-session/env`, `$XDG_RUNTIME_DIR/wayland-ssd`,
`$XDG_CACHE_HOME/ssd-frame`), and logind owns `/run/user/$UID`. The session
helper writes `ssd-decoration-session/env` with mode `0600`; the socket unit uses
`SocketMode=0600`.

## Per-user flow after install

At the next GNOME login `/etc/xdg/autostart/ssd-decoration-session-setup.desktop` runs
`/usr/bin/ssd-decoration-session --setup`. The helper:

1. records Mutter's real display in `$XDG_RUNTIME_DIR/ssd-decoration-session/env`;
2. runs `systemctl --user daemon-reload`, starts and enables
   `ssd-decoration-proxy.socket`, and verifies the router with a real Wayland handshake;
3. enables `window-tweaks@yilozt` with `gnome-extensions` when available
   (best-effort and idempotent; `--no-extension` skips it).

The service has `ConditionPathExists=%t/ssd-decoration-session/env`, so an enabled socket
cannot start a router without a per-user upstream. The preset is for distros
or login hooks that run `systemctl --user preset-all`; `--setup` enables the
socket directly, so the integration works without a preset. A Shell reload or
logout/login may be needed before the extension takes effect. The autostart
entry must not set `X-GNOME-Autostart-Phase`: GNOME 51 skips entries whose
phase is not `Application`, so the setup would not run at login.

## Permissions

- helpers: `0755`;
- units, preset, desktop entries, settings icon, schema XML, documentation and
  extension files: `0644`;
- extension and documentation directories: `0755`.

No setuid, capabilities, daemons or root-owned runtime files are used. Run the
live `--system` install as root; with `--destdir` no root is required when the
staging root is writable.

## Recipes

The installer is not a package manager. A distro recipe builds the release
binaries (`ssd-decoration-proxy`, `ssd-frame`, `extension/prefs.js`), installs them
itself, then calls the installer for the session integration and the appearance
data. The recipes fail loudly when the settings app, desktop entry or icon is
missing, because a release package must contain the complete appearance
payload. The in-tree recipes do exactly that:

- `packaging/arch/PKGBUILD`, `ssd-frame.install` and `make-source.sh`;
- `packaging/debian/` (control, rules, install, changelog, copyright, source
  format and the offline vendor helper);
- `packaging/rpm/ssd-frame.spec` for Fedora;
- `packaging/opensuse/ssd-frame.spec`, `.changes` and the local `osc/` staging
  layout;
- `packaging/check-recipes.sh` (fast static checks) and
  `packaging/check-vendor.sh` (cold offline build).

Packager notes:

- `--no-autostart` avoids `/etc/xdg/autostart` when the distro uses its own
  per-user enablement hook. If the file is kept, setup still runs as the user,
  never as root.
- The preset only enables `ssd-decoration-proxy.socket`; it is safe before setup because
  the service waits for `ssd-decoration-session/env`.
- Do not install `ssd-decoration-session/env` as a real
  `/run/user/*/ssd-decoration-session/env`; it contains an example upstream and must be
  generated per login.
- `/usr/share` is in GNOME Shell's default data path; a custom prefix is not.
- The appearance schema must reach `$datadir/glib-2.0/schemas`. The installer
  stages the XML only; rely on the distro's GLib schema trigger (or Arch's
  `.install` hook) to run `glib-compile-schemas`, and do not ship a manually
  compiled `gschemas.compiled`.
- Package removal deletes the schema file but must not run `dconf reset` or
  remove `~/.config/dconf`; users' appearance values survive a reinstall.
- `ssd-decoration-session --run` remains the fallback for launchers that do not
  inherit the Shell process environment.

### Debian offline vendor flow

The Debian build uses cargo directly, not `dh-cargo`. A clean buildd/chroot
needs a vendor tree:

```sh
packaging/debian/vendor.sh            # -> packaging/debian/vendor + .cargo/config.toml
cp -a packaging/debian .
dpkg-buildpackage -us -uc -b
```

`vendor.sh` runs `cargo vendor --locked` and writes the `source.crates-io` →
`vendored-sources` replacement. The vendor tree and generated config are
git-ignored. `debian/rules` detects `debian/vendor` or
`packaging/debian/vendor`, exports `CARGO_NET_OFFLINE=true`, and passes
`--locked --offline` plus the replacement. With no vendor tree it uses the
ordinary registry build.

The vendor tree belongs in a source upload (normally the orig tarball). Use
`3.0 (quilt)`, `ssd-frame_0.1.0.orig.tar.gz`, and build the first source
package with `-sa`; signing with the maintainer's key (`debsign`) is a release
step. See `packaging/debian/README.source`.

`packaging/check-vendor.sh` proves the offline path without touching the
caller's registry cache: it copies the tree, uses an empty `CARGO_HOME`,
applies the vendor config and runs a release build in a scratch target
directory.

### openSUSE / osc staging

`packaging/opensuse/ssd-frame.spec` and `.changes` are canonical. The `osc/`
directory contains synchronized copies, a disabled `_service` and a README.
Stage what an `osc add`/`osc commit` would upload with:

```sh
packaging/opensuse/make-obs-source.sh
ls packaging/opensuse/osc
```

The script refreshes the copies, creates the tarball from git `HEAD` with
`packaging/arch/make-source.sh`, prints its sha256, and stops. It does not call
`osc`, contact an OBS server or sign anything. The `_service` is
`mode="disabled"` because there is no public source branch/release for this
fork yet.

## Tests

```sh
packaging/check-recipes.sh
packaging/check-recipes.sh
packaging/check-vendor.sh       # slow cold offline build
```

`check-packaging.sh` stages the user and `--system` layouts into temporary
roots with fake `systemctl`/`gnome-extensions`, and verifies:

- helper, unit, extension, autostart, appearance schema and documentation
  paths;
- unit `ExecStart=`, `Documentation=` and desktop `Exec=` point at the logical
  prefix, not the staging root;
- `0644`/`0755` modes;
- a system install writes nothing to the caller's `HOME`, `XDG_CONFIG_HOME` or
  `XDG_DATA_HOME` and never calls the user manager or `gnome-extensions`;
- `--no-enable`/`--no-autostart`, a custom `--prefix` and staged
  `--uninstall`;
- `systemd-analyze --user verify` when available.

`check-recipes.sh` checks the recipe files themselves (required files, shell
syntax, project URL consistency, metadata, vendor/offline flags, osc copies and
`_service`, installer arguments and a staged install) without requiring
`makepkg`, `dpkg-buildpackage`, `cargo vendor`, `osc` or `rpmbuild`.

## Remaining distro work

- A remote OBS/osc project, GPG signing of packages or repositories, and a
  signed RPM build are not part of this repository.
- Debian's in-tree source format is `3.0 (native)`. A distribution archive
  should switch to `3.0 (quilt)`, create `ssd-frame_0.1.0.orig.tar.gz`, use a
  `0.1.0-1` changelog version, include the vendor tree and build the first
  source upload with `-sa`.
- The Arch recipe can build from the checkout or a generated tarball. A
  repository package must publish the tarball, set `source`/`sha256sums`,
  regenerate `.SRCINFO` and sign the package/repository. The build emits a
  non-fatal `$srcdir` path-reference warning from Rust metadata; a reproducible
  package should add `--remap-path-prefix`/strip policy. The recipe sets
  `options=('!lto')` because makepkg's optional C-level LTO makes the `uapi`
  helper a GCC LTO object that rust-lld cannot resolve.
- The Fedora and openSUSE RPM specs are statically checked only; they expect a
  published source tarball and distro-specific dependency names.
- Distros differ on whether a login hook applies systemd user presets or
  whether `xdg/autostart` is used; the installer supports either.
- GNOME extension review and Shell version support must stay in sync with
  `metadata.json`.
- Per-user enablement cannot be done by a root package script; it happens at
  login or with an explicit `systemctl --user enable`.
- A release build needs `extension/` and the settings
  desktop/icon. The recipes stop with an explicit error until those files are
  present; local `install-session.sh` runs tolerate their absence (it still
  installs the schema and leaves the settings payload out).
