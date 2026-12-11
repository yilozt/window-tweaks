#!/bin/bash
# Installer for the Shell frame session route.
#
# A user install writes, for the current user only:
#
#   * the ssd-frame@local GNOME Shell extension (via extension/script/install.sh),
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
# $PREFIX/share/gnome-shell/extensions and the extension plus appearance
# schemas below $PREFIX/share/glib-2.0/schemas. --destdir prepends a package
# staging root and leaves the compiled schema cache to the distribution's GLib
# trigger; --sysconfdir overrides where the autostart entry goes. A system
# install never talks to a user manager, dconf or gnome-extensions and never
# retires the user's existing route: that stays a per-user step.
#
# An enabled user install also retires the old ssd-decoration-proxy session route: its
# user units are stopped and disabled, its login setup entry is hidden, and its
# Shell extension is disabled. The old setup entry is saved and restored by
# --uninstall, so removing the Shell frame route does not leave the session
# without a decoration launcher.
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
UUID=ssd-frame@local
PRESET_NAME=80-ssd-decoration-proxy.preset
SCHEMA_ID=org.gnome.shell.extensions.window-tweaks
SETTINGS_ID=org.gnome.shell.extensions.window-tweaks.Settings
SCHEMA_FILE=$ROOT/data/$SCHEMA_ID.gschema.xml
SETTINGS_DESKTOP=$ROOT/data/$SETTINGS_ID.desktop
SETTINGS_ICON=$ROOT/data/icons/hicolor/scalable/apps/$SETTINGS_ID.svg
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

# Whether an ssd-decoration-proxy login entry exists in any autostart directory. A
# distribution package puts it below /etc/xdg, so checking only the user tree
# would miss it and leave the old setup running at the next login.
router_autostart_present() {
    [ -f "$OLD_AUTOSTART" ] && return 0
    local dirs=${XDG_CONFIG_DIRS:-/etc/xdg}
    local dir
    local IFS=:
    for dir in $dirs; do
        [ -f "$dir/autostart/$OLD_GENERATOR" ] && return 0
    done
    return 1
}

retire_router() {
    # Both sockets listen on %t/wayland-ssd. The old one must be gone before
    # the Shell frame socket is enabled, or the enable fails on the busy path.
    if command -v systemctl >/dev/null 2>&1; then
        systemctl --user disable --now ssd-decoration-proxy.socket ssd-decoration-proxy.service \
            >/dev/null 2>&1 || true
    fi

    if [ -f "$OLD_AUTOSTART" ] &&
        [ "$(head -n 1 "$OLD_AUTOSTART" 2>/dev/null)" = "$TAKEOVER_MARK" ]; then
        : # already retired
    elif router_autostart_present; then
        # Keep a user-installed entry so --uninstall can put it back; a
        # system entry only needs the override to disappear again.
        if [ -f "$OLD_AUTOSTART" ]; then
            mkdir -p "$TAKEOVER_DIR" ||
                warn "cannot create $TAKEOVER_DIR; the old setup entry is not restorable"
            if [ -d "$TAKEOVER_DIR" ] && [ ! -e "$TAKEOVER_BACKUP" ]; then
                cp -p "$OLD_AUTOSTART" "$TAKEOVER_BACKUP" ||
                    warn "could not save the old setup entry"
            fi
        fi
        mkdir -p "$AUTOSTART_DIR"
        {
            printf '%s\n' "$TAKEOVER_MARK"
            printf '[Desktop Entry]\n'
            printf 'Type=Application\n'
            printf 'Name=SSD Router Session Setup (retired)\n'
            printf 'Hidden=true\n'
        } > "$OLD_AUTOSTART" ||
            warn "could not retire the old setup entry"
        chmod 644 "$OLD_AUTOSTART" 2>/dev/null || true
    fi

    if command -v gnome-extensions >/dev/null 2>&1; then
        # Remember an enabled extension so --uninstall can hand the old route
        # back in the state it had before the takeover.
        if [ ! -e "$TAKEOVER_EXTENSION" ] &&
            gnome-extensions list --enabled 2>/dev/null |
            grep -Fqx 'window-tweaks@yilozt'; then
            mkdir -p "$TAKEOVER_DIR" &&
                : > "$TAKEOVER_EXTENSION" ||
                warn "could not remember the old launch extension state"
        fi
        gnome-extensions disable window-tweaks@yilozt >/dev/null 2>&1 || true
    fi
}

restore_router_extension() {
    [ -f "$TAKEOVER_EXTENSION" ] || return 0
    if command -v gnome-extensions >/dev/null 2>&1; then
        gnome-extensions enable window-tweaks@yilozt >/dev/null 2>&1 ||
            warn "could not re-enable window-tweaks@yilozt"
    fi
}

