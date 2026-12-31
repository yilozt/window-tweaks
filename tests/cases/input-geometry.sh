#!/bin/bash
# Input/geometry case: titlebar drag and alignment probe, window menu with
# owned maximize/half-tile entries, double-click owned maximize and menu
# restore, one-axis native requests normalizing back to floating, the
# work-area top reservation, titlebar-drag snap tiles, overview, minimize,
# workspaces, edge resizing, tile release on chrome drop, close button, client
# variants, dialogs, multi-window CSD effects and CSD native maximize/rounding.
#
# Preconditions: same private-shell theme fixture as the theme case; this case
# owns its shell and starts probe-default in the work area. Input and geometry
# scenes share the main window state in order, so they stay in one case group.
# Run directly with: SSD_FRAME_TEST_NAME=... tests/cases/input-geometry.sh
# Artifacts: $STATE/{shell.log,probe*.log,env.sh,*.png}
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

fixture_init ssd-input
fixture_prepare_theme_shell
# Two small client patches whose redraws damage only their own bounds: the
# centre one exercises the direct middle path, the bottom one the cached
# rounded-corner strip.
export SSD_DECORATION_TEST_PARTIAL=1
export SSD_DECORATION_TEST_PARTIAL_FILE=$STATE/partial-phase
rm -f "$STATE/partial-phase"
fixture_launch_main_probe
fixture_wait_main_ready
THEME_BAR=$(field 'next((f.get("titlebar_height") for f in d.get("frames", []) if f.get("title") == "probe-default"), 0)')
SCHEMA_DIR=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
GSETTINGS=(gsettings --schemadir "$SCHEMA_DIR")
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
W=$(field 'd["windows"][0]["frame_rect"]["width"]')

echo "== dragging the titlebar =="
# Record every allocation pass during the drag: the frame and its shadow/rim
# must be allocated with the same client origin they are painted with, not a
# frame behind it.
call "$HOOK.StartAlignmentProbe" >/dev/null
call "$HOOK.PointerMove" "$((X + W / 2))" "$((Y - 19))"
sleep 0.1
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" $((X + W / 2 + 80)) $((Y + 21))
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.5

NEW_X=$(field 'd["windows"][0]["frame_rect"]["x"]')
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
DX=$((NEW_X - X))
DY=$((NEW_Y - Y))
check 'the client moved horizontally with the titlebar drag' \
    "$([ "$DX" -ge 70 ] && [ "$DX" -le 90 ] && echo 1 || echo 0)" "dx=$DX"
check 'the client moved down with the titlebar drag' \
    "$([ "$DY" -ge 30 ] && [ "$DY" -le 50 ] && echo 1 || echo 0)" "dy=$DY"

# The chrome is a sibling actor of the client, so a drag moves it through a
# BindConstraint to the client actor instead of through the window rectangle.
# At rest the constraint must resolve to the same decorated rect the frame
# reports: the painted client position minus the titlebar strip.
FRAME_AT=$(field 'next("%d %d %d %d %d" % (f["x"], f["y"], f["width"], f["height"], f["titlebar_height"]) for f in d["frames"] if f["title"] == "probe-default")')
ACTOR_AT=$(field 'next("%d %d %d %d" % (w["actor_rect"]["x"], w["actor_rect"]["y"], w["actor_rect"]["width"], w["actor_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
read -r FRAME_X FRAME_Y FRAME_W FRAME_H FRAME_BAR <<<"$FRAME_AT"
read -r ACTOR_X ACTOR_Y ACTOR_W ACTOR_H <<<"$ACTOR_AT"
check 'the frame origin follows the painted client actor' \
    "$([ "$FRAME_X" = "$ACTOR_X" ] &&
        [ "$FRAME_Y" = $((ACTOR_Y - FRAME_BAR)) ] && echo 1 || echo 0)" \
    "frame=$FRAME_X,$FRAME_Y actor=$ACTOR_X,$ACTOR_Y bar=$FRAME_BAR"
check 'the frame size follows the painted client actor' \
    "$([ "$FRAME_W" = "$ACTOR_W" ] &&
        [ "$FRAME_H" = $((ACTOR_H + FRAME_BAR)) ] && echo 1 || echo 0)" \
    "frame=${FRAME_W}x$FRAME_H actor=${ACTOR_W}x$ACTOR_H bar=$FRAME_BAR"
FOLLOW_AT=$(field 'next("%d %d %d %d %d %d %d %d" % (f["x"], f["y"], f["chrome"]["x"], f["chrome"]["y"], f["chrome"]["frame"]["x"], f["chrome"]["frame"]["y"], f["chrome"]["pads"]["left"], f["chrome"]["pads"]["top"]) for f in d["frames"] if f["title"] == "probe-default")')
read -r _FRAME_X _FRAME_Y CHROME_X CHROME_Y CHROME_FX CHROME_FY PAD_L PAD_T <<<"$FOLLOW_AT"
check 'the chrome actor follows the frame origin with its shadow pads' \
    "$([ $((CHROME_X + PAD_L)) = "$FRAME_X" ] &&
        [ $((CHROME_Y + PAD_T)) = "$FRAME_Y" ] &&
        [ "$CHROME_FX" = "$FRAME_X" ] && [ "$CHROME_FY" = "$FRAME_Y" ] &&
        echo 1 || echo 0)" \
    "frame=$FRAME_X,$FRAME_Y chrome=$CHROME_X,$CHROME_Y frameRect=$CHROME_FX,$CHROME_FY pads=$PAD_L,$PAD_T"
ALIGN=$(gdbus call --session --dest org.gnome.Shell \
    --object-path "$HOOK_PATH" --method "$HOOK.StopAlignmentProbe" |
    python3 -c 'import ast,json,sys; print(ast.literal_eval(sys.stdin.read().strip())[0])')
ALIGN_SAMPLES=$(printf '%s' "$ALIGN" | python3 -c \
    'import json,sys; print(json.load(sys.stdin)["samples"])')
ALIGN_WORST=$(printf '%s' "$ALIGN" | python3 -c \
    'import json,sys; print(json.load(sys.stdin)["worst"])')
check 'the chrome is allocated with the client in every dragged frame' \
    "$([ "$ALIGN_SAMPLES" -gt 0 ] && [ "$ALIGN_WORST" -le 1 ] &&
        echo 1 || echo 0)" \
    "samples=$ALIGN_SAMPLES worst=$ALIGN_WORST"

echo "== upward titlebar drag =="
# Dragging a reserved titlebar up must move the window up by the pointer delta
# and leave the pointer on the bar: the pointer must not be warped into the
# client area, which used to turn a small upward drag into a large downward
# jump and make the cursor disappear into the content.
UP_START_X=$((NEW_X + W / 2))
UP_START_Y=$((NEW_Y - 19))
UP_DELTA=30
call "$HOOK.PointerMove" "$UP_START_X" "$UP_START_Y"
sleep 0.1
call "$HOOK.PointerButton" 1 true
sleep 0.15
for step in 10 20 30; do
    call "$HOOK.PointerMove" "$UP_START_X" "$((UP_START_Y - step))"
    sleep 0.05
done
sleep 0.1
UP_POINTER=$(field '"%d %d" % (d["pointer"]["x"], d["pointer"]["y"])')
call "$HOOK.PointerButton" 1 false
sleep 0.5
UP_X=$(field 'd["windows"][0]["frame_rect"]["x"]')
UP_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
UP_DY=$((UP_Y - NEW_Y))
UP_EXPECT_POINTER="$UP_START_X $((UP_START_Y - UP_DELTA))"
check 'an upward titlebar drag moves the window up by the pointer delta' \
    "$([ "$UP_DY" -le $((-UP_DELTA + 8)) ] &&
        [ "$UP_DY" -ge $((-UP_DELTA - 8)) ] && echo 1 || echo 0)" \
    "dy=$UP_DY expected=$((-UP_DELTA))"
check 'an upward titlebar drag keeps the pointer on the titlebar' \
    "$([ "$UP_POINTER" = "$UP_EXPECT_POINTER" ] && echo 1 || echo 0)" \
    "pointer=$UP_POINTER expected=$UP_EXPECT_POINTER"
NEW_X=$UP_X
NEW_Y=$UP_Y

echo "== the window menu =="
X=$NEW_X
Y=$NEW_Y
MENU_CLICK_X=$((X + W / 2))
MENU_CLICK_Y=$((Y - 19))
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$MENU_CLICK_X" "$MENU_CLICK_Y"
sleep 0.1
call "$HOOK.PointerClick" "$MENU_CLICK_X" "$MENU_CLICK_Y" 3
sleep 0.6
MENUS=$(field 'len(d.get("window_menus", []))')
check 'a right click opens the Shell window menu' \
    "$([ "$MENUS" = 1 ] && echo 1 || echo 0)" "menus=$MENUS"
MENU_ITEMS=$(field 'len(d["window_menus"][0]["items"]) if d.get("window_menus") else 0')
MENU_MIN_ITEMS=7
[ "$HAS_EXTERNAL_CONSTRAINT" = 1 ] && MENU_MIN_ITEMS=8
check 'the window menu carries the Shell entries' \
    "$([ "$MENU_ITEMS" -ge "$MENU_MIN_ITEMS" ] && echo 1 || echo 0)" \
    "items=$MENU_ITEMS min=$MENU_MIN_ITEMS"
