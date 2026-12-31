#!/bin/bash
# Tile titlebar modes case: the restored maximized-titlebar-mode setting on
# extension-owned tiles.
#
# Every mode has normal behavior when floating; always and border expose an
# inherit (reserved strip inside T) or sliding (full-T client with a hidden
# hover-revealed titlebar) tiled behavior. The other modes ignore the setting
# and keep their normal behavior (covered by pure tests).
#
# For always and border this case checks inherit and sliding on maximized,
# left and right owned tiles: exact client/frame/target geometry, square
# corners with no content effect or resize handles, the hidden-to-open hover
# transition within T, pointer-leave retraction, popup/menu usability, drag
# tile break restoring the normal floating reserved titlebar, and a live
# setting change while tiled.
#
# Preconditions: gjs with GTK4 GI bindings, ssd-decoration-proxy build, private
# GNOME Shell with the extension under test.
# Run directly with: tests/cases/tile-titlebar-modes.sh
# or: tests/smoke-test.sh --case tile-titlebar-modes
# Artifacts: $STATE/{shell.log,client-*.log,events-*.log,env.sh}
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

fixture_init ssd-tile-titlebar
fixture_prepare_theme_shell

SCHEMA_DIR=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
GSETTINGS=(gsettings --schemadir "$SCHEMA_DIR")

"${GSETTINGS[@]}" set \
    org.gnome.shell.extensions.window-tweaks titlebar-height 37
"${GSETTINGS[@]}" set \
    org.gnome.shell.extensions.window-tweaks maximized-titlebar-mode inherit
"${GSETTINGS[@]}" set \
    org.gnome.shell.extensions.window-tweaks chrome-mode always
sleep 0.5

TITLE=probe-topstrip
WIDE_TITLE=probe-wide
BAR=37
AX=0
AY=0
AW=0
AH=0
PRE_W=0
PRE_H=0

rect() {
    field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-topstrip")'
}

frame_rect() {
    field 'next("%d %d %d %d" % (f["x"], f["y"], f["width"], f["height"]) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")'
}

work_area() {
    field 'next("%d %d %d %d" % (f["work_area"]["x"], f["work_area"]["y"], f["work_area"]["width"], f["work_area"]["height"]) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")'
}

tile_state() {
    field 'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "none")'
}

tile_managed() {
    field 'next(bool(f.get("tile_managed")) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")'
}

tile_target() {
    field 'next(("%d %d %d %d" % (f["tile_target"]["x"], f["tile_target"]["y"], f["tile_target"]["width"], f["tile_target"]["height"]) if f.get("tile_target") else "none") for f in d.get("frames", []) if f.get("title") == "probe-topstrip")'
}

bar_visible() {
    field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), None)'
}

bar_hidden() {
    field 'next(bool(f.get("titlebar_hidden")) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")'
}

bar_height() {
    field 'next((f.get("titlebar_height") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), 0)'
}

bar_rect() {
    field 'next("%d %d %d %d" % (f.get("titlebar_x", -1), f.get("titlebar_stage_y", -1), f.get("titlebar_width", -1), f.get("titlebar_height", -1)) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")'
}

dots() {
    field 'next("%s %d" % (bool(f.get("dots_visible")), int(f.get("dot_count", 0))) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")'
}

frame_style() {
    field 'next((f.get("style", "") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "")'
}

effects() {
    field 'next(w.get("effect_count", -1) for w in d.get("windows", []) if w["title"] == "probe-topstrip")'
}

handles() {
    field 'str([h["cursor"] for h in next((f.get("resize_handles", []) for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), []) if h["visible"]])'
}

tile_flags() {
    field 'next("%s %s %s" % (w["maximized_horizontally"], w["maximized_vertically"], w.get("tile_match")) for w in d.get("windows", []) if w["title"] == "probe-topstrip")'
}

wide_rect() {
    field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-wide")'
}

wide_frame_rect() {
    field 'next("%d %d %d %d" % (f["x"], f["y"], f["width"], f["height"]) for f in d.get("frames", []) if f.get("title") == "probe-wide")'
}

wide_tile_state() {
    field 'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-wide"), "none")'
}

wide_bar_visible() {
    field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-wide"), None)'
}

wide_bar_hidden() {
    field 'next(bool(f.get("titlebar_hidden")) for f in d.get("frames", []) if f.get("title") == "probe-wide")'
}

wide_bar_rect() {
    field 'next("%d %d %d %d" % (f.get("titlebar_x", -1), f.get("titlebar_stage_y", -1), f.get("titlebar_width", -1), f.get("titlebar_height", -1)) for f in d.get("frames", []) if f.get("title") == "probe-wide")'
}

wide_handles() {
    field 'str([h["cursor"] for h in next((f.get("resize_handles", []) for f in d.get("frames", []) if f.get("title") == "probe-wide"), []) if h["visible"]])'
}

wide_menu_action() {
    local item=$1
    call "$HOOK.ShowWindowMenu" "$WIDE_TITLE"
    sleep 0.4
    call "$HOOK.ActivateWindowMenuItem" "$item"
    sleep 0.2
    call "$HOOK.Key" 65307
    sleep 0.8
}

wide_prepare_floating() {
    call "$HOOK.WindowMove" "$WIDE_TITLE" 100 200
    call "$HOOK.Focus" "$WIDE_TITLE"
    call "$HOOK.Warmup"
    call "$HOOK.Key" 65307
    move_pointer 500 500
    sleep 0.5
}

move_pointer() {
    local px=$1 py=$2
    [ "$px" -lt 0 ] && px=0
    [ "$py" -lt 0 ] && py=0
    call "$HOOK.PointerMove" "$px" "$py"
}

