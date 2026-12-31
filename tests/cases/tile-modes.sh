#!/bin/bash
# Tile-modes case: extension-owned maximize and left/right tiling in every
# chrome mode.
#
# Managed SSD frames own their tile state: native Mutter maximize/tile
# requests and client-edge drag gestures are normalized back into the owned
# state with no native flags kept. The outer target T is the monitor work area
# (maximized) or its exact floor/remainder halves (left/right). Reserved modes
# inset the client below the titlebar strip inside T; overlay modes keep the
# client at T and reveal their titlebar normally. Tiles are square, drop the
# content effect and expose no resize handles.
#
# For every chrome mode the case checks
#   * a normal window at the work-area top keeps its mode geometry
#   * a managed titlebar drag to the left edge previews and tiles the left half
#     even when Mutter's tile shortcuts are unbound
#   * dragging a tiled titlebar away breaks back to floating at the original
#     size with its resize handles restored
#   * a native left/right client drag is normalized into the owned state:
#     exact target client/frame rect, cleared Mutter flags, square/effect off,
#     no resize handles and no edge resizing
#   * keyboard tile shortcuts normalize to the owned state and toggle back
#   * native maximize requests own the max state and restore through the
#     window menu
#
# It also checks the compact border popup's split action and that CSD/untagged
# windows keep Mutter's native maximize and window menu.
#
# Preconditions: gjs with GTK4 GI bindings, ssd-decoration-proxy build, private
# GNOME Shell with the extension under test.
# Run directly with: tests/cases/tile-modes.sh
# or: tests/smoke-test.sh --case tile-modes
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

fixture_init ssd-tile
fixture_prepare_theme_shell

SCHEMA_DIR=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
GSETTINGS=(gsettings --schemadir "$SCHEMA_DIR")
# A known reserved strip keeps the client press point below the frame strip.
"${GSETTINGS[@]}" set \
    org.gnome.shell.extensions.window-tweaks titlebar-height 37

TITLE=probe-topstrip
WARMED=0
PROBE_SEQ=0
# Whether the active mode reserves a strip above the client (always, border)
# instead of floating its bar over the client top edge.
STRIP_ABOVE=1
BAR=37
MODE=
AX=0
AY=0
AW=0
AH=0

rect() {
    field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-topstrip")'
}

work_area() {
    field 'next("%d %d %d %d" % (f["work_area"]["x"], f["work_area"]["y"], f["work_area"]["width"], f["work_area"]["height"]) for f in d.get("frames", []) if f["title"] == "probe-topstrip")'
}

frame_rect() {
    field 'next("%d %d %d %d" % (f["x"], f["y"], f["width"], f["height"]) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")'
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

anchor() {
    field 'next((f.get("half_anchor") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), None)'
}

snap_preview_visible() {
    field 'next((bool(f.get("snap_preview_visible", False)) for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), False)'
}

handles() {
    field 'str([h["cursor"] for h in next((f.get("resize_handles", []) for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), []) if h["visible"]])'
}

bar_height() {
    field 'next((f.get("titlebar_height") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), 0)'
}

frame_style() {
    field 'next((f.get("style", "") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "")'
}

effects() {
    field 'next(w.get("effect_count", -1) for w in d.get("windows", []) if w["title"] == "probe-topstrip")'
}

tile_flags() {
    field 'next("%s %s %s" % (w["maximized_horizontally"], w["maximized_vertically"], w.get("tile_match")) for w in d.get("windows", []) if w["title"] == "probe-topstrip")'
}

start_probe() {
    PROBE_SEQ=$((PROBE_SEQ + 1))
    spawn_group env GDK_BACKEND=wayland WAYLAND_DISPLAY="$PROXY_DISPLAY" \
        TOPSTRIP_PROBE_LOG="$STATE/events-$PROBE_SEQ.log" \
        TOPSTRIP_BEGIN_MOVE=1 \
        gjs -m "$ROOT/tests/clients/topstrip-probe.gjs" \
        >"$STATE/client-$PROBE_SEQ.log" 2>&1
    local count=0
    wait_field count 10 'len(d["windows"])' 1 || true
    wait_log_contains "$LOG" '\[window-tweaks\] decorate' 5 || true
    call "$HOOK.WindowMove" "$TITLE" 100 200
    if [ "$WARMED" = 0 ]; then
        call "$HOOK.Focus" "$TITLE"
        call "$HOOK.Warmup"
        call "$HOOK.Key" 65307
        WARMED=1
    fi
    call "$HOOK.Focus" "$TITLE"
    call "$HOOK.PointerMove" 500 500
    sleep 0.4
}

stop_probe() {
    call "$HOOK.WindowClose" "$TITLE"
    local count=1
    wait_field count 5 'len(d["windows"])' 0 >/dev/null 2>&1 || true
    : "$count"
    sleep 0.3
}

refresh_work_area() {
    read -r AX AY AW AH <<<"$(work_area)"
    BAR=$(bar_height)
}

away_pointer() {
    move_pointer 500 500
    sleep 0.4
}

# gdbus parses a negative coordinate as an option, so clamp the injected
# pointer positions to the stage before calling the hook.
move_pointer() {
    local px=$1 py=$2
    [ "$px" -lt 0 ] && px=0
    [ "$py" -lt 0 ] && py=0
    call "$HOOK.PointerMove" "$px" "$py"
}

# Open the Shell window menu for the probe and activate one entry by label.
menu_action() {
    local item=$1
    call "$HOOK.ShowWindowMenu" "$TITLE"
    sleep 0.4
    call "$HOOK.ActivateWindowMenuItem" "$item"
    sleep 0.2
    call "$HOOK.Key" 65307
    sleep 0.8
}

# Restore the owned tile state through the window menu.
restore_tile() {
    local state
    state=$(tile_state)
    case "$state" in
        maximized) menu_action 'Restore' ;;
        left) menu_action 'Tile Left' ;;
        right) menu_action 'Tile Right' ;;
        *) return 0 ;;
    esac
    wait_field TILE_STATE 4 \
        'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "none")' \
        'none' >/dev/null 2>&1 || true
}