if [ "$HAS_EXTERNAL_CONSTRAINT" = 0 ]; then
    W2W_MENU=$(field 'next(("yes" if "Fullscreen to Window" in m.get("items", []) else "no") for m in d.get("window_menus", []))')
    check 'the window menu hides fullscreen to window' \
        "$([ "$W2W_MENU" = no ] && echo 1 || echo 0)" \
        "item=${W2W_MENU:-missing}"
fi
MENU_SETTINGS=$(field 'next(("yes" if "Window Settings" in m.get("items", []) else "no") for m in d.get("window_menus", []))')
check 'the window menu offers window settings' \
    "$([ "$MENU_SETTINGS" = yes ] && echo 1 || echo 0)" \
    "item=${MENU_SETTINGS:-missing}"
MENU_OWNED=$(field 'next(("yes" if "Maximize" in m.get("items", []) and "Tile Left" in m.get("items", []) and "Tile Right" in m.get("items", []) else "no") for m in d.get("window_menus", []))')
check 'the managed window menu offers owned maximize and half-tile entries' \
    "$([ "$MENU_OWNED" = yes ] && echo 1 || echo 0)" \
    "entries=$(field 'str(d.get("window_menus", []))')"
MENU_AT=$(field 'next("%d %d" % (m["x"], m["y"]) for m in d.get("window_menus", []))')
read -r MENU_X MENU_Y <<<"$MENU_AT"
check 'the window menu opens at the click' \
    "$([ "$MENU_X" -ge $((MENU_CLICK_X - 96)) ] &&
        [ "$MENU_X" -le $((MENU_CLICK_X + 8)) ] &&
        [ "$MENU_Y" -ge $((MENU_CLICK_Y - 4)) ] &&
        [ "$MENU_Y" -le $((MENU_CLICK_Y + 60)) ] && echo 1 || echo 0)" \
    "menu=$MENU_X,$MENU_Y click=$MENU_CLICK_X,$MENU_CLICK_Y"
check 'the right click is logged' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'menu [0-9]* x=' && echo 1 || echo 0)"
call "$HOOK.CaptureStage" "$STATE/window-menu.png"
call "$HOOK.Key" 65307 # Escape closes the popup.
sleep 0.4
MENUS=$(field 'len(d.get("window_menus", []))')
check 'Escape closes the window menu' \
    "$([ "$MENUS" = 0 ] && echo 1 || echo 0)" "menus=$MENUS"
AFTER_MENU=$(field 'next("%d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'the right click leaves the window in place' \
    "$([ "$AFTER_MENU" = "$X $Y $W" ] && echo 1 || echo 0)" \
    "before=$X $Y $W after=$AFTER_MENU"

echo "== maximizing and restoring =="
PRE_MAX_RECT=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((X + W / 2))" "$((Y - 19))"
call "$HOOK.PointerClick" "$((X + W / 2))" "$((Y - 19))" 1
call "$HOOK.PointerClick" "$((X + W / 2))" "$((Y - 19))" 1
sleep 0.8
wait_field MAX_TILE 4 \
    'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-default"), "none")' \
    maximized || true
check 'double-click maximizes the window into the owned max state' \
    "$([ "$MAX_TILE" = maximized ] && echo 1 || echo 0)" \
    "tile_state=${MAX_TILE:-unknown}"
MAX_FLAGS=$(field 'next("%s %s" % (w["maximized_horizontally"], w["maximized_vertically"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'the double-click maximize clears Mutter flags' \
    "$([ "$MAX_FLAGS" = 'False False' ] && echo 1 || echo 0)" \
    "flags=${MAX_FLAGS:-unknown}"
MAX_AREA=$(field 'next("%d %d %d %d" % (f["work_area"]["x"], f["work_area"]["y"], f["work_area"]["width"], f["work_area"]["height"]) for f in d.get("frames", []) if f.get("title") == "probe-default")')
read -r MAX_AX MAX_AY MAX_AW MAX_AH <<<"$MAX_AREA"
MAX_RECT=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
MAX_BAR_H=$(field 'next((f.get("titlebar_height") for f in d["frames"] if f.get("title") == "probe-default"), 37)')
check 'a maximized client is inset below the reserved strip' \
    "$([ "$MAX_RECT" = "$MAX_AX $((MAX_AY + MAX_BAR_H)) $MAX_AW $((MAX_AH - MAX_BAR_H))" ] &&
        echo 1 || echo 0)" \
    "rect=$MAX_RECT expected=$MAX_AX,$((MAX_AY + MAX_BAR_H)) $MAX_AW x $((MAX_AH - MAX_BAR_H))"
MAX_FRAME=$(field 'next("%d %d %d %d" % (f["x"], f["y"], f["width"], f["height"]) for f in d["frames"] if f.get("title") == "probe-default")')
check 'a maximized frame fills the work area' \
    "$([ "$MAX_FRAME" = "$MAX_AREA" ] && echo 1 || echo 0)" \
    "frame=$MAX_FRAME area=$MAX_AREA"
check 'a maximized window keeps the frame visible' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=false.*max=true' && echo 0 || echo 1)"
FRAME_STYLE=$(field 'next((f.get("style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'a maximized frame is square' \
    "$(printf '%s\n' "$FRAME_STYLE" |
        grep -qF 'border-radius: 0px 0px 0px 0px' && echo 1 || echo 0)" \
    "$FRAME_STYLE"
MAX_BAR=$(field 'next((f.get("titlebar_visible") for f in d["frames"] if f.get("title") == "probe-default"), None)')
check 'a reserved maximized window keeps its titlebar' \
    "$([ "$MAX_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${MAX_BAR:-unknown}"
MAX_BAR_Y=$(field 'next((f.get("titlebar_stage_y") for f in d["frames"] if f.get("title") == "probe-default"), -1)')
check 'the maximized titlebar stays in the work area' \
    "$([ "$MAX_BAR_Y" = "$MAX_AY" ] && echo 1 || echo 0)" \
    "titlebar_y=$MAX_BAR_Y work_area_y=$MAX_AY"
MAX_HANDLES=$(field 'str([h["cursor"] for h in next((f.get("resize_handles", []) for f in d["frames"] if f.get("title") == "probe-default"), []) if h["visible"]])')
check 'a maximized window hides every resize handle' \
    "$([ "$MAX_HANDLES" = "[]" ] && echo 1 || echo 0)" \
    "handles=${MAX_HANDLES:-unknown}"
MAX_EFFECTS=$(field 'd["windows"][0].get("effect_count", -1)')
check 'a maximized window leaves the actor effect-free' \
    "$([ "$MAX_EFFECTS" = 0 ] && echo 1 || echo 0)" \
    "effects=${MAX_EFFECTS:-unknown}"
call "$HOOK.CaptureStage" "$STATE/p0-maximized.png"

MARK=$(wc -l < "$LOG")
call "$HOOK.ShowWindowMenu" probe-default
sleep 0.5
RESTORE_ITEM=$(field 'next(("yes" if "Restore" in m.get("items", []) else "no") for m in d.get("window_menus", []))')
check 'the maximized window menu offers Restore' \
    "$([ "$RESTORE_ITEM" = yes ] && echo 1 || echo 0)" \
    "restore=${RESTORE_ITEM:-missing}"
call "$HOOK.ActivateWindowMenuItem" 'Restore'
call "$HOOK.Key" 65307
sleep 0.8
wait_field RESTORE_TILE 4 \
    'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-default"), "none")' \
    none || true
check 'the Restore menu item returns the window to floating' \
    "$([ "$RESTORE_TILE" = none ] && echo 1 || echo 0)" \
    "tile_state=${RESTORE_TILE:-unknown}"
FRAME_VISIBLE=$(field 'next((f.get("visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'the frame stays visible after restore' \
    "$([ "$FRAME_VISIBLE" = True ] && echo 1 || echo 0)" \
    "visible=${FRAME_VISIBLE:-unknown}"
RESTORED_RECT=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'restoring returns the saved floating client rect' \
    "$([ "$RESTORED_RECT" = "$PRE_MAX_RECT" ] && echo 1 || echo 0)" \
    "restored=$RESTORED_RECT before=$PRE_MAX_RECT"
RESTORED_BAR=$(field 'next((f.get("titlebar_visible") for f in d["frames"] if f.get("title") == "probe-default"), None)')
check 'restoring shows the reserved titlebar again' \
    "$([ "$RESTORED_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${RESTORED_BAR:-unknown}"
RESTORED_HANDLES=$(field 'str([h["cursor"] for h in next((f.get("resize_handles", []) for f in d["frames"] if f.get("title") == "probe-default"), []) if h["visible"]])')
check 'restoring brings back every resize handle' \
    "$([ "$RESTORED_HANDLES" = "['nw', 'n', 'ne', 'w', 'e', 'sw', 's', 'se']" ] && echo 1 || echo 0)" \
    "handles=${RESTORED_HANDLES:-unknown}"

X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
RESTORED_W=$(field 'd["windows"][0]["frame_rect"]["width"]')
RESTORED_H=$(field 'd["windows"][0]["frame_rect"]["height"]')
call "$HOOK.CaptureStage" "$STATE/p0-restored.png"

# After a maximize/restore enable transition the effect rebuilds its buffers;
# the tiled path must keep masking the rounded corners instead of drawing the
# square actor clipped only to the window rectangle.
check 'the restored content fills inside the bottom-left radius' \
    "$(shot_check pixel "$STATE/p0-restored.png" \
        $((X + 40)) $((Y + RESTORED_H - 6)) 36 52 71 6 &&
        echo 1 || echo 0)" \
    "pixel=$((X + 40)),$((Y + RESTORED_H - 6))"
check 'the restored content fills inside the bottom-right radius' \
    "$(shot_check pixel "$STATE/p0-restored.png" \
        $((X + RESTORED_W - 40)) $((Y + RESTORED_H - 6)) 36 52 71 6 &&
        echo 1 || echo 0)" \
    "pixel=$((X + RESTORED_W - 40)),$((Y + RESTORED_H - 6))"
