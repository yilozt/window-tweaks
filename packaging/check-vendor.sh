#!/bin/bash
# Prove that a vendored, network-free build of the router and frame works.
#
#   packaging/check-vendor.sh
#
# The script copies the source tree to a scratch directory, vendors Cargo.lock
# into the copy (or reuses packaging/debian/vendor), writes the cargo source
# replacement, then builds with:
#
#   CARGO_HOME=<empty scratch dir>
#   CARGO_NET_OFFLINE=true
#   cargo build --release --locked --offline -p ssd-decoration-proxy -p ssd-frame -p extension/prefs.js
#
# An empty CARGO_HOME is intentional: it proves the build cannot read the
# caller's registry cache. The vendor step itself still needs the cache or the
# network, exactly like packaging/debian/vendor.sh.
#
# This is a cold build and can take several minutes. It is not part of the
# fast packaging/check-recipes.sh.
#
# Environment:
#   SSD_VENDOR_CHECK_ART   scratch directory (default TMPDIR/ssd-vendor-check-$$)
#   SSD_VENDOR_CHECK_KEEP  1 to keep the scratch tree and target directory
#   TMPDIR                 parent for the default scratch directory
#
# Exit status: 0 only if the offline build succeeds and both binaries exist.

set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)

case "${1:-}" in
    -h|--help)
        sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'
        exit 0
        ;;
    --*) echo "check-vendor: unknown option: $1" >&2; exit 2 ;;
esac

ART=${SSD_VENDOR_CHECK_ART:-${TMPDIR:-/tmp}/ssd-vendor-check-$$}
KEEP=${SSD_VENDOR_CHECK_KEEP:-0}
TREE=$ART/tree
VENDOR=$TREE/packaging/debian/vendor
LOG=$ART/build.log

cleanup() {
    if [ "$KEEP" = 1 ]; then
        echo "kept scratch tree: $ART"
    else
        rm -rf "$ART"
    fi
}
trap cleanup EXIT INT TERM HUP

rm -rf "$ART"
mkdir -p "$TREE"

echo "== vendored offline build =="
echo "   source: $ROOT"
echo "   scratch: $ART"

# Copy the workspace without generated build outputs or an existing vendor
# tree. The scratch copy gets its own vendor tree and .cargo/config.toml.
(
    cd "$ROOT"
    tar \
        --exclude=./.git \
        --exclude=./target \
        --exclude=./.cargo \
        --exclude=./packaging/debian/vendor \
        --exclude=./packaging/arch/pkg \
        --exclude=./packaging/arch/src \
        --exclude='./packaging/opensuse/osc/*.tar.gz' \
        -cf - .
) | tar -C "$TREE" -xf -

if [ -d "$ROOT/packaging/debian/vendor" ] &&
        [ -n "$(find "$ROOT/packaging/debian/vendor" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
    echo "   reusing vendor tree: $ROOT/packaging/debian/vendor"
    cp -a "$ROOT/packaging/debian/vendor" "$VENDOR"
    VENDOR_MODE=reused
else
    echo "   vendor tree absent; running packaging/debian/vendor.sh"
    SSD_VENDOR_DIR=$VENDOR \
    SSD_VENDOR_CONFIG=$TREE/.cargo/config.toml \
        "$HERE/debian/vendor.sh"
    VENDOR_MODE=vendored
fi

# Always write the scratch config ourselves: it must point at the copy, not at
# the original checkout, and it must not depend on an inherited environment.
mkdir -p "$TREE/.cargo"
cat >"$TREE/.cargo/config.toml" <<'EOF'
[source.crates-io]
replace-with = "vendored-sources"

[source.vendored-sources]
directory = "packaging/debian/vendor"
EOF

mkdir -p "$ART/cargo-home"
CRATES=$(find "$VENDOR" -mindepth 1 -maxdepth 1 -type d | wc -l)
echo "   vendor mode: $VENDOR_MODE ($CRATES crates)"
echo "   empty CARGO_HOME: $ART/cargo-home"
echo "   target: $ART/target"
echo
echo "== cargo build --release --locked --offline -p ssd-decoration-proxy -p ssd-frame -p extension/prefs.js =="

START=$SECONDS
if ! (
    cd "$TREE"
    env \
        CARGO_HOME="$ART/cargo-home" \
        CARGO_NET_OFFLINE=true \
        CARGO_TARGET_DIR="$ART/target" \
        CARGO_TERM_COLOR=never \
        cargo build --release --locked --offline -p ssd-decoration-proxy -p ssd-frame -p extension/prefs.js
) 2>&1 | tee "$LOG"; then
    echo "FAIL: offline vendored build failed; log: $LOG" >&2
    tail -n 30 "$LOG" >&2 || true
    KEEP=1
    exit 1
fi
ELAPSED=$((SECONDS - START))

for binary in ssd-decoration-proxy ssd-frame extension/prefs.js; do
    if [ ! -x "$ART/target/release/$binary" ]; then
        echo "FAIL: $ART/target/release/$binary is missing" >&2
        KEEP=1
        exit 1
    fi
done

echo
echo "PASS: offline vendored build in ${ELAPSED}s"
ls -lh "$ART/target/release/ssd-decoration-proxy" "$ART/target/release/ssd-frame" \
    "$ART/target/release/extension/prefs.js"
echo "vendor crates: $CRATES"
echo "scratch size: $(du -sh "$ART" | cut -f1)"
if [ "$KEEP" = 1 ]; then
    echo "log: $LOG"
fi
