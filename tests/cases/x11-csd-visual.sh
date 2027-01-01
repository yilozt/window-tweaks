#!/bin/bash
# X11 CSD visual regression case: an undecorated X11 window with a client
# shadow margin (_GTK_FRAME_EXTENTS) goes through the CSD rounder's XShape
# path: no Meta.WindowActor ClutterEffect, a cross ShapeBounding mask,
# cross-shaped XShape preserves straight edges while proxy-rendered corners cover
# chrome shadow/outline outside the rounded frame edge.
#
# Preconditions: GNOME Shell 46-51, ssd-decoration-proxy build with EGL/GLES
# and Xlib development files for tests/build-x11-probe.sh.
# Run directly with: SSD_FRAME_TEST_NAME=... tests/cases/x11-csd-visual.sh
# or through tests/smoke-test.sh --case x11-csd-visual.
# Artifacts: $STATE/{shell.log,x11-*.log,env.sh,x11-csd-visual.png}
# Exit status: 0 all checks pass, 1 a check failed, 2 bad usage/setup.

set -u

# Exercise the debug logs the smoke/perf checks assert on.
export SSD_FRAME_DEBUG=${SSD_FRAME_DEBUG:-1}

# shellcheck source=tests/lib/harness.sh
. "$(cd "$(dirname "$0")" && pwd)/../lib/harness.sh"
# shellcheck source=tests/lib/process.sh
. "$LIB_DIR/process.sh"
# shellcheck source=tests/lib/hook.sh
. "$LIB_DIR/hook.sh"
# shellcheck source=tests/lib/shell-fixture.sh
. "$LIB_DIR/shell-fixture.sh"

fixture_init ssd-x11-csd-visual
fixture_build_x11_probe
fixture_build_proxy
fixture_prepare_theme_shell

probe_state() {
    local log=$1 pid=$2 mark line
    mark=$(wc -l < "$log")
    kill -USR2 "$pid"
    wait_log_since "$log" "$mark" '^x11-probe state ' 3 || true
    line=$(tail -n +$((mark + 1)) "$log" |
        grep '^x11-probe state ' | tail -n 1)
    printf '%s\n' "$line"
}

probe_value() {
    printf '%s\n' "$1" | awk -v key="$2" '{
        prefix = key "="
        for (i = 1; i <= NF; i++) {
            if (index($i, prefix) == 1) {
                print substr($i, length(prefix) + 1)
                exit
            }
        }
    }'
}

probe_value_is() {
    local log=$1 pid=$2 key=$3 expected=$4 state value
    state=$(probe_state "$log" "$pid")
    value=$(probe_value "$state" "$key" || true)
    printf '%s=%s\n' "$key" "${value:-none}"
    [ "$value" = "$expected" ]
}

region_bbox() {
    printf '%s\n' "$1" | awk -F'[:;]' '{
        min_x = 1e9; min_y = 1e9; max_x = -1; max_y = -1
        for (i = 2; i <= NF; i++) {
            split($i, rect, ",")
            if (rect[3] <= 0 || rect[4] <= 0)
                continue
            if (rect[1] < min_x) min_x = rect[1]
            if (rect[2] < min_y) min_y = rect[2]
            if (rect[1] + rect[3] > max_x) max_x = rect[1] + rect[3]
            if (rect[2] + rect[4] > max_y) max_y = rect[2] + rect[4]
        }
        if (max_x < 0)
            print "0 0 0 0"
        else
            printf "%d %d %d %d\n", min_x, min_y, max_x, max_y
    }'
}

shape_region_has_point() {
    printf '%s\n' "$1" | awk -F'[:;]' -v px="$2" -v py="$3" '{
        found = 0
        for (i = 2; i <= NF; i++) {
            split($i, rect, ",")
            if (px >= rect[1] && px < rect[1] + rect[3] &&
                py >= rect[2] && py < rect[2] + rect[4])
                found = 1
        }
        if (found)
            exit 0
        exit 1
    }'
}

