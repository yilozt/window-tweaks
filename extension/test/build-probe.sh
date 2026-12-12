#!/bin/bash
# Build the deterministic raw Wayland probe client.
#
# Output: target/probe/client-probe
# The generated protocol sources and objects go into a private temporary
# directory, so repeated runs are idempotent and leave no build debris in the
# source tree. Wayland and xkbcommon flags come from pkg-config.

set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)

CC=${CC:-gcc}
WAYLAND_SCANNER=${WAYLAND_SCANNER:-wayland-scanner}
XDG_SHELL_XML="$ROOT/protocols/wayland-protocols/xdg-shell.xml"
XDG_TOPLEVEL_DRAG_XML="$ROOT/protocols/wayland-protocols/xdg-toplevel-drag-v1.xml"
DECORATION_XML="$ROOT/protocols/wayland-protocols/xdg-decoration-unstable-v1.xml"
KDE_DECORATION_XML="$ROOT/protocols/external/org_kde_kwin_server_decoration_v1.xml"
CURSOR_SHAPE_XML="$ROOT/protocols/wayland-protocols/cursor-shape-v1.xml"
TABLET_XML="$ROOT/protocols/wayland-protocols/tablet-v2.xml"
PRESENTATION_XML="$ROOT/protocols/wayland-protocols/presentation-time.xml"
XDG_OUTPUT_XML="$ROOT/protocols/wayland-protocols/xdg-output-unstable-v1.xml"
XDG_SESSION_XML="$ROOT/protocols/wayland-protocols/xdg-session-management-v1.xml"
TEXT_INPUT_XML="$ROOT/protocols/wayland-protocols/text-input-unstable-v3.xml"
COLOR_MANAGEMENT_XML="$ROOT/protocols/wayland-protocols/color-management-v1.xml"
COMMIT_TIMING_XML="$ROOT/protocols/wayland-protocols/commit-timing-v1.xml"
SOURCE="$HERE/client-probe.c"
OUT_DIR="$ROOT/target/probe"
OUTPUT="$OUT_DIR/client-probe"

for file in "$SOURCE" "$XDG_SHELL_XML" "$XDG_TOPLEVEL_DRAG_XML" \
    "$DECORATION_XML" "$KDE_DECORATION_XML" \
    "$CURSOR_SHAPE_XML" "$TABLET_XML" "$PRESENTATION_XML" "$XDG_OUTPUT_XML" \
    "$XDG_SESSION_XML" "$TEXT_INPUT_XML" "$COLOR_MANAGEMENT_XML" \
    "$COMMIT_TIMING_XML"; do
    if [ ! -f "$file" ]; then
        echo "build-probe: missing $file" >&2
        exit 1
    fi
done

if ! pkg-config --exists wayland-client xkbcommon; then
    echo "build-probe: pkg-config needs wayland-client and xkbcommon" >&2
    exit 1
fi

BUILD_DIR=$(mktemp -d "${TMPDIR:-/tmp}/ssd-frame-probe-build.XXXXXX")
TEMP_OUTPUT=
cleanup() {
    if [ -n "$TEMP_OUTPUT" ]; then
        rm -f "$TEMP_OUTPUT"
    fi
    rm -rf "$BUILD_DIR"
}
trap cleanup EXIT

"$WAYLAND_SCANNER" client-header "$XDG_SHELL_XML" \
    "$BUILD_DIR/xdg-shell-client-protocol.h"
"$WAYLAND_SCANNER" private-code "$XDG_SHELL_XML" \
    "$BUILD_DIR/xdg-shell-protocol.c"
"$WAYLAND_SCANNER" client-header "$XDG_TOPLEVEL_DRAG_XML" \
    "$BUILD_DIR/xdg-toplevel-drag-v1-client-protocol.h"
"$WAYLAND_SCANNER" private-code "$XDG_TOPLEVEL_DRAG_XML" \
    "$BUILD_DIR/xdg-toplevel-drag-protocol.c"
"$WAYLAND_SCANNER" client-header "$DECORATION_XML" \
    "$BUILD_DIR/xdg-decoration-unstable-v1-client-protocol.h"
"$WAYLAND_SCANNER" private-code "$DECORATION_XML" \
    "$BUILD_DIR/xdg-decoration-protocol.c"
