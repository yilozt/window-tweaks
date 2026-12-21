#!/bin/bash
# Monitor hotplug test for the Shell frame backend.
#
# Unplugs one of the headless shell's two virtual monitors through Mutter's
# DisplayConfig while a decorated window sits on it, then plugs it back. The
# window keeps its old monitor number for a moment, so the test checks that
# the frame clamps it instead of asking Mutter for a monitor that is gone (its
# scale and work-area getters assert), that the frame follows the window onto
# the remaining monitor and back, and that neither step raises a Mutter
# critical.
#
# Usage:
#   tests/smoke-hotplug.sh
#   tests/smoke-hotplug.sh --name my-hotplug-test

set -u

# Exercise the debug logs the smoke/perf checks assert on.
export SSD_FRAME_DEBUG=${SSD_FRAME_DEBUG:-1}

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
RUN_SHELL=$ROOT/tests/run-test-shell.sh
PROBE=$ROOT/target/debug/ssd-decoration-proxy
CLIENT=$ROOT/tests/clients/test-client
SET_LAYOUT=$HERE/set-monitor-layout.gjs
NAME=${SSD_FRAME_TEST_NAME:-ssd-shell-hotplug-$$}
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

call "$HOOK.Warmup"
call "$HOOK.Key" 65307
sleep 0.4

WINDOW_ID=$(field 'd["windows"][0]["id"]')
BAR=37

echo "== moving the window onto the second monitor =="
MARK=$(wc -l < "$LOG")
call "$HOOK.WindowMove" probe-default 1400 200
sleep 0.7
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the window sits on the second monitor' \
    "$(field 'd["windows"][0]["monitor"]' | grep -qx 1 && echo 1 || echo 0)"
check 'the frame reserves the strip there' \
    "$(tail -n +$((MARK + 1)) "$LOG" | \
       grep -qF "layout $WINDOW_ID always $X,$((Y - BAR))" && echo 1 || echo 0)" \
    "x=$X y=$Y"

echo "== unplugging the monitor under the window =="
MARK=$(wc -l < "$LOG")
gjs -m "$SET_LAYOUT" 0 >/dev/null || die "could not remove the second monitor"
for _ in $(seq 1 50); do
    COUNT=$(field 'len(d["monitors"])' 2>/dev/null || echo 2)
    MONITOR=$(field 'd["windows"][0]["monitor"]' 2>/dev/null || echo 1)
    [ "$COUNT" = 1 ] && [ "$MONITOR" = 0 ] && break
    sleep 0.1
done
check 'one monitor is left' \
    "$([ "$(field 'len(d["monitors"])')" = 1 ] && echo 1 || echo 0)"
check 'the window moves to the remaining monitor' \
    "$([ "$(field 'd["windows"][0]["monitor"]')" = 0 ] && echo 1 || echo 0)"
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the frame follows onto the remaining monitor' \
    "$(tail -n +$((MARK + 1)) "$LOG" | \
       grep -qF "layout $WINDOW_ID always $X,$((Y - BAR))" && echo 1 || echo 0)" \
    "x=$X y=$Y"
check 'the removed monitor raises no Mutter assertion' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -qE 'CRITICAL|assertion' && echo 0 || echo 1)"

echo "== plugging the second monitor back in =="
MARK=$(wc -l < "$LOG")
gjs -m "$SET_LAYOUT" 0,1 >/dev/null || die "could not restore the second monitor"
for _ in $(seq 1 50); do
    COUNT=$(field 'len(d["monitors"])' 2>/dev/null || echo 1)
    MONITOR=$(field 'd["windows"][0]["monitor"]' 2>/dev/null || echo 0)
    [ "$COUNT" = 2 ] && [ "$MONITOR" = 1 ] && break
    sleep 0.1
done
check 'both monitors are back' \
    "$([ "$(field 'len(d["monitors"])')" = 2 ] && echo 1 || echo 0)"
check 'the window returns to the second monitor' \
    "$([ "$(field 'd["windows"][0]["monitor"]')" = 1 ] && echo 1 || echo 0)"
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the frame follows back onto the second monitor' \
    "$(tail -n +$((MARK + 1)) "$LOG" | \
       grep -qF "layout $WINDOW_ID always $X,$((Y - BAR))" && echo 1 || echo 0)" \
    "x=$X y=$Y"
check 'the re-plug raises no Mutter assertion' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -qE 'CRITICAL|assertion' && echo 0 || echo 1)"

echo "== moving the window after the re-plug =="
MARK=$(wc -l < "$LOG")
call "$HOOK.WindowMove" probe-default 200 200
sleep 0.7
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the frame still follows the window' \
    "$(tail -n +$((MARK + 1)) "$LOG" | \
       grep -qF "layout $WINDOW_ID always $X,$((Y - BAR))" && echo 1 || echo 0)" \
    "x=$X y=$Y"
call "$HOOK.CaptureStage" "$STATE/hotplug.png"
call "$HOOK.WindowClose" probe-default
sleep 0.3

echo
echo "== $CHECKS checks, $FAILURES failed =="
echo "   state: $STATE"
[ "$FAILURES" -eq 0 ]
