#!/bin/bash
# Tile-modes case: Mutter-owned maximize and native edge tiling in every
# chrome mode.
#
# The window is a GTK client whose top strip asks the compositor to start a
# move (GdkToplevel.begin_move). Dragging that strip to a monitor edge lets
# Mutter tile the window itself, so the checks prove the frame follows Mutter's
# flags and rectangle instead of the extension maintaining a tile state.
#
# The frame's own titlebar is dragged to the left edge as well: floating bars
# hand the grab to Mutter (the handoff debug line), while reserved bars keep
# the pointer on their own grab and replay Mutter's tile keybinding on release.
#
# For every chrome mode the case checks
#   * the extension titlebar drag tiles the left half
#   * a native left tile: half rect, hidden titlebar, square unclipped frame,
#     only the free right resize handle, left anchor
#   * the anchored left edge does not resize, the free right edge does
#   * a native right tile: only the free left resize handle, right anchor
#   * maximize and restore keep the same chrome rules
#
# It also checks that unbound tile shortcuts offer no half preview and leave
# the drop untiled, and that dragging a reserved tile out under a move grab
# restores its normal size while the grab is still active.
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
SUPER_L=65515
# Whether the mode keeps its strip above the client (always, border) instead
# of floating the bar over the client's top edge. Set per mode in the loop.
STRIP_ABOVE=1

rect() {
    field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-topstrip")'
}