csd_corner_input_clipped() {
    local state region bound left top right bottom mid_x mid_y
    state=$(probe_state "$PROBE_LOG" "$CSD_PID")
    region=$(probe_value "$state" shape_region || true)
    bound=$(probe_value "$state" bounding_region || true)
    [ -n "$region" ] && [ -n "$bound" ] || return 1
    read -r left top right bottom <<<"$(region_bbox "$bound")"
    [ "$right" -gt "$left" ] && [ "$bottom" -gt "$top" ] || return 1
    mid_x=$((left + (right - left) / 2))
    mid_y=$((top + (bottom - top) / 2))
    shape_region_has_point "$region" "$mid_x" "$mid_y" &&
        shape_region_has_point "$region" "$mid_x" "$top" &&
        shape_region_has_point "$region" "$mid_x" "$((bottom - 1))" &&
        ! shape_region_has_point "$region" "$((left + 4))" "$((top + 4))" &&
        ! shape_region_has_point "$region" "$((right - 5))" "$((top + 4))" &&
        ! shape_region_has_point "$region" "$((left + 4))" "$((bottom - 5))" &&
        ! shape_region_has_point "$region" "$((right - 5))" "$((bottom - 5))"
}

# The 26 px corner radius cuts out the whole corner square from ShapeBounding.
# The EGL patch must restore client pixels inside the curve and leave pixels
# outside the curve transparent.
SCHEMA_DIR=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
GSETTINGS=(gsettings --schemadir "$SCHEMA_DIR")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks corner-radius 26
sleep 0.2

# Xwayland is opened lazily by Mutter; spend its first connection on a
# throwaway window so the test probe is managed with a normal configure pass.
WARMUP_LOG=$STATE/x11-warmup.log
spawn_group "$X11_PROBE" --title x11-csd-visual-warmup \
    --geometry 120x90+0+0 --undecorated >"$WARMUP_LOG" 2>&1
WARMUP_PID=$SPAWNED_PID
wait_log_contains "$WARMUP_LOG" '^x11-probe ready xid=' 5 || true
wait_field WARMUP_WINDOW 5 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-csd-visual-warmup")' 1 || true
stop_spawned "$WARMUP_PID"
wait "$WARMUP_PID" 2>/dev/null || true
sleep 0.3

TITLE=x11-csd-visual-probe
PROBE_LOG=$STATE/x11-csd-visual-probe.log
ORIG_BOUND='1:0,0,100,80'
ORIG_BOUND_BACKUP='0x57544253,0x1,0x1,0x1,0x0,0x0,0x64,0x50'
spawn_group "$X11_PROBE" --title "$TITLE" \
    --class org.example.X11CsdVisual --instance x11-csd-visual \
    --geometry 420x300+160+180 --undecorated --frame-extents 0,0,30,30 \
    --bounding-rect 0,0,100,80 --input-rect 0,0,420,300 \
    >"$PROBE_LOG" 2>&1
CSD_PID=$SPAWNED_PID
wait_log_contains "$PROBE_LOG" '^x11-probe ready xid=' 5 || true
XID=$(sed -n 's/^x11-probe ready xid=\(0x[0-9a-f]*\)$/\1/p' \
    "$PROBE_LOG" | head -n 1)
check 'the X11 CSD probe maps its window' \
    "$([ -n "$XID" ] && echo 1 || echo 0)" "xid=${XID:-none}"

wait_field WINDOW 10 \
    "sum(1 for w in d[\"windows\"] if w[\"title\"] == \"$TITLE\")" 1 || true
check 'the X11 CSD probe appears in the Shell window list' \
    "$([ "${WINDOW:-0}" = 1 ] && echo 1 || echo 0)"
CLASS=$(field "next((w.get(\"wm_class\") for w in d[\"windows\"] if w[\"title\"] == \"$TITLE\"), \"\")")
check 'the X11 CSD probe exposes its WM_CLASS' \
    "$([ "$CLASS" = org.example.X11CsdVisual ] && echo 1 || echo 0)" \
    "class=${CLASS:-none}"
wait_field CSD_ROUNDABLE 10 \
    "next((w.get(\"csd_rounder_roundable\") for w in d[\"windows\"] if w[\"title\"] == \"$TITLE\"), None)" \
    True || true