away_pointer() {
    move_pointer 500 500
    sleep 0.4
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

wait_state() {
    local expected=$1
    wait_field TILE_STATE 5 \
        'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "none")' \
        "$expected" >/dev/null 2>&1 || true
}

wait_bar() {
    local expected=$1
    wait_field BAR_STATE 5 \
        'next(str(f.get("titlebar_visible")) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")' \
        "$expected" >/dev/null 2>&1 || true
}

wait_hidden() {
    local expected=$1
    wait_field BAR_HIDDEN 5 \
        'next(str(bool(f.get("titlebar_hidden"))) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")' \
        "$expected" >/dev/null 2>&1 || true
}

popup_count() {
    field 'len(d.get("compact_popups", []))'
}

popup_rect() {
    field 'next("%d %d %d %d" % (p["x"], p["y"], p["width"], p["height"]) for p in d.get("compact_popups", []))'
}

popup_button_center() {
    local name=$1
    field "next('%d %d' % (round(b['x'] + b['width'] / 2), round(b['y'] + b['height'] / 2)) for p in d.get('compact_popups', []) for b in p.get('buttons', []) if b.get('accessible_name') == '$name')"
}

overlay_menu_open() {
    field 'next(bool(f.get("overlay_menu_open")) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")'
}

transition_quiet() {
    field 'next(1 if not f.get("mode_transition") or not any(bool(v) for v in f.get("mode_transition", {}).values()) else 0 for f in d.get("frames", []) if f.get("title") == "probe-topstrip")'
}

prepare_floating() {
    call "$HOOK.WindowMove" "$TITLE" 100 200
    call "$HOOK.Focus" "$TITLE"
    call "$HOOK.Warmup"
    call "$HOOK.Key" 65307
    move_pointer 500 500
    sleep 0.5
}

start_probe() {
    spawn_group env GDK_BACKEND=wayland WAYLAND_DISPLAY="$PROXY_DISPLAY" \
        TOPSTRIP_PROBE_LOG="$STATE/events-titlebar.log" \
        TOPSTRIP_BEGIN_MOVE=1 \
        gjs -m "$ROOT/tests/clients/topstrip-probe.gjs" \
        >"$STATE/client-titlebar.log" 2>&1
    # shellcheck disable=SC2034  # wait_field assigns through its nameref
    local count=0
    wait_field count 10 'len(d["windows"])' 1 || true
    wait_log_contains "$LOG" '\[window-tweaks\] decorate' 5 || true
    check 'the titlebar probe window appeared' \
        "$([ "${count:-0}" = 1 ] && echo 1 || echo 0)" \
        "windows=${count:-0}"
    check 'the titlebar probe was decorated by the extension' \
        "$(grep -qF '[window-tweaks] decorate' "$LOG" &&
            grep -qE 'decorate .* "probe-topstrip"' "$LOG" &&
            echo 1 || echo 0)"
    prepare_floating
    read -r AX AY AW AH <<<"$(work_area)"
    BAR=$(bar_height)
}

start_tile() {
    local state=$1
    case "$state" in
        left) menu_action 'Tile Left' ;;
        right) menu_action 'Tile Right' ;;
        maximized) call "$HOOK.SetMaximized" "$TITLE" true ;;
    esac
    wait_state "$state"
    away_pointer
    sleep 0.3
}

restore_tile() {
    local state=$1
    case "$state" in
        left) menu_action 'Tile Left' ;;
        right) menu_action 'Tile Right' ;;
        maximized) menu_action 'Restore' ;;
        *) return 0 ;;
    esac
    wait_state none
    away_pointer
}

set_setting() {
    "${GSETTINGS[@]}" set \
        org.gnome.shell.extensions.window-tweaks maximized-titlebar-mode "$1"
    sleep 0.5
}

set_chrome_mode() {
    "${GSETTINGS[@]}" set \
        org.gnome.shell.extensions.window-tweaks chrome-mode "$1"
    sleep 0.6
}

tile_expectation() {
    local state=$1 half=$((AW / 2))
    case "$state" in
        left) echo "$AX $AY $half $AH" ;;
        right) echo "$((AX + half)) $AY $((AW - half)) $AH" ;;
        maximized) echo "$AX $AY $AW $AH" ;;
    esac
}

check_square() {
    local label=$1 style
    style=$(frame_style)
    check "$label draws a square frame" \
        "$(printf '%s\n' "$style" |
            grep -qF 'border-radius: 0px 0px 0px 0px;' && echo 1 || echo 0)" \
        "$style"
}

check_owned() {
    local label=$1 state=$2 target=$3
    check "$label reports the owned $state state" \
        "$([ "$(tile_state)" = "$state" ] && echo 1 || echo 0)" \
        "tile_state=$(tile_state)"
    check "$label remains extension-managed" \
        "$([ "$(tile_managed)" = True ] && echo 1 || echo 0)" \
        "tile_managed=$(tile_managed)"
    check "$label keeps its exact owned target" \
        "$([ "$(tile_target)" = "$target" ] && echo 1 || echo 0)" \
        "target=$(tile_target) expected=$target"
    check "$label keeps no Mutter maximize/tile flags" \
        "$(tile_flags | grep -q '^False False None$' && echo 1 || echo 0)" \
        "flags=$(tile_flags)"
    check_square "$label"
    check "$label drops the content effect" \
        "$([ "$(effects)" = 0 ] && echo 1 || echo 0)" \
        "effects=$(effects)"
    check "$label hides every resize handle" \
        "$([ "$(handles)" = "[]" ] && echo 1 || echo 0)" \
        "handles=$(handles)"
}

check_reserved() {
    local label=$1 state=$2 t tx ty tw th client expected_frame bar
    t=$(tile_expectation "$state")
    read -r tx ty tw th <<<"$t"
    bar=$BAR
    client="$tx $((ty + bar)) $tw $((th - bar))"
    expected_frame="$tx $ty $tw $th"
    check "$label keeps the reserved client inset inside T" \
        "$([ "$(rect)" = "$client" ] && echo 1 || echo 0)" \
        "rect=$(rect) expected=$client"
    check "$label frame fits T" \
        "$([ "$(frame_rect)" = "$expected_frame" ] && echo 1 || echo 0)" \
        "frame=$(frame_rect) expected=$expected_frame"
    check "$label shows its titlebar above the client inside T" \
        "$([ "$(bar_visible)" = True ] && [ "$(bar_hidden)" = False ] &&
            [ "$(bar_rect)" = "$tx $ty $tw $bar" ] &&
            echo 1 || echo 0)" \
        "visible=$(bar_visible) hidden=$(bar_hidden) rect=$(bar_rect)"
    check_owned "$label" "$state" "$expected_frame"
}

open_tile_bar() {
    local t tx ty tw th x y
    t=$(tile_expectation "$1")
    read -r tx ty tw th <<<"$t"
    x=$((tx + tw / 2))
    y=$((ty + 2))
    move_pointer "$x" "$y"
    wait_bar True
    sleep 0.3
}

close_tile_bar() {
    local t tx ty tw th x
    t=$(tile_expectation "$1")
    read -r tx ty tw th <<<"$t"
    x=$((tx + tw / 2))
    move_pointer "$x" "$((ty + th - 50))"
    wait_bar False
    wait_hidden True
    sleep 0.25
}

check_sliding_geometry() {
    local label=$1 state=$2 t tx ty tw th
    t=$(tile_expectation "$state")
    read -r tx ty tw th <<<"$t"
    check "$label fills the full tile target with the client" \
        "$([ "$(rect)" = "$t" ] && echo 1 || echo 0)" \
        "rect=$(rect) expected=$t"
    check "$label starts with its titlebar hidden" \
        "$([ "$(bar_visible)" = False ] && [ "$(bar_hidden)" = True ] &&
            echo 1 || echo 0)" \
        "visible=$(bar_visible) hidden=$(bar_hidden)"
    check_owned "$label" "$state" "$t"
}