# Drag the client's top strip to a monitor edge and release. Mutter owns the
# move grab and requests a native tile; the extension normalizes it.
drag_to_side() {
    local side=$1
    local x y w ax aw
    read -r x y w _ <<<"$(rect)"
    read -r ax _ aw _ <<<"$(work_area)"
    move_pointer $((x + w / 2)) $((y + 20))
    sleep 0.3
    call "$HOOK.PointerButton" 1 true
    sleep 0.3
    if [ "$side" = left ]; then
        local step
        for step in 60 120 200 320 480 640; do
            move_pointer $((x + w / 2 - step)) 300
            sleep 0.1
        done
        move_pointer $((ax + 2)) 300
    else
        local step
        for step in 60 120 200 320 480 640; do
            move_pointer $((x + w / 2 + step)) 300
            sleep 0.1
        done
        move_pointer $((ax + aw - 2)) 300
    fi
    sleep 0.5
    call "$HOOK.PointerButton" 1 false
    sleep 1.1
}

# The frame's own titlebar is the drag surface in every mode. Reserved modes
# keep the bar above the client; overlay modes reveal it over the top edge.
start_titlebar_drag() {
    local x y w px py
    read -r x y w _ <<<"$(rect)"
    px=$((x + w / 2))
    if [ "$STRIP_ABOVE" = 1 ]; then
        py=$((y - BAR / 2))
        move_pointer "$px" "$py"
    else
        move_pointer "$px" $((y + 2))
        sleep 0.6
        py=$((y + 18))
        move_pointer "$px" "$py"
    fi
    sleep 0.2
    call "$HOOK.PointerButton" 1 true
    sleep 0.2
}

# Drag the extension titlebar to the left edge and hold the button there;
# PREVIEW_VISIBLE records whether the frame drew its own half preview.
drag_titlebar_to_left_hold() {
    local x y w ax aw mid target step
    read -r x y w _ <<<"$(rect)"
    read -r ax _ aw _ <<<"$(work_area)"
    start_titlebar_drag
    mid=$((x + w / 2))
    target=$((ax + 2))
    for step in 2 3 4 5 6 7 8; do
        move_pointer $((mid + (target - mid) * step / 8)) $((y + 20))
        sleep 0.1
    done
    move_pointer "$target" $((y + 20))
    sleep 0.4
    PREVIEW_VISIBLE=$(snap_preview_visible)
}

release_titlebar_drag() {
    call "$HOOK.PointerButton" 1 false
    sleep 1.1
}

drag_titlebar_to_left() {
    drag_titlebar_to_left_hold
    release_titlebar_drag
}

# Grab a tiled titlebar and drag it into the middle of the work area. The
# owned tile breaks on the first motion and drops floating at its saved size.
drag_tile_to_center() {
    local x y w target_x target_y mid_x mid_y step
    start_titlebar_drag
    read -r x y w _ <<<"$(rect)"
    target_x=$((AX + AW / 2))
    target_y=$((AY + AH / 2))
    mid_x=$((x + w / 2))
    mid_y=$((y + 20))
    for step in 2 3 4 5 6 7 8; do
        move_pointer \
            $((mid_x + (target_x - mid_x) * step / 8)) \
            $((mid_y + (target_y - mid_y) * step / 8))
        sleep 0.08
    done
    release_titlebar_drag
}

check_square() {
    local label=$1 style
    style=$(frame_style)
    check "$label" \
        "$(printf '%s\n' "$style" |
            grep -qF 'border-radius: 0px 0px 0px 0px;' &&
            echo 1 || echo 0)" "$style"
}

check_tiled_chrome() {
    local label=$1
    check "$label chrome has no outside shadow pads" \
        "$(field 'next(1 if f.get("chrome") and f["chrome"].get("pads") and all(v == 0 for v in f["chrome"]["pads"].values()) else 0 for f in d.get("frames", []) if f.get("title") == "probe-topstrip")')" \
        1
    check "$label chrome frame stays inside the target" \
        "$(field "next(1 if f.get('chrome') and f['chrome'].get('frame') and f['chrome']['frame']['x'] >= $TILE_TX and f['chrome']['frame']['y'] >= $TILE_TY and f['chrome']['frame']['x'] + f['chrome']['frame']['width'] <= $TILE_TX + $TILE_TW and f['chrome']['frame']['y'] + f['chrome']['frame']['height'] <= $TILE_TY + $TILE_TH else 0 for f in d.get('frames', []) if f.get('title') == 'probe-topstrip')")" \
        1
}

