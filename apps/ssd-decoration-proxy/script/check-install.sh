#!/bin/bash
# Isolated layout checks for the Shell frame session installer.
#
# The installer writes a user service, a helper and the extension into the
# user's XDG trees, and can stage the distribution layout below a prefix. This
# test runs the user paths with --no-enable under a temporary HOME and XDG
# layout, so it never talks to the real systemd user manager or the running
# GNOME Shell, then checks that --uninstall removes exactly what it wrote. It
# then stages the --system layout twice (enabled and quiet) into temporary
# package roots and checks the logical paths, the schema split and that the
# caller's home stays untouched.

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
if [ "$1" = list ] && [ "$2" = --enabled ]; then
    printf 'window-tweaks@yilozt\n'
fi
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
SOCKET_UNIT=$CONFIG/systemd/user/ssd-decoration-proxy.socket
AUTOSTART=$CONFIG/autostart/ssd-decoration-session-setup.desktop
EXTENSION=$DATA/gnome-shell/extensions/window-tweaks@yilozt
INSTALLED_PROXY=$BIN_DIR/ssd-decoration-proxy
INSTALLED_HELPER=$BIN_DIR/ssd-decoration-session
STATE=$RUNTIME/ssd-decoration-session

check "installer writes the user unit" test -f "$UNIT"
check "installer writes the user socket" test -f "$SOCKET_UNIT"
check "installer writes the login setup entry" test -f "$AUTOSTART"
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
check "unit requires its socket" \
    has_line 'Requires=ssd-decoration-proxy.socket' "$UNIT"
check "unit orders itself after its socket" \
    has_line 'After=ssd-decoration-proxy.socket' "$UNIT"
check "unit restarts a failed proxy" \
    has_line 'Restart=on-failure' "$UNIT"
check "unit has a bounded restart delay" \
    has_line 'RestartSec=1' "$UNIT"
check "unit reads the recorded upstream" \
    has_line 'EnvironmentFile=-%t/ssd-decoration-session/env' "$UNIT"
check "unit listens on the client display" \
    has_line "ExecStart=$BIN_DIR/ssd-decoration-proxy --listen wayland-ssd" "$UNIT"

check "socket owns the client display" \
    has_line 'ListenStream=%t/wayland-ssd' "$SOCKET_UNIT"
check "socket keeps its path mode private" \
    has_line 'SocketMode=0600' "$SOCKET_UNIT"
check "socket removes its path on stop" \
    has_line 'RemoveOnStop=yes' "$SOCKET_UNIT"
check "socket activates the proxy service" \
    has_line 'Service=ssd-decoration-proxy.service' "$SOCKET_UNIT"
check "socket starts with sockets and the session" \
    has_line 'WantedBy=sockets.target graphical-session.target' "$SOCKET_UNIT"

check "login setup runs the helper without touching systemd" \
    has_text "Exec=$BIN_DIR/ssd-decoration-session --setup --no-start" "$AUTOSTART"

echo
echo "== helper setup writes the upstream =="
if ! SSD_DECORATION_UPSTREAM=wayland-9 "$INSTALLED_HELPER" --setup \
    --no-start >"$ART/setup.out" 2>&1; then
    fail "helper setup failed"
fi
cat "$ART/setup.out"
check "setup records Mutter's display" \
    has_line 'wayland-9' "$STATE/upstream"
check "setup writes the service environment file" \
    has_line 'SSD_DECORATION_UPSTREAM=wayland-9' "$STATE/env"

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
check "uninstall removes the user socket" test ! -e "$SOCKET_UNIT"
check "uninstall removes the login setup entry" test ! -e "$AUTOSTART"
check "uninstall removes the proxy" test ! -e "$INSTALLED_PROXY"
check "uninstall removes the helper" test ! -e "$INSTALLED_HELPER"
check "uninstall removes the extension" test ! -e "$EXTENSION"
check "uninstall disables the extension" \
    has_text 'disable window-tweaks@yilozt' "$SSD_DECORATION_FAKE_GNOME_EXTENSIONS_LOG"
check "uninstall does not call systemctl with --no-enable" \
    bash -c '! test -s "$1"' _ "$SSD_DECORATION_FAKE_SYSTEMCTL_LOG"

echo
echo "== install --enable with a fake session manager =="
# Put an old ssd-decoration-proxy session in place, as the previous route left it: user
# units, a user autostart entry and the launch extension.
OLD_AUTOSTART=$CONFIG/autostart/ssd-decoration-session-setup.desktop
OLD_EXTENSION=$DATA/gnome-shell/extensions/window-tweaks@yilozt
OLD_AUTOSTART_SOURCE=$ART/old-ssd-decoration-session-setup.desktop
cat > "$OLD_AUTOSTART" <<'EOF'
[Desktop Entry]
Type=Application
Name=SSD Router Session Setup
Exec=/old/bin/ssd-decoration-session --setup
EOF
cp "$OLD_AUTOSTART" "$OLD_AUTOSTART_SOURCE"
mkdir -p "$OLD_EXTENSION"
printf '// old router launch integration\n' > "$OLD_EXTENSION/extension.js"
mkdir -p "$CONFIG/systemd/user"
: > "$CONFIG/systemd/user/ssd-decoration-proxy.socket"

