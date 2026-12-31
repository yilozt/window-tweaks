#!/bin/bash
# Monitors case: two virtual monitors, primary first. A tagged window moved to
# the second monitor must keep its reserved frame there; maximizing it there
# owns the maximized tile state inside that monitor's work area, insetting the
# client below the reserved titlebar strip.
#
# Preconditions: GTK4/GJS test client runtime, ssd-decoration-proxy build,
# gnome-shell with the extension under test.
# Run directly with: SSD_FRAME_TEST_NAME=... tests/cases/monitors.sh
# or through tests/smoke-test.sh --case monitors.
# Artifacts: $STATE/{shell.log,probe.log,env.sh,monitors.png}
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

fixture_init ssd-monitors

echo "== building =="
fixture_build

echo "== starting a two-monitor private shell =="
fixture_start_shell --name "$NAME" --state "$STATE" --size "$SIZE" \
    --monitors "$SIZE" --hook --extension "$EXT_UUID" \
    --extension-src "$ROOT/extension" --proxy-bin "$PROBE"
fixture_wait_extension "$LOG" window-tweaks
fixture_source_env "$STATE"

SCHEMA=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
gsettings --schemadir "$SCHEMA" set \
    org.gnome.shell.extensions.window-tweaks titlebar-height 37

export SSD_DECORATION_TEST_SINGLE=1
export SSD_DECORATION_TEST_STAY=1
spawn_group env WAYLAND_DISPLAY="$PROXY_DISPLAY" "$CLIENT" \
    >"$STATE/probe.log" 2>&1

WINDOWS=0
wait_field WINDOWS 10 'len(d["windows"])' 1 || true
WINDOWS=${WINDOWS:-0}
check 'the client window appeared' "$([ "$WINDOWS" = 1 ] && echo 1 || echo 0)"

MONITORS=$(field 'len(d["monitors"])')
check 'the shell has two monitors' "$([ "$MONITORS" = 2 ] && echo 1 || echo 0)" \
    "monitors=$MONITORS"
SECOND_X=$(field 'd["monitors"][1]["x"]')
check 'the second monitor starts after the primary' \
    "$([ "$SECOND_X" = 1280 ] && echo 1 || echo 0)" "x=$SECOND_X"

call "$HOOK.Warmup"
call "$HOOK.Key" 65307
sleep 0.4

echo "== moving to the second monitor =="
MARK=$(wc -l < "$LOG")
call "$HOOK.WindowMove" probe-default 1400 200
wait_log_since "$LOG" "$MARK" 'layout .* always 1400,163 ' 5 || true
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
check 'the client moves to the second monitor' \
    "$([ "$X" = 1400 ] && echo 1 || echo 0)" "x=$X"
check 'the frame follows with a reserved strip' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'layout .* always 1400,163 ' && echo 1 || echo 0)"

echo "== maximizing on the second monitor =="
call "$HOOK.SetMaximized" probe-default true
wait_field TILE_STATE 4 \
    'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-default"), "none")' \
    maximized || true
call "$HOOK.Warmup"
sleep 0.4
check 'the window maximizes on the second monitor' \
    "$([ "$TILE_STATE" = maximized ] && echo 1 || echo 0)" \
    "tile_state=${TILE_STATE:-none}"
MON_MANAGED=$(field 'next(bool(f.get("tile_managed")) for f in d.get("frames", []) if f.get("title") == "probe-default")')
check 'the maximized window is extension-managed' \
    "$([ "$MON_MANAGED" = True ] && echo 1 || echo 0)"
MON_FLAGS=$(field 'next("%s %s" % (w["maximized_horizontally"], w["maximized_vertically"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'the owned maximize clears Mutter maximize flags' \
    "$([ "$MON_FLAGS" = 'False False' ] && echo 1 || echo 0)" \
    "flags=${MON_FLAGS:-unknown}"
MON_RECT=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
MON_AREA=$(field 'next("%d %d %d %d" % (f["work_area"]["x"], f["work_area"]["y"], f["work_area"]["width"], f["work_area"]["height"]) for f in d.get("frames", []) if f.get("title") == "probe-default")')
MON_TARGET=$(field 'next("%d %d %d %d" % (f["tile_target"]["x"], f["tile_target"]["y"], f["tile_target"]["width"], f["tile_target"]["height"]) for f in d.get("frames", []) if f.get("title") == "probe-default" and f.get("tile_target"))')
read -r MON_AX MON_AY MON_AW MON_AH <<<"$MON_AREA"
MON_BAR_H=$(field 'next((f.get("titlebar_height") for f in d.get("frames", []) if f.get("title") == "probe-default"), 37)')
check 'the tile target is the second monitor work area' \
    "$([ "$MON_TARGET" = "$MON_AREA" ] && echo 1 || echo 0)" \
    "target=$MON_TARGET area=$MON_AREA"
check 'the reserved mode insets the maximized client below the bar' \
    "$([ "$MON_RECT" = "$MON_AX $((MON_AY + MON_BAR_H)) $MON_AW $((MON_AH - MON_BAR_H))" ] &&
        echo 1 || echo 0)" \
    "rect=$MON_RECT expected=$MON_AX,$((MON_AY + MON_BAR_H)) $MON_AW x $((MON_AH - MON_BAR_H))"
MON_FRAME=$(field 'next("%d %d %d %d" % (f["x"], f["y"], f["width"], f["height"]) for f in d.get("frames", []) if f.get("title") == "probe-default")')
check 'the maximized frame fills the second monitor work area' \
    "$([ "$MON_FRAME" = "$MON_AREA" ] && echo 1 || echo 0)" \
    "frame=$MON_FRAME area=$MON_AREA"
MON_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'a reserved-mode maximized window keeps its titlebar' \
    "$([ "$MON_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${MON_BAR:-unknown}"
MON_BAR_Y=$(field 'next((f.get("titlebar_stage_y") for f in d.get("frames", []) if f.get("title") == "probe-default"), -1)')
check 'the maximized titlebar stays inside the work area' \
    "$([ "$MON_BAR_Y" = "$MON_AY" ] && echo 1 || echo 0)" \
    "titlebar_y=$MON_BAR_Y work_area_y=$MON_AY"
MON_VISIBLE=$(field 'next((f.get("visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'the frame does not hide without a panel' \
    "$([ "$MON_VISIBLE" = True ] &&
        { tail -n +$((MARK + 1)) "$LOG" |
            grep -q 'visible=false.*max=true' && echo 0 || echo 1; })" \
    "visible=${MON_VISIBLE:-unknown}"
call "$HOOK.CaptureStage" "$STATE/monitors.png"

finish_checks "$STATE"