check_sliding_open() {
    local label=$1 state=$2 t tx ty tw th bar
    t=$(tile_expectation "$state")
    read -r tx ty tw th <<<"$t"
    bar=$BAR
    open_tile_bar "$state"
    check "$label reveals its titlebar on top-edge hover" \
        "$([ "$(bar_visible)" = True ] && [ "$(bar_hidden)" = False ] &&
            echo 1 || echo 0)" \
        "visible=$(bar_visible) hidden=$(bar_hidden)"
    check "$label keeps the revealed titlebar inside T" \
        "$([ "$(bar_rect)" = "$tx $ty $tw $bar" ] && echo 1 || echo 0)" \
        "bar=$(bar_rect) expected=$tx $ty $tw $bar T=$t"
}

check_sliding_retract() {
    local label=$1 state=$2
    close_tile_bar "$state"
    check "$label retracts its titlebar after pointer leave" \
        "$([ "$(bar_visible)" = False ] && [ "$(bar_hidden)" = True ] &&
            echo 1 || echo 0)" \
        "visible=$(bar_visible) hidden=$(bar_hidden)"
}

DRAG_TX=0
DRAG_TY=0
DRAG_TW=0
DRAG_PRESS_X=0
DRAG_PRESS_Y=0
DRAG_END_X=0
DRAG_END_Y=0

drag_open_tile_bar_to_center() {
    local state=$1
    read -r DRAG_TX DRAG_TY DRAG_TW _ <<<"$(tile_expectation "$state")"
    DRAG_PRESS_X=$((DRAG_TX + DRAG_TW / 2))
    DRAG_PRESS_Y=$((DRAG_TY + BAR / 2))
    DRAG_END_X=$((AX + AW / 2))
    DRAG_END_Y=$((AY + AH / 2))
    open_tile_bar "$state"
    move_pointer "$DRAG_PRESS_X" "$DRAG_PRESS_Y"
    sleep 0.15
    call "$HOOK.PointerButton" 1 true
    sleep 0.2
    for step in 2 3 4 5 6 7 8; do
        move_pointer \
            $((DRAG_PRESS_X +
                (DRAG_END_X - DRAG_PRESS_X) * step / 8)) \
            $((DRAG_PRESS_Y +
                (DRAG_END_Y - DRAG_PRESS_Y) * step / 8))
        sleep 0.08
    done
    call "$HOOK.PointerButton" 1 false
    sleep 1.1
    wait_state none
}

check_drag_break() {
    local label=$1 exp_x exp_y exp_frame exp_bar press_offset end_offset
    local act_x act_y act_w act_h press_x end_x
    exp_x=$((DRAG_TX + DRAG_END_X - DRAG_PRESS_X))
    exp_y=$((DRAG_TY + BAR + DRAG_END_Y - DRAG_PRESS_Y))
    exp_frame="$exp_x $((exp_y - BAR)) $PRE_W $((PRE_H + BAR))"
    exp_bar="$exp_x $((exp_y - BAR)) $PRE_W $BAR"
    check "$label breaks the tile" \
        "$([ "$(tile_state)" = none ] && echo 1 || echo 0)" \
        "tile_state=$(tile_state)"
    read -r act_x act_y act_w act_h <<<"$(rect)"
    check "$label restores the reserved floating client at the pointer" \
        "$([ "$act_x $act_y $act_w $act_h" = "$exp_x $exp_y $PRE_W $PRE_H" ] &&
            echo 1 || echo 0)" \
        "rect=$(rect) expected=$exp_x $exp_y $PRE_W $PRE_H"
    press_offset=$((DRAG_PRESS_Y - DRAG_TY))
    end_offset=$((DRAG_END_Y - (act_y - BAR)))
    press_x=$((DRAG_PRESS_X - DRAG_TX))
    end_x=$((DRAG_END_X - act_x))
    check "$label keeps the pointer anchor on the bar" \
        "$([ "$end_offset" = "$press_offset" ] && [ "$end_x" = "$press_x" ] &&
            [ "$end_offset" -ge 0 ] && [ "$end_offset" -lt "$BAR" ] &&
            echo 1 || echo 0)" \
        "anchor_x=$end_x/$press_x anchor_y=$end_offset/$press_offset press=${DRAG_PRESS_X},${DRAG_PRESS_Y} end=${DRAG_END_X},${DRAG_END_Y} client=$act_x,$act_y bar_top=$((act_y - BAR))"
    check "$label restores the floating frame and reserved titlebar" \
        "$([ "$(frame_rect)" = "$exp_frame" ] &&
            [ "$(bar_rect)" = "$exp_bar" ] &&
            [ "$(bar_visible)" = True ] && [ "$(bar_hidden)" = False ] &&
            echo 1 || echo 0)" \
        "frame=$(frame_rect) expected=$exp_frame bar=$(bar_rect) expected=$exp_bar visible=$(bar_visible) hidden=$(bar_hidden)"
    check "$label restores every resize handle" \
        "$([ "$(handles)" = "['nw', 'n', 'ne', 'w', 'e', 'sw', 's', 'se']" ] &&
            echo 1 || echo 0)" "handles=$(handles)"
}

check_floating_reserved_at() {
    local label=$1 x=$2 y=$3 exp_frame exp_bar
    exp_frame="$x $((y - BAR)) $PRE_W $((PRE_H + BAR))"
    exp_bar="$x $((y - BAR)) $PRE_W $BAR"
    check "$label keeps the moved floating client at $x,$y" \
        "$([ "$(rect)" = "$x $y $PRE_W $PRE_H" ] &&
            echo 1 || echo 0)" \
        "rect=$(rect) expected=$x $y $PRE_W $PRE_H"
    check "$label keeps the moved floating frame and reserved titlebar" \
        "$([ "$(frame_rect)" = "$exp_frame" ] &&
            [ "$(bar_rect)" = "$exp_bar" ] &&
            [ "$(bar_visible)" = True ] && [ "$(bar_hidden)" = False ] &&
            echo 1 || echo 0)" \
        "frame=$(frame_rect) expected=$exp_frame bar=$(bar_rect) expected=$exp_bar visible=$(bar_visible) hidden=$(bar_hidden)"
}

start_probe
PRE_W=$(field 'next(w["frame_rect"]["width"] for w in d["windows"] if w["title"] == "probe-topstrip")')
PRE_H=$(field 'next(w["frame_rect"]["height"] for w in d["windows"] if w["title"] == "probe-topstrip")')

echo "== always + inherit: reserved strip inside T =="
set_setting inherit
for state in left right maximized; do
    start_tile "$state"
    check_reserved "always inherit $state" "$state"
    restore_tile "$state"
    prepare_floating
done

