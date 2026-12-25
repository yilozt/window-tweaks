#!/bin/bash
# Build a self-contained static ssd-decoration-proxy binary.
#
# Usage:
#   scripts/build-proxy.sh [TARGET]
#
# TARGET defaults to x86_64-unknown-linux-musl.
#
# Prerequisites:
#   rustup target add <TARGET>   (e.g. x86_64-unknown-linux-musl)
#   clang                        (or set CC to another target C compiler)
# See docs/system-packaging.md for other architectures and musl toolchains.
#
# Pass the resulting target/<TARGET>/release/ssd-decoration-proxy to
# scripts/install.sh --bin.

set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
TARGET=${1:-x86_64-unknown-linux-musl}
CC_BIN=${CC:-clang}
CC_CMD=${CC_BIN%% *}

if ! command -v "$CC_CMD" >/dev/null 2>&1; then
    echo "error: C compiler '$CC_CMD' not found; install clang or set CC" >&2
    echo "       (see docs/system-packaging.md)" >&2
    exit 1
fi

if command -v rustup >/dev/null 2>&1; then
    if ! grep -qxF -- "$TARGET" <<<"$(rustup target list --installed)"; then
        echo "installing Rust target $TARGET"
        rustup target add "$TARGET"
    fi
elif [ ! -d "$(rustc --print sysroot)/lib/rustlib/$TARGET" ]; then
    echo "error: Rust target $TARGET is not installed; run:" >&2
    echo "       rustup target add $TARGET" >&2
    exit 1
fi

HOST=$(rustc -vV | sed -n 's/^host: //p')
SYSROOT_BIN="$(rustc --print sysroot)/lib/rustlib/$HOST/bin"
ENV_TARGET=${TARGET//-/_}
UPPER_TARGET=${ENV_TARGET^^}

cd "$ROOT"
env PATH="$SYSROOT_BIN:$PATH" \
    "CC_${ENV_TARGET}=${CC_BIN}" \
    "CFLAGS_${ENV_TARGET}=--target=${TARGET}" \
    "CARGO_TARGET_${UPPER_TARGET}_LINKER=rust-lld" \
    cargo build --release --locked --target "$TARGET" -p ssd-decoration-proxy

echo "built target/$TARGET/release/ssd-decoration-proxy"
