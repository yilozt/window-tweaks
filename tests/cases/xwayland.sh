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

# Explicit --motif-decorated hints are (flags, functions, decorations, 0, 0):
# flags = FUNCTIONS|DECORATIONS, functions = 0x3e, decorations = 0x1f.
ORIG_MOTIF_STATE='0x3,0x3e,0x1f,0x0,0x0'
# The runtime SIGUSR1 toggle leaves the SSD probe requesting decorations=1
# with no functions bits: flags=2, functions=0, decorations=1.
MAIN_MOTIF_STATE='0x2,0x0,0x1,0x0,0x0'
SCHEMA_DIR=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
GSETTINGS=(gsettings --schemadir "$SCHEMA_DIR")

probe_state() {
    local log=$1 pid=$2 mark line
    mark=$(wc -l < "$log")
    kill -USR2 "$pid"
    wait_log_since "$log" "$mark" '^x11-probe state ' 3 || true
    line=$(tail -n +$((mark + 1)) "$log" |
        grep '^x11-probe state ' | tail -n 1)
    printf '%s\n' "$line"
}

probe_state_value() {
    printf '%s\n' "$1" | awk -v key="$2" '{
        prefix = key "="
        for (i = 1; i <= NF; i++) {
            if (index($i, prefix) == 1) {
                print substr($i, length(prefix) + 1)
                exit
            }
        }
    }'
}

probe_read_state() {
    local log=$1 pid=$2 state
    state=$(probe_state "$log" "$pid")
    P_MOTIF=$(probe_state_value "$state" motif || true)
    P_TAG=$(probe_state_value "$state" tag || true)
    P_BACKUP=$(probe_state_value "$state" backup || true)
}

probe_restored() {
    local log=$1 pid=$2 expected_motif=$3 state motif tag backup
    state=$(probe_state "$log" "$pid")
    motif=$(probe_state_value "$state" motif || true)
    tag=$(probe_state_value "$state" tag || true)
    backup=$(probe_state_value "$state" backup || true)
    printf 'motif=%s tag=%s backup=%s\n' \
        "${motif:-none}" "${tag:-none}" "${backup:-none}"
    [ "$motif" = "$expected_motif" ] &&
        [ "$tag" = absent ] && [ "$backup" = absent ]
}

probe_delete_tag() {
    local log=$1 pid=$2 mark
    mark=$(wc -l < "$log")
    kill -WINCH "$pid"
    wait_log_since "$log" "$mark" '^x11-probe tag-deleted$' 3 || true
    tail -n +$((mark + 1)) "$log" | grep -q '^x11-probe tag-deleted$'
}

_helper_replaced() {
    local old=$1 pid pids=''
    while IFS= read -r pid; do
        [ -n "$pid" ] || continue
        pids="${pids}${pids:+ }$pid"
        if [ "$pid" != "$old" ]; then
            return 0
        fi
    done < <(x11_helper_pids)
    printf 'helpers=%s old=%s\n' "${pids:-none}" "$old"
    return 1
}

_helper_old_gone() {
    local old=$1 pid
    while IFS= read -r pid; do
        if [ "$pid" = "$old" ]; then
            printf 'helper=%s still running\n' "$old"
            return 1
        fi
    done < <(x11_helper_pids)
    return 0
}

_helper_absent() {
    local pids
    pids=$(x11_helper_pids | tr '\n' ' ')
    if [ -z "$pids" ]; then
        return 0
    fi
    printf 'helpers=%s\n' "$pids"
    return 1
}

disable_extension() {
    local mark
    mark=$(wc -l < "$LOG")
    gnome-extensions disable "$EXT_UUID" >/dev/null 2>&1 || true
    wait_log_since "$LOG" "$mark" '\[window-tweaks\] disabled' 10 || true
}

enable_extension() {
    local mark
    mark=$(wc -l < "$LOG")
    gnome-extensions enable "$EXT_UUID" >/dev/null 2>&1 || true
    wait_log_since "$LOG" "$mark" '\[window-tweaks\] enabled' 10 || true
}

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
SSD_XID=$(sed -n 's/^x11-probe ready xid=\(0x[0-9a-f]*\)$/\1/p' \
    "$SSD_LOG" | head -n 1)

SSD_WINDOWS=
wait_field SSD_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-ssd-probe")' 1 || true
check 'the X11 SSD window appears in the Shell window list' \
    "$([ "$SSD_WINDOWS" = 1 ] && echo 1 || echo 0)" \
    "windows=${SSD_WINDOWS:-0}"

SSD_CLASS=$(field 'next((w.get("wm_class", "") for w in d["windows"] if w["title"] == "x11-ssd-probe"), "")')
SSD_INSTANCE=$(field 'next((w.get("wm_class_instance", "") for w in d["windows"] if w["title"] == "x11-ssd-probe"), "")')
SSD_CLIENT_TYPE=$(field 'next((w.get("client_type") for w in d["windows"] if w["title"] == "x11-ssd-probe"), -1)')
# Meta 51.0 does not expose get_wm_class_instance(); the class is the
# cross-version WM_CLASS assertion.
check 'the probe exposes its WM_CLASS' \
    "$([ "$SSD_CLASS" = org.example.X11Probe ] && echo 1 || echo 0)" \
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