echo "== always + sliding: full-T client and hover titlebar =="
set_setting sliding
for state in left right maximized; do
    start_tile "$state"
    check_sliding_geometry "always sliding $state" "$state"
    check_sliding_open "always sliding $state" "$state"
    if [ "$state" = left ]; then
        # Revealed titlebar opens the window menu; while the menu owns the
        # pointer, leaving the bar must not retract it. Escape closes the
        # menu, and the bar stays open while the pointer is back on it.
        read -r TX TY TW TH <<<"$(tile_expectation left)"
        BX=$((TX + TW / 2))
        BY=$((TY + BAR / 2))
        move_pointer "$BX" "$BY"
        call "$HOOK.PointerClick" "$BX" "$BY" 3
        sleep 0.4
        check 'the revealed sliding tile bar opens the window menu' \
            "$([ "$(field 'len(d.get("window_menus", []))')" = 1 ] &&
                echo 1 || echo 0)"
        move_pointer "$BX" "$((BY + 200))"
        sleep 0.5
        check 'the open window menu suspends bar retract when the pointer leaves' \
            "$([ "$(field 'len(d.get("window_menus", []))')" = 1 ] &&
                [ "$(bar_visible)" = True ] && [ "$(bar_hidden)" = False ] &&
                [ "$(overlay_menu_open)" = True ] && echo 1 || echo 0)" \
            "menus=$(field 'len(d.get("window_menus", []))') visible=$(bar_visible) hidden=$(bar_hidden) menu_open=$(overlay_menu_open)"
        move_pointer "$BX" "$BY"
        sleep 0.2
        call "$HOOK.Key" 65307
        sleep 0.4
        check 'Escape closes the window menu on the sliding tile bar' \
            "$([ "$(field 'len(d.get("window_menus", []))')" = 0 ] &&
                echo 1 || echo 0)"
        move_pointer "$BX" "$BY"
        sleep 0.3
        check 'the sliding tile bar stays open after the menu closes' \
            "$([ "$(bar_visible)" = True ] && echo 1 || echo 0)" \
            "visible=$(bar_visible)"

        # A live setting change relayouts the tiled window in both directions.
        set_setting inherit
        read -r TX TY TW TH <<<"$(tile_expectation left)"
        RESERVED="$TX $((TY + BAR)) $TW $((TH - BAR))"
        wait_field CHANGED 5 \
            'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d.get("windows", []) if w["title"] == "probe-topstrip")' \
            "$RESERVED" >/dev/null 2>&1 || true
        check 'switching to inherit while tiled restores the reserved client inset' \
            "$([ "$(rect)" = "$RESERVED" ] && echo 1 || echo 0)" \
            "rect=$(rect) expected=$RESERVED"
        wait_bar True
        check 'switching to inherit while tiled shows the reserved titlebar' \
            "$([ "$(bar_visible)" = True ] && [ "$(bar_hidden)" = False ] &&
                echo 1 || echo 0)" \
            "visible=$(bar_visible) hidden=$(bar_hidden)"
        set_setting sliding
        wait_field CHANGED 5 \
            'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d.get("windows", []) if w["title"] == "probe-topstrip")' \
            "$TX $TY $TW $TH" >/dev/null 2>&1 || true
        wait_bar False
        wait_hidden True
        check 'switching back to sliding while tiled fills T and hides the bar' \
            "$([ "$(rect)" = "$TX $TY $TW $TH" ] &&
                [ "$(bar_visible)" = False ] && [ "$(bar_hidden)" = True ] &&
                echo 1 || echo 0)" \
            "rect=$(rect) visible=$(bar_visible) hidden=$(bar_hidden) expected=$TX $TY $TW $TH"

        # The revealed bar drags the tiled window out to a floating reserved
        # window; the pointer anchor stays on the bar and the restored client
        # sits at the pointer's reserved geometry, not a bar height behind.
        drag_open_tile_bar_to_center left
        check_drag_break 'always sliding tile drag'
        prepare_floating
        check_floating_reserved_at 'always sliding move after break' 100 200
        start_tile left
        restore_tile left
        check_floating_reserved_at 'always sliding restore after break' 100 200
        prepare_floating
    else
        check_sliding_retract "always sliding $state" "$state"
        restore_tile "$state"
        prepare_floating
    fi
done

echo "== border + inherit: slim reserved strip =="
set_setting inherit
set_chrome_mode border
BAR=$(bar_height)
prepare_floating
start_tile left
check_reserved "border inherit left" left
check 'border inherit left shows its three drag dots' \
    "$([ "$(dots)" = "True 3" ] && echo 1 || echo 0)" "dots=$(dots)"
# Clicking the dots opens the compact popup; its left action untiles.
MARK=$(wc -l < "$LOG")
read -r TX TY TW TH <<<"$(tile_expectation left)"
move_pointer $((TX + TW / 2)) $((TY + BAR / 2))
call "$HOOK.PointerClick" $((TX + TW / 2)) $((TY + BAR / 2)) 1
wait_log_since "$LOG" "$MARK" 'compact popup [0-9]+ open' 3 || true
check 'border inherit tile dots open the compact popup' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'compact popup .* open' && echo 1 || echo 0)"
call "$HOOK.Key" 65363
call "$HOOK.Key" 65293
wait_log_since "$LOG" "$MARK" 'compact popup [0-9]+ action left' 3 || true
wait_state none
check 'the border inherit tile popup action restores floating' \
    "$([ "$(tile_state)" = none ] &&
        tail -n +$((MARK + 1)) "$LOG" |
            grep -q 'compact popup .* action left' && echo 1 || echo 0)" \
    "tile_state=$(tile_state)"
prepare_floating

echo "== border + sliding: hover overlay with dots and popup =="
set_setting sliding
BAR=$(bar_height)
prepare_floating
start_tile left
check_sliding_geometry "border sliding left" left

# A live setting change on border while tiled relayouts the slim strip.
set_setting inherit
read -r TX TY TW TH <<<"$(tile_expectation left)"
BORDER_RESERVED="$TX $((TY + BAR)) $TW $((TH - BAR))"
wait_field CHANGED 5 \
    'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d.get("windows", []) if w["title"] == "probe-topstrip")' \
    "$BORDER_RESERVED" >/dev/null 2>&1 || true
wait_bar True
check 'switching border to inherit while tiled restores the slim reserved inset' \
    "$([ "$(rect)" = "$BORDER_RESERVED" ] &&
        [ "$(bar_visible)" = True ] && [ "$(bar_hidden)" = False ] &&
        [ "$(dots)" = "True 3" ] && echo 1 || echo 0)" \
    "rect=$(rect) expected=$BORDER_RESERVED visible=$(bar_visible) hidden=$(bar_hidden) dots=$(dots)"
