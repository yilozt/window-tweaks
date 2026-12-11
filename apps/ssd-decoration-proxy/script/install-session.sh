#!/bin/bash
# Per-user installer for the Shell frame session route.
#
# It installs, for the current user only:
#
#   * the ssd-frame@local GNOME Shell extension (via extension/script/install.sh),
#   * the ssd-decoration-proxy binary and ssd-decoration-session helper in
#     ~/.local/bin,
#   * a systemd user unit that listens on wayland-ssd.
#
# It deliberately does not change the global WAYLAND_DISPLAY: gnome-shell,
# portals and system services must stay on Mutter's display. Launch clients
# with `ssd-decoration-session --run -- APP` (or set WAYLAND_DISPLAY for a
# specific launcher) until the session default is switched.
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
BIN=
ENABLE=1
UNINSTALL=0

die() {
    echo "install-session: $*" >&2
    exit 2
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --bin) [ "$#" -ge 2 ] || die "--bin needs a path"; BIN=$2; shift 2 ;;
        --bin=*) BIN=${1#*=}; shift ;;
        --no-enable) ENABLE=0; shift ;;
        --uninstall) UNINSTALL=1; shift ;;
        -h|--help) sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "unknown argument: $1" ;;
    esac
done

if [ "$UNINSTALL" = 1 ]; then
    if [ "$ENABLE" = 1 ] && command -v systemctl >/dev/null 2>&1; then
        systemctl --user disable --now ssd-decoration-proxy.service \
            >/dev/null 2>&1 || true
        systemctl --user daemon-reload >/dev/null 2>&1 || true
    fi
    rm -f "$UNIT" "$BIN_DIR/ssd-decoration-session" \
        "$BIN_DIR/ssd-decoration-proxy"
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

mkdir -p "$BIN_DIR" "$UNIT_DIR" ||
    die "cannot create $BIN_DIR or $UNIT_DIR"
install -m755 "$BIN" "$BIN_DIR/ssd-decoration-proxy"
install -m755 "$HERE/ssd-decoration-session" \
    "$BIN_DIR/ssd-decoration-session"

cat > "$UNIT" <<EOF
[Unit]
Description=SSD Frame decoration proxy (Shell frame backend)
PartOf=graphical-session.target
After=graphical-session.target

[Service]
Type=simple
ExecStart=$BIN_DIR/ssd-decoration-proxy --listen wayland-ssd
Restart=on-failure
RestartSec=1

[Install]
WantedBy=graphical-session.target
EOF

"$ROOT/extension/script/install.sh"

if [ "$ENABLE" = 1 ] && command -v systemctl >/dev/null 2>&1; then
    systemctl --user daemon-reload >/dev/null 2>&1 || true
    systemctl --user enable --now ssd-decoration-proxy.service ||
        die "could not enable the user service"
fi

echo
echo "installed the Shell frame session route for $USER"
echo "  proxy:   $BIN_DIR/ssd-decoration-proxy"
echo "  helper:  $BIN_DIR/ssd-decoration-session"
echo "  unit:    $UNIT"
echo "  launch:  $BIN_DIR/ssd-decoration-session --run -- APP"