echo "== eligibility edges =="
SKIP_LOG=$STATE/x11-skip.log
OVERRIDE_LOG=$STATE/x11-override.log
SMALL_LOG=$STATE/x11-small.log
spawn_group "$X11_PROBE" --title x11-skip-taskbar \
    --geometry 340x220+700+480 --motif-decorated --skip-taskbar \
    >"$SKIP_LOG" 2>&1
SKIP_PID=$SPAWNED_PID
spawn_group "$X11_PROBE" --title x11-override \
    --geometry 180x140+900+300 --motif-decorated --override-redirect \
    >"$OVERRIDE_LOG" 2>&1
OVERRIDE_PID=$SPAWNED_PID
spawn_group "$X11_PROBE" --title x11-small \
    --geometry 100x70+60+40 --decorated >"$SMALL_LOG" 2>&1
SMALL_PID=$SPAWNED_PID

for edge_log in "$SKIP_LOG" "$OVERRIDE_LOG" "$SMALL_LOG"; do
    wait_log_contains "$edge_log" '^x11-probe ready xid=' 5 || true
done
check 'the eligibility edge probes map their windows' \
    "$(grep -q '^x11-probe ready xid=' "$SKIP_LOG" &&
        grep -q '^x11-probe ready xid=' "$OVERRIDE_LOG" &&
        grep -q '^x11-probe ready xid=' "$SMALL_LOG" && echo 1 || echo 0)"
wait_field EDGE_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] in ("x11-skip-taskbar", "x11-small"))' \
    2 || true

# Negative eligibility checks have no positive state to poll; give the helper
# one settled turn over the map/property events before reading the result.
sleep 0.6
SKIP_TAG=$(field 'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-skip-taskbar"), "")')
SKIP_DECORATED=$(field 'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-skip-taskbar"), None)')
SKIP_FRAMES=$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-skip-taskbar")')
probe_read_state "$SKIP_LOG" "$SKIP_PID"
SKIP_MOTIF=$P_MOTIF
SKIP_TAG_PROP=$P_TAG
SKIP_BACKUP=$P_BACKUP
check 'the skip-taskbar window keeps its motif hints and gets no tag or frame' \
    "$([ -z "$SKIP_TAG" ] && [ "$SKIP_DECORATED" = True ] &&
        [ "$SKIP_FRAMES" = 0 ] && [ "$SKIP_MOTIF" = "$ORIG_MOTIF_STATE" ] &&
        [ "$SKIP_TAG_PROP" = absent ] && [ "$SKIP_BACKUP" = absent ] &&
        echo 1 || echo 0)" \
    "decorated=${SKIP_DECORATED:-none} frames=${SKIP_FRAMES:-none} motif=${SKIP_MOTIF:-none} tag=${SKIP_TAG_PROP:-none} backup=${SKIP_BACKUP:-none}"

OVERRIDE_WINDOWS=$(field 'sum(1 for w in d["windows"] if w["title"] == "x11-override")')
OVERRIDE_FRAMES=$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-override")')
probe_read_state "$OVERRIDE_LOG" "$OVERRIDE_PID"
OVERRIDE_MOTIF=$P_MOTIF
OVERRIDE_TAG=$P_TAG
OVERRIDE_BACKUP=$P_BACKUP
check 'the override-redirect window is unmanaged, untagged and untouched' \
    "$([ "$OVERRIDE_WINDOWS" = 0 ] && [ "$OVERRIDE_FRAMES" = 0 ] &&
        [ "$OVERRIDE_MOTIF" = "$ORIG_MOTIF_STATE" ] &&
        [ "$OVERRIDE_TAG" = absent ] && [ "$OVERRIDE_BACKUP" = absent ] &&
        echo 1 || echo 0)" \
    "windows=${OVERRIDE_WINDOWS:-none} frames=${OVERRIDE_FRAMES:-none} motif=${OVERRIDE_MOTIF:-none} tag=${OVERRIDE_TAG:-none} backup=${OVERRIDE_BACKUP:-none}"

SMALL_TAG=$(field 'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-small"), "")')
SMALL_DECORATED=$(field 'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-small"), None)')
SMALL_FRAMES=$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-small")')
probe_read_state "$SMALL_LOG" "$SMALL_PID"
SMALL_MOTIF=$P_MOTIF
SMALL_TAG_PROP=$P_TAG
SMALL_BACKUP=$P_BACKUP
check 'the below-minimum window keeps its motif state and gets no tag or frame' \
    "$([ -z "$SMALL_TAG" ] && [ "$SMALL_DECORATED" = True ] &&
        [ "$SMALL_FRAMES" = 0 ] && [ "$SMALL_MOTIF" = absent ] &&
        [ "$SMALL_TAG_PROP" = absent ] && [ "$SMALL_BACKUP" = absent ] &&
        echo 1 || echo 0)" \
    "decorated=${SMALL_DECORATED:-none} frames=${SMALL_FRAMES:-none} motif=${SMALL_MOTIF:-none} tag=${SMALL_TAG_PROP:-none} backup=${SMALL_BACKUP:-none}"

echo "== transient modal X11 dialog =="
DIALOG_LOG=$STATE/x11-dialog.log
spawn_group "$X11_PROBE" --title x11-dialog-probe \
    --class org.example.X11Probe --instance x11-probe-dialog \
    --geometry 320x200+380+260 --decorated \
    --transient-for "$SSD_XID" --dialog --modal >"$DIALOG_LOG" 2>&1
