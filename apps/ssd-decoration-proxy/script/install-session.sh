#!/bin/bash
# Installer for the Shell frame session route.
#
# A user install writes, for the current user only:
#
#   * the window-tweaks@yilozt GNOME Shell extension (via extension/script/install.sh),
#   * the ssd-decoration-proxy binary and ssd-decoration-session helper in
#     ~/.local/bin,
#   * a systemd user socket and service that listen on wayland-ssd; the
#     socket starts the proxy on the first client,
#   * a login autostart entry that records Mutter's display for the service.
#
# --system stages the distribution layout instead: the helpers below an
# absolute prefix (default /usr), systemd *user* unit templates below
# $PREFIX/lib/systemd/user (not units for the system manager), a user preset,
# an /etc/xdg/autostart entry, the extension below
# $PREFIX/share/gnome-shell/extensions and its schema below
# $PREFIX/share/glib-2.0/schemas. --destdir prepends a package
# staging root and leaves the compiled schema cache to the distribution's GLib
# trigger; --sysconfdir overrides where the autostart entry goes. A system
# install never talks to a user manager, dconf or gnome-extensions and never
# retires the user's existing route: that stays a per-user step.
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
#     (without --bin it installs the newer of target/release and target/debug)
#   apps/ssd-decoration-proxy/script/install-session.sh --uninstall
#   apps/ssd-decoration-proxy/script/install-session.sh --system
#                                            [--prefix /usr] [--sysconfdir /etc]
#                                            [--destdir ROOT] [--no-autostart]
#                                            [--no-enable]
#   apps/ssd-decoration-proxy/script/install-session.sh --system --uninstall
#                                            [--prefix /usr] [--sysconfdir /etc]
#                                            [--destdir ROOT]

set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
APP_DIR=$(cd "$HERE/.." && pwd)
ROOT=$(cd "$APP_DIR/../.." && pwd)
UUID=window-tweaks@yilozt
PRESET_NAME=80-ssd-decoration-proxy.preset
SYSTEM=0
PREFIX=
SYSCONFDIR=
DESTDIR=
AUTOSTART=1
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

usage() {
    sed -n '/^# Usage:/,/^$/p' "$0" | sed 's/^# \{0,1\}//'
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --bin) [ "$#" -ge 2 ] || die "--bin needs a path"; BIN=$2; shift 2 ;;
        --bin=*) BIN=${1#*=}; shift ;;
        --prefix) [ "$#" -ge 2 ] || die "--prefix needs a path"; PREFIX=$2; shift 2 ;;
        --prefix=*) PREFIX=${1#*=}; shift ;;
        --sysconfdir) [ "$#" -ge 2 ] || die "--sysconfdir needs a path"; SYSCONFDIR=$2; shift 2 ;;
        --sysconfdir=*) SYSCONFDIR=${1#*=}; shift ;;
        --destdir) [ "$#" -ge 2 ] || die "--destdir needs a path"; DESTDIR=$2; shift 2 ;;
        --destdir=*) DESTDIR=${1#*=}; shift ;;
        --system) SYSTEM=1; shift ;;
        --no-autostart) AUTOSTART=0; shift ;;
        --no-enable) ENABLE=0; shift ;;
        --uninstall) UNINSTALL=1; shift ;;
        -h|--help) usage; exit 0 ;;
        *) die "unknown argument: $1" ;;
    esac
done

if [ "$SYSTEM" = 0 ] && { [ -n "$PREFIX" ] || [ -n "$SYSCONFDIR" ] ||
    [ -n "$DESTDIR" ]; }; then
    die "--prefix, --sysconfdir and --destdir need --system"
fi
if [ -z "$PREFIX" ]; then
    if [ "$SYSTEM" = 1 ]; then
        PREFIX=/usr
    else
        PREFIX=$HOME/.local
    fi
