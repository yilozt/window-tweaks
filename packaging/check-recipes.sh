#!/bin/bash
# Static checks for the distribution recipes in packaging/.
#
# The package layout is one GNOME Shell extension with its decoration proxy
# bundled as extension/bin/ssd-decoration-proxy, its GSettings schema and
# docs. No systemd unit, preset or login autostart entry is shipped.
#
# Usage:
#   packaging/check-recipes.sh
#   TMPDIR=/path packaging/check-recipes.sh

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
    extension/script/install.sh
    extension/script/check-install.sh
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
check "extension installer is executable" \
    test -x "$ROOT/extension/script/install.sh"
check "extension installer check is executable" \
    test -x "$ROOT/extension/script/check-install.sh"

echo
echo "== retired files are gone =="
for gone in \
    apps/ssd-decoration-proxy/script/install-session.sh \
    apps/ssd-decoration-proxy/script/ssd-decoration-session \
    apps/ssd-decoration-proxy/session \
    packaging/debian/conffiles; do
    check "no $gone" test ! -e "$ROOT/$gone"
done

echo
echo "== shell syntax =="
for file in \
    packaging/arch/PKGBUILD \
    packaging/arch/ssd-frame.install \
    packaging/arch/make-source.sh \
    packaging/debian/vendor.sh \
    packaging/check-vendor.sh \
    packaging/opensuse/make-obs-source.sh \
    extension/script/install.sh \
    extension/script/check-install.sh \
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
' "$ROOT/apps/ssd-decoration-proxy/Cargo.toml")
if [ -z "$CARGO_VERSION" ]; then
    fail "could not read the ssd-decoration-proxy Cargo.toml version"
fi

PKGBUILD=$ROOT/packaging/arch/PKGBUILD
ARCH_INSTALL=$ROOT/packaging/arch/ssd-frame.install
ARCH_SOURCE=$ROOT/packaging/arch/make-source.sh

echo
echo "== Arch recipe =="
PKGVER=$(sed -n 's/^pkgver=//p' "$PKGBUILD")
check "PKGBUILD pkgver matches Cargo.toml" test "$PKGVER" = "$CARGO_VERSION"

PROJECT_URL=https://github.com/yilozt/window-tweaks
for file in \
    packaging/arch/PKGBUILD \
    packaging/debian/control \
    packaging/debian/copyright \
    packaging/rpm/ssd-frame.spec \
    packaging/opensuse/ssd-frame.spec \
    packaging/opensuse/osc/ssd-frame.spec; do
    check "project URL in ${file#packaging/}" \
        grep -Fq "$PROJECT_URL" "$ROOT/$file"
    check "no upstream-only project URL in ${file#packaging/}" \
        bash -c '! grep -Fq "github.com/mahkoh/wl-proxy" "$1"' \
        _ "$ROOT/$file"
done

check "PKGBUILD names the ssd-frame package" \
    grep -Fqx 'pkgname=ssd-frame' "$PKGBUILD"
check "PKGBUILD installs the pacman .install file" \
    grep -Fqx 'install="$pkgname.install"' "$PKGBUILD"
check "PKGBUILD declares an install script" test -f "$ARCH_INSTALL"
check "PKGBUILD has no autostart backup" \
    bash -c '! grep -Fq "backup=" "$1"' _ "$PKGBUILD"
check "PKGBUILD has no retired Provides entry" \
    bash -c '! grep -Fq "provides=" "$1"' _ "$PKGBUILD"
for dep in dconf glib2; do
    check "PKGBUILD runtime dependency $dep" \
        grep -Fq "'$dep'" "$PKGBUILD"
done
for dep in rust pkgconf; do
    check "PKGBUILD build dependency $dep" \
        grep -Fq "'$dep'" "$PKGBUILD"
done
check "PKGBUILD does not depend on systemd" \
    bash -c '! grep -Eq "^[[:space:]]*.systemd." "$1"' _ "$PKGBUILD"
check "PKGBUILD disables makepkg's C-level LTO" \
    grep -Fq "options=('!lto')" "$PKGBUILD"
check "PKGBUILD explains the lld/LTO interaction" \
    grep -Fq 'uapi_black_box' "$PKGBUILD"
check "PKGBUILD declares a source array" grep -Eq '^source=\(' "$PKGBUILD"
check "PKGBUILD declares a checksum array" grep -Eq '^sha256sums=\(' "$PKGBUILD"

