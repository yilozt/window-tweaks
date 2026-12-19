#!/bin/bash
# Install the Shell frame extension.
#
# A user install copies the extension (not the test scripts) into
# $XDG_DATA_HOME/gnome-shell/extensions/window-tweaks@yilozt and compiles the
# GSettings schema next to it in schemas/. Enabling it is a separate, explicit
# step; this never touches the running session otherwise.
#
# --system writes the distribution layout instead: the extension below
# $PREFIX/share/gnome-shell/extensions without a local schemas/ copy, and the
# schema XML in $PREFIX/share/glib-2.0/schemas, where the default schema source
# finds it after the distribution's GLib trigger compiles it. --destdir
# prepends a package staging root and never writes a compiled cache. A system
# install also never enables the extension, because enabling is per user.
#
# Usage:
#   extension/script/install.sh
#   extension/script/install.sh --enable
#   extension/script/install.sh --uninstall
#   extension/script/install.sh --system [--prefix /usr] [--destdir ROOT]
#   extension/script/install.sh --system --uninstall [--prefix /usr]
#                                                    [--destdir ROOT]

set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
SRC=$(cd "$HERE/.." && pwd)
UUID=window-tweaks@yilozt
SCHEMA_ID=org.gnome.shell.extensions.window-tweaks
SYSTEM=0
PREFIX=
DESTDIR=
ACTION=install
ENABLE=0

die() {
    echo "!! $*" >&2
    exit 2
}

usage() {
    sed -n '/^# Usage:/,/^$/p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
    case "$1" in
        --system) SYSTEM=1; shift ;;
        --prefix) [ $# -ge 2 ] || die "--prefix needs a path"; PREFIX=$2; shift 2 ;;
        --prefix=*) PREFIX=${1#*=}; shift ;;
        --destdir) [ $# -ge 2 ] || die "--destdir needs a path"; DESTDIR=$2; shift 2 ;;
        --destdir=*) DESTDIR=${1#*=}; shift ;;
        --enable) ENABLE=1; shift ;;
        --uninstall) ACTION=uninstall; shift ;;
        -h|--help) usage; exit 0 ;;
        *) die "unknown option: $1" ;;
    esac
done

if [ "$SYSTEM" = 0 ] && { [ -n "$PREFIX" ] || [ -n "$DESTDIR" ]; }; then
    die "--prefix and --destdir need --system"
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
fi
if [ -n "$DESTDIR" ]; then
    case "$DESTDIR" in
        /*) ;;
        *) die "--destdir must be an absolute path" ;;
    esac
    case "$DESTDIR" in
        /) DESTDIR= ;;
        */) DESTDIR=${DESTDIR%/} ;;
    esac
fi

if [ "$SYSTEM" = 1 ]; then
    DATA_HOME=$PREFIX/share
    DEST=$DATA_HOME/gnome-shell/extensions/$UUID
    SCHEMA_DIR=$DATA_HOME/glib-2.0/schemas
    [ "$ENABLE" = 1 ] &&
        die "--system cannot enable the extension; run gnome-extensions enable $UUID as the user"
else
    DATA_HOME=${XDG_DATA_HOME:-$HOME/.local/share}
    DEST=$DATA_HOME/gnome-shell/extensions/$UUID
    SCHEMA_DIR=$DEST/schemas
fi

# Prefix a logical install path with the package staging root.
stage() {
    printf '%s%s\n' "$DESTDIR" "$1"
}

if [ "$ACTION" = uninstall ]; then
    if [ "$SYSTEM" = 0 ] && command -v gnome-extensions >/dev/null 2>&1; then
        gnome-extensions disable "$UUID" >/dev/null 2>&1 || true
    fi
    rm -rf "$(stage "$DEST")"
    if [ "$SYSTEM" = 1 ]; then
        rm -f "$(stage "$SCHEMA_DIR")/$SCHEMA_ID.gschema.xml"
        if [ -z "$DESTDIR" ] && command -v glib-compile-schemas >/dev/null 2>&1; then
            glib-compile-schemas "$SCHEMA_DIR" >/dev/null 2>&1 || true
        fi
    fi
    echo "removed $(stage "$DEST")"
    exit 0
fi

if [ "$SYSTEM" = 1 ]; then
    mkdir -p "$(stage "$DEST")" "$(stage "$SCHEMA_DIR")"
    for item in extension.js prefs.js metadata.json stylesheet.css lib tools; do
        cp -a "$SRC/$item" "$(stage "$DEST")/"
    done
    install -m 644 "$SRC/schemas/$SCHEMA_ID.gschema.xml" \
        "$(stage "$SCHEMA_DIR")/$SCHEMA_ID.gschema.xml"

    if [ -n "$DESTDIR" ]; then
        echo "note: staged $SCHEMA_DIR/$SCHEMA_ID.gschema.xml; glib-compile-schemas is left to the package's GLib trigger"
    elif command -v glib-compile-schemas >/dev/null 2>&1; then
        glib-compile-schemas "$SCHEMA_DIR"
    else
        echo "warning: glib-compile-schemas not found; run it on $SCHEMA_DIR before enabling $UUID" >&2
    fi

    echo "installed $(stage "$DEST")"
    echo "enable it per user with: gnome-extensions enable $UUID"
    exit 0
fi

command -v glib-compile-schemas >/dev/null 2>&1 ||
    die "glib-compile-schemas is required"

rm -rf "$DEST"
mkdir -p "$DEST"
for item in extension.js prefs.js metadata.json stylesheet.css lib tools schemas; do
    cp -a "$SRC/$item" "$DEST/"
done
glib-compile-schemas "$DEST/schemas"

echo "installed $DEST"
if [ "$ENABLE" = 1 ]; then
    command -v gnome-extensions >/dev/null 2>&1 ||
        die "gnome-extensions is required for --enable"
    gnome-extensions enable "$UUID"
    echo "enabled $UUID (log out and back in if the Shell was already running)"
else
    echo "enable it with: gnome-extensions enable $UUID"
fi