check 'the CSD rounder rounds the X11 CSD window' \
    "$([ "${CSD_ROUNDABLE:-}" = True ] && echo 1 || echo 0)" \
    "roundable=${CSD_ROUNDABLE:-none}"

CSD_FRAMES=$(field "sum(1 for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\")")
check 'no Shell SSD Frame is created for the X11 CSD window' \
    "$([ "$CSD_FRAMES" = 0 ] && echo 1 || echo 0)" \
    "frames=${CSD_FRAMES:-none}"

# Wait for the helper to replace the client's original ShapeBounding region
# with the straight-edge cross mask from the CSD rounder.
wait_until 10 'the helper applies the cross ShapeBounding mask' \
    probe_value_is "$PROBE_LOG" "$CSD_PID" bounding_backup \
    "$ORIG_BOUND_BACKUP" || true
CSD_STATE=$(probe_state "$PROBE_LOG" "$CSD_PID")
CSD_REGION=$(probe_value "$CSD_STATE" bounding_region || true)
CSD_BACKUP=$(probe_value "$CSD_STATE" bounding_backup || true)
check 'the X11 CSD window gets a cross ShapeBounding mask' \
    "$([ -n "$CSD_REGION" ] && [ "$CSD_REGION" != "$ORIG_BOUND" ] &&
        [ "$CSD_BACKUP" = "$ORIG_BOUND_BACKUP" ] && echo 1 || echo 0)" \
    "region=${CSD_REGION:-none} backup=${CSD_BACKUP:-none}"

wait_until 10 'the helper excludes rounded corners from the CSD ShapeInput' \
    csd_corner_input_clipped || true
CSD_INPUT_OK=$(csd_corner_input_clipped && echo yes || echo no)
CSD_INPUT_STATE=$(probe_state "$PROBE_LOG" "$CSD_PID")
CSD_INPUT_MARKER=$(probe_value "$CSD_INPUT_STATE" input_shape || true)
check 'the CSD ShapeInput excludes rounded corners and keeps straight edges clickable' \
    "$([ "$CSD_INPUT_OK" = yes ] && echo 1 || echo 0)" \
    "clipped=${CSD_INPUT_OK:-no} input_shape=${CSD_INPUT_MARKER:-none}"
check 'the helper backs up the CSD ShapeInput while corner clipping is active' \
    "$([ "$CSD_INPUT_MARKER" = '0x57544953,0x4,0x0,0x0' ] && echo 1 || echo 0)" \
    "input_shape=${CSD_INPUT_MARKER:-none}"

wait_field CSD_PROXY 10 \
    "next(((w.get(\"chrome\") or {}).get(\"proxy\") for w in d[\"windows\"] if w[\"title\"] == \"$TITLE\"), False)" \
    True || true
check 'the proxy GPU decoration texture is active for the CSD window' \
    "$([ "${CSD_PROXY:-False}" = True ] && echo 1 || echo 0)" \
    "proxy=${CSD_PROXY:-False}"
CSD_CHROME_ACTIVE=$(field "next(((w.get(\"chrome\") or {}).get(\"active\") for w in d[\"windows\"] if w[\"title\"] == \"$TITLE\"), False)")
check 'the CSD proxy chrome actor is active' \
    "$([ "$CSD_CHROME_ACTIVE" = True ] && echo 1 || echo 0)" \
    "active=${CSD_CHROME_ACTIVE:-none}"

wait_field CSD_RADII 5 \
    "next(('|'.join(str(round(float(x))) for x in ((w.get(\"chrome\") or {}).get(\"radii\") or [])) for w in d[\"windows\"] if w[\"title\"] == \"$TITLE\"), '')" \
    '26|26|26|26' || true
RADII=$(field "next(('|'.join(str(round(float(x))) for x in ((w.get(\"chrome\") or {}).get(\"radii\") or [])) for w in d[\"windows\"] if w[\"title\"] == \"$TITLE\"), '')")
check 'the configured corner radius reaches the CSD proxy chrome' \
    "$([ "${RADII:-}" = '26|26|26|26' ] && echo 1 || echo 0)" \
    "radii=${RADII:-none}"