for POINT in "$((X + 1)) $((Y + RESTORED_H - 1))" \
    "$((X + 3)) $((Y + RESTORED_H - 3))" \
    "$((X + RESTORED_W - 1)) $((Y + RESTORED_H - 1))" \
    "$((X + RESTORED_W - 3)) $((Y + RESTORED_H - 3))"; do
    set -- $POINT
    check "the restored bottom corner $1,$2 keeps no content" \
        "$(shot_check avoid "$STATE/p0-restored.png" "$1" "$2" 36 52 71 24 &&
            echo 1 || echo 0)" "pixel=$1,$2"
done

echo "== partial damage =="
PARTIAL_MID_X=$((X + RESTORED_W / 2))
PARTIAL_MID_Y=$((Y + RESTORED_H / 2))
PARTIAL_BOT_X=$PARTIAL_MID_X
PARTIAL_BOT_Y=$((Y + RESTORED_H - 10))
check 'the centre partial patch starts cyan' \
    "$(shot_check pixel "$STATE/p0-restored.png" "$PARTIAL_MID_X" "$PARTIAL_MID_Y" \
        0 200 255 10 && echo 1 || echo 0)" \
    "pixel=$PARTIAL_MID_X,$PARTIAL_MID_Y"
check 'the bottom-strip partial patch starts amber' \
    "$(shot_check pixel "$STATE/p0-restored.png" "$PARTIAL_BOT_X" "$PARTIAL_BOT_Y" \
        255 200 0 10 && echo 1 || echo 0)" \
    "pixel=$PARTIAL_BOT_X,$PARTIAL_BOT_Y"

# Damage only the centre patch: the direct middle repaints while the cached
# bottom corner strip stays as it was.
printf '1\n' > "$STATE/partial-phase"
sleep 0.5
call "$HOOK.CaptureStage" "$STATE/partial-middle.png"
check 'partial middle damage repaints the centre patch' \
    "$(shot_check pixel "$STATE/partial-middle.png" \
        "$PARTIAL_MID_X" "$PARTIAL_MID_Y" 255 0 204 10 &&
        echo 1 || echo 0)" "pixel=$PARTIAL_MID_X,$PARTIAL_MID_Y"
check 'partial middle damage keeps the cached bottom strip' \
    "$(shot_check pixel "$STATE/partial-middle.png" \
        "$PARTIAL_BOT_X" "$PARTIAL_BOT_Y" 255 200 0 10 &&
        echo 1 || echo 0)" "pixel=$PARTIAL_BOT_X,$PARTIAL_BOT_Y"
check 'partial middle damage keeps the corner masked' \
    "$(shot_check avoid "$STATE/partial-middle.png" \
        $((X + RESTORED_W - 1)) $((Y + RESTORED_H - 1)) 36 52 71 24 &&
        echo 1 || echo 0)" \
    "pixel=$((X + RESTORED_W - 1)),$((Y + RESTORED_H - 1))"

# Damage only the bottom strip patch: the strip tile is refreshed while the
# middle patch and the rounded corner mask stay intact.
printf '2\n' > "$STATE/partial-phase"
sleep 0.5
call "$HOOK.CaptureStage" "$STATE/partial-bottom.png"
check 'partial bottom damage repaints the strip patch' \
    "$(shot_check pixel "$STATE/partial-bottom.png" \
        "$PARTIAL_BOT_X" "$PARTIAL_BOT_Y" 0 255 128 10 &&
        echo 1 || echo 0)" "pixel=$PARTIAL_BOT_X,$PARTIAL_BOT_Y"
check 'partial bottom damage keeps the centre patch' \
    "$(shot_check pixel "$STATE/partial-bottom.png" \
        "$PARTIAL_MID_X" "$PARTIAL_MID_Y" 255 0 204 10 &&
        echo 1 || echo 0)" "pixel=$PARTIAL_MID_X,$PARTIAL_MID_Y"
check 'partial bottom damage keeps the corner masked' \
    "$(shot_check avoid "$STATE/partial-bottom.png" \
        $((X + RESTORED_W - 1)) $((Y + RESTORED_H - 1)) 36 52 71 24 &&
        echo 1 || echo 0)" \
    "pixel=$((X + RESTORED_W - 1)),$((Y + RESTORED_H - 1))"
unset SSD_DECORATION_TEST_PARTIAL SSD_DECORATION_TEST_PARTIAL_FILE

echo "== one-axis maximize requests normalize to floating =="
BEFORE_HALF=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
MARK=$(wc -l < "$LOG")
call "$HOOK.SetMaximizeFlags" probe-default true false
sleep 0.8
HALF=$(field 'd["windows"][0]["maximized"]')
check 'a horizontal-only maximize leaves the window floating' \
    "$([ "$HALF" = False ] &&
        [ "$(field 'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-default"), "none")')" = none ] &&
        echo 1 || echo 0)"
HALF_FLAGS=$(field 'next("%s %s" % (w["maximized_horizontally"], w["maximized_vertically"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'a horizontal-only maximize clears the requested flags' \
    "$([ "$HALF_FLAGS" = 'False False' ] && echo 1 || echo 0)" \
    "flags=${HALF_FLAGS:-unknown}"
check 'a horizontal-only maximize logs the normalization to none' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE '\[window-tweaks\] native-tile [0-9]+ .* -> none' &&
        echo 1 || echo 0)"
HALF_RECT=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'a horizontal-only maximize restores the floating rect' \
    "$([ "$HALF_RECT" = "$BEFORE_HALF" ] && echo 1 || echo 0)" \
    "rect=$HALF_RECT before=$BEFORE_HALF"
HALF_STYLE=$(field 'next((f.get("style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'a horizontal-only maximize keeps the rounded frame' \
    "$(printf '%s\n' "$HALF_STYLE" |
        grep -qE 'border-radius: (0|1|2)px (0|1|2)px (0|1|2)px (0|1|2)px;' &&
        echo 0 || echo 1)" \
    "$HALF_STYLE"
HALF_EFFECTS=$(field 'd["windows"][0].get("effect_count", -1)')
check 'a horizontal-only maximize keeps the content effect' \
    "$([ "${HALF_EFFECTS:-0}" -ge 1 ] && echo 1 || echo 0)" \
    "effects=${HALF_EFFECTS:-unknown}"
HALF_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'a horizontal-only maximize keeps the reserved titlebar' \
    "$([ "$HALF_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${HALF_BAR:-unknown}"

call "$HOOK.SetMaximizeFlags" probe-default false true
sleep 0.8
VERT=$(field 'd["windows"][0]["maximized"]')
check 'a vertical-only maximize on a floating rect stays floating' \
    "$([ "$VERT" = False ] &&
        [ "$(field 'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-default"), "none")')" = none ] &&
        echo 1 || echo 0)"
VERT_FLAGS=$(field 'next("%s %s" % (w["maximized_horizontally"], w["maximized_vertically"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'a vertical-only maximize clears the requested flags' \
    "$([ "$VERT_FLAGS" = 'False False' ] && echo 1 || echo 0)" \
    "flags=${VERT_FLAGS:-unknown}"
VERT_RECT=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'a vertical-only maximize restores the floating rect' \
    "$([ "$VERT_RECT" = "$BEFORE_HALF" ] && echo 1 || echo 0)" \
    "rect=$VERT_RECT before=$BEFORE_HALF"
VERT_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'a vertical-only maximize keeps the reserved titlebar' \
    "$([ "$VERT_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${VERT_BAR:-unknown}"
MARK=$(wc -l < "$LOG")
call "$HOOK.SetMaximizeFlags" probe-default false false
sleep 0.8
RESTORED_STYLE=$(field 'next((f.get("style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'leaving the one-axis maximize restores the frame radius' \
    "$(printf '%s\n' "$RESTORED_STYLE" |
        grep -qF '16px 20px' && echo 1 || echo 0)" "$RESTORED_STYLE"
REST_HALF_RECT=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'leaving the one-axis maximize keeps the floating rect' \
    "$([ "$REST_HALF_RECT" = "$BEFORE_HALF" ] && echo 1 || echo 0)" \
    "rect=$REST_HALF_RECT before=$BEFORE_HALF"
REST_HALF_EFFECTS=$(field 'd["windows"][0].get("effect_count", -1)')
check 'leaving the one-axis maximize keeps the effect attached' \
    "$([ "${REST_HALF_EFFECTS:-0}" -ge 1 ] && echo 1 || echo 0)" \
    "effects=${REST_HALF_EFFECTS:-unknown}"

echo "== overview =="
MARK=$(wc -l < "$LOG")
call "$HOOK.SetOverview" true
sleep 0.9
check 'the overview hides the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=false' && echo 1 || echo 0)"
OVERVIEW_OK=$(field '(lambda o: 1 if o and o.get("live_groups", 0) > 0 and o.get("decorations") and o.get("direct_window_clones", 0) == 0 and all(d["preview_visible"] and d["group_visible"] and d["group_opacity"] == 0 and d["content_clone"] and d["frame_clone"] and d["frame_visible"] and d["chrome_clone"] and d["chrome_visible"] and d["aligned"] and d["stacked"] and d["group_size"] == d["client_size"] for d in o["decorations"]) else 0)(d.get("overview"))')
check 'the overview previews draw the aligned frame and shadow' \
    "$OVERVIEW_OK" "overview=$(field 'str(d.get("overview"))')"