DIALOG_PID=$SPAWNED_PID
wait_log_contains "$DIALOG_LOG" '^x11-probe ready xid=' 5 || true
check 'the transient X11 dialog probe maps its window' \
    "$(grep -q '^x11-probe ready xid=' "$DIALOG_LOG" && echo 1 || echo 0)"
# The hook's window list only covers normal windows; a transient dialog is
# observed through its Shell frame and its own X11 property dump.
DIALOG_FRAMES=
wait_field DIALOG_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-dialog-probe")' \
    1 || true
DIALOG_DECORATED=
wait_field DIALOG_DECORATED 10 \
    'next((f.get("window_decorated") for f in d.get("frames", []) if f.get("title") == "x11-dialog-probe"), None)' \
    False || true
DIALOG_BUTTONS=
wait_field DIALOG_BUTTONS 10 \
    'next((f.get("buttons") for f in d.get("frames", []) if f.get("title") == "x11-dialog-probe"), [])' \
    "['Close']" || true
probe_read_state "$DIALOG_LOG" "$DIALOG_PID"
DIALOG_TAG=$P_TAG
DIALOG_BACKUP=$P_BACKUP
check 'the transient modal X11 dialog is taken over and framed' \
    "$([ "$DIALOG_TAG" = ssd-frame:ssd ] && [ "$DIALOG_DECORATED" = False ] &&
        [ "$DIALOG_FRAMES" = 1 ] && [ -n "$DIALOG_BACKUP" ] &&
        [ "$DIALOG_BACKUP" != absent ] && echo 1 || echo 0)" \
    "tag=${DIALOG_TAG:-none} decorated=${DIALOG_DECORATED:-none} frames=${DIALOG_FRAMES:-none} backup=${DIALOG_BACKUP:-none}"
check 'the X11 dialog offers only the close control' \
    "$([ "$DIALOG_BUTTONS" = "['Close']" ] && echo 1 || echo 0)" \
    "buttons=${DIALOG_BUTTONS:-none}"

# Keep the edge windows open until after the extension is disabled: closing a
# managed X11 window while the CSD rounder is live can race its actor dispose.
# The probes are closed in the final cleanup section.
echo "== x11-decorations setting toggle =="
ABSENT_LOG=$STATE/x11-absent.log
spawn_group "$X11_PROBE" --title x11-absent-probe \
    --geometry 300x180+500+520 --decorated >"$ABSENT_LOG" 2>&1
ABSENT_PID=$SPAWNED_PID
wait_log_contains "$ABSENT_LOG" '^x11-probe ready xid=' 5 || true
wait_field ABSENT_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-absent-probe")' 1 || true
ABSENT_TAG=
wait_field ABSENT_TAG 10 \
    'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-absent-probe"), "")' \
    ssd-frame:ssd || true
check 'the no-hints X11 probe is acquired before the setting toggle' \
    "$([ "$ABSENT_WINDOWS" = 1 ] && [ "$ABSENT_TAG" = ssd-frame:ssd ] &&
        echo 1 || echo 0)" \
    "windows=${ABSENT_WINDOWS:-none} tag=${ABSENT_TAG:-none}"

SET_HELPER=$(x11_helper_pid)
check 'the X11 helper is live before the setting toggle' \
    "$([ -n "$SET_HELPER" ] && echo 1 || echo 0)" \
    "helper=${SET_HELPER:-none}"
SET_OFF_LOG=$STATE/x11-setting-off.log
if "${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks \
    x11-decorations false >"$SET_OFF_LOG" 2>&1; then
    SET_OFF_OK=1
else
    SET_OFF_OK=0
fi
check 'the x11-decorations setting can be turned off' "$SET_OFF_OK" \
    "$(tail -n 1 "$SET_OFF_LOG")"

wait_until 10 'the helper stops after x11-decorations=false' _helper_absent || true
wait_until 10 'the no-hints X11 probe restores after x11-decorations=false' \
    probe_restored "$ABSENT_LOG" "$ABSENT_PID" absent || true
wait_field SET_OFF_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-absent-probe"), None)' \
    True || true
wait_field SET_OFF_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-absent-probe")' \
    0 || true
probe_read_state "$ABSENT_LOG" "$ABSENT_PID"
SET_OFF_MOTIF=$P_MOTIF
SET_OFF_TAG=$P_TAG
SET_OFF_BACKUP=$P_BACKUP
check 'x11-decorations=false restores the X11 window' \
    "$([ "$SET_OFF_TAG" = absent ] && [ "$SET_OFF_BACKUP" = absent ] &&
        [ "$SET_OFF_MOTIF" = absent ] && [ "$SET_OFF_DECORATED" = True ] &&
        [ "$SET_OFF_FRAMES" = 0 ] && echo 1 || echo 0)" \
    "motif=${SET_OFF_MOTIF:-none} tag=${SET_OFF_TAG:-none} backup=${SET_OFF_BACKUP:-none} decorated=${SET_OFF_DECORATED:-none} frames=${SET_OFF_FRAMES:-none}"

SET_DISABLED_LOG=$STATE/x11-setting-disabled.log
spawn_group "$X11_PROBE" --title x11-setting-disabled \
    --geometry 260x160+500+560 --decorated >"$SET_DISABLED_LOG" 2>&1