fi
if [ "$SYSTEM" = 1 ]; then
    case "$PREFIX" in
        /*) ;;
        *) die "--system needs an absolute --prefix" ;;
    esac
    case "$SYSCONFDIR" in
        "") SYSCONFDIR=/etc ;;
        /*) ;;
        *) die "--system needs an absolute --sysconfdir" ;;
    esac
fi
if [ -n "$DESTDIR" ]; then
    case "$DESTDIR" in
        /*) ;;
        *) die "--destdir must be an absolute path" ;;
    esac
    # Keep "/" meaningful instead of turning it into an empty prefix.
    case "$DESTDIR" in
        /) DESTDIR= ;;
        */) DESTDIR=${DESTDIR%/} ;;
    esac
fi

# Prefix a logical install path with the package staging root. Everything in
# unit/desktop contents keeps the logical path so a staged package works when
# it is unpacked at its real location.
stage() {
    printf '%s%s\n' "$DESTDIR" "$1"
}

if [ "$SYSTEM" = 1 ]; then
    BIN_DIR=$PREFIX/bin
    SYSTEMD_DIR=$PREFIX/lib/systemd/user
    PRESET_DIR=$PREFIX/lib/systemd/user-preset
    AUTOSTART_DIR=$SYSCONFDIR/xdg/autostart
    SHARE_DIR=$PREFIX/share
    DOC_DIR=$SHARE_DIR/doc/ssd-frame
    SCHEMA_DIR=$SHARE_DIR/glib-2.0/schemas
else
    BIN_DIR=${XDG_BIN_HOME:-$HOME/.local/bin}
    SYSTEMD_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
    PRESET_DIR=
    AUTOSTART_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/autostart
    # GNOME Shell and GSettings only scan XDG data directories on the user
    # route; the extension installer owns the exact path.
    SHARE_DIR=${XDG_DATA_HOME:-$HOME/.local/share}
    DOC_DIR=
fi
UNIT=$SYSTEMD_DIR/ssd-decoration-proxy.service
SOCKET_UNIT=$SYSTEMD_DIR/ssd-decoration-proxy.socket
AUTOSTART_FILE=$AUTOSTART_DIR/ssd-decoration-session-setup.desktop

if [ "$UNINSTALL" = 1 ]; then
    if [ "$SYSTEM" = 0 ]; then
        if [ "$ENABLE" = 1 ] && command -v systemctl >/dev/null 2>&1; then
            systemctl --user disable --now ssd-decoration-proxy.socket \
                >/dev/null 2>&1 || true
            systemctl --user stop ssd-decoration-proxy.service \
                >/dev/null 2>&1 || true
            systemctl --user daemon-reload >/dev/null 2>&1 || true
        fi
    fi
    rm -f "$(stage "$UNIT")" "$(stage "$SOCKET_UNIT")" \
        "$(stage "$AUTOSTART_FILE")" \
        "$(stage "$BIN_DIR")/ssd-decoration-session" \
        "$(stage "$BIN_DIR")/ssd-decoration-proxy"
    if [ -n "$PRESET_DIR" ]; then
        rm -f "$(stage "$PRESET_DIR")/$PRESET_NAME"
    fi
    if [ -n "$DOC_DIR" ]; then
        rm -rf "$(stage "$DOC_DIR")"
    fi
    if [ "$SYSTEM" = 1 ]; then
        EXT_ARGS=(--system --prefix "$PREFIX")
        [ -n "$DESTDIR" ] && EXT_ARGS+=(--destdir "$DESTDIR")
        "$ROOT/extension/script/install.sh" "${EXT_ARGS[@]}" --uninstall
        if [ -z "$DESTDIR" ] && command -v glib-compile-schemas >/dev/null 2>&1; then
            glib-compile-schemas "$SCHEMA_DIR" >/dev/null 2>&1 || true
        fi
        echo "removed the Shell frame session layout below $PREFIX"
        echo "user dconf values were left untouched"
        exit 0
    fi
    "$ROOT/extension/script/install.sh" --uninstall
    echo "uninstalled the Shell frame session route"
    exit 0
