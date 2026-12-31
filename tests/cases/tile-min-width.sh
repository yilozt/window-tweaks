#!/bin/bash
# Tile minimum-width case: extension-owned left/right/maximized geometry when
# a Wayland client advertises a minimum width.
#
# A client min width below the half target must leave the exact owned tile
# targets untouched. A client min width above the half target clamps the
# actual client width while keeping the owned tile state: the left tile stays
# anchored at the left work-area edge, the right tile keeps its right edge on
# the work-area right edge, the vertical inset and titlebar stay inside the
# work area, and no Mutter maximize flags remain. This catches a USER_ACTION
# move/resize that re-anchors clamped tiles at the old floating origin.
#
# Preconditions: gjs with GTK4 GI bindings, ssd-decoration-proxy build, private
# GNOME Shell with the extension under test.
# Run directly with: tests/cases/tile-min-width.sh
# or: tests/smoke-test.sh --case tile-min-width
# Artifacts: $STATE/{shell.log,probe-min-*.log,env.sh}
# Exit status: 0 all checks pass, 1 check failed, 2 bad usage/setup.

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

fixture_init ssd-tile-min-width
fixture_prepare_theme_shell

SCHEMA_DIR=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
gsettings --schemadir "$SCHEMA_DIR" set \
    org.gnome.shell.extensions.window-tweaks titlebar-height 37
sleep 0.5

TITLE=
MIN_WIDTH=0
AX=0
AY=0
AW=0
AH=0
BAR=37
HALF=0
SMALL_MIN=0
LARGE_MIN=0
PRE_X=0
PRE_Y=0
PRE_W=0
PRE_H=0

rect() {
    field "next('%d %d %d %d' % (w['frame_rect']['x'], w['frame_rect']['y'], w['frame_rect']['width'], w['frame_rect']['height']) for w in d.get('windows', []) if w.get('title') == '$TITLE')"
}

frame_rect() {
    field "next('%d %d %d %d' % (f['x'], f['y'], f['width'], f['height']) for f in d.get('frames', []) if f.get('title') == '$TITLE')"
}

work_area() {
    field "next('%d %d %d %d' % (f['work_area']['x'], f['work_area']['y'], f['work_area']['width'], f['work_area']['height']) for f in d.get('frames', []) if f.get('title') == '$TITLE')"
}

tile_state() {
    field "next((f.get('tile_state') for f in d.get('frames', []) if f.get('title') == '$TITLE'), 'none')"
}

tile_managed() {
    field "next(bool(f.get('tile_managed')) for f in d.get('frames', []) if f.get('title') == '$TITLE')"
}

tile_target() {
    field "next(('%d %d %d %d' % (f['tile_target']['x'], f['tile_target']['y'], f['tile_target']['width'], f['tile_target']['height']) if f.get('tile_target') else 'none') for f in d.get('frames', []) if f.get('title') == '$TITLE')"
}

anchor() {
    field "next((f.get('half_anchor') for f in d.get('frames', []) if f.get('title') == '$TITLE'), None)"
}

bar_visible() {
    field "next((f.get('titlebar_visible') for f in d.get('frames', []) if f.get('title') == '$TITLE'), None)"
}

flags() {
    field "next('%s %s %s' % (w['maximized_horizontally'], w['maximized_vertically'], w.get('tile_match')) for w in d.get('windows', []) if w['title'] == '$TITLE')"
}

titlebar_inside_work_area() {
    field "next(1 if (f.get('titlebar_visible') and f.get('titlebar_x') >= $AX and f.get('titlebar_x') + f.get('titlebar_width') <= $AX + $AW and f.get('titlebar_stage_y') >= $AY and f.get('titlebar_stage_y') + f.get('titlebar_height') <= $AY + $AH) else 0 for f in d.get('frames', []) if f.get('title') == '$TITLE')"
}

frame_inside_work_area() {
    field "next(1 if (f['x'] >= $AX and f['x'] + f['width'] <= $AX + $AW and f['y'] >= $AY and f['y'] + f['height'] <= $AY + $AH) else 0 for f in d.get('frames', []) if f.get('title') == '$TITLE')"
}

wait_state() {
    local expected=$1
    # shellcheck disable=SC2034  # wait_field assigns through its nameref
    local observed
    wait_field observed 4 \
        "next((f.get('tile_state') for f in d.get('frames', []) if f.get('title') == '$TITLE'), 'none')" \
        "$expected" >/dev/null 2>&1 || true
}