check_rounded() {
    local label=$1 style
    style=$(frame_style)
    check "$label" \
        "$(printf '%s\n' "$style" |
            grep -qE 'border-radius: (0|1|2)px (0|1|2)px (0|1|2)px (0|1|2)px;' &&
            echo 0 || echo 1)" "$style"
}

check_cleared_flags() {
    local label=$1
    check "$label" \
        "$(tile_flags | grep -q '^False False None$' && echo 1 || echo 0)" \
        "flags=$(tile_flags)"
}

check_floating_restored() {
    local label=$1 expected_w=$2 expected_h=$3 expected_visible=$4
    check "restoring $label clears the owned tile" \
        "$([ "$(tile_state)" = none ] && echo 1 || echo 0)" \
        "tile_state=$(tile_state)"
    check_cleared_flags "restoring $label leaves no native tile flags"
    read -r _ _ rw rh <<<"$(rect)"
    check "restoring $label keeps the floating size" \
        "$([ "$rw" = "$expected_w" ] && [ "$rh" = "$expected_h" ] &&
            echo 1 || echo 0)" \
        "size=${rw}x${rh} expected=${expected_w}x${expected_h}"
    check "restoring $label restores every resize handle" \
        "$([ "$(handles)" = "['nw', 'n', 'ne', 'w', 'e', 'sw', 's', 'se']" ] &&
            echo 1 || echo 0)" "handles=$(handles)"
    check_rounded "restoring $label restores the rounded frame"
    check "restoring $label reattaches the content effect" \
        "$([ "$(effects)" -ge 1 ] && echo 1 || echo 0)" \
        "effects=$(effects)"
    check "restoring $label shows the titlebar per mode" \
        "$([ "$(bar_visible)" = "$expected_visible" ] && echo 1 || echo 0)" \
        "titlebar_visible=$(bar_visible) expected=$expected_visible"
}

check_tile() {
    local side=$1 expected_visible=$2
    local tx tw cy ch expected_client expected_frame
    TILE_TX=
    TILE_TY=
    TILE_TW=
    TILE_TH=
    if [ "$side" = left ]; then
        tx=$AX
        tw=$((AW / 2))
    else
        tx=$((AX + AW / 2))
        tw=$((AW - AW / 2))
    fi
    cy=$AY
    ch=$AH
    if [ "$STRIP_ABOVE" = 1 ]; then
        cy=$((AY + BAR))
        ch=$((AH - BAR))
    fi
    expected_client="$tx $cy $tw $ch"
    expected_frame="$tx $AY $tw $AH"
    TILE_TX=$tx
    TILE_TY=$AY
    TILE_TW=$tw
    TILE_TH=$AH
    check "the $MODE $side tile client stays inside the exact target" \
        "$([ "$(rect)" = "$expected_client" ] && echo 1 || echo 0)" \
        "rect=$(rect) expected=$expected_client"
    check "the $MODE $side tile frame fits the target" \
        "$([ "$(frame_rect)" = "$expected_frame" ] && echo 1 || echo 0)" \
        "frame=$(frame_rect) expected=$expected_frame"
    check "the $MODE $side tile target matches the work area" \
        "$([ "$(tile_target)" = "$expected_frame" ] && echo 1 || echo 0)" \
        "target=$(tile_target) expected=$expected_frame"
    check "the $MODE $side tile reports the owned $side state" \
        "$([ "$(tile_state)" = "$side" ] && echo 1 || echo 0)" \
        "tile_state=$(tile_state)"
    check "the $MODE $side tile is extension-managed" \
        "$([ "$(tile_managed)" = True ] && echo 1 || echo 0)" \
        "tile_managed=$(tile_managed)"
    check "the $MODE $side tile reports the $side anchor" \
        "$([ "$(anchor)" = "$side" ] && echo 1 || echo 0)" \
        "anchor=$(anchor)"
    check_cleared_flags "the $MODE $side tile clears Mutter's flags"
    check_square "the $MODE $side tile draws a square frame"
    check "the $MODE $side tile drops the content effect" \
        "$([ "$(effects)" = 0 ] && echo 1 || echo 0)" \
        "effects=$(effects)"
    check "the $MODE $side tile hides every resize handle" \
        "$([ "$(handles)" = "[]" ] && echo 1 || echo 0)" \
        "handles=$(handles)"
    check "the $MODE $side tile keeps the titlebar decision visible" \
        "$([ "$(bar_hidden)" = False ] && echo 1 || echo 0)" \
        "titlebar_hidden=$(bar_hidden)"
    check "the $MODE $side tile shows its titlebar per mode" \
        "$([ "$(bar_visible)" = "$expected_visible" ] && echo 1 || echo 0)" \
        "titlebar_visible=$(bar_visible) expected=$expected_visible"
    if [ "$STRIP_ABOVE" = 1 ]; then
        check "the $MODE $side tile keeps the titlebar inside the target" \
            "$(field "next(1 if f.get('titlebar_visible') and f.get('titlebar_stage_y') == $AY and f.get('titlebar_x') == $tx and f.get('titlebar_width') == $tw else 0 for f in d.get('frames', []) if f.get('title') == '$TITLE')")" \
            1
    fi
    check_tiled_chrome "the $MODE $side tile" "$expected_frame"
}