restore_router_autostart() {
    if [ -f "$OLD_AUTOSTART" ] &&
        [ "$(head -n 1 "$OLD_AUTOSTART" 2>/dev/null)" != "$TAKEOVER_MARK" ]; then
        # The old route rewrote its entry after our takeover: keep that newer
        # file and drop the stale copy instead of overwriting it.
        rm -rf "$TAKEOVER_DIR"
        return
    fi
    if [ -f "$TAKEOVER_BACKUP" ]; then
        if ! install -m644 "$TAKEOVER_BACKUP" "$OLD_AUTOSTART"; then
            warn "could not restore $OLD_AUTOSTART from $TAKEOVER_BACKUP"
            return
        fi
    elif [ -f "$OLD_AUTOSTART" ]; then
        rm -f "$OLD_AUTOSTART"
    fi
    rm -rf "$TAKEOVER_DIR"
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
    APPLICATIONS_DIR=$SHARE_DIR/applications
    ICONS_DIR=$SHARE_DIR/icons/hicolor/scalable/apps
else
    BIN_DIR=${XDG_BIN_HOME:-$HOME/.local/bin}
    SYSTEMD_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
    PRESET_DIR=
    AUTOSTART_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/autostart
    # GNOME Shell and GSettings only scan XDG data directories on the user
    # route; the extension installer owns the exact path.
    SHARE_DIR=${XDG_DATA_HOME:-$HOME/.local/share}
    DOC_DIR=
    SCHEMA_DIR=
    APPLICATIONS_DIR=
    ICONS_DIR=
fi
UNIT=$SYSTEMD_DIR/ssd-decoration-proxy.service
SOCKET_UNIT=$SYSTEMD_DIR/ssd-decoration-proxy.socket
AUTOSTART_FILE=$AUTOSTART_DIR/ssd-decoration-session-setup.desktop

# The old route is a user-session concern: a package staging root must not
# inspect or rewrite anything in the caller's home.
TAKEOVER_DIR=
TAKEOVER_BACKUP=
TAKEOVER_EXTENSION=
OLD_AUTOSTART=
OLD_GENERATOR=ssd-decoration-session-setup.desktop
TAKEOVER_MARK='# ssd-frame session takeover: the ssd-decoration-proxy login entry is retired.'
if [ "$SYSTEM" = 0 ]; then
    TAKEOVER_DIR=$SHARE_DIR/ssd-frame/takeover
    TAKEOVER_BACKUP=$TAKEOVER_DIR/$OLD_GENERATOR
    TAKEOVER_EXTENSION=$TAKEOVER_DIR/ssd-decoration-proxy-extension-enabled
    OLD_AUTOSTART=$AUTOSTART_DIR/$OLD_GENERATOR
fi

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
    if [ -n "$SCHEMA_DIR" ]; then
        rm -f "$(stage "$SCHEMA_DIR")/$SCHEMA_ID.gschema.xml" \
            "$(stage "$SCHEMA_DIR")/org.gnome.shell.extensions.ssd-frame.gschema.xml" \
            "$(stage "$APPLICATIONS_DIR")/$SETTINGS_ID.desktop" \
            "$(stage "$ICONS_DIR")/$SETTINGS_ID.svg"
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
    restore_router_extension
    restore_router_autostart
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

    # The appearance schema and the settings app belong to the same user-facing
    # surface as the Shell chrome; a package needs both to show the settings
    # window. They stay out of the user route, which the app installs itself.
    mkdir -p "$(stage "$SCHEMA_DIR")" "$(stage "$DOC_DIR")"
    install -m644 "$SCHEMA_FILE" "$(stage "$SCHEMA_DIR")/$SCHEMA_ID.gschema.xml"
    if [ -f "$SETTINGS_DESKTOP" ]; then
        install -d -m755 "$(stage "$APPLICATIONS_DIR")"
        install -m644 "$SETTINGS_DESKTOP" \
            "$(stage "$APPLICATIONS_DIR")/$SETTINGS_ID.desktop"
    fi
    if [ -f "$SETTINGS_ICON" ]; then
        install -d -m755 "$(stage "$ICONS_DIR")"
        install -m644 "$SETTINGS_ICON" \
            "$(stage "$ICONS_DIR")/$SETTINGS_ID.svg"
    fi

    for doc in architecture.md session.md appmenu.md client-identity.md \
        system-packaging.md appearance.md appearance.en.md shell-frame.md \
        latency.md; do
        install -m644 "$ROOT/docs/$doc" "$(stage "$DOC_DIR")/$doc"
    done

    if [ -n "$DESTDIR" ]; then
        echo "note: staged $SCHEMA_DIR/$SCHEMA_ID.gschema.xml; glib-compile-schemas is left to the package's GLib trigger"
    elif command -v glib-compile-schemas >/dev/null 2>&1; then
        glib-compile-schemas "$SCHEMA_DIR"
    else
        echo "warning: glib-compile-schemas not found; run it on $SCHEMA_DIR" >&2
    fi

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

if [ "$ENABLE" = 1 ]; then
    # The session has one decoration route. Retire the old router before the
    # Shell frame socket claims the same display path.
    retire_router
fi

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
