#!/bin/bash
# Fractional-scale smoke test for the Shell frame backend.
#
# Applies a fractional scale to the headless shell's virtual monitor, moves a
# decorated window onto it, then changes the scale under the window, and
# checks that the logical titlebar height and reserved strip remain stable
# across monitor scale changes. Also checks the compact titlebar and dragging
# across a scale boundary.
#
# Preconditions: GTK4/GJS test client runtime, ssd-decoration-proxy build,
# private headless Shell with two monitors and the extra test extension.
#
# Usage:
#   tests/smoke-scale.sh
#   tests/smoke-scale.sh --name my-scale-test
#
# Environment:
#   SSD_FRAME_TEST_NAME, SSD_FRAME_TEST_STATE, SSD_DECORATION_BIN,
#   SSD_FRAME_TEST_CLIENT, CARGO, TMPDIR
# Artifacts: $STATE/{shell.log,probe.log,env.sh,scale.png}
# Exit status: 0 all checks pass, 1 check failed, 2 bad usage.

set -u

# Exercise the debug logs the smoke/perf checks assert on.
export SSD_FRAME_DEBUG=${SSD_FRAME_DEBUG:-1}

# shellcheck source=tests/lib/harness.sh
. "$(cd "$(dirname "$0")" && pwd)/lib/harness.sh"
# shellcheck source=tests/lib/process.sh
. "$LIB_DIR/process.sh"
# shellcheck source=tests/lib/hook.sh
. "$LIB_DIR/hook.sh"
# shellcheck source=tests/lib/shell-fixture.sh
. "$LIB_DIR/shell-fixture.sh"

fixture_init ssd-shell-scale

while [ $# -gt 0 ]; do
    case "$1" in
        --name)
            [ "$#" -ge 2 ] && [ -n "$2" ] || die "--name needs a value"
            NAME=$2
            shift 2
            ;;
        --name=*)
            NAME=${1#*=}
            shift
            ;;
        -h|--help) echo "usage: $0 [--name NAME]"; exit 0 ;;
        *) die "unknown option: $1" ;;
    esac
done
PRIMARY_NAME=$NAME
fixture_use_name "$NAME"

SET_SCALE=$HERE/set-monitor-scale.gjs

echo "== building =="
fixture_build

echo "== starting the private shell =="
fixture_start_shell --name "$NAME" --state "$STATE" --size "$SIZE" \
    --monitors "$SIZE" --hook --fractional-scaling \
    --extension "$EXT_UUID" \
    --extension-src "$ROOT/extension" --proxy-bin "$PROBE"
fixture_wait_extension "$LOG" window-tweaks
fixture_source_env "$STATE"

SCHEMA=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
gsettings --schemadir "$SCHEMA" set \
    org.gnome.shell.extensions.window-tweaks titlebar-height 37

SCALES=$(gjs -m "$SET_SCALE" 1,1.25 2>/dev/null | tail -n 1)
[ -n "$SCALES" ] || die "could not apply fractional scales"
SCALE2=${SCALES#*,}

wait_scale_width() {
    local width
    width=$(field 'd["monitors"][1]["width"]' 2>/dev/null || echo 1280)
    [ "${width:-1280}" -lt 1280 ]
}
wait_until 5 'second monitor uses a fractional scale' wait_scale_width || true

MONITORS=$(field 'len(d["monitors"])')
SECOND_WIDTH=$(field 'd["monitors"][1]["width"]')
check 'both monitors are present' \
    "$([ "$MONITORS" = 2 ] && echo 1 || echo 0)" "monitors=$MONITORS"
check 'the second monitor uses a fractional scale' \
    "$([ "$SECOND_WIDTH" -lt 1280 ] && echo 1 || echo 0)" \
    "scales=$SCALES width=$SECOND_WIDTH"

gsettings --schemadir "$SCHEMA" set \
    org.gnome.shell.extensions.window-tweaks auto-colors true
export SSD_DECORATION_TEST_SINGLE=1
export SSD_DECORATION_TEST_STAY=1
export SSD_DECORATION_TEST_SIDEBAR=1
spawn_group env WAYLAND_DISPLAY="$PROXY_DISPLAY" "$CLIENT" \
    >"$STATE/probe.log" 2>&1

WINDOWS=0
wait_field WINDOWS 10 'len(d["windows"])' 1 || true
WINDOWS=${WINDOWS:-0}
check 'the client window appeared' "$([ "$WINDOWS" = 1 ] && echo 1 || echo 0)"

wait_log_contains "$LOG" '\[window-tweaks\] decorate' 5 || true
check 'the unscaled monitor keeps the 37 px bar' \
    "$(grep -qF '[window-tweaks] decorate' "$LOG" &&
        grep -qF 'scale=1 bar=37' "$LOG" && echo 1 || echo 0)"