PREPARE_FN=$(awk '/^prepare\(\)/{f=1} f{print} f&&/^}/{exit}' "$PKGBUILD")
package_has() {
    printf '%s\n' "$1" | grep -Fq -- "$2"
}
check "PKGBUILD prepare prefers a release tarball" \
    package_has "$PREPARE_FN" '$pkgname-$pkgver.tar.gz'
check "PKGBUILD prepare falls back to the checkout" \
    package_has "$PREPARE_FN" '_srctree'

PACKAGE_FN=$(awk '/^package\(\)/{f=1} f{print} f&&/^}/{exit}' "$PKGBUILD")
check "PKGBUILD has a package() function" test -n "$PACKAGE_FN"
check "PKGBUILD package() calls the extension installer" \
    package_has "$PACKAGE_FN" 'extension/script/install.sh'
check "PKGBUILD package() uses --system" \
    package_has "$PACKAGE_FN" '--system'
check "PKGBUILD package() uses --prefix /usr" \
    package_has "$PACKAGE_FN" '--prefix /usr'
check "PKGBUILD package() stages into \$pkgdir" \
    package_has "$PACKAGE_FN" '--destdir "$pkgdir"'
check "PKGBUILD package() passes the built proxy with --bin" \
    package_has "$PACKAGE_FN" '--bin'
check "PKGBUILD build() builds the proxy" \
    grep -Fq -- "--package ssd-decoration-proxy" "$PKGBUILD"
check "PKGBUILD installs the licenses" \
    package_has "$PACKAGE_FN" 'usr/share/licenses'

check "Arch .install describes enabling the extension" \
    grep -Fq 'gnome-extensions enable window-tweaks@yilozt' "$ARCH_INSTALL"
check "Arch .install explains the bundled proxy" \
    grep -Fq 'starts and stops its bundled decoration proxy itself' "$ARCH_INSTALL"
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
check "Debian control uses Rules-Requires-Root: no" \
    grep -Fqx 'Rules-Requires-Root: no' "$CONTROL"
check "Debian control recommends GNOME Shell" \
    grep -Fq 'Recommends: gnome-shell' "$CONTROL"
check "Debian control has no retired Provides" \
    bash -c '! grep -q "^Provides:" "$1"' _ "$CONTROL"
check "Debian control does not depend on systemd" \
    bash -c '! grep -Eq "systemd" "$1"' _ "$CONTROL"

for dep in debhelper-compat cargo rustc pkgconf; do
    check "Debian Build-Depends has $dep" \
        grep -Fq "$dep" "$CONTROL"
done
for dep in dconf-gsettings-backend libglib2.0-bin; do
    check "Debian binary Depends has $dep" \
        grep -Fq -- "$dep" "$CONTROL"
done
check "Debian binary Depends keeps \${misc:Depends}" \
    grep -Fq -- '${misc:Depends}' "$CONTROL"

CHANGELOG_VERSION=$(sed -n '1s/^ssd-frame (\([^)]*\)).*/\1/p' "$CHANGELOG")
check "Debian changelog version matches Cargo.toml" \
    test "$CHANGELOG_VERSION" = "$CARGO_VERSION"
check "Debian changelog first line is well formed" \
    bash -c 'head -n1 "$1" | grep -Eq "^ssd-frame \([^)]+\) [a-z-]+; urgency=(low|medium|high|emergency)$"' \
        _ "$CHANGELOG"
if command -v dpkg-parsechangelog >/dev/null 2>&1; then
    check "Debian changelog parses with dpkg-parsechangelog" \
        dpkg-parsechangelog -l "$CHANGELOG"
fi

check "Debian rules uses dh" grep -Fq 'dh $@' "$RULES"
check "Debian rules builds the proxy" \
    grep -Fq -- "--package ssd-decoration-proxy" "$RULES"
check "Debian rules calls the extension installer" \
    grep -Fq 'extension/script/install.sh --system' "$RULES"
check "Debian rules uses --prefix /usr" \
    grep -Fq -- '--prefix /usr' "$RULES"
check "Debian rules stages into the package tree" \
    grep -Fq -- '--destdir $(CURDIR)/debian/ssd-frame' "$RULES"
check "Debian rules passes the built proxy with --bin" \
    grep -Fq -- '--bin $(CURDIR)/debian/cargo-target/release/ssd-decoration-proxy' "$RULES"
check "Debian rules does not use the retired session installer" \
    bash -c '! grep -Fq "install-session.sh" "$1"' _ "$RULES"