: >"$SSD_DECORATION_FAKE_GNOME_EXTENSIONS_LOG"
: >"$SSD_DECORATION_FAKE_SYSTEMCTL_LOG"
export WAYLAND_DISPLAY=wayland-9
if ! "$HERE/install-session.sh" --bin "$FAKE_PROXY" \
    >"$ART/install-enable.out" 2>&1; then
    fail "enabled installer failed"
fi
cat "$ART/install-enable.out"

check "enabled install starts the socket" \
    has_text 'enable --now ssd-decoration-proxy.socket' \
    "$SSD_DECORATION_FAKE_SYSTEMCTL_LOG"
check "enabled install reloads the user manager" \
    has_text 'daemon-reload' "$SSD_DECORATION_FAKE_SYSTEMCTL_LOG"
check "enabled install enables the extension" \
    has_text 'enable window-tweaks@yilozt' "$SSD_DECORATION_FAKE_GNOME_EXTENSIONS_LOG"
check "enabled install records the upstream for the service" \
    has_line 'SSD_DECORATION_UPSTREAM=wayland-9' "$STATE/env"
check "enabled install retires the old router units" \
    has_text 'disable --now ssd-decoration-proxy.socket ssd-decoration-proxy.service' \
    "$SSD_DECORATION_FAKE_SYSTEMCTL_LOG"
check "enabled install disables the old router extension" \
    has_text 'disable window-tweaks@yilozt' \
    "$SSD_DECORATION_FAKE_GNOME_EXTENSIONS_LOG"
check "enabled install remembers the old launch extension state" \
    test -f "$DATA/ssd-frame/takeover/ssd-decoration-proxy-extension-enabled"
check "enabled install hides the old router setup entry" \
    has_line 'Hidden=true' "$OLD_AUTOSTART"
check "enabled install keeps the old setup entry for uninstall" \
    cmp -s "$OLD_AUTOSTART_SOURCE" "$DATA/ssd-frame/takeover/ssd-decoration-session-setup.desktop"

if ! "$HERE/install-session.sh" --uninstall \
    >"$ART/uninstall-enable.out" 2>&1; then
    fail "enabled uninstaller failed"
fi
cat "$ART/uninstall-enable.out"
check "uninstall stops the user socket" \
    has_text 'disable --now ssd-decoration-proxy.socket' \
    "$SSD_DECORATION_FAKE_SYSTEMCTL_LOG"
check "uninstall removes the enabled socket" test ! -e "$SOCKET_UNIT"
check "uninstall restores the old setup entry" \
    cmp -s "$OLD_AUTOSTART_SOURCE" "$OLD_AUTOSTART"
check "uninstall re-enables the old launch extension" \
    has_text 'enable window-tweaks@yilozt' "$SSD_DECORATION_FAKE_GNOME_EXTENSIONS_LOG"
check "uninstall removes the saved old setup entry" \
    test ! -e "$DATA/ssd-frame/takeover"

echo
echo "== enabled install over a packaged router entry =="
# The old entry can come from /etc/xdg instead of the user tree. There is no
# file to save then, and uninstall only has to remove the hiding override.
rm -f "$OLD_AUTOSTART"
SYSCONF=$ART/sysconf
mkdir -p "$SYSCONF/autostart"
printf '[Desktop Entry]\nType=Application\nExec=/usr/bin/ssd-decoration-session --setup\n' \
    > "$SYSCONF/autostart/ssd-decoration-session-setup.desktop"
export XDG_CONFIG_DIRS=$SYSCONF
: >"$SSD_DECORATION_FAKE_GNOME_EXTENSIONS_LOG"
: >"$SSD_DECORATION_FAKE_SYSTEMCTL_LOG"
if ! "$HERE/install-session.sh" --bin "$FAKE_PROXY" \
    >"$ART/install-system-old.out" 2>&1; then
    fail "installer over a system router entry failed"
fi
cat "$ART/install-system-old.out"
check "install hides a packaged router setup entry" \
    has_line 'Hidden=true' "$OLD_AUTOSTART"
check "install does not save a system router entry" \
    test ! -e "$DATA/ssd-frame/takeover/ssd-decoration-session-setup.desktop"

if ! "$HERE/install-session.sh" --uninstall \
    >"$ART/uninstall-system-old.out" 2>&1; then
    fail "uninstaller over a system router entry failed"