call "$HOOK.CaptureStage" "$STATE/overview.png"
call "$HOOK.SetOverview" false
sleep 0.9
check 'leaving the overview restores the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=true' && echo 1 || echo 0)"
OVERVIEW_RELEASED=$(field '(lambda o: 1 if o and not o.get("visible") and o.get("live_groups", 0) == 0 and not o.get("decorations") else 0)(d.get("overview"))')
check 'leaving the overview destroys the clone source groups' \
    "$OVERVIEW_RELEASED" "overview=$(field 'str(d.get("overview"))')"

echo "== minimize =="
MARK=$(wc -l < "$LOG")
call "$HOOK.SetMinimized" probe-default true
sleep 0.6
check 'minimizing hides the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=false.*min=true' && echo 1 || echo 0)"
call "$HOOK.SetMinimized" probe-default false
sleep 0.7
check 'restoring from minimize shows the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=true' && echo 1 || echo 0)"

echo "== titlebar control capture fallback =="
MIN_DIRECT=$(gdbus call --session --dest org.gnome.Shell \
    --object-path "$HOOK_PATH" \
    --method "$HOOK.SetControlReactive" probe-default Minimize false |
    grep -q 'true' && echo 1 || echo 0)
check 'the test can route minimize clicks away from the button actor' \
    "$MIN_DIRECT"
MIN_POS=$(field 'next("%d %d" % (b["x"] + b["width"] // 2, b["y"] + b["height"] // 2) for f in d.get("frames", []) if f.get("title") == "probe-default" for b in f.get("button_rects", []) if b.get("name") == "Minimize")')
read -r MIN_CLICK_X MIN_CLICK_Y <<<"$MIN_POS"
call "$HOOK.PointerMove" "$MIN_CLICK_X" "$MIN_CLICK_Y"
sleep 0.2
call "$HOOK.PointerClick" "$MIN_CLICK_X" "$MIN_CLICK_Y" 1
sleep 0.8
MINIMIZED_COUNT=$(field 'sum(1 for w in d["windows"] if w["title"] == "probe-default" and w["minimized"])')
check 'a minimize click reaches the control through the client capture path' \
    "$([ "$MINIMIZED_COUNT" = 1 ] && echo 1 || echo 0)" \
    "minimized=${MINIMIZED_COUNT:-0}"
call "$HOOK.SetControlReactive" probe-default Minimize true
call "$HOOK.SetMinimized" probe-default false
sleep 0.7

echo "== workspaces =="
MARK=$(wc -l < "$LOG")
call "$HOOK.SwitchWorkspace" 1 true
sleep 0.9
check 'the frame hides on another workspace' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=false' && echo 1 || echo 0)"
WV_HIDE=$(field '(lambda v: 1 if v and v.get("hidden") and all(not f["frame_visible"] and not f["chrome_visible"] and not f["resize_visible"] for f in v["hidden"]) else 0)(d.get("workspace_visibility"))')
check 'the frame and chrome hide with the client at the slide end' \
    "$WV_HIDE" "hidden=$(field 'str((d.get("workspace_visibility") or {}).get("hidden"))')"
WV_ANIM=$(field '(lambda a: 1 if a and a.get("groups_seen", 0) > 0 and a.get("windows") and all(w["frame_clone"] and w["chrome_clone"] and w["aligned"] and w["stacked"] and w["frame_visible"] and w["chrome_visible"] for w in a["windows"]) else 0)(d.get("workspace_animation"))')
check 'the workspace slide carries the aligned frame, chrome and outline' \
    "$WV_ANIM" "animation=$(field 'str(d.get("workspace_animation"))')"
call "$HOOK.SwitchWorkspace" 0 false
sleep 0.9
check 'the frame returns on the original workspace' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=true' && echo 1 || echo 0)"
WV_SHOW=$(field '(lambda v: 1 if v and v.get("shown") and all(f["frame_visible"] and f["chrome_visible"] for f in v["shown"]) else 0)(d.get("workspace_visibility"))')
check 'the frame and chrome show with the client on return' \
    "$WV_SHOW" "shown=$(field 'str((d.get("workspace_visibility") or {}).get("shown"))')"
WV_ANIM_BACK=$(field '(lambda a: 1 if a and a.get("groups_seen", 0) > 0 and a.get("windows") and all(w["frame_clone"] and w["chrome_clone"] and w["aligned"] and w["stacked"] and w["frame_visible"] and w["chrome_visible"] for w in a["windows"]) else 0)(d.get("workspace_animation"))')
check 'the returning slide carries the aligned frame and chrome too' \
    "$WV_ANIM_BACK" "animation=$(field 'str(d.get("workspace_animation"))')"

echo "== resizing from the edges =="
call "$HOOK.Focus" probe-default
sleep 0.4
read -r X Y W H <<<"$(info | python3 -c '
import json, sys
r = json.load(sys.stdin)["windows"][0]["frame_rect"]
print(r["x"], r["y"], r["width"], r["height"])
')"
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((X + W - 2))" "$((Y + H / 2))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((X + W + 78))" "$((Y + H / 2))"
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.5
NEW_W=$(field 'd["windows"][0]["frame_rect"]["width"]')
check 'the right edge resizes the window' \
    "$([ "$NEW_W" -ge $((W + 70)) ] && [ "$NEW_W" -le $((W + 90)) ] && echo 1 || echo 0)" \
    "width=$NEW_W"
W=$NEW_W

Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
H=$(field 'd["windows"][0]["frame_rect"]["height"]')
TOP=$((Y - THEME_BAR + 2))
call "$HOOK.PointerMove" "$((X + W / 2))" "$TOP"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((X + W / 2))" "$((TOP - 40))"
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.5
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
NEW_H=$(field 'd["windows"][0]["frame_rect"]["height"]')
check 'the top edge grows the window upwards' \
    "$([ "$NEW_Y" -le $((Y - 35)) ] && [ "$NEW_H" -ge $((H + 35)) ] && echo 1 || echo 0)" \
    "y=$NEW_Y height=$NEW_H"
Y=$NEW_Y
H=$NEW_H

# A top resize that runs into the panel must stop at the work-area top: the
# reserved titlebar is part of the window, so the client may not be resized
# under the panel and put the titlebar outside the work area.
AREA_Y=$(field 'next(f["work_area"]["y"] for f in d.get("frames", []) if f["title"] == "probe-default")')
MARK=$(wc -l < "$LOG")
TOP=$((Y - THEME_BAR + 2))
call "$HOOK.PointerMove" "$((X + W / 2))" "$TOP"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((X + W / 2))" "$((AREA_Y + 1))"
sleep 0.4
call "$HOOK.PointerButton" 1 false
sleep 0.5
FRAME_TOP=$(field 'next(f["y"] for f in d.get("frames", []) if f["title"] == "probe-default")')
FRAME_BAR=$(field 'next(f["titlebar_height"] for f in d.get("frames", []) if f["title"] == "probe-default")')
NEW_WIN_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
NEW_H=$(field 'd["windows"][0]["frame_rect"]["height"]')
check 'a top resize stops at the work area top' \
    "$([ "$FRAME_TOP" -ge "$AREA_Y" ] && echo 1 || echo 0)" \
    "frame_y=$FRAME_TOP area_y=$AREA_Y"
check 'a top resize keeps the reserved titlebar' \
    "$(! tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'mode .* overlay' && echo 1 || echo 0)"
check 'a top resize keeps the content below the titlebar' \
    "$([ "$NEW_WIN_Y" -ge $((FRAME_TOP + FRAME_BAR)) ] && echo 1 || echo 0)" \
    "window_y=$NEW_WIN_Y frame=$FRAME_TOP+$FRAME_BAR"
Y=$NEW_WIN_Y
H=$NEW_H

