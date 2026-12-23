#!/bin/bash
# Monitor hotplug test for the Shell frame backend.
#
# Unplugs one of the headless shell's two virtual monitors through Mutter's
# DisplayConfig while a decorated window sits on it, then plugs it back. The
# window keeps its old monitor number for a moment, so the test checks that
# the frame clamps it instead of asking Mutter for a monitor that is gone (its
# scale and work-area getters assert), that the frame follows the window onto
# the remaining monitor and back, and that neither step raises a Mutter
# critical.
#
# Preconditions: GTK4/GJS test client runtime, ssd-decoration-proxy build,
# private headless Shell with two monitors and the extra test extension.
#
# Usage:
#   tests/smoke-hotplug.sh
#   tests/smoke-hotplug.sh --name my-hotplug-test
#
# Environment:
#   SSD_FRAME_TEST_NAME, SSD_FRAME_TEST_STATE, SSD_DECORATION_BIN,
#   SSD_FRAME_TEST_CLIENT, CARGO, TMPDIR
# Artifacts: $STATE/{shell.log,probe.log,env.sh,hotplug.png}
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

fixture_init ssd-shell-hotplug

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

SET_LAYOUT=$HERE/set-monitor-layout.gjs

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

call "$HOOK.Warmup"
call "$HOOK.Key" 65307
sleep 0.4

WINDOW_ID=$(field 'd["windows"][0]["id"]')
BAR=37

echo "== moving the window onto the second monitor =="
MARK=$(wc -l < "$LOG")
call "$HOOK.WindowMove" probe-default 1400 200
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
wait_log_since "$LOG" "$MARK" \
    "layout $WINDOW_ID always $X,$((Y - BAR))" 5 || true
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the window sits on the second monitor' \
    "$(field 'd["windows"][0]["monitor"]' | grep -qx 1 && echo 1 || echo 0)"
check 'the frame reserves the strip there' \
    "$(tail -n +$((MARK + 1)) "$LOG" | \
       grep -qF "layout $WINDOW_ID always $X,$((Y - BAR))" && echo 1 || echo 0)" \
    "x=$X y=$Y"

echo "== unplugging the monitor under the window =="
MARK=$(wc -l < "$LOG")
gjs -m "$SET_LAYOUT" 0 >/dev/null || die "could not remove the second monitor"
COUNT=
MONITOR=
wait_field COUNT 5 'len(d["monitors"])' 1 || true
wait_field MONITOR 5 'd["windows"][0]["monitor"]' 0 || true
: "$COUNT" "$MONITOR"
check 'one monitor is left' \
    "$([ "$(field 'len(d["monitors"])')" = 1 ] && echo 1 || echo 0)"
check 'the window moves to the remaining monitor' \
    "$([ "$(field 'd["windows"][0]["monitor"]')" = 0 ] && echo 1 || echo 0)"
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
wait_log_since "$LOG" "$MARK" \
    "layout $WINDOW_ID always $X,$((Y - BAR))" 5 || true
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the frame follows onto the remaining monitor' \
    "$(tail -n +$((MARK + 1)) "$LOG" | \
       grep -qF "layout $WINDOW_ID always $X,$((Y - BAR))" && echo 1 || echo 0)" \
    "x=$X y=$Y"
check 'the removed monitor raises no Mutter assertion' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -qE 'CRITICAL|assertion' && echo 0 || echo 1)"

echo "== plugging the second monitor back in =="
MARK=$(wc -l < "$LOG")
gjs -m "$SET_LAYOUT" 0,1 >/dev/null || die "could not restore the second monitor"
COUNT=
MONITOR=
wait_field COUNT 5 'len(d["monitors"])' 2 || true
: "$COUNT" "$MONITOR"
check 'both monitors are back' \
    "$([ "$(field 'len(d["monitors"])')" = 2 ] && echo 1 || echo 0)"
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
# Wherever Mutter put the window after the re-plug, the frame must still be
# exactly one reserved strip above the client.
FRAME_POS=
wait_field FRAME_POS 5 \
    'next("%d %d" % (f["x"], f["y"]) for f in d["frames"] if f.get("title") == "probe-default")' \
    "$X $((Y - BAR))" || true
check 'the frame stays glued to the client after the re-plug' \
    "$([ "$FRAME_POS" = "$X $((Y - BAR))" ] && echo 1 || echo 0)" \
    "frame=${FRAME_POS:-none} client=$X,$Y"
check 'the re-plug raises no Mutter assertion' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -qE 'CRITICAL|assertion' && echo 0 || echo 1)"

echo "== moving the window back to the second monitor =="
MARK=$(wc -l < "$LOG")
call "$HOOK.WindowMove" probe-default 1400 200
wait_field MONITOR 5 'd["windows"][0]["monitor"]' 1 || true
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
FRAME_POS=
wait_field FRAME_POS 5 \
    'next("%d %d" % (f["x"], f["y"]) for f in d["frames"] if f.get("title") == "probe-default")' \
    "$X $((Y - BAR))" || true
check 'the window returns to the second monitor' \
    "$([ "$(field 'd["windows"][0]["monitor"]')" = 1 ] && echo 1 || echo 0)"
check 'the frame follows back onto the second monitor' \
    "$([ "$FRAME_POS" = "$X $((Y - BAR))" ] && echo 1 || echo 0)" \
    "x=$X y=$Y"

echo "== moving the window after the re-plug =="
MARK=$(wc -l < "$LOG")
call "$HOOK.WindowMove" probe-default 200 200
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
wait_log_since "$LOG" "$MARK" \
    "layout $WINDOW_ID always $X,$((Y - BAR))" 5 || true
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the frame still follows the window' \
    "$(tail -n +$((MARK + 1)) "$LOG" | \
       grep -qF "layout $WINDOW_ID always $X,$((Y - BAR))" && echo 1 || echo 0)" \
    "x=$X y=$Y"
call "$HOOK.CaptureStage" "$STATE/hotplug.png"
call "$HOOK.WindowClose" probe-default
sleep 0.3

finish_checks "$STATE"