check "Debian rules installs no system-manager unit" \
    bash -c '! grep -Fq "/etc/systemd/system" "$1"' _ "$RULES"

VENDOR=$ROOT/packaging/debian/vendor.sh
VENDOR_CHECK=$ROOT/packaging/check-vendor.sh
README_SOURCE=$ROOT/packaging/debian/README.source
check "Debian rules detects a vendor tree" \
    grep -Fq 'VENDOR_DIR' "$RULES"
check "Debian rules sets CARGO_NET_OFFLINE" \
    grep -Fq 'CARGO_NET_OFFLINE = true' "$RULES"
check "Debian rules passes --offline" \
    grep -Fq -- '--offline' "$RULES"
check "Debian rules keeps --locked" \
    grep -Fq -- '--locked' "$RULES"
check "Debian vendor helper runs cargo vendor --locked" \
    grep -Fq 'cargo vendor --locked' "$VENDOR"
check "Debian vendor helper writes .cargo/config.toml" \
    grep -Fq '.cargo/config.toml' "$VENDOR"
check "README.source documents the vendor helper" \
    grep -Fq 'packaging/debian/vendor.sh' "$README_SOURCE"
check "README.source documents the orig tarball" \
    grep -Fq 'orig.tar.gz' "$README_SOURCE"
check "README.source documents signing" \
    grep -Fq 'debsign' "$README_SOURCE"
check "vendor checker forces offline mode" \
    grep -Fq 'CARGO_NET_OFFLINE=true' "$VENDOR_CHECK"
check "vendor checker builds the proxy offline" \
    grep -Fq -- 'cargo build --release --locked --offline -p ssd-decoration-proxy' \
        "$VENDOR_CHECK"

check "gitignore ignores the vendor tree" \
    grep -Fq '/packaging/debian/vendor/' "$ROOT/.gitignore"
check "gitignore ignores the generated cargo config" \
    grep -Fq '/.cargo/' "$ROOT/.gitignore"
check "gitignore ignores the staged extension binary" \
    grep -Fq '/extension/bin/' "$ROOT/.gitignore"
check "no vendored crates are tracked" \
    bash -c '! git -C "$1" ls-files -- "packaging/debian/vendor" | grep -q .' \
    _ "$ROOT"

check "Debian install ships only licenses" \
    bash -c '! grep -Eq "ssd-decoration-proxy|usr/bin" "$1"' _ "$DEB_INSTALL"
check "Debian install ships the licenses" \
    grep -Fq 'usr/share/doc/ssd-frame' "$DEB_INSTALL"
check "Debian source format is native or quilt" \
    grep -Eq '^3\.0 \((native|quilt)\)$' "$FORMAT"
check "Debian copyright has a Format field" \
    grep -Fq 'Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/' \
        "$COPYRIGHT"

RPM_SPEC=$ROOT/packaging/rpm/ssd-frame.spec
echo
echo "== RPM recipe =="
check "RPM spec names the ssd-frame package" grep -Eq '^Name:[[:space:]]+ssd-frame$' "$RPM_SPEC"
check "RPM spec version matches Cargo.toml" \
    grep -Eq "^Version:[[:space:]]+$CARGO_VERSION$" "$RPM_SPEC"
check "RPM spec has a source archive" grep -Eq '^Source0:' "$RPM_SPEC"
check "RPM spec builds the proxy" \
    grep -Fq -- "--package ssd-decoration-proxy" "$RPM_SPEC"
check "RPM spec requires glib2" \
    grep -Eq '^Requires:[[:space:]]+glib2$' "$RPM_SPEC"
check "RPM spec does not require systemd" \
    bash -c '! grep -Eq "^Requires:.*systemd" "$1"' _ "$RPM_SPEC"
check "RPM spec calls the extension installer" \
    grep -Fq 'extension/script/install.sh' "$RPM_SPEC"
check "RPM spec uses --system" grep -Fq -- '--system' "$RPM_SPEC"
check "RPM spec uses --prefix" grep -Fq -- '--prefix %{_prefix}' "$RPM_SPEC"
check "RPM spec stages into buildroot" grep -Fq -- '--destdir %{buildroot}' "$RPM_SPEC"
check "RPM spec passes the built proxy with --bin" \
    grep -Fq -- '--bin %{_builddir}/%{name}-%{version}/target/release/ssd-decoration-proxy' "$RPM_SPEC"
