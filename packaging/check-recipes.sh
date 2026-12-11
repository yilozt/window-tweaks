#!/bin/bash
# Static checks for the distribution recipes in packaging/.
#
# This does not run makepkg, dpkg-buildpackage or a package build. It checks
# that the recipes are present, parse as shell where applicable, declare the
# real build/runtime dependencies, and stage the session integration through
# the existing --system installer with logical /usr paths.
#
# Usage:
#   packaging/check-recipes.sh
#   TMPDIR=/path packaging/check-recipes.sh
#
# makepkg, dpkg-parsechangelog and systemd-analyze are used when available.

set -u

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
ART=${SSD_PACKAGING_RECIPE_ART:-${TMPDIR:-/tmp}/ssd-packaging-recipes-$$}
FAILURES=0

mkdir -p "$ART"

cleanup() {
    if [ "$FAILURES" -eq 0 ]; then
        rm -rf "$ART"
    else
        echo "artifacts: $ART" >&2
    fi
}
trap cleanup EXIT INT TERM HUP

fail() {
    echo "!! $*" >&2
    exit 1
}

check() {
    local name=$1
    shift
    if "$@" >/dev/null 2>&1; then
        echo "ok   $name"
    else
        echo "FAIL $name"
        FAILURES=$((FAILURES + 1))
    fi
}

echo "== packaging recipe files =="
echo "   artifacts: $ART"

REQUIRED=(
    packaging/README.md
    packaging/arch/PKGBUILD
    packaging/arch/ssd-frame.install
    packaging/arch/make-source.sh
    packaging/debian/control
    packaging/debian/rules
    packaging/debian/install
    packaging/debian/conffiles
    packaging/debian/changelog
    packaging/debian/copyright
    packaging/debian/README.source
    packaging/debian/source/format
    packaging/debian/vendor.sh
    packaging/check-vendor.sh
    packaging/rpm/ssd-frame.spec
    packaging/opensuse/README.md
    packaging/opensuse/ssd-frame.spec
    packaging/opensuse/ssd-frame.changes
    packaging/opensuse/make-obs-source.sh
    packaging/opensuse/osc/ssd-frame.spec
    packaging/opensuse/osc/ssd-frame.changes
    packaging/opensuse/osc/_service
    packaging/opensuse/osc/README.md
)
for file in "${REQUIRED[@]}"; do
    check "required file ${file#packaging/}" test -f "$ROOT/$file"
done
check "Debian rules is executable" test -x "$ROOT/packaging/debian/rules"
check "Debian vendor helper is executable" \
    test -x "$ROOT/packaging/debian/vendor.sh"
check "vendor checker is executable" test -x "$HERE/check-vendor.sh"
check "Arch source helper is executable" \
    test -x "$ROOT/packaging/arch/make-source.sh"
check "openSUSE staging helper is executable" \
    test -x "$ROOT/packaging/opensuse/make-obs-source.sh"
check "recipe checker is executable" test -x "$HERE/check-recipes.sh"

echo
echo "== shell syntax =="
for file in \
    packaging/arch/PKGBUILD \
    packaging/arch/ssd-frame.install \
    packaging/arch/make-source.sh \
    packaging/debian/vendor.sh \
    packaging/check-vendor.sh \
    packaging/opensuse/make-obs-source.sh \
    packaging/check-recipes.sh; do
    check "bash -n ${file#packaging/}" bash -n "$ROOT/$file"
done