fi

if [ -z "$BIN" ]; then
    # Take the newer of the two builds. A stale release binary that predates
    # a feature (for example the --check handshake) must not win over a fresh
    # debug build just because of its directory.
    for candidate in "$ROOT/target/release/ssd-decoration-proxy" \
        "$ROOT/target/debug/ssd-decoration-proxy"; do
        [ -x "$candidate" ] || continue
        if [ -z "$BIN" ] || [ "$candidate" -nt "$BIN" ]; then
            BIN=$candidate
        fi
    done
fi
if [ -n "$BIN" ]; then
    [ -x "$BIN" ] || die "ssd-decoration-proxy at $BIN is not executable"
elif [ "$SYSTEM" = 1 ] && [ -e "$(stage "$BIN_DIR")/ssd-decoration-proxy" ]; then
    : # the package installed the proxy before staging this layout
else
    die "ssd-decoration-proxy not found; build it or pass --bin PATH"
fi

mkdir -p "$(stage "$BIN_DIR")" "$(stage "$SYSTEMD_DIR")"
if [ -n "$PRESET_DIR" ]; then
    mkdir -p "$(stage "$PRESET_DIR")"
fi
if [ -n "$BIN" ]; then
    install -m755 "$BIN" "$(stage "$BIN_DIR")/ssd-decoration-proxy"
fi
install -m755 "$HERE/ssd-decoration-session" \
    "$(stage "$BIN_DIR")/ssd-decoration-session"

render() {
    sed "s|@BIN_DIR@|$BIN_DIR|g" "$1"
}
render "$APP_DIR/session/ssd-decoration-proxy.service" > "$(stage "$UNIT")"
render "$APP_DIR/session/ssd-decoration-proxy.socket" > "$(stage "$SOCKET_UNIT")"
chmod 644 "$(stage "$UNIT")" "$(stage "$SOCKET_UNIT")"
if [ "$AUTOSTART" = 1 ]; then
    mkdir -p "$(stage "$AUTOSTART_DIR")"
    render "$APP_DIR/session/ssd-decoration-session-setup.desktop" \
        > "$(stage "$AUTOSTART_FILE")"
    chmod 644 "$(stage "$AUTOSTART_FILE")"
fi

if [ -n "$PRESET_DIR" ] && [ "$ENABLE" = 1 ]; then
    install -m644 "$APP_DIR/session/$PRESET_NAME" \
        "$(stage "$PRESET_DIR")/$PRESET_NAME"
fi

if [ "$SYSTEM" = 1 ]; then
    EXT_ARGS=(--system --prefix "$PREFIX")
    [ -n "$DESTDIR" ] && EXT_ARGS+=(--destdir "$DESTDIR")
    "$ROOT/extension/script/install.sh" "${EXT_ARGS[@]}"
    mkdir -p "$(stage "$DOC_DIR")"

    for doc in shell-frame.md system-packaging.md latency.md; do
        install -m644 "$ROOT/docs/$doc" "$(stage "$DOC_DIR")/$doc"
    done

    echo
    echo "staged the Shell frame session layout (prefix $PREFIX):"
    echo "  proxy:   $BIN_DIR/ssd-decoration-proxy"
    echo "  helper:  $BIN_DIR/ssd-decoration-session"
    echo "  service: $UNIT"
    echo "  socket:  $SOCKET_UNIT"
    if [ -n "$PRESET_DIR" ] && [ "$ENABLE" = 1 ]; then
        echo "  preset:  $PRESET_DIR/$PRESET_NAME"
    fi
    if [ "$AUTOSTART" = 1 ]; then
        echo "  setup:   $AUTOSTART_FILE"
    fi
    exit 0
fi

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
if [ "$AUTOSTART" = 1 ]; then
    echo "  setup:   $AUTOSTART_FILE"
fi
echo "  launch:  $BIN_DIR/ssd-decoration-session --run -- APP"