check "RPM spec ships no systemd unit" \
    bash -c '! grep -Fq "systemd" "$1"' _ "$RPM_SPEC"
check "RPM spec ships no autostart entry" \
    bash -c '! grep -Fq "autostart" "$1"' _ "$RPM_SPEC"
check "RPM spec ships no retired session helper" \
    bash -c '! grep -Fq "ssd-decoration-session" "$1"' _ "$RPM_SPEC"
check "RPM spec ships the Shell frame extension" \
    grep -Fq '%{_datadir}/gnome-shell/extensions/window-tweaks@yilozt' "$RPM_SPEC"
check "RPM spec ships the Shell frame schema" \
    grep -Fq '%{_datadir}/glib-2.0/schemas/org.gnome.shell.extensions.window-tweaks.gschema.xml' "$RPM_SPEC"
check "RPM spec ships the docs" \
    grep -Fq '%{_datadir}/doc/ssd-frame' "$RPM_SPEC"
check "RPM spec ships no /usr/bin payload" \
    bash -c '! grep -Fq "%{_bindir}" "$1"' _ "$RPM_SPEC"

echo "== README boundary =="
README=$ROOT/packaging/README.md
check "README documents the bundled proxy" \
    grep -Fqi 'bundled' "$README"
check "README names the extension path" \
    grep -Fq '/usr/share/gnome-shell/extensions/window-tweaks@yilozt' "$README"
check "README names the Shell frame schema path" \
    grep -Fq 'org.gnome.shell.extensions.window-tweaks.gschema.xml' "$README"
check "README explains the extension manages the proxy" \
    grep -Fqi 'extension starts' "$README"
check "README says no systemd unit is shipped" \
    bash -c '! grep -Eq "systemctl --user enable|ssd-decoration-session --setup" "$1"' "$README"
check "README documents the RPM recipe" grep -Fqi 'rpm' "$README"
check "README documents Debian offline vendoring" \
    grep -Fq 'packaging/debian/vendor.sh' "$README"
check "README documents check-vendor.sh" \
    grep -Fq 'packaging/check-vendor.sh' "$README"
check "README documents local osc staging" \
    grep -Fq 'packaging/opensuse/make-obs-source.sh' "$README"

OPENSUSE_SPEC=$ROOT/packaging/opensuse/ssd-frame.spec
OPENSUSE_CHANGES=$ROOT/packaging/opensuse/ssd-frame.changes
OSC_DIR=$ROOT/packaging/opensuse/osc
OSC_SPEC=$OSC_DIR/ssd-frame.spec
OSC_CHANGES=$OSC_DIR/ssd-frame.changes
OSC_SERVICE=$OSC_DIR/_service
OSC_SOURCE=$ROOT/packaging/opensuse/make-obs-source.sh
echo
echo "== openSUSE recipe =="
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
check "osc _service uses tar_scm" \
    grep -Fq '<service name="tar_scm"' "$OSC_SERVICE"
check "osc _service is disabled until a public branch exists" \
    grep -Fq 'mode="disabled"' "$OSC_SERVICE"
check "openSUSE staging helper runs the Arch source helper" \
    grep -Fq 'make-source.sh' "$OSC_SOURCE"
check "openSUSE staging helper creates the RPM tarball name" \
    grep -Fq 'ssd-frame-$VERSION.tar.gz' "$OSC_SOURCE"
check "openSUSE spec uses pkgconf-pkg-config" \
    grep -Fq 'pkgconf-pkg-config' "$OPENSUSE_SPEC"
check "openSUSE spec requires glib2" \
    grep -Eq '^Requires:[[:space:]]+glib2$' "$OPENSUSE_SPEC"
check "openSUSE spec builds the proxy" \
    grep -Fq -- "--package ssd-decoration-proxy" "$OPENSUSE_SPEC"
check "openSUSE spec ships the Shell frame extension" \
    grep -Fq '%{_datadir}/gnome-shell/extensions/window-tweaks@yilozt' "$OPENSUSE_SPEC"
check "openSUSE spec ships the Shell frame schema" \
    grep -Fq '%{_datadir}/glib-2.0/schemas/org.gnome.shell.extensions.window-tweaks.gschema.xml' "$OPENSUSE_SPEC"
check "openSUSE spec calls the extension installer" \
    grep -Fq 'extension/script/install.sh' "$OPENSUSE_SPEC"
check "openSUSE spec stages into buildroot" \
    grep -Fq -- '--destdir %{buildroot}' "$OPENSUSE_SPEC"