# Warm up input devices and leave the overview, then focus the CSD window so
# its focused theme shadow (the fixture's hard green ring) is rendered.
call "$HOOK.Warmup"
call "$HOOK.Key" 65307
call "$HOOK.PointerMove" 4 760
sleep 0.4
call "$HOOK.Focus" "$TITLE"
wait_field FOCUSED 5 \
    "next((w[\"title\"] for w in d[\"windows\"] if w.get(\"focused\")), \"\")" \
    "$TITLE" || true
check 'the X11 CSD window gains focus' \
    "$([ "${FOCUSED:-}" = "$TITLE" ] && echo 1 || echo 0)" \
    "focused=${FOCUSED:-none}"

EFFECT_COUNT=$(field "next((w.get(\"effect_count\") for w in d[\"windows\"] if w[\"title\"] == \"$TITLE\"), -1)")
check 'the X11 CSD Meta.WindowActor carries no ClutterEffect' \
    "$([ "$EFFECT_COUNT" = 0 ] && echo 1 || echo 0)" \
    "effects=${EFFECT_COUNT:-none}"

# Read and validate the geometry before capturing so every pixel coordinate
# is well formed even when a hook field is missing.
read -r FRAME_X FRAME_Y FRAME_W FRAME_H <<<"$(field \
    "next(\"%d %d %d %d\" % (w[\"frame_rect\"][\"x\"], w[\"frame_rect\"][\"y\"], w[\"frame_rect\"][\"width\"], w[\"frame_rect\"][\"height\"]) for w in d[\"windows\"] if w[\"title\"] == \"$TITLE\")")"
read -r CHROME_X CHROME_Y CHROME_W CHROME_H <<<"$(field \
    "next(\"%d %d %d %d\" % (c[\"frame\"][\"x\"], c[\"frame\"][\"y\"], c[\"frame\"][\"width\"], c[\"frame\"][\"height\"]) for w in d[\"windows\"] if w[\"title\"] == \"$TITLE\" for c in [w.get(\"chrome\")] if c and c.get(\"frame\"))" \
    2>/dev/null || true)"
is_uint() {
    case "${1:-}" in
        ''|*[!0-9]*) return 1 ;;
    esac
    return 0
}
GEOMETRY_OK=1
for value in "$FRAME_X" "$FRAME_Y" "$FRAME_W" "$FRAME_H" \
    "$CHROME_X" "$CHROME_Y" "$CHROME_W" "$CHROME_H"; do
    is_uint "$value" || GEOMETRY_OK=0
done
if [ "$GEOMETRY_OK" = 1 ]; then
    [ "$FRAME_W" -gt 0 ] && [ "$FRAME_H" -gt 0 ] &&
        [ "$CHROME_W" -gt 0 ] && [ "$CHROME_H" -gt 0 ] || GEOMETRY_OK=0
fi
check 'the CSD window reports integer frame and chrome geometry' \
    "$GEOMETRY_OK" \
    "frame=${FRAME_X:-?},${FRAME_Y:-?} ${FRAME_W:-?}x${FRAME_H:-?} chrome=${CHROME_X:-?},${CHROME_Y:-?} ${CHROME_W:-?}x${CHROME_H:-?}"
if [ "$GEOMETRY_OK" != 1 ]; then
    FRAME_X=0 FRAME_Y=0 FRAME_W=0 FRAME_H=0
fi
check 'the CSD proxy chrome is laid out on the frame rect' \
    "$([ "$CHROME_X" = "$FRAME_X" ] && [ "$CHROME_Y" = "$FRAME_Y" ] &&
        [ "$CHROME_W" = "$FRAME_W" ] && [ "$CHROME_H" = "$FRAME_H" ] &&
        echo 1 || echo 0)" \
    "frame=$FRAME_X,$FRAME_Y ${FRAME_W}x${FRAME_H} chrome=$CHROME_X,$CHROME_Y ${CHROME_W}x${CHROME_H}"