SET_DISABLED_PID=$SPAWNED_PID
wait_log_contains "$SET_DISABLED_LOG" '^x11-probe ready xid=' 5 || true
wait_field SET_DISABLED_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-setting-disabled")' 1 || true
# Negative takeover check while the setting is off.
sleep 0.5
SET_DISABLED_TAG=$(field 'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-setting-disabled"), "")')
SET_DISABLED_DECORATED=$(field 'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-setting-disabled"), None)')
SET_DISABLED_FRAMES=$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-setting-disabled")')
probe_read_state "$SET_DISABLED_LOG" "$SET_DISABLED_PID"
HELPERS_OFF=$(x11_helper_pids | tr '\n' ' ')
check 'x11-decorations=false prevents takeover of a new X11 window' \
    "$([ "$SET_DISABLED_WINDOWS" = 1 ] && [ -z "$SET_DISABLED_TAG" ] &&
        [ "$SET_DISABLED_DECORATED" = True ] && [ "$SET_DISABLED_FRAMES" = 0 ] &&
        [ "$P_MOTIF" = absent ] && [ "$P_TAG" = absent ] &&
        [ "$P_BACKUP" = absent ] && [ -z "$HELPERS_OFF" ] &&
        echo 1 || echo 0)" \
    "windows=${SET_DISABLED_WINDOWS:-none} decorated=${SET_DISABLED_DECORATED:-none} frames=${SET_DISABLED_FRAMES:-none} motif=${P_MOTIF:-none} tag=${P_TAG:-none} helpers=${HELPERS_OFF:-none}"

SET_ON_LOG=$STATE/x11-setting-on.log
if "${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks \
    x11-decorations true >"$SET_ON_LOG" 2>&1; then
    SET_ON_OK=1
else
    SET_ON_OK=0
fi
check 'the x11-decorations setting can be turned on' "$SET_ON_OK" \
    "$(tail -n 1 "$SET_ON_LOG")"
wait_until 10 'the supervisor restarts the helper after x11-decorations=true' \
    _helper_replaced "$SET_HELPER" || true
SET_NEW_HELPER=$(x11_helper_pid)
wait_field SET_ON_TAG 10 \
    'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-absent-probe"), "")' \
    ssd-frame:ssd || true
wait_field SET_ON_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-absent-probe"), None)' \
    False || true
wait_field SET_ON_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-absent-probe")' \
    1 || true
wait_field SET_ON_MAIN_TAG 10 \
    'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-ssd-probe"), "")' \
    ssd-frame:ssd || true
wait_field SET_ON_MAIN_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-ssd-probe")' \
    1 || true
wait_field SET_ON_PREV_TAG 10 \
    'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-setting-disabled"), "")' \
    ssd-frame:ssd || true
wait_field SET_ON_PREV_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-setting-disabled")' \
    1 || true
check 'x11-decorations=true restarts the helper and re-acquires the X11 windows' \
    "$([ -n "$SET_NEW_HELPER" ] && [ "$SET_NEW_HELPER" != "$SET_HELPER" ] &&
        [ "$SET_ON_TAG" = ssd-frame:ssd ] && [ "$SET_ON_DECORATED" = False ] &&
        [ "$SET_ON_FRAMES" = 1 ] && [ "$SET_ON_MAIN_TAG" = ssd-frame:ssd ] &&
        [ "$SET_ON_MAIN_FRAMES" = 1 ] && [ "$SET_ON_PREV_TAG" = ssd-frame:ssd ] &&
        [ "$SET_ON_PREV_FRAMES" = 1 ] && echo 1 || echo 0)" \
    "helper=${SET_NEW_HELPER:-none} old=${SET_HELPER:-none} absent=${SET_ON_TAG:-none}/${SET_ON_DECORATED:-none}/${SET_ON_FRAMES:-none} main=${SET_ON_MAIN_TAG:-none}/${SET_ON_MAIN_FRAMES:-none} previous=${SET_ON_PREV_TAG:-none}/${SET_ON_PREV_FRAMES:-none}"

echo "== disable with a live helper restores X11 decorations =="
LIVE_HELPER=$(x11_helper_pid)
check 'the X11 helper is live before disable' \
    "$([ -n "$LIVE_HELPER" ] && echo 1 || echo 0)" \
    "helper=${LIVE_HELPER:-none}"
disable_extension
wait_until 5 'the live helper exits on disable' _helper_old_gone "$LIVE_HELPER" || true
wait_until 10 'the live-helper disable restores the no-hints X11 probe' \
    probe_restored "$ABSENT_LOG" "$ABSENT_PID" absent || true
wait_field LIVE_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-absent-probe"), None)' \
    True || true
wait_field LIVE_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-absent-probe")' \
    0 || true
probe_read_state "$ABSENT_LOG" "$ABSENT_PID"
check 'disable with a live helper clears the tag and backup' \
    "$([ "$P_TAG" = absent ] && [ "$P_BACKUP" = absent ] && echo 1 || echo 0)" \
    "tag=${P_TAG:-none} backup=${P_BACKUP:-none}"
check 'disable with a live helper deletes the helper-forced motif hints' \
    "$([ "$P_MOTIF" = absent ] && echo 1 || echo 0)" \
    "motif=${P_MOTIF:-none}"
