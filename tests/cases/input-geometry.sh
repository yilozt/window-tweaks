#!/bin/bash
# Input/geometry case: titlebar drag and alignment probe, window menu,
# maximize/restore, half-maximized tiling, overview, minimize, workspaces,
# edge resizing, snapping, overlay release, quarter snap and drag restore,
# close button, Qt and GTK client variants, dialogs, multi-window CSD effects
# and CSD rounding/shadow behavior.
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
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((X + W / 2))" "$((Y - 19))"
call "$HOOK.PointerClick" "$((X + W / 2))" "$((Y - 19))" 1
call "$HOOK.PointerClick" "$((X + W / 2))" "$((Y - 19))" 1
sleep 0.8
MAX=$(field 'd["windows"][0]["maximized"]')
check 'double-click maximizes the window' \
    "$([ "$MAX" = True ] && echo 1 || echo 0)"
check 'a maximized window switches to the overlay state' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* overlay' && echo 1 || echo 0)"
check 'a maximized window keeps the frame visible' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=false.*max=true' && echo 0 || echo 1)"
FRAME_STYLE=$(field 'next((f.get("style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'a maximized frame is square' \
    "$(printf '%s\n' "$FRAME_STYLE" |
        grep -qF 'border-radius: 0px 0px 0px 0px' && echo 1 || echo 0)" \
    "$FRAME_STYLE"
MAX_BAR=$(field 'next((f.get("titlebar_visible") for f in d["frames"] if f.get("title") == "probe-default"), None)')
check 'a maximized window hides its titlebar' \
    "$([ "$MAX_BAR" = False ] && echo 1 || echo 0)" \
    "titlebar_visible=${MAX_BAR:-unknown}"
MAX_EFFECTS=$(field 'd["windows"][0].get("effect_count", -1)')
check 'a maximized window leaves the actor effect-free' \
    "$([ "$MAX_EFFECTS" = 0 ] && echo 1 || echo 0)" \
    "effects=${MAX_EFFECTS:-unknown}"
call "$HOOK.CaptureStage" "$STATE/p0-maximized.png"

MARK=$(wc -l < "$LOG")
call "$HOOK.SetMaximized" probe-default false
sleep 0.8
MAX=$(field 'd["windows"][0]["maximized"]')
check 'the window restores' "$([ "$MAX" = False ] && echo 1 || echo 0)"
check 'the frame returns to a reserved strip after restore' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* reserved' &&
        echo 1 || echo 0)"
FRAME_VISIBLE=$(field 'next((f.get("visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'the frame stays visible after restore' \
    "$([ "$FRAME_VISIBLE" = True ] && echo 1 || echo 0)" \
    "visible=${FRAME_VISIBLE:-unknown}"

X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
call "$HOOK.CaptureStage" "$STATE/p0-restored.png"

echo "== half-maximized (edge tiled) window =="
MARK=$(wc -l < "$LOG")
call "$HOOK.SetMaximizeFlags" probe-default true false
sleep 0.8
HALF=$(field 'd["windows"][0]["maximized"]')
check 'a half-maximized window stays unmaximized' \
    "$([ "$HALF" = False ] && echo 1 || echo 0)"
HALF_STYLE=$(field 'next((f.get("style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'a half-maximized window draws a square frame' \
    "$(printf '%s\n' "$HALF_STYLE" |
        grep -qF 'border-radius: 0px 0px 0px 0px' && echo 1 || echo 0)" \
    "$HALF_STYLE"
check 'a half-maximized window drops the content effect' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'effect .* off' &&
        echo 1 || echo 0)"
HALF_EFFECTS=$(field 'd["windows"][0].get("effect_count", -1)')
check 'a half-maximized window leaves the actor effect-free' \
    "$([ "$HALF_EFFECTS" = 0 ] && echo 1 || echo 0)" \
    "effects=${HALF_EFFECTS:-unknown}"
HALF_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'a left/right half-tiled window hides its titlebar' \
    "$([ "$HALF_BAR" = False ] && echo 1 || echo 0)" \
    "titlebar_visible=${HALF_BAR:-unknown}"
call "$HOOK.SetMaximizeFlags" probe-default false true
sleep 0.8
VERT_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'a top/bottom half-tiled window hides its titlebar' \
    "$([ "$VERT_BAR" = False ] && echo 1 || echo 0)" \
    "titlebar_visible=${VERT_BAR:-unknown}"
