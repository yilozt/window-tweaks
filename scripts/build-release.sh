#!/bin/bash
# Build a release zip of the Window Tweaks GNOME Shell extension.
#
# The zip root contains metadata.json, extension.js and the other extension
# files directly, matching `gnome-extensions pack`, so it can be installed
# with:
#
#   gnome-extensions install --force window-tweaks-<TARGET>.zip
#
# The bundled static ssd-decoration-proxy for TARGET is built with
# scripts/build-proxy.sh unless --bin is supplied.

set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
TARGET=x86_64-unknown-linux-musl
BIN=
OUT_DIR=$ROOT/dist

usage() {
    cat <<'EOF'
Usage: scripts/build-release.sh [TARGET] [--bin PATH] [--out-dir DIR]

TARGET defaults to x86_64-unknown-linux-musl. Without --bin the proxy is
built with scripts/build-proxy.sh for TARGET. The output zip is written to
DIR/window-tweaks-<TARGET>.zip (default: dist).
EOF
}

die() {
    echo "!! $*" >&2
    exit 2
}

while [ $# -gt 0 ]; do
    case "$1" in
        --bin)
            [ $# -ge 2 ] || die "--bin needs a path"
            BIN=$2
            shift 2
            ;;
        --bin=*)
            BIN=${1#*=}
            shift
            ;;
        --out-dir)
            [ $# -ge 2 ] || die "--out-dir needs a path"
            OUT_DIR=$2
            shift 2
            ;;
        --out-dir=*)
            OUT_DIR=${1#*=}
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        -*)
            die "unknown option: $1"
            ;;
        *)
            TARGET=$1
            shift
            ;;
    esac
done

if [ -z "$BIN" ]; then
    "$ROOT/scripts/build-proxy.sh" "$TARGET"
    BIN="$ROOT/target/$TARGET/release/ssd-decoration-proxy"
fi
[ -x "$BIN" ] || die "proxy binary is not executable: $BIN"

STAGE=$(mktemp -d "${TMPDIR:-/tmp}/window-tweaks-release.XXXXXX")
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/bin"
for item in extension.js prefs.js metadata.json stylesheet.css \
    lib schemas icons; do
    [ -e "$ROOT/extension/$item" ] || continue
    cp -a "$ROOT/extension/$item" "$STAGE/"
done
command -v glib-compile-schemas >/dev/null 2>&1 ||
    die "glib-compile-schemas is required to compile the GSettings schema"
glib-compile-schemas "$STAGE/schemas"
for po in "$ROOT"/po/*.po; do
    [ -e "$po" ] || continue
    command -v msgfmt >/dev/null 2>&1 ||
        die "msgfmt (gettext) is required to compile translations"
    lang=${po##*/}
    lang=${lang%.po}
    mkdir -p "$STAGE/locale/$lang/LC_MESSAGES"
    msgfmt --check -o "$STAGE/locale/$lang/LC_MESSAGES/window-tweaks.mo" "$po"
done
install -m 755 "$BIN" "$STAGE/bin/ssd-decoration-proxy"
cp "$ROOT/LICENSE" "$STAGE/LICENSE"

mkdir -p "$OUT_DIR"
OUT_DIR=$(cd "$OUT_DIR" && pwd)
ZIP="$OUT_DIR/window-tweaks-$TARGET.zip"
rm -f "$ZIP"
python3 - "$STAGE" "$ZIP" <<'PY'
import os
import sys
import zipfile

stage, output = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
    for directory, _, files in os.walk(stage):
        for name in sorted(files):
            path = os.path.join(directory, name)
            relative = os.path.relpath(path, stage)
            info = zipfile.ZipInfo.from_file(path, relative)
            info.compress_type = zipfile.ZIP_DEFLATED
            with open(path, "rb") as source:
                archive.writestr(info, source.read())
PY

echo "built $ZIP"