fi
cat "$ART/uninstall-system-old.out"
check "uninstall removes the packaged override" test ! -e "$OLD_AUTOSTART"
check "uninstall leaves the packaged entry alone" \
    test -f "$SYSCONF/autostart/ssd-decoration-session-setup.desktop"
unset XDG_CONFIG_DIRS

echo
echo "== uninstall keeps a router entry rewritten after the takeover =="
cat > "$OLD_AUTOSTART" <<'EOF'
[Desktop Entry]
Type=Application
Name=SSD Router Session Setup
Exec=/old/bin/ssd-decoration-session --setup
EOF
if ! "$HERE/install-session.sh" --bin "$FAKE_PROXY" \
    >"$ART/install-rewritten.out" 2>&1; then
    fail "installer before the rewritten entry failed"
fi
check "install saved the entry it replaced" \
    test -f "$DATA/ssd-frame/takeover/ssd-decoration-session-setup.desktop"
NEW_ENTRY=$ART/rewritten-ssd-decoration-session-setup.desktop
printf '[Desktop Entry]\nType=Application\nExec=/new/bin/ssd-decoration-session --setup\n' \
    > "$NEW_ENTRY"
cp "$NEW_ENTRY" "$OLD_AUTOSTART"
if ! "$HERE/install-session.sh" --uninstall \
    >"$ART/uninstall-rewritten.out" 2>&1; then
    fail "uninstaller after the rewritten entry failed"
fi
check "uninstall keeps the rewritten router entry" \
    cmp -s "$NEW_ENTRY" "$OLD_AUTOSTART"
check "uninstall drops the stale saved entry" \
    test ! -e "$DATA/ssd-frame/takeover"

echo
echo "== system layout for a package =="
# --system stages a package root and must leave the caller's home, user
# manager and extension state alone. It is the path the distribution recipes
# use, so check the logical paths in the units and the schema split (the
# extension takes the system schema source, not a local schemas/ copy).
SYS_STAGE=$ART/sys-stage
: >"$SSD_DECORATION_FAKE_GNOME_EXTENSIONS_LOG"
: >"$SSD_DECORATION_FAKE_SYSTEMCTL_LOG"
rm -rf "$SYS_STAGE"
if ! "$HERE/install-session.sh" --system --prefix /usr --sysconfdir /etc \
    --destdir "$SYS_STAGE" --bin "$FAKE_PROXY" \
    >"$ART/install-system.out" 2>&1; then
    fail "system installer failed"
fi
cat "$ART/install-system.out"

SYS_UNIT=$SYS_STAGE/usr/lib/systemd/user/ssd-decoration-proxy.service
SYS_SOCKET=$SYS_STAGE/usr/lib/systemd/user/ssd-decoration-proxy.socket
SYS_PRESET=$SYS_STAGE/usr/lib/systemd/user-preset/80-ssd-decoration-proxy.preset
SYS_AUTOSTART=$SYS_STAGE/etc/xdg/autostart/ssd-decoration-session-setup.desktop
SYS_EXTENSION=$SYS_STAGE/usr/share/gnome-shell/extensions/window-tweaks@yilozt
SYS_SCHEMAS=$SYS_STAGE/usr/share/glib-2.0/schemas

check "system install writes the user unit" test -f "$SYS_UNIT"
check "system install writes the user socket" test -f "$SYS_SOCKET"
check "system install writes the user preset" test -f "$SYS_PRESET"
check "system install writes the login setup entry" test -f "$SYS_AUTOSTART"
check "system install installs the proxy" \
    test -x "$SYS_STAGE/usr/bin/ssd-decoration-proxy"
check "system install installs the helper" \
    test -x "$SYS_STAGE/usr/bin/ssd-decoration-session"
check "system install copies the requested proxy binary" \
    cmp -s "$FAKE_PROXY" "$SYS_STAGE/usr/bin/ssd-decoration-proxy"
check "system preset enables the socket" \
    has_line 'enable ssd-decoration-proxy.socket' "$SYS_PRESET"
check "system unit uses the logical proxy path" \
    has_line 'ExecStart=/usr/bin/ssd-decoration-proxy --listen wayland-ssd' "$SYS_UNIT"
check "system unit does not leak the staging root" \
    bash -c '! grep -Fq -- "$2" "$1"' _ "$SYS_UNIT" "$SYS_STAGE"
check "system autostart uses the logical helper path" \
    has_text 'Exec=/usr/bin/ssd-decoration-session --setup --no-start' \
    "$SYS_AUTOSTART"
check "system autostart does not leak the staging root" \
    bash -c '! grep -Fq -- "$2" "$1"' _ "$SYS_AUTOSTART" "$SYS_STAGE"
check "system install writes the extension entry point" \
    test -f "$SYS_EXTENSION/extension.js"
