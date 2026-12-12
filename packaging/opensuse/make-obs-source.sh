#!/bin/bash
# Stage the files that `osc add` / `osc commit` would upload for openSUSE.
#
#   packaging/opensuse/make-obs-source.sh [OUTPUT_DIR]
#
# The default output is packaging/opensuse/osc, the local osc project layout.
# The script:
#   1. reads the version from apps/ssd-decoration-proxy/Cargo.toml;
#   2. refreshes packaging/opensuse/osc/{ssd-frame.spec,ssd-frame.changes}
#      from the canonical ../ssd-frame.* files;
#   3. creates ssd-frame-<version>.tar.gz from git HEAD with
#      packaging/arch/make-source.sh;
#   4. verifies the spec/changelog versions and prints the osc commands.
#
# It never calls osc, never contacts an OBS server and never signs anything.
# There is no remote osc project and no GPG key in this repository. The
# _service file is committed with mode="disabled"; the staged tarball is what
# a local `osc add` uploads until a public source branch/release exists.

set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
OUT=${1:-$HERE/osc}
SPEC=$HERE/ssd-frame.spec
CHANGES=$HERE/ssd-frame.changes
SOURCE=$HERE/../arch/make-source.sh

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
    echo "make-obs-source: could not read the ssd-decoration-proxy version" >&2
    exit 1
fi

SPEC_VERSION=$(sed -n 's/^Version:[[:space:]]*//p' "$SPEC" | head -n1)
if [ "$SPEC_VERSION" != "$VERSION" ]; then
    echo "make-obs-source: $SPEC has Version $SPEC_VERSION, Cargo.toml has $VERSION" >&2
    exit 1
fi
if ! grep -q "ssd-frame $VERSION" "$CHANGES"; then
    echo "make-obs-source: $CHANGES does not mention ssd-frame $VERSION" >&2
    exit 1
fi
if [ ! -x "$SOURCE" ]; then
    echo "make-obs-source: $SOURCE is not executable" >&2
    exit 1
fi

# Keep the disabled service's version parameter in sync with Cargo.toml too.
# It is inactive, but a stale version there would contradict the spec/tarball.
if [ -f "$HERE/osc/_service" ]; then
    sed -i "s|\(<param name=\"version\">\)[^<]*\(</param>\)|\1$VERSION\2|" \
        "$HERE/osc/_service"
fi

mkdir -p "$OUT"
# Refresh the copies in the local osc project from the canonical files.
install -m 644 "$SPEC" "$OUT/ssd-frame.spec"
install -m 644 "$CHANGES" "$OUT/ssd-frame.changes"
if [ "$(cd "$HERE/osc" && pwd)" != "$(cd "$OUT" && pwd)" ]; then
    install -m 644 "$HERE/osc/_service" "$OUT/_service"
    install -m 644 "$HERE/osc/README.md" "$OUT/README.md"
fi

TARBALL=$OUT/ssd-frame-$VERSION.tar.gz
"$SOURCE" "$TARBALL"

SHA256=$(sha256sum "$TARBALL" | cut -d' ' -f1)
FILES=(ssd-frame.spec ssd-frame.changes _service "$(basename "$TARBALL")")
if [ "$(cd "$HERE/osc" && pwd)" != "$(cd "$OUT" && pwd)" ]; then
    FILES+=(README.md)
fi

echo
echo "staged in $OUT:"
for file in "${FILES[@]}"; do
    printf '  %s\n' "$file"
done
echo "sha256: $SHA256"
echo
cat <<EOF
This is a local staging directory only. No remote osc project exists, no
signing key is used and nothing was uploaded. To commit it, after creating or
checking out an OBS project on the OBS server:

  cd "$OUT"
  osc addremove
  osc commit -m "ssd-frame $VERSION"

The committed _service is disabled. It does not fetch this tarball; the file
above is what gets uploaded until a public source branch/release exists.
EOF