menu_action() {
    local item=$1
    call "$HOOK.ShowWindowMenu" "$TITLE"
    sleep 0.4
    call "$HOOK.ActivateWindowMenuItem" "$item"
    sleep 0.2
    call "$HOOK.Key" 65307
    sleep 0.8
}

restore_state() {
    local state=$1 item
    case "$state" in
        left) item='Tile Left' ;;
        right) item='Tile Right' ;;
        maximized) item='Restore' ;;
        *) return 0 ;;
    esac
    menu_action "$item"
    wait_state none
    call "$HOOK.PointerMove" 500 500
    sleep 0.3
}

prepare_floating() {
    call "$HOOK.WindowMove" "$TITLE" 100 200
    call "$HOOK.Focus" "$TITLE"
    call "$HOOK.Warmup"
    call "$HOOK.Key" 65307
    call "$HOOK.PointerMove" 500 500
    sleep 0.5
    read -r PRE_X PRE_Y PRE_W PRE_H <<<"$(rect)"
}

spawn_probe() {
    local title=$1 min=$2 log=$3 count=0
    TITLE=$title
    MIN_WIDTH=$min
    spawn_group env GDK_BACKEND=wayland WAYLAND_DISPLAY="$PROXY_DISPLAY" \
        SSD_DECORATION_TEST_NAME="$TITLE" \
        SSD_DECORATION_TEST_WIDTH=540 \
        SSD_DECORATION_TEST_HEIGHT=340 \
        SSD_DECORATION_TEST_MIN_WIDTH="$MIN_WIDTH" \
        "$CLIENT" >"$STATE/$log" 2>&1
    wait_field count 10 \
        "sum(1 for w in d.get('windows', []) if w.get('title') == '$TITLE')" \
        1 >/dev/null 2>&1 || true
    wait_log_contains "$LOG" "\\[window-tweaks\\] decorate .* \"$TITLE\"" 5 \
        >/dev/null 2>&1 || true
    check "the $TITLE client window appeared" \
        "$([ "${count:-0}" = 1 ] && echo 1 || echo 0)" \
        "windows=${count:-0}"
    check "the $TITLE client was decorated by the extension" \
        "$(grep -qF "decorate" "$LOG" &&
            grep -qE "decorate .* \"$TITLE\"" "$LOG" && echo 1 || echo 0)"
    prepare_floating
}

close_probe() {
    call "$HOOK.WindowClose" "$TITLE"
    local count=1
    wait_field count 5 \
        "sum(1 for w in d.get('windows', []) if w.get('title') == '$TITLE')" \
        0 >/dev/null 2>&1 || true
    check "the $TITLE client closed" \
        "$([ "${count:-1}" = 0 ] && echo 1 || echo 0)" \
        "windows=${count:-1}"
    sleep 0.3
}

check_owned_state() {
    local state=$1 expected_target=$2 side=${3:-}
    check "the $TITLE $state tile reports the owned $state state" \
        "$([ "$(tile_state)" = "$state" ] && echo 1 || echo 0)" \
        "tile_state=$(tile_state)"
    check "the $TITLE $state tile remains extension-managed" \
        "$([ "$(tile_managed)" = True ] && echo 1 || echo 0)" \
        "tile_managed=$(tile_managed)"
    check "the $TITLE $state tile keeps its exact owned target" \
        "$([ "$(tile_target)" = "$expected_target" ] && echo 1 || echo 0)" \
        "target=$(tile_target) expected=$expected_target"
    check "the $TITLE $state tile keeps no Mutter maximize/tile flags" \
        "$(flags | grep -q '^False False None$' && echo 1 || echo 0)" \
        "flags=$(flags)"
    if [ -n "$side" ]; then
        check "the $TITLE $state tile keeps the $side anchor" \
            "$([ "$(anchor)" = "$side" ] && echo 1 || echo 0)" \
            "anchor=$(anchor)"
    fi
    check "the $TITLE $state tile shows its titlebar" \
        "$([ "$(bar_visible)" = True ] && echo 1 || echo 0)" \
        "titlebar_visible=$(bar_visible)"
    check "the $TITLE $state tile keeps its titlebar inside the work area" \
        "$(titlebar_inside_work_area)" 1
    check "the $TITLE $state frame stays inside the work area" \
        "$(frame_inside_work_area)" 1 \
        "frame=$(frame_rect) area=$AX,$AY ${AW}x$AH"
}