"$WAYLAND_SCANNER" client-header "$KDE_DECORATION_XML" \
    "$BUILD_DIR/org-kde-kwin-server-decoration-client-protocol.h"
"$WAYLAND_SCANNER" private-code "$KDE_DECORATION_XML" \
    "$BUILD_DIR/org-kde-kwin-server-decoration-protocol.c"
"$WAYLAND_SCANNER" client-header "$CURSOR_SHAPE_XML" \
    "$BUILD_DIR/cursor-shape-v1-client-protocol.h"
"$WAYLAND_SCANNER" private-code "$CURSOR_SHAPE_XML" \
    "$BUILD_DIR/cursor-shape-protocol.c"
"$WAYLAND_SCANNER" client-header "$TABLET_XML" \
    "$BUILD_DIR/tablet-v2-client-protocol.h"
"$WAYLAND_SCANNER" private-code "$TABLET_XML" \
    "$BUILD_DIR/tablet-v2-protocol.c"
"$WAYLAND_SCANNER" client-header "$PRESENTATION_XML" \
    "$BUILD_DIR/presentation-time-client-protocol.h"
"$WAYLAND_SCANNER" private-code "$PRESENTATION_XML" \
    "$BUILD_DIR/presentation-time-protocol.c"
"$WAYLAND_SCANNER" client-header "$XDG_OUTPUT_XML" \
    "$BUILD_DIR/xdg-output-unstable-v1-client-protocol.h"
"$WAYLAND_SCANNER" private-code "$XDG_OUTPUT_XML" \
    "$BUILD_DIR/xdg-output-protocol.c"
"$WAYLAND_SCANNER" client-header "$XDG_SESSION_XML" \
    "$BUILD_DIR/xdg-session-management-v1-client-protocol.h"
"$WAYLAND_SCANNER" private-code "$XDG_SESSION_XML" \
    "$BUILD_DIR/xdg-session-management-protocol.c"
"$WAYLAND_SCANNER" client-header "$TEXT_INPUT_XML" \
    "$BUILD_DIR/text-input-unstable-v3-client-protocol.h"
"$WAYLAND_SCANNER" private-code "$TEXT_INPUT_XML" \
    "$BUILD_DIR/text-input-protocol.c"
"$WAYLAND_SCANNER" client-header "$COLOR_MANAGEMENT_XML" \
    "$BUILD_DIR/color-management-v1-client-protocol.h"
"$WAYLAND_SCANNER" private-code "$COLOR_MANAGEMENT_XML" \
    "$BUILD_DIR/color-management-protocol.c"
"$WAYLAND_SCANNER" client-header "$COMMIT_TIMING_XML" \
    "$BUILD_DIR/commit-timing-v1-client-protocol.h"
"$WAYLAND_SCANNER" private-code "$COMMIT_TIMING_XML" \
    "$BUILD_DIR/commit-timing-protocol.c"

WAYLAND_CFLAGS=$(pkg-config --cflags wayland-client xkbcommon)
WAYLAND_LIBS=$(pkg-config --libs wayland-client xkbcommon)

mkdir -p "$OUT_DIR"
TEMP_OUTPUT="$OUT_DIR/.client-probe.$$"
"$CC" -std=c11 -O2 -Wall -Wextra \
    $WAYLAND_CFLAGS \
    -I"$BUILD_DIR" \
    -o "$TEMP_OUTPUT" \
    "$SOURCE" \
    "$BUILD_DIR/xdg-shell-protocol.c" \
    "$BUILD_DIR/xdg-toplevel-drag-protocol.c" \
    "$BUILD_DIR/xdg-decoration-protocol.c" \
    "$BUILD_DIR/org-kde-kwin-server-decoration-protocol.c" \
    "$BUILD_DIR/cursor-shape-protocol.c" \
    "$BUILD_DIR/tablet-v2-protocol.c" \
    "$BUILD_DIR/presentation-time-protocol.c" \
    "$BUILD_DIR/xdg-output-protocol.c" \
    "$BUILD_DIR/xdg-session-management-protocol.c" \
    "$BUILD_DIR/text-input-protocol.c" \
    "$BUILD_DIR/color-management-protocol.c" \
    "$BUILD_DIR/commit-timing-protocol.c" \
    $WAYLAND_LIBS

mv -f "$TEMP_OUTPUT" "$OUTPUT"
echo "built $OUTPUT"