echo "== a normal window at the work-area top =="
# No tile flags: the always mode keeps the reserved strip and moves the client
# down so the titlebar and shadow stay inside the work area. The titlebar must
# not hide just because the client touches the top edge.
AREA_Y=$(field 'next(f["work_area"]["y"] for f in d.get("frames", []) if f["title"] == "probe-default")')
MARK=$(wc -l < "$LOG")
call "$HOOK.WindowMove" probe-default 60 "$AREA_Y"
wait_field TOP_WIN_Y 5 'd["windows"][0]["frame_rect"]["y"]' \
    "$((AREA_Y + THEME_BAR))" || true
wait_field TOP_BAR 5 \
    'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)' \
    True || true
TOP_FRAME_Y=$(field 'next(f["y"] for f in d.get("frames", []) if f["title"] == "probe-default")')
TOP_WIN_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
TOP_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'a top-edge normal window keeps its reserved titlebar' \
    "$([ "$TOP_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${TOP_BAR:-unknown}"
check 'a top-edge normal window keeps the client below the strip' \
    "$([ "$TOP_WIN_Y" = $((AREA_Y + THEME_BAR)) ] && echo 1 || echo 0)" \
    "client_y=$TOP_WIN_Y expected=$((AREA_Y + THEME_BAR)) frame_y=$TOP_FRAME_Y"
check 'a top-edge normal window does not switch to the overlay' \
    "$(! tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'mode .* overlay' && echo 1 || echo 0)"

# Dragging the titlebar to the top edge snaps the managed frame into the
# owned max state; no Mutter move grab or native flag is involved.
read -r DRAG_X DRAG_Y DRAG_W _ <<<"$(info | python3 -c '
import json, sys
r = json.load(sys.stdin)["windows"][0]["frame_rect"]
print(r["x"], r["y"], r["width"], r["height"])
')"
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((DRAG_X + DRAG_W / 2))" \
    "$((DRAG_Y - THEME_BAR + 19))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
for y in 40 30 20 10 2; do
    call "$HOOK.PointerMove" "$((DRAG_X + DRAG_W / 2))" "$y"
    sleep 0.12
done
sleep 0.3
call "$HOOK.PointerButton" 1 false
sleep 0.8
wait_field DRAG_MAX_TILE 4 \
    'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-default"), "none")' \
    maximized || true
check 'dragging the titlebar to the top owns the max state' \
    "$([ "$DRAG_MAX_TILE" = maximized ] && echo 1 || echo 0)" \
    "tile_state=${DRAG_MAX_TILE:-unknown}"
check 'the titlebar-drag maximize logs its owned snap' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE '\[window-tweaks\] snap maximize [0-9]+,[0-9]+ [0-9]+x[0-9]+' &&
        echo 1 || echo 0)"
DRAG_MAX_FLAGS=$(field 'next("%s %s" % (w["maximized_horizontally"], w["maximized_vertically"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'the titlebar-drag maximize clears Mutter flags' \
    "$([ "$DRAG_MAX_FLAGS" = 'False False' ] && echo 1 || echo 0)" \
    "flags=${DRAG_MAX_FLAGS:-unknown}"
DRAG_MAX_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'a titlebar-drag maximize keeps the reserved titlebar' \
    "$([ "$DRAG_MAX_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${DRAG_MAX_BAR:-unknown}"
call "$HOOK.ShowWindowMenu" probe-default
sleep 0.5
call "$HOOK.ActivateWindowMenuItem" 'Restore'
call "$HOOK.Key" 65307
sleep 0.8
DRAG_MAX_BACK=$(field 'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-default"), "none")')
check 'restoring after the titlebar maximize clears the owned tile' \
    "$([ "$DRAG_MAX_BACK" = none ] && echo 1 || echo 0)" \
    "tile_state=${DRAG_MAX_BACK:-unknown}"
DRAG_MAX_BACK_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'restoring after the titlebar maximize shows the titlebar' \
    "$([ "$DRAG_MAX_BACK_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${DRAG_MAX_BACK_BAR:-unknown}"

# A side edge drop snaps the managed frame into the owned left half. Reserved
# modes inset the client below the titlebar inside the exact floor half.
call "$HOOK.WindowMove" probe-default 100 200
sleep 0.6
read -r DRAG_X DRAG_Y DRAG_W _ <<<"$(info | python3 -c '
import json, sys
r = json.load(sys.stdin)["windows"][0]["frame_rect"]
print(r["x"], r["y"], r["width"], r["height"])
')"
call "$HOOK.PointerMove" "$((DRAG_X + DRAG_W / 2))" \
    "$((DRAG_Y - THEME_BAR + 19))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
for x in 300 250 200 150 100 60 30 10 2; do
    call "$HOOK.PointerMove" "$x" 300
    sleep 0.12
done
sleep 0.4
call "$HOOK.PointerButton" 1 false
sleep 1.0
read -r AREA_X AREA_Y AREA_W AREA_H <<<"$(field 'next("%d %d %d %d" % (f["work_area"]["x"], f["work_area"]["y"], f["work_area"]["width"], f["work_area"]["height"]) for f in d.get("frames", []) if f.get("title") == "probe-default")')"
LEFT_HALF=$((AREA_W / 2))
DRAG_TILE_TILE=$(field 'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-default"), "none")')
check 'dragging the titlebar to the left edge owns the left state' \
    "$([ "$DRAG_TILE_TILE" = left ] && echo 1 || echo 0)" \
    "tile_state=${DRAG_TILE_TILE:-unknown}"
DRAG_TILE=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'the left tile client is the exact inset half' \
    "$([ "$DRAG_TILE" = "$AREA_X $((AREA_Y + THEME_BAR)) $LEFT_HALF $((AREA_H - THEME_BAR))" ] &&
        echo 1 || echo 0)" \
    "rect=$DRAG_TILE expected=$AREA_X,$((AREA_Y + THEME_BAR)) ${LEFT_HALF}x$((AREA_H - THEME_BAR))"
DRAG_TILE_FRAME=$(field 'next("%d %d %d %d" % (f["x"], f["y"], f["width"], f["height"]) for f in d.get("frames", []) if f.get("title") == "probe-default")')
check 'the left tile frame fits the exact half' \
    "$([ "$DRAG_TILE_FRAME" = "$AREA_X $AREA_Y $LEFT_HALF $AREA_H" ] &&
        echo 1 || echo 0)" \
    "frame=$DRAG_TILE_FRAME expected=$AREA_X,$AREA_Y ${LEFT_HALF}x$AREA_H"
DRAG_TILE_FLAGS=$(field 'next("%s %s" % (w["maximized_horizontally"], w["maximized_vertically"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'the titlebar left tile clears Mutter flags' \
    "$([ "$DRAG_TILE_FLAGS" = 'False False' ] && echo 1 || echo 0)" \
    "flags=${DRAG_TILE_FLAGS:-unknown}"
DRAG_TILE_ANCHOR=$(field 'next((f.get("half_anchor") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'the titlebar left tile reports a left anchor' \
    "$([ "$DRAG_TILE_ANCHOR" = left ] && echo 1 || echo 0)" \
    "anchor=${DRAG_TILE_ANCHOR:-unknown}"
DRAG_TILE_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'the titlebar left tile keeps its titlebar inside the half' \
    "$([ "$DRAG_TILE_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${DRAG_TILE_BAR:-unknown}"
DRAG_TILE_HANDLES=$(field 'str([h["cursor"] for h in next((f.get("resize_handles", []) for f in d.get("frames", []) if f.get("title") == "probe-default"), []) if h["visible"]])')
check 'the titlebar left tile hides every resize handle' \
    "$([ "$DRAG_TILE_HANDLES" = "[]" ] && echo 1 || echo 0)" \
    "handles=${DRAG_TILE_HANDLES:-unknown}"
DRAG_TILE_STYLE=$(field 'next((f.get("style", "") for f in d.get("frames", []) if f.get("title") == "probe-default"), "")')
check 'the titlebar left tile draws a square frame' \
    "$(printf '%s\n' "$DRAG_TILE_STYLE" |
        grep -qE 'border-radius: (0|1|2)px (0|1|2)px (0|1|2)px (0|1|2)px;' &&
        echo 1 || echo 0)" \
    "$DRAG_TILE_STYLE"
DRAG_TILE_EFFECTS=$(field 'next((w.get("effect_count", -1) for w in d["windows"] if w["title"] == "probe-default"), -1)')
check 'the titlebar left tile drops the content effect' \
    "$([ "$DRAG_TILE_EFFECTS" = 0 ] && echo 1 || echo 0)" \
    "effects=${DRAG_TILE_EFFECTS:-unknown}"
call "$HOOK.ShowWindowMenu" probe-default
sleep 0.5
call "$HOOK.ActivateWindowMenuItem" 'Tile Left'
call "$HOOK.Key" 65307
sleep 0.8
DRAG_TILE_BACK=$(field 'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-default"), "none")')
check 'restoring the titlebar left tile clears the owned state' \
    "$([ "$DRAG_TILE_BACK" = none ] && echo 1 || echo 0)" \
    "tile_state=${DRAG_TILE_BACK:-unknown}"
DRAG_TILE_BACK_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'restoring the titlebar tile shows the titlebar again' \
    "$([ "$DRAG_TILE_BACK_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${DRAG_TILE_BACK_BAR:-unknown}"

# The mirrored side edge: a right-edge drop owns the right half with the
# remainder width and no resize handles.
call "$HOOK.WindowMove" probe-default 100 200
sleep 0.6
read -r DRAG_X DRAG_Y DRAG_W _ <<<"$(info | python3 -c '
import json, sys
r = json.load(sys.stdin)["windows"][0]["frame_rect"]
print(r["x"], r["y"], r["width"], r["height"])
')"
MID_X=$((DRAG_X + DRAG_W / 2))
RIGHT_TARGET=$((AREA_X + AREA_W - 2))
call "$HOOK.PointerMove" "$MID_X" "$((DRAG_Y - THEME_BAR + 19))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
for step in 2 3 4 5 6 7 8; do
    call "$HOOK.PointerMove" \
        "$((MID_X + (RIGHT_TARGET - MID_X) * step / 8))" 300
    sleep 0.12
done
sleep 0.4
call "$HOOK.PointerButton" 1 false
sleep 1.0
RIGHT_X=$((AREA_X + LEFT_HALF))
RIGHT_W=$((AREA_W - LEFT_HALF))
DRAG_RTILE_TILE=$(field 'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-default"), "none")')
check 'dragging the titlebar to the right edge owns the right state' \
    "$([ "$DRAG_RTILE_TILE" = right ] && echo 1 || echo 0)" \
    "tile_state=${DRAG_RTILE_TILE:-unknown}"
DRAG_RTILE=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'the right tile client is the exact remainder half' \
    "$([ "$DRAG_RTILE" = "$RIGHT_X $((AREA_Y + THEME_BAR)) $RIGHT_W $((AREA_H - THEME_BAR))" ] &&
        echo 1 || echo 0)" \
    "rect=$DRAG_RTILE expected=$RIGHT_X,$((AREA_Y + THEME_BAR)) ${RIGHT_W}x$((AREA_H - THEME_BAR))"