check 'disable with a live helper restores the Mutter X11 frame' \
    "$([ "$LIVE_DECORATED" = True ] && [ "$LIVE_FRAMES" = 0 ] && echo 1 || echo 0)" \
    "decorated=${LIVE_DECORATED:-none} frames=${LIVE_FRAMES:-none}"
check 'disable with a live helper leaves the client open' \
    "$([ -e "/proc/$ABSENT_PID" ] && echo 1 || echo 0)" \
    "pid=${ABSENT_PID}"
wait_until 5 'no helper runs while disabled' _helper_absent || true

enable_extension
wait_until 10 'the supervisor starts a new helper on re-enable' \
    _helper_replaced "$LIVE_HELPER" || true
RE_HELPER=$(x11_helper_pid)
wait_field RE_TAG 10 \
    'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-absent-probe"), "")' \
    ssd-frame:ssd || true
wait_field RE_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-absent-probe"), None)' \
    False || true
wait_field RE_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-absent-probe")' \
    1 || true
wait_field RE_MAIN_TAG 10 \
    'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-ssd-probe"), "")' \
    ssd-frame:ssd || true
wait_field RE_MAIN_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-ssd-probe")' \
    1 || true
check 're-enabling restarts the helper and re-acquires the X11 windows' \
    "$([ -n "$RE_HELPER" ] && [ "$RE_HELPER" != "$LIVE_HELPER" ] &&
        [ "$RE_TAG" = ssd-frame:ssd ] && [ "$RE_DECORATED" = False ] &&
        [ "$RE_FRAMES" = 1 ] && [ "$RE_MAIN_TAG" = ssd-frame:ssd ] &&
        [ "$RE_MAIN_FRAMES" = 1 ] && echo 1 || echo 0)" \
    "helper=${RE_HELPER:-none} old=${LIVE_HELPER:-none} absent=${RE_TAG:-none}/${RE_DECORATED:-none}/${RE_FRAMES:-none} main=${RE_MAIN_TAG:-none}/${RE_MAIN_FRAMES:-none}"

echo "== SIGTERM restarts the helper and re-acquires =="
TERM_HELPER=$(x11_helper_pid)
check 'the X11 helper is live before SIGTERM' \
    "$([ -n "$TERM_HELPER" ] && echo 1 || echo 0)" \
    "helper=${TERM_HELPER:-none}"
kill -TERM "$TERM_HELPER"
wait_until 5 'the SIGTERM helper exits' _helper_old_gone "$TERM_HELPER" || true
wait_until 10 'the supervisor restarts the helper after SIGTERM' \
    _helper_replaced "$TERM_HELPER" || true
TERM_NEW_HELPER=$(x11_helper_pid)
wait_field TERM_TAG 10 \
    'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-absent-probe"), "")' \
    ssd-frame:ssd || true
wait_field TERM_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-absent-probe"), None)' \
    False || true
wait_field TERM_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-absent-probe")' \
    1 || true
check 'SIGTERM restarts the helper with a new pid and re-acquires the X11 window' \
    "$([ -n "$TERM_NEW_HELPER" ] && [ "$TERM_NEW_HELPER" != "$TERM_HELPER" ] &&
        [ "$TERM_TAG" = ssd-frame:ssd ] && [ "$TERM_DECORATED" = False ] &&
        [ "$TERM_FRAMES" = 1 ] && echo 1 || echo 0)" \
    "helper=${TERM_NEW_HELPER:-none} old=${TERM_HELPER:-none} tag=${TERM_TAG:-none} decorated=${TERM_DECORATED:-none} frames=${TERM_FRAMES:-none}"

echo "== crash recovery with explicit original motif hints =="
ORIG_LOG=$STATE/x11-orig.log
spawn_group "$X11_PROBE" --title x11-orig-probe \
    --class org.example.X11Probe --instance x11-probe-orig \
    --geometry 380x240+700+200 --motif-decorated >"$ORIG_LOG" 2>&1
X11_ORIG_PID=$SPAWNED_PID
wait_log_contains "$ORIG_LOG" '^x11-probe ready xid=' 5 || true
check 'the explicit-hints X11 probe maps its window' \
    "$(grep -q '^x11-probe ready xid=' "$ORIG_LOG" && echo 1 || echo 0)"
wait_field ORIG_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-orig-probe")' 1 || true
ORIG_TAG=
wait_field ORIG_TAG 10 \
    'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-orig-probe"), "")' \
    ssd-frame:ssd || true
ORIG_DECORATED=
wait_field ORIG_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-orig-probe"), None)' \
    False || true
ORIG_FRAMES=
wait_field ORIG_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-orig-probe")' \
    1 || true
check 'the explicit-hints X11 probe is taken over and framed' \
    "$([ "$ORIG_WINDOWS" = 1 ] && [ "$ORIG_TAG" = ssd-frame:ssd ] &&
        [ "$ORIG_DECORATED" = False ] && [ "$ORIG_FRAMES" = 1 ] &&
        echo 1 || echo 0)" \
    "windows=${ORIG_WINDOWS:-none} tag=${ORIG_TAG:-none} decorated=${ORIG_DECORATED:-none} frames=${ORIG_FRAMES:-none}"