check "system install writes the preferences entry point" \
    test -f "$SYS_EXTENSION/prefs.js"
check "system install keeps no local extension schema copy" \
    test ! -e "$SYS_EXTENSION/schemas"
check "system install writes the extension schema" \
    test -f "$SYS_SCHEMAS/org.gnome.shell.extensions.window-tweaks.gschema.xml"
check "system install writes no nested appearance schema" \
    test ! -e "$SYS_SCHEMAS/org.gnome.shell.extensions.window-tweaks.gschema.xml"
check "system install ships no compiled schema cache" \
    test ! -e "$SYS_SCHEMAS/gschemas.compiled"
if command -v glib-compile-schemas >/dev/null 2>&1; then
    check "staged schemas compile strictly" \
        glib-compile-schemas --strict --dry-run "$SYS_SCHEMAS"
else
    echo "skip staged schema compile (glib-compile-schemas not installed)"
fi
check "system install ships no nested settings launcher" \
    test ! -e "$SYS_STAGE/usr/share/applications/org.gnome.shell.extensions.window-tweaks.Settings.desktop"
check "system install ships no nested settings icon" \
    test ! -e "$SYS_STAGE/usr/share/icons/hicolor/scalable/apps/org.gnome.shell.extensions.window-tweaks.Settings.svg"
check "system install writes the documentation" \
    test -f "$SYS_STAGE/usr/share/doc/ssd-frame/shell-frame.md"
check "system install writes no system-manager unit" \
    test ! -e "$SYS_STAGE/etc/systemd/system"
check "system install leaves the caller's home alone" \
    test ! -e "$HOME_DIR/.local"
check "system install does not call gnome-extensions" \
    bash -c '! test -s "$1"' _ "$SSD_DECORATION_FAKE_GNOME_EXTENSIONS_LOG"
check "system install does not call systemctl" \
    bash -c '! test -s "$1"' _ "$SSD_DECORATION_FAKE_SYSTEMCTL_LOG"

# A package upgrade from the transitional nested payload leaves these files
# behind (the new package no longer owns them); --uninstall removes them.
mkdir -p "$SYS_STAGE/usr/share/applications" \
    "$SYS_STAGE/usr/share/icons/hicolor/scalable/apps"
: > "$SYS_SCHEMAS/org.gnome.shell.extensions.window-tweaks.gschema.xml"
: > "$SYS_STAGE/usr/share/applications/org.gnome.shell.extensions.window-tweaks.Settings.desktop"
: > "$SYS_STAGE/usr/share/icons/hicolor/scalable/apps/org.gnome.shell.extensions.window-tweaks.Settings.svg"

if ! "$HERE/install-session.sh" --system --prefix /usr --sysconfdir /etc \
    --destdir "$SYS_STAGE" --uninstall >"$ART/uninstall-system.out" 2>&1; then
    fail "system uninstaller failed"
fi
cat "$ART/uninstall-system.out"
check "system uninstall removes the nested appearance schema" \
    test ! -e "$SYS_SCHEMAS/org.gnome.shell.extensions.window-tweaks.gschema.xml"
check "system uninstall removes the nested settings launcher" \
    test ! -e "$SYS_STAGE/usr/share/applications/org.gnome.shell.extensions.window-tweaks.Settings.desktop"
check "system uninstall removes the nested settings icon" \
    test ! -e "$SYS_STAGE/usr/share/icons/hicolor/scalable/apps/org.gnome.shell.extensions.window-tweaks.Settings.svg"
check "system uninstall removes every staged file" \
    bash -c '! find "$1" -type f | grep -q .' _ "$SYS_STAGE"
check "system uninstall leaves the caller's home alone" \
    test ! -e "$HOME_DIR/.local"

SYS_STAGE_QUIET=$ART/sys-stage-quiet
rm -rf "$SYS_STAGE_QUIET"
if ! "$HERE/install-session.sh" --system --prefix /usr --sysconfdir /etc \
    --destdir "$SYS_STAGE_QUIET" --bin "$FAKE_PROXY" \
    --no-enable --no-autostart >"$ART/install-system-quiet.out" 2>&1; then
    fail "quiet system installer failed"
fi
check "system --no-enable omits the preset" \
    test ! -e "$SYS_STAGE_QUIET/usr/lib/systemd/user-preset/80-ssd-decoration-proxy.preset"
check "system --no-autostart omits the login setup entry" \
    test ! -e "$SYS_STAGE_QUIET/etc/xdg/autostart/ssd-decoration-session-setup.desktop"
check "system --no-enable still writes the socket" \
    test -f "$SYS_STAGE_QUIET/usr/lib/systemd/user/ssd-decoration-proxy.socket"

echo
if [ "$FAILURES" -gt 0 ]; then
    echo "== $FAILURES installer checks failed =="
    exit 1
fi
echo "== all installer checks passed =="