DRAG_RTILE_FRAME=$(field 'next("%d %d %d %d" % (f["x"], f["y"], f["width"], f["height"]) for f in d.get("frames", []) if f.get("title") == "probe-default")')
check 'the right tile frame fits the exact half' \
    "$([ "$DRAG_RTILE_FRAME" = "$RIGHT_X $AREA_Y $RIGHT_W $AREA_H" ] &&
        echo 1 || echo 0)" \
    "frame=$DRAG_RTILE_FRAME expected=$RIGHT_X,$AREA_Y ${RIGHT_W}x$AREA_H"
DRAG_RTILE_FLAGS=$(field 'next("%s %s" % (w["maximized_horizontally"], w["maximized_vertically"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'the titlebar right tile clears Mutter flags' \
    "$([ "$DRAG_RTILE_FLAGS" = 'False False' ] && echo 1 || echo 0)" \
    "flags=${DRAG_RTILE_FLAGS:-unknown}"
DRAG_RTILE_ANCHOR=$(field 'next((f.get("half_anchor") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'the titlebar right tile reports a right anchor' \
    "$([ "$DRAG_RTILE_ANCHOR" = right ] && echo 1 || echo 0)" \
    "anchor=${DRAG_RTILE_ANCHOR:-unknown}"
DRAG_RTILE_HANDLES=$(field 'str([h["cursor"] for h in next((f.get("resize_handles", []) for f in d.get("frames", []) if f.get("title") == "probe-default"), []) if h["visible"]])')
check 'the titlebar right tile hides every resize handle' \
    "$([ "$DRAG_RTILE_HANDLES" = "[]" ] && echo 1 || echo 0)" \
    "handles=${DRAG_RTILE_HANDLES:-unknown}"
DRAG_RTILE_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'the titlebar right tile keeps its titlebar inside the half' \
    "$([ "$DRAG_RTILE_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${DRAG_RTILE_BAR:-unknown}"
call "$HOOK.ShowWindowMenu" probe-default
sleep 0.5
call "$HOOK.ActivateWindowMenuItem" 'Tile Right'
call "$HOOK.Key" 65307
sleep 0.8
DRAG_RTILE_BACK=$(field 'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-default"), "none")')
check 'restoring the right titlebar tile clears the owned state' \
    "$([ "$DRAG_RTILE_BACK" = none ] && echo 1 || echo 0)" \
    "tile_state=${DRAG_RTILE_BACK:-unknown}"
DRAG_RTILE_BACK_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'restoring the right titlebar tile shows the titlebar again' \
    "$([ "$DRAG_RTILE_BACK_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${DRAG_RTILE_BACK_BAR:-unknown}"

# Dropping the decorated frame releases the owned tile state and restores the
# saved floating client rect before the chrome disappears.
echo "== releasing a tiled window =="
call "$HOOK.WindowMove" probe-default 100 200
sleep 0.7
call "$HOOK.Focus" probe-default
sleep 0.3
PRE_RELEASE=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
read -r PRE_RX PRE_RY PRE_RW PRE_RH <<<"$PRE_RELEASE"
call "$HOOK.SetMaximized" probe-default true
sleep 0.8
wait_field RELEASE_TILE 4 \
    'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-default"), "none")' \
    maximized || true
check 'the window is tiled before its chrome is dropped' \
    "$([ "$RELEASE_TILE" = maximized ] && echo 1 || echo 0)" \
    "tile_state=${RELEASE_TILE:-unknown}"
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks app-rules \
    '[{"glob":"*SsdProbeTest*","chrome":"none"}]'
sleep 0.8
check 'the tiled window drops its chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'drop .* rule' && echo 1 || echo 0)"
FRAME_COUNT=$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-default")')
check 'dropping the chrome removes the managed frame' \
    "$([ "$FRAME_COUNT" = 0 ] && echo 1 || echo 0)" \
    "frames=${FRAME_COUNT:-unknown}"
RELEASED_RECT=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'releasing the tile restores the floating client rect' \
    "$([ "$RELEASED_RECT" = "$PRE_RELEASE" ] && echo 1 || echo 0)" \
    "rect=$RELEASED_RECT before=$PRE_RELEASE"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks app-rules '[]'
sleep 0.8
check 'the window regains its chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"
REDECORATED=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
check 're-decorating reserves the floating strip again' \
    "$([ "$REDECORATED" = "$PRE_RX $((PRE_RY + THEME_BAR)) $PRE_RW $PRE_RH" ] && echo 1 || echo 0)" \
    "rect=$REDECORATED expected=$PRE_RX,$((PRE_RY + THEME_BAR)) ${PRE_RW}x${PRE_RH}"
REDECORATED_TILE=$(field 'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-default"), "none")')
check 're-decorating starts untiled' \
    "$([ "$REDECORATED_TILE" = none ] && echo 1 || echo 0)" \
    "tile_state=${REDECORATED_TILE:-unknown}"

echo "== closing from the reserved titlebar =="
call "$HOOK.WindowMove" probe-default 100 300
sleep 0.7
RESERVED_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'moving the redecorated window keeps its titlebar visible' \
    "$([ "$RESERVED_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${RESERVED_BAR:-unknown}"

# The restore keeps the pointer on the bar, which can leave the window's right
# edge off-screen; bring it fully into view before clicking the close button.
CLOSE_POS=$(field 'next((str(b["x"] + b["width"] // 2) + "," +
    str(b["y"] + b["height"] // 2) for f in d.get("frames", [])
    if f.get("title") == "probe-default"
    for b in f.get("button_rects", []) if b.get("name") == "Close"), "0,0")')
CLOSE_X=${CLOSE_POS%,*}
CLOSE_Y=${CLOSE_POS#*,}
echo "   close button at $CLOSE_POS"
CLOSE_DIRECT=$(gdbus call --session --dest org.gnome.Shell \
    --object-path "$HOOK_PATH" \
    --method "$HOOK.SetControlReactive" probe-default Close false |
    grep -q 'true' && echo 1 || echo 0)
check 'the test can route close clicks away from the button actor' \
    "$CLOSE_DIRECT"
call "$HOOK.PointerClick" "$CLOSE_X" "$CLOSE_Y" 1
WINDOWS=
wait_field WINDOWS 3 'len(d["windows"])' 0 || true
CLOSED=0
[ "$WINDOWS" = 0 ] && CLOSED=1
check 'the close button closes the client' "$CLOSED"

echo "== a dialog child in a CSD application =="
MARK=$(wc -l < "$LOG")
spawn_group env WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    SSD_DECORATION_TEST_SSD_CHILD=1 "$CLIENT" \
    >"$STATE/probe-dialog.log" 2>&1
DIALOG_PROXY_PID=$SPAWNED_PID
COUNT=0
wait_field_ge COUNT 10 'len(d["windows"])' 2 || true
COUNT=${COUNT:-0}
CHILD_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["title"] == "probe-ssd-child"), "")' 2>/dev/null || true)
MAIN_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["title"] == "probe-csd-main"), "")' 2>/dev/null || true)
check 'the SSD dialog child appeared' \
    "$([ "$COUNT" -ge 2 ] && echo 1 || echo 0)" "windows=$COUNT"
check 'the dialog child is tagged SSD' \
    "$([ "$CHILD_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" "tag=${CHILD_TAG:-none}"