echo "== moving to the scaled monitor =="
MARK=$(wc -l < "$LOG")
call "$HOOK.WindowMove" probe-default 1400 200
wait_log_since "$LOG" "$MARK" "scale .* -> $SCALE2 bar=37" 5 || true
BAR=$(sed -n 's/.*scale [0-9]* [0-9.]* -> [0-9.]* bar=\([0-9]*\).*/\1/p' "$LOG" | tail -n 1)
check 'the logical bar height stays 37 px on the scaled monitor' \
    "$([ "$BAR" = 37 ] && echo 1 || echo 0)" "bar=${BAR:-none}"
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
TOP=$(sed -n 's/.*layout [0-9]* always [0-9-]*,\([0-9-]*\) [0-9]*x[0-9]*/\1/p' \
    "$LOG" | tail -n 1)
check 'the reserved strip moves with the bar' \
    "$([ -n "$TOP" ] && [ $((NEW_Y - TOP)) = 37 ] &&
       echo 1 || echo 0)" "y=$NEW_Y top=${TOP:-none} bar=37"
# Only a sample taken after the move to the scaled monitor proves the scale;
# an earlier partition sample from the unscaled monitor must not satisfy this.
PARTITION_OK=0
for token in 1 2 3; do
    gsettings --schemadir "$SCHEMA" set \
        org.gnome.shell.extensions.window-tweaks resample-colors "$token"
    if wait_log_since "$LOG" "$MARK" \
        'colours .* partition=left' 10; then
        PARTITION_OK=1
        break
    fi
done
check 'the sidebar partition is sampled at the fractional scale' \
    "$PARTITION_OK" "mark=$MARK"
RADII=$(field '" ".join(str(x) for x in d["windows"][0].get("content_radii", []))')
# No gtk.css here, so the installed libadwaita window radius applies. Radii
# are logical actor pixels and do not change with the monitor scale.
EXPECTED_RADII="0 0 $ADW_DEFAULT_RADIUS $ADW_DEFAULT_RADIUS"
check 'the content corner radii stay logical under a fractional scale' \
    "$([ "$RADII" = "$EXPECTED_RADII" ] && echo 1 || echo 0)" \
    "radii=${RADII:-none} expected=$EXPECTED_RADII"
check 'the scaled scale change is logged' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q "scale .* -> $SCALE2 bar=37" && echo 1 || echo 0)"
call "$HOOK.Warmup"
call "$HOOK.Key" 65307
sleep 0.3
call "$HOOK.CaptureStage" "$STATE/scale.png"

echo "== changing the scale on the same monitor =="
MARK=$(wc -l < "$LOG")
# 1.6 is not necessarily advertised for this mode; the helper selects the
# nearest fractional value Mutter reports, so use its returned scale below.
SCALES=$(gjs -m "$SET_SCALE" 1,1.6 2>/dev/null | tail -n 1)
[ -n "$SCALES" ] || die "could not apply the second fractional scale"
SCALE3=${SCALES#*,}
wait_log_since "$LOG" "$MARK" "scale .* -> $SCALE3 bar=37" 5 || true
BAR=$(sed -n 's/.*scale [0-9]* [0-9.]* -> [0-9.]* bar=\([0-9]*\).*/\1/p' "$LOG" | tail -n 1)
EXPECTED3=37
check 'the logical bar height stays 37 px after a live scale change' \
    "$([ "$BAR" = "$EXPECTED3" ] && echo 1 || echo 0)" \
    "bar=${BAR:-none} scale=$SCALE3"
# A smaller logical work area makes Mutter constrain the window, so check the
# invariant (the client sits exactly one logical bar below the frame) instead
# of the absolute position it had before the scale change.
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
TOP=$(sed -n 's/.*layout [0-9]* always [0-9-]*,\([0-9-]*\) [0-9]*x[0-9]*/\1/p' \
    "$LOG" | tail -n 1)
check 'the reserved strip follows the live scale change' \
    "$([ -n "$TOP" ] && [ $((NEW_Y - TOP)) = "$EXPECTED3" ] &&
       echo 1 || echo 0)" "y=$NEW_Y top=${TOP:-none} bar=$EXPECTED3"
check 'the live scale change is logged' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q "scale .* -> $SCALE3 bar=37" && echo 1 || echo 0)"
RADII=$(field '" ".join(str(x) for x in d["windows"][0].get("content_radii", []))')
EXPECTED_RADII="0 0 $ADW_DEFAULT_RADIUS $ADW_DEFAULT_RADIUS"
check 'the content radii stay logical after a live scale change' \
    "$([ "$RADII" = "$EXPECTED_RADII" ] && echo 1 || echo 0)" \
    "radii=${RADII:-none} expected=$EXPECTED_RADII"

