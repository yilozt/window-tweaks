# System and distribution packaging

The default install is per user:

```sh
extension/script/install.sh --bin PATH --enable
```

It writes the `window-tweaks@yilozt` GNOME Shell extension, its bundled
decoration proxy in `bin/ssd-decoration-proxy` and its settings schema into
the user's XDG data directory. There is no systemd user unit, preset, login
autostart entry or separate session helper: the extension starts and stops
its proxy while it is enabled.

Packages use the same install script with `--system`, which stages the
distribution layout below an absolute prefix. Always stage it first:

```sh
extension/script/install.sh --system \
    --prefix /usr --destdir "$PWD/pkgroot" \
    --bin target/x86_64-unknown-linux-musl/release/ssd-decoration-proxy
```

The package manager owns the installed layout; `--destdir` stages the same
files below a package root without enabling anything.

## What `--system` installs

With the default `--prefix /usr`:

| Path | Purpose |
| --- | --- |
| `/usr/share/gnome-shell/extensions/window-tweaks@yilozt/` | Shell frame extension, including `bin/ssd-decoration-proxy` |
| `/usr/share/glib-2.0/schemas/org.gnome.shell.extensions.window-tweaks.gschema.xml` | Shell frame settings schema |
| `/usr/share/doc/ssd-frame/*.md` | Shell frame, packaging and latency docs |

No files are installed in `/usr/bin`, `/usr/lib/systemd/user`,
`/usr/lib/systemd/user-preset` or `/etc/xdg/autostart`. The extension keeps
no local `schemas/` copy in the system layout, so `Extension.getSettings()`
uses the default schema source; a staging root never gets
`gschemas.compiled`, which the distribution's GLib trigger compiles.

`--bin PATH` copies the built proxy binary into the extension's `bin/`
directory. Release CI builds the proxy for `x86_64-unknown-linux-musl` and
`aarch64-unknown-linux-musl` with the maximum release profile, so the bundled
binary is self-contained and has no system libc/libgcc dependency. The
distro recipes build `ssd-decoration-proxy` with Cargo and pass their binary
through `--bin`; any architecture-specific build must be installed into the
extension directory for that architecture.

The settings window is the extension's preferences page, opened from the
GNOME Extensions app or with:

```sh
gnome-extensions prefs window-tweaks@yilozt
```

`--uninstall` removes the files the installer owns. It never calls
`gnome-extensions`, `systemctl` or dconf for a staged layout and never deletes
user dconf values.

`--destdir` is a staging root: files are written below `$DESTDIR`, while
documentation paths stay logical. A live user install runs
`glib-compile-schemas` in the installed schema directory when available; the
extension installer never enables the extension on its own. Each user opts in
once with:

```sh
gnome-extensions enable window-tweaks@yilozt
```

## No systemd or login autostart

Earlier setups installed a socket-activated user service and a login setup
entry. They are gone. The Shell extension is the only owner of the proxy:

- on `enable()`, the extension captures Mutter's original `WAYLAND_DISPLAY`
  before launch routing changes the Shell environment, then spawns
  `bin/ssd-decoration-proxy --listen wayland-ssd --exit-with-parent` with
  `SSD_DECORATION_UPSTREAM` set to that display;
- the proxy binds `$XDG_RUNTIME_DIR/wayland-ssd` (or
  `SSD_FRAME_SESSION_DISPLAY`), refusing its own socket as upstream;
- the extension monitors the child, restarts it with bounded backoff if it
  crashes, and stops it on `disable()`; the proxy also exits if GNOME Shell
  dies (`PR_SET_PDEATHSIG`);
- the extension's readiness marker keeps advertising SSD only while the
  extension is running, and `route-launches` (default on) points new Shell
  launches at `wayland-ssd` while the proxy answers `--check`;
- clients launched outside GNOME Shell can still use a manual single-program
  or listening invocation of the proxy; no per-user service is needed.

The only mutable state is in `$XDG_RUNTIME_DIR` (`wayland-ssd` and the
readiness/window-list files). Logind owns `/run/user/$UID`, and the proxy is a
normal child of the user's own GNOME Shell process.

## Tests

```sh
extension/script/check-install.sh
packaging/check-recipes.sh
packaging/check-vendor.sh       # slow cold offline build
```

`check-install.sh` stages the user and `--system` layouts into temporary roots
and verifies:

- extension entry points, compiled user schema, bundled executable proxy and
  mode;
- no systemd unit, preset or autostart entry is created;
- helper/uninstall removes the extension, schema, docs and bundled proxy;
- a system install writes nothing to the caller's `HOME`, `XDG_CONFIG_HOME` or
  `XDG_DATA_HOME` and never calls `gnome-extensions`.

`check-recipes.sh` checks the recipe files themselves (required files, shell
syntax, project URL consistency, archived metadata, vendor/offline flags, osc
copies and installer arguments and a staged install) without requiring
`makepkg`, `dpkg-buildpackage`, `cargo vendor`, `osc` or `rpmbuild`.

## Release binary build

The proxy release profile uses `opt-level = 3`, fat LTO, one codegen unit,
`panic = "abort"` and stripped symbols. CI builds static musl binaries with:

```sh
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
PATH="$(rustc --print sysroot)/lib/rustlib/$(rustc -vV |
    sed -n 's/^host: //p')/bin:$PATH" \
CC_x86_64_unknown_linux_musl=clang \
CFLAGS_x86_64_unknown_linux_musl=--target=x86_64-unknown-linux-musl \
CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld \
cargo build --release --locked --target x86_64-unknown-linux-musl \
    -p ssd-decoration-proxy
```

The `uapi` build script compiles its small C shim through `cc`, so `clang`
is used as the target C compiler in the example. A `musl-gcc`/musl toolchain
works similarly. Verify the result is statically linked with no `NEEDED`
entries before bundling it into the extension artifact.

## Remaining distro work

- A remote OBS/osc project, GPG signing of packages or repositories, and a
  signed RPM build are not part of this repository.
- Debian's in-tree source format is `3.0 (native)`. A distribution archive
  should switch to `3.0 (quilt)`, create `ssd-frame_0.1.0.orig.tar.gz`, use a
  `0.1.0-1` changelog version, include the vendor tree and build the first
  source upload with `-sa`.
- The Arch recipe can build from the checkout or a generated tarball. A
  repository package must publish the tarball, set `source`/`sha256sums`,
  regenerate `.SRCINFO` and sign the package/repository.
- The Fedora and openSUSE RPM specs are statically checked only; they expect a
  published source tarball and distro-specific dependency names.
- GNOME extension review and Shell version support must stay in sync with
  `metadata.json`. Enabling the extension is per user and cannot be done by a
  root package script.