MARK=$(wc -l < "$LOG")
call "$HOOK.SetMaximizeFlags" probe-default false false
sleep 0.8
RESTORED_STYLE=$(field 'next((f.get("style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'leaving the half-maximized state restores the frame radius' \
    "$(printf '%s\n' "$RESTORED_STYLE" |
        grep -qF '16px 20px' && echo 1 || echo 0)" "$RESTORED_STYLE"
check 'leaving the half-maximized state restores the content effect' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'effect .* on' &&
        echo 1 || echo 0)"
REST_HALF_EFFECTS=$(field 'd["windows"][0].get("effect_count", -1)')
check 'leaving the half-maximized state reattaches the effect' \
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
# under the panel and flip the frame into the overlay state with its
# titlebar hidden.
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

echo "== snapping to the left half =="
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((X + W / 2))" "$((Y - 19))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" 6 300
sleep 0.3
call "$HOOK.CaptureStage" "$STATE/p1-snap-preview.png"
call "$HOOK.PointerButton" 1 false
sleep 0.8

read -r SX SY SW SH <<<"$(info | python3 -c '
import json, sys
r = json.load(sys.stdin)["windows"][0]["frame_rect"]
print(r["x"], r["y"], r["width"], r["height"])
')"
check 'the drag snaps to the left half' \
    "$([ "$SX" = 0 ] && [ "$SY" = 32 ] && [ "$SW" = 640 ] && [ "$SH" = 768 ] && echo 1 || echo 0)" \
    "rect=$SX,$SY ${SW}x$SH"
check 'the frame switches to overlay mode' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* overlay' && echo 1 || echo 0)"
check 'the overlay window uses a flat shadow' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'shadow .* flat' && echo 1 || echo 0)"
RADII=$(field '" ".join(str(x) for x in d["windows"][0].get("content_radii", []))')
check 'the snapped window squares its bottom corners' \
    "$([ "$RADII" = "0 0 0 0" ] && echo 1 || echo 0)" \
    "radii=${RADII:-none}"
SNAP_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'a snapped window hides its titlebar' \
    "$([ "$SNAP_BAR" = False ] && echo 1 || echo 0)" \
    "titlebar_visible=${SNAP_BAR:-unknown}"
call "$HOOK.CaptureStage" "$STATE/p1-snapped.png"

echo "== moving a snapped window off the top edge =="
# The snapped window has no reserved strip and no titlebar. Moving the client
# away from the work-area top returns it to the reserved layout.
MARK=$(wc -l < "$LOG")
DRAG_X=40
DRAG_Y=$((SY + 200 + THEME_BAR))
call "$HOOK.WindowMove" probe-default "$DRAG_X" "$DRAG_Y"
sleep 0.7
DRAG_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
DRAG_X=$(field 'd["windows"][0]["frame_rect"]["x"]')
check 'moving the snapped window off the top edge clears the overlay' \
    "$([ "$DRAG_X" = 40 ] && [ "$DRAG_Y" = $((SY + 200 + THEME_BAR)) ] &&
        echo 1 || echo 0)" "rect=$DRAG_X,$DRAG_Y"
check 'the frame returns to the reserved layout' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* reserved' && echo 1 || echo 0)"
MOVED_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'leaving the top edge shows the titlebar again' \
    "$([ "$MOVED_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${MOVED_BAR:-unknown}"

# Dragging a reserved window up keeps its bar in the work area instead of
# letting it slide behind the top panel and flipping the frame to overlay.
MARK=$(wc -l < "$LOG")
BAR_Y=$((DRAG_Y - THEME_BAR))
call "$HOOK.PointerMove" "$((DRAG_X + SW / 2))" "$((BAR_Y + 19))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((DRAG_X + SW / 2))" 0
sleep 0.3
TOP_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'dragging a reserved window up stops the bar at the work area top' \
    "$([ "$TOP_Y" = $((AREA_Y + THEME_BAR)) ] && echo 1 || echo 0)" \
    "y=$TOP_Y expected=$((AREA_Y + THEME_BAR))"
check 'the reserved window does not flip into the overlay' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* overlay' && echo 0 || echo 1)"
call "$HOOK.PointerMove" "$((DRAG_X + SW / 2))" 120
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.5

MARK=$(wc -l < "$LOG")
call "$HOOK.WindowMove" probe-default "$SX" "$SY"
sleep 0.6
RESTORED_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'moving back to the top edge returns to the overlay state' \
    "$([ "$RESTORED_Y" = "$SY" ] && tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'mode .* overlay' && echo 1 || echo 0)" "y=$RESTORED_Y"

