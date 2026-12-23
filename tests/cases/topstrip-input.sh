#!/bin/bash
# Top-strip input case: a GTK4/GJS client draws a clickable strip along the
# very top of its client area. The case clicks the top of a maximized window
# and reports whether the client received the press (it must) or the frame
# swallowed it and started a window drag instead.
#
# Native maximize and edge tiling keep the client input path free: the frame
# never lays an invisible hit strip over a tiled client. In a devkit/nested
# shell the demo is restored and left open afterwards so the strip and the
# chrome modes can be tried by hand (TOPSTRIP_HOLD_SECONDS, default 180).
#
# Preconditions: gjs with GTK4 GI bindings, ssd-decoration-proxy build, gnome
# shell with the extension under test.
# Run directly with: tests/cases/topstrip-input.sh
# or: tests/smoke-test.sh --case topstrip-input --devkit
# Artifacts: $STATE/{shell.log,topstrip-events.log,topstrip.out,env.sh,*.png}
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

fixture_init ssd-topstrip
fixture_prepare_theme_shell

EVENT_LOG=$STATE/topstrip-events.log
: > "$EVENT_LOG"

# A 37 px configured strip keeps the click points below the frame's reserved
# bar; the probe's own top strip is 64 px, so a click at +10 is client content.
SCHEMA_DIR=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
gsettings --schemadir "$SCHEMA_DIR" set \
    org.gnome.shell.extensions.window-tweaks titlebar-height 37

spawn_group env GDK_BACKEND=wayland WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    TOPSTRIP_PROBE_LOG="$EVENT_LOG" \
    gjs -m "$ROOT/tests/clients/topstrip-probe.gjs" \
    >"$STATE/topstrip.out" 2>&1

WINDOWS=0
wait_field WINDOWS 10 'len(d["windows"])' 1 || true
check 'the top-strip probe window appeared' \
    "$([ "${WINDOWS:-0}" = 1 ] && echo 1 || echo 0)"
wait_log_contains "$LOG" '\[window-tweaks\] decorate' 5 || true
check 'the Shell decorated the top-strip probe' \
    "$(grep -qF '[window-tweaks] decorate' "$LOG" && echo 1 || echo 0)"

TITLE=probe-topstrip
WINDOW_ID=$(field 'next(str(w["id"]) for w in d["windows"] if w["title"] == "probe-topstrip")')

rect() {
    field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-topstrip")'
}

press_since() {
    local since=$1 button=$2
    tail -n +$((since + 1)) "$EVENT_LOG" 2>/dev/null |
        grep -c "^strip-press button=$button" || true
}

click() {
    call "$HOOK.PointerMove" "$1" "$2"
    call "$HOOK.PointerButton" "${3:-1}" true
    call "$HOOK.PointerButton" "${3:-1}" false
    sleep 0.5
}

call "$HOOK.WindowMove" "$TITLE" 100 200
POS=
wait_field POS 5 \
    'next("%d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"]) for w in d["windows"] if w["title"] == "probe-topstrip")' \
    '100 200' || true
read -r X Y W H <<<"$(rect)"
check 'the probe moved into the work area' \
    "$([ "$X" = 100 ] && [ "$Y" = 200 ] && echo 1 || echo 0)" \
    "rect=$X,$Y ${W}x$H pos=${POS:-none}"

BAR=$(field 'next((f.get("titlebar_height") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), 0)')
check 'the frame reserves the configured 37 px strip' \
    "$([ "$BAR" = 37 ] && echo 1 || echo 0)" "bar=${BAR:-none}"

# Mutter reports the new window rect before the client actor is reallocated.
# Focus and paint once so pointer injection lands where the rect says it does.
call "$HOOK.Focus" "$TITLE"
call "$HOOK.Warmup"
call "$HOOK.Key" 65307
sleep 0.5
read -r X Y W H <<<"$(rect)"

echo "== control: reserved window, click the client's top strip =="
MARK=$(wc -l < "$EVENT_LOG")
click $((X + W / 2)) $((Y + 10))
CONTROL=$(press_since "$MARK" 1)
echo "observed: reserved top-strip left click -> client presses=$CONTROL"
check 'a left click on the top strip reaches the client in the reserved layout' \
    "$([ "$CONTROL" = 1 ] && echo 1 || echo 0)" "presses=$CONTROL"

