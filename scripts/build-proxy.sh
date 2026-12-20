#!/bin/bash
# Build a self-contained static ssd-decoration-proxy binary.
#
# Usage:
#   scripts/build-proxy.sh [TARGET]
#
# TARGET defaults to x86_64-unknown-linux-musl. Install the target with
# rustup first, and pass the resulting
# target/<TARGET>/release/ssd-decoration-proxy to scripts/install.sh --bin.

set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
TARGET=${1:-x86_64-unknown-linux-musl}
HOST=$(rustc -vV | sed -n 's/^host: //p')
SYSROOT_BIN="$(rustc --print sysroot)/lib/rustlib/$HOST/bin"
ENV_TARGET=${TARGET//-/_}
UPPER_TARGET=${ENV_TARGET^^}

cd "$ROOT"
env PATH="$SYSROOT_BIN:$PATH" \
    "CC_${ENV_TARGET}=${CC:-clang}" \
    "CFLAGS_${ENV_TARGET}=--target=${TARGET}" \
    "CARGO_TARGET_${UPPER_TARGET}_LINKER=rust-lld" \
    cargo build --release --locked --target "$TARGET" -p ssd-decoration-proxy

echo "built target/$TARGET/release/ssd-decoration-proxy"