probe_read_state "$ORIG_LOG" "$X11_ORIG_PID"
ORIG_ACQ_MOTIF=$P_MOTIF
ORIG_ACQ_BACKUP=$P_BACKUP
check 'the helper backs up the explicit original motif hints' \
    "$([ "$P_TAG" = ssd-frame:ssd ] &&
        [ -n "$ORIG_ACQ_BACKUP" ] && [ "$ORIG_ACQ_BACKUP" != absent ] &&
        [ "$ORIG_ACQ_BACKUP" != invalid ] &&
        [ -n "$ORIG_ACQ_MOTIF" ] && [ "$ORIG_ACQ_MOTIF" != absent ] &&
        [ "$ORIG_ACQ_MOTIF" != "$ORIG_MOTIF_STATE" ] && echo 1 || echo 0)" \
    "motif=${ORIG_ACQ_MOTIF:-none} tag=${P_TAG:-none} backup=${ORIG_ACQ_BACKUP:-none}"

ORIG_HELPER=$(x11_helper_pid)
check 'the X11 helper is live before crash recovery' \
    "$([ -n "$ORIG_HELPER" ] && echo 1 || echo 0)" \
    "helper=${ORIG_HELPER:-none}"
kill -KILL "$ORIG_HELPER"
wait_until 5 'the SIGKILLed helper exits' _helper_old_gone "$ORIG_HELPER" || true
wait_until 10 'the supervisor restarts the helper after SIGKILL' \
    _helper_replaced "$ORIG_HELPER" || true
CRASH_HELPER=$(x11_helper_pid)
wait_field CRASH_TAG 10 \
    'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-orig-probe"), "")' \
    ssd-frame:ssd || true
wait_field CRASH_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-orig-probe"), None)' \
    False || true
wait_field CRASH_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-orig-probe")' \
    1 || true
probe_read_state "$ORIG_LOG" "$X11_ORIG_PID"
check 'a restarted helper keeps a window with backup and tag' \
    "$([ -n "$CRASH_HELPER" ] && [ "$CRASH_HELPER" != "$ORIG_HELPER" ] &&
        [ "$CRASH_TAG" = ssd-frame:ssd ] && [ "$CRASH_DECORATED" = False ] &&
        [ "$CRASH_FRAMES" = 1 ] && [ "$P_TAG" = ssd-frame:ssd ] &&
        [ -n "$P_BACKUP" ] && [ "$P_BACKUP" != absent ] && echo 1 || echo 0)" \
    "helper=${CRASH_HELPER:-none} old=${ORIG_HELPER:-none} tag=${CRASH_TAG:-none} decorated=${CRASH_DECORATED:-none} frames=${CRASH_FRAMES:-none} backup=${P_BACKUP:-none}"

TAG_HELPER=$(x11_helper_pid)
kill -KILL "$TAG_HELPER"
wait_until 5 'the helper exits before tag deletion' _helper_old_gone "$TAG_HELPER" || true
check 'the X11 probe deletes its tag while the helper is down' \
    "$(probe_delete_tag "$ORIG_LOG" "$X11_ORIG_PID" && echo 1 || echo 0)"
wait_until 10 'the supervisor restarts after tag deletion' \
    _helper_replaced "$TAG_HELPER" || true
TAG_NEW_HELPER=$(x11_helper_pid)
wait_field TAG_RECOVER_TAG 10 \
    'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-orig-probe"), "")' \
    ssd-frame:ssd || true
wait_field TAG_RECOVER_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-orig-probe"), None)' \
    False || true
wait_field TAG_RECOVER_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-orig-probe")' \
    1 || true
probe_read_state "$ORIG_LOG" "$X11_ORIG_PID"
check 'a restarted helper re-sets the tag from the backup property' \
    "$([ -n "$TAG_NEW_HELPER" ] && [ "$TAG_NEW_HELPER" != "$TAG_HELPER" ] &&
        [ "$TAG_RECOVER_TAG" = ssd-frame:ssd ] &&
        [ "$TAG_RECOVER_DECORATED" = False ] &&
        [ "$TAG_RECOVER_FRAMES" = 1 ] && [ "$P_TAG" = ssd-frame:ssd ] &&
        [ -n "$P_BACKUP" ] && [ "$P_BACKUP" != absent ] && echo 1 || echo 0)" \
    "helper=${TAG_NEW_HELPER:-none} old=${TAG_HELPER:-none} tag=${TAG_RECOVER_TAG:-none} decorated=${TAG_RECOVER_DECORATED:-none} frames=${TAG_RECOVER_FRAMES:-none} backup=${P_BACKUP:-none}"

echo "== disable with a dead helper restores X11 decorations =="
DEAD_HELPER=$(x11_helper_pid)
check 'the X11 helper is live before the dead-helper disable' \
    "$([ -n "$DEAD_HELPER" ] && echo 1 || echo 0)" \
    "helper=${DEAD_HELPER:-none}"
DISABLE_MARK=$(wc -l < "$LOG")
kill -KILL "$DEAD_HELPER"
gnome-extensions disable "$EXT_UUID" >"$STATE/disable-dead.log" 2>&1 || true
wait_log_since "$LOG" "$DISABLE_MARK" '\[window-tweaks\] disabled' 10 || true
wait_until 10 'the dead-helper disable restores the explicit original motif hints' \
    probe_restored "$ORIG_LOG" "$X11_ORIG_PID" "$ORIG_MOTIF_STATE" || true
