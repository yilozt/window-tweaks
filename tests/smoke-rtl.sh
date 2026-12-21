#!/bin/bash
# RTL smoke test for the Shell frame backend.
#
# Forces Clutter's text direction to RTL in the private shell (no RTL locale
# needs to be installed), then checks the frame mirrors: the window controls
# move to the left and the title to the right.
#
# Usage:
#   tests/smoke-rtl.sh [--name NAME]

set -u

# Exercise the debug logs the smoke/perf checks assert on.
export SSD_FRAME_DEBUG=${SSD_FRAME_DEBUG:-1}

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
RUN_SHELL=$ROOT/tests/run-test-shell.sh
PROBE=$ROOT/target/debug/ssd-decoration-proxy
CLIENT=$ROOT/tests/clients/test-client
NAME=${SSD_FRAME_TEST_NAME:-ssd-shell-rtl-$$}
EXT_UUID=window-tweaks@yilozt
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
    [ "$ROOT/tests/clients/test-client.c" -nt "$CLIENT" ]; then
    # shellcheck disable=SC2046
    cc -O2 -o "$CLIENT" "$ROOT/tests/clients/test-client.c" \
        $(pkg-config --cflags --libs gtk4) || die "could not build the client"
fi

SSD_FRAME_TEST_HOOK=1 \
SSD_FRAME_TEST_EXTRA_EXTENSION=$EXT_UUID \
SSD_FRAME_TEST_EXTRA_EXTENSION_SRC=$ROOT/extension \
SSD_DECORATION_BIN=$PROBE \
    "$RUN_SHELL" --name "$NAME" --size 1280x800 >/dev/null ||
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
call "$HOOK.SetTextDirection" true
sleep 0.3
check 'the shell accepts an RTL text direction' \
    "$([ "$(field 'd.get("stage_text_direction")')" = rtl ] && echo 1 || echo 0)"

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
for _ in $(seq 1 50); do
    grep -qF '[window-tweaks] direction' "$LOG" && break
    sleep 0.1
done
check 'the frame logs the RTL direction' \
    "$(grep -Eq 'direction [0-9]+ rtl controls-x=[0-9]+' "$LOG" && echo 1 || echo 0)"
# The layout actors only get an allocation after a paint.
call "$HOOK.Warmup"
sleep 0.3
CONTROLS_X=$(field 'next((f.get("controls_x") for f in d["frames"] if f.get("title") == "probe-default"), -1)')
TITLE_X=$(field 'next((f.get("title_x") for f in d["frames"] if f.get("title") == "probe-default"), -1)')
ICON_X=$(field 'next((f.get("icon_x") for f in d["frames"] if f.get("title") == "probe-default"), -1)')
DRAG_X=$(field 'next((f.get("drag_x") for f in d["frames"] if f.get("title") == "probe-default"), -1)')
TITLEBAR_X=$(field 'next((f.get("titlebar_x") for f in d["frames"] if f.get("title") == "probe-default"), -1)')
TITLEBAR_W=$(field 'next((f.get("titlebar_width") for f in d["frames"] if f.get("title") == "probe-default"), 0)')
check 'the window controls sit at the left edge' \
    "$([ "$CONTROLS_X" -ge 0 ] && [ "$DRAG_X" -gt "$CONTROLS_X" ] && \
       [ $((CONTROLS_X - TITLEBAR_X)) -lt $((TITLEBAR_W / 2)) ] &&
       echo 1 || echo 0)" \
    "controls=$CONTROLS_X drag=$DRAG_X titlebar=$TITLEBAR_X width=$TITLEBAR_W"
check 'the title sits right of the controls' \
    "$([ "$TITLE_X" -ge 0 ] && [ "$TITLE_X" -gt "$CONTROLS_X" ] &&
       echo 1 || echo 0)" \
    "title=$TITLE_X controls=$CONTROLS_X"
check 'the application icon sits right of the title' \
    "$([ "$ICON_X" -gt "$TITLE_X" ] && [ "$ICON_X" -ge 0 ] &&
       echo 1 || echo 0)" \
    "icon=$ICON_X title=$TITLE_X"

echo "== compact titlebar in RTL =="
SCHEMA=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
gsettings --schemadir "$SCHEMA" set \
    org.gnome.shell.extensions.window-tweaks chrome-mode border