check_maximized_tile() {
    local expected_visible=$1
    local cy ch expected_client expected_frame
    TILE_TX=
    TILE_TY=
    TILE_TW=
    TILE_TH=
    cy=$AY
    ch=$AH
    if [ "$STRIP_ABOVE" = 1 ]; then
        cy=$((AY + BAR))
        ch=$((AH - BAR))
    fi
    expected_client="$AX $cy $AW $ch"
    expected_frame="$AX $AY $AW $AH"
    TILE_TX=$AX
    TILE_TY=$AY
    TILE_TW=$AW
    TILE_TH=$AH
    check "the $MODE maximized tile client stays inside the work area" \
        "$([ "$(rect)" = "$expected_client" ] && echo 1 || echo 0)" \
        "rect=$(rect) expected=$expected_client"
    check "the $MODE maximized tile frame fills the work area" \
        "$([ "$(frame_rect)" = "$expected_frame" ] && echo 1 || echo 0)" \
        "frame=$(frame_rect) expected=$expected_frame"
    check "the $MODE maximized tile target is the work area" \
        "$([ "$(tile_target)" = "$expected_frame" ] && echo 1 || echo 0)" \
        "target=$(tile_target) expected=$expected_frame"
    check "the $MODE maximized tile reports the owned max state" \
        "$([ "$(tile_state)" = maximized ] && echo 1 || echo 0)" \
        "tile_state=$(tile_state)"
    check "the $MODE maximized tile is extension-managed" \
        "$([ "$(tile_managed)" = True ] && echo 1 || echo 0)" \
        "tile_managed=$(tile_managed)"
    check_cleared_flags "the $MODE maximized tile clears Mutter's flags"
    check_square "the $MODE maximized tile draws a square frame"
    check "the $MODE maximized tile drops the content effect" \
        "$([ "$(effects)" = 0 ] && echo 1 || echo 0)" \
        "effects=$(effects)"
    check "the $MODE maximized tile hides every resize handle" \
        "$([ "$(handles)" = "[]" ] && echo 1 || echo 0)" \
        "handles=$(handles)"
    check "the $MODE maximized tile shows its titlebar per mode" \
        "$([ "$(bar_visible)" = "$expected_visible" ] && echo 1 || echo 0)" \
        "titlebar_visible=$(bar_visible) expected=$expected_visible"
    if [ "$STRIP_ABOVE" = 1 ]; then
        check "the $MODE maximized tile keeps the titlebar in the work area" \
            "$(field "next(1 if f.get('titlebar_visible') and f.get('titlebar_stage_y') == $AY and f.get('titlebar_x') == $AX and f.get('titlebar_width') == $AW else 0 for f in d.get('frames', []) if f.get('title') == '$TITLE')")" \
            1
    fi
    check_tiled_chrome "the $MODE maximized tile" "$expected_frame"
}

# With the tile shortcuts unbound a managed frame still owns its drag snap:
# it previews and tiles the left half instead of deferring to Mutter.
gsettings set org.gnome.mutter.keybindings toggle-tiled-left "[]"
gsettings set org.gnome.mutter.keybindings toggle-tiled-right "[]"
sleep 0.5

echo "== managed drag does not depend on Mutter tile shortcuts =="
MODE=always
STRIP_ABOVE=1
start_probe
refresh_work_area
MARK=$(wc -l < "$LOG")
drag_titlebar_to_left
call "$HOOK.Focus" "$TITLE"
sleep 0.3
check "a managed titlebar drag previews the left half without a shortcut" \
    "$([ "$PREVIEW_VISIBLE" = True ] && echo 1 || echo 0)" \
    "snap_preview_visible=${PREVIEW_VISIBLE:-unknown}"
check "the managed titlebar drag tiles through the owned state" \
    "$([ "$(tile_state)" = left ] && echo 1 || echo 0)" \
    "tile_state=$(tile_state)"
check "the managed titlebar drag logs its owned snap" \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE '\[window-tweaks\] snap left [0-9]+,[0-9]+ [0-9]+x[0-9]+' &&
        echo 1 || echo 0)"
check "the managed titlebar drag never hands off to Mutter" \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q '\[window-tweaks\] handoff' && echo 0 || echo 1)"
away_pointer
check_tile left True
restore_tile
away_pointer
read -r PRE_W PRE_H <<<"$(rect | awk '{print $3, $4}')"
check_floating_restored "the unbound-shortcut tile" "$PRE_W" "$PRE_H" True
stop_probe