set_setting sliding
wait_field CHANGED 5 \
    'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d.get("windows", []) if w["title"] == "probe-topstrip")' \
    "$TX $TY $TW $TH" >/dev/null 2>&1 || true
wait_bar False
wait_hidden True
check 'switching border back to sliding while tiled fills T and hides the bar' \
    "$([ "$(rect)" = "$TX $TY $TW $TH" ] &&
        [ "$(bar_visible)" = False ] && [ "$(bar_hidden)" = True ] &&
        echo 1 || echo 0)" \
    "rect=$(rect) expected=$TX $TY $TW $TH visible=$(bar_visible) hidden=$(bar_hidden)"

check_sliding_open "border sliding left" left
check 'border sliding left shows its three drag dots when open' \
    "$([ "$(dots)" = "True 3" ] && echo 1 || echo 0)" "dots=$(dots)"

# Open the compact popup, move the pointer from the bar into the popup and
# verify it stays open, then close it with an outside click and with Escape
# so the tiled bar retracts. Finally click an action button with the pointer.
MARK=$(wc -l < "$LOG")
read -r TX TY TW TH <<<"$(tile_expectation left)"
DOTS_X=$((TX + TW / 2))
DOTS_Y=$((TY + BAR / 2))
move_pointer "$DOTS_X" "$DOTS_Y"
call "$HOOK.PointerClick" "$DOTS_X" "$DOTS_Y" 1
wait_log_since "$LOG" "$MARK" 'compact popup [0-9]+ open' 3 || true
check 'border sliding tile dots open the compact popup' \
    "$([ "$(popup_count)" = 1 ] &&
        tail -n +$((MARK + 1)) "$LOG" |
            grep -q 'compact popup .* open' && echo 1 || echo 0)" \
    "count=$(popup_count)"
POPUP_RECT=$(popup_rect)
read -r PX PY PW PH <<<"$POPUP_RECT"
POP_X=$((PX + PW / 2))
POP_Y=$((PY + PH / 2))
move_pointer "$POP_X" "$POP_Y"
sleep 0.5
check 'the compact popup stays open with the pointer inside it' \
    "$([ "$(popup_count)" = 1 ] && [ "$(overlay_menu_open)" = True ] &&
        [ "$(bar_visible)" = True ] && [ "$(bar_hidden)" = False ] &&
        echo 1 || echo 0)" \
    "count=$(popup_count) rect=$POPUP_RECT menu_open=$(overlay_menu_open) visible=$(bar_visible) hidden=$(bar_hidden)"

OUT_X=$((TX + TW / 2))
OUT_Y=$((TY + TH - 80))
CLOSE_MARK=$(wc -l < "$LOG")
call "$HOOK.PointerClick" "$OUT_X" "$OUT_Y" 1
wait_log_since "$LOG" "$CLOSE_MARK" 'compact popup [0-9]+ close' 3 || true
wait_bar False
wait_hidden True
check 'an outside click closes the compact popup on the tiled bar' \
    "$([ "$(popup_count)" = 0 ] &&
        tail -n +$((CLOSE_MARK + 1)) "$LOG" |
            grep -q 'compact popup .* close' && echo 1 || echo 0)" \
    "count=$(popup_count) close=$(tail -n +$((CLOSE_MARK + 1)) "$LOG" | grep -c 'compact popup .* close' || true)"
check 'the tiled bar retracts after the outside click' \
    "$([ "$(bar_visible)" = False ] && [ "$(bar_hidden)" = True ] &&
        echo 1 || echo 0)" \
    "visible=$(bar_visible) hidden=$(bar_hidden)"

# Reopen the bar and popup; Escape closes the popup and the bar retracts.
check_sliding_open "border sliding left escape setup" left
MARK_ESC=$(wc -l < "$LOG")
move_pointer "$DOTS_X" "$DOTS_Y"
call "$HOOK.PointerClick" "$DOTS_X" "$DOTS_Y" 1
wait_log_since "$LOG" "$MARK_ESC" 'compact popup [0-9]+ open' 3 || true
check 'reopened border sliding dots show the compact popup' \
    "$([ "$(popup_count)" = 1 ] && echo 1 || echo 0)" \
    "count=$(popup_count)"
POPUP_RECT=$(popup_rect)
read -r PX PY PW PH <<<"$POPUP_RECT"
move_pointer $((PX + PW / 2)) $((PY + PH / 2))
sleep 0.2
call "$HOOK.Key" 65307
wait_log_since "$LOG" "$MARK_ESC" 'compact popup [0-9]+ close' 3 || true
wait_bar False
wait_hidden True
check 'Escape closes the compact popup on the tiled bar' \
    "$([ "$(popup_count)" = 0 ] &&
        tail -n +$((MARK_ESC + 1)) "$LOG" |
            grep -q 'compact popup .* close' && echo 1 || echo 0)" \
    "count=$(popup_count)"
check 'the tiled bar retracts after Escape closes the popup' \
    "$([ "$(bar_visible)" = False ] && [ "$(bar_hidden)" = True ] &&
        echo 1 || echo 0)" \
    "visible=$(bar_visible) hidden=$(bar_hidden)"

# Reopen the popup and click an action button with the pointer.
check_sliding_open "border sliding left action setup" left
MARK_ACTION=$(wc -l < "$LOG")
move_pointer "$DOTS_X" "$DOTS_Y"
call "$HOOK.PointerClick" "$DOTS_X" "$DOTS_Y" 1
wait_log_since "$LOG" "$MARK_ACTION" 'compact popup [0-9]+ open' 3 || true
check 'the compact popup exists for pointer action selection' \
    "$([ "$(popup_count)" = 1 ] && echo 1 || echo 0)" \
    "count=$(popup_count)"
LEFT_BTN=$(popup_button_center 'Untile left')
check 'the compact popup exposes the left action button' \
    "$([ -n "$LEFT_BTN" ] && echo 1 || echo 0)" \
    "buttons=$(field 'str([b.get("accessible_name") for p in d.get("compact_popups", []) for b in p.get("buttons", [])])')"
read -r ACT_X ACT_Y <<<"${LEFT_BTN:-0 0}"
move_pointer "$ACT_X" "$ACT_Y"
sleep 0.2
call "$HOOK.PointerClick" "$ACT_X" "$ACT_Y" 1
wait_log_since "$LOG" "$MARK_ACTION" 'compact popup [0-9]+ action left' 3 || true
wait_state none
check 'the border sliding popup pointer action restores floating' \
    "$([ "$(tile_state)" = none ] && [ "$(popup_count)" = 0 ] &&
        tail -n +$((MARK_ACTION + 1)) "$LOG" |
            grep -q 'compact popup .* action left' && echo 1 || echo 0)" \
    "tile_state=$(tile_state) count=$(popup_count)"
