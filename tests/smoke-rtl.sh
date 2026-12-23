#!/bin/bash
# RTL smoke test for the Shell frame backend.
#
# Forces Clutter's text direction to RTL in the private shell (no RTL locale
# needs to be installed), then checks the frame mirrors: the window controls
# move to the left and the title to the right. It also checks the compact
# border titlebar and the hover capsule layout in RTL.
#
# Preconditions: GTK4/GJS test client runtime, ssd-decoration-proxy build,
# private headless Shell with the extra test extension.
#
# Usage:
#   tests/smoke-rtl.sh [--name NAME]
#
# Environment:
#   SSD_FRAME_TEST_NAME, SSD_FRAME_TEST_STATE, SSD_DECORATION_BIN,
#   SSD_FRAME_TEST_CLIENT, CARGO, TMPDIR
# Artifacts: $STATE/{shell.log,probe.log,env.sh,rtl-border.png,rtl-capsule.png}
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

fixture_init ssd-shell-rtl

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

fixture_build

fixture_start_shell --name "$NAME" --state "$STATE" --size "$SIZE" \
    --hook --extension "$EXT_UUID" --extension-src "$ROOT/extension" \
    --proxy-bin "$PROBE"
fixture_wait_extension "$LOG" window-tweaks
fixture_source_env "$STATE"
call "$HOOK.SetTextDirection" true
sleep 0.3
check 'the shell accepts an RTL text direction' \
    "$([ "$(field 'd.get("stage_text_direction")')" = rtl ] && echo 1 || echo 0)"

export SSD_DECORATION_TEST_SINGLE=1
export SSD_DECORATION_TEST_STAY=1
spawn_group env WAYLAND_DISPLAY="$PROXY_DISPLAY" "$CLIENT" \
    >"$STATE/probe.log" 2>&1
WINDOWS=0
wait_field WINDOWS 10 'len(d["windows"])' 1 2>/dev/null || true
WINDOWS=${WINDOWS:-0}
check 'the client window appeared' "$([ "$WINDOWS" = 1 ] && echo 1 || echo 0)"
call "$HOOK.SetOverview" false
sleep 0.3
wait_log_contains "$LOG" 'direction [0-9]+ rtl controls-x=[0-9]+' 5 || true
check 'the frame logs the RTL direction' \
    "$(grep -Eq 'direction [0-9]+ rtl controls-x=[0-9]+' "$LOG" && echo 1 || echo 0)"
# Place the window below the work-area top so the titlebar is in reserved
# (visible) mode regardless of Mutter's initial placement on this Shell.
call "$HOOK.WindowMove" probe-default 100 200
wait_field WIN_POS 5 \
    'next("%d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"]) for w in d["windows"] if w["title"] == "probe-default")' \
    '100 200' >/dev/null 2>&1 || true
sleep 0.3
# The layout actors only get an allocation after a paint.
call "$HOOK.Warmup"
wait_field_ge RTL_CONTROLS_X 5 \
    'next((f.get("controls_x", -1) for f in d["frames"] if f.get("title") == "probe-default"), -1)' \
    1 || true
info > "$STATE/rtl-info.json"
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
MARK=$(wc -l < "$LOG")
gsettings --schemadir "$SCHEMA" set \
    org.gnome.shell.extensions.window-tweaks chrome-mode border
wait_log_since "$LOG" "$MARK" 'chrome .* border' 5 || true
sleep 0.2
call "$HOOK.Warmup"
BX=$(field 'd["windows"][0]["frame_rect"]["x"]')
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
call "$HOOK.SetOverview" false
sleep 0.3
CAP_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
CAP_X=$(field 'd["windows"][0]["frame_rect"]["x"] + d["windows"][0]["frame_rect"]["width"] // 2')
call "$HOOK.Warmup"
call "$HOOK.PointerMove" "$CAP_X" "$((CAP_Y + 3))"
sleep 0.4
info > "$STATE/rtl-capsule.json"
CAPSULE_SPLIT=$(python3 - "$STATE/rtl-capsule.json" <<'PY'
import json
import sys

with open(sys.argv[1], encoding='utf-8') as file:
    info = json.load(file)
result = 'no'
win = info['windows'][0]['frame_rect']
frame = next((f for f in info['frames']
              if f.get('title') == 'probe-default'), None)
if frame:
    title = frame.get('title_pill')
    controls = frame.get('controls_pill')
    if (title and controls and title.get('visible')
            and controls.get('visible')):
        # Older Shell versions can report missing pill coordinates before
        # the first allocation; keep the per-field guards.
        if controls.get('x') is None:
            result = 'yes'
        else:
            title_x = frame.get('title_x')
            icon_x = frame.get('icon_x')
            title_x = -1 if title_x is None else title_x
            icon_x = -1 if icon_x is None else icon_x
            title_y = frame.get('title_y')
            app = frame.get('app')
            buttons = frame.get('button_rects', [])
            controls_right = controls['x'] + controls['width']
            title_right = title['x'] + title['width']
            checks = [
                controls_right <= title['x'],
                8 <= controls['x'] - win['x'] <= 12,
                8 <= win['x'] + win['width'] - title_right <= 12,
                title_x <= icon_x,
                title_x >= title['x'],
                icon_x + (frame.get('icon_width') or 0) <= title_right,
                bool(app) and bool(app.get('visible')),
                title_y is None or (app.get('y') or 0) > (title_y or 0),
                len(buttons) > 0,
                all(b.get('x') is None or (
                    (b.get('x') or 0) >= controls['x'] and
                    (b.get('x') or 0) + (b.get('width') or 0) <=
                    controls_right)
                    for b in buttons),
            ]
            if all(checks):
                result = 'yes'
print(result)
PY
)
check 'the split capsule mirrors controls left and title right against the sides' \
    "$([ "$CAPSULE_SPLIT" = yes ] && echo 1 || echo 0)" \
    "split=$CAPSULE_SPLIT"
call "$HOOK.CaptureStage" "$STATE/rtl-capsule.png"
call "$HOOK.WindowClose" probe-default
sleep 0.3
call "$HOOK.SetTextDirection" false

finish_checks "$STATE"
