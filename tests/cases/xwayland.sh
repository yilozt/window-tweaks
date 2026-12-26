#!/bin/bash
# XWayland/X11 decoration case: GNOME Shell 49+ takes over eligible X11 SSD
# windows through _NET_WM_WINDOW_TAG, strips Mutter's X11 frame, draws the Shell
# Frame with a reserved titlebar strip, leaves X11 CSD/frameless windows alone,
# follows runtime _MOTIF_WM_HINTS toggles and cleans up on close.
#
# Preconditions: GNOME Shell 49+ (the X11 tag atom is absent on 46-48),
# ssd-decoration-proxy build, Xlib development files for tests/build-x11-probe.sh,
# and Xwayland DISPLAY/XAUTHORITY exported by the private headless Shell fixture.
# Run directly with: SSD_FRAME_TEST_NAME=... tests/cases/xwayland.sh
# or through tests/smoke-test.sh --case xwayland.
# Artifacts: $STATE/{shell.log,x11-*.log,env.sh,*.png}
# Exit status: 0 all checks pass or the case skips below Shell 49,
#              1 a check failed, 2 bad usage/setup.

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

fixture_init ssd-xwayland

if [ "${SHELL_MAJOR:-0}" -lt 49 ]; then
    skip 'XWayland SSD takeover' \
        "requires GNOME Shell 49+ (shell ${SHELL_MAJOR:-unknown})"
    finish_checks "$STATE"
    exit $?
fi

fixture_build_x11_probe
fixture_prepare_theme_shell
ERROR_MARK=$(wc -l < "$LOG")

echo "== Xwayland environment =="
SHELL_DISPLAY=$(getenv DISPLAY 2>/dev/null || true)
SHELL_XAUTHORITY=$(getenv XAUTHORITY 2>/dev/null || true)
check 'the Shell process sees Xwayland DISPLAY and XAUTHORITY' \
    "$([ -n "$SHELL_DISPLAY" ] && [ -n "$SHELL_XAUTHORITY" ] &&
        echo 1 || echo 0)" \
    "DISPLAY=${SHELL_DISPLAY:-none} XAUTHORITY=${SHELL_XAUTHORITY:-none}"
check 'the test environment shares the Shell Xwayland display' \
    "$([ -n "${DISPLAY:-}" ] && [ -n "${XAUTHORITY:-}" ] &&
        [ "$DISPLAY" = "$SHELL_DISPLAY" ] &&
        [ "$XAUTHORITY" = "$SHELL_XAUTHORITY" ] && echo 1 || echo 0)" \
    "env=${DISPLAY:-none}/${XAUTHORITY:-none} shell=${SHELL_DISPLAY:-none}/${SHELL_XAUTHORITY:-none}"

echo "== an eligible X11 SSD window is taken over =="
SSD_LOG=$STATE/x11-ssd.log
spawn_group "$X11_PROBE" --title x11-ssd-probe \
    --class org.example.X11Probe --instance x11-probe \
    --geometry 420x280+120+160 --decorated >"$SSD_LOG" 2>&1
X11_SSD_PID=$SPAWNED_PID

wait_log_contains "$SSD_LOG" '^x11-probe ready xid=' 5 || true
check 'the X11 SSD probe maps its window' \
    "$(grep -q '^x11-probe ready xid=' "$SSD_LOG" && echo 1 || echo 0)"

SSD_WINDOWS=
wait_field SSD_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-ssd-probe")' 1 || true
check 'the X11 SSD window appears in the Shell window list' \
    "$([ "$SSD_WINDOWS" = 1 ] && echo 1 || echo 0)" \
    "windows=${SSD_WINDOWS:-0}"

SSD_CLASS=$(field 'next((w.get("wm_class", "") for w in d["windows"] if w["title"] == "x11-ssd-probe"), "")')
SSD_INSTANCE=$(field 'next((w.get("wm_class_instance", "") for w in d["windows"] if w["title"] == "x11-ssd-probe"), "")')
SSD_CLIENT_TYPE=$(field 'next((w.get("client_type") for w in d["windows"] if w["title"] == "x11-ssd-probe"), -1)')
check 'the probe exposes its WM_CLASS' \
    "$([ "$SSD_CLASS" = org.example.X11Probe ] &&
        [ "$SSD_INSTANCE" = x11-probe ] && echo 1 || echo 0)" \
    "class=${SSD_CLASS:-none} instance=${SSD_INSTANCE:-none}"
# Meta.WindowClientType is WAYLAND=0, X11=1.
check 'the probe is an X11 client' \
    "$([ "$SSD_CLIENT_TYPE" = 1 ] && echo 1 || echo 0)" \
    "client_type=${SSD_CLIENT_TYPE:-none}"