CONTENT_X=$((FRAME_X + FRAME_W / 2))
CONTENT_Y=$((FRAME_Y + FRAME_H / 2))
BG_X=$((FRAME_X + FRAME_W + 20))
BG_Y=$CONTENT_Y
SHADOW_X=$((FRAME_X + FRAME_W))
SHADOW_Y=$CONTENT_Y
# With the 26 px radius, a 4 px offset is ~30 px from the frame corner
# center: beyond the 2 px spread shadow's 28 px arc and outside the rounded
# frame shape, so it can only show the desktop background.
CORNER_OFFSET=4
CORNER_LEFT_X=$((FRAME_X + CORNER_OFFSET))
CORNER_RIGHT_X=$((FRAME_X + FRAME_W - 1 - CORNER_OFFSET))
CORNER_Y=$((FRAME_Y + CORNER_OFFSET))
CORNER_CLIENT_X=$((FRAME_X + 20))
CORNER_CLIENT_Y=$((FRAME_Y + 20))
CORNER_AA_X=$((FRAME_X + 3))
CORNER_AA_Y=$((FRAME_Y + 13))

# The proxy chrome texture is uploaded asynchronously; give the stage a paint
# turn after the focused-shadow state change before reading pixels.
sleep 0.5
PNG=$STATE/x11-csd-visual.png
call "$HOOK.CaptureStage" "$PNG"

check 'the X11 CSD client content fills the rounded frame interior' \
    "$(shot_check pixel "$PNG" "$CONTENT_X" "$CONTENT_Y" 36 52 71 8 &&
        echo 1 || echo 0)" \
    "pixel=$CONTENT_X,$CONTENT_Y"

check 'the proxy restores client content inside the rounded corner' \
    "$(shot_check pixel "$PNG" "$CORNER_CLIENT_X" "$CORNER_CLIENT_Y" 36 52 71 8 &&
        echo 1 || echo 0)" \
    "pixel=$CORNER_CLIENT_X,$CORNER_CLIENT_Y"

check 'the EGL corner edge contains an antialiased transition' \
    "$(shot_check different "$PNG" "$CORNER_AA_X" "$CORNER_AA_Y" \
            "$CONTENT_X" "$CONTENT_Y" 12 &&
        shot_check different "$PNG" "$CORNER_AA_X" "$CORNER_AA_Y" \
            "$BG_X" "$BG_Y" 12 &&
        echo 1 || echo 0)" \
    "edge=$CORNER_AA_X,$CORNER_AA_Y"

check 'the CSD rounded mask clips client content outside the top corners' \
    "$(shot_check same "$PNG" "$CORNER_LEFT_X" "$CORNER_Y" "$BG_X" "$BG_Y" 4 &&
        shot_check different "$PNG" "$CORNER_LEFT_X" "$CORNER_Y" \
            "$CONTENT_X" "$CONTENT_Y" 30 &&
        shot_check same "$PNG" "$CORNER_RIGHT_X" "$CORNER_Y" "$BG_X" "$BG_Y" 4 &&
        shot_check different "$PNG" "$CORNER_RIGHT_X" "$CORNER_Y" \
            "$CONTENT_X" "$CONTENT_Y" 30 &&
        echo 1 || echo 0)" \
    "top_left=$CORNER_LEFT_X,$CORNER_Y top_right=$CORNER_RIGHT_X,$CORNER_Y background=$BG_X,$BG_Y content=$CONTENT_X,$CONTENT_Y"

check 'the CSD proxy chrome paints the fixture shadow outside the frame' \
    "$(shot_check pixel "$PNG" "$SHADOW_X" "$SHADOW_Y" 0 255 0 12 &&
        shot_check different "$PNG" "$SHADOW_X" "$SHADOW_Y" \
            "$BG_X" "$BG_Y" 30 &&
        echo 1 || echo 0)" \
    "shadow=$SHADOW_X,$SHADOW_Y expected=0,255,0 background=$BG_X,$BG_Y"

"${GSETTINGS[@]}" reset org.gnome.shell.extensions.window-tweaks corner-radius

finish_checks "$STATE"