check_exact_half() {
    local side=$1 tx tw ty cy ch expected_client expected_frame
    if [ "$side" = left ]; then
        tx=$AX
        tw=$HALF
    else
        tx=$((AX + HALF))
        tw=$((AW - HALF))
    fi
    ty=$AY
    cy=$((AY + BAR))
    ch=$((AH - BAR))
    expected_client="$tx $cy $tw $ch"
    expected_frame="$tx $ty $tw $AH"
    menu_action "Tile $([ "$side" = left ] && echo Left || echo Right)"
    wait_state "$side"
    call "$HOOK.PointerMove" 500 500
    sleep 0.3
    check "the $TITLE $side tile keeps the exact client target" \
        "$([ "$(rect)" = "$expected_client" ] && echo 1 || echo 0)" \
        "rect=$(rect) expected=$expected_client min=$MIN_WIDTH half=$HALF"
    check_owned_state "$side" "$expected_frame" "$side"
}

check_exact_max() {
    local cy=$((AY + BAR)) ch=$((AH - BAR))
    local expected_client="$AX $cy $AW $ch"
    local expected_frame="$AX $AY $AW $AH"
    call "$HOOK.SetMaximized" "$TITLE" true
    wait_state maximized
    call "$HOOK.PointerMove" 500 500
    sleep 0.3
    check "the $TITLE maximized tile keeps the exact client target" \
        "$([ "$(rect)" = "$expected_client" ] && echo 1 || echo 0)" \
        "rect=$(rect) expected=$expected_client min=$MIN_WIDTH"
    check_owned_state maximized "$expected_frame"
}

echo "== work area =="
# The first probe only supplies the frame/work-area geometry.
SAMPLE_PROBE=probe-min-sample
SMALL_PROBE=probe-min-small
LARGE_PROBE=probe-min-large

spawn_probe "$SAMPLE_PROBE" 0 probe-min-sample.log
read -r AX AY AW AH <<<"$(work_area)"
BAR=$(field "next((f.get('titlebar_height') for f in d.get('frames', []) if f.get('title') == '$TITLE'), 0)")
HALF=$((AW / 2))
SMALL_MIN=$((HALF / 2))
LARGE_MIN=$((HALF + 60))
check "the work area is usable for min-width tiling" \
    "$([ "$AW" -gt 0 ] && [ "$AH" -gt "$BAR" ] && [ "$BAR" -gt 0 ] &&
        echo 1 || echo 0)" \
    "area=$AX,$AY ${AW}x$AH bar=$BAR"
check "the small min width is within the left/right half target" \
    "$([ "$SMALL_MIN" -gt 0 ] && [ "$SMALL_MIN" -le "$HALF" ] &&
        echo 1 || echo 0)" \
    "min=$SMALL_MIN half=$HALF"
check "the large min width exceeds the left/right half target" \
    "$([ "$LARGE_MIN" -gt "$HALF" ] && echo 1 || echo 0)" \
    "min=$LARGE_MIN half=$HALF"
check "the floating probe starts away from the tile origin" \
    "$([ "$PRE_X" != "$AX" ] && [ "$PRE_Y" != "$((AY + BAR))" ] &&
        echo 1 || echo 0)" \
    "floating=$PRE_X,$PRE_Y ${PRE_W}x$PRE_H origin=$AX,$((AY + BAR))"

# Close the geometry-sampling window and open the real small min-width client
# now that the work area is known.
close_probe
spawn_probe "$SMALL_PROBE" "$SMALL_MIN" probe-min-small.log
check "the small min-width client keeps at least its minimum width" \
    "$([ "${PRE_W:-0}" -ge "$SMALL_MIN" ] && echo 1 || echo 0)" \
    "floating_width=$PRE_W min=$SMALL_MIN"

echo "== min_width <= half target: exact owned targets =="
check_exact_half left
restore_state left
prepare_floating
check_exact_half right
restore_state right
prepare_floating
check_exact_max
restore_state maximized
close_probe

