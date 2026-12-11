#!/bin/bash
# Install the Shell frame extension for the current user.
#
# It copies the extension (not the test scripts) into
# $XDG_DATA_HOME/gnome-shell/extensions/ssd-frame@local and compiles the
# GSettings schema. Enabling it is a separate, explicit step; this never
# touches the running session otherwise.
#
# Usage:
#   extension/script/install.sh
#   extension/script/install.sh --enable
#   extension/script/install.sh --uninstall

set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
SRC=$(cd "$HERE/.." && pwd)
UUID=ssd-frame@local
DEST=${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$UUID
ACTION=install
ENABLE=0

die() {
    echo "!! $*" >&2
    exit 2
}

while [ $# -gt 0 ]; do
    case "$1" in
        --enable) ENABLE=1; shift ;;
        --uninstall) ACTION=uninstall; shift ;;
        -h|--help)
            sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *) die "unknown option: $1" ;;
    esac
done

if [ "$ACTION" = uninstall ]; then
    if command -v gnome-extensions >/dev/null 2>&1; then
        gnome-extensions disable "$UUID" >/dev/null 2>&1 || true
    fi
    rm -rf "$DEST"
    echo "removed $DEST"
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