# The window is tiled at the top edge now. It may still remember a reserved
# strip from an earlier state, but an overlay window keeps Mutter's rect; a
# rule that drops the chrome must not shift it up by the titlebar height.
echo "== releasing an overlay window =="
OVERLAY_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks app-rules \
    '[{"glob":"*SsdProbeTest*","chrome":"none"}]'
sleep 0.7
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'dropping the chrome keeps an overlay window in place' \
    "$([ "$NEW_Y" = "$OVERLAY_Y" ] && echo 1 || echo 0)" \
    "y=$NEW_Y expected=$OVERLAY_Y"
check 'the overlay window drops its chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'drop .* rule' && echo 1 || echo 0)"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks app-rules '[]'
sleep 0.7
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 're-decorating the overlay window leaves it in place' \
    "$([ "$NEW_Y" = "$OVERLAY_Y" ] && echo 1 || echo 0)" \
    "y=$NEW_Y expected=$OVERLAY_Y"
check 'the overlay window regains its chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"

echo "== closing from the reserved titlebar =="
call "$HOOK.WindowMove" probe-default 100 300
sleep 0.7
RESERVED_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'moving an overlay window away restores its titlebar' \
    "$([ "$RESERVED_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${RESERVED_BAR:-unknown}"

echo "== quarter snapping and drag restore =="
QWIN=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
read -r QX QY QW _ <<<"$QWIN"
QAREA=$(field 'next("%d %d %d %d" % (f["work_area"]["x"], f["work_area"]["y"], f["work_area"]["width"], f["work_area"]["height"]) for f in d.get("frames", []) if f.get("title") == "probe-default")')
read -r AX AY AW AH <<<"$QAREA"
QHALF_W=$((AW / 2))
QHALF_H=$((AH / 2))
call "$HOOK.PointerMove" "$((QX + QW / 2))" "$((QY - 19))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((AX + 6))" "$((AY + 2))"
sleep 0.3
call "$HOOK.PointerButton" 1 false
sleep 0.8
QPOS=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'the drag snaps to the top-left quarter' \
    "$([ "$QPOS" = "$AX $AY $QHALF_W $QHALF_H" ] && echo 1 || echo 0)" \
    "rect=$QPOS expected=$AX,$AY ${QHALF_W}x${QHALF_H}"
QSTYLE=$(field 'next((f.get("style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'a quarter-tiled frame is square' \
    "$(printf '%s\n' "$QSTYLE" |
        grep -qF 'border-radius: 0px 0px 0px 0px' && echo 1 || echo 0)" \
    "$QSTYLE"
QEFFECTS=$(field 'next(w.get("effect_count", -1) for w in d["windows"] if w["title"] == "probe-default")')
check 'a quarter-tiled window drops the content effect' \
    "$([ "$QEFFECTS" = 0 ] && echo 1 || echo 0)" \
    "effects=${QEFFECTS:-unknown}"
QBAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'a quarter-tiled window keeps a draggable titlebar' \
    "$([ "$QBAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${QBAR:-unknown}"
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((AX + QHALF_W / 2))" "$((AY + 19))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((AX + QHALF_W / 2))" "$((AY + 19 + 150))"
sleep 0.3
call "$HOOK.PointerButton" 1 false
sleep 0.8
QREST=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
read -r _ RY RW RH <<<"$QREST"
check 'dragging the quarter titlebar restores the normal width' \
    "$([ "$RW" = "$QW" ] && echo 1 || echo 0)" \
    "rect=$QREST width=$QW"
check 'dragging the quarter titlebar restores a normal height' \
    "$([ "$RH" -gt "$QHALF_H" ] && [ "$RY" -gt "$AY" ] && echo 1 || echo 0)" \
    "rect=$QREST"
check 'the restored window returns to the reserved layout' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* reserved' && echo 1 || echo 0)"
QREST_STYLE=$(field 'next((f.get("style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'the restored quarter window gets its radius back' \
    "$(printf '%s\n' "$QREST_STYLE" |
        grep -qF 'border-radius: 0px 0px 0px 0px' && echo 0 || echo 1)" \
    "$QREST_STYLE"
QREST_EFFECTS=$(field 'next(w.get("effect_count", -1) for w in d["windows"] if w["title"] == "probe-default")')
check 'the restored quarter window reattaches the content effect' \
    "$([ "${QREST_EFFECTS:-0}" -ge 1 ] && echo 1 || echo 0)" \
    "effects=${QREST_EFFECTS:-unknown}"