echo "== min_width > half target: clamped owned targets =="
spawn_probe "$LARGE_PROBE" "$LARGE_MIN" probe-min-large.log
check "the large min-width client clamps its floating width to min_width" \
    "$([ "${PRE_W:-0}" -eq "$LARGE_MIN" ] && echo 1 || echo 0)" \
    "floating_width=$PRE_W min=$LARGE_MIN"
check "the floating large probe starts away from the tile origin" \
    "$([ "$PRE_X" != "$AX" ] && [ "$PRE_Y" != "$((AY + BAR))" ] &&
        echo 1 || echo 0)" \
    "floating=$PRE_X,$PRE_Y ${PRE_W}x$PRE_H origin=$AX,$((AY + BAR))"

CY=$((AY + BAR))
CH=$((AH - BAR))

menu_action 'Tile Left'
wait_state left
call "$HOOK.PointerMove" 500 500
sleep 0.3
LEFT_RECT=$(rect)
read -r LX LY LW LH <<<"$LEFT_RECT"
check "the clamped left tile keeps the left work-area origin" \
    "$([ "$LX" = "$AX" ] && [ "$LX" != "$PRE_X" ] && echo 1 || echo 0)" \
    "rect=$LEFT_RECT floating_x=$PRE_X area_x=$AX"
check "the clamped left tile clamps the client width to min_width" \
    "$([ "$LW" = "$LARGE_MIN" ] && echo 1 || echo 0)" \
    "width=$LW min=$LARGE_MIN"
check "the clamped left tile keeps the vertical target inset" \
    "$([ "$LY" = "$CY" ] && [ "$LH" = "$CH" ] && echo 1 || echo 0)" \
    "rect=$LEFT_RECT expected_y$((CY)) height=$CH"
check "the clamped left tile stays inside the work area" \
    "$([ "$LX" -ge "$AX" ] && [ "$((LX + LW))" -le "$((AX + AW))" ] &&
        [ "$LY" -ge "$AY" ] && [ "$((LY + LH))" -le "$((AY + AH))" ] &&
        echo 1 || echo 0)" \
    "rect=$LEFT_RECT area=$AX,$AY ${AW}x$AH"
check_owned_state left "$AX $AY $HALF $AH" left
restore_state left
prepare_floating

menu_action 'Tile Right'
wait_state right
call "$HOOK.PointerMove" 500 500
sleep 0.3
RIGHT_RECT=$(rect)
read -r RX RY RW RH <<<"$RIGHT_RECT"
check "the clamped right tile keeps its right edge on the work-area edge" \
    "$([ "$((RX + RW))" = "$((AX + AW))" ] && echo 1 || echo 0)" \
    "rect=$RIGHT_RECT right=$((RX + RW)) area_right=$((AX + AW))"
check "the clamped right tile uses the min_width and left position" \
    "$([ "$RW" = "$LARGE_MIN" ] && [ "$RX" = "$((AX + AW - LARGE_MIN))" ] &&
        echo 1 || echo 0)" \
    "rect=$RIGHT_RECT expected_x=$((AX + AW - LARGE_MIN)) width=$LARGE_MIN"
check "the clamped right tile does not revert to the floating origin" \
    "$([ "$RX" != "$PRE_X" ] && [ "$RX" -gt "$AX" ] && echo 1 || echo 0)" \
    "rect=$RIGHT_RECT floating=$PRE_X,$PRE_Y ${PRE_W}x$PRE_H"
check "the clamped right tile keeps the vertical target inset" \
    "$([ "$RY" = "$CY" ] && [ "$RH" = "$CH" ] && echo 1 || echo 0)" \
    "rect=$RIGHT_RECT expected_y=$CY height=$CH"
check "the clamped right tile stays inside the work area" \
    "$([ "$RX" -ge "$AX" ] && [ "$((RX + RW))" -le "$((AX + AW))" ] &&
        [ "$RY" -ge "$AY" ] && [ "$((RY + RH))" -le "$((AY + AH))" ] &&
        echo 1 || echo 0)" \
    "rect=$RIGHT_RECT area=$AX,$AY ${AW}x$AH"
check_owned_state right "$((AX + HALF)) $AY $((AW - HALF)) $AH" right
restore_state right
prepare_floating

check_exact_max
restore_state maximized
close_probe

echo
status=0
finish_checks "$STATE" || status=1
exit "$status"
