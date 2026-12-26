#!/bin/bash
# Build the deterministic X11 test client.
#
# Output: target/probe/x11-probe
# Xlib flags come from pkg-config; the client uses no generated protocols and
# leaves no build debris in the source tree.

set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)

CC=${CC:-gcc}
SOURCE="$HERE/clients/x11-probe.c"
OUT_DIR="$ROOT/target/probe"
OUTPUT="$OUT_DIR/x11-probe"

[ -r "$SOURCE" ] || {
    echo "build-x11-probe: missing $SOURCE" >&2
    exit 1
}
if ! pkg-config --exists x11; then
    echo "build-x11-probe: pkg-config needs x11 (install libx11-dev)" >&2
    exit 1
fi

X11_CFLAGS=$(pkg-config --cflags x11)
X11_LIBS=$(pkg-config --libs x11)

mkdir -p "$OUT_DIR"
TEMP_OUTPUT="$OUT_DIR/.x11-probe.$$"
cleanup() {
    rm -f "$TEMP_OUTPUT"
}
trap cleanup EXIT

# shellcheck disable=SC2086 # pkg-config flags are space-separated
"$CC" -std=c11 -O2 -Wall -Wextra $X11_CFLAGS \
    -o "$TEMP_OUTPUT" "$SOURCE" $X11_LIBS
mv -f "$TEMP_OUTPUT" "$OUTPUT"
echo "built $OUTPUT"
