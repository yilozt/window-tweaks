#!/bin/bash
# Headless Shell frame smoke tests: parse arguments and dispatch cases.
#
# Each case under tests/cases/ owns a private headless GNOME Shell fixture,
# its proxy/client processes and its state directory. Cases are independent:
# a failure in one case does not skip or cascade into another.
#
# Usage:
#   tests/smoke-test.sh [--devkit] [--name NAME] [--size WxH]
#   tests/smoke-test.sh --case NAME [--devkit] [--name NAME] [--size WxH]
#   tests/smoke-test.sh --list
#
# Options:
#   --case NAME   run one case (comma-separated names are allowed)
#   --list        list case names and exit
#   --devkit      nested/devkit shell in a window on the current display
#   --name NAME   private shell name prefix (default case-specific prefix)
#   --size WxH    virtual monitor size (default 1280x800)
#
# Environment:
#   SSD_FRAME_TEST_NAME, SSD_FRAME_TEST_STATE, SSD_FRAME_TEST_SIZE,
#   SSD_DECORATION_BIN, SSD_FRAME_TEST_CLIENT, CARGO, TMPDIR
# Artifacts: ${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-<shell-name>[-suffix]
# Exit status: 0 every selected case passed, 1 a check failed, 2 bad usage.

set -u

HERE=$(cd "$(dirname "$0")" && pwd)

die() {
    echo "!! $*" >&2
    exit 2
}

usage() {
    sed -n '/^# Usage:/,/^# Exit status:/p' "$0" |
        sed '$d; s/^# \{0,1\}//'
}

CASES=(theme chrome-modes tile-modes input-geometry fullscreen lock-screen proxy-systemd topstrip-input monitors scale hotplug rtl xwayland x11-shape x11-cursor x11-proxy-visual x11-csd-visual)
case_description() {
    case "$1" in
        theme) echo 'private shell, tagging, published list, colour/theme reload, contrast, metrics' ;;
        chrome-modes) echo 'settings, layouts, chrome modes, colour/sidebar sampling' ;;
        tile-modes) echo 'Mutter maximize and native left/right tile chrome in every mode' ;;
        input-geometry) echo 'drag, menu, maximize/tile, overview/workspace, resize, clients, CSD' ;;
        fullscreen) echo 'fullscreen, fullscreen-to-window, CSD and untagged CSD' ;;
        lock-screen) echo 'lock screen session mode, effect repaint, fullscreen-to-window' ;;
        proxy-systemd) echo 'proxy upstream/socket activation, installer, disable flow, JS checks' ;;
        topstrip-input) echo 'maximized top-strip click and right-click delivery to a GTK demo' ;;
        monitors) echo 'two virtual monitors and maximized overlay on the second' ;;
        scale) echo 'fractional monitor scales, live scale change and drag across a boundary' ;;
        hotplug) echo 'monitor unplug and re-plug under a decorated window' ;;
        rtl) echo 'forced RTL controls, compact titlebar and hover capsule' ;;
        xwayland) echo 'X11/XWayland SSD takeover, CSD control and live motif toggle' ;;
        x11-shape) echo 'X11 cross ShapeBounding backup/restore and proxy GPU corner decoration' ;;
        x11-cursor) echo 'pure X11 hover resize cursor and stage input tracking' ;;
        x11-proxy-visual) echo 'X11 proxy GPU decoration and titlebar rendered pixels' ;;
        x11-csd-visual) echo 'X11 CSD cross ShapeBounding and proxy corner/shadow pixels' ;;
        *) return 1 ;;
    esac
}

is_case() {
    local candidate=$1 known
    for known in "${CASES[@]}"; do
        [ "$known" = "$candidate" ] && return 0
    done
    return 1
}

list_cases() {
    local name
    for name in "${CASES[@]}"; do
        printf '  %-16s %s\n' "$name" "$(case_description "$name")"
    done
}

NAME=
SIZE=
DEVKIT=0
SELECTED=()
while [ "$#" -gt 0 ]; do
    case "$1" in
        --case)
            [ "$#" -ge 2 ] && [ -n "$2" ] || die "--case needs a value"
            IFS=',' read -r -a requested <<< "$2"
            for item in "${requested[@]}"; do
                [ -n "$item" ] || continue
                is_case "$item" || die "unknown case: $item"
                SELECTED+=("$item")
            done
            shift 2
            ;;
        --case=*)
            value=${1#*=}
            IFS=',' read -r -a requested <<< "$value"
            for item in "${requested[@]}"; do
                [ -n "$item" ] || continue
                is_case "$item" || die "unknown case: $item"
                SELECTED+=("$item")
            done
            shift
            ;;
        --list)
            list_cases
            exit 0
            ;;
        --name)
            [ "$#" -ge 2 ] && [ -n "$2" ] || die "--name needs a value"
            NAME=$2
            shift 2
            ;;
        --name=*)
            NAME=${1#*=}
            shift
            ;;
        --devkit)
            DEVKIT=1
            shift
            ;;
        --size)
            [ "$#" -ge 2 ] && [ -n "$2" ] || die "--size needs a value"
            SIZE=$2
            shift 2
            ;;
        --size=*)
            SIZE=${1#*=}
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            die "unknown option: $1"
            ;;
    esac
done

if [ "${#SELECTED[@]}" -eq 0 ]; then
    SELECTED=("${CASES[@]}")
fi

FAILED=0
FAILED_CASES=()
for case_name in "${SELECTED[@]}"; do
    echo
    echo "######## case: $case_name ########"
    env_args=()
    if [ -n "$NAME" ]; then
        if [ "${#SELECTED[@]}" -gt 1 ]; then
            # Keep shell/display names short: the Wayland socket path lives
            # under the per-shell runtime directory and must fit sun_path.
            env_args+=("SSD_FRAME_TEST_NAME=$NAME-${case_name%%-*}")
        else
            env_args+=("SSD_FRAME_TEST_NAME=$NAME")
        fi
    fi
    if [ -n "$SIZE" ]; then
        env_args+=("SSD_FRAME_TEST_SIZE=$SIZE")
    fi
    if [ "$DEVKIT" = 1 ]; then
        env_args+=("SSD_FRAME_TEST_DEVKIT=1")
    fi
    if [ -n "${SSD_FRAME_TEST_STATE:-}" ] && [ "${#SELECTED[@]}" -gt 1 ]; then
        env_args+=("SSD_FRAME_TEST_STATE=$SSD_FRAME_TEST_STATE-$case_name")
    fi
    if ! env "${env_args[@]}" "$HERE/cases/$case_name.sh"; then
        FAILED=$((FAILED + 1))
        FAILED_CASES+=("$case_name")
    fi
done

echo
if [ "$FAILED" -gt 0 ]; then
    echo "== smoke cases: ${#SELECTED[@]} run, $FAILED failed: ${FAILED_CASES[*]} =="
    exit 1
fi
echo "== smoke cases: ${#SELECTED[@]} run, all passed =="
