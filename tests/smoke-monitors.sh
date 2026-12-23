#!/bin/bash
# Multi-monitor smoke test for the Shell frame backend.
#
# Two virtual monitors, primary first. A tagged window moved to the second
# monitor must keep its reserved frame there; maximizing it there must switch
# to the overlay state with no titlebar (no top panel on that monitor) instead
# of drawing the bar over the content.
#
# Preconditions: GTK4/GJS test client runtime, ssd-decoration-proxy build,
# private headless Shell with the extra test extension.
#
# Usage:
#   tests/smoke-monitors.sh
#   tests/smoke-monitors.sh --name my-monitor-test
#
# Environment:
#   SSD_FRAME_TEST_NAME, SSD_FRAME_TEST_STATE, SSD_DECORATION_BIN,
#   SSD_FRAME_TEST_CLIENT, CARGO, TMPDIR
# Artifacts: $STATE/{shell.log,probe.log,env.sh,monitors.png}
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

fixture_init ssd-shell-monitors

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
MARK=$(wc -l < "$LOG")
call "$HOOK.SetMaximized" probe-default true
wait_log_since "$LOG" "$MARK" 'mode .* overlay' 5 || true
MAX=$(field 'd["windows"][0]["maximized"]')
check 'the window maximizes on the second monitor' \
    "$([ "$MAX" = True ] && echo 1 || echo 0)"
check 'the frame switches to the overlay state' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* overlay' && echo 1 || echo 0)"
MON_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'a maximized window hides its titlebar' \
    "$([ "$MON_BAR" = False ] && echo 1 || echo 0)" \
    "titlebar_visible=${MON_BAR:-unknown}"
check 'the frame does not hide without a panel' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=false.*max=true' && echo 0 || echo 1)"
call "$HOOK.CaptureStage" "$STATE/monitors.png"

finish_checks "$STATE"