wait_log_since "$LOG" "$MARK" '\[window-tweaks\] decorate.*probe-ssd-child' 3 || true
check 'the Shell decorates the dialog child' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q '\[window-tweaks\] decorate.*probe-ssd-child' && echo 1 || echo 0)"
check 'the CSD main window stays untagged' \
    "$([ "$MAIN_TAG" != ssd-frame:ssd ] && echo 1 || echo 0)" "tag=${MAIN_TAG:-none}"
call "$HOOK.WindowClose" probe-ssd-child
call "$HOOK.WindowClose" probe-csd-main
sleep 0.3
stop_spawned "$DIALOG_PROXY_PID"
DIALOG_PROXY_PID=

echo "== a transient dialog =="
MARK=$(wc -l < "$LOG")
spawn_group env WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    SSD_DECORATION_TEST_DIALOG=1 "$CLIENT" \
    >"$STATE/probe-modal.log" 2>&1
DIALOG_PROXY_PID=$SPAWNED_PID
wait_log_since "$LOG" "$MARK" '\[window-tweaks\] decorate .* "probe-dialog"' 10 || true
sleep 0.3
check 'the modal dialog is decorated' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q '\[window-tweaks\] decorate .* "probe-dialog"' && echo 1 || echo 0)"
DIALOG_BUTTONS=$(field 'next((f["buttons"] for f in d["frames"] if f["title"] == "probe-dialog"), [])' 2>/dev/null || true)
check 'a dialog offers only the close control' \
    "$([ "$DIALOG_BUTTONS" = "['Close']" ] && echo 1 || echo 0)" \
    "buttons=${DIALOG_BUTTONS:-none}"
MAIN_BUTTONS=$(field 'next((f["buttons"] for f in d["frames"] if f["title"] == "probe-default"), [])' 2>/dev/null || true)
check 'a normal window keeps all three controls' \
    "$([ "$MAIN_BUTTONS" = "['Minimize', 'Maximize', 'Close']" ] && echo 1 || echo 0)" \
    "buttons=${MAIN_BUTTONS:-none}"
call "$HOOK.WindowClose" probe-dialog
call "$HOOK.WindowClose" probe-default
sleep 0.3
stop_spawned "$DIALOG_PROXY_PID"
DIALOG_PROXY_PID=

echo "== multiple windows in one client =="
MARK=$(wc -l < "$LOG")
spawn_group env -u SSD_DECORATION_TEST_SINGLE \
    WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    SSD_DECORATION_TEST_STAY=1 "$CLIENT" \
    >"$STATE/probe-multi.log" 2>&1
MULTI_PROXY_PID=$SPAWNED_PID
COUNT=0
wait_field_ge COUNT 10 'len(d["windows"])' 3 || true
COUNT=${COUNT:-0}
TAGGED=$(field 'sum(1 for w in d["windows"] if w.get("tag") == "ssd-frame:ssd")' 2>/dev/null || echo 0)
check 'the multi-window client opened three windows' \
    "$([ "$COUNT" -ge 3 ] && echo 1 || echo 0)" "windows=$COUNT"
check 'every SSD toplevel is tagged' \
    "$([ "$TAGGED" -ge 2 ] && echo 1 || echo 0)" "tagged=$TAGGED"
_multi_frames_ready() {
    local frames
    frames=$(tail -n +$((MARK + 1)) "$LOG" | grep -c '\[window-tweaks\] decorate')
    printf 'frames=%s tagged=%s\n' "$frames" "$TAGGED"
    [ "$frames" -ge "$TAGGED" ]
}
wait_until 3 'each tagged toplevel gets a frame' _multi_frames_ready ||
    true
FRAMES=$(tail -n +$((MARK + 1)) "$LOG" | grep -c '\[window-tweaks\] decorate')
check 'each tagged toplevel gets its own frame' \
    "$([ "$FRAMES" -ge "$TAGGED" ] && echo 1 || echo 0)" "frames=$FRAMES tagged=$TAGGED"
check 'the CSD window gets no frame' \
    "$([ "$FRAMES" = "$TAGGED" ] && echo 1 || echo 0)" "frames=$FRAMES tagged=$TAGGED"

CSD_RADII=
wait_field_nonempty CSD_RADII 3 \
    'next(("|".join(str(x) for x in w.get("content_radii", [])) for w in d["windows"] if w["title"] == "probe-custom"), "")' '' || true
check 'the CSD window gets the rounding shader' \
    "$([ -n "$CSD_RADII" ] && [ "$CSD_RADII" != '0|0|0|0' ] &&
       echo 1 || echo 0)" "radii=${CSD_RADII:-none}"
CSD_EFFECT_WINDOW=$(field 'next(("|".join(str(x) for x in (w.get("effect_window") or {}).get("window", [])) for w in d["windows"] if w["title"] == "probe-custom"), "")')
CSD_EFFECT_OFFSET=$(field 'next(("|".join(str(x) for x in (w.get("effect_window") or {}).get("offset", [])) for w in d["windows"] if w["title"] == "probe-custom"), "")')
CSD_EFFECT_ACTOR=$(field 'next(("|".join(str(x) for x in (w.get("effect_window") or {}).get("actor", [])) for w in d["windows"] if w["title"] == "probe-custom"), "")')
check 'the CSD effect masks the frame inside the actor' \
    "$([ -n "$CSD_EFFECT_WINDOW" ] && [ -n "$CSD_EFFECT_OFFSET" ] &&
       [ -n "$CSD_EFFECT_ACTOR" ] &&
       [ "${CSD_EFFECT_OFFSET%%|*}" -gt 0 ] &&
       [ "${CSD_EFFECT_ACTOR%%|*}" -gt "${CSD_EFFECT_WINDOW%%|*}" ] &&
       echo 1 || echo 0)" \
    "window=$CSD_EFFECT_WINDOW offset=$CSD_EFFECT_OFFSET actor=$CSD_EFFECT_ACTOR"
CSD_SELF_EFFECTS=$(field 'next((w.get("effect_count", 0) for w in d["windows"] if w["title"] == "probe-custom"), 0)')
SSD_EFFECTS=$(field 'next((w.get("effect_count", 0) for w in d["windows"] if w["title"] == "probe-default"), 0)')
BARE_EFFECTS=$(field 'next((w.get("effect_count", 0) for w in d["windows"] if w["title"] == "probe-undecorated"), 0)')
check 'the CSD window gets one effect' \
    "$([ "$CSD_SELF_EFFECTS" = 1 ] && echo 1 || echo 0)" \
    "csd=$CSD_SELF_EFFECTS"
check 'the tagged window keeps only its frame effect' \
    "$([ "$SSD_EFFECTS" = 1 ] && echo 1 || echo 0)" \
    "ssd=$SSD_EFFECTS"
check 'a tagged bare window gets no extra CSD effect' \
    "$([ "$BARE_EFFECTS" -le 1 ] && echo 1 || echo 0)" \
    "bare=$BARE_EFFECTS"
for title in probe-default probe-custom probe-undecorated; do
    call "$HOOK.WindowClose" "$title"
done
sleep 0.3
stop_spawned "$MULTI_PROXY_PID"
MULTI_PROXY_PID=

echo "== CSD rounded corners and shadow =="
# The app's own square corners must win over the smoke test's gtk.css radius,
# which would otherwise round the GTK window itself and hide a mask that stops
# short of the edge. Keep the file for the later checks and put it back after.
CSD_CSS=$STATE/config/gtk-4.0/gtk.css
if [ -f "$CSD_CSS" ]; then
    cp "$CSD_CSS" "$CSD_CSS.csd"
fi
printf '/* square CSD corner fixture */\n' > "$CSD_CSS"
sleep 0.6
MARK=$(wc -l < "$LOG")
spawn_group env SSD_DECORATION_TEST_CSD_ONLY=1 SSD_DECORATION_TEST_SQUARE=1 \
    SSD_DECORATION_TEST_CORNER=1 SSD_DECORATION_TEST_STAY=1 \
    "$CLIENT" >"$STATE/csd-square.log" 2>&1
CSD_SQUARE_PID=$SPAWNED_PID
CSD_TITLE=
wait_field_nonempty CSD_TITLE 8 \
    'next((w["title"] for w in d["windows"] if w["title"] == "probe-custom"), "")' || true