wait_until 10 'the dead-helper disable restores the no-hints probe' \
    probe_restored "$ABSENT_LOG" "$ABSENT_PID" absent || true
wait_until 10 'the dead-helper disable restores the runtime-toggled SSD probe' \
    probe_restored "$SSD_LOG" "$X11_SSD_PID" "$MAIN_MOTIF_STATE" || true
probe_read_state "$ORIG_LOG" "$X11_ORIG_PID"
ORIG_TAG_AFTER=$P_TAG
ORIG_BACKUP_AFTER=$P_BACKUP
ORIG_MOTIF_AFTER=$P_MOTIF
probe_read_state "$ABSENT_LOG" "$ABSENT_PID"
ABSENT_TAG_AFTER=$P_TAG
ABSENT_BACKUP_AFTER=$P_BACKUP
ABSENT_MOTIF_AFTER=$P_MOTIF
probe_read_state "$SSD_LOG" "$X11_SSD_PID"
MAIN_TAG_AFTER=$P_TAG
MAIN_BACKUP_AFTER=$P_BACKUP
MAIN_MOTIF_AFTER=$P_MOTIF
check 'the dead-helper disable clears the tag and backup on both X11 windows' \
    "$([ "$ORIG_TAG_AFTER" = absent ] && [ "$ORIG_BACKUP_AFTER" = absent ] &&
        [ "$ABSENT_TAG_AFTER" = absent ] && [ "$ABSENT_BACKUP_AFTER" = absent ] &&
        echo 1 || echo 0)" \
    "orig tag=${ORIG_TAG_AFTER:-none} backup=${ORIG_BACKUP_AFTER:-none}; absent tag=${ABSENT_TAG_AFTER:-none} backup=${ABSENT_BACKUP_AFTER:-none}"
check 'the dead-helper disable restores the explicit hints byte-for-byte' \
    "$([ "$ORIG_MOTIF_AFTER" = "$ORIG_MOTIF_STATE" ] && echo 1 || echo 0)" \
    "motif=${ORIG_MOTIF_AFTER:-none} expected=$ORIG_MOTIF_STATE"
check 'the dead-helper disable deletes helper-forced hints for a no-hints client' \
    "$([ "$ABSENT_MOTIF_AFTER" = absent ] && echo 1 || echo 0)" \
    "motif=${ABSENT_MOTIF_AFTER:-none}"
check 'the dead-helper disable restores the runtime-toggled motif hints' \
    "$([ "$MAIN_TAG_AFTER" = absent ] && [ "$MAIN_BACKUP_AFTER" = absent ] &&
        [ "$MAIN_MOTIF_AFTER" = "$MAIN_MOTIF_STATE" ] && echo 1 || echo 0)" \
    "motif=${MAIN_MOTIF_AFTER:-none} tag=${MAIN_TAG_AFTER:-none} backup=${MAIN_BACKUP_AFTER:-none} expected=$MAIN_MOTIF_STATE"
wait_field DEAD_DECORATED 10 \
    'sum(1 for w in d["windows"] if w["title"] in ("x11-ssd-probe", "x11-absent-probe", "x11-orig-probe", "x11-setting-disabled") and w.get("decorated") == True)' \
    4 || true
wait_field DEAD_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") in ("x11-ssd-probe", "x11-absent-probe", "x11-orig-probe", "x11-dialog-probe", "x11-setting-disabled", "x11-skip-taskbar", "x11-small"))' \
    0 || true
check 'the dead-helper disable restores Mutter frames and removes Shell frames' \
    "$([ "$DEAD_DECORATED" = 4 ] && [ "$DEAD_FRAMES" = 0 ] && echo 1 || echo 0)" \
    "decorated=${DEAD_DECORATED:-none} frames=${DEAD_FRAMES:-none}"
check 'the dead-helper disable leaves the X11 clients open' \
    "$([ -e "/proc/$X11_SSD_PID" ] && [ -e "/proc/$ABSENT_PID" ] &&
        [ -e "/proc/$X11_ORIG_PID" ] && echo 1 || echo 0)" \
    "ssd=${X11_SSD_PID} absent=${ABSENT_PID} orig=${X11_ORIG_PID}"
wait_until 5 'the killed helper exits after the dead-helper disable' \
    _helper_old_gone "$DEAD_HELPER" || true
wait_until 5 'no helper runs immediately after the dead-helper disable' \
    _helper_absent || true
# Supervisor restart backoff is at least 1s; stay past it to prove a disabled
# extension does not start another helper.
sleep 1.5
HELPERS_AFTER=$(x11_helper_pids | tr '\n' ' ')
check 'no helper restarts while the extension is disabled' \
    "$([ -z "$HELPERS_AFTER" ] && echo 1 || echo 0)" \
    "helpers=${HELPERS_AFTER:-none}"

echo "== closing the X11 windows cleans up =="
# Keep one tiny override-redirect client connected until teardown: Mutter 51
# terminates Xwayland when the last X11 client exits, which would surface as
# a Shell error after the cleanup assertions.
KEEPALIVE_LOG=$STATE/x11-keepalive.log
spawn_group "$X11_PROBE" --title x11-keepalive \
    --geometry 64x48+1200+720 --override-redirect >"$KEEPALIVE_LOG" 2>&1