# Rebind the tile and maximize shortcuts away from their defaults so the case
# proves keyboard normalization reaches the user's current accelerators.
gsettings set org.gnome.mutter.keybindings toggle-tiled-left \
    "['<Super><Control>Left']"
gsettings set org.gnome.mutter.keybindings toggle-tiled-right \
    "['<Super><Control>Right']"
gsettings set org.gnome.desktop.wm.keybindings toggle-maximized \
    "['<Super><Control>Up']"
sleep 0.5

echo "== keyboard shortcuts normalize into owned tile state =="
MODE=always
STRIP_ABOVE=1
start_probe
refresh_work_area
read -r PRE_W PRE_H <<<"$(rect | awk '{print $3, $4}')"
call "$HOOK.Focus" "$TITLE"
sleep 0.4
MARK=$(wc -l < "$LOG")
call "$HOOK.KeyCombo" 'super+ctrl' 65361
wait_field KEY_STATE 4 \
    'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "none")' \
    left >/dev/null 2>&1 || true
KEY_STATE=$(tile_state)
check "the left tile shortcut enters the owned left state" \
    "$([ "$KEY_STATE" = left ] && echo 1 || echo 0)" \
    "tile_state=${KEY_STATE:-none}"
check "the left shortcut logs the owned transition" \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE '\[window-tweaks\] key toggle-tiled-left [0-9]+ -> left' &&
        echo 1 || echo 0)"
away_pointer
check_tile left True
call "$HOOK.Focus" "$TITLE"
sleep 0.2
call "$HOOK.KeyCombo" 'super+ctrl' 65361
wait_field KEY_STATE 4 \
    'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "none")' \
    none >/dev/null 2>&1 || true
check "pressing the left shortcut again restores the window" \
    "$([ "$(tile_state)" = none ] && echo 1 || echo 0)" \
    "tile_state=$(tile_state)"
away_pointer
check_floating_restored "the keyboard left toggle" "$PRE_W" "$PRE_H" True

call "$HOOK.Focus" "$TITLE"
sleep 0.2
call "$HOOK.KeyCombo" 'super+ctrl' 65363
wait_field KEY_STATE 4 \
    'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "none")' \
    right >/dev/null 2>&1 || true
KEY_STATE=$(tile_state)
check "the right tile shortcut enters the owned right state" \
    "$([ "$KEY_STATE" = right ] && echo 1 || echo 0)" \
    "tile_state=${KEY_STATE:-none}"
away_pointer
check_tile right True
call "$HOOK.Focus" "$TITLE"
sleep 0.2
call "$HOOK.KeyCombo" 'super+ctrl' 65363
wait_field KEY_STATE 4 \
    'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "none")' \
    none >/dev/null 2>&1 || true
away_pointer
check_floating_restored "the keyboard right toggle" "$PRE_W" "$PRE_H" True

call "$HOOK.Focus" "$TITLE"
sleep 0.2
MARK=$(wc -l < "$LOG")
call "$HOOK.KeyCombo" 'super+ctrl' 65362
wait_field KEY_STATE 4 \
    'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "none")' \
    maximized >/dev/null 2>&1 || true
KEY_STATE=$(tile_state)
check "the maximize shortcut enters the owned max state" \
    "$([ "$KEY_STATE" = maximized ] && echo 1 || echo 0)" \
    "tile_state=${KEY_STATE:-none}"
check "the maximize shortcut logs the owned transition" \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE '\[window-tweaks\] key toggle-maximized [0-9]+ -> maximized' &&
        echo 1 || echo 0)"
away_pointer
check_maximized_tile True
call "$HOOK.Focus" "$TITLE"
sleep 0.2
call "$HOOK.KeyCombo" 'super+ctrl' 65362
wait_field KEY_STATE 4 \
    'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "none")' \
    none >/dev/null 2>&1 || true
away_pointer
check_floating_restored "the keyboard maximize toggle" "$PRE_W" "$PRE_H" True
stop_probe

