#!/bin/bash
# Isolated layout checks for the Window Tweaks extension installer.
#
# The installer writes the Shell extension, its bundled static proxy binary
# and its GSettings schema. This test runs the user and --system paths under a
# temporary HOME/XDG tree, then checks that uninstall removes exactly what was
# written and that no systemd units or autostart entries are created.
#
# Usage:
#   tests/check-install.sh
#
# Preconditions: bash, glib-compile-schemas (glib2), msgfmt (optional gettext).
# Environment:
#   WINDOW_TWEAKS_INSTALL_ART - artifact directory override
#   TMPDIR - default artifact parent
# Artifacts:
#   ${WINDOW_TWEAKS_INSTALL_ART:-${TMPDIR:-/tmp}/window-tweaks-install-$$}
#   containing install/uninstall outputs; kept on failure, removed on success.
# Exit status: 0 every check passes, 1 a check fails, 2 setup/bad usage.

set -u

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
ART=${WINDOW_TWEAKS_INSTALL_ART:-${TMPDIR:-/tmp}/window-tweaks-install-$$}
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
    FAILURES=$((FAILURES + 1))
    echo "!! $*" >&2
    for f in "$ART"/*.out "$ART"/*.log; do
        [ -e "$f" ] || continue
        echo "-- $f --"
        tail -n 60 "$f" 2>/dev/null
    done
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

has_text() {
    grep -Fq -- "$1" "$2"
}

has_line() {
    grep -Fqx -- "$1" "$2"
}

has_mode() {
    [ "$(stat -c %a "$1" 2>/dev/null)" = "$2" ]
}

echo "== Window Tweaks extension installer =="
echo "   artifacts: $ART"

HOME_DIR=$ART/home
CONFIG=$ART/config
DATA=$ART/data
RUNTIME=$ART/runtime
FAKEBIN=$ART/fakebin
mkdir -p "$HOME_DIR" "$CONFIG" "$DATA" "$RUNTIME" "$FAKEBIN"

FAKE_PROXY=$ART/ssd-decoration-proxy
cat > "$FAKE_PROXY" <<'SH'
#!/bin/sh
exit 0
SH
chmod 755 "$FAKE_PROXY"

FAKE_GE=$FAKEBIN/gnome-extensions
cat > "$FAKE_GE" <<'SH'
#!/bin/sh
printf '%s\n' "$*" >> "${WINDOW_TWEAKS_FAKE_GNOME_EXTENSIONS_LOG:?}"
exit 0
SH
chmod 755 "$FAKE_GE"

export HOME="$HOME_DIR"
export XDG_CONFIG_HOME="$CONFIG"
export XDG_DATA_HOME="$DATA"
export XDG_RUNTIME_DIR="$RUNTIME"
export PATH="$FAKEBIN:$PATH"
export WINDOW_TWEAKS_FAKE_GNOME_EXTENSIONS_LOG="$ART/gnome-extensions.log"

EXTENSION=$DATA/gnome-shell/extensions/window-tweaks@yilozt
INSTALLED_PROXY=$EXTENSION/bin/ssd-decoration-proxy

echo
echo "== user install =="
if ! "$ROOT/scripts/install.sh" --bin "$FAKE_PROXY" >"$ART/install.out" 2>&1; then
    fail "extension installer failed"
fi
cat "$ART/install.out"
check "installer writes the extension entry point" \
    test -f "$EXTENSION/extension.js"
check "installer writes the preferences entry point" test -f "$EXTENSION/prefs.js"
check "installer writes the metadata" test -f "$EXTENSION/metadata.json"
check "installer writes the extension libraries" \
    test -d "$EXTENSION/lib"
check "installer compiles the extension schema" \
    test -f "$EXTENSION/schemas/gschemas.compiled"
check "installer copies the proxy binary into the extension" \
    cmp -s "$FAKE_PROXY" "$INSTALLED_PROXY"
check "bundled proxy keeps mode 755" has_mode "$INSTALLED_PROXY" 755
check "installer does not create a systemd unit directory" \
    test ! -e "$CONFIG/systemd"
check "installer does not create an autostart entry" \
    test ! -e "$CONFIG/autostart"
check "installer does not write a separate bin directory" \
    test ! -e "$HOME_DIR/.local/bin"
check "installer does not enable the extension without --enable" \
    test ! -e "$WINDOW_TWEAKS_FAKE_GNOME_EXTENSIONS_LOG"

echo
echo "== user uninstall =="
if ! "$ROOT/scripts/install.sh" --uninstall >"$ART/uninstall.out" 2>&1; then
    fail "extension uninstaller failed"
fi
cat "$ART/uninstall.out"
check "uninstall removes the extension and bundled proxy" test ! -e "$EXTENSION"
check "uninstall calls gnome-extensions disable" \
    has_text 'disable window-tweaks@yilozt' "$WINDOW_TWEAKS_FAKE_GNOME_EXTENSIONS_LOG"

echo
echo "== system layout for a package =="
SYS_STAGE=$ART/sys-stage
: >"$WINDOW_TWEAKS_FAKE_GNOME_EXTENSIONS_LOG"
if ! "$ROOT/scripts/install.sh" --system --prefix /usr --destdir "$SYS_STAGE" \
    --bin "$FAKE_PROXY" >"$ART/install-system.out" 2>&1; then
    fail "system installer failed"
fi
cat "$ART/install-system.out"

SYS_EXT=$SYS_STAGE/usr/share/gnome-shell/extensions/window-tweaks@yilozt
SYS_PROXY=$SYS_EXT/bin/ssd-decoration-proxy
SYS_SCHEMAS=$SYS_STAGE/usr/share/glib-2.0/schemas

check "system install writes the extension entry point" \
    test -f "$SYS_EXT/extension.js"
check "system install writes the preferences entry point" \
    test -f "$SYS_EXT/prefs.js"
check "system install keeps no local extension schema copy" \
    test ! -e "$SYS_EXT/schemas"
check "system install writes the bundled proxy" \
    cmp -s "$FAKE_PROXY" "$SYS_PROXY"
check "system bundled proxy keeps mode 755" has_mode "$SYS_PROXY" 755
check "system install writes the extension schema" \
    test -f "$SYS_SCHEMAS/org.gnome.shell.extensions.window-tweaks.gschema.xml"
check "system install ships no compiled schema cache" \
    test ! -e "$SYS_SCHEMAS/gschemas.compiled"
if command -v glib-compile-schemas >/dev/null 2>&1; then
    check "staged schemas compile strictly" \
        glib-compile-schemas --strict --dry-run "$SYS_SCHEMAS"
else
    echo "skip staged schema compile (glib-compile-schemas not installed)"
fi
check "system install writes no system-manager unit" \
    test ! -e "$SYS_STAGE/etc/systemd/system"
check "system install writes no systemd user units" \
    test ! -e "$SYS_STAGE/usr/lib/systemd"
check "system install writes no autostart entry" \
    test ! -e "$SYS_STAGE/etc/xdg/autostart"
check "system install leaves the caller's home alone" \
    test ! -e "$HOME_DIR/.local"
check "system install does not call gnome-extensions" \
    bash -c '! test -s "$1"' _ "$WINDOW_TWEAKS_FAKE_GNOME_EXTENSIONS_LOG"

if ! "$ROOT/scripts/install.sh" --system --prefix /usr --destdir "$SYS_STAGE" \
    --uninstall >"$ART/uninstall-system.out" 2>&1; then
    fail "system uninstaller failed"
fi
cat "$ART/uninstall-system.out"
check "system uninstall removes every staged file" \
    bash -c '! find "$1" -type f | grep -q .' _ "$SYS_STAGE"
check "system uninstall removes the extension directory" \
    test ! -e "$SYS_EXT"
check "system uninstall leaves the caller's home alone" \
    test ! -e "$HOME_DIR/.local"

echo
echo "== quiet system layout =="
SYS_STAGE_QUIET=$ART/sys-stage-quiet
if ! "$ROOT/scripts/install.sh" --system --prefix /usr --destdir "$SYS_STAGE_QUIET" \
    --bin "$FAKE_PROXY" >"$ART/install-system-quiet.out" 2>&1; then
    fail "quiet system installer failed"
fi
check "system install does not write a preset" \
    test ! -e "$SYS_STAGE_QUIET/usr/lib/systemd/user-preset"
check "system install still writes the bundled proxy" \
    test -x "$SYS_STAGE_QUIET/usr/share/gnome-shell/extensions/window-tweaks@yilozt/bin/ssd-decoration-proxy"

echo
if [ "$FAILURES" -gt 0 ]; then
    echo "== $FAILURES installer checks failed =="
    exit 1
fi
echo "== all installer checks passed =="
