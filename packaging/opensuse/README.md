# openSUSE packaging

`packaging/opensuse/ssd-frame.spec` is the openSUSE variant. It uses
openSUSE package names and ships the same layout as the Fedora RPM spec: the
GNOME Shell extension with its bundled static proxy in
`bin/ssd-decoration-proxy`, its settings schema and documentation. The
extension starts and stops its proxy itself; no systemd user unit, user
preset, login autostart entry or separate session helper is installed.

The package dependency names are:

| Purpose | openSUSE |
| --- | --- |
| build toolchain | `cargo`, `rust`, `pkgconf-pkg-config` |
| extension schema / GSettings | `glib2`, `dconf` |
| Shell integration (runtime recommendation) | `gnome-shell` |

The proxy is a pure Rust Wayland client; it links no GTK, libadwaita, DRM,
GBM, EGL or xkbcommon library. `gnome-shell` is a runtime recommendation, not
a build dependency: the chrome is drawn by the extension inside the running
Shell. Each user enables it once with:

```sh
gnome-extensions enable window-tweaks@yilozt
```

## Local osc project and staging

`packaging/opensuse/osc/` is a local `osc`-style project layout. Its spec and
`.changes` are copies of the canonical files in this directory; the staging
script refreshes them and `packaging/check-recipes.sh` verifies they match.

```sh
# from the repository root
packaging/opensuse/make-obs-source.sh
```

This creates `packaging/opensuse/osc/ssd-frame-<version>.tar.gz` from git
`HEAD` (the same tarball as `packaging/arch/make-source.sh`, no network),
refreshes the local spec/changes, and prints the sha256 and the eventual
`osc addremove` / `osc commit` commands. It does **not** run `osc`, contact an
OBS server or sign anything.

`packaging/opensuse/osc/_service` uses `tar_scm`, but every service is
committed as `mode="disabled"`: there is no public source branch/release for
the Window Tweaks fork yet, so OBS must not fetch the upstream `wl-proxy`
tree by mistake. Before enabling the service, point `url` and `revision` at a
real public branch that contains `apps/ssd-decoration-proxy`, `extension/`
and this packaging.

## Not created here

- **No remote osc project.** No OBS account, project or package exists in this
  work, and `osc` is not installed here. The layout is local only.
- **No signing key.** No GPG key was generated and nothing is signed. OBS
  project signing and repository metadata are outside this repository.
- **No RPM build.** `rpmbuild` and `osc build` are not available here; only
  local staging and the static checks in `packaging/check-recipes.sh` are
  verified.

## Build from a release tarball

The spec expects `ssd-frame-<version>.tar.gz` in the SOURCES directory. The
staging script produces exactly that file:

```sh
packaging/opensuse/make-obs-source.sh
rpmbuild -ba packaging/opensuse/ssd-frame.spec
```

The package installs the extension with its bundled proxy, schema and docs.
No systemd unit or login autostart entry is created; enabling the extension
starts its proxy for that user's Shell session.

Known openSUSE-specific work: package name/repository policy, a real `osc`
project, dependency metadata for non-x86 architectures, and repository
signing.