for mode in always border sliding capsule hover-transparent; do
    echo "== chrome mode $mode =="
    MODE=$mode
    STRIP_ABOVE=1
    case "$mode" in
        sliding|capsule|hover-transparent) STRIP_ABOVE=0 ;;
    esac
    "${GSETTINGS[@]}" set \
        org.gnome.shell.extensions.window-tweaks chrome-mode "$mode"
    sleep 0.6

    start_probe
    refresh_work_area
    PRE_W=$(field 'next(w["frame_rect"]["width"] for w in d["windows"] if w["title"] == "probe-topstrip")')
    PRE_H=$(field 'next(w["frame_rect"]["height"] for w in d["windows"] if w["title"] == "probe-topstrip")')
    check "the probe starts in the $mode mode untiled" \
        "$([ "$(tile_state)" = none ] && [ "$(tile_managed)" = True ] &&
            echo 1 || echo 0)" \
        "tile_state=$(tile_state) managed=$(tile_managed)"
    check "a normal $mode window shows its titlebar per mode" \
        "$([ "$(bar_visible)" = "$([ "$STRIP_ABOVE" = 1 ] && echo True || echo False)" ] &&
            echo 1 || echo 0)" \
        "titlebar_visible=$(bar_visible)"

    # Touching the work-area top never hides the titlebar in any mode. The
    # reserved modes keep the full strip below the panel; the floating modes
    # keep the client at the work-area top with their own bar over it.
    call "$HOOK.WindowMove" "$TITLE" 60 "$AY"
    if [ "$STRIP_ABOVE" = 1 ]; then
        wait_field TOP_CLIENT_Y 5 \
            'next(w["frame_rect"]["y"] for w in d["windows"] if w["title"] == "probe-topstrip")' \
            "$((AY + BAR))" || true
    else
        wait_field TOP_CLIENT_Y 5 \
            'next(w["frame_rect"]["y"] for w in d["windows"] if w["title"] == "probe-topstrip")' \
            "$AY" || true
    fi
    wait_field TOP_BAR_HIDDEN 5 \
        'next(bool(f.get("titlebar_hidden")) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")' \
        False || true
    TOP_CLIENT_Y=$(field 'next(w["frame_rect"]["y"] for w in d["windows"] if w["title"] == "probe-topstrip")')
    check "a $mode window at the work-area top keeps its titlebar" \
        "$([ "$TOP_BAR_HIDDEN" = False ] && echo 1 || echo 0)" \
        "titlebar_hidden=${TOP_BAR_HIDDEN:-unknown}"
    if [ "$STRIP_ABOVE" = 1 ]; then
        check "a $mode window at the top keeps the client below the strip" \
            "$([ "$TOP_CLIENT_Y" = $((AY + BAR)) ] && echo 1 || echo 0)" \
            "client_y=${TOP_CLIENT_Y:-unknown} expected=$((AY + BAR))"
    else
        check "a $mode window at the top keeps the client in place" \
            "$([ "$TOP_CLIENT_Y" = "$AY" ] && echo 1 || echo 0)" \
            "client_y=${TOP_CLIENT_Y:-unknown} expected=$AY"
    fi
    call "$HOOK.WindowMove" "$TITLE" 100 200
    sleep 0.5

    # The compact border popup's split button tiles through the owned state.
    if [ "$mode" = border ]; then
        echo "== compact popup owned split in $mode =="
        read -r FL_X FL_Y FL_W _ <<<"$(rect)"
        MARK=$(wc -l < "$LOG")
        call "$HOOK.PointerMove" "$((FL_X + FL_W / 2))" "$((FL_Y - 8))"
        call "$HOOK.PointerButton" 1 true
        sleep 0.1
        call "$HOOK.PointerButton" 1 false
        wait_log_since "$LOG" "$MARK" 'compact popup .* open' 2 || true
        check "the compact dots open the window-actions popup in $mode" \
            "$(tail -n +$((MARK + 1)) "$LOG" |
                grep -q 'compact popup .* open' && echo 1 || echo 0)"
        call "$HOOK.Key" 65363 # Right selects the first split button.
        call "$HOOK.Key" 65293 # Return activates it.
        wait_field POPUP_STATE 4 \
            'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "none")' \
            left >/dev/null 2>&1 || true
        wait_log_since "$LOG" "$MARK" \
            'compact popup [0-9]+ action left' 2 || true
        check "the compact popup split enters the owned left state" \
            "$([ "$(tile_state)" = left ] && echo 1 || echo 0)" \
            "tile_state=$(tile_state)"
        check "the compact popup logs the owned action" \
            "$(tail -n +$((MARK + 1)) "$LOG" |
                grep -qE 'compact popup [0-9]+ action left' &&
                echo 1 || echo 0)"
        away_pointer
        check_tile left True
        restore_tile
        call "$HOOK.WindowMove" "$TITLE" 100 200
        sleep 0.5
    fi

    # A managed titlebar drag to the left edge previews and tiles the half.
    MARK=$(wc -l < "$LOG")
    drag_titlebar_to_left
    call "$HOOK.Focus" "$TITLE"
    sleep 0.3
    check "a $mode titlebar drag previews the left half" \
        "$([ "$PREVIEW_VISIBLE" = True ] && echo 1 || echo 0)" \
        "snap_preview_visible=${PREVIEW_VISIBLE:-unknown}"
    check "a $mode titlebar drag never hands off to Mutter" \
        "$(tail -n +$((MARK + 1)) "$LOG" |
            grep -q '\[window-tweaks\] handoff' && echo 0 || echo 1)"
    check "a $mode titlebar drag logs its owned snap" \
        "$(tail -n +$((MARK + 1)) "$LOG" |
            grep -qE '\[window-tweaks\] snap left [0-9]+,[0-9]+ [0-9]+x[0-9]+' &&
            echo 1 || echo 0)"
    wait_field TILE_STATE 4 \
        'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "none")' \
        left >/dev/null 2>&1 || true
    away_pointer
    check_tile left "$([ "$STRIP_ABOVE" = 1 ] && echo True || echo False)"

    # Dragging a tiled titlebar back out breaks the tile to floating at its
    # saved size and restores the floating resize handles.
    drag_tile_to_center
    call "$HOOK.Focus" "$TITLE"
    sleep 0.3
    away_pointer
    check_floating_restored "the $mode tiled-titlebar drag" \
        "$PRE_W" "$PRE_H" "$([ "$STRIP_ABOVE" = 1 ] && echo True || echo False)"

    # A native Mutter left tile request (client top-strip drag) is normalized
    # into the owned state with its flags cleared.
    call "$HOOK.WindowMove" "$TITLE" 100 200
    sleep 0.5
    MARK=$(wc -l < "$LOG")
    drag_to_side left
    call "$HOOK.Focus" "$TITLE"
    sleep 0.3
    wait_field TILE_STATE 4 \
        'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "none")' \
        left >/dev/null 2>&1 || true
    check "a native $mode left request normalizes into the owned state" \
        "$([ "$(tile_state)" = left ] && echo 1 || echo 0)" \
        "tile_state=$(tile_state)"
    check "the native $mode left request is logged as normalized" \
        "$(tail -n +$((MARK + 1)) "$LOG" |
            grep -qE '\[window-tweaks\] native-tile [0-9]+ .* -> left' &&
            echo 1 || echo 0)"
    away_pointer
    check_tile left "$([ "$STRIP_ABOVE" = 1 ] && echo True || echo False)"

    # No handle resizes either edge of an owned tile.
    read -r X Y W H <<<"$(rect)"
    call "$HOOK.Focus" "$TITLE"
    sleep 0.2
    call "$HOOK.PointerMove" $((X + 2)) $((Y + H / 2))
    call "$HOOK.PointerButton" 1 true
    sleep 0.2
    move_pointer $((X - 80)) $((Y + H / 2))
    sleep 0.2
    call "$HOOK.PointerButton" 1 false
    sleep 0.6
    read -r AX2 _ AW2 _ <<<"$(rect)"
    check "the anchored left edge of a $mode tile does not resize" \
        "$([ "$AX2" = "$X" ] && [ "$AW2" = "$W" ] && echo 1 || echo 0)" \
        "before=$X,$W after=$AX2,$AW2"
    call "$HOOK.PointerMove" $((X + W - 2)) $((Y + H / 2))
    call "$HOOK.PointerButton" 1 true
    sleep 0.2
    move_pointer $((X + W + 80)) $((Y + H / 2))
    sleep 0.2
    call "$HOOK.PointerButton" 1 false
    sleep 0.6
    read -r RX _ RW _ <<<"$(rect)"
    check "the free right edge of a $mode tile does not resize" \
        "$([ "$RX" = "$X" ] && [ "$RW" = "$W" ] && echo 1 || echo 0)" \
        "before=$X,$W after=$RX,$RW"

    restore_tile
    away_pointer
    check_floating_restored "the $mode native left tile" \
        "$PRE_W" "$PRE_H" "$([ "$STRIP_ABOVE" = 1 ] && echo True || echo False)"

    # Mirrored right request: exact remainder width and right anchor. A fresh
    # probe avoids stale client drag state after the reserved edge presses.
    stop_probe
    start_probe
    refresh_work_area
    PRE_W=$(field 'next(w["frame_rect"]["width"] for w in d["windows"] if w["title"] == "probe-topstrip")')
    PRE_H=$(field 'next(w["frame_rect"]["height"] for w in d["windows"] if w["title"] == "probe-topstrip")')
    call "$HOOK.WindowMove" "$TITLE" 100 200
    sleep 0.5
    MARK=$(wc -l < "$LOG")
    drag_to_side right
    call "$HOOK.Focus" "$TITLE"
    sleep 0.3
    wait_field TILE_STATE 4 \
        'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "none")' \
        right >/dev/null 2>&1 || true
    check "a native $mode right request normalizes into the owned state" \
        "$([ "$(tile_state)" = right ] && echo 1 || echo 0)" \
        "tile_state=$(tile_state)"
    check "the native $mode right request is logged as normalized" \
        "$(tail -n +$((MARK + 1)) "$LOG" |
            grep -qE '\[window-tweaks\] native-tile [0-9]+ .* -> right' &&
            echo 1 || echo 0)"
    away_pointer
    check_tile right "$([ "$STRIP_ABOVE" = 1 ] && echo True || echo False)"

    # Toggling the active half with its keyboard shortcut restores floating.
    call "$HOOK.Focus" "$TITLE"
    sleep 0.2
    call "$HOOK.KeyCombo" 'super+ctrl' 65363
    wait_field TILE_STATE 4 \
        'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "none")' \
        none >/dev/null 2>&1 || true
    away_pointer
    check_floating_restored "the $mode keyboard right toggle" \
        "$PRE_W" "$PRE_H" "$([ "$STRIP_ABOVE" = 1 ] && echo True || echo False)"

    # Native maximize request owns the max state; the menu restores it.
    call "$HOOK.WindowMove" "$TITLE" 100 200
    sleep 0.5
    MARK=$(wc -l < "$LOG")
    call "$HOOK.SetMaximized" "$TITLE" true
    wait_field TILE_STATE 4 \
        'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), "none")' \
        maximized >/dev/null 2>&1 || true
    check "a native $mode maximize request owns the max state" \
        "$([ "$(tile_state)" = maximized ] && echo 1 || echo 0)" \
        "tile_state=$(tile_state)"
    check "the native $mode maximize request is logged as normalized" \
        "$(tail -n +$((MARK + 1)) "$LOG" |
            grep -qE '\[window-tweaks\] native-tile [0-9]+ .* -> maximized' &&
            echo 1 || echo 0)"
    away_pointer
    check_maximized_tile "$([ "$STRIP_ABOVE" = 1 ] && echo True || echo False)"
    restore_tile
    away_pointer
    check_floating_restored "the $mode native maximize" \
        "$PRE_W" "$PRE_H" "$([ "$STRIP_ABOVE" = 1 ] && echo True || echo False)"
    stop_probe
