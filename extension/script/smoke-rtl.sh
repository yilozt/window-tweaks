#!/bin/bash
# RTL smoke test for the Shell frame backend.
#
# Forces Clutter's text direction to RTL in the private shell (no RTL locale
# needs to be installed), then checks the frame mirrors: the window controls
# move to the left and the title to the right.
#
# Usage:
#   extension/script/smoke-rtl.sh [--name NAME]

set -u

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
RUN_SHELL=$ROOT/extension/test/run-test-shell.sh
PROBE=$ROOT/target/debug/ssd-decoration-proxy
CLIENT=$ROOT/apps/ssd-decoration-proxy/test/test-client
NAME=${SSD_FRAME_TEST_NAME:-ssd-shell-rtl-$$}
EXT_UUID=ssd-frame@local
HOOK=org.gnome.Shell.Extensions.SsdFrame.Test
HOOK_PATH=/org/gnome/Shell/Extensions/SsdFrame/Test
STATE=${SSD_FRAME_TEST_STATE:-${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-$NAME}
PROBE_PID=
STARTED=0
CHECKS=0
FAILURES=0

die() { echo "!! $*" >&2; exit 2; }
check() {
    local label=$1 ok=$2 detail=${3:-}
    CHECKS=$((CHECKS + 1))
    if [ "$ok" = 1 ]; then
        printf '   ok   %s\n' "$label"
    else
        FAILURES=$((FAILURES + 1))
        printf '   FAIL %s%s\n' "$label" "${detail:+ ($detail)}"
    fi
}
info() {
    gdbus call --session --dest org.gnome.Shell --object-path "$HOOK_PATH" \
        --method "$HOOK.GetInfo" |
        python3 -c 'import ast,sys; print(ast.literal_eval(sys.stdin.read().strip())[0])'
}
field() {
    info | python3 -c "
import json, sys
d = json.load(sys.stdin)
print($1)
"
}
call() {
    gdbus call --session --dest org.gnome.Shell --object-path "$HOOK_PATH" \
        --method "$1" "${@:2}" >/dev/null
}
stop_all() {
    if [ -n "$PROBE_PID" ]; then
        kill -- "-$PROBE_PID" 2>/dev/null || kill "$PROBE_PID" 2>/dev/null
        PROBE_PID=
    fi
    if [ "$STARTED" = 1 ]; then
        "$RUN_SHELL" --name "$NAME" --stop >/dev/null 2>&1
        STARTED=0
    fi
}
trap stop_all EXIT INT TERM HUP

while [ $# -gt 0 ]; do
    case "$1" in
        --name) NAME=$2; shift 2 ;;
        --name=*) NAME=${1#*=}; shift ;;
        -h|--help) echo "usage: $0 [--name NAME]"; exit 0 ;;
        *) die "unknown option: $1" ;;
    esac
done
case "$STATE" in
    /*) ;;
    *) STATE=$PWD/$STATE ;;
esac
LOG=$STATE/shell.log

CARGO=${CARGO:-cargo}
"$CARGO" build -p ssd-decoration-proxy >/dev/null || die "could not build the proxy"
if [ ! -x "$CLIENT" ] ||
    [ "$ROOT/apps/ssd-decoration-proxy/test/test-client.c" -nt "$CLIENT" ]; then
    # shellcheck disable=SC2046
    cc -O2 -o "$CLIENT" "$ROOT/apps/ssd-decoration-proxy/test/test-client.c" \
        $(pkg-config --cflags --libs gtk4) || die "could not build the client"
fi

SSD_FRAME_TEST_HOOK=1 \
SSD_FRAME_TEST_EXTRA_EXTENSION=$EXT_UUID \
SSD_FRAME_TEST_EXTRA_EXTENSION_SRC=$ROOT/extension \
    "$RUN_SHELL" --name "$NAME" --size 1280x800 >/dev/null ||
    die "shell start failed"
STARTED=1
for _ in $(seq 1 50); do
    grep -qF '[ssd-frame-shell] enabled' "$LOG" && break
    sleep 0.1
done
grep -qF '[ssd-frame-shell] enabled' "$LOG" || die "extension did not load"

# shellcheck disable=SC1090
. "$STATE/env.sh"
call "$HOOK.SetTextDirection" true
sleep 0.3
check 'the shell accepts an RTL text direction' \
    "$([ "$(field 'd.get("stage_text_direction")')" = rtl ] && echo 1 || echo 0)"

export SSD_DECORATION_TEST_SINGLE=1
export SSD_DECORATION_TEST_STAY=1
setsid "$PROBE" -- "$CLIENT" >"$STATE/probe.log" 2>&1 &
PROBE_PID=$!
WINDOWS=0
for _ in $(seq 1 100); do
    WINDOWS=$(field 'len(d["windows"])' 2>/dev/null || echo 0)
    [ "$WINDOWS" = 1 ] && break
    sleep 0.1
done
check 'the client window appeared' "$([ "$WINDOWS" = 1 ] && echo 1 || echo 0)"
for _ in $(seq 1 50); do
    grep -qF '[ssd-frame-shell] direction' "$LOG" && break
    sleep 0.1
done
check 'the frame logs the RTL direction' \
    "$(grep -q 'direction .* rtl controls-x=0' "$LOG" && echo 1 || echo 0)"
call "$HOOK.Warmup"
call "$HOOK.Key" 65307
sleep 0.4
call "$HOOK.CaptureStage" "$STATE/rtl.png"
call "$HOOK.WindowClose" probe-default
sleep 0.3
call "$HOOK.SetTextDirection" false

echo
echo "== $CHECKS checks, $FAILURES failed =="
echo "   state: $STATE"
[ "$FAILURES" -eq 0 ]