: "$CSD_TITLE"
_csd_effect_value() {
    info | python3 -c '
import json, sys
d = json.load(sys.stdin)
w = next((w for w in d["windows"] if w["title"] == "probe-custom"), None)
ch = (w or {}).get("chrome") or {}
fx = (w or {}).get("effect_window") or {}
print(len(ch.get("shadows") or []),
      "|".join(str(x) for x in (fx.get("fbo") or [])))
' 2>/dev/null || true
}
_csd_effect_ready() {
    local value shadow fbo
    value=$(_csd_effect_value)
    shadow=${value%% *}
    fbo=${value#* }
    # The chrome shadow is set on update; fboMap appears once the effect has
    # painted, so wait for both instead of racing the first frame.
    if [ -n "$shadow" ] && [ "$shadow" != 0 ] && [ -n "$fbo" ] &&
        printf '%s' "$fbo" |
            awk -F'|' 'NF == 4 && $3 > 0 && $4 > 0 {ok = 1} END {exit ok ? 0 : 1}'; then
        printf 'effect=%s\n' "$value"
        return 0
    fi
    printf 'effect=%s\n' "${value:-unknown}"
    return 1
}
wait_until 8 'CSD rounding shader and fbo map are ready' \
    _csd_effect_ready || true
CSD_EFFECT=$(_csd_effect_value)
CSD_SHADOW=${CSD_EFFECT%% *}
CSD_FBO=${CSD_EFFECT#* }
check 'the square CSD window gets the rounding shader' \
    "$([ "${CSD_SHADOW:-0}" != 0 ] &&
        printf '%s' "${CSD_FBO:-}" | awk -F'|' 'NF == 4 && $3 > 0 && $4 > 0 {ok = 1} END {exit ok ? 0 : 1}' &&
        echo 1 || echo 0)" \
    "shadow=${CSD_SHADOW:-none} fbo=${CSD_FBO:-none}"
check 'the CSD chrome draws the theme window shadow' \
    "$([ "${CSD_SHADOW:-0}" = "$CSD_SHADOW_LAYERS" ] && echo 1 || echo 0)" \
    "layers=${CSD_SHADOW:-none} expected=$CSD_SHADOW_LAYERS fbo=${CSD_FBO:-none}"
check 'the CSD shader maps the offscreen framebuffer' \
    "$(printf '%s' "${CSD_FBO:-}" | awk -F'|' 'NF == 4 && $3 > 0 && $4 > 0 {ok = 1} END {exit ok ? 0 : 1}' &&
        echo 1 || echo 0)" "fbo=${CSD_FBO:-none}"

echo "== CSD native maximize =="
CSD_PRE=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-custom")')
call "$HOOK.Focus" probe-custom
sleep 0.3
call "$HOOK.SetMaximized" probe-custom true
wait_field CSD_MAX 4 \
    'next((w.get("maximized") for w in d["windows"] if w.get("title") == "probe-custom"), False)' \
    True >/dev/null 2>&1 || true
check 'a CSD window keeps Mutter native maximize' \
    "$([ "$CSD_MAX" = True ] && echo 1 || echo 0)" \
    "maximized=${CSD_MAX:-unknown}"
CSD_FLAGS=$(field 'next("%s %s" % (w["maximized_horizontally"], w["maximized_vertically"]) for w in d["windows"] if w["title"] == "probe-custom")')
check 'a CSD maximize retains Mutter flags' \
    "$([ "$CSD_FLAGS" = 'True True' ] && echo 1 || echo 0)" \
    "flags=${CSD_FLAGS:-unknown}"
CSD_MANAGED=$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-custom" and f.get("tile_managed"))')
check 'a CSD window gets no managed tile frame' \
    "$([ "$CSD_MANAGED" = 0 ] && echo 1 || echo 0)" \
    "managed=${CSD_MANAGED:-unknown}"
call "$HOOK.SetMaximized" probe-custom false
wait_field CSD_MAX 4 \
    'next((w.get("maximized") for w in d["windows"] if w.get("title") == "probe-custom"), False)' \
    False >/dev/null 2>&1 || true
CSD_RESTORED=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-custom")')
check 'a CSD native restore returns to its floating rect' \
    "$([ "$CSD_RESTORED" = "$CSD_PRE" ] && echo 1 || echo 0)" \
    "restored=$CSD_RESTORED before=$CSD_PRE"

call "$HOOK.Focus" probe-custom
sleep 0.5
call "$HOOK.CaptureStage" "$STATE/csd-square.png"
read -r CSD_X CSD_Y CSD_W CSD_H <<<"$(info | python3 -c '
import json, sys
d = json.load(sys.stdin)
r = next(w["frame_rect"] for w in d["windows"] if w["title"] == "probe-custom")
print(r["x"], r["y"], r["width"], r["height"])
')"
CSD_IN_X=$((CSD_X + CSD_W / 4))
CSD_IN_Y=$((CSD_Y + CSD_H / 4))
check 'the CSD content stays inside its radius' \
    "$(shot_check pixel "$STATE/csd-square.png" "$CSD_IN_X" "$CSD_IN_Y" 58 43 69 8 &&
        echo 1 || echo 0)" "pixel=$CSD_IN_X,$CSD_IN_Y"
# The square client's corner text would show through a mask that stops short
# of the frame edge, and its square shadow would leave a dark block there.
for POINT in "$((CSD_X + CSD_W - 1)) $((CSD_Y + CSD_H - 1))" \
    "$((CSD_X + CSD_W - 1)) $((CSD_Y + CSD_H - 3))" \
    "$((CSD_X + CSD_W - 3)) $((CSD_Y + CSD_H - 1))" \
    "$((CSD_X)) $((CSD_Y + CSD_H - 1))" \
    "$((CSD_X)) $((CSD_Y + CSD_H - 3))" \
    "$((CSD_X + 2)) $((CSD_Y + CSD_H - 1))"; do
    set -- $POINT
    check "the CSD corner $1,$2 keeps no content" \
        "$(shot_check avoid "$STATE/csd-square.png" "$1" "$2" 58 43 69 24 &&
            echo 1 || echo 0)"
    check "the CSD corner $1,$2 keeps no corner text" \
        "$(shot_check avoid "$STATE/csd-square.png" "$1" "$2" 255 85 102 40 &&
            echo 1 || echo 0)"
done
# The corner square outside the rounded curve must be covered by the chrome
# shadow, not left as bare background (the ring strips used to stop at the
# outline band, leaving a rectangular cutout there).
CORNER_Y=$((CSD_Y + CSD_H - 3))
CORNER_LEFT_X=$((CSD_X + 3))
check 'the CSD shadow fills the bottom-left rounded corner square' \
    "$(shot_check avoid "$STATE/csd-square.png" "$CORNER_LEFT_X" "$CORNER_Y" \
        255 255 255 6 && echo 1 || echo 0)" "pixel=$CORNER_LEFT_X,$CORNER_Y"
CORNER_RIGHT_X=$((CSD_X + CSD_W - 3))
check 'the CSD shadow fills the bottom-right rounded corner square' \
    "$(shot_check avoid "$STATE/csd-square.png" "$CORNER_RIGHT_X" "$CORNER_Y" \
        255 255 255 6 && echo 1 || echo 0)" "pixel=$CORNER_RIGHT_X,$CORNER_Y"
MARK=$(wc -l < "$LOG")
call "$HOOK.SwitchWorkspace" 1 true
sleep 0.9
CSD_WV_HIDE=$(field '(lambda v: 1 if v and v.get("hidden") and all(not c["chrome_visible"] for c in v["hidden"]) else 0)(d.get("workspace_csd_visibility"))')
check 'the CSD chrome hides with its client on workspace switch' \
    "$([ "$CSD_WV_HIDE" = 1 ] && echo 1 || echo 0)" \
    "hidden=$(field 'str((d.get("workspace_csd_visibility") or {}).get("hidden"))')"
call "$HOOK.SwitchWorkspace" 0 false
sleep 0.9
CSD_WV_SHOW=$(field '(lambda v: 1 if v and v.get("shown") and all(c["chrome_visible"] for c in v["shown"]) else 0)(d.get("workspace_csd_visibility"))')
check 'the CSD chrome returns with its client on workspace switch' \
    "$([ "$CSD_WV_SHOW" = 1 ] && echo 1 || echo 0)" \
    "shown=$(field 'str((d.get("workspace_csd_visibility") or {}).get("shown"))')"

"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks csd-corner-radius 22
sleep 0.5
CSD_RADII=$(field 'next(("|".join(str(round(float(x))) for x in w.get("content_radii", [])) for w in d["windows"] if w["title"] == "probe-custom"), "")' 2>/dev/null || true)
check 'a custom CSD corner radius reaches the shader' \
    "$([ "$CSD_RADII" = '22|22|22|22' ] && echo 1 || echo 0)" \
    "radii=${CSD_RADII:-none}"
"${GSETTINGS[@]}" reset org.gnome.shell.extensions.window-tweaks csd-corner-radius
sleep 0.4
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks csd-theme-shadow false
sleep 0.5
CSD_SHADOW_OFF=$(field 'next(((w.get("chrome") or {}).get("shadow_layers") for w in d["windows"] if w["title"] == "probe-custom"), -1)' 2>/dev/null || true)
check 'turning the CSD theme shadow off drops the shadow layers' \
    "$([ "${CSD_SHADOW_OFF:-x}" = 0 ] && echo 1 || echo 0)" \
    "layers=${CSD_SHADOW_OFF:-unknown}"
"${GSETTINGS[@]}" reset org.gnome.shell.extensions.window-tweaks csd-theme-shadow
sleep 0.4
call "$HOOK.WindowClose" probe-custom
sleep 0.3
stop_spawned "$CSD_SQUARE_PID"
CSD_SQUARE_PID=
if [ -f "$CSD_CSS.csd" ]; then
    mv "$CSD_CSS.csd" "$CSD_CSS"
else
    rm -f "$CSD_CSS"
fi
sleep 0.5

finish_checks "$STATE"
