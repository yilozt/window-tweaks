#!/bin/bash
# Build the deterministic X11 test clients.
#
# Output: target/probe/x11-probe, target/probe/x11-pointer
# Xlib flags come from pkg-config; the clients use no generated protocols and
# leave no build debris in the source tree.

set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)

CC=${CC:-gcc}
SOURCE="$HERE/clients/x11-probe.c"
POINTER_SOURCE="$HERE/clients/x11-pointer.c"
OUT_DIR="$ROOT/target/probe"
OUTPUT="$OUT_DIR/x11-probe"
POINTER_OUTPUT="$OUT_DIR/x11-pointer"

[ -r "$SOURCE" ] && [ -r "$POINTER_SOURCE" ] || {
    echo "build-x11-probe: missing X11 test client source" >&2
    exit 1
}
if ! pkg-config --exists x11 xext xfixes; then
    echo "build-x11-probe: pkg-config needs x11, xext and xfixes" >&2
    exit 1
fi

X11_CFLAGS=$(pkg-config --cflags x11 xext)
X11_LIBS=$(pkg-config --libs x11 xext)
XFIXES_CFLAGS=$(pkg-config --cflags xfixes)
XFIXES_LIBS=$(pkg-config --libs xfixes)

mkdir -p "$OUT_DIR"
TEMP_OUTPUT="$OUT_DIR/.x11-probe.$$"
TEMP_POINTER="$OUT_DIR/.x11-pointer.$$"
cleanup() {
    rm -f "$TEMP_OUTPUT" "$TEMP_POINTER"
}
trap cleanup EXIT

# shellcheck disable=SC2086 # pkg-config flags are space-separated
"$CC" -std=c11 -O2 -Wall -Wextra $X11_CFLAGS \
    -o "$TEMP_OUTPUT" "$SOURCE" $X11_LIBS
mv -f "$TEMP_OUTPUT" "$OUTPUT"
# shellcheck disable=SC2086 # pkg-config flags are space-separated
"$CC" -std=c11 -O2 -Wall -Wextra $X11_CFLAGS $XFIXES_CFLAGS \
    -o "$TEMP_POINTER" "$POINTER_SOURCE" $X11_LIBS $XFIXES_LIBS
mv -f "$TEMP_POINTER" "$POINTER_OUTPUT"
echo "built $OUTPUT"
echo "built $POINTER_OUTPUT"
