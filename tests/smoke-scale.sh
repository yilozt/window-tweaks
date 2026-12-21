#!/bin/bash
# Fractional-scale smoke test for the Shell frame backend.
#
# Applies a fractional scale to the headless shell's virtual monitor, moves a
# decorated window onto it, then changes the scale under the window, and
# checks that the titlebar and the reserved strip are scaled by the monitor
# scale (a 37 logical-px bar becomes round(37 * scale) stage pixels).
#
# Usage:
#   tests/smoke-scale.sh
#   tests/smoke-scale.sh --name my-scale-test

set -u

# Exercise the debug logs the smoke/perf checks assert on.
export SSD_FRAME_DEBUG=${SSD_FRAME_DEBUG:-1}

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
RUN_SHELL=$ROOT/tests/run-test-shell.sh
PROBE=$ROOT/target/debug/ssd-decoration-proxy
CLIENT=$ROOT/tests/clients/test-client
SET_SCALE=$HERE/set-monitor-scale.gjs
NAME=${SSD_FRAME_TEST_NAME:-ssd-shell-scale-$$}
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

echo "== starting the private shell =="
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
SCALES=$(gjs -m "$SET_SCALE" 1,1.25 2>/dev/null | tail -n 1)
[ -n "$SCALES" ] || die "could not apply fractional scales"
SCALE2=${SCALES#*,}
sleep 0.6

MONITORS=$(field 'len(d["monitors"])')
SECOND_WIDTH=$(field 'd["monitors"][1]["width"]')
check 'both monitors are present' \
    "$([ "$MONITORS" = 2 ] && echo 1 || echo 0)" "monitors=$MONITORS"
check 'the second monitor uses a fractional scale' \
    "$([ "$SECOND_WIDTH" -lt 1280 ] && echo 1 || echo 0)" \
    "scales=$SCALES width=$SECOND_WIDTH"

SCHEMA=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
gsettings --schemadir "$SCHEMA" set \
    org.gnome.shell.extensions.window-tweaks auto-colors true
export SSD_DECORATION_TEST_SINGLE=1
export SSD_DECORATION_TEST_STAY=1
export SSD_DECORATION_TEST_SIDEBAR=1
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

for _ in $(seq 1 50); do
    grep -qF '[window-tweaks] decorate' "$LOG" && break
    sleep 0.1
done
check 'the unscaled monitor keeps the 37 px bar' \
    "$(grep -qF '[window-tweaks] decorate' "$LOG" && grep -qF 'scale=1 bar=37' "$LOG" && echo 1 || echo 0)"

echo "== moving to the scaled monitor =="
MARK=$(wc -l < "$LOG")
call "$HOOK.WindowMove" probe-default 1400 200
sleep 0.7
BAR=$(sed -n 's/.*scale [0-9]* [0-9.]* -> [0-9.]* bar=\([0-9]*\).*/\1/p' "$LOG" | tail -n 1)
EXPECTED=$(python3 -c "print(round(37 * $SCALE2))")
check 'the bar follows the new monitor scale' \
    "$([ "$BAR" = "$EXPECTED" ] && echo 1 || echo 0)" \
    "bar=${BAR:-none} expected=$EXPECTED"
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the reserved strip moves with the bar' \
    "$([ "$NEW_Y" -ge $((200 + EXPECTED - 37 - 2)) ] && \
       [ "$NEW_Y" -le $((200 + EXPECTED - 37 + 2)) ] && echo 1 || echo 0)" \
    "y=$NEW_Y"
for _ in $(seq 1 30); do
    grep -q 'colours .* strip=12 partition=left' "$LOG" && break
    sleep 0.1
done
check 'the sidebar partition is sampled at the fractional scale' \
    "$(grep -q 'colours .* strip=12 partition=left' "$LOG" && echo 1 || echo 0)"
RADII=$(field '" ".join(str(x) for x in d["windows"][0].get("content_radii", []))')
# No gtk.css here, so the default window radius applies (15 px, like the
# installed libadwaita window.csd). Radii are actor pixels, so the monitor
# scale does not change them; the shader only uses the resource scale for
# its antialiasing.
EXPECTED_RADII="0 0 15 15"
check 'the content corner radii stay logical under a fractional scale' \
    "$([ "$RADII" = "$EXPECTED_RADII" ] && echo 1 || echo 0)" \
    "radii=${RADII:-none} expected=$EXPECTED_RADII"
check 'the scaled scale change is logged' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'scale .* -> 1.25 bar=' && echo 1 || echo 0)"
call "$HOOK.Warmup"
call "$HOOK.Key" 65307
sleep 0.3
call "$HOOK.CaptureStage" "$STATE/scale.png"

echo "== changing the scale on the same monitor =="
MARK=$(wc -l < "$LOG")
# 1.6 is not an advertised scale; the helper picks the closest supported one
# (1.6667), so this is a real change from 1.25.
SCALES=$(gjs -m "$SET_SCALE" 1,1.6 2>/dev/null | tail -n 1)
[ -n "$SCALES" ] || die "could not apply the second fractional scale"
SCALE3=${SCALES#*,}
sleep 0.8
BAR=$(sed -n 's/.*scale [0-9]* [0-9.]* -> [0-9.]* bar=\([0-9]*\).*/\1/p' "$LOG" | tail -n 1)
EXPECTED3=$(python3 -c "print(round(37 * $SCALE3))")
check 'the bar follows a live scale change' \
    "$([ "$BAR" = "$EXPECTED3" ] && echo 1 || echo 0)" \
    "bar=${BAR:-none} expected=$EXPECTED3 scale=$SCALE3"
# A smaller logical work area makes Mutter constrain the window, so check the
# invariant (the client sits exactly one scaled bar below the frame) instead
# of the absolute position it had before the scale change.
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
TOP=$(sed -n 's/.*layout [0-9]* always [0-9-]*,\([0-9-]*\) [0-9]*x[0-9]*/\1/p' \
    "$LOG" | tail -n 1)
check 'the reserved strip follows the live scale change' \
    "$([ -n "$TOP" ] && [ $((NEW_Y - TOP)) = "$EXPECTED3" ] &&
       echo 1 || echo 0)" "y=$NEW_Y top=${TOP:-none} bar=$EXPECTED3"