work_area() {
    field 'next("%d %d %d %d" % (f["work_area"]["x"], f["work_area"]["y"], f["work_area"]["width"], f["work_area"]["height"]) for f in d.get("frames", []) if f["title"] == "probe-topstrip")'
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

resize_layer_visible() {
    field 'next(bool(f.get("resize_layer_visible")) for f in d.get("frames", []) if f.get("title") == "probe-topstrip")'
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

# gdbus parses a negative coordinate as an option, so clamp the injected
# pointer positions to the stage before calling the hook.
move_pointer() {
    local px=$1 py=$2
    [ "$px" -lt 0 ] && px=0
    [ "$py" -lt 0 ] && py=0
    call "$HOOK.PointerMove" "$px" "$py"
}

# Drag the client's top strip to a monitor edge and release. Mutter owns the
# move grab and tiles the window on release.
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

# The frame's own titlebar must reach Mutter the same way a client strip does.
# Reserved modes keep the bar above the client; the floating modes reveal it
# over the client's top edge on hover.
start_titlebar_drag() {
    local x y w bar px py
    read -r x y w _ <<<"$(rect)"
    bar=$(bar_height)
    px=$((x + w / 2))
    if [ "$STRIP_ABOVE" = 1 ]; then
        py=$((y - bar / 2))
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

# Drag the extension titlebar to the left edge and release; floating bars hand
# the grab to Mutter and reserved bars replay Mutter's tile keybinding on
# release, both tiling the left half.
drag_titlebar_to_left() {
    drag_titlebar_to_left_hold
    release_titlebar_drag
}

check_square() {
    local label=$1 style
    style=$(frame_style)
    # A square frame drops the theme radius. Compact modes still paint their
    # 1 px outline outside the client, so their zero radius reads as 1 px.
    check "$label" \
        "$(printf '%s\n' "$style" |
            grep -qE 'border-radius: (0|1|2)px (0|1|2)px (0|1|2)px (0|1|2)px;' &&
            echo 1 || echo 0)" "$style"
}

check_tile() {
    local side=$1 rect_expected=$2 handles_expected=$3
    local actual
    actual=$(rect)
    check "a native $side tile keeps Mutter's half rect" \
        "$([ "$actual" = "$rect_expected" ] && echo 1 || echo 0)" \
        "rect=$actual expected=$rect_expected"
    check "a native $side tile reports the $side anchor" \
        "$([ "$(anchor)" = "$side" ] && echo 1 || echo 0)" \
        "anchor=$(anchor)"
    check "a native $side tile hides its titlebar" \
        "$([ "$(bar_visible)" = False ] && echo 1 || echo 0)" \
        "titlebar_visible=$(bar_visible)"
    check_square "a native $side tile draws a square frame"
    check "a native $side tile drops the content effect" \
        "$([ "$(effects)" = 0 ] && echo 1 || echo 0)" \
        "effects=$(effects)"
    check "a native $side tile keeps only its free resize handle" \
        "$([ "$(handles)" = "$handles_expected" ] && echo 1 || echo 0)" \
        "handles=$(handles) expected=$handles_expected"
    check "a native $side tile keeps its resize layer usable" \
        "$([ "$(resize_layer_visible)" = True ] && echo 1 || echo 0)" \
        "resize_layer_visible=$(resize_layer_visible)"
}

# With the tile shortcuts unbound the reserved drag offers no half preview
# and leaves the window untiled on release.
gsettings set org.gnome.mutter.keybindings toggle-tiled-left "[]"
gsettings set org.gnome.mutter.keybindings toggle-tiled-right "[]"
sleep 0.5

echo "== unbound tile shortcuts offer no half preview =="
start_probe
drag_titlebar_to_left_hold
check "an unbound tile shortcut draws no half preview" \
    "$([ "$PREVIEW_VISIBLE" = False ] && echo 1 || echo 0)" \
    "snap_preview_visible=${PREVIEW_VISIBLE:-unknown}"
release_titlebar_drag
call "$HOOK.Focus" "$TITLE"
sleep 0.3
check "an unbound tile shortcut leaves the drop untiled" \
    "$(tile_flags | grep -q '^False False ' &&
        [ "$(bar_hidden)" = False ] && echo 1 || echo 0)" \
    "flags=$(tile_flags) titlebar_hidden=$(bar_hidden)"
stop_probe

# Rebind the tile shortcuts away from their defaults so the case proves the
# frame replays the user's current accelerator instead of hardcoding one.
gsettings set org.gnome.mutter.keybindings toggle-tiled-left \
    "['<Super><Control>Left']"
gsettings set org.gnome.mutter.keybindings toggle-tiled-right \
    "['<Super><Control>Right']"
sleep 0.5

for mode in always border sliding capsule hover-transparent; do
    echo "== chrome mode $mode =="
    STRIP_ABOVE=1
    case "$mode" in
        sliding|capsule|hover-transparent) STRIP_ABOVE=0 ;;
    esac
    "${GSETTINGS[@]}" set \
        org.gnome.shell.extensions.window-tweaks chrome-mode "$mode"
    sleep 0.6

    start_probe
    read -r AX AY AW AH <<<"$(work_area)"
    LEFT_HALF=$((AW / 2))
    check "the probe starts with a normal $mode window" \
        "$([ "$(bar_hidden)" = False ] && echo 1 || echo 0)" \
        "titlebar_hidden=$(bar_hidden)"

    # Touching the work-area top never hides the titlebar in any mode. The
    # reserved modes keep the full strip below the panel; the floating modes
    # keep the client at the work-area top with their own bar over it.
    BAR=$(bar_height)
    call "$HOOK.WindowMove" "$TITLE" 60 "$AY"
    if [ "$mode" = always ] || [ "$mode" = border ]; then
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
    if [ "$mode" = always ] || [ "$mode" = border ]; then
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

    # Floating bars hand the drag to Mutter; the handoff log proves the frame
    # started it, not the client's top strip. Reserved bars stay in the frame's
    # own grab and replay Mutter's tile shortcut on release.
    read -r _ _ PRE_W PRE_H <<<"$(rect)"
    MARK=$(wc -l < "$LOG")
    drag_titlebar_to_left
    call "$HOOK.Focus" "$TITLE"
    sleep 0.3
    if [ "$STRIP_ABOVE" = 1 ]; then
        check "a $mode titlebar drag previews the left half" \
            "$([ "$PREVIEW_VISIBLE" = True ] && echo 1 || echo 0)" \
            "snap_preview_visible=${PREVIEW_VISIBLE:-unknown}"
    fi
    if [ "$STRIP_ABOVE" = 0 ]; then
        check "a $mode titlebar drag hands the window to Mutter" \
            "$(tail -n +$((MARK + 1)) "$LOG" |
                grep -q '\[window-tweaks\] handoff' && echo 1 || echo 0)"
    fi
    check "a $mode titlebar drag tiles the left half" \
        "$([ "$(rect)" = "$AX $AY $LEFT_HALF $AH" ] && echo 1 || echo 0)" \
        "rect=$(rect) expected=$AX,$AY ${LEFT_HALF}x$AH"
    check "a $mode titlebar drag hides its titlebar" \
        "$([ "$(bar_visible)" = False ] && echo 1 || echo 0)" \
        "titlebar_visible=$(bar_visible)"
    check "a $mode titlebar drag reports the left anchor" \
        "$([ "$(anchor)" = left ] && echo 1 || echo 0)" \
        "anchor=$(anchor)"
    call "$HOOK.SetMaximized" "$TITLE" false
    sleep 1.0
    # Mutter restores a tiled window at the drag-release position, like a
    # stock GNOME drag; the size and the cleared tile state are what matter.
    read -r TX TY TW TH <<<"$(rect)"
    check "restoring after the $mode titlebar drag keeps the window size" \
        "$([ "$TW" = "$PRE_W" ] && [ "$TH" = "$PRE_H" ] && echo 1 || echo 0)" \
        "rect=$TX,$TY ${TW}x$TH expected=${PRE_W}x$PRE_H"
    check "restoring after the $mode titlebar drag clears the tile" \
        "$(tile_flags | grep -q '^False False ' &&
            [ "$(bar_hidden)" = False ] && echo 1 || echo 0)" \
        "flags=$(tile_flags) titlebar_hidden=$(bar_hidden)"
    call "$HOOK.WindowMove" "$TITLE" 100 200
    sleep 0.5

    drag_to_side left
    call "$HOOK.Focus" "$TITLE"
    sleep 0.3
    check_tile left "$AX $AY $LEFT_HALF $AH" "['e']"
    check "Mutter reports the left tile through its maximize flags" \
        "$(tile_flags | grep -qE '^(True True|True False|False True) ' &&
            echo 1 || echo 0)" "flags=$(tile_flags)"

    # The anchored left edge has no handle: a press there must not resize.
    call "$HOOK.Focus" "$TITLE"
    sleep 0.3
    read -r X Y W H <<<"$(rect)"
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

    # The free right edge still resizes the tile and keeps its tiled chrome.
    call "$HOOK.PointerMove" $((X + W - 2)) $((Y + H / 2))
    call "$HOOK.PointerButton" 1 true
    sleep 0.2
    call "$HOOK.PointerMove" $((X + W - 120)) $((Y + H / 2))
    sleep 0.3
    call "$HOOK.PointerButton" 1 false
    sleep 1.0
    read -r RX _ RW _ <<<"$(rect)"
    check "the free right edge of a $mode tile resizes" \
        "$([ "$RX" = "$X" ] && [ "$RW" -lt $((W - 60)) ] && echo 1 || echo 0)" \
        "before=$X,$W after=$RX,$RW"
    check "a resized $mode tile keeps its titlebar hidden" \
        "$([ "$(bar_visible)" = False ] && echo 1 || echo 0)" \
        "titlebar_visible=$(bar_visible)"

    call "$HOOK.SetMaximized" "$TITLE" false
    sleep 1.0
    read -r NX NY NW NH <<<"$(rect)"
    # Like the titlebar drag above, older Mutter restores a client-dragged
    # tile at the drag-release position; the size and cleared tile matter.
    check "restoring a $mode tile keeps its normal size" \
        "$([ "$NW" = "$PRE_W" ] && [ "$NH" = "$PRE_H" ] && echo 1 || echo 0)" \
        "rect=$NX,$NY ${NW}x$NH expected=${PRE_W}x$PRE_H"
    check "restoring a $mode tile clears the tile" \
        "$(tile_flags | grep -q '^False False ' &&
            [ "$(bar_hidden)" = False ] && echo 1 || echo 0)" \
        "flags=$(tile_flags) titlebar_hidden=$(bar_hidden)"
    check "a restored $mode window shows its titlebar again" \
        "$([ "$(bar_hidden)" = False ] && echo 1 || echo 0)" \
        "titlebar_hidden=$(bar_hidden)"
    if [ "$mode" = always ] || [ "$mode" = border ]; then
        check "a restored $mode window reserves its titlebar" \
            "$([ "$(bar_visible)" = True ] && echo 1 || echo 0)" \
            "titlebar_visible=$(bar_visible)"
    fi

    call "$HOOK.SetMaximized" "$TITLE" true
    sleep 1.0
    check "a maximized $mode window hides its titlebar" \
        "$([ "$(bar_visible)" = False ] && echo 1 || echo 0)" \
        "titlebar_visible=$(bar_visible)"
    check_square "a maximized $mode window draws a square frame"
    check "a maximized $mode window drops the content effect" \
        "$([ "$(effects)" = 0 ] && echo 1 || echo 0)" \
        "effects=$(effects)"
    call "$HOOK.SetMaximized" "$TITLE" false
    sleep 0.8
    stop_probe

    start_probe
    drag_to_side right
    call "$HOOK.Focus" "$TITLE"
    sleep 0.3
    read -r AX AY AW AH <<<"$(work_area)"
    check_tile right "$((AX + AW / 2)) $AY $((AW / 2)) $AH" "['w']"
    check "Mutter reports the right tile through its maximize flags" \
        "$(tile_flags | grep -qE '^(True True|True False|False True) ' &&
            echo 1 || echo 0)" "flags=$(tile_flags)"

    # The anchored right edge has no handle: a press there must not resize.
    call "$HOOK.Focus" "$TITLE"
    sleep 0.3
    read -r X Y W H <<<"$(rect)"
    call "$HOOK.PointerMove" $((X + W - 2)) $((Y + H / 2))
    call "$HOOK.PointerButton" 1 true
    sleep 0.2
    call "$HOOK.PointerMove" $((X + W + 80)) $((Y + H / 2))
    sleep 0.2
    call "$HOOK.PointerButton" 1 false
    sleep 0.6
    read -r AX2 _ AW2 _ <<<"$(rect)"
    check "the anchored right edge of a $mode tile does not resize" \
        "$([ "$AX2" = "$X" ] && [ "$AW2" = "$W" ] && echo 1 || echo 0)" \
        "before=$X,$W after=$AX2,$AW2"
    stop_probe