done

# CSD and untagged windows stay outside the owned tile system and keep
# Mutter's native maximize and window menu.
echo "== CSD/untagged native maximize =="
MODE=csd
spawn_group env WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    SSD_DECORATION_TEST_CSD_ONLY=1 SSD_DECORATION_TEST_STAY=1 \
    "$CLIENT" >"$STATE/probe-csd.log" 2>&1
CSD_PID=$SPAWNED_PID
wait_field CSD_WINDOWS 10 \
    'sum(1 for w in d.get("windows", []) if w.get("title") == "probe-custom")' \
    1 >/dev/null 2>&1 || true
call "$HOOK.WindowMove" probe-custom 120 180
sleep 0.6
call "$HOOK.Focus" probe-custom
sleep 0.3
CSD_TAG=$(field 'next((w.get("tag") for w in d.get("windows", []) if w.get("title") == "probe-custom"), "")')
check "the CSD window is untagged" \
    "$([ "$CSD_TAG" != ssd-frame:ssd ] && echo 1 || echo 0)" \
    "tag=${CSD_TAG:-none}"
CSD_MANAGED=$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-custom" and f.get("tile_managed"))')
check "the CSD window gets no managed frame" \
    "$([ "$CSD_MANAGED" = 0 ] && echo 1 || echo 0)" \
    "managed=${CSD_MANAGED:-unknown}"