echo "== maximized window =="
call "$HOOK.SetMaximized" "$TITLE" true
MAXIMIZED=
wait_field MAXIMIZED 5 'd["windows"][0]["maximized"]' True || true
call "$HOOK.Warmup"
sleep 0.5
read -r MX MY MW _ <<<"$(rect)"
check 'the probe is maximized' \
    "$([ "$MAXIMIZED" = True ] && echo 1 || echo 0)" \
    "maximized=${MAXIMIZED:-unknown}"
MAX_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-topstrip"), None)')
check 'the maximized frame hides its titlebar' \
    "$([ "$MAX_BAR" = False ] && echo 1 || echo 0)" \
    "titlebar_visible=${MAX_BAR:-unknown}"
call "$HOOK.CaptureStage" "$STATE/topstrip-maximized.png"

echo "== maximized: left click inside the frame's old strip height =="
MARK=$(wc -l < "$EVENT_LOG")
click $((MX + MW / 2)) $((MY + 10))
INSIDE=$(press_since "$MARK" 1)
echo "observed: maximized top-strip left click -> client presses=$INSIDE"

echo "== maximized: left click below the 37 px strip =="
MARK=$(wc -l < "$EVENT_LOG")
click $((MX + MW / 2)) $((MY + 50))
BELOW=$(press_since "$MARK" 1)
echo "observed: maximized +50 px left click -> client presses=$BELOW"

echo "== maximized: right click inside the frame's old strip height =="
MARK=$(wc -l < "$EVENT_LOG")
SHELL_MARK=$(wc -l < "$LOG")
click $((MX + MW / 2)) $((MY + 10)) 3
RIGHT=$(press_since "$MARK" 3)
WM_MENU=$(tail -n +$((SHELL_MARK + 1)) "$LOG" |
    grep -c "menu $WINDOW_ID " || true)
echo "observed: maximized top-strip right click -> client presses=$RIGHT shell-menu=$WM_MENU"

check 'a left click below the frame strip reaches the client' \
    "$([ "$BELOW" = 1 ] && echo 1 || echo 0)" "presses=$BELOW"
check 'a left click inside the maximized top strip reaches the client' \
    "$([ "$INSIDE" = 1 ] && echo 1 || echo 0)" \
    "presses=$INSIDE (0 means the frame swallowed the press)"
check 'a right click inside the maximized top strip reaches the client' \
    "$([ "$RIGHT" = 1 ] && echo 1 || echo 0)" \
    "presses=$RIGHT (0 means the frame swallowed the press)"
check 'the maximized top strip does not open the Shell window menu' \
    "$([ "$WM_MENU" = 0 ] && echo 1 || echo 0)" "menu-log=$WM_MENU"

call "$HOOK.Key" 65307
sleep 0.3

echo
echo "== probe events =="
cat "$EVENT_LOG" 2>/dev/null || true
echo
status=0
finish_checks "$STATE" || status=1

# A devkit run is interactive: leave the shell and the demo open so the top
# strip and the chrome modes can be tried by hand. Tiled and maximized windows
# hide their titlebar in every mode by design, so restore the window first.
if [ "${SSD_FRAME_TEST_DEVKIT:-0}" = 1 ]; then
    hold=${TOPSTRIP_HOLD_SECONDS:-180}
    call "$HOOK.SetMaximized" "$TITLE" false
    call "$HOOK.WindowMove" "$TITLE" 160 160
    gsettings --schemadir "$SCHEMA_DIR" set \
        org.gnome.shell.extensions.window-tweaks chrome-mode always
    call "$HOOK.Warmup"
    sleep 0.6
    echo
    echo "== demo left open for ${hold}s =="
    printf '   switch modes: ( . %s/env.sh; gsettings --schemadir %s set \\\n' \
        "$STATE" "$SCHEMA_DIR"
    printf '       org.gnome.shell.extensions.window-tweaks chrome-mode border )\n'
    echo "   modes: always border sliding capsule hover-transparent"
    echo "   events: $EVENT_LOG"
    sleep "$hold"
fi
exit "$status"