done

# Dragging a tiled window out of its slot with the move modifier clears the
# tile flags under Mutter's move grab. The reserved modes tiled through the
# replayed shortcut have no saved rectangle, so the frame must restore the
# pre-tile size during the grab, before the button is released.
for mode in always border; do
    echo "== move-grab restore in $mode =="
    "${GSETTINGS[@]}" set \
        org.gnome.shell.extensions.window-tweaks chrome-mode "$mode"
    sleep 0.6
    start_probe
    read -r _ _ PRE_W PRE_H <<<"$(rect)"
    drag_titlebar_to_left
    call "$HOOK.Focus" "$TITLE"
    sleep 0.3
    check "a $mode titlebar drag tiles the left half before the move grab" \
        "$(tile_flags | grep -qE '^(True True|True False|False True) ' &&
            echo 1 || echo 0)" "flags=$(tile_flags)"
    read -r TX TY TW TH <<<"$(rect)"
    SX=$((TX + TW / 2))
    SY=$((TY + TH / 2))
    call "$HOOK.KeyDown" "$SUPER_L"
    sleep 0.2
    move_pointer "$SX" "$SY"
    sleep 0.2
    call "$HOOK.PointerButton" 1 true
    sleep 0.3
    move_pointer $((SX + 100)) $((SY + 30))
    sleep 0.08
    move_pointer $((SX + 200)) $((SY + 55))
    sleep 0.08
    move_pointer $((SX + 300)) $((SY + 80))
    sleep 0.4
    read -r MX MY MW MH <<<"$(rect)"
    check "a $mode tile dragged out under a move grab resizes before release" \
        "$([ "$MW" = "$PRE_W" ] && [ "$MH" = "$PRE_H" ] && echo 1 || echo 0)" \
        "rect=$MX,$MY ${MW}x$MH expected=${PRE_W}x$PRE_H"
    call "$HOOK.PointerButton" 1 false
    sleep 0.1
    call "$HOOK.KeyUp" "$SUPER_L"
    sleep 1.2
    read -r NX NY NW NH <<<"$(rect)"
    check "a $mode tile dragged out under a move grab restores its normal size" \
        "$([ "$NW" = "$PRE_W" ] && [ "$NH" = "$PRE_H" ] && echo 1 || echo 0)" \
        "rect=$NX,$NY ${NW}x$NH expected=${PRE_W}x$PRE_H"
    check "a $mode tile dragged out under a move grab clears the tile" \
        "$(tile_flags | grep -q '^False False ' &&
            [ "$(bar_hidden)" = False ] && echo 1 || echo 0)" \
        "flags=$(tile_flags) titlebar_hidden=$(bar_hidden)"
    stop_probe
done

"${GSETTINGS[@]}" reset \
    org.gnome.shell.extensions.window-tweaks chrome-mode
gsettings reset org.gnome.mutter.keybindings toggle-tiled-left
gsettings reset org.gnome.mutter.keybindings toggle-tiled-right

echo
status=0
finish_checks "$STATE" || status=1
exit "$status"
