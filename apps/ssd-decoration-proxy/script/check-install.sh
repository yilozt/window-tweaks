#!/bin/bash
# Isolated layout checks for the Shell frame session installer.
#
# The installer writes a user service, a helper and the extension into the
# user's XDG trees. This test runs it with --no-enable under a temporary HOME
# and XDG layout, so it never talks to the real systemd user manager or the
# running GNOME Shell, and then checks that --uninstall removes exactly what
# it wrote.

set -u

HERE=$(cd "$(dirname "$0")" && pwd)
ART=${SSD_DECORATION_INSTALL_ART:-${TMPDIR:-/tmp}/ssd-decoration-install-$$}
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
        tail -n 40 "$f" 2>/dev/null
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

has_line() {
    grep -Fqx -- "$1" "$2"
}

has_text() {
    grep -Fq -- "$1" "$2"
}

has_mode() {
    [ "$(stat -c %a "$1" 2>/dev/null)" = "$2" ]
}

echo "== Shell frame session installer =="
echo "   artifacts: $ART"

HOME_DIR=$ART/home
CONFIG=$ART/config
DATA=$ART/data
BIN_DIR=$ART/bin
FAKEBIN=$ART/fakebin
RUNTIME=$ART/runtime
mkdir -p "$HOME_DIR" "$CONFIG" "$DATA" "$BIN_DIR" "$RUNTIME" "$FAKEBIN"

# A stand-in proxy with recognisable content: the installer must copy the
# given --bin, not discover a build in target/.
FAKE_PROXY=$ART/fake-proxy
cat > "$FAKE_PROXY" <<'EOF'
#!/bin/sh
exit 0
EOF
chmod 755 "$FAKE_PROXY"

# The extension installer calls gnome-extensions on uninstall. Keep that out
# of the real session and record it instead.
FAKE_GE=$FAKEBIN/gnome-extensions
cat > "$FAKE_GE" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >> "${SSD_DECORATION_FAKE_GNOME_EXTENSIONS_LOG:?}"
exit 0
EOF
chmod 755 "$FAKE_GE"

# --no-enable must leave the real user manager alone. Record any call.
FAKE_SYSTEMCTL=$FAKEBIN/systemctl
cat > "$FAKE_SYSTEMCTL" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >> "${SSD_DECORATION_FAKE_SYSTEMCTL_LOG:?}"
exit 0
EOF
chmod 755 "$FAKE_SYSTEMCTL"

export HOME="$HOME_DIR"
export XDG_CONFIG_HOME="$CONFIG"
export XDG_DATA_HOME="$DATA"
export XDG_BIN_HOME="$BIN_DIR"
export XDG_RUNTIME_DIR="$RUNTIME"
export PATH="$FAKEBIN:$PATH"
export SSD_DECORATION_FAKE_GNOME_EXTENSIONS_LOG="$ART/gnome-extensions.log"
export SSD_DECORATION_FAKE_SYSTEMCTL_LOG="$ART/systemctl.log"

echo
echo "== install --no-enable =="
if ! "$HERE/install-session.sh" --bin "$FAKE_PROXY" --no-enable \
    >"$ART/install.out" 2>&1; then
    fail "installer failed"
fi
cat "$ART/install.out"

UNIT=$CONFIG/systemd/user/ssd-decoration-proxy.service
EXTENSION=$DATA/gnome-shell/extensions/ssd-frame@local
INSTALLED_PROXY=$BIN_DIR/ssd-decoration-proxy
INSTALLED_HELPER=$BIN_DIR/ssd-decoration-session

check "installer writes the user unit" test -f "$UNIT"
check "installer installs the proxy" test -x "$INSTALLED_PROXY"
check "installer installs the helper" test -x "$INSTALLED_HELPER"
check "installer copies the requested proxy binary" \
    cmp -s "$FAKE_PROXY" "$INSTALLED_PROXY"
check "proxy keeps mode 755" has_mode "$INSTALLED_PROXY" 755
check "helper keeps mode 755" has_mode "$INSTALLED_HELPER" 755

check "unit joins the graphical session" \
    has_line 'PartOf=graphical-session.target' "$UNIT"
check "unit starts after the session target" \
    has_line 'After=graphical-session.target' "$UNIT"
check "unit restarts a failed proxy" \
    has_line 'Restart=on-failure' "$UNIT"
check "unit has a bounded restart delay" \
    has_line 'RestartSec=1' "$UNIT"
check "unit listens on the client display" \
    has_line "ExecStart=$BIN_DIR/ssd-decoration-proxy --listen wayland-ssd" "$UNIT"
check "unit is wanted by the graphical session" \
    has_line 'WantedBy=graphical-session.target' "$UNIT"

check "installer writes the extension entry point" \
    test -f "$EXTENSION/extension.js"
check "installer writes the preferences entry point" \
    test -f "$EXTENSION/prefs.js"
check "installer writes the extension metadata" \
    test -f "$EXTENSION/metadata.json"
check "installer compiles the extension schema" \
    test -f "$EXTENSION/schemas/gschemas.compiled"
check "installer does not enable the extension with --no-enable" \
    bash -c '! test -s "$1"' _ "$SSD_DECORATION_FAKE_GNOME_EXTENSIONS_LOG"
check "installer does not call systemctl with --no-enable" \
    bash -c '! test -s "$1"' _ "$SSD_DECORATION_FAKE_SYSTEMCTL_LOG"

echo
echo "== uninstall --no-enable =="
if ! "$HERE/install-session.sh" --no-enable --uninstall \
    >"$ART/uninstall.out" 2>&1; then
    fail "uninstaller failed"
fi
cat "$ART/uninstall.out"

check "uninstall removes the user unit" test ! -e "$UNIT"
check "uninstall removes the proxy" test ! -e "$INSTALLED_PROXY"
check "uninstall removes the helper" test ! -e "$INSTALLED_HELPER"
check "uninstall removes the extension" test ! -e "$EXTENSION"
check "uninstall disables the extension" \
    has_text 'disable ssd-frame@local' "$SSD_DECORATION_FAKE_GNOME_EXTENSIONS_LOG"
check "uninstall does not call systemctl with --no-enable" \
    bash -c '! test -s "$1"' _ "$SSD_DECORATION_FAKE_SYSTEMCTL_LOG"

echo
if [ "$FAILURES" -gt 0 ]; then
    echo "== $FAILURES installer checks failed =="
    exit 1
fi
echo "== all installer checks passed =="
