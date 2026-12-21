#!/bin/bash
# Multi-monitor smoke test for the Shell frame backend.
#
# Two virtual monitors, primary first. A tagged window moved to the second
# monitor must keep its reserved frame there; maximizing it there must switch
# to the overlay state with no titlebar (no top panel on that monitor) instead
# of drawing the bar over the content.
#
# Usage:
#   tests/smoke-monitors.sh
#   tests/smoke-monitors.sh --name my-monitor-test

set -u

# Exercise the debug logs the smoke/perf checks assert on.
export SSD_FRAME_DEBUG=${SSD_FRAME_DEBUG:-1}

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
RUN_SHELL=$ROOT/tests/run-test-shell.sh
PROBE=$ROOT/target/debug/ssd-decoration-proxy
CLIENT=$ROOT/tests/clients/test-client
NAME=${SSD_FRAME_TEST_NAME:-ssd-shell-monitors-$$}
SIZE=1280x800
EXT_UUID=window-tweaks@yilozt
HOOK=org.gnome.Shell.Extensions.SsdFrame.Test
HOOK_PATH=/org/gnome/Shell/Extensions/SsdFrame/Test
STATE=${SSD_FRAME_TEST_STATE:-${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-$NAME}
PROBE_PID=
STARTED=0
CHECKS=0
FAILURES=0

die() {
    echo "!! $*" >&2
    exit 2
}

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

echo "== building =="
CARGO=${CARGO:-cargo}
"$CARGO" build -p ssd-decoration-proxy >/dev/null || die "could not build the proxy"
if [ ! -x "$CLIENT" ] ||
    [ "$ROOT/tests/clients/test-client.c" -nt "$CLIENT" ]; then
    # shellcheck disable=SC2046
    cc -O2 -o "$CLIENT" "$ROOT/tests/clients/test-client.c" \
        $(pkg-config --cflags --libs gtk4) || die "could not build the client"
fi

echo "== starting a two-monitor private shell =="
SSD_FRAME_TEST_HOOK=1 \
SSD_FRAME_TEST_EXTRA_EXTENSION=$EXT_UUID \
SSD_FRAME_TEST_EXTRA_EXTENSION_SRC=$ROOT/extension \
SSD_DECORATION_BIN=$PROBE \
SSD_FRAME_TEST_EXTRA_MONITORS=$SIZE \
    "$RUN_SHELL" --name "$NAME" --size "$SIZE" >/dev/null ||
    die "shell start failed"
STARTED=1

for _ in $(seq 1 50); do
    grep -qF '[window-tweaks] enabled' "$LOG" && break
    sleep 0.1
done
grep -qF '[window-tweaks] enabled' "$LOG" || die "extension did not load"

# shellcheck disable=SC1090
. "$STATE/env.sh"
PROXY_DISPLAY=${SSD_FRAME_SESSION_DISPLAY:-wayland-ssd}
export SSD_DECORATION_TEST_SINGLE=1
export SSD_DECORATION_TEST_STAY=1
setsid env WAYLAND_DISPLAY="$PROXY_DISPLAY" "$CLIENT" \
    >"$STATE/probe.log" 2>&1 &
PROBE_PID=$!

WINDOWS=0
for _ in $(seq 1 100); do
    WINDOWS=$(field 'len(d["windows"])' 2>/dev/null || echo 0)
    [ "$WINDOWS" = 1 ] && break
    sleep 0.1
done
check 'the client window appeared' "$([ "$WINDOWS" = 1 ] && echo 1 || echo 0)"

MONITORS=$(field 'len(d["monitors"])')
check 'the shell has two monitors' "$([ "$MONITORS" = 2 ] && echo 1 || echo 0)" \
    "monitors=$MONITORS"
SECOND_X=$(field 'd["monitors"][1]["x"]')
check 'the second monitor starts after the primary' \
    "$([ "$SECOND_X" = 1280 ] && echo 1 || echo 0)" "x=$SECOND_X"

call "$HOOK.Warmup"
call "$HOOK.Key" 65307
sleep 0.4

echo "== moving to the second monitor =="
MARK=$(wc -l < "$LOG")
call "$HOOK.WindowMove" probe-default 1400 200
sleep 0.6
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
check 'the client moves to the second monitor' \
    "$([ "$X" = 1400 ] && echo 1 || echo 0)" "x=$X"
check 'the frame follows with a reserved strip' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'layout .* always 1400,163 ' && echo 1 || echo 0)"

echo "== maximizing on the second monitor =="
MARK=$(wc -l < "$LOG")
call "$HOOK.SetMaximized" probe-default true
sleep 0.8
MAX=$(field 'd["windows"][0]["maximized"]')
check 'the window maximizes on the second monitor' \
    "$([ "$MAX" = True ] && echo 1 || echo 0)"
check 'the frame switches to the overlay state' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* overlay' && echo 1 || echo 0)"
MON_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'a maximized window hides its titlebar' \
    "$([ "$MON_BAR" = False ] && echo 1 || echo 0)" \
    "titlebar_visible=${MON_BAR:-unknown}"
check 'the frame does not hide without a panel' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=false.*max=true' && echo 0 || echo 1)"
call "$HOOK.CaptureStage" "$STATE/monitors.png"

echo
echo "== $CHECKS checks, $FAILURES failed =="
echo "   state: $STATE"
[ "$FAILURES" -eq 0 ]
