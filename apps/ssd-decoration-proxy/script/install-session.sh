#!/bin/bash
# Per-user installer for the Shell frame session route.
#
# It installs, for the current user only:
#
#   * the ssd-frame@local GNOME Shell extension (via extension/script/install.sh),
#   * the ssd-decoration-proxy binary and ssd-decoration-session helper in
#     ~/.local/bin,
#   * a systemd user socket and service that listen on wayland-ssd; the
#     socket starts the proxy on the first client,
#   * a login autostart entry that records Mutter's display for the service.
#
# It deliberately does not change the global WAYLAND_DISPLAY: gnome-shell,
# portals and system services must stay on Mutter's display. The extension
# routes Shell launches at the proxy, and `ssd-decoration-session --run -- APP`
# is the fallback for launchers that do not go through the Shell process.
#
# Usage:
#   apps/ssd-decoration-proxy/script/install-session.sh
#   apps/ssd-decoration-proxy/script/install-session.sh --no-enable
#   apps/ssd-decoration-proxy/script/install-session.sh --bin PATH
#   apps/ssd-decoration-proxy/script/install-session.sh --uninstall

set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
APP_DIR=$(cd "$HERE/.." && pwd)
ROOT=$(cd "$APP_DIR/../.." && pwd)
UUID=ssd-frame@local
BIN_DIR=${XDG_BIN_HOME:-$HOME/.local/bin}
UNIT_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
UNIT=$UNIT_DIR/ssd-decoration-proxy.service
SOCKET_UNIT=$UNIT_DIR/ssd-decoration-proxy.socket
AUTOSTART_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/autostart
AUTOSTART=$AUTOSTART_DIR/ssd-decoration-session-setup.desktop
BIN=
ENABLE=1
UNINSTALL=0

die() {
    echo "install-session: $*" >&2
    exit 2
}

warn() {
    echo "install-session: $*" >&2
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --bin) [ "$#" -ge 2 ] || die "--bin needs a path"; BIN=$2; shift 2 ;;
        --bin=*) BIN=${1#*=}; shift ;;
        --no-enable) ENABLE=0; shift ;;
        --uninstall) UNINSTALL=1; shift ;;
        -h|--help) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "unknown argument: $1" ;;
    esac
done

if [ "$UNINSTALL" = 1 ]; then
    if [ "$ENABLE" = 1 ] && command -v systemctl >/dev/null 2>&1; then
        systemctl --user disable --now ssd-decoration-proxy.socket \
            >/dev/null 2>&1 || true
        systemctl --user stop ssd-decoration-proxy.service \
            >/dev/null 2>&1 || true
        systemctl --user daemon-reload >/dev/null 2>&1 || true
    fi
    rm -f "$UNIT" "$SOCKET_UNIT" "$AUTOSTART" \
        "$BIN_DIR/ssd-decoration-session" "$BIN_DIR/ssd-decoration-proxy"
    "$ROOT/extension/script/install.sh" --uninstall
    echo "uninstalled the Shell frame session route"
    exit 0
fi

if [ -z "$BIN" ]; then
    for candidate in "$ROOT/target/release/ssd-decoration-proxy" \
        "$ROOT/target/debug/ssd-decoration-proxy"; do
        if [ -x "$candidate" ]; then
            BIN=$candidate
            break
        fi
    done
fi
[ -n "$BIN" ] && [ -x "$BIN" ] ||
    die "ssd-decoration-proxy not found; build it or pass --bin PATH"

mkdir -p "$BIN_DIR" "$UNIT_DIR" "$AUTOSTART_DIR" ||
    die "cannot create $BIN_DIR, $UNIT_DIR or $AUTOSTART_DIR"
install -m755 "$BIN" "$BIN_DIR/ssd-decoration-proxy"
install -m755 "$HERE/ssd-decoration-session" \
    "$BIN_DIR/ssd-decoration-session"

render() {
    sed "s|@BIN_DIR@|$BIN_DIR|g" "$1"
}
render "$APP_DIR/session/ssd-decoration-proxy.service" > "$UNIT"
render "$APP_DIR/session/ssd-decoration-proxy.socket" > "$SOCKET_UNIT"
render "$APP_DIR/session/ssd-decoration-session-setup.desktop" > "$AUTOSTART"
chmod 644 "$UNIT" "$SOCKET_UNIT" "$AUTOSTART"

"$ROOT/extension/script/install.sh"

if [ "$ENABLE" = 1 ] && command -v gnome-extensions >/dev/null 2>&1; then
    gnome-extensions enable "$UUID" >/dev/null 2>&1 ||
        warn "could not enable $UUID; enable it after the next login"
fi

if [ "$ENABLE" = 1 ] && command -v systemctl >/dev/null 2>&1; then
    # Record Mutter's display before the socket can activate the proxy. This is
    # the same setup the login autostart entry repeats on every login; without
    # it the service falls back to the user manager's WAYLAND_DISPLAY.
    if [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -n "${WAYLAND_DISPLAY:-}" ] &&
        [ "$WAYLAND_DISPLAY" != wayland-ssd ]; then
        "$BIN_DIR/ssd-decoration-session" --setup --no-start \
            >/dev/null 2>&1 ||
            warn "could not record Mutter's display; run ssd-decoration-session --setup at login"
    fi
    systemctl --user daemon-reload >/dev/null 2>&1 || true
    systemctl --user enable --now ssd-decoration-proxy.socket ||
        die "could not enable the user socket"
fi

echo
echo "installed the Shell frame session route for $USER"
echo "  proxy:   $BIN_DIR/ssd-decoration-proxy"
echo "  helper:  $BIN_DIR/ssd-decoration-session"
echo "  service: $UNIT"
echo "  socket:  $SOCKET_UNIT"
echo "  setup:   $AUTOSTART"
echo "  launch:  $BIN_DIR/ssd-decoration-session --run -- APP"