prepare_floating
check 'floating border keeps its reserved strip with the sliding setting' \
    "$([ "$(bar_visible)" = True ] && [ "$(bar_hidden)" = False ] &&
        [ "$(dots)" = "True 3" ] && echo 1 || echo 0)" \
    "visible=$(bar_visible) hidden=$(bar_hidden) dots=$(dots)"

# Dragging the revealed slim strip (including its dots handle) breaks the tile
# back to a normally reserved floating border window, preserving the pointer
# anchor on the bar.
start_tile left
check_sliding_geometry "border sliding left drag setup" left
drag_open_tile_bar_to_center left
check_drag_break 'border sliding tile drag'
prepare_floating
check_floating_reserved_at 'border sliding move after break' 100 200
start_tile left
restore_tile left
check_floating_reserved_at 'border sliding restore after break' 100 200
prepare_floating

echo "== live setting changes during normal retract animations =="
for spec in "sliding inherit sliding" \
    "capsule sliding inherit" \
    "hover-transparent inherit sliding"; do
    read -r MODE_MODE MODE_FROM MODE_TO <<<"$spec"
    set_setting "$MODE_FROM"
    set_chrome_mode "$MODE_MODE"
    prepare_floating
    wait_bar False
    read -r RX RY RW RH <<<"$(rect)"
    check "$MODE_MODE normal window starts with its titlebar retracted" \
        "$([ "$(bar_visible)" = False ] && echo 1 || echo 0)" \
        "visible=$(bar_visible)"
    move_pointer $((RX + RW / 2)) $((RY + 2))
    wait_bar True
    sleep 0.25
    check "$MODE_MODE normal hover opens its retractable titlebar" \
        "$([ "$(bar_visible)" = True ] && echo 1 || echo 0)" \
        "visible=$(bar_visible)"
    RETRACT_RESULT=$STATE/retract-setting-$MODE_MODE.out
    gdbus call --session --dest org.gnome.Shell --object-path "$HOOK_PATH" \
        --method "$HOOK.SetMaximizedTitlebarModeOnRetract" \
        "$MODE_TO" 2000 >"$RETRACT_RESULT" 2>&1 &
    RETRACT_CHANGE_PID=$!
    move_pointer $((RX + RW / 2)) $((RY + RH / 2))
    wait "$RETRACT_CHANGE_PID" 2>/dev/null || true
    check "$MODE_MODE setting change lands during the retract animation" \
        "$(grep -q 'true' "$RETRACT_RESULT" && echo 1 || echo 0)" \
        "result=$(cat "$RETRACT_RESULT" 2>/dev/null)"
    wait_bar False
    wait_field TRANSITION_QUIET 5 \
        'next(1 if not f.get("mode_transition") or not any(bool(v) for v in f.get("mode_transition", {}).values()) else 0 for f in d.get("frames", []) if f.get("title") == "probe-topstrip")' \
        1 >/dev/null 2>&1 || true
    sleep 0.2
    check "$MODE_MODE bar recovers hidden and quiescent after the setting change" \
        "$([ "$(bar_visible)" = False ] && [ "$(transition_quiet)" = 1 ] &&
            [ "$(field 'next((f.get("maximized_titlebar_mode") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "")')" = "$MODE_TO" ] &&
            echo 1 || echo 0)" \
        "visible=$(bar_visible) transition=$(field 'next(str(f.get("mode_transition")) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")') setting=$(field 'next((f.get("maximized_titlebar_mode") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "")')"
    # The bar must still respond to hover after the interrupted retract.
    move_pointer $((RX + RW / 2)) $((RY + 2))
    wait_bar True
    sleep 0.2
    check "$MODE_MODE bar is responsive after the setting change" \
        "$([ "$(bar_visible)" = True ] && echo 1 || echo 0)" \
        "visible=$(bar_visible)"
    move_pointer $((RX + RW / 2)) $((RY + RH / 2))
    wait_bar False
    sleep 0.2
    check "$MODE_MODE bar retracts again after the setting change" \
        "$([ "$(bar_visible)" = False ] && echo 1 || echo 0)" \
        "visible=$(bar_visible)"
done

echo "== live setting change on non-configurable tiled mode =="
set_setting inherit
set_chrome_mode sliding
prepare_floating
start_tile left
read -r TX TY TW TH <<<"$(tile_expectation left)"
TILED_SLIDING="$TX $TY $TW $TH"
check 'sliding mode tile starts full-T with a hidden normal bar' \
    "$([ "$(rect)" = "$TILED_SLIDING" ] &&
        [ "$(bar_visible)" = False ] &&
        [ "$(field 'next(bool(f.get("tiled_titlebar_override")) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")')" = False ] &&
        echo 1 || echo 0)" \
    "rect=$(rect) expected=$TILED_SLIDING visible=$(bar_visible) override=$(field 'next(bool(f.get("tiled_titlebar_override")) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")')"
set_setting sliding
sleep 0.3
check 'changing the setting on a non-configurable tile keeps its normal geometry' \
    "$([ "$(rect)" = "$TILED_SLIDING" ] &&
        [ "$(bar_visible)" = False ] &&
        [ "$(field 'next(bool(f.get("tiled_titlebar_override")) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")')" = False ] &&
        [ "$(field 'next((f.get("tiled_titlebar_behavior") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "")')" = sliding ] &&
        echo 1 || echo 0)" \
    "rect=$(rect) visible=$(bar_visible) override=$(field 'next(bool(f.get("tiled_titlebar_override")) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")') behavior=$(field 'next((f.get("tiled_titlebar_behavior") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "")')"
set_setting inherit
sleep 0.3
check 'restoring inherit on a non-configurable tile keeps its normal geometry' \
    "$([ "$(rect)" = "$TILED_SLIDING" ] &&
        [ "$(bar_visible)" = False ] &&
        [ "$(field 'next(bool(f.get("tiled_titlebar_override")) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")')" = False ] &&
        echo 1 || echo 0)" \
    "rect=$(rect) visible=$(bar_visible) override=$(field 'next(bool(f.get("tiled_titlebar_override")) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")')"
move_pointer $((TX + TW / 2)) $((TY + 2))
wait_bar True
sleep 0.2
check 'the non-configurable tile bar still opens on hover after setting changes' \
    "$([ "$(bar_visible)" = True ] && echo 1 || echo 0)" \
    "visible=$(bar_visible)"
move_pointer $((TX + TW / 2)) $((TY + TH - 50))
wait_bar False
wait_field TRANSITION_QUIET 5 \
    'next(1 if not f.get("mode_transition") or not any(bool(v) for v in f.get("mode_transition", {}).values()) else 0 for f in d.get("frames", []) if f.get("title") == "probe-topstrip")' \
    1 >/dev/null 2>&1 || true