SSD_TAG=
wait_field SSD_TAG 10 \
    'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-ssd-probe"), "")' \
    ssd-frame:ssd || true
check 'the helper tags the X11 SSD window ssd-frame:ssd' \
    "$([ "$SSD_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" \
    "tag=${SSD_TAG:-none}"

SSD_DECORATED=
wait_field SSD_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-ssd-probe"), None)' \
    False || true
check 'Mutter strips its own X11 frame (decorated=false)' \
    "$([ "$SSD_DECORATED" = False ] && echo 1 || echo 0)" \
    "decorated=${SSD_DECORATED:-none}"

FRAME_COUNT=
wait_field FRAME_COUNT 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-ssd-probe")' \
    1 || true
check 'the Shell Frame exists for the X11 SSD window' \
    "$([ "$FRAME_COUNT" = 1 ] && echo 1 || echo 0)" \
    "frames=${FRAME_COUNT:-0}"

wait_log_since "$LOG" "$ERROR_MARK" \
    '\[window-tweaks\] decorate .* "x11-ssd-probe"' 5 || true
check 'the extension logs the decoration of the X11 window' \
    "$(tail -n +$((ERROR_MARK + 1)) "$LOG" |
        grep -qE '\[window-tweaks\] decorate .* "x11-ssd-probe"' &&
        echo 1 || echo 0)"

call "$HOOK.WindowMove" x11-ssd-probe 100 200
SSD_POS=
wait_field SSD_POS 5 \
    'next("%d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"]) for w in d["windows"] if w["title"] == "x11-ssd-probe")' \
    '100 200' || true
check 'the X11 SSD window moves through the Shell hook' \
    "$([ "$SSD_POS" = '100 200' ] && echo 1 || echo 0)" \
    "rect=${SSD_POS:-none}"

call "$HOOK.Warmup"
SSD_LAYOUT=
wait_field_nonempty SSD_LAYOUT 5 \
    'next(("ok" for f in d.get("frames", []) for w in d.get("windows", []) if f.get("title") == "x11-ssd-probe" and w.get("title") == "x11-ssd-probe" and f.get("visible") and f.get("titlebar_height", 0) > 0 and f.get("below") == "x11-ssd-probe" and f.get("x") == w["frame_rect"]["x"] and f.get("y") == w["frame_rect"]["y"] - f["titlebar_height"] and f.get("width") == w["frame_rect"]["width"] and f.get("height") == w["frame_rect"]["height"] + f["titlebar_height"]), "")' \
    || true
SSD_BAR=$(field 'next((f.get("titlebar_height") for f in d.get("frames", []) if f.get("title") == "x11-ssd-probe"), 0)')
SSD_CHROME=$(field 'next(("yes" for f in d.get("frames", []) if f.get("title") == "x11-ssd-probe" and f.get("chrome") and f["chrome"].get("active")), "no")')
check 'the Shell Frame reserves its titlebar strip above the X11 client' \
    "$([ "$SSD_LAYOUT" = ok ] && echo 1 || echo 0)" \
    "layout=${SSD_LAYOUT:-missing} bar=${SSD_BAR:-0} chrome=${SSD_CHROME:-no}"
check 'the Shell Frame draws a titlebar strip' \
    "$([ "${SSD_BAR:-0}" -gt 0 ] && echo 1 || echo 0)" \
    "height=${SSD_BAR:-0}"
check 'the Shell Frame owns a chrome actor' \
    "$([ "$SSD_CHROME" = yes ] && echo 1 || echo 0)" \
    "chrome=${SSD_CHROME:-no}"

call "$HOOK.CaptureStage" "$STATE/x11-ssd.png"
read -r SSD_X SSD_Y SSD_W SSD_H <<<"$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "x11-ssd-probe")')"
check 'the X11 SSD client content paints inside its Shell Frame' \
    "$(shot_check pixel "$STATE/x11-ssd.png" \
        $((SSD_X + SSD_W / 2)) $((SSD_Y + SSD_H / 2)) 36 52 71 8 &&
        echo 1 || echo 0)" \
    "pixel=$((SSD_X + SSD_W / 2)),$((SSD_Y + SSD_H / 2))"

echo "== an X11 CSD/frameless window is left alone =="
CSD_LOG=$STATE/x11-csd.log
spawn_group "$X11_PROBE" --title x11-csd-probe \
    --class org.example.X11Probe --instance x11-probe-csd \
    --geometry 360x240+620+180 --undecorated --frame-extents 0,0,30,30 \
    >"$CSD_LOG" 2>&1
X11_CSD_PID=$SPAWNED_PID

wait_log_contains "$CSD_LOG" '^x11-probe ready xid=' 5 || true
check 'the X11 CSD probe maps its window' \
    "$(grep -q '^x11-probe ready xid=' "$CSD_LOG" && echo 1 || echo 0)"
