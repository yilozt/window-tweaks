#!/bin/bash
# Run the headless Shell integration tests inside an isolated podman image.
#
# The container receives the checkout at /src (read-only) and runs a copy at
# /work-copy, so the test tree can build the raw latency probe without
# touching the checkout. A prebuilt static proxy can be mounted
# read-only; otherwise it is built inside the container. State directories and
# screenshots stay on the host under the artifacts directory (mounted at
# /artifacts) and are reported for CI upload on failure.
#
# Usage:
#   .github/workflows/scripts/headless.sh [options] [-- COMMAND [ARGS...]]
#   .github/workflows/scripts/headless.sh --build [options]
#
# Default COMMAND: tests/run-tests.sh --integration
#
# Options:
#   --build             build the headless image and exit (or before running)
#   --image TAG         image tag (default localhost/window-tweaks-headless:46)
#   --artifacts DIR     host artifact directory (default TMPDIR/window-tweaks-podman-<pid>)
#   --proxy-bin PATH    use an existing proxy binary instead of building one
#   --include-perf      pass --include-perf to run-tests.sh
#   --verbose           print the podman command
#   -h, --help          show this help
#
# Environment:
#   HEADLESS_BUILD_ARGS  extra podman build args (e.g. --build-arg INSTALL_RUST=0)
#   HEADLESS_APT_MIRROR  Ubuntu mirror passed to the image build
#   HEADLESS_PROXY_BIN   existing proxy binary (same as --proxy-bin)
#   HEADLESS_RUST_MIRROR rustup dist mirror (default static.rust-lang.org)
#   SSD_FRAME_TEST_ARTIFACTS  same as --artifacts
#   TMPDIR               default parent for artifacts

set -u

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
IMAGE=${HEADLESS_IMAGE:-localhost/window-tweaks-headless:46}
ART_DIR=${SSD_FRAME_TEST_ARTIFACTS:-${TMPDIR:-/tmp}/window-tweaks-podman-$(id -u)-$$}
PROXY_BIN=${HEADLESS_PROXY_BIN:-}
BUILD_ONLY=0
INCLUDE_PERF=0
VERBOSE=0
COMMAND=()

usage() {
    sed -n '/^# Usage:/,/^# Environment:/p' "$0" |
        sed '$d; s/^# \{0,1\}//'
}

die() {
    echo "!! $*" >&2
    exit 2
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --build) BUILD_ONLY=1; shift ;;
        --image)
            [ "$#" -ge 2 ] && [ -n "$2" ] || die "--image needs a value"
            IMAGE=$2
            shift 2
            ;;
        --image=*)
            IMAGE=${1#*=}
            shift
            ;;
        --artifacts)
            [ "$#" -ge 2 ] && [ -n "$2" ] || die "--artifacts needs a value"
            ART_DIR=$2
            shift 2
            ;;
        --artifacts=*)
            ART_DIR=${1#*=}
            shift
            ;;
        --proxy-bin)
            [ "$#" -ge 2 ] && [ -n "$2" ] || die "--proxy-bin needs a value"
            PROXY_BIN=$2
            shift 2
            ;;
        --proxy-bin=*)
            PROXY_BIN=${1#*=}
            shift
            ;;
        --include-perf) INCLUDE_PERF=1; shift ;;
        --verbose) VERBOSE=1; shift ;;
        -h|--help) usage; exit 0 ;;
        --)
            shift
            COMMAND=("$@")
            break
            ;;
        *) die "unknown option: $1" ;;
    esac
done

command -v podman >/dev/null 2>&1 || die "podman is required for the integration tests"

if [ -n "$PROXY_BIN" ]; then
    [ -x "$PROXY_BIN" ] || die "proxy binary is not executable: $PROXY_BIN"
    PROXY_DIR=$(cd "$(dirname "$PROXY_BIN")" && pwd) ||
        die "cannot resolve proxy binary: $PROXY_BIN"
    PROXY_BIN=$PROXY_DIR/$(basename "$PROXY_BIN")
fi

if [ "${#COMMAND[@]}" -eq 0 ]; then
    COMMAND=(tests/run-tests.sh --integration)
    [ "$INCLUDE_PERF" = 1 ] && COMMAND+=(--include-perf)
fi

build_image() {
    local -a build_args=(
        -f "$HERE/headless.Containerfile"
        -t "$IMAGE"
    )
    [ -n "${HEADLESS_APT_MIRROR:-}" ] &&
        build_args+=(--build-arg "APT_MIRROR=$HEADLESS_APT_MIRROR")
    [ -n "${HEADLESS_RUST_MIRROR:-}" ] &&
        build_args+=(--build-arg "RUSTUP_DIST_SERVER=$HEADLESS_RUST_MIRROR")
    if [ -n "${HEADLESS_BUILD_ARGS:-}" ]; then
        # shellcheck disable=SC2206
        build_args+=($HEADLESS_BUILD_ARGS)
    fi
    echo "== building $IMAGE =="
    if [ "$VERBOSE" = 1 ]; then
        echo "   \$ podman build ${build_args[*]} $HERE"
    fi
    podman build "${build_args[@]}" "$HERE"
}

if [ "$BUILD_ONLY" = 1 ] ||
    ! podman image inspect "$IMAGE" >/dev/null 2>&1; then
    build_image || die "could not build $IMAGE"
    [ "$BUILD_ONLY" = 1 ] && exit 0
fi

case "$ART_DIR" in
    /*) ;;
    *) ART_DIR=$PWD/$ART_DIR ;;
esac
mkdir -p "$ART_DIR" || die "cannot create $ART_DIR"

# The container copies the checkout into /work-copy so builds inside tests
# never write host files; rootless podman maps root back to the caller.
podman_args=(
    run --rm
    --volume "$ROOT:/src:ro"
    --volume "$ART_DIR:/artifacts:rw"
    --env TMPDIR=/artifacts
    --env GTK_A11Y=none
    --env "SSD_FRAME_TEST_ARTIFACTS=/artifacts"
)
if [ -n "$PROXY_BIN" ]; then
    podman_args+=(
        --volume "$PROXY_BIN:/work/ssd-decoration-proxy:ro"
        --env SSD_DECORATION_BIN=/work/ssd-decoration-proxy
        --env HEADLESS_PREBUILT_PROXY=1
    )
else
    podman_args+=(
        --env SSD_DECORATION_BIN=/work-copy/target/debug/ssd-decoration-proxy
    )
fi
if [ -t 0 ] && [ -t 1 ]; then
    podman_args+=(-it)
fi
if [ "$VERBOSE" = 1 ]; then
    echo "   \$ podman ${podman_args[*]} $IMAGE ..."
fi

# shellcheck disable=SC2016
container_script='
set -eu
mkdir -p /run/dbus
dbus-daemon --system --fork 2>/dev/null || true
rm -rf /work-copy
mkdir -p /work-copy
cp -a /src/. /work-copy/
rm -rf /work-copy/target
cd /work-copy
if [ "${HEADLESS_PREBUILT_PROXY:-0}" != 1 ]; then
    cargo build --locked -p ssd-decoration-proxy
fi
exec "$@"
'

podman "${podman_args[@]}" "$IMAGE" \
    bash -lc 'exec bash -lc "$1" -- "${@:2}"' \
    _ "$container_script" "${COMMAND[@]}"
status=$?
if [ "$status" -ne 0 ]; then
    echo "artifacts: $ART_DIR" >&2
fi
exit "$status"