CARGO_VERSION=$(awk '
    /^\[package\]/ { package = 1; next }
    package && /^version[[:space:]]*=/ {
        gsub(/["[:space:]]/, "", $3);
        print $3;
        exit
    }
    package && /^\[/ { exit }
' "$ROOT/extension/Cargo.toml")
if [ -z "$CARGO_VERSION" ]; then
    fail "could not read the ssd-frame Cargo.toml version"
fi

PKGBUILD=$ROOT/packaging/arch/PKGBUILD
ARCH_INSTALL=$ROOT/packaging/arch/ssd-frame.install
ARCH_SOURCE=$ROOT/packaging/arch/make-source.sh

echo
echo "== Arch recipe =="
PKGVER=$(sed -n 's/^pkgver=//p' "$PKGBUILD")
check "PKGBUILD pkgver matches Cargo.toml" \
    test "$PKGVER" = "$CARGO_VERSION"

PROJECT_URL=https://github.com/yilozt/gnome-ssd-proxy
for file in \
    packaging/arch/PKGBUILD \
    packaging/debian/control \
    packaging/debian/copyright \
    packaging/rpm/ssd-frame.spec \
    packaging/opensuse/ssd-frame.spec \
    packaging/opensuse/osc/ssd-frame.spec; do
    check "project URL in ${file#packaging/}" \
        grep -Fq "$PROJECT_URL" "$ROOT/$file"
done
for file in \
    packaging/arch/PKGBUILD \
    packaging/debian/control \
    packaging/debian/copyright \
    packaging/rpm/ssd-frame.spec \
    packaging/opensuse/ssd-frame.spec \
    packaging/opensuse/osc/ssd-frame.spec; do
    check "no upstream-only project URL in ${file#packaging/}" \
        bash -c '! grep -Fq "github.com/mahkoh/wl-proxy" "$1"' \
        _ "$ROOT/$file"
done

check "PKGBUILD names the ssd-frame package" \
    grep -Fqx 'pkgname=ssd-frame' "$PKGBUILD"
check "PKGBUILD installs the pacman .install file" \
    grep -Fqx 'install="$pkgname.install"' "$PKGBUILD"
check "PKGBUILD backs up the autostart config" \
    grep -Fq "'etc/xdg/autostart/ssd-decoration-session-setup.desktop'" "$PKGBUILD"
check "PKGBUILD provides the ssd-decoration-proxy name" \
    grep -Fq "provides=('ssd-decoration-proxy')" "$PKGBUILD"
check "PKGBUILD declares an install script" \
    test -f "$ARCH_INSTALL"

for dep in bash dconf glib2 gtk4 libadwaita libdrm libxkbcommon mesa systemd wayland; do
    check "PKGBUILD runtime dependency $dep" \
        grep -Fq "'$dep'" "$PKGBUILD"
done
for dep in rust pkgconf; do
    check "PKGBUILD build dependency $dep" \
        grep -Fq "'$dep'" "$PKGBUILD"
done
check "PKGBUILD does not claim a nonexistent gbm package" \
    bash -c '! grep -Eq "^[[:space:]]*gbm$" "$1"' _ "$PKGBUILD"

check "PKGBUILD disables makepkg's C-level LTO" \
    grep -Fq "options=('!lto')" "$PKGBUILD"
check "PKGBUILD explains the lld/LTO interaction" \
    grep -Fq 'uapi_black_box' "$PKGBUILD"
check "PKGBUILD declares a source array" \
    grep -Eq '^source=\(' "$PKGBUILD"
check "PKGBUILD declares a checksum array" \
    grep -Eq '^sha256sums=\(' "$PKGBUILD"

PREPARE_FN=$(awk '/^prepare\(\)/{f=1} f{print} f&&/^}/{exit}' "$PKGBUILD")
package_has() {
    printf '%s\n' "$1" | grep -Fq -- "$2"
}
check "PKGBUILD prepare prefers a release tarball" \
    package_has "$PREPARE_FN" '$pkgname-$pkgver.tar.gz'
check "PKGBUILD prepare handles a declared source tree" \
    package_has "$PREPARE_FN" '$srcdir/$pkgname-$pkgver'
check "PKGBUILD prepare falls back to the checkout" \
    package_has "$PREPARE_FN" '_srctree'

PACKAGE_FN=$(awk '/^package\(\)/{f=1} f{print} f&&/^}/{exit}' "$PKGBUILD")
check "PKGBUILD has a package() function" test -n "$PACKAGE_FN"
check "PKGBUILD package() calls the Shell frame session installer" \
    package_has "$PACKAGE_FN" 'apps/ssd-decoration-proxy/script/install-session.sh'
check "PKGBUILD package() does not call the router installer" \
    bash -c '! grep -Fq "apps/ssd-decoration-proxy/script/install-session.sh" <<<"$1"' \
    _ "$PACKAGE_FN"
check "PKGBUILD package() uses --system" \
    package_has "$PACKAGE_FN" '--system'
check "PKGBUILD package() uses --prefix /usr" \
    package_has "$PACKAGE_FN" '--prefix /usr'
check "PKGBUILD package() uses --sysconfdir /etc" \
    package_has "$PACKAGE_FN" '--sysconfdir /etc'
check "PKGBUILD package() stages into \$pkgdir" \
    package_has "$PACKAGE_FN" '--destdir "$pkgdir"'
check "PKGBUILD package() installs the router binary" \
    package_has "$PACKAGE_FN" '$pkgdir/usr/bin/ssd-decoration-proxy'
check "PKGBUILD package() installs the frame binary" \
    package_has "$PACKAGE_FN" '$pkgdir/usr/bin/ssd-frame'
check "PKGBUILD package() installs the settings binary" \
    package_has "$PACKAGE_FN" '$pkgdir/usr/bin/extension/prefs.js'
check "PKGBUILD package() installs the proxy binary" \
    package_has "$PACKAGE_FN" '$pkgdir/usr/bin/ssd-decoration-proxy'
check "PKGBUILD build() includes both binaries" \
    bash -c 'grep -Fq -- "--package ssd-decoration-proxy --package ssd-frame" "$1"' \
        _ "$PKGBUILD"
check "PKGBUILD build() includes the settings app" \
    bash -c 'grep -Fq -- "--package extension/prefs.js" "$1"' _ "$PKGBUILD"
check "PKGBUILD fails a release build without settings assets" \
    bash -c 'grep -Fq "release build is missing" "$1"' _ "$PKGBUILD"
check "PKGBUILD installs the licenses" \
    package_has "$PACKAGE_FN" 'usr/share/licenses'

check "Arch .install describes per-user setup" \
    grep -Fq 'ssd-decoration-session --setup' "$ARCH_INSTALL"
check "Arch .install names the user manager command" \
    grep -Fq 'systemctl --user enable --now ssd-decoration-proxy.socket' "$ARCH_INSTALL"
check "Arch .install does not name the router socket" \
    bash -c '! grep -Fq "ssd-decoration-proxy.socket" "$1"' _ "$ARCH_INSTALL"
check "Arch .install does not enable a system unit" \
    bash -c '! grep -Eq "systemctl[[:space:]]+(enable|start)" "$1"' \
        _ "$ARCH_INSTALL"
check "Arch .install compiles the GSettings schemas" \
    grep -Fq 'glib-compile-schemas /usr/share/glib-2.0/schemas' "$ARCH_INSTALL"
check "Arch .install guards the schema compiler" \
    grep -Fq 'command -v glib-compile-schemas' "$ARCH_INSTALL"
check "Arch .install recompiles after removal" \
    bash -c 'grep -A2 -F "post_remove()" "$1" | grep -Fq "_compile_schemas"' \
        _ "$ARCH_INSTALL"
check "Arch recipe installs no system-manager unit" \
    bash -c '! grep -RqsF --exclude-dir=pkg --exclude-dir=src \
        "/etc/systemd/system" "$1"' \
        _ "$ROOT/packaging/arch"
check "make-source.sh creates the PKGBUILD tarball name" \
    grep -Fq 'ssd-frame-$VERSION.tar.gz' "$ARCH_SOURCE"
check "make-source.sh uses git archive" \
    grep -Fq 'git -C "$ROOT" archive' "$ARCH_SOURCE"

if command -v makepkg >/dev/null 2>&1; then
    echo
    echo "== makepkg metadata =="
    check "PKGBUILD parses with makepkg --printsrcinfo" \
        bash -c 'cd "$1" && makepkg --printsrcinfo >/dev/null' \
        _ "$ROOT/packaging/arch"
fi

CONTROL=$ROOT/packaging/debian/control
RULES=$ROOT/packaging/debian/rules
DEB_INSTALL=$ROOT/packaging/debian/install
CHANGELOG=$ROOT/packaging/debian/changelog
COPYRIGHT=$ROOT/packaging/debian/copyright
FORMAT=$ROOT/packaging/debian/source/format

echo
echo "== Debian recipe =="
for field in Source Package Maintainer Build-Depends Architecture Depends Description; do
    check "Debian control has ${field}:" \
        grep -Eq "^${field}:" "$CONTROL"
done
check "Debian control names the source package" \
    grep -Fqx 'Source: ssd-frame' "$CONTROL"
check "Debian control names the binary package" \
    grep -Fqx 'Package: ssd-frame' "$CONTROL"
check "Debian control provides the ssd-decoration-proxy name" \
    grep -Fqx 'Provides: ssd-decoration-proxy' "$CONTROL"
check "Debian control uses Rules-Requires-Root: no" \
    grep -Fqx 'Rules-Requires-Root: no' "$CONTROL"
check "Debian control recommends GNOME Shell" \
    grep -Fq 'Recommends: gnome-shell' "$CONTROL"

for dep in debhelper-compat cargo rustc pkgconf libgtk-4-dev \
    libadwaita-1-dev libgbm-dev libdrm-dev libxkbcommon-dev; do
    check "Debian Build-Depends has $dep" \
        grep -Fq "$dep" "$CONTROL"
done
for dep in '${shlibs:Depends}' '${misc:Depends}' bash dconf-gsettings-backend \
    libglib2.0-bin systemd libegl1; do
    check "Debian binary Depends has $dep" \
        grep -Fq -- "$dep" "$CONTROL"
done

CHANGELOG_VERSION=$(sed -n '1s/^ssd-frame (\([^)]*\)).*/\1/p' "$CHANGELOG")
check "Debian changelog version matches Cargo.toml" \
    test "$CHANGELOG_VERSION" = "$CARGO_VERSION"
check "Debian changelog first line is well formed" \
    bash -c 'head -n1 "$1" | grep -Eq "^ssd-frame \([^)]+\) [a-z-]+; urgency=(low|medium|high|emergency)$"' \
        _ "$CHANGELOG"
check "Debian changelog has a maintainer trailer" \
    grep -Eq '^ -- .+ <[^>]+>  [A-Z][a-z]{2}, [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} [+-][0-9]{4}$' \
        "$CHANGELOG"
if command -v dpkg-parsechangelog >/dev/null 2>&1; then
    check "Debian changelog parses with dpkg-parsechangelog" \
        dpkg-parsechangelog -l "$CHANGELOG"
fi

check "Debian rules uses dh" grep -Fq 'dh $@' "$RULES"
check "Debian rules builds both binaries" \
    grep -Fq -- '--package ssd-decoration-proxy --package ssd-frame' "$RULES"
check "Debian rules builds the settings app" \
    grep -Fq -- '--package extension/prefs.js' "$RULES"
check "Debian rules fails without settings assets" \
    grep -Fq 'release build is missing' "$RULES"
check "Debian rules calls the Shell frame session installer" \
    grep -Fq 'apps/ssd-decoration-proxy/script/install-session.sh --system' "$RULES"
check "Debian rules does not call the router installer" \
    bash -c '! grep -Fq "apps/ssd-decoration-proxy/script/install-session.sh" "$1"' _ "$RULES"
check "Debian rules uses --prefix /usr" \
    grep -Fq -- '--prefix /usr' "$RULES"
check "Debian rules uses --sysconfdir /etc" \
    grep -Fq -- '--sysconfdir /etc' "$RULES"
check "Debian rules stages into the package tree" \
    grep -Fq -- '--destdir $(CURDIR)/debian/ssd-frame' "$RULES"
check "Debian rules installs no system-manager unit" \
    bash -c '! grep -Fq "/etc/systemd/system" "$1"' _ "$RULES"

VENDOR=$ROOT/packaging/debian/vendor.sh
VENDOR_CHECK=$ROOT/packaging/check-vendor.sh
README_SOURCE=$ROOT/packaging/debian/README.source
check "Debian rules detects a vendor tree" \
    grep -Fq 'VENDOR_DIR' "$RULES"
check "Debian rules can use debian/vendor" \
    grep -Fq '$(CURDIR)/debian/vendor' "$RULES"
check "Debian rules can use the in-tree vendor tree" \
    grep -Fq '$(CURDIR)/packaging/debian/vendor' "$RULES"
check "Debian rules sets CARGO_NET_OFFLINE" \
    grep -Fq 'CARGO_NET_OFFLINE = true' "$RULES"
check "Debian rules passes --offline" \
    grep -Fq -- '--offline' "$RULES"
check "Debian rules keeps --locked" \
    grep -Fq -- '--locked' "$RULES"
check "Debian rules sets the vendored source directory" \
    grep -Fq 'source.vendored-sources.directory' "$RULES"
check "Debian rules replaces crates-io with vendored-sources" \
    grep -Fq 'source.crates-io.replace-with="vendored-sources"' "$RULES"

check "Debian vendor helper runs cargo vendor --locked" \
    grep -Fq 'cargo vendor --locked' "$VENDOR"
check "Debian vendor helper writes .cargo/config.toml" \
    grep -Fq '.cargo/config.toml' "$VENDOR"
check "Debian vendor helper writes source replacement" \
    grep -Fq 'vendored-sources' "$VENDOR"
check "Debian vendor helper names the cache/network blocker" \
    grep -Fq 'cargo fetch --locked' "$VENDOR"
check "Debian vendor helper allows a custom vendor directory" \
    grep -Fq 'SSD_VENDOR_DIR' "$VENDOR"

check "README.source documents the vendor helper" \
    grep -Fq 'packaging/debian/vendor.sh' "$README_SOURCE"
check "README.source documents the orig tarball" \
    grep -Fq 'orig.tar.gz' "$README_SOURCE"
check "README.source documents -sa" \
    grep -Fq -- '-sa' "$README_SOURCE"
check "README.source documents signing" \
    grep -Fq 'debsign' "$README_SOURCE"

check "vendor checker uses an empty CARGO_HOME" \
    grep -Fq 'CARGO_HOME="$ART/cargo-home"' "$VENDOR_CHECK"
check "vendor checker forces offline mode" \
    grep -Fq 'CARGO_NET_OFFLINE=true' "$VENDOR_CHECK"
check "vendor checker builds all three packages offline" \
    grep -Fq -- 'cargo build --release --locked --offline -p ssd-decoration-proxy -p ssd-frame -p extension/prefs.js' \
        "$VENDOR_CHECK"
check "vendor checker uses a scratch target directory" \
    grep -Fq 'CARGO_TARGET_DIR="$ART/target"' "$VENDOR_CHECK"

check "gitignore ignores the vendor tree" \
    grep -Fq '/packaging/debian/vendor/' "$ROOT/.gitignore"
check "gitignore ignores the generated cargo config" \
    grep -Fq '/.cargo/' "$ROOT/.gitignore"
check "no vendored crates are tracked" \
    bash -c '! git -C "$1" ls-files -- "packaging/debian/vendor" | grep -q .' \
    _ "$ROOT"

check "Debian install lists the router binary" \
    grep -Eq '^debian/cargo-target/release/ssd-decoration-proxy[[:space:]]+usr/bin$' \
        "$DEB_INSTALL"
check "Debian install lists the frame binary" \
    grep -Eq '^debian/cargo-target/release/ssd-frame[[:space:]]+usr/bin$' \
        "$DEB_INSTALL"
check "Debian install lists the settings binary" \
    grep -Eq '^debian/cargo-target/release/extension/prefs.js[[:space:]]+usr/bin$' \
        "$DEB_INSTALL"
check "Debian install lists the proxy binary" \
    grep -Eq '^debian/cargo-target/release/ssd-decoration-proxy[[:space:]]+usr/bin$' \
        "$DEB_INSTALL"
check "Debian install ships the licenses" \
    grep -Fq 'usr/share/doc/ssd-frame' "$DEB_INSTALL"
check "Debian conffiles covers the Shell frame autostart entry" \
    grep -Fqx '/etc/xdg/autostart/ssd-decoration-session-setup.desktop' \
        "$ROOT/packaging/debian/conffiles"

check "Debian source format is native or quilt" \
    grep -Eq '^3\.0 \((native|quilt)\)$' "$FORMAT"
check "Debian copyright has a Format field" \
    grep -Fq 'Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/' \
        "$COPYRIGHT"
check "Debian copyright has a Files stanza" \
    grep -Eq '^Files:' "$COPYRIGHT"

RPM_SPEC=$ROOT/packaging/rpm/ssd-frame.spec
echo
echo "== RPM recipe =="
check "RPM spec names the ssd-frame package" grep -Eq '^Name:[[:space:]]+ssd-frame$' "$RPM_SPEC"
check "RPM spec version matches Cargo.toml" \
    grep -Eq "^Version:[[:space:]]+$CARGO_VERSION$" "$RPM_SPEC"
check "RPM spec has a source archive" grep -Eq '^Source0:' "$RPM_SPEC"
check "RPM spec builds both binaries" \
    grep -Fq -- '--package ssd-decoration-proxy --package ssd-frame' "$RPM_SPEC"
check "RPM spec builds the settings app" \
    grep -Fq -- '--package extension/prefs.js' "$RPM_SPEC"
check "RPM spec fails without settings assets" \
    grep -Fq 'release build is missing' "$RPM_SPEC"
check "RPM spec requires glib2" \
    grep -Eq '^Requires:[[:space:]]+glib2$' "$RPM_SPEC"
check "RPM spec ships the appearance schema" \
    grep -Fq '%{_datadir}/glib-2.0/schemas/org.gnome.shell.extensions.window-tweaks.gschema.xml' \
        "$RPM_SPEC"
check "RPM spec ships the settings desktop entry" \
    grep -Fq '%{_datadir}/applications/org.gnome.shell.extensions.window-tweaks.Settings.desktop' \
        "$RPM_SPEC"
check "RPM spec ships the settings icon" \
    grep -Fq '%{_datadir}/icons/hicolor/scalable/apps/org.gnome.shell.extensions.window-tweaks.Settings.svg' \
        "$RPM_SPEC"
check "RPM spec calls the Shell frame session installer" \
    grep -Fq 'apps/ssd-decoration-proxy/script/install-session.sh' "$RPM_SPEC"
check "RPM spec does not call the router installer" \
    bash -c '! grep -Fq "apps/ssd-decoration-proxy/script/install-session.sh" "$1"' _ "$RPM_SPEC"
check "RPM spec uses --system" grep -Fq -- '--system' "$RPM_SPEC"
check "RPM spec uses --prefix" grep -Fq -- '--prefix %{_prefix}' "$RPM_SPEC"
check "RPM spec uses --sysconfdir" grep -Fq -- '--sysconfdir %{_sysconfdir}' "$RPM_SPEC"
check "RPM spec stages into buildroot" grep -Fq -- '--destdir %{buildroot}' "$RPM_SPEC"
check "RPM spec ships user unit templates" \
    grep -Fq '%{_prefix}/lib/systemd/user/ssd-decoration-proxy.service' "$RPM_SPEC"
check "RPM spec ships the socket template" \
    grep -Fq '%{_prefix}/lib/systemd/user/ssd-decoration-proxy.socket' "$RPM_SPEC"
check "RPM spec ships the user preset" \
    grep -Fq '%{_prefix}/lib/systemd/user-preset/80-ssd-decoration-proxy.preset' "$RPM_SPEC"
check "RPM spec ships the login setup entry" \
    grep -Fq '%{_sysconfdir}/xdg/autostart/ssd-decoration-session-setup.desktop' "$RPM_SPEC"
check "RPM spec ships no system-manager unit" \
    bash -c '! grep -Fq "/etc/systemd/system" "$1"' _ "$RPM_SPEC"
check "RPM spec ships no retired router extension" \
    bash -c '! grep -Fq "%{_datadir}/gnome-shell/extensions/window-tweaks@yilozt" "$1"' \
    _ "$RPM_SPEC"
check "RPM spec ships the Shell frame extension" \
    grep -Fq '%{_datadir}/gnome-shell/extensions/ssd-frame@local' "$RPM_SPEC"
check "RPM spec ships the Shell frame schema" \
    grep -Fq '%{_datadir}/glib-2.0/schemas/org.gnome.shell.extensions.ssd-frame.gschema.xml' "$RPM_SPEC"
check "RPM spec ships the proxy binary" \
    grep -Fq '%{_bindir}/ssd-decoration-proxy' "$RPM_SPEC"
check "openSUSE notes map Mesa gbm" \
    grep -Fq 'Mesa-libgbm-devel' "$ROOT/packaging/opensuse/README.md"
check "openSUSE notes use pkgconf-pkg-config" \
    grep -Fq 'pkgconf-pkg-config' "$ROOT/packaging/opensuse/README.md"
check "openSUSE notes use the openSUSE spec" \
    grep -Fq 'packaging/opensuse/ssd-frame.spec' "$ROOT/packaging/opensuse/README.md"
check "openSUSE notes document local osc staging" \
    grep -Fq 'packaging/opensuse/make-obs-source.sh' "$ROOT/packaging/opensuse/README.md"
check "openSUSE notes say no remote osc project" \
    grep -Fq 'No remote osc project' "$ROOT/packaging/opensuse/README.md"
check "openSUSE notes say no signing key" \
    grep -Fq 'No signing key' "$ROOT/packaging/opensuse/README.md"
OPENSUSE_SPEC=$ROOT/packaging/opensuse/ssd-frame.spec
OPENSUSE_CHANGES=$ROOT/packaging/opensuse/ssd-frame.changes
OSC_DIR=$ROOT/packaging/opensuse/osc
OSC_SPEC=$OSC_DIR/ssd-frame.spec
OSC_CHANGES=$OSC_DIR/ssd-frame.changes
OSC_SERVICE=$OSC_DIR/_service
OSC_SOURCE=$ROOT/packaging/opensuse/make-obs-source.sh
check "openSUSE spec names the package" \
    grep -Eq '^Name:[[:space:]]+ssd-frame$' "$OPENSUSE_SPEC"
check "openSUSE spec version matches Cargo.toml" \
    grep -Eq "^Version:[[:space:]]+$CARGO_VERSION$" "$OPENSUSE_SPEC"
check "openSUSE changes mention the version" \
    grep -Fq "ssd-frame $CARGO_VERSION" "$OPENSUSE_CHANGES"
check "osc spec is synchronized with the openSUSE spec" \
    cmp -s "$OPENSUSE_SPEC" "$OSC_SPEC"
check "osc changes are synchronized with the openSUSE changes" \
    cmp -s "$OPENSUSE_CHANGES" "$OSC_CHANGES"
check "osc spec version matches Cargo.toml" \
    grep -Eq "^Version:[[:space:]]+$CARGO_VERSION$" "$OSC_SPEC"
check "osc _service uses tar_scm" \
    grep -Fq '<service name="tar_scm"' "$OSC_SERVICE"
check "osc _service is disabled until a public branch exists" \
    grep -Fq 'mode="disabled"' "$OSC_SERVICE"
check "osc _service version matches Cargo.toml" \
    bash -c 'grep -Fq "<param name=\"version\">$2</param>" "$1"' \
    _ "$OSC_SERVICE" "$CARGO_VERSION"
check "osc _service uses the project URL" \
    grep -Fq "$PROJECT_URL.git" "$OSC_SERVICE"
check "osc README says the remote project is not created" \
    grep -Fq 'No remote osc project' "$OSC_DIR/README.md"
check "osc README says nothing is signed" \
    grep -Fq 'No signing key' "$OSC_DIR/README.md"
check "openSUSE staging helper runs the Arch source helper" \
    grep -Fq 'make-source.sh' "$OSC_SOURCE"
check "openSUSE staging helper creates the RPM tarball name" \
    grep -Fq 'ssd-frame-$VERSION.tar.gz' "$OSC_SOURCE"
check "openSUSE staging helper prints osc addremove" \
    grep -Fq 'osc addremove' "$OSC_SOURCE"
check "openSUSE spec uses Mesa-libgbm-devel" \
    grep -Fq 'Mesa-libgbm-devel' "$OPENSUSE_SPEC"
check "openSUSE spec uses pkgconf-pkg-config" \
    grep -Fq 'pkgconf-pkg-config' "$OPENSUSE_SPEC"
check "openSUSE spec builds the settings app" \
    grep -Fq -- '--package extension/prefs.js' "$OPENSUSE_SPEC"
check "openSUSE spec requires glib2" \
    grep -Eq '^Requires:[[:space:]]+glib2$' "$OPENSUSE_SPEC"
check "openSUSE spec ships the appearance schema" \
    grep -Fq '%{_datadir}/glib-2.0/schemas/org.gnome.shell.extensions.window-tweaks.gschema.xml' \
        "$OPENSUSE_SPEC"
check "openSUSE spec ships the Shell frame extension" \
    grep -Fq '%{_datadir}/gnome-shell/extensions/ssd-frame@local' "$OPENSUSE_SPEC"
check "openSUSE spec ships the Shell frame schema" \
    grep -Fq '%{_datadir}/glib-2.0/schemas/org.gnome.shell.extensions.ssd-frame.gschema.xml' "$OPENSUSE_SPEC"
check "openSUSE spec ships the proxy binary" \
    grep -Fq '%{_bindir}/ssd-decoration-proxy' "$OPENSUSE_SPEC"
check "openSUSE spec calls the Shell frame session installer" \
    grep -Fq 'apps/ssd-decoration-proxy/script/install-session.sh' "$OPENSUSE_SPEC"
check "openSUSE spec does not call the router installer" \
    bash -c '! grep -Fq "apps/ssd-decoration-proxy/script/install-session.sh" "$1"' _ "$OPENSUSE_SPEC"
check "openSUSE spec ships user unit templates" \
    grep -Fq '%{_prefix}/lib/systemd/user/ssd-decoration-proxy.service' "$OPENSUSE_SPEC"
check "openSUSE spec ships the login setup entry" \
    grep -Fq '%{_sysconfdir}/xdg/autostart/ssd-decoration-session-setup.desktop' "$OPENSUSE_SPEC"
check "openSUSE spec stages into buildroot" \
    grep -Fq -- '--destdir %{buildroot}' "$OPENSUSE_SPEC"
check "openSUSE spec ships no system-manager unit" \
    bash -c '! grep -Fq "/etc/systemd/system" "$1"' _ "$OPENSUSE_SPEC"

echo
echo "== README boundary =="
README=$ROOT/packaging/README.md
check "README documents the per-user boundary" \
    grep -Fqi 'per-user' "$README"
check "README names the user unit directory" \
    grep -Fq '/usr/lib/systemd/user' "$README"
check "README names the autostart entry" \
    grep -Fq '/etc/xdg/autostart' "$README"
check "README names the extension path" \
    grep -Fq '/usr/share/gnome-shell/extensions/ssd-frame@local' "$README"
check "README names the Shell frame installer" \
    grep -Fq 'apps/ssd-decoration-proxy/script/install-session.sh' "$README"
check "README names the proxy helper" \
    grep -Fq '/usr/bin/ssd-decoration-session' "$README"
check "README names the appearance schema path" \
    grep -Fq '/usr/share/glib-2.0/schemas' "$README"
check "README says removal keeps dconf values" \
    grep -Fq "deletes the user's dconf values" "$README"
check "README documents the RPM recipe" \
    grep -Fqi 'rpm' "$README"
check "README explains that no system unit is shipped" \
    grep -Fqi 'system-manager unit' "$README"
check "README documents Debian offline vendoring" \
    grep -Fq 'packaging/debian/vendor.sh' "$README"
check "README documents check-vendor.sh" \
    grep -Fq 'packaging/check-vendor.sh' "$README"
check "README documents local osc staging" \
    grep -Fq 'packaging/opensuse/make-obs-source.sh' "$README"
check "README says no remote project or signer was created" \
    grep -Fqi 'not done here' "$README"

echo
echo "== staged installer arguments =="
STAGE=$ART/stage
STAGE_HOME=$ART/home
mkdir -p "$STAGE_HOME" "$STAGE/usr/bin"
# The recipes install the freshly built proxy before calling the installer, so
# the installer never has to look for a build tree.
: > "$STAGE/usr/bin/ssd-decoration-proxy"
chmod 755 "$STAGE/usr/bin/ssd-decoration-proxy"
if ! env HOME="$STAGE_HOME" \
    XDG_CONFIG_HOME="$ART/config" \
    XDG_DATA_HOME="$ART/data" \
    "$ROOT/apps/ssd-decoration-proxy/script/install-session.sh" --system \
    --prefix /usr \
    --sysconfdir /etc \
    --destdir "$STAGE" \
    >"$ART/stage.out" 2>"$ART/stage.err"; then
    cat "$ART/stage.out" "$ART/stage.err" >&2
    fail "staged session installer failed with the recipe arguments"
fi
check "staged install keeps the pre-installed proxy" \
    test -x "$STAGE/usr/bin/ssd-decoration-proxy"
check "staged install writes the session helper" \
    test -x "$STAGE/usr/bin/ssd-decoration-session"
check "staged install writes the user service template" \
    test -f "$STAGE/usr/lib/systemd/user/ssd-decoration-proxy.service"
check "staged install writes the user socket template" \
    test -f "$STAGE/usr/lib/systemd/user/ssd-decoration-proxy.socket"
check "staged install writes the user preset" \
    test -f "$STAGE/usr/lib/systemd/user-preset/80-ssd-decoration-proxy.preset"
check "staged install writes the autostart entry" \
    test -f "$STAGE/etc/xdg/autostart/ssd-decoration-session-setup.desktop"
check "staged install writes no retired router units" \
    test ! -e "$STAGE/usr/lib/systemd/user/ssd-decoration-proxy.socket"
check "staged install writes the Shell frame extension" \
    test -f "$STAGE/usr/share/gnome-shell/extensions/ssd-frame@local/metadata.json"
check "staged install writes no retired launch extension" \
    test ! -e "$STAGE/usr/share/gnome-shell/extensions/window-tweaks@yilozt"
check "staged install writes the Shell frame schema" \
    test -f "$STAGE/usr/share/glib-2.0/schemas/org.gnome.shell.extensions.ssd-frame.gschema.xml"
check "staged install writes the appearance schema" \
    test -f "$STAGE/usr/share/glib-2.0/schemas/org.gnome.shell.extensions.window-tweaks.gschema.xml"
check "staged package ships no compiled schema cache" \
    test ! -e "$STAGE/usr/share/glib-2.0/schemas/gschemas.compiled"
if command -v glib-compile-schemas >/dev/null 2>&1; then
    check "staged appearance schema compiles strictly" \
        glib-compile-schemas --strict --dry-run \
        "$STAGE/usr/share/glib-2.0/schemas"
else
    echo "skip appearance schema compile (glib-compile-schemas not installed)"
fi
check "staged install writes the documentation" \
    test -f "$STAGE/usr/share/doc/ssd-frame/shell-frame.md"
check "staged service uses logical /usr/bin path" \
    grep -Fqx 'ExecStart=/usr/bin/ssd-decoration-proxy --listen wayland-ssd' \
        "$STAGE/usr/lib/systemd/user/ssd-decoration-proxy.service"
check "staged service does not leak the staging root" \
    bash -c '! grep -Fq "$2" "$1"' _ \
        "$STAGE/usr/lib/systemd/user/ssd-decoration-proxy.service" "$STAGE"
check "staged autostart uses the logical helper path" \
    grep -Fqx 'Exec=/usr/bin/ssd-decoration-session --setup --no-start' \
        "$STAGE/etc/xdg/autostart/ssd-decoration-session-setup.desktop"
check "staged install writes no system-manager unit" \
    test ! -e "$STAGE/etc/systemd/system"

# The unit's absolute ExecStart=/usr/bin/ssd-decoration-proxy does not exist on
# the build host, so systemd-analyze cannot verify the staged copy in place.
# apps/ssd-decoration-proxy/script/check-install.sh verifies an installed user
# unit where the helper exists; the checks above confirm the logical paths and
# that no staging root leaked into the unit.

echo
if [ "$FAILURES" -ne 0 ]; then
    fail "$FAILURES check(s) failed"
fi
echo "PASS: distribution recipes"