sleep 0.5
call "$HOOK.Warmup"
BX=$(field 'd["windows"][0]["frame_rect"]["x"]')
BY=$(field 'd["windows"][0]["frame_rect"]["y"]')
BW=$(field 'd["windows"][0]["frame_rect"]["width"]')
COMPACT_STATE=$(field 'next("%s %d %d %d %s %d" % (f.get("titlebar_visible"), f.get("titlebar_x", 0), f.get("titlebar_width", 0), f.get("titlebar_height", 0), f.get("dots_visible"), f.get("dot_count", 0)) for f in d["frames"] if f["title"] == "probe-default")')
read -r CLUSTER_VISIBLE CLUSTER_X CLUSTER_W CLUSTER_H DOTS_VISIBLE DOT_COUNT <<<"$COMPACT_STATE"
COMPACT_CENTER=$(field 'next(("yes" if f.get("dots_visible") and abs((f.get("dots_x", 0) + f.get("dots_width", 0) / 2) - (f["titlebar_x"] + f["titlebar_width"] / 2)) <= 2 else "no") for f in d["frames"] if f["title"] == "probe-default")')
check 'the compact titlebar is always visible at the top in RTL' \
    "$([ "$CLUSTER_VISIBLE" = True ] && [ "$CLUSTER_X" = "$BX" ] &&
       [ "$CLUSTER_W" = "$BW" ] && [ "$CLUSTER_H" = 16 ] &&
       [ "$DOTS_VISIBLE" = True ] && [ "$DOT_COUNT" = 3 ] &&
       [ "$COMPACT_CENTER" = yes ] && echo 1 || echo 0)" \
    "x=$CLUSTER_X width=$CLUSTER_W height=$CLUSTER_H window=$BX,$BW dots=$DOTS_VISIBLE/$DOT_COUNT centred=$COMPACT_CENTER"
call "$HOOK.CaptureStage" "$STATE/rtl-border.png"

echo "== hover capsule in RTL =="
SCHEMA=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
gsettings --schemadir "$SCHEMA" set \
    org.gnome.shell.extensions.window-tweaks chrome-mode capsule
sleep 0.5
CAP_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
CAP_X=$(field 'd["windows"][0]["frame_rect"]["x"] + d["windows"][0]["frame_rect"]["width"] // 2')
call "$HOOK.Warmup"
call "$HOOK.PointerMove" "$CAP_X" "$((CAP_Y + 3))"
sleep 0.4
CAPSULE_SPLIT=$(field 'next(("yes" if f.get("title_pill") and f.get("controls_pill") and f["title_pill"]["visible"] and f["controls_pill"]["visible"] and f["controls_pill"]["x"] + f["controls_pill"]["width"] <= f["title_pill"]["x"] and 8 <= f["controls_pill"]["x"] - d["windows"][0]["frame_rect"]["x"] <= 12 and 8 <= (d["windows"][0]["frame_rect"]["x"] + d["windows"][0]["frame_rect"]["width"]) - (f["title_pill"]["x"] + f["title_pill"]["width"]) <= 12 and f.get("title_x", -1) <= f.get("icon_x", -1) and f.get("title_x", -1) >= f["title_pill"]["x"] and f.get("icon_x", -1) + f.get("icon_width", 0) <= f["title_pill"]["x"] + f["title_pill"]["width"] and f.get("app") and f["app"]["visible"] and f["app"]["y"] > f.get("title_y", 0) and len(f.get("button_rects", [])) > 0 and all(b["x"] >= f["controls_pill"]["x"] and b["x"] + b["width"] <= f["controls_pill"]["x"] + f["controls_pill"]["width"] for b in f.get("button_rects", [])) else "no") for f in d["frames"] if f["title"] == "probe-default")')
check 'the split capsule mirrors controls left and title right against the sides' \
    "$([ "$CAPSULE_SPLIT" = yes ] && echo 1 || echo 0)" \
    "split=$CAPSULE_SPLIT"
call "$HOOK.CaptureStage" "$STATE/rtl-capsule.png"
call "$HOOK.WindowClose" probe-default
sleep 0.3
call "$HOOK.SetTextDirection" false

echo
echo "== $CHECKS checks, $FAILURES failed =="
echo "   state: $STATE"
[ "$FAILURES" -eq 0 ]
