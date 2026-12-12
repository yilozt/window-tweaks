#!/bin/bash
# Create the source tarball consumed by packaging/arch/PKGBUILD.
#
#   ./make-source.sh [OUTPUT]
#
# The default output is ssd-frame-<version>.tar.gz next to this script. The
# archive contains committed files only; commit the recipe and the code you
# want to package before running it.

set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)

VERSION=$(awk '
    /^\[package\]/ { package = 1; next }
    package && /^version[[:space:]]*=/ {
        gsub(/["[:space:]]/, "", $3);
        print $3;
        exit
    }
    package && /^\[/ { exit }
' "$ROOT/apps/ssd-decoration-proxy/Cargo.toml")

if [ -z "$VERSION" ]; then
    echo "make-source: could not read the ssd-decoration-proxy version" >&2
    exit 1
fi

OUTPUT=${1:-$HERE/ssd-frame-$VERSION.tar.gz}
PREFIX=ssd-frame-$VERSION/

git -C "$ROOT" archive --format=tar.gz --prefix="$PREFIX" -o "$OUTPUT" HEAD

echo "created $OUTPUT"
echo "sha256: $(sha256sum "$OUTPUT" | cut -d' ' -f1)"