echo "== compact titlebar under the fractional scale =="
SCHEMA=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
MARK=$(wc -l < "$LOG")
gsettings --schemadir "$SCHEMA" set \
    org.gnome.shell.extensions.window-tweaks chrome-mode border
wait_log_since "$LOG" "$MARK" 'chrome .* border' 5 || true
sleep 0.2
WIN_WIDTH=$(field 'd["windows"][0]["frame_rect"]["width"]')
WIN_HEIGHT=$(field 'd["windows"][0]["frame_rect"]["height"]')
FRAME_WIDTH=$(field 'next((f.get("width", 0) for f in d["frames"] if f.get("title") == "probe-default"), 0)')
FRAME_HEIGHT=$(field 'next((f.get("height", 0) for f in d["frames"] if f.get("title") == "probe-default"), 0)')
COMPACT=16
check 'the compact frame follows the client width and adds the logical strip' \
    "$([ "$FRAME_WIDTH" = "$WIN_WIDTH" ] &&
        [ "$FRAME_HEIGHT" = $((WIN_HEIGHT + COMPACT)) ] && echo 1 || echo 0)" \
    "frame=$FRAME_WIDTH,$FRAME_HEIGHT window=$WIN_WIDTH,$WIN_HEIGHT bar=$COMPACT"
TITLE_H=$(field 'next((f.get("titlebar_height", 0) for f in d.get("frames", []) if f.get("title") == "probe-default"), 0)')
TITLE_VIS=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'the compact titlebar is always visible at its logical height' \
    "$([ "$TITLE_H" = "$COMPACT" ] && [ "$TITLE_VIS" = True ] &&
        echo 1 || echo 0)" \
    "height=$TITLE_H expected=$COMPACT visible=$TITLE_VIS"
DOTS=$(field 'next(("yes" if f.get("dots_visible") and f.get("dot_count") == 3 and f.get("titlebar_width") == d["windows"][0]["frame_rect"]["width"] else "no") for f in d["frames"] if f.get("title") == "probe-default")')
check 'the compact titlebar spans the window and shows three dots' \
    "$([ "$DOTS" = yes ] && echo 1 || echo 0)" "dots=$DOTS"
RADII=$(field '" ".join(str(x) for x in d["windows"][0].get("content_radii", []))')
EXPECTED_RADII="0 0 $ADW_DEFAULT_RADIUS $ADW_DEFAULT_RADIUS"
check 'the compact content radii stay logical under the fractional scale' \
    "$([ "$RADII" = "$EXPECTED_RADII" ] && echo 1 || echo 0)" \
    "radii=${RADII:-none} expected=$EXPECTED_RADII"
gsettings --schemadir "$SCHEMA" set \
    org.gnome.shell.extensions.window-tweaks chrome-mode always
sleep 0.4

echo "== moving back to the unscaled monitor =="
MARK=$(wc -l < "$LOG")
call "$HOOK.WindowMove" probe-default 200 200
wait_log_since "$LOG" "$MARK" 'scale .* -> 1 bar=37' 5 || true
check 'the bar returns to 37 px' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'scale .* -> 1 bar=37' && echo 1 || echo 0)"
wait_field RETURN_X 5 'd["windows"][0]["frame_rect"]["x"]' 200 || true
wait_field RETURN_Y 5 'd["windows"][0]["frame_rect"]["y"]' 200 || true
sleep 0.3

echo "== dragging across the scale boundary =="
DX=$(field 'd["windows"][0]["frame_rect"]["x"]')
DY=$(field 'd["windows"][0]["frame_rect"]["y"]')
DW=$(field 'd["windows"][0]["frame_rect"]["width"]')
TARGET_X=$(field 'd["monitors"][1]["x"] + d["monitors"][1]["width"] // 2')
# Drag from the centre of the titlebar, then across the scale boundary.
# Step manually via PointerMove/Button so the sequence does not depend on the
# hook's async DragWindow behaviour.
START_X=$((DX + DW / 2))
START_Y=$((DY - 18))
START_WINDOW_X=$DX
START_WINDOW_Y=$DY
call "$HOOK.Warmup"
call "$HOOK.PointerMove" "$START_X" "$START_Y"
sleep 0.2
call "$HOOK.PointerMove" "$START_X" "$START_Y"
sleep 0.1
START_POINTER_X=$(field 'd["pointer"]["x"]')
START_POINTER_Y=$(field 'd["pointer"]["y"]')
call "$HOOK.PointerButton" 1 true
sleep 0.4
TOTAL_X=$((TARGET_X - START_X))
TOTAL_Y=$((280 - START_Y))
STEPS=20
i=1
while [ "$i" -le "$STEPS" ]; do
    call "$HOOK.PointerMove" \
        "$((START_X + TOTAL_X * i / STEPS))" \
        "$((START_Y + TOTAL_Y * i / STEPS))"
    sleep 0.05
    i=$((i + 1))