CSD_PRE=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d.get("windows", []) if w.get("title") == "probe-custom")')
call "$HOOK.ShowWindowMenu" probe-custom
sleep 0.5
CSD_MENU=$(field 'next(1 if not any("Tile Left" == str(item) or item == "Tile Left" for item in m.get("items", [])) and not any("Tile Right" in str(item) for item in m.get("items", [])) else 0 for m in d.get("window_menus", []))')
check "the CSD window menu keeps the native entries" \
    "$([ "$CSD_MENU" = 1 ] && echo 1 || echo 0)" \
    "menus=$(field 'str(d.get("window_menus", []))')"
call "$HOOK.Key" 65307
sleep 0.3
call "$HOOK.SetMaximized" probe-custom true
wait_field CSD_MAX 4 \
    'next((w.get("maximized") for w in d.get("windows", []) if w.get("title") == "probe-custom"), False)' \
    True >/dev/null 2>&1 || true
check "the CSD window keeps native maximize" \
    "$([ "$CSD_MAX" = True ] && echo 1 || echo 0)" \
    "maximized=${CSD_MAX:-unknown}"
CSD_FLAGS=$(field 'next("%s %s" % (w["maximized_horizontally"], w["maximized_vertically"]) for w in d.get("windows", []) if w.get("title") == "probe-custom")')
check "the CSD maximize retains Mutter's flags" \
    "$([ "$CSD_FLAGS" = "True True" ] && echo 1 || echo 0)" \
    "flags=${CSD_FLAGS:-unknown}"
CSD_TILED=$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-custom" and (f.get("tile_managed") or f.get("tile_state") not in (None, "none")))')
check "the CSD window gets no owned tile state" \
    "$([ "$CSD_TILED" = 0 ] && echo 1 || echo 0)" \
    "owned=${CSD_TILED:-unknown}"
call "$HOOK.SetMaximized" probe-custom false
wait_field CSD_MAX 4 \
    'next((w.get("maximized") for w in d.get("windows", []) if w.get("title") == "probe-custom"), False)' \
    False >/dev/null 2>&1 || true
CSD_POST=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d.get("windows", []) if w.get("title") == "probe-custom")')
check "the CSD native restore returns to its floating rect" \
    "$([ "$CSD_POST" = "$CSD_PRE" ] && echo 1 || echo 0)" \
    "restored=$CSD_POST before=$CSD_PRE"
call "$HOOK.WindowClose" probe-custom
sleep 0.3
stop_spawned "$CSD_PID"
CSD_PID=

"${GSETTINGS[@]}" reset \
    org.gnome.shell.extensions.window-tweaks chrome-mode
gsettings reset org.gnome.mutter.keybindings toggle-tiled-left
gsettings reset org.gnome.mutter.keybindings toggle-tiled-right
gsettings reset org.gnome.desktop.wm.keybindings toggle-maximized

echo
status=0
finish_checks "$STATE" || status=1
exit "$status"