check 'the non-configurable tile bar retracts normally after setting changes' \
    "$([ "$(bar_visible)" = False ] && [ "$(transition_quiet)" = 1 ] &&
        echo 1 || echo 0)" \
    "visible=$(bar_visible) transition=$(field 'next(str(f.get("mode_transition")) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")')"
restore_tile left
prepare_floating

echo "== wide right-tile hover-sliding break drag =="
call "$HOOK.WindowClose" "$TITLE"
sleep 0.3
set_setting sliding
set_chrome_mode always
spawn_group env GDK_BACKEND=wayland WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    SSD_DECORATION_TEST_NAME="$WIDE_TITLE" \
    SSD_DECORATION_TEST_WIDTH=914 \
    SSD_DECORATION_TEST_HEIGHT=420 \
    "$CLIENT" >"$STATE/probe-wide.log" 2>&1
# shellcheck disable=SC2034  # wait_field assigns through its nameref
WIDE_WINDOWS=0
wait_field WIDE_WINDOWS 10 \
    'sum(1 for w in d.get("windows", []) if w.get("title") == "probe-wide")' \
    1 >/dev/null 2>&1 || true
wait_log_contains "$LOG" '\[window-tweaks\] decorate .* "probe-wide"' 5 \
    >/dev/null 2>&1 || true
check 'the wide probe window appeared and was decorated' \
    "$([ "${WIDE_WINDOWS:-0}" = 1 ] &&
        grep -qE 'decorate .* "probe-wide"' "$LOG" && echo 1 || echo 0)" \
    "windows=${WIDE_WINDOWS:-0}"
wide_prepare_floating
read -r WIDE_FX WIDE_FY WIDE_W WIDE_H <<<"$(wide_rect)"
check 'the wide probe starts floating wider than a half target' \
    "$([ "$WIDE_W" = 914 ] && [ "$WIDE_W" -gt $((AW / 2)) ] &&
        [ "$WIDE_FX" = 100 ] && [ "$WIDE_FY" = 200 ] &&
        echo 1 || echo 0)" \
    "rect=$WIDE_FX,$WIDE_FY ${WIDE_W}x$WIDE_H half=$((AW / 2))"
BAR=37
HALF=$((AW / 2))
RIGHT_X=$((AX + HALF))
RIGHT_W=$((AW - HALF))
wide_menu_action 'Tile Right'
wait_field WIDE_TILE_STATE 5 \
    'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-wide"), "none")' \
    right >/dev/null 2>&1 || true
move_pointer 500 500
sleep 0.3
check 'the wide probe enters the right owned tile with a hidden bar' \
    "$([ "$(wide_tile_state)" = right ] &&
        [ "$(wide_rect)" = "$RIGHT_X $AY $RIGHT_W $AH" ] &&
        [ "$(wide_bar_visible)" = False ] && [ "$(wide_bar_hidden)" = True ] &&
        echo 1 || echo 0)" \
    "state=$(wide_tile_state) rect=$(wide_rect) expected=$RIGHT_X $AY $RIGHT_W $AH visible=$(wide_bar_visible) hidden=$(wide_bar_hidden)"
open_x=$((RIGHT_X + RIGHT_W / 2))
open_y=$((AY + 2))
move_pointer "$open_x" "$open_y"
wait_field WIDE_BAR 5 \
    'next(str(f.get("titlebar_visible")) for f in d.get("frames", []) if f.get("title") == "probe-wide")' \
    True >/dev/null 2>&1 || true
sleep 0.3
check 'the wide right tile reveals its bar on top-edge hover' \
    "$([ "$(wide_bar_visible)" = True ] && [ "$(wide_bar_hidden)" = False ] &&
        [ "$(wide_bar_rect)" = "$RIGHT_X $AY $RIGHT_W $BAR" ] &&
        echo 1 || echo 0)" \
    "visible=$(wide_bar_visible) hidden=$(wide_bar_hidden) bar=$(wide_bar_rect) expected=$RIGHT_X $AY $RIGHT_W $BAR"
# Press near the middle of the right tile's bar. The floating width is wider
# than the half target, so its restored x is clamped by Mutter to the work-area
# right edge; the drag baseline must use that actual x rather than the old
# tile origin, or the first motion jumps horizontally.
WIDE_PRESS_X=$((RIGHT_X + RIGHT_W / 2))
WIDE_PRESS_Y=$((AY + BAR / 2))
WIDE_BREAK_REQ_X=$RIGHT_X
WIDE_MAX_X=$((AX + AW - WIDE_W))
WIDE_BREAK_X=$WIDE_BREAK_REQ_X
[ "$WIDE_BREAK_X" -gt "$WIDE_MAX_X" ] && WIDE_BREAK_X=$WIDE_MAX_X
WIDE_BREAK_Y=$((AY + BAR))
WIDE_ANCHOR_X=$((WIDE_PRESS_X - WIDE_BREAK_X))
WIDE_ANCHOR_Y=$((WIDE_PRESS_Y - AY))
WIDE_DRAG_MARK=$(wc -l < "$LOG")
move_pointer "$WIDE_PRESS_X" "$WIDE_PRESS_Y"
sleep 0.15
call "$HOOK.PointerButton" 1 true
sleep 0.2
WIDE_STEP_X=$((WIDE_PRESS_X - 12))
WIDE_STEP_Y=$WIDE_PRESS_Y
move_pointer "$WIDE_STEP_X" "$WIDE_STEP_Y"
sleep 0.25
WIDE_STEP_RECT=$(wide_rect)
read -r STEP_X STEP_Y STEP_W STEP_H <<<"$WIDE_STEP_RECT"
EXPECT_STEP_X=$((WIDE_BREAK_X + WIDE_STEP_X - WIDE_PRESS_X))
EXPECT_STEP_Y=$((WIDE_BREAK_Y + WIDE_STEP_Y - WIDE_PRESS_Y))
check 'the wide right-tile break stays at the clamped work-area origin' \
    "$([ "$STEP_W" = "$WIDE_W" ] && [ "$STEP_H" = "$WIDE_H" ] &&
        [ "$STEP_X" -ge "$EXPECT_STEP_X" ] && [ "$STEP_X" -le $((WIDE_BREAK_X + 1)) ] &&
        [ "$STEP_Y" = "$EXPECT_STEP_Y" ] &&
        echo 1 || echo 0)" \
    "rect=$WIDE_STEP_RECT expected_range_x=$EXPECT_STEP_X..$((WIDE_BREAK_X + 1)) break_x=$WIDE_BREAK_X"