done
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.4
DRAG_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
POINTER_X=$(field 'd["pointer"]["x"]')
POINTER_Y=$(field 'd["pointer"]["y"]')
DRAG_MONITOR=$(field 'd["windows"][0]["monitor"]')
POINTER_MONITOR=$(field 'next((i for i, m in enumerate(d["monitors"]) if m["x"] <= d["pointer"]["x"] < m["x"] + m["width"] and m["y"] <= d["pointer"]["y"] < m["y"] + m["height"]), -1)')
# Compare against the actual Clutter pointer coordinate; Mutter can transform
# injected pointer coordinates on a fractionally scaled monitor. A reserved
# titlebar drag keeps the grabbed point on the bar, so the client top keeps
# the original titlebar offset from the pointer instead of warping it down.
EXPECTED_DRAG_Y=$((POINTER_Y - (START_POINTER_Y - START_WINDOW_Y)))
check 'the drag begins on the titlebar' \
    "$([ "$START_POINTER_X" -ge "$START_WINDOW_X" ] &&
       [ "$START_POINTER_X" -lt $((START_WINDOW_X + DW)) ] &&
       [ "$START_POINTER_Y" -ge $((START_WINDOW_Y - 37)) ] &&
       [ "$START_POINTER_Y" -lt "$START_WINDOW_Y" ] &&
       echo 1 || echo 0)" \
    "window=$START_WINDOW_X,$START_WINDOW_Y+$DW pointer=$START_POINTER_X,$START_POINTER_Y"
check 'the drag crosses onto the scaled monitor' \
    "$([ "$DRAG_MONITOR" = 1 ] && [ "$POINTER_MONITOR" = 1 ] &&
       echo 1 || echo 0)" \
    "window-monitor=$DRAG_MONITOR pointer-monitor=$POINTER_MONITOR pointer=$POINTER_X,$POINTER_Y"
check 'the dragged window follows the pointer across the scale change' \
    "$([ "$DRAG_Y" = "$EXPECTED_DRAG_Y" ] && echo 1 || echo 0)" \
    "y=$DRAG_Y pointer=$POINTER_Y expected=$EXPECTED_DRAG_Y"

echo "== overlapping SSD windows on the fractional monitor =="
# The back window keeps its own cached rim strips and direct rectangle while
# another SSD window covers part of it. A full-window scratch buffer shared
# between effects let the front window's paint replace the back content.
call "$HOOK.WindowMove" probe-default 1400 120
sleep 0.5
spawn_group env -u SSD_DECORATION_TEST_SIDEBAR \
    WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    SSD_DECORATION_TEST_PHOTO=1 SSD_DECORATION_TEST_NAME=probe-overlap \
    "$CLIENT" >"$STATE/overlap.log" 2>&1
OVERLAP_PID=$SPAWNED_PID
wait_field OVERLAP_FRAME 10 \
    "sum(1 for f in d.get('frames', []) if f.get('title') == 'probe-overlap')" \
    1 || true
call "$HOOK.WindowMove" probe-overlap 1500 150
sleep 0.6
call "$HOOK.Focus" probe-overlap
sleep 0.5
call "$HOOK.CaptureStage" "$STATE/overlap.png"
read -r BACK_X BACK_Y BACK_H <<<"$(info | python3 -c '
import json, sys
d = json.load(sys.stdin)
r = next(w["frame_rect"] for w in d["windows"]
         if w["title"] == "probe-default")
print(r["x"], r["y"], r["height"])
')"
MON0_W=$(field 'd["monitors"][0]["width"]')
MON2_X=$(field 'd["monitors"][1]["x"]')
read -r OVERLAP_X OVERLAP_Y <<<"$(python3 - "$MON0_W" "$MON2_X" \
    "$SCALE3" "$BACK_X" "$BACK_Y" "$BACK_H" <<'PY_OVERLAP'
import sys
mon0_w, mon2_x, scale, back_x, back_y, back_h = map(float, sys.argv[1:])
# The full-stage screenshot uses the fractional monitor scale in stage
# pixels; the back window's exposed left sidebar is 22% of its 540 px content.
x = (mon0_w + back_x + 30 - mon2_x) * scale
y = (back_y + back_h / 2) * scale
print(round(x), round(y))
PY_OVERLAP
)"
check 'the back SSD window keeps its own content under another window' \
    "$(shot_check pixel "$STATE/overlap.png" "$OVERLAP_X" "$OVERLAP_Y" \
        29 35 41 6 && echo 1 || echo 0)" \
    "pixel=$OVERLAP_X,$OVERLAP_Y"
call "$HOOK.WindowClose" probe-overlap
stop_spawned "$OVERLAP_PID"
OVERLAP_PID=
call "$HOOK.WindowClose" probe-default
sleep 0.3

finish_checks "$STATE"