check 'the live scale change is logged' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q "scale .* -> $SCALE3 bar=" && echo 1 || echo 0)"
RADII=$(field '" ".join(str(x) for x in d["windows"][0].get("content_radii", []))')
EXPECTED_RADII="0 0 15 15"
check 'the content radii stay logical after a live scale change' \
    "$([ "$RADII" = "$EXPECTED_RADII" ] && echo 1 || echo 0)" \
    "radii=${RADII:-none} expected=$EXPECTED_RADII"

echo "== compact titlebar under the fractional scale =="
SCHEMA=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
MARK=$(wc -l < "$LOG")
gsettings --schemadir "$SCHEMA" set \
    org.gnome.shell.extensions.window-tweaks chrome-mode border
for _ in $(seq 1 50); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q 'chrome .* border' && break
    sleep 0.1
done
sleep 0.3
WIN_WIDTH=$(field 'd["windows"][0]["frame_rect"]["width"]')
WIN_HEIGHT=$(field 'd["windows"][0]["frame_rect"]["height"]')
FRAME_WIDTH=$(field 'next((f.get("width", 0) for f in d["frames"] if f.get("title") == "probe-default"), 0)')
FRAME_HEIGHT=$(field 'next((f.get("height", 0) for f in d["frames"] if f.get("title") == "probe-default"), 0)')
COMPACT=$(python3 -c "print(round(16 * $SCALE3))")
check 'the compact frame follows the client width and adds the scaled strip' \
    "$([ "$FRAME_WIDTH" = "$WIN_WIDTH" ] &&
        [ "$FRAME_HEIGHT" = $((WIN_HEIGHT + COMPACT)) ] && echo 1 || echo 0)" \
    "frame=$FRAME_WIDTH,$FRAME_HEIGHT window=$WIN_WIDTH,$WIN_HEIGHT bar=$COMPACT"
TITLE_H=$(field 'next((f.get("titlebar_height", 0) for f in d.get("frames", []) if f.get("title") == "probe-default"), 0)')
TITLE_VIS=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'the compact titlebar is always visible at the scaled height' \
    "$([ "$TITLE_H" = "$COMPACT" ] && [ "$TITLE_VIS" = True ] &&
        echo 1 || echo 0)" \
    "height=$TITLE_H expected=$COMPACT visible=$TITLE_VIS"
DOTS=$(field 'next(("yes" if f.get("dots_visible") and f.get("dot_count") == 3 and f.get("titlebar_width") == d["windows"][0]["frame_rect"]["width"] else "no") for f in d["frames"] if f.get("title") == "probe-default")')
check 'the compact titlebar spans the window and shows three dots' \
    "$([ "$DOTS" = yes ] && echo 1 || echo 0)" "dots=$DOTS"
RADII=$(field '" ".join(str(x) for x in d["windows"][0].get("content_radii", []))')
EXPECTED_RADII="0 0 15 15"
check 'the compact content radii stay logical under the fractional scale' \
    "$([ "$RADII" = "$EXPECTED_RADII" ] && echo 1 || echo 0)" \
    "radii=${RADII:-none} expected=$EXPECTED_RADII"
gsettings --schemadir "$SCHEMA" set \
    org.gnome.shell.extensions.window-tweaks chrome-mode always
sleep 0.4

echo "== moving back to the unscaled monitor =="
MARK=$(wc -l < "$LOG")
call "$HOOK.WindowMove" probe-default 200 200
sleep 0.7
check 'the bar returns to 37 px' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'scale .* -> 1 bar=37' && echo 1 || echo 0)"

echo "== dragging across the scale boundary =="
DX=$(field 'd["windows"][0]["frame_rect"]["x"]')
DY=$(field 'd["windows"][0]["frame_rect"]["y"]')
DW=$(field 'd["windows"][0]["frame_rect"]["width"]')
# The titlebar sits one bar above the client; grab it 18 px below its top.
call "$HOOK.PointerMove" "$((DX + DW / 2))" "$((DY - 37 + 18))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" 1400 300
sleep 0.3
# A second motion after the monitor scale changed: the frame must have moved
# its drag baseline with the taller strip, or the bar jumps under the pointer.
# Stay above the drag clamp so the check measures the grab point, not the
# screen edge.
call "$HOOK.PointerMove" 1450 280
sleep 0.3
call "$HOOK.PointerButton" 1 false
sleep 0.5
DRAG_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
# The drag crosses onto the monitor whose scale was just raised to the
# closest supported value above 1.6.
EXPECTED_DRAG_Y=$((280 - 18 + $(python3 -c "print(round(37 * $SCALE3))")))
check 'the dragged bar keeps its grab point across the scale change' \
    "$([ "$DRAG_Y" = "$EXPECTED_DRAG_Y" ] && echo 1 || echo 0)" \
    "y=$DRAG_Y expected=$EXPECTED_DRAG_Y"
call "$HOOK.WindowClose" probe-default
sleep 0.3

echo
echo "== $CHECKS checks, $FAILURES failed =="
echo "   state: $STATE"
[ "$FAILURES" -eq 0 ]