CLOSE_POS=$(field 'next((str(b["x"] + b["width"] // 2) + "," +
    str(b["y"] + b["height"] // 2) for f in d.get("frames", [])
    if f.get("title") == "probe-default"
    for b in f.get("button_rects", []) if b.get("name") == "Close"), "0,0")')
CLOSE_X=${CLOSE_POS%,*}
CLOSE_Y=${CLOSE_POS#*,}
echo "   close button at $CLOSE_POS (window width $SW)"
call "$HOOK.PointerClick" "$CLOSE_X" "$CLOSE_Y" 1
WINDOWS=
wait_field WINDOWS 3 'len(d["windows"])' 0 || true
CLOSED=0
[ "$WINDOWS" = 0 ] && CLOSED=1
check 'the close button closes the client' "$CLOSED"

echo "== Qt client =="
QT_BIN=$ROOT/tests/clients/test-client-qt
if command -v pkg-config >/dev/null 2>&1 && pkg-config --exists Qt6Widgets; then
    if [ ! -x "$QT_BIN" ] ||
        [ "$ROOT/tests/clients/test-client-qt.cpp" -nt "$QT_BIN" ]; then
        # shellcheck disable=SC2046
        g++ -std=c++17 -fPIC -O2 -o "$QT_BIN" \
            "$ROOT/tests/clients/test-client-qt.cpp" \
            $(pkg-config --cflags --libs Qt6Widgets) ||
            die "could not build the Qt client"
    fi
    MARK=$(wc -l < "$LOG")
    spawn_group env WAYLAND_DISPLAY="$PROXY_DISPLAY" "$QT_BIN" \
        >"$STATE/probe-qt.log" 2>&1
    QT_PROXY_PID=$SPAWNED_PID
    COUNT=0
    wait_field_ge COUNT 10 'len(d["windows"])' 2 || true
    COUNT=${COUNT:-0}
    QT_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["title"] == "qt-default"), "")' 2>/dev/null || true)
    FRAME_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["title"] == "qt-frameless"), "")' 2>/dev/null || true)
    check 'the Qt client windows appeared' \
        "$([ "$COUNT" -ge 2 ] && echo 1 || echo 0)" "windows=$COUNT"
    check 'the Qt default window is tagged SSD' \
        "$([ "$QT_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" "tag=${QT_TAG:-none}"
    check 'the Qt frameless window is not tagged SSD' \
        "$([ "$FRAME_TAG" != ssd-frame:ssd ] && echo 1 || echo 0)" "tag=${FRAME_TAG:-none}"
    QT_BARE_EFFECTS=$(field 'next((w.get("effect_count", 0) for w in d["windows"] if w["title"] == "qt-frameless"), 0)')
    check 'a frameless window gets no rounding effect' \
        "$([ "$QT_BARE_EFFECTS" = 0 ] && echo 1 || echo 0)" \
        "frameless=$QT_BARE_EFFECTS"
    check 'the Shell decorated the Qt window' \
        "$(tail -n +$((MARK + 1)) "$LOG" |
            grep -q '\[window-tweaks\] decorate.*qt-default' && echo 1 || echo 0)"
    call "$HOOK.Focus" qt-frameless
    sleep 0.4
    check 'losing focus marks the frame as a backdrop' \
        "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'focus .* false' && echo 1 || echo 0)"
    check 'the backdrop shadow replaces the focused shadow' \
        "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'shadow .* backdrop' && echo 1 || echo 0)"
    check 'the backdrop titlebar takes the gtk.css window colour' \
        "$(tail -n +$((MARK + 1)) "$LOG" |
            grep -q 'titlebar .* bg=#1b1b1b ' && echo 1 || echo 0)"
    check 'the backdrop fades the titlebar contents to half' \
        "$(tail -n +$((MARK + 1)) "$LOG" |
            grep -q 'focus .* false handle=128' && echo 1 || echo 0)"
    call "$HOOK.WindowClose" qt-default
    call "$HOOK.WindowClose" qt-frameless
    sleep 0.3
    stop_spawned "$QT_PROXY_PID"
    QT_PROXY_PID=
else
    echo "   skip Qt: Qt6Widgets is not installed"
fi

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
    "$((CSD_X + CSD_W - 3)) $((CSD_Y + CSD_H - 1))"; do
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
CORNER_X=$((CSD_X + 3))
CORNER_Y=$((CSD_Y + CSD_H - 3))
check 'the CSD shadow fills the rounded corner square' \
    "$(shot_check avoid "$STATE/csd-square.png" "$CORNER_X" "$CORNER_Y" \
        255 255 255 6 && echo 1 || echo 0)" "pixel=$CORNER_X,$CORNER_Y"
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