KEEPALIVE_PID=$SPAWNED_PID
wait_log_contains "$KEEPALIVE_LOG" '^x11-probe ready xid=' 5 || true
SSD_LOG_MARK=$(wc -l < "$SSD_LOG")
CSD_LOG_MARK=$(wc -l < "$CSD_LOG")
EXTRA_LOGS=("$ORIG_LOG" "$ABSENT_LOG" "$DIALOG_LOG" "$SET_DISABLED_LOG" "$SKIP_LOG" "$SMALL_LOG")
EXTRA_MARKS=()
for extra_log in "${EXTRA_LOGS[@]}"; do
    EXTRA_MARKS+=("$(wc -l < "$extra_log")")
done
call "$HOOK.WindowClose" x11-ssd-probe
call "$HOOK.WindowClose" x11-csd-probe
call "$HOOK.WindowClose" x11-orig-probe
call "$HOOK.WindowClose" x11-absent-probe
call "$HOOK.WindowClose" x11-dialog-probe
call "$HOOK.WindowClose" x11-setting-disabled
call "$HOOK.WindowClose" x11-skip-taskbar
call "$HOOK.WindowClose" x11-small
stop_spawned "$OVERRIDE_PID"
wait_log_since "$SSD_LOG" "$SSD_LOG_MARK" '^x11-probe closing$' 5 || true
wait_log_since "$CSD_LOG" "$CSD_LOG_MARK" '^x11-probe closing$' 5 || true
EXTRA_CLOSED=1
for extra_idx in "${!EXTRA_LOGS[@]}"; do
    wait_log_since "${EXTRA_LOGS[$extra_idx]}" "${EXTRA_MARKS[$extra_idx]}" \
        '^x11-probe closing$' 5 || true
    if ! tail -n +$((EXTRA_MARKS[$extra_idx] + 1)) "${EXTRA_LOGS[$extra_idx]}" |
        grep -q '^x11-probe closing$'; then
        EXTRA_CLOSED=0
    fi
done
check 'the X11 SSD probe closes through WM_DELETE_WINDOW' \
    "$(tail -n +$((SSD_LOG_MARK + 1)) "$SSD_LOG" |
        grep -q '^x11-probe closing$' && echo 1 || echo 0)"
check 'the X11 CSD probe closes through WM_DELETE_WINDOW' \
    "$(tail -n +$((CSD_LOG_MARK + 1)) "$CSD_LOG" |
        grep -q '^x11-probe closing$' && echo 1 || echo 0)"
check 'the remaining X11 probes close through WM_DELETE_WINDOW' \
    "$EXTRA_CLOSED"

REMAINING_WINDOWS=
wait_field REMAINING_WINDOWS 5 \
    'sum(1 for w in d["windows"] if w["title"] in ("x11-ssd-probe", "x11-csd-probe", "x11-orig-probe", "x11-absent-probe", "x11-setting-disabled", "x11-skip-taskbar", "x11-small"))' \
    0 || true
check 'the X11 windows disappear from the Shell window list' \
    "$([ "$REMAINING_WINDOWS" = 0 ] && echo 1 || echo 0)" \
    "windows=${REMAINING_WINDOWS:-unknown}"
REMAINING_FRAMES=
wait_field REMAINING_FRAMES 5 \
    'sum(1 for f in d.get("frames", []) if f.get("title") in ("x11-ssd-probe", "x11-csd-probe", "x11-orig-probe", "x11-absent-probe", "x11-dialog-probe", "x11-setting-disabled", "x11-skip-taskbar", "x11-small"))' \
    0 || true
check 'the Shell Frames are gone after close' \
    "$([ "$REMAINING_FRAMES" = 0 ] && echo 1 || echo 0)" \
    "frames=${REMAINING_FRAMES:-unknown}"
# Match JS errors by their own stack block so unrelated GNOME Shell errors
# (for example dash.js on headless 51) do not mask extension failures.
EXT_ERRORS=$(tail -n +$((ERROR_MARK + 1)) "$LOG" | awk '
    /Gjs-CRITICAL|JS ERROR/ {
        active = 1
        block = $0 "\n"
        if ($0 ~ /window-tweaks|ssd-frame|\[decor\]/) found = block
        next
    }
    active && (/^#/ || /@/ || /Stack trace/) {
        block = block $0 "\n"
        if ($0 ~ /window-tweaks|ssd-frame|\[decor\]/) found = block
        next
    }
    active {
        if (found != "") print found
        active = 0
        found = ""
    }
    END { if (found != "") print found }
' | head -n 12)
check 'closing the X11 windows leaves no Shell error' \
    "$([ -z "$EXT_ERRORS" ] && echo 1 || echo 0)" "${EXT_ERRORS:-none}"

stop_spawned "$X11_SSD_PID"
stop_spawned "$X11_CSD_PID"
stop_spawned "$X11_ORIG_PID"
stop_spawned "$ABSENT_PID"
stop_spawned "$DIALOG_PID"
stop_spawned "$SET_DISABLED_PID"
stop_spawned "$SKIP_PID"
stop_spawned "$SMALL_PID"
# Stop the Shell before the keepalive client: on Mutter 51, dropping the last
# X11 client while the Shell is alive terminates Xwayland and logs a fatal
# Xwayland-exit error during teardown.
fixture_stop_shell "$NAME"
stop_spawned "$KEEPALIVE_PID"

finish_checks "$STATE"