CSD_WINDOWS=
wait_field CSD_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-csd-probe")' 1 || true
check 'the X11 CSD window appears in the Shell window list' \
    "$([ "$CSD_WINDOWS" = 1 ] && echo 1 || echo 0)" \
    "windows=${CSD_WINDOWS:-0}"

# Negative takeover check: the helper's window-map pass has no positive state
# to poll, so give its event loop one settled turn before reading the result.
sleep 0.5
CSD_TAG=$(field 'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-csd-probe"), "")')
CSD_DECORATED=$(field 'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-csd-probe"), None)')
CSD_FRAMES=$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-csd-probe")')
CSD_CLIENT_TYPE=$(field 'next((w.get("client_type") for w in d["windows"] if w["title"] == "x11-csd-probe"), -1)')
check 'the X11 CSD window is not tagged ssd-frame:ssd' \
    "$([ -z "$CSD_TAG" ] && echo 1 || echo 0)" \
    "tag=${CSD_TAG:-none}"
check 'the X11 CSD window stays undecorated' \
    "$([ "$CSD_DECORATED" = False ] && echo 1 || echo 0)" \
    "decorated=${CSD_DECORATED:-none}"
check 'no Shell Frame is created for the X11 CSD window' \
    "$([ "$CSD_FRAMES" = 0 ] && echo 1 || echo 0)" \
    "frames=${CSD_FRAMES:-unknown}"
check 'the CSD probe stays mapped as an X11 client' \
    "$([ "$CSD_CLIENT_TYPE" = 1 ] && echo 1 || echo 0)" \
    "client_type=${CSD_CLIENT_TYPE:-none}"

call "$HOOK.CaptureStage" "$STATE/x11-csd.png"
read -r CSD_CX CSD_CY <<<"$(field 'next("%d %d" % (w["frame_rect"]["x"] + w["frame_rect"]["width"] // 2, w["frame_rect"]["y"] + w["frame_rect"]["height"] // 2) for w in d["windows"] if w["title"] == "x11-csd-probe")')"
check 'the X11 CSD client keeps its own painted content' \
    "$(shot_check pixel "$STATE/x11-csd.png" "$CSD_CX" "$CSD_CY" 36 52 71 8 &&
        echo 1 || echo 0)" \
    "pixel=$CSD_CX,$CSD_CY"

echo "== runtime motif hints release and reacquire =="
SSD_LOG_MARK=$(wc -l < "$SSD_LOG")
kill -USR1 "$X11_SSD_PID"
wait_log_since "$SSD_LOG" "$SSD_LOG_MARK" \
    '^x11-probe hints=undecorated decorations=0$' 3 || true
check 'the X11 client can request undecorated at runtime' \
    "$(tail -n +$((SSD_LOG_MARK + 1)) "$SSD_LOG" |
        grep -q '^x11-probe hints=undecorated decorations=0$' &&
        echo 1 || echo 0)"

SSD_TAG=
wait_field SSD_TAG 5 \
    'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-ssd-probe"), "")' \
    '' || true
check 'setting decorations=0 clears the X11 tag' \
    "$([ -z "$SSD_TAG" ] && echo 1 || echo 0)" \
    "tag=${SSD_TAG:-none}"
FRAME_COUNT=
wait_field FRAME_COUNT 5 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-ssd-probe")' \
    0 || true
check 'setting decorations=0 destroys the Shell Frame' \
    "$([ "$FRAME_COUNT" = 0 ] && echo 1 || echo 0)" \
    "frames=${FRAME_COUNT:-0}"
SSD_DECORATED=
wait_field SSD_DECORATED 5 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-ssd-probe"), None)' \
    False || true
check 'the released X11 window stays undecorated' \
    "$([ "$SSD_DECORATED" = False ] && echo 1 || echo 0)" \
    "decorated=${SSD_DECORATED:-none}"

SSD_LOG_MARK=$(wc -l < "$SSD_LOG")
kill -USR1 "$X11_SSD_PID"
wait_log_since "$SSD_LOG" "$SSD_LOG_MARK" \
    '^x11-probe hints=decorated decorations=1$' 3 || true
check 'the X11 client can request decorations again at runtime' \
    "$(tail -n +$((SSD_LOG_MARK + 1)) "$SSD_LOG" |
        grep -q '^x11-probe hints=decorated decorations=1$' &&
        echo 1 || echo 0)"

SSD_TAG=
wait_field SSD_TAG 10 \
    'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-ssd-probe"), "")' \
    ssd-frame:ssd || true
check 'setting nonzero decorations reacquires the X11 tag' \
    "$([ "$SSD_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" \
    "tag=${SSD_TAG:-none}"