check "openSUSE spec passes the built proxy with --bin" \
    grep -Fq -- '--bin %{_builddir}/%{name}-%{version}/target/release/ssd-decoration-proxy' "$OPENSUSE_SPEC"
check "openSUSE spec ships no systemd unit" \
    bash -c '! grep -Fq "systemd" "$1"' _ "$OPENSUSE_SPEC"
check "openSUSE spec ships no autostart entry" \
    bash -c '! grep -Fq "autostart" "$1"' _ "$OPENSUSE_SPEC"
check "openSUSE spec ships no retired session helper" \
    bash -c '! grep -Fq "ssd-decoration-session" "$1"' _ "$OPENSUSE_SPEC"
check "openSUSE spec ships no /usr/bin payload" \
    bash -c '! grep -Fq "%{_bindir}" "$1"' _ "$OPENSUSE_SPEC"

echo
echo "== staged installer with recipe arguments =="
STAGE=$ART/stage
STAGE_HOME=$ART/home
FAKE_PROXY=$ART/ssd-decoration-proxy
mkdir -p "$STAGE_HOME"
cat > "$FAKE_PROXY" <<'SH'
#!/bin/sh
exit 0
SH
chmod 755 "$FAKE_PROXY"
if ! env HOME="$STAGE_HOME" \
    XDG_CONFIG_HOME="$ART/config" \
    XDG_DATA_HOME="$ART/data" \
    "$ROOT/extension/script/install.sh" --system \
    --prefix /usr \
    --destdir "$STAGE" \
    --bin "$FAKE_PROXY" \
    >"$ART/stage.out" 2>"$ART/stage.err"; then
    cat "$ART/stage.out" "$ART/stage.err" >&2
    fail "staged extension installer failed with the recipe arguments"
fi
SYS_EXT=$STAGE/usr/share/gnome-shell/extensions/window-tweaks@yilozt
check "staged install writes the Shell frame extension" \
    test -f "$SYS_EXT/metadata.json"
check "staged install writes the extension entry point" \
    test -f "$SYS_EXT/extension.js"
check "staged install bundles the proxy" \
    cmp -s "$FAKE_PROXY" "$SYS_EXT/bin/ssd-decoration-proxy"
check "bundled proxy is executable" \
    test -x "$SYS_EXT/bin/ssd-decoration-proxy"
check "staged install writes the Shell frame schema" \
    test -f "$STAGE/usr/share/glib-2.0/schemas/org.gnome.shell.extensions.window-tweaks.gschema.xml"
check "staged package ships no compiled schema cache" \
    test ! -e "$STAGE/usr/share/glib-2.0/schemas/gschemas.compiled"
if command -v glib-compile-schemas >/dev/null 2>&1; then
    check "staged schemas compile strictly" \
        glib-compile-schemas --strict --dry-run \
        "$STAGE/usr/share/glib-2.0/schemas"
else
    echo "skip schema compile (glib-compile-schemas not installed)"
fi
check "staged install writes the documentation" \
    test -f "$STAGE/usr/share/doc/ssd-frame/shell-frame.md"
check "staged install writes no /usr/bin proxy" \
    test ! -e "$STAGE/usr/bin/ssd-decoration-proxy"
check "staged install writes no session helper" \
    test ! -e "$STAGE/usr/bin/ssd-decoration-session"
check "staged install writes no systemd units" \
    test ! -e "$STAGE/usr/lib/systemd"
check "staged install writes no autostart entry" \
    test ! -e "$STAGE/etc/xdg/autostart"
check "staged install writes no system-manager unit" \
    test ! -e "$STAGE/etc/systemd/system"
check "staged install leaves the caller's home alone" \
    test ! -e "$STAGE_HOME/.local"
if ! env HOME="$STAGE_HOME" XDG_CONFIG_HOME="$ART/config" \
    XDG_DATA_HOME="$ART/data" \
    "$ROOT/extension/script/install.sh" --system --prefix /usr \
    --destdir "$STAGE" --uninstall >"$ART/unstage.out" 2>&1; then
    cat "$ART/unstage.out" >&2
    fail "staged extension uninstall failed"
fi
check "staged uninstall removes every staged file" \
    bash -c '! find "$1" -type f | grep -q .' _ "$STAGE"

echo
if [ "$FAILURES" -ne 0 ]; then
    fail "$FAILURES check(s) failed"
fi
echo "PASS: distribution recipes"