check 'the wide right-tile first motion keeps the pointer over the titlebar' \
    "$([ "$(wide_bar_visible)" = True ] && [ "$(wide_bar_hidden)" = False ] &&
        [ "$STEP_X" -le "$WIDE_STEP_X" ] &&
        [ "$WIDE_STEP_X" -lt $((STEP_X + STEP_W)) ] &&
        [ "$WIDE_STEP_Y" -ge $((STEP_Y - BAR)) ] &&
        [ "$WIDE_STEP_Y" -lt "$STEP_Y" ] &&
        echo 1 || echo 0)" \
    "client=$STEP_X,$STEP_Y pointer=$WIDE_STEP_X,$WIDE_STEP_Y bar_y=$((STEP_Y - BAR))..$STEP_Y visible=$(wide_bar_visible)"
WIDE_STALE_X=$(tail -n +$((WIDE_DRAG_MARK + 1)) "$LOG" |
    sed -n 's/.*\] layout [0-9]* always \([0-9-]*\),.*/\1/p' |
    awk -v max=$((WIDE_BREAK_X + 1)) -v origin="$RIGHT_X" \
        '$1 > max && $1 != origin { print $1; exit }')
check 'the wide right-tile drag never jumps toward the stale tile origin' \
    "$([ -z "$WIDE_STALE_X" ] && echo 1 || echo 0)" \
    "jump_x=${WIDE_STALE_X:-none} break_x=$WIDE_BREAK_X origin_x=$RIGHT_X"
# Continue the drag to the middle of the work area and release.
WIDE_END_X=$((AX + AW / 2))
WIDE_END_Y=$((AY + AH / 3))
for step in 2 3 4 5 6 7 8; do
    move_pointer \
        $((WIDE_STEP_X + (WIDE_END_X - WIDE_STEP_X) * step / 8)) \
        $((WIDE_STEP_Y + (WIDE_END_Y - WIDE_STEP_Y) * step / 8))
    sleep 0.08
done
call "$HOOK.PointerButton" 1 false
sleep 1.1
wait_field WIDE_TILE_STATE 5 \
    'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-wide"), "none")' \
    none >/dev/null 2>&1 || true
WIDE_EXPECT_X=$((WIDE_BREAK_X + WIDE_END_X - WIDE_PRESS_X))
WIDE_EXPECT_Y=$((WIDE_BREAK_Y + WIDE_END_Y - WIDE_PRESS_Y))
WIDE_FINAL_RECT=$(wide_rect)
read -r WIDE_ACT_X WIDE_ACT_Y WIDE_ACT_W WIDE_ACT_H <<<"$WIDE_FINAL_RECT"
check 'the wide right-tile drag breaks the tile at the pointer position' \
    "$([ "$(wide_tile_state)" = none ] &&
        [ "$WIDE_FINAL_RECT" = "$WIDE_EXPECT_X $WIDE_EXPECT_Y $WIDE_W $WIDE_H" ] &&
        echo 1 || echo 0)" \
    "state=$(wide_tile_state) rect=$WIDE_FINAL_RECT expected=$WIDE_EXPECT_X $WIDE_EXPECT_Y $WIDE_W $WIDE_H"
check 'the wide right-tile drag keeps the pointer anchor and reserved titlebar' \
    "$([ "$(wide_bar_visible)" = True ] && [ "$(wide_bar_hidden)" = False ] &&
        [ "$(wide_frame_rect)" = "$WIDE_EXPECT_X $((WIDE_EXPECT_Y - BAR)) $WIDE_W $((WIDE_H + BAR))" ] &&
        [ "$(wide_bar_rect)" = "$WIDE_EXPECT_X $((WIDE_EXPECT_Y - BAR)) $WIDE_W $BAR" ] &&
        [ "$((WIDE_END_X - WIDE_ACT_X))" = "$WIDE_ANCHOR_X" ] &&
        [ "$((WIDE_END_Y - (WIDE_ACT_Y - BAR)))" = "$WIDE_ANCHOR_Y" ] &&
        echo 1 || echo 0)" \
    "frame=$(wide_frame_rect) bar=$(wide_bar_rect) client=$WIDE_FINAL_RECT size=${WIDE_ACT_W}x${WIDE_ACT_H} anchor=$((WIDE_END_X - WIDE_ACT_X)),$((WIDE_END_Y - (WIDE_ACT_Y - BAR))) expected=$WIDE_ANCHOR_X,$WIDE_ANCHOR_Y"
check 'the wide right-tile break restores every resize handle' \
    "$([ "$(wide_handles)" = "['nw', 'n', 'ne', 'w', 'e', 'sw', 's', 'se']" ] &&
        echo 1 || echo 0)" "handles=$(wide_handles)"
# The next move and restore must keep the wide reserved geometry consistent.
wide_prepare_floating
check 'the wide probe moves with its reserved titlebar after the break' \
    "$([ "$(wide_rect)" = "100 200 $WIDE_W $WIDE_H" ] &&
        [ "$(wide_frame_rect)" = "100 $((200 - BAR)) $WIDE_W $((WIDE_H + BAR))" ] &&
        [ "$(wide_bar_rect)" = "100 $((200 - BAR)) $WIDE_W $BAR" ] &&
        [ "$(wide_bar_visible)" = True ] && [ "$(wide_bar_hidden)" = False ] &&
        echo 1 || echo 0)" \
    "rect=$(wide_rect) frame=$(wide_frame_rect) bar=$(wide_bar_rect)"
wide_menu_action 'Tile Right'
wait_field WIDE_TILE_STATE 5 \
    'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-wide"), "none")' \
    right >/dev/null 2>&1 || true
wide_menu_action 'Tile Right'
wait_field WIDE_TILE_STATE 5 \
    'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-wide"), "none")' \
    none >/dev/null 2>&1 || true
move_pointer 500 500
sleep 0.3
check 'the wide probe restore keeps the moved floating reserved geometry' \
    "$([ "$(wide_tile_state)" = none ] &&
        [ "$(wide_rect)" = "100 200 $WIDE_W $WIDE_H" ] &&
        [ "$(wide_frame_rect)" = "100 $((200 - BAR)) $WIDE_W $((WIDE_H + BAR))" ] &&
        [ "$(wide_bar_rect)" = "100 $((200 - BAR)) $WIDE_W $BAR" ] &&
        [ "$(wide_bar_visible)" = True ] && [ "$(wide_bar_hidden)" = False ] &&
        echo 1 || echo 0)" \
    "state=$(wide_tile_state) rect=$(wide_rect) frame=$(wide_frame_rect) bar=$(wide_bar_rect)"
call "$HOOK.WindowClose" "$WIDE_TITLE"
sleep 0.3

"${GSETTINGS[@]}" reset \
    org.gnome.shell.extensions.window-tweaks maximized-titlebar-mode
"${GSETTINGS[@]}" reset \
    org.gnome.shell.extensions.window-tweaks chrome-mode
sleep 0.3

echo
status=0
finish_checks "$STATE" || status=1
exit "$status"