SSD_DECORATED=
wait_field SSD_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-ssd-probe"), None)' \
    False || true
check 'the reacquired X11 window stays undecorated by Mutter' \
    "$([ "$SSD_DECORATED" = False ] && echo 1 || echo 0)" \
    "decorated=${SSD_DECORATED:-none}"
FRAME_COUNT=
wait_field FRAME_COUNT 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-ssd-probe")' \
    1 || true
check 'setting nonzero decorations recreates the Shell Frame' \
    "$([ "$FRAME_COUNT" = 1 ] && echo 1 || echo 0)" \
    "frames=${FRAME_COUNT:-0}"

call "$HOOK.Warmup"
SSD_LAYOUT=
wait_field_nonempty SSD_LAYOUT 5 \
    'next(("ok" for f in d.get("frames", []) for w in d.get("windows", []) if f.get("title") == "x11-ssd-probe" and w.get("title") == "x11-ssd-probe" and f.get("visible") and f.get("titlebar_height", 0) > 0 and f.get("below") == "x11-ssd-probe" and f.get("x") == w["frame_rect"]["x"] and f.get("y") == w["frame_rect"]["y"] - f["titlebar_height"] and f.get("width") == w["frame_rect"]["width"] and f.get("height") == w["frame_rect"]["height"] + f["titlebar_height"]), "")' \
    || true
check 'the recreated Shell Frame reserves its titlebar strip again' \
    "$([ "$SSD_LAYOUT" = ok ] && echo 1 || echo 0)" \
    "layout=${SSD_LAYOUT:-missing}"

# Re-read the CSD control after the live-toggle churn so a late helper pass
# cannot escape the initial negative check.
CSD_LATE_TAG=$(field 'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-csd-probe"), "")')
CSD_LATE_FRAMES=$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-csd-probe")')
check 'the X11 CSD window stays untagged through the live toggles' \
    "$([ -z "$CSD_LATE_TAG" ] && [ "$CSD_LATE_FRAMES" = 0 ] && echo 1 || echo 0)" \
    "tag=${CSD_LATE_TAG:-none} frames=${CSD_LATE_FRAMES:-unknown}"

echo "== closing the X11 windows cleans up =="
SSD_LOG_MARK=$(wc -l < "$SSD_LOG")
CSD_LOG_MARK=$(wc -l < "$CSD_LOG")
call "$HOOK.WindowClose" x11-ssd-probe
call "$HOOK.WindowClose" x11-csd-probe
wait_log_since "$SSD_LOG" "$SSD_LOG_MARK" '^x11-probe closing$' 5 || true
wait_log_since "$CSD_LOG" "$CSD_LOG_MARK" '^x11-probe closing$' 5 || true
check 'the X11 SSD probe closes through WM_DELETE_WINDOW' \
    "$(tail -n +$((SSD_LOG_MARK + 1)) "$SSD_LOG" |
        grep -q '^x11-probe closing$' && echo 1 || echo 0)"
check 'the X11 CSD probe closes through WM_DELETE_WINDOW' \
    "$(tail -n +$((CSD_LOG_MARK + 1)) "$CSD_LOG" |
        grep -q '^x11-probe closing$' && echo 1 || echo 0)"

REMAINING_WINDOWS=
wait_field REMAINING_WINDOWS 5 \
    'sum(1 for w in d["windows"] if w["title"] in ("x11-ssd-probe", "x11-csd-probe"))' \
    0 || true
check 'the X11 windows disappear from the Shell window list' \
    "$([ "$REMAINING_WINDOWS" = 0 ] && echo 1 || echo 0)" \
    "windows=${REMAINING_WINDOWS:-unknown}"
REMAINING_FRAMES=
wait_field REMAINING_FRAMES 5 \
    'sum(1 for f in d.get("frames", []) if f.get("title") in ("x11-ssd-probe", "x11-csd-probe"))' \
    0 || true
check 'the Shell Frames are gone after close' \
    "$([ "$REMAINING_FRAMES" = 0 ] && echo 1 || echo 0)" \
    "frames=${REMAINING_FRAMES:-unknown}"
check 'closing the X11 windows leaves no Shell error' \
    "$(! tail -n +$((ERROR_MARK + 1)) "$LOG" |
        grep -qE 'JS ERROR|CRITICAL.*ssd-frame-shell' && echo 1 || echo 0)"

stop_spawned "$X11_SSD_PID"
stop_spawned "$X11_CSD_PID"

# Not checked here: restoring _MOTIF_WM_HINTS when the helper exits or gets
# SIGTERM. The test hook does not expose the per-shell helper process and the
# extension may respawn it immediately, so that lifecycle check needs a
# dedicated helper hook or lifecycle test instead of a racy kill.

finish_checks "$STATE"
