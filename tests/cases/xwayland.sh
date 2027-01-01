#!/bin/bash
# XWayland/X11 decoration case: GNOME Shell 46-51 takes over eligible X11 SSD
# windows, strips Mutter's X11 frame, draws the Shell Frame with a reserved
# titlebar strip, leaves X11 CSD/frameless windows alone, follows runtime
# _MOTIF_WM_HINTS toggles and cleans up on close.
#
# GNOME Shell 49+ uses the native _NET_WM_WINDOW_TAG property through
# Meta.Window.get_tag(); 46-48 receive the tag from the helper's proxy tag
# channel while the helper still writes the same X11 property. Shell frames,
# decorated state, the probe's X11 property dump and the hook's live tracker
# tag are asserted on all versions.
#
# Preconditions: GNOME Shell 46-51, ssd-decoration-proxy build (including
# --x11-restore), Xlib development files for tests/build-x11-probe.sh, and
# Xwayland DISPLAY/XAUTHORITY exported by the private headless Shell fixture.
# Run directly with: SSD_FRAME_TEST_NAME=... tests/cases/xwayland.sh
# or through tests/smoke-test.sh --case xwayland.
# Artifacts: $STATE/{shell.log,x11-*.log,env.sh,*.png}
# Exit status: 0 all checks pass, 1 a check failed, 2 bad usage/setup.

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

fixture_build_x11_probe
fixture_build_proxy
# Wrap the proxy for this case so the supervisor's --x11-restore retry path
# can be exercised deterministically. Every non-restore invocation (Wayland
# proxy, X11 helper) execs the real binary unchanged. A restore only fails
# when the test arms the fail flag file; a gate flag holds a retry in flight
# until the test has observed that helper startup stays blocked while it is
# pending.
REAL_PROXY=$PROBE
WRAPPER_BIN=$STATE/bin/ssd-decoration-proxy
WRAPPER_FAIL_FLAG=$STATE/x11-restore-fail-next
WRAPPER_GATE_FLAG=$STATE/x11-restore-gate
WRAPPER_FAILED_COUNT=$STATE/x11-restore-failed
WRAPPER_LOG=$STATE/x11-restore-wrapper.log
mkdir -p "$STATE/bin"
# State may be reused across runs via --name/SSD_FRAME_TEST_STATE.
rm -f "$WRAPPER_FAIL_FLAG" "$WRAPPER_FAIL_FLAG.used" \
    "$WRAPPER_GATE_FLAG" "$WRAPPER_FAILED_COUNT"
: > "$WRAPPER_LOG"
{
    printf '#!/bin/bash\n'
    printf 'set -u\n'
    printf 'real_proxy=%q\n' "$REAL_PROXY"
    printf 'fail_flag=%q\n' "$WRAPPER_FAIL_FLAG"
    printf 'gate_flag=%q\n' "$WRAPPER_GATE_FLAG"
    printf 'failed_count=%q\n' "$WRAPPER_FAILED_COUNT"
    printf 'wrapper_log=%q\n' "$WRAPPER_LOG"
    cat <<'SH'
is_restore=0
for arg in "$@"; do
    if [ "$arg" = "--x11-restore" ]; then
        is_restore=1
    fi
done
if [ "$is_restore" = 1 ]; then
    printf 'restore-start\n' >> "$wrapper_log"
    if [ -e "$fail_flag" ] &&
        mv -f "$fail_flag" "$fail_flag.used" 2>/dev/null; then
        count=0
        if [ -f "$failed_count" ]; then
            count=$(cat "$failed_count")
        fi
        count=$((count + 1))
        printf '%s\n' "$count" > "$failed_count"
        printf 'restore-fail %s\n' "$count" >> "$wrapper_log"
        # Keep the failing restore in flight briefly so the test re-enables
        # the extension deterministically before the 1s retry timer starts.
        sleep 0.3
        exit 1
    fi
    if [ -e "$gate_flag" ]; then
        printf 'restore-pass-start\n' >> "$wrapper_log"
        SECONDS=0
        while [ -e "$gate_flag" ] && [ "$SECONDS" -lt 30 ]; do
            sleep 0.05
        done
        if [ -e "$gate_flag" ]; then
            printf 'restore-gate-timeout\n' >> "$wrapper_log"
            exit 1
        fi
    fi
    printf 'restore-delegate\n' >> "$wrapper_log"
fi
exec "$real_proxy" "$@"
SH
} > "$WRAPPER_BIN"
chmod +x "$WRAPPER_BIN"
PROBE=$WRAPPER_BIN
fixture_prepare_theme_shell
# Mutter opens its X11 display lazily on the first client connection. A window
# mapped before that finishes is picked up by manage_all_xwindows() without
# the configure pass that marks it ready and queues it for showing, leaving it
# hidden. Spend that first connection on a throwaway undecorated window.
X11_WARMUP_LOG=$STATE/x11-warmup.log
spawn_group "$X11_PROBE" --title x11-warmup \
    --class org.example.X11Warmup --instance x11-warmup \
    --geometry 120x90+0+0 --undecorated >"$X11_WARMUP_LOG" 2>&1
X11_WARMUP_PID=$SPAWNED_PID
wait_log_contains "$X11_WARMUP_LOG" '^x11-probe ready xid=' 5 || true
wait_field X11_WARMUP_WINDOW 5 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-warmup")' 1 || true
stop_spawned "$X11_WARMUP_PID"
wait "$X11_WARMUP_PID" 2>/dev/null || true
wait_field X11_WARMUP_GONE 5 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-warmup")' 0 || true
ERROR_MARK=$(wc -l < "$LOG")

# Explicit --motif-decorated hints are (flags, functions, decorations, 0, 0):
# flags = FUNCTIONS|DECORATIONS, functions = 0x3e, decorations = 0x1f.
ORIG_MOTIF_STATE='0x3,0x3e,0x1f,0x0,0x0'
# The runtime SIGUSR1 toggle leaves the SSD probe requesting decorations=1
# with no functions bits: flags=2, functions=0, decorations=1.
MAIN_MOTIF_STATE='0x2,0x0,0x1,0x0,0x0'
# The other runtime SIGUSR1 toggle requests decorations=0 (CSD):
# flags=2, functions=0, decorations=0.
UNDECORATED_MOTIF_STATE='0x2,0x0,0x0,0x0,0x0'
# Motif hints the helper writes for a forced frameless window (marker bit 31
# set so they never equal a client-authored CSD value). For hints whose flags
# word is 0x2 (MAIN_MOTIF_STATE) the forced words are all zero otherwise.
FORCED_MOTIF_STATE='0x80000002,0x0,0x0,0x0,0x0'
# Forced hints derived from ORIG_MOTIF_STATE: flags 0x3 keep functions 0x3e.
ORIG_FORCED_MOTIF_STATE='0x80000003,0x3e,0x0,0x0,0x0'
# _WINDOW_TWEAKS_ORIG_MOTIF backup encoding for ORIG_MOTIF_STATE:
# magic "WTMF", version 1, present=1, five Motif words.
ORIG_BACKUP_STATE='0x57544d46,0x1,0x1,0x3,0x3e,0x1f,0x0,0x0'
# Same encoding for MAIN_MOTIF_STATE (runtime toggled decorated hints).
MAIN_BACKUP_STATE='0x57544d46,0x1,0x1,0x2,0x0,0x1,0x0,0x0'
BACKUP_INVALID_MAGIC='0x0,0x1,0x1,0x3,0x3e,0x1f,0x0,0x0'
BACKUP_INVALID_SHORT='0x57544d46,0x1,0x1,0x3'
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
    P_MAPPED=$(probe_state_value "$state" mapped || true)
}

probe_restored() {
    local log=$1 pid=$2 expected_motif=$3 state motif tag backup input_shape
    state=$(probe_state "$log" "$pid")
    motif=$(probe_state_value "$state" motif || true)
    tag=$(probe_state_value "$state" tag || true)
    backup=$(probe_state_value "$state" backup || true)
    input_shape=$(probe_state_value "$state" input_shape || true)
    printf 'motif=%s tag=%s backup=%s input_shape=%s\n' \
        "${motif:-none}" "${tag:-none}" "${backup:-none}" \
        "${input_shape:-none}"
    [ "$motif" = "$expected_motif" ] &&
        [ "$tag" = absent ] && [ "$backup" = absent ] &&
        [ "$input_shape" = absent ]
}

probe_delete_tag() {
    local log=$1 pid=$2 mark
    mark=$(wc -l < "$log")
    kill -WINCH "$pid"
    wait_log_since "$log" "$mark" '^x11-probe tag-deleted$' 3 || true
    tail -n +$((mark + 1)) "$log" | grep -q '^x11-probe tag-deleted$'
}

probe_state_value_is() {
    local log=$1 pid=$2 key=$3 expected=$4 state value
    state=$(probe_state "$log" "$pid")
    value=$(probe_state_value "$state" "$key" || true)
    printf '%s=%s\n' "${key:-none}" "${value:-none}"
    [ "$value" = "$expected" ]
}

hook_tag_allows() {
    local actual=$1 expected=$2
    [ "$actual" = "$expected" ]
}

# wait_for_hook_tag VAR TIMEOUT TITLE EXPECTED
#
# The hook reads the extension's live tracker tag on every supported Shell
# version: native on 49+, from the proxy tag channel cache on 46-48. Require
# the exact non-empty expected tag so tracker/channel exposure is exercised.
wait_for_hook_tag() {
    local var=$1 timeout=$2 title=$3 expected=$4
    local expr
    expr="next((w.get(\"tag\", \"\") for w in d[\"windows\"] if w[\"title\"] == \"$title\"), \"\")"
    wait_field "$var" "$timeout" "$expr" "$expected"
}

wait_acquired() {
    local log=$1 pid=$2 title=$3 hook_var=$4 timeout=${5:-10}
    wait_until "$timeout" "the helper sets the X11 tag on $title" \
        probe_state_value_is "$log" "$pid" tag ssd-frame:ssd || true
    wait_for_hook_tag "$hook_var" "$timeout" "$title" ssd-frame:ssd || true
}

pid_state_is() {
    local pid=$1 expected=$2 state
    state=$(awk '/^State:/{print $2}' "/proc/$pid/status" 2>/dev/null || true)
    printf 'state=%s\n' "${state:-gone}"
    [ "$state" = "$expected" ]
}

helper_cmdline() {
    local pid=$1
    [ -r "/proc/$pid/cmdline" ] || return 0
    tr '\0' ' ' < "/proc/$pid/cmdline"
}

helper_has_env() {
    local pid=$1 entry=$2
    [ -r "/proc/$pid/environ" ] || return 1
    tr '\0' '\n' < "/proc/$pid/environ" | grep -qxF "$entry"
}

helper_has_arg() {
    local pid=$1 arg=$2
    [ -r "/proc/$pid/cmdline" ] || return 1
    tr '\0' '\n' < "/proc/$pid/cmdline" | grep -qxF -- "$arg"
}

pids_gone() {
    local pid
    for pid in "$@"; do
        [ -n "$pid" ] || continue
        if [ -e "/proc/$pid" ]; then
            printf 'pid=%s still running\n' "$pid"
            return 1
        fi
    done
    return 0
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
SSD_XID_DEC=0
if [ -n "$SSD_XID" ]; then
    SSD_XID_DEC=$((SSD_XID))
fi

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

SSD_PID=$(field 'next((w.get("pid") for w in d["windows"] if w["title"] == "x11-ssd-probe"), 0)')
check 'the X11 client PID is visible to the Shell' \
    "$([ "$SSD_PID" = "$X11_SSD_PID" ] && echo 1 || echo 0)" \
    "shell_pid=${SSD_PID:-none} probe_pid=${X11_SSD_PID:-none}"

SSD_XWINDOW=$(field 'next((w.get("xwindow") for w in d["windows"] if w["title"] == "x11-ssd-probe"), 0)')
check 'the Shell exposes the X11 client XID via win.xwindow' \
    "$([ -n "$SSD_XID" ] && [ "$SSD_XID_DEC" -gt 0 ] &&
        [ "$SSD_XWINDOW" = "$SSD_XID_DEC" ] && echo 1 || echo 0)" \
    "probe_xid=${SSD_XID:-none} expected=${SSD_XID_DEC:-none} win.xwindow=${SSD_XWINDOW:-none}"

SSD_TAG=
wait_acquired "$SSD_LOG" "$X11_SSD_PID" x11-ssd-probe SSD_TAG 10
probe_read_state "$SSD_LOG" "$X11_SSD_PID"
SSD_TAG_PROP=$P_TAG
check 'the helper tags the X11 SSD window ssd-frame:ssd' \
    "$([ "$SSD_TAG_PROP" = ssd-frame:ssd ] &&
        hook_tag_allows "$SSD_TAG" ssd-frame:ssd &&
        echo 1 || echo 0)" \
    "tag=${SSD_TAG:-none} prop=${SSD_TAG_PROP:-none}"

SSD_HELPER=$(x11_helper_pid)
SSD_HELPER_CMD=$(helper_cmdline "$SSD_HELPER")
check 'the supervisor starts the helper with --exit-with-parent' \
    "$([ -n "$SSD_HELPER" ] &&
        helper_has_arg "$SSD_HELPER" --x11-decorations &&
        helper_has_arg "$SSD_HELPER" --exit-with-parent &&
        echo 1 || echo 0)" \
    "helper=${SSD_HELPER:-none} cmd=${SSD_HELPER_CMD:-none}"
if [ "${SHELL_MAJOR:-0}" -lt 49 ]; then
    SSD_HELPER_FD=$(readlink "/proc/$SSD_HELPER/fd/3" 2>/dev/null || true)
    case "$SSD_HELPER_FD" in
        socket:*) SSD_HELPER_FD_OK=1 ;;
        *) SSD_HELPER_FD_OK=0 ;;
    esac
    check 'the helper inherits the GNOME Shell 46-48 tag channel on fd 3' \
        "$([ -n "$SSD_HELPER" ] &&
            helper_has_env "$SSD_HELPER" SSD_FRAME_TAG_FD=3 &&
            [ "$SSD_HELPER_FD_OK" = 1 ] && echo 1 || echo 0)" \
        "helper=${SSD_HELPER:-none} fd3=${SSD_HELPER_FD:-none}"
fi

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

SSD_FRAME_XWINDOW=$(field 'next((f.get("xwindow") for f in d.get("frames", []) if f.get("title") == "x11-ssd-probe"), 0)')
check 'the Shell Frame reports the same X11 client XID' \
    "$([ "$SSD_XID_DEC" -gt 0 ] &&
        [ "$SSD_FRAME_XWINDOW" = "$SSD_XID_DEC" ] && echo 1 || echo 0)" \
    "expected=${SSD_XID_DEC:-none} frame_xwindow=${SSD_FRAME_XWINDOW:-none}"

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
# The warmup pointer press can leave GNOME Shell 46-48 in the overview, which
# renders clones instead of the window actors the layout assertions read.
call "$HOOK.Key" 65307
call "$HOOK.PointerMove" 4 700
sleep 0.4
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

# Hover-transparent titlebars overlay the client inside its bounds. A late
# MetaSurfaceActor child must not be stacked above the embedded frame actor,
# or XWayland games lose the titlebar controls even though the rounded frame
# and outline are still painted.
OLD_CHROME_MODE=$("${GSETTINGS[@]}" get org.gnome.shell.extensions.window-tweaks chrome-mode | tr -d "'")
OLD_AUTO_HIDE=$("${GSETTINGS[@]}" get org.gnome.shell.extensions.window-tweaks hover-transparent-auto-hide)
OLD_AUTO_COLORS=$("${GSETTINGS[@]}" get org.gnome.shell.extensions.window-tweaks auto-colors)
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks chrome-mode hover-transparent
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks hover-transparent-auto-hide false
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors true
HOVER_READY=
wait_field HOVER_READY 5 \
    'next(("ok" for f in d.get("frames", []) if f.get("title") == "x11-ssd-probe" and f.get("titlebar_visible") and any(b.get("name") == "Close" for b in f.get("button_rects", []))), "")' \
    ok || true
call "$HOOK.CaptureStage" "$STATE/x11-hover-overlay.png"
read -r HOVER_BX HOVER_BY <<<"$(field 'next("%d %d" % (b["x"] + b["width"] // 2, b["y"] + b["height"] // 2) for f in d.get("frames", []) if f.get("title") == "x11-ssd-probe" for b in f.get("button_rects", []) if b.get("name") == "Close")')"
check 'the X11 hover-transparent titlebar paints above its client surface' \
    "$([ "$HOVER_READY" = ok ] && \
        shot_check avoid "$STATE/x11-hover-overlay.png" "$HOVER_BX" "$HOVER_BY" 36 52 71 24 &&
        echo 1 || echo 0)" \
    "ready=${HOVER_READY:-none} close=${HOVER_BX},${HOVER_BY}"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks chrome-mode "$OLD_CHROME_MODE"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks hover-transparent-auto-hide "$OLD_AUTO_HIDE"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors "$OLD_AUTO_COLORS"
sleep 0.5

echo "== sliding titlebar input on an X11 window =="
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks chrome-mode sliding
sleep 0.8
read -r SLIDE_X SLIDE_Y SLIDE_W SLIDE_H <<<"$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "x11-ssd-probe")')"
SLIDE_MID=$((SLIDE_X + SLIDE_W / 2))
SLIDE_TOP=$((SLIDE_Y + 19))
SLIDE_TRIGGER=$((SLIDE_Y + 2))
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$SLIDE_MID" "$SLIDE_TRIGGER"
sleep 0.5
SLIDE_VISIBLE=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "x11-ssd-probe"), False)')
check 'hovering the top edge reveals the sliding titlebar on an X11 window' \
    "$([ "$SLIDE_VISIBLE" = True ] && echo 1 || echo 0)" \
    "visible=${SLIDE_VISIBLE:-unknown}"
check 'the helper excludes the sliding titlebar from the X11 input shape' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'x11 input shape 0x[0-9a-f]* rects=' && echo 1 || echo 0)"
SLIDE_SHAPE=$(probe_state_value "$(probe_state "$SSD_LOG" "$X11_SSD_PID")" \
    input_shape || true)
check 'the helper writes the input shape backup property' \
    "$([ "$SLIDE_SHAPE" = '0x57544953,0x4,0x0,0x0' ] && echo 1 || echo 0)" \
    "input_shape=${SLIDE_SHAPE:-none}"
call "$HOOK.PointerMove" "$SLIDE_MID" "$SLIDE_TOP"
sleep 0.1
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((SLIDE_MID + 40))" "$SLIDE_TOP"
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.5
SLIDE_MOVED=$(field 'next("%d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "x11-ssd-probe")')
read -r SLIDE_NEW_X SLIDE_NEW_Y SLIDE_NEW_H <<<"$SLIDE_MOVED"
check 'the revealed X11 sliding titlebar drags the window' \
    "$([ $((SLIDE_NEW_X - SLIDE_X)) -ge 30 ] &&
        [ $((SLIDE_NEW_X - SLIDE_X)) -le 50 ] &&
        [ "$SLIDE_NEW_Y" = "$SLIDE_Y" ] && [ "$SLIDE_NEW_H" = "$SLIDE_H" ] &&
        echo 1 || echo 0)" \
    "dx=$((SLIDE_NEW_X - SLIDE_X)) dy=$((SLIDE_NEW_Y - SLIDE_Y)) height=$SLIDE_NEW_H expected=$SLIDE_H"
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$SLIDE_NEW_X" "$((SLIDE_NEW_Y + 200))"
sleep 0.6
check 'retracting the sliding titlebar leaves only resize-handle exclusions' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'x11 input shape 0x[0-9a-f]* rects=8' && echo 1 || echo 0)"
SLIDE_HANDLE_SHAPE=$(probe_state_value \
    "$(probe_state "$SSD_LOG" "$X11_SSD_PID")" input_shape || true)
check 'focused resize handles keep the input shape backup property' \
    "$([ "$SLIDE_HANDLE_SHAPE" = '0x57544953,0x4,0x0,0x0' ] && echo 1 || echo 0)" \
    "input_shape=${SLIDE_HANDLE_SHAPE:-none}"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks chrome-mode "$OLD_CHROME_MODE"
sleep 0.5

echo "== an X11 CSD/frameless window is left alone =="
CSD_LOG=$STATE/x11-csd.log
spawn_group "$X11_PROBE" --title x11-csd-probe \
    --class org.example.X11CsdProbe --instance x11-probe-csd \
    --geometry 360x240+620+180 --undecorated --frame-extents 0,0,30,30 \
    --input-rect 0,0,180,140 >"$CSD_LOG" 2>&1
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
probe_read_state "$CSD_LOG" "$X11_CSD_PID"
CSD_MOTIF_PROP=$P_MOTIF
CSD_TAG_PROP=$P_TAG
CSD_BACKUP_PROP=$P_BACKUP
CSD_ROUNDER=$(field 'next((w.get("csd_rounder_watched") for w in d["windows"] if w["title"] == "x11-csd-probe"), None)')
CSD_ROUNDABLE=
wait_field CSD_ROUNDABLE 10 \
    'next((w.get("csd_rounder_roundable") for w in d["windows"] if w["title"] == "x11-csd-probe"), None)' \
    True || true
check 'the X11 CSD window is not tagged ssd-frame:ssd' \
    "$([ -z "$CSD_TAG" ] && echo 1 || echo 0)" \
    "tag=${CSD_TAG:-none}"
check 'the X11 CSD window keeps its motif state and has no tag or backup' \
    "$([ "$CSD_MOTIF_PROP" = "$UNDECORATED_MOTIF_STATE" ] &&
        [ "$CSD_TAG_PROP" = absent ] && [ "$CSD_BACKUP_PROP" = absent ] &&
        echo 1 || echo 0)" \
    "motif=${CSD_MOTIF_PROP:-none} tag=${CSD_TAG_PROP:-none} backup=${CSD_BACKUP_PROP:-none}"
check 'the X11 CSD window stays undecorated' \
    "$([ "$CSD_DECORATED" = False ] && echo 1 || echo 0)" \
    "decorated=${CSD_DECORATED:-none}"
check 'no Shell Frame is created for the X11 CSD window' \
    "$([ "$CSD_FRAMES" = 0 ] && echo 1 || echo 0)" \
    "frames=${CSD_FRAMES:-unknown}"
check 'the CSD probe stays mapped as an X11 client' \
    "$([ "$CSD_CLIENT_TYPE" = 1 ] && echo 1 || echo 0)" \
    "client_type=${CSD_CLIENT_TYPE:-none}"
wait_until 10 'the helper backs up the CSD custom ShapeInput region' \
    probe_state_value_is "$CSD_LOG" "$X11_CSD_PID" input_shape \
    '0x57544953,0x4,0x1,0x1,0x0,0x0,0xb4,0x8c' || true
CSD_SHAPE_MARKER=$(probe_state_value "$(probe_state "$CSD_LOG" "$X11_CSD_PID")" \
    input_shape || true)
check 'the helper backs up the CSD custom ShapeInput region' \
    "$([ "$CSD_SHAPE_MARKER" = '0x57544953,0x4,0x1,0x1,0x0,0x0,0xb4,0x8c' ] &&
        echo 1 || echo 0)" \
    "input_shape=${CSD_SHAPE_MARKER:-none}"
check 'the CSD rounder tracks the untagged X11 CSD window' \
    "$([ "$CSD_ROUNDER" = True ] && echo 1 || echo 0)" \
    "watched=${CSD_ROUNDER:-none}"
check 'the CSD rounder rounds the untagged X11 CSD window' \
    "$([ "$CSD_ROUNDABLE" = True ] && echo 1 || echo 0)" \
    "roundable=${CSD_ROUNDABLE:-none}"

call "$HOOK.CaptureStage" "$STATE/x11-csd.png"
read -r CSD_CX CSD_CY <<<"$(field 'next("%d %d" % (w["frame_rect"]["x"] + w["frame_rect"]["width"] // 2, w["frame_rect"]["y"] + w["frame_rect"]["height"] // 2) for w in d["windows"] if w["title"] == "x11-csd-probe")')"
check 'the X11 CSD client keeps its own painted content' \
    "$(shot_check pixel "$STATE/x11-csd.png" "$CSD_CX" "$CSD_CY" 36 52 71 8 &&
        echo 1 || echo 0)" \
    "pixel=$CSD_CX,$CSD_CY"

CSD_RULES_LOG=$STATE/x11-csd-rules.log
if "${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks \
    app-rules '[{"glob":"*X11CsdProbe*","chrome":"none"}]' \
    >"$CSD_RULES_LOG" 2>&1; then
    CSD_RULES_SET=1
else
    CSD_RULES_SET=0
fi
check 'a chrome none app rule can be set for the CSD probe' "$CSD_RULES_SET" \
    "$(tail -n 1 "$CSD_RULES_LOG")"
CSD_ROUNDABLE_SUPPRESSED=
wait_field CSD_ROUNDABLE_SUPPRESSED 10 \
    'next((w.get("csd_rounder_roundable") for w in d["windows"] if w["title"] == "x11-csd-probe"), None)' \
    False || true
CSD_ROUNDER_SUPPRESSED=
wait_field CSD_ROUNDER_SUPPRESSED 10 \
    'next((w.get("csd_rounder_watched") for w in d["windows"] if w["title"] == "x11-csd-probe"), None)' \
    True || true
check 'a chrome none app rule stops CSD rounding while the rounder keeps watching' \
    "$([ "$CSD_ROUNDABLE_SUPPRESSED" = False ] &&
        [ "$CSD_ROUNDER_SUPPRESSED" = True ] && echo 1 || echo 0)" \
    "roundable=${CSD_ROUNDABLE_SUPPRESSED:-none} watched=${CSD_ROUNDER_SUPPRESSED:-none}"

: > "$CSD_RULES_LOG"
if "${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks \
    app-rules '[]' >"$CSD_RULES_LOG" 2>&1; then
    CSD_RULES_CLEARED=1
else
    CSD_RULES_CLEARED=0
fi
check 'the chrome none app rule can be cleared' "$CSD_RULES_CLEARED" \
    "$(tail -n 1 "$CSD_RULES_LOG")"
CSD_ROUNDABLE_RESTORED=
wait_field CSD_ROUNDABLE_RESTORED 10 \
    'next((w.get("csd_rounder_roundable") for w in d["windows"] if w["title"] == "x11-csd-probe"), None)' \
    True || true
check 'clearing the app rule restores CSD rounding' \
    "$([ "$CSD_ROUNDABLE_RESTORED" = True ] && echo 1 || echo 0)" \
    "roundable=${CSD_ROUNDABLE_RESTORED:-none}"

echo "== _GTK_FRAME_EXTENTS is ignored for an eligible decorated window =="
FRAME_EXTENTS_LOG=$STATE/x11-frame-extents.log
spawn_group "$X11_PROBE" --title x11-frame-extents-probe \
    --class org.example.X11Probe --instance x11-probe-frame-extents \
    --geometry 360x240+620+180 --decorated --frame-extents 0,0,30,30 \
    >"$FRAME_EXTENTS_LOG" 2>&1
FRAME_EXTENTS_PID=$SPAWNED_PID
wait_log_contains "$FRAME_EXTENTS_LOG" '^x11-probe ready xid=' 5 || true
check 'the decorated _GTK_FRAME_EXTENTS probe maps its window' \
    "$(grep -q '^x11-probe ready xid=' "$FRAME_EXTENTS_LOG" && echo 1 || echo 0)"
wait_field FRAME_EXTENTS_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-frame-extents-probe")' 1 || true
check 'the decorated _GTK_FRAME_EXTENTS window appears in the Shell window list' \
    "$([ "$FRAME_EXTENTS_WINDOWS" = 1 ] && echo 1 || echo 0)" \
    "windows=${FRAME_EXTENTS_WINDOWS:-none}"
FRAME_EXTENTS_TAG=
wait_acquired "$FRAME_EXTENTS_LOG" "$FRAME_EXTENTS_PID" x11-frame-extents-probe FRAME_EXTENTS_TAG 10
wait_field FRAME_EXTENTS_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-frame-extents-probe"), None)' \
    False || true
wait_field FRAME_EXTENTS_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-frame-extents-probe")' \
    1 || true
probe_read_state "$FRAME_EXTENTS_LOG" "$FRAME_EXTENTS_PID"
FRAME_EXTENTS_TAG_PROP=$P_TAG
FRAME_EXTENTS_BACKUP=$P_BACKUP
FRAME_EXTENTS_MOTIF=$P_MOTIF
check 'an eligible decorated X11 window with _GTK_FRAME_EXTENTS is taken over and framed' \
    "$([ "$FRAME_EXTENTS_WINDOWS" = 1 ] &&
        [ "$FRAME_EXTENTS_TAG_PROP" = ssd-frame:ssd ] &&
        hook_tag_allows "$FRAME_EXTENTS_TAG" ssd-frame:ssd &&
        [ "$FRAME_EXTENTS_DECORATED" = False ] &&
        [ "$FRAME_EXTENTS_FRAMES" = 1 ] &&
        [ "$FRAME_EXTENTS_MOTIF" = "$FORCED_MOTIF_STATE" ] &&
        [ -n "$FRAME_EXTENTS_BACKUP" ] && [ "$FRAME_EXTENTS_BACKUP" != absent ] &&
        echo 1 || echo 0)" \
    "windows=${FRAME_EXTENTS_WINDOWS:-none} tag=${FRAME_EXTENTS_TAG_PROP:-none} hook_tag=${FRAME_EXTENTS_TAG:-none} decorated=${FRAME_EXTENTS_DECORATED:-none} frames=${FRAME_EXTENTS_FRAMES:-none} motif=${FRAME_EXTENTS_MOTIF:-none} backup=${FRAME_EXTENTS_BACKUP:-none}"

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
wait_until 5 'the helper clears the X11 tag property after decorations=0' \
    probe_state_value_is "$SSD_LOG" "$X11_SSD_PID" tag absent || true
probe_read_state "$SSD_LOG" "$X11_SSD_PID"
SSD_RELEASE_TAG=$P_TAG
SSD_RELEASE_MOTIF=$P_MOTIF
SSD_RELEASE_BACKUP=$P_BACKUP
check 'setting decorations=0 clears the X11 tag' \
    "$([ -z "$SSD_TAG" ] && [ "$SSD_RELEASE_TAG" = absent ] &&
        echo 1 || echo 0)" \
    "tag=${SSD_TAG:-none} prop=${SSD_RELEASE_TAG:-none}"
check 'setting decorations=0 restores the client hints and clears the backup' \
    "$([ "$SSD_RELEASE_MOTIF" = "$UNDECORATED_MOTIF_STATE" ] &&
        [ "$SSD_RELEASE_BACKUP" = absent ] && echo 1 || echo 0)" \
    "motif=${SSD_RELEASE_MOTIF:-none} backup=${SSD_RELEASE_BACKUP:-none}"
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
CSD_ROUNDER_REWATCH=
wait_field CSD_ROUNDER_REWATCH 10 \
    'next((w.get("csd_rounder_watched") for w in d["windows"] if w["title"] == "x11-ssd-probe"), None)' \
    True || true
check 'the CSD rounder re-watches the runtime-released X11 window' \
    "$([ "$CSD_ROUNDER_REWATCH" = True ] && echo 1 || echo 0)" \
    "watched=${CSD_ROUNDER_REWATCH:-none}"

SSD_LOG_MARK=$(wc -l < "$SSD_LOG")
kill -USR1 "$X11_SSD_PID"
wait_log_since "$SSD_LOG" "$SSD_LOG_MARK" \
    '^x11-probe hints=decorated decorations=1$' 3 || true
check 'the X11 client can request decorations again at runtime' \
    "$(tail -n +$((SSD_LOG_MARK + 1)) "$SSD_LOG" |
        grep -q '^x11-probe hints=decorated decorations=1$' &&
        echo 1 || echo 0)"

SSD_TAG=
wait_acquired "$SSD_LOG" "$X11_SSD_PID" x11-ssd-probe SSD_TAG 10
probe_read_state "$SSD_LOG" "$X11_SSD_PID"
SSD_TAG_PROP=$P_TAG
check 'setting nonzero decorations reacquires the X11 tag' \
    "$([ "$SSD_TAG_PROP" = ssd-frame:ssd ] &&
        hook_tag_allows "$SSD_TAG" ssd-frame:ssd && echo 1 || echo 0)" \
    "tag=${SSD_TAG:-none} prop=${SSD_TAG_PROP:-none}"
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
call "$HOOK.Key" 65307
call "$HOOK.PointerMove" 4 700
sleep 0.4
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
probe_read_state "$CSD_LOG" "$X11_CSD_PID"
CSD_LATE_TAG_PROP=$P_TAG
CSD_LATE_BACKUP=$P_BACKUP
check 'the X11 CSD window stays untagged through the live toggles' \
    "$([ -z "$CSD_LATE_TAG" ] && [ "$CSD_LATE_TAG_PROP" = absent ] &&
        [ "$CSD_LATE_BACKUP" = absent ] && [ "$CSD_LATE_FRAMES" = 0 ] &&
        echo 1 || echo 0)" \
    "tag=${CSD_LATE_TAG:-none} prop=${CSD_LATE_TAG_PROP:-none} backup=${CSD_LATE_BACKUP:-none} frames=${CSD_LATE_FRAMES:-unknown}"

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
DIALOG_SKIP_MUTTER=
wait_field DIALOG_SKIP_MUTTER 10 \
    'next((f.get("window_skip_taskbar") for f in d.get("frames", []) if f.get("title") == "x11-dialog-probe"), None)' \
    True || true
DIALOG_WATCHED=
wait_field DIALOG_WATCHED 10 \
    '"x11-dialog-probe" in d.get("watched_titles", [])' True || true
check 'the transient modal X11 dialog is taken over and framed' \
    "$([ "$DIALOG_TAG" = ssd-frame:ssd ] && [ "$DIALOG_DECORATED" = False ] &&
        [ "$DIALOG_FRAMES" = 1 ] && [ -n "$DIALOG_BACKUP" ] &&
        [ "$DIALOG_BACKUP" != absent ] && echo 1 || echo 0)" \
    "tag=${DIALOG_TAG:-none} decorated=${DIALOG_DECORATED:-none} frames=${DIALOG_FRAMES:-none} backup=${DIALOG_BACKUP:-none}"
check 'the helper acquires the transient dialog even when Mutter marks it skip-taskbar' \
    "$([ "$DIALOG_SKIP_MUTTER" = True ] && [ "$DIALOG_TAG" = ssd-frame:ssd ] &&
        [ "$DIALOG_FRAMES" = 1 ] && echo 1 || echo 0)" \
    "mutter_skip_taskbar=${DIALOG_SKIP_MUTTER:-none} tag=${DIALOG_TAG:-none} frames=${DIALOG_FRAMES:-none}"
check 'the tracker watches the transient X11 dialog while x11-decorations is on' \
    "$([ "$DIALOG_WATCHED" = True ] && echo 1 || echo 0)" \
    "watched=${DIALOG_WATCHED:-none}"
check 'the X11 dialog offers only the close control' \
    "$([ "$DIALOG_BUTTONS" = "['Close']" ] && echo 1 || echo 0)" \
    "buttons=${DIALOG_BUTTONS:-none}"

# Keep the edge windows open until after the extension is disabled: closing a
# managed X11 window while the CSD rounder is live can race its actor dispose.
# The probes are closed in the final cleanup section.
echo "== X11 client ShapeInput backup and restore =="
SHAPE_LOG=$STATE/x11-shape.log
spawn_group "$X11_PROBE" --title x11-shape-probe \
    --class org.example.X11ShapeProbe --instance x11-probe-shape \
    --geometry 440x300+80+80 --decorated \
    --input-rect 0,0,200,80 --input-rect 0,80,60,120 \
    >"$SHAPE_LOG" 2>&1
SHAPE_PID=$SPAWNED_PID
wait_log_contains "$SHAPE_LOG" '^x11-probe ready xid=' 5 || true
SHAPE_TAG=
wait_acquired "$SHAPE_LOG" "$SHAPE_PID" x11-shape-probe SHAPE_TAG 10
call "$HOOK.Focus" x11-shape-probe
wait_until 10 'the helper records the irregular ShapeInput region' \
    probe_state_value_is "$SHAPE_LOG" "$SHAPE_PID" input_shape \
    '0x57544953,0x4,0x1,0x2,0x0,0x0,0xc8,0x50,0x0,0x50,0x3c,0x78' || true
SHAPE_MARKER=$(probe_state_value "$(probe_state "$SHAPE_LOG" "$SHAPE_PID")" \
    input_shape || true)
SHAPE_BEFORE=$(probe_state_value "$(probe_state "$SHAPE_LOG" "$SHAPE_PID")" \
    shape_region || true)
check 'the helper backs up an irregular ShapeInput before excluding chrome' \
    "$([ "$SHAPE_MARKER" = '0x57544953,0x4,0x1,0x2,0x0,0x0,0xc8,0x50,0x0,0x50,0x3c,0x78' ] &&
        hook_tag_allows "$SHAPE_TAG" ssd-frame:ssd &&
        [ "$SHAPE_BEFORE" != '2:0,0,200,80;0,80,60,120' ] && echo 1 || echo 0)" \
    "tag=${SHAPE_TAG:-none} input_shape=${SHAPE_MARKER:-none} shape_region=${SHAPE_BEFORE:-none}"

echo "== x11-decorations setting toggle =="
ABSENT_LOG=$STATE/x11-absent.log
spawn_group "$X11_PROBE" --title x11-absent-probe \
    --geometry 300x180+500+520 --decorated >"$ABSENT_LOG" 2>&1
ABSENT_PID=$SPAWNED_PID
wait_log_contains "$ABSENT_LOG" '^x11-probe ready xid=' 5 || true
wait_field ABSENT_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-absent-probe")' 1 || true
ABSENT_TAG=
wait_acquired "$ABSENT_LOG" "$ABSENT_PID" x11-absent-probe ABSENT_TAG 10
probe_read_state "$ABSENT_LOG" "$ABSENT_PID"
ABSENT_TAG_PROP=$P_TAG
check 'the no-hints X11 probe is acquired before the setting toggle' \
    "$([ "$ABSENT_WINDOWS" = 1 ] && [ "$ABSENT_TAG_PROP" = ssd-frame:ssd ] &&
        hook_tag_allows "$ABSENT_TAG" ssd-frame:ssd &&
        echo 1 || echo 0)" \
    "windows=${ABSENT_WINDOWS:-none} tag=${ABSENT_TAG:-none} prop=${ABSENT_TAG_PROP:-none}"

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
wait_until 10 'x11-decorations=false restores the irregular ShapeInput region' \
    probe_state_value_is "$SHAPE_LOG" "$SHAPE_PID" shape_region \
    '2:0,0,200,80;0,80,60,120' || true
SHAPE_AFTER_STATE=$(probe_state "$SHAPE_LOG" "$SHAPE_PID")
SHAPE_AFTER_REGION=$(probe_state_value "$SHAPE_AFTER_STATE" shape_region || true)
SHAPE_AFTER_PROP=$(probe_state_value "$SHAPE_AFTER_STATE" input_shape || true)
check 'x11-decorations=false restores the irregular ShapeInput region' \
    "$([ "$SHAPE_AFTER_REGION" = '2:0,0,200,80;0,80,60,120' ] &&
        [ "$SHAPE_AFTER_PROP" = absent ] && echo 1 || echo 0)" \
    "shape_region=${SHAPE_AFTER_REGION:-none} input_shape=${SHAPE_AFTER_PROP:-none}"
wait_until 10 'x11-decorations=false leaves an unmanaged ShapeInput untouched' \
    probe_state_value_is "$CSD_LOG" "$X11_CSD_PID" shape_region \
    '1:0,0,180,140' || true
CSD_AFTER_STATE=$(probe_state "$CSD_LOG" "$X11_CSD_PID")
CSD_AFTER_REGION=$(probe_state_value "$CSD_AFTER_STATE" shape_region || true)
CSD_AFTER_PROP=$(probe_state_value "$CSD_AFTER_STATE" input_shape || true)
check 'x11-decorations=false leaves an unmanaged ShapeInput untouched' \
    "$([ "$CSD_AFTER_REGION" = '1:0,0,180,140' ] &&
        [ "$CSD_AFTER_PROP" = absent ] && echo 1 || echo 0)" \
    "shape_region=${CSD_AFTER_REGION:-none} input_shape=${CSD_AFTER_PROP:-none}"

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

SET_DIALOG_LOG=$STATE/x11-setting-dialog.log
spawn_group "$X11_PROBE" --title x11-setting-dialog \
    --class org.example.X11Probe --instance x11-probe-setting-dialog \
    --geometry 280x180+780+560 --decorated --dialog --modal \
    --transient-for "$SSD_XID" >"$SET_DIALOG_LOG" 2>&1
SET_DIALOG_PID=$SPAWNED_PID
wait_log_contains "$SET_DIALOG_LOG" '^x11-probe ready xid=' 5 || true
sleep 0.5
SET_DIALOG_FRAMES=$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-setting-dialog")')
SET_DIALOG_WATCHED=$(field '"x11-setting-dialog" in d.get("watched_titles", [])')
probe_read_state "$SET_DIALOG_LOG" "$SET_DIALOG_PID"
SET_DIALOG_MOTIF=$P_MOTIF
SET_DIALOG_TAG=$P_TAG
SET_DIALOG_BACKUP=$P_BACKUP
check 'x11-decorations=false does not watch or frame a transient X11 dialog' \
    "$([ "$SET_DIALOG_FRAMES" = 0 ] && [ "$SET_DIALOG_WATCHED" = False ] &&
        [ "$SET_DIALOG_MOTIF" = absent ] && [ "$SET_DIALOG_TAG" = absent ] &&
        [ "$SET_DIALOG_BACKUP" = absent ] && echo 1 || echo 0)" \
    "frames=${SET_DIALOG_FRAMES:-none} watched=${SET_DIALOG_WATCHED:-none} motif=${SET_DIALOG_MOTIF:-none} tag=${SET_DIALOG_TAG:-none} backup=${SET_DIALOG_BACKUP:-none}"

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
wait_acquired "$ABSENT_LOG" "$ABSENT_PID" x11-absent-probe SET_ON_TAG 10
wait_field SET_ON_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-absent-probe"), None)' \
    False || true
wait_field SET_ON_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-absent-probe")' \
    1 || true
wait_acquired "$SSD_LOG" "$X11_SSD_PID" x11-ssd-probe SET_ON_MAIN_TAG 10
wait_field SET_ON_MAIN_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-ssd-probe")' \
    1 || true
wait_acquired "$SET_DISABLED_LOG" "$SET_DISABLED_PID" x11-setting-disabled SET_ON_PREV_TAG 10
wait_field SET_ON_PREV_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-setting-disabled")' \
    1 || true
wait_field SET_ON_DIALOG_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-setting-dialog")' \
    1 || true
wait_field SET_ON_DIALOG_DECORATED 10 \
    'next((f.get("window_decorated") for f in d.get("frames", []) if f.get("title") == "x11-setting-dialog"), None)' \
    False || true
wait_field SET_ON_DIALOG_SKIP 10 \
    'next((f.get("window_skip_taskbar") for f in d.get("frames", []) if f.get("title") == "x11-setting-dialog"), None)' \
    True || true
wait_field SET_ON_DIALOG_WATCHED 10 \
    '"x11-setting-dialog" in d.get("watched_titles", [])' True || true
wait_until 10 'the helper tags the dialog that opened while the setting was off' \
    probe_state_value_is "$SET_DIALOG_LOG" "$SET_DIALOG_PID" tag ssd-frame:ssd || true
probe_read_state "$SET_DIALOG_LOG" "$SET_DIALOG_PID"
SET_ON_DIALOG_TAG=$P_TAG
SET_ON_DIALOG_BACKUP=$P_BACKUP
SET_ON_DIALOG_MOTIF=$P_MOTIF
check 'x11-decorations=true picks up the dialog that opened while the setting was off' \
    "$([ -n "$SET_NEW_HELPER" ] && [ "$SET_NEW_HELPER" != "$SET_HELPER" ] &&
        [ "$SET_ON_DIALOG_TAG" = ssd-frame:ssd ] &&
        [ -n "$SET_ON_DIALOG_BACKUP" ] && [ "$SET_ON_DIALOG_BACKUP" != absent ] &&
        [ "$SET_ON_DIALOG_MOTIF" = "$FORCED_MOTIF_STATE" ] &&
        [ "$SET_ON_DIALOG_FRAMES" = 1 ] &&
        [ "$SET_ON_DIALOG_DECORATED" = False ] &&
        [ "$SET_ON_DIALOG_SKIP" = True ] &&
        [ "$SET_ON_DIALOG_WATCHED" = True ] && echo 1 || echo 0)" \
    "helper=${SET_NEW_HELPER:-none} old=${SET_HELPER:-none} frames=${SET_ON_DIALOG_FRAMES:-none} decorated=${SET_ON_DIALOG_DECORATED:-none} skip=${SET_ON_DIALOG_SKIP:-none} watched=${SET_ON_DIALOG_WATCHED:-none} motif=${SET_ON_DIALOG_MOTIF:-none} tag=${SET_ON_DIALOG_TAG:-none} backup=${SET_ON_DIALOG_BACKUP:-none}"
probe_read_state "$ABSENT_LOG" "$ABSENT_PID"
SET_ON_TAG_PROP=$P_TAG
probe_read_state "$SSD_LOG" "$X11_SSD_PID"
SET_ON_MAIN_TAG_PROP=$P_TAG
probe_read_state "$SET_DISABLED_LOG" "$SET_DISABLED_PID"
SET_ON_PREV_TAG_PROP=$P_TAG
check 'x11-decorations=true restarts the helper and re-acquires the X11 windows' \
    "$([ -n "$SET_NEW_HELPER" ] && [ "$SET_NEW_HELPER" != "$SET_HELPER" ] &&
        [ "$SET_ON_TAG_PROP" = ssd-frame:ssd ] &&
        hook_tag_allows "$SET_ON_TAG" ssd-frame:ssd &&
        [ "$SET_ON_DECORATED" = False ] && [ "$SET_ON_FRAMES" = 1 ] &&
        [ "$SET_ON_MAIN_TAG_PROP" = ssd-frame:ssd ] &&
        hook_tag_allows "$SET_ON_MAIN_TAG" ssd-frame:ssd &&
        [ "$SET_ON_MAIN_FRAMES" = 1 ] &&
        [ "$SET_ON_PREV_TAG_PROP" = ssd-frame:ssd ] &&
        hook_tag_allows "$SET_ON_PREV_TAG" ssd-frame:ssd &&
        [ "$SET_ON_PREV_FRAMES" = 1 ] && echo 1 || echo 0)" \
    "helper=${SET_NEW_HELPER:-none} old=${SET_HELPER:-none} absent=${SET_ON_TAG:-none}/${SET_ON_TAG_PROP:-none}/${SET_ON_DECORATED:-none}/${SET_ON_FRAMES:-none} main=${SET_ON_MAIN_TAG:-none}/${SET_ON_MAIN_TAG_PROP:-none}/${SET_ON_MAIN_FRAMES:-none} previous=${SET_ON_PREV_TAG:-none}/${SET_ON_PREV_TAG_PROP:-none}/${SET_ON_PREV_FRAMES:-none}"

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
wait_acquired "$ABSENT_LOG" "$ABSENT_PID" x11-absent-probe RE_TAG 10
wait_field RE_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-absent-probe"), None)' \
    False || true
wait_field RE_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-absent-probe")' \
    1 || true
wait_acquired "$SSD_LOG" "$X11_SSD_PID" x11-ssd-probe RE_MAIN_TAG 10
wait_field RE_MAIN_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-ssd-probe")' \
    1 || true
probe_read_state "$ABSENT_LOG" "$ABSENT_PID"
RE_TAG_PROP=$P_TAG
probe_read_state "$SSD_LOG" "$X11_SSD_PID"
RE_MAIN_TAG_PROP=$P_TAG
check 're-enabling restarts the helper and re-acquires the X11 windows' \
    "$([ -n "$RE_HELPER" ] && [ "$RE_HELPER" != "$LIVE_HELPER" ] &&
        [ "$RE_TAG_PROP" = ssd-frame:ssd ] && hook_tag_allows "$RE_TAG" ssd-frame:ssd &&
        [ "$RE_DECORATED" = False ] && [ "$RE_FRAMES" = 1 ] &&
        [ "$RE_MAIN_TAG_PROP" = ssd-frame:ssd ] &&
        hook_tag_allows "$RE_MAIN_TAG" ssd-frame:ssd &&
        [ "$RE_MAIN_FRAMES" = 1 ] && echo 1 || echo 0)" \
    "helper=${RE_HELPER:-none} old=${LIVE_HELPER:-none} absent=${RE_TAG:-none}/${RE_TAG_PROP:-none}/${RE_DECORATED:-none}/${RE_FRAMES:-none} main=${RE_MAIN_TAG:-none}/${RE_MAIN_TAG_PROP:-none}/${RE_MAIN_FRAMES:-none}"

echo "== SIGTERM restarts the helper and re-acquires =="
SHUTDOWN_LOG=$STATE/x11-shutdown.log
spawn_group "$X11_PROBE" --title x11-shutdown-probe \
    --class org.example.X11Probe --instance x11-probe-shutdown \
    --geometry 360x220+200+420 --motif-decorated >"$SHUTDOWN_LOG" 2>&1
SHUTDOWN_PID=$SPAWNED_PID
wait_log_contains "$SHUTDOWN_LOG" '^x11-probe ready xid=' 5 || true
wait_field SHUTDOWN_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-shutdown-probe")' 1 || true
SHUTDOWN_TAG=
wait_acquired "$SHUTDOWN_LOG" "$SHUTDOWN_PID" x11-shutdown-probe SHUTDOWN_TAG 10
wait_field SHUTDOWN_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-shutdown-probe")' \
    1 || true
wait_field SHUTDOWN_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-shutdown-probe"), None)' \
    False || true
probe_read_state "$SHUTDOWN_LOG" "$SHUTDOWN_PID"
SHUTDOWN_BACKUP=$P_BACKUP
check 'the shutdown probe is taken over before its hint change' \
    "$([ "$SHUTDOWN_BACKUP" = "$ORIG_BACKUP_STATE" ] &&
        hook_tag_allows "$SHUTDOWN_TAG" ssd-frame:ssd &&
        [ "$SHUTDOWN_FRAMES" = 1 ] && [ "$SHUTDOWN_DECORATED" = False ] &&
        echo 1 || echo 0)" \
    "backup=${SHUTDOWN_BACKUP:-none} tag=${SHUTDOWN_TAG:-none} frames=${SHUTDOWN_FRAMES:-none} decorated=${SHUTDOWN_DECORATED:-none}"

TERM_HELPER=$(x11_helper_pid)
check 'the X11 helper is live before SIGTERM' \
    "$([ -n "$TERM_HELPER" ] && echo 1 || echo 0)" \
    "helper=${TERM_HELPER:-none}"
# Freeze the helper before changing the client hints, then queue SIGTERM and
# resume it: the signal handler exits into shutdown before the queued X11
# property event is reconciled, so shutdown itself must preserve client hints.
kill -STOP "$TERM_HELPER"
wait_until 5 'the helper stops before the SIGTERM shutdown test' \
    pid_state_is "$TERM_HELPER" T || true
SHUTDOWN_LOG_MARK=$(wc -l < "$SHUTDOWN_LOG")
kill -USR1 "$SHUTDOWN_PID"
wait_log_since "$SHUTDOWN_LOG" "$SHUTDOWN_LOG_MARK" \
    '^x11-probe hints=undecorated decorations=0$' 3 || true
check 'the shutdown client changes its hints while the helper is stopped' \
    "$(tail -n +$((SHUTDOWN_LOG_MARK + 1)) "$SHUTDOWN_LOG" |
        grep -q '^x11-probe hints=undecorated decorations=0$' &&
        echo 1 || echo 0)"
probe_read_state "$SHUTDOWN_LOG" "$SHUTDOWN_PID"
SHUTDOWN_STALE_MOTIF=$P_MOTIF
SHUTDOWN_STALE_TAG=$P_TAG
SHUTDOWN_STALE_BACKUP=$P_BACKUP
check 'the queued client hint change keeps the stale helper backup until SIGTERM' \
    "$([ "$SHUTDOWN_STALE_MOTIF" = "$UNDECORATED_MOTIF_STATE" ] &&
        [ "$SHUTDOWN_STALE_TAG" = ssd-frame:ssd ] &&
        [ -n "$SHUTDOWN_STALE_BACKUP" ] && [ "$SHUTDOWN_STALE_BACKUP" != absent ] &&
        echo 1 || echo 0)" \
    "motif=${SHUTDOWN_STALE_MOTIF:-none} tag=${SHUTDOWN_STALE_TAG:-none} backup=${SHUTDOWN_STALE_BACKUP:-none}"

kill -TERM "$TERM_HELPER"
kill -CONT "$TERM_HELPER"
wait_until 5 'the SIGTERM helper exits' _helper_old_gone "$TERM_HELPER" || true

RESTART_DIALOG_LOG=$STATE/x11-restart-dialog.log
spawn_group "$X11_PROBE" --title x11-restart-dialog \
    --class org.example.X11Probe --instance x11-probe-restart-dialog \
    --geometry 300x180+900+420 --decorated --dialog --modal \
    --transient-for "$SSD_XID" >"$RESTART_DIALOG_LOG" 2>&1
RESTART_DIALOG_PID=$SPAWNED_PID
wait_log_contains "$RESTART_DIALOG_LOG" '^x11-probe ready xid=' 5 || true
check 'the transient dialog maps while the helper restarts' \
    "$(grep -q '^x11-probe ready xid=' "$RESTART_DIALOG_LOG" && echo 1 || echo 0)"

wait_until 10 'the supervisor restarts the helper after SIGTERM' \
    _helper_replaced "$TERM_HELPER" || true
TERM_NEW_HELPER=$(x11_helper_pid)
wait_acquired "$ABSENT_LOG" "$ABSENT_PID" x11-absent-probe TERM_TAG 10
wait_field TERM_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-absent-probe"), None)' \
    False || true
wait_field TERM_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-absent-probe")' \
    1 || true
probe_read_state "$ABSENT_LOG" "$ABSENT_PID"
TERM_TAG_PROP=$P_TAG
check 'SIGTERM restarts the helper with a new pid and re-acquires the X11 window' \
    "$([ -n "$TERM_NEW_HELPER" ] && [ "$TERM_NEW_HELPER" != "$TERM_HELPER" ] &&
        [ "$TERM_TAG_PROP" = ssd-frame:ssd ] &&
        hook_tag_allows "$TERM_TAG" ssd-frame:ssd &&
        [ "$TERM_DECORATED" = False ] && [ "$TERM_FRAMES" = 1 ] &&
        echo 1 || echo 0)" \
    "helper=${TERM_NEW_HELPER:-none} old=${TERM_HELPER:-none} tag=${TERM_TAG:-none} prop=${TERM_TAG_PROP:-none} decorated=${TERM_DECORATED:-none} frames=${TERM_FRAMES:-none}"

wait_until 10 'SIGTERM shutdown preserves the client hints changed while stopped' \
    probe_restored "$SHUTDOWN_LOG" "$SHUTDOWN_PID" "$UNDECORATED_MOTIF_STATE" || true
probe_read_state "$SHUTDOWN_LOG" "$SHUTDOWN_PID"
SHUTDOWN_AFTER_MOTIF=$P_MOTIF
SHUTDOWN_AFTER_TAG=$P_TAG
SHUTDOWN_AFTER_BACKUP=$P_BACKUP
wait_field SHUTDOWN_AFTER_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-shutdown-probe"), None)' \
    False || true
wait_field SHUTDOWN_AFTER_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-shutdown-probe")' \
    0 || true
SHUTDOWN_HOOK_TAG=$(field 'next((w.get("tag", "") for w in d["windows"] if w["title"] == "x11-shutdown-probe"), "")')
check 'graceful SIGTERM shutdown preserves client hints instead of the old backup' \
    "$([ "$SHUTDOWN_AFTER_MOTIF" = "$UNDECORATED_MOTIF_STATE" ] &&
        [ "$SHUTDOWN_AFTER_TAG" = absent ] && [ "$SHUTDOWN_AFTER_BACKUP" = absent ] &&
        [ "$SHUTDOWN_AFTER_DECORATED" = False ] &&
        [ "$SHUTDOWN_AFTER_FRAMES" = 0 ] && [ -z "$SHUTDOWN_HOOK_TAG" ] &&
        echo 1 || echo 0)" \
    "motif=${SHUTDOWN_AFTER_MOTIF:-none} tag=${SHUTDOWN_AFTER_TAG:-none} backup=${SHUTDOWN_AFTER_BACKUP:-none} decorated=${SHUTDOWN_AFTER_DECORATED:-none} frames=${SHUTDOWN_AFTER_FRAMES:-none} hook_tag=${SHUTDOWN_HOOK_TAG:-none}"

wait_until 10 'the restarted helper tags the dialog that mapped while it was down' \
    probe_state_value_is "$RESTART_DIALOG_LOG" "$RESTART_DIALOG_PID" tag ssd-frame:ssd || true
wait_field TERM_DIALOG_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-restart-dialog")' \
    1 || true
wait_field TERM_DIALOG_DECORATED 10 \
    'next((f.get("window_decorated") for f in d.get("frames", []) if f.get("title") == "x11-restart-dialog"), None)' \
    False || true
wait_field TERM_DIALOG_SKIP 10 \
    'next((f.get("window_skip_taskbar") for f in d.get("frames", []) if f.get("title") == "x11-restart-dialog"), None)' \
    True || true
wait_field TERM_DIALOG_WATCHED 10 \
    '"x11-restart-dialog" in d.get("watched_titles", [])' True || true
probe_read_state "$RESTART_DIALOG_LOG" "$RESTART_DIALOG_PID"
RESTART_DIALOG_TAG=$P_TAG
RESTART_DIALOG_BACKUP=$P_BACKUP
RESTART_DIALOG_MOTIF=$P_MOTIF
check 'a transient dialog created while the helper restarts is watched and framed' \
    "$([ -n "$TERM_NEW_HELPER" ] && [ "$TERM_NEW_HELPER" != "$TERM_HELPER" ] &&
        [ "$RESTART_DIALOG_TAG" = ssd-frame:ssd ] &&
        [ -n "$RESTART_DIALOG_BACKUP" ] && [ "$RESTART_DIALOG_BACKUP" != absent ] &&
        [ "$RESTART_DIALOG_MOTIF" = "$FORCED_MOTIF_STATE" ] &&
        [ "$TERM_DIALOG_FRAMES" = 1 ] && [ "$TERM_DIALOG_DECORATED" = False ] &&
        [ "$TERM_DIALOG_SKIP" = True ] && [ "$TERM_DIALOG_WATCHED" = True ] &&
        echo 1 || echo 0)" \
    "helper=${TERM_NEW_HELPER:-none} old=${TERM_HELPER:-none} tag=${RESTART_DIALOG_TAG:-none} backup=${RESTART_DIALOG_BACKUP:-none} motif=${RESTART_DIALOG_MOTIF:-none} frames=${TERM_DIALOG_FRAMES:-none} decorated=${TERM_DIALOG_DECORATED:-none} skip=${TERM_DIALOG_SKIP:-none} watched=${TERM_DIALOG_WATCHED:-none}"

echo "== runtime title and WM_CLASS refresh =="
RENAME_LOG=$STATE/x11-rename.log
spawn_group "$X11_PROBE" --title x11-rename-probe \
    --class org.example.X11Probe --instance x11-probe-rename \
    --geometry 320x200+40+560 --motif-decorated \
    --retitle x11-renamed-probe --reclass org.example.X11RenamedProbe \
    >"$RENAME_LOG" 2>&1
RENAME_PID=$SPAWNED_PID
wait_log_contains "$RENAME_LOG" '^x11-probe ready xid=' 5 || true
RENAME_XID=$(sed -n 's/^x11-probe ready xid=\(0x[0-9a-f]*\)$/\1/p' \
    "$RENAME_LOG" | head -n 1)
RENAME_XID_DEC=0
if [ -n "$RENAME_XID" ]; then
    RENAME_XID_DEC=$((RENAME_XID))
fi
wait_field RENAME_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-rename-probe")' 1 || true
RENAME_TAG_OLD=
wait_acquired "$RENAME_LOG" "$RENAME_PID" x11-rename-probe RENAME_TAG_OLD 10
wait_field RENAME_FRAMES_OLD 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-rename-probe")' \
    1 || true
probe_read_state "$RENAME_LOG" "$RENAME_PID"
RENAME_BACKUP=$P_BACKUP
check 'the rename probe is taken over before its runtime title and class change' \
    "$([ "$RENAME_BACKUP" = "$ORIG_BACKUP_STATE" ] &&
        hook_tag_allows "$RENAME_TAG_OLD" ssd-frame:ssd &&
        [ "$RENAME_FRAMES_OLD" = 1 ] && echo 1 || echo 0)" \
    "backup=${RENAME_BACKUP:-none} tag=${RENAME_TAG_OLD:-none} frames=${RENAME_FRAMES_OLD:-none}"

RENAME_XWINDOW_OLD=$(field 'next((w.get("xwindow") for w in d["windows"] if w["title"] == "x11-rename-probe"), 0)')
RENAME_FRAME_XWINDOW_OLD=$(field 'next((f.get("xwindow") for f in d.get("frames", []) if f.get("title") == "x11-rename-probe"), 0)')
check 'the rename probe window and Frame expose the probe XID' \
    "$([ -n "$RENAME_XID" ] && [ "$RENAME_XID_DEC" -gt 0 ] &&
        [ "$RENAME_XWINDOW_OLD" = "$RENAME_XID_DEC" ] &&
        [ "$RENAME_FRAME_XWINDOW_OLD" = "$RENAME_XID_DEC" ] && echo 1 || echo 0)" \
    "probe_xid=${RENAME_XID:-none} expected=${RENAME_XID_DEC:-none} window=${RENAME_XWINDOW_OLD:-none} frame=${RENAME_FRAME_XWINDOW_OLD:-none}"

RENAME_FRAME_ID_OLD=$(field 'next((f.get("frame_id") for f in d.get("frames", []) if f.get("title") == "x11-rename-probe"), 0)')
call "$HOOK.StartFrameIdentityProbe"
RENAME_LOG_MARK=$(wc -l < "$RENAME_LOG")
kill -URG "$RENAME_PID"
wait_log_since "$RENAME_LOG" "$RENAME_LOG_MARK" \
    '^x11-probe renamed title=x11-renamed-probe class=org.example.X11RenamedProbe$' 3 || true
check 'the X11 client renames its title and WM_CLASS at runtime' \
    "$(tail -n +$((RENAME_LOG_MARK + 1)) "$RENAME_LOG" |
        grep -q '^x11-probe renamed title=x11-renamed-probe class=org.example.X11RenamedProbe$' &&
        echo 1 || echo 0)"
wait_field RENAME_WINDOWS_NEW 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-renamed-probe")' 1 || true
wait_field RENAME_WINDOWS_OLD 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-rename-probe")' 0 || true
RENAME_CLASS=
wait_field RENAME_CLASS 10 \
    'next((w.get("wm_class") for w in d["windows"] if w["title"] == "x11-renamed-probe"), "")' \
    org.example.X11RenamedProbe || true
wait_until 10 'the helper tag property stays ssd after the rename' \
    probe_state_value_is "$RENAME_LOG" "$RENAME_PID" tag ssd-frame:ssd || true
RENAME_TAG=
wait_for_hook_tag RENAME_TAG 10 x11-renamed-probe ssd-frame:ssd || true
wait_field RENAME_FRAMES_NEW 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-renamed-probe")' \
    1 || true
wait_field RENAME_FRAMES_OLD_AFTER 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-rename-probe")' \
    0 || true
wait_field RENAME_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-renamed-probe"), None)' \
    False || true
probe_read_state "$RENAME_LOG" "$RENAME_PID"
RENAME_TAG_PROP=$P_TAG
RENAME_BACKUP_AFTER=$P_BACKUP
RENAME_MOTIF_AFTER=$P_MOTIF
check 'the renamed window stays tagged and framed under its refreshed app id and title' \
    "$([ "$RENAME_TAG_PROP" = ssd-frame:ssd ] &&
        hook_tag_allows "$RENAME_TAG" ssd-frame:ssd &&
        [ "$RENAME_WINDOWS_NEW" = 1 ] && [ "$RENAME_WINDOWS_OLD" = 0 ] &&
        [ "$RENAME_CLASS" = org.example.X11RenamedProbe ] &&
        [ "$RENAME_FRAMES_NEW" = 1 ] && [ "$RENAME_FRAMES_OLD_AFTER" = 0 ] &&
        [ "$RENAME_DECORATED" = False ] &&
        [ "$RENAME_BACKUP_AFTER" = "$ORIG_BACKUP_STATE" ] &&
        [ "$RENAME_MOTIF_AFTER" = "$ORIG_FORCED_MOTIF_STATE" ] &&
        echo 1 || echo 0)" \
    "windows=${RENAME_WINDOWS_OLD:-none}/${RENAME_WINDOWS_NEW:-none} class=${RENAME_CLASS:-none} frames=${RENAME_FRAMES_OLD_AFTER:-none}/${RENAME_FRAMES_NEW:-none} decorated=${RENAME_DECORATED:-none} motif=${RENAME_MOTIF_AFTER:-none} tag=${RENAME_TAG_PROP:-none} hook_tag=${RENAME_TAG:-none} backup=${RENAME_BACKUP_AFTER:-none}"

RENAME_XWINDOW_NEW=$(field 'next((w.get("xwindow") for w in d["windows"] if w["title"] == "x11-renamed-probe"), 0)')
RENAME_FRAME_XWINDOW_NEW=$(field 'next((f.get("xwindow") for f in d.get("frames", []) if f.get("title") == "x11-renamed-probe"), 0)')
check 'the renamed window and Frame keep the same client XID' \
    "$([ "$RENAME_XID_DEC" -gt 0 ] &&
        [ "$RENAME_XWINDOW_NEW" = "$RENAME_XID_DEC" ] &&
        [ "$RENAME_FRAME_XWINDOW_NEW" = "$RENAME_XID_DEC" ] &&
        [ "$RENAME_XWINDOW_OLD" = "$RENAME_XWINDOW_NEW" ] &&
        [ "$RENAME_FRAME_XWINDOW_OLD" = "$RENAME_FRAME_XWINDOW_NEW" ] &&
        echo 1 || echo 0)" \
    "expected=${RENAME_XID_DEC:-none} window=${RENAME_XWINDOW_OLD:-none}->${RENAME_XWINDOW_NEW:-none} frame=${RENAME_FRAME_XWINDOW_OLD:-none}->${RENAME_FRAME_XWINDOW_NEW:-none}"

RENAME_FRAME_ID_NEW=$(field 'next((f.get("frame_id") for f in d.get("frames", []) if f.get("title") == "x11-renamed-probe"), 0)')
RENAME_FRAME_PROBE_RAW=$(gdbus call --session --dest org.gnome.Shell \
    --object-path "$HOOK_PATH" --method "$HOOK.StopFrameIdentityProbe")
RENAME_FRAME_SUMMARY=$(printf '%s' "$RENAME_FRAME_PROBE_RAW" | python3 -c '
import ast, json, sys
value = ast.literal_eval(sys.stdin.read().strip())
payload = value[0] if isinstance(value, tuple) else value
data = json.loads(payload)
target_xid = int(sys.argv[1])
before = [f for f in data.get("initial", [])
    if f.get("xwindow") == target_xid]
after = [f for f in data.get("final", [])
    if f.get("xwindow") == target_xid]
before_id = before[0].get("frame_id", 0) if len(before) == 1 else 0
after_id = after[0].get("frame_id", 0) if len(after) == 1 else 0
before_title = before[0].get("title") if len(before) == 1 else None
after_title = after[0].get("title") if len(after) == 1 else None
target = {before_id, after_id}
events = [e for e in data.get("events", [])
    if e.get("frame_id") in target]
ok = int(len(before) == 1 and len(after) == 1 and before_id > 0 and
    before_id == after_id and before_title == "x11-rename-probe" and
    after_title == "x11-renamed-probe" and not events)
print(before_id, after_id, len(events), ok)
' "$RENAME_XID_DEC")
read -r RENAME_FRAME_BEFORE RENAME_FRAME_AFTER RENAME_FRAME_EVENTS RENAME_FRAME_OK <<<"$RENAME_FRAME_SUMMARY"
check 'the Shell Frame identity stays stable through the runtime rename' \
    "$([ "${RENAME_FRAME_ID_OLD:-0}" != 0 ] &&
        [ "$RENAME_FRAME_ID_OLD" = "$RENAME_FRAME_BEFORE" ] &&
        [ "$RENAME_FRAME_ID_NEW" = "$RENAME_FRAME_AFTER" ] &&
        [ "$RENAME_FRAME_BEFORE" = "$RENAME_FRAME_AFTER" ] &&
        [ "$RENAME_FRAME_EVENTS" = 0 ] && [ "$RENAME_FRAME_OK" = 1 ] &&
        echo 1 || echo 0)" \
    "old_id=${RENAME_FRAME_ID_OLD:-none} ids=${RENAME_FRAME_BEFORE:-none}->${RENAME_FRAME_AFTER:-none} final_id=${RENAME_FRAME_ID_NEW:-none} events=${RENAME_FRAME_EVENTS:-unknown} ok=${RENAME_FRAME_OK:-none}"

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
wait_acquired "$ORIG_LOG" "$X11_ORIG_PID" x11-orig-probe ORIG_TAG 10
wait_field ORIG_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-orig-probe"), None)' \
    False || true
ORIG_FRAMES=
wait_field ORIG_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-orig-probe")' \
    1 || true
probe_read_state "$ORIG_LOG" "$X11_ORIG_PID"
ORIG_ACQ_TAG=$P_TAG
ORIG_ACQ_MOTIF=$P_MOTIF
ORIG_ACQ_BACKUP=$P_BACKUP
check 'the explicit-hints X11 probe is taken over and framed' \
    "$([ "$ORIG_WINDOWS" = 1 ] && [ "$ORIG_ACQ_TAG" = ssd-frame:ssd ] &&
        hook_tag_allows "$ORIG_TAG" ssd-frame:ssd &&
        [ "$ORIG_DECORATED" = False ] && [ "$ORIG_FRAMES" = 1 ] &&
        echo 1 || echo 0)" \
    "windows=${ORIG_WINDOWS:-none} tag=${ORIG_TAG:-none} prop=${ORIG_ACQ_TAG:-none} decorated=${ORIG_DECORATED:-none} frames=${ORIG_FRAMES:-none}"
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
wait_acquired "$ORIG_LOG" "$X11_ORIG_PID" x11-orig-probe CRASH_TAG 10
wait_field CRASH_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-orig-probe"), None)' \
    False || true
wait_field CRASH_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-orig-probe")' \
    1 || true
probe_read_state "$ORIG_LOG" "$X11_ORIG_PID"
CRASH_TAG_PROP=$P_TAG
check 'a restarted helper keeps a window with backup and tag' \
    "$([ -n "$CRASH_HELPER" ] && [ "$CRASH_HELPER" != "$ORIG_HELPER" ] &&
        [ "$CRASH_TAG_PROP" = ssd-frame:ssd ] &&
        hook_tag_allows "$CRASH_TAG" ssd-frame:ssd &&
        [ "$CRASH_DECORATED" = False ] && [ "$CRASH_FRAMES" = 1 ] &&
        [ "$P_TAG" = ssd-frame:ssd ] &&
        [ -n "$P_BACKUP" ] && [ "$P_BACKUP" != absent ] && echo 1 || echo 0)" \
    "helper=${CRASH_HELPER:-none} old=${ORIG_HELPER:-none} tag=${CRASH_TAG:-none} prop=${CRASH_TAG_PROP:-none} decorated=${CRASH_DECORATED:-none} frames=${CRASH_FRAMES:-none} backup=${P_BACKUP:-none}"

TAG_HELPER=$(x11_helper_pid)
kill -KILL "$TAG_HELPER"
wait_until 5 'the helper exits before tag deletion' _helper_old_gone "$TAG_HELPER" || true
check 'the X11 probe deletes its tag while the helper is down' \
    "$(probe_delete_tag "$ORIG_LOG" "$X11_ORIG_PID" && echo 1 || echo 0)"
wait_until 10 'the supervisor restarts after tag deletion' \
    _helper_replaced "$TAG_HELPER" || true
TAG_NEW_HELPER=$(x11_helper_pid)
wait_acquired "$ORIG_LOG" "$X11_ORIG_PID" x11-orig-probe TAG_RECOVER_TAG 10
wait_field TAG_RECOVER_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-orig-probe"), None)' \
    False || true
wait_field TAG_RECOVER_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-orig-probe")' \
    1 || true
probe_read_state "$ORIG_LOG" "$X11_ORIG_PID"
TAG_RECOVER_TAG_PROP=$P_TAG
check 'a restarted helper re-sets the tag from the backup property' \
    "$([ -n "$TAG_NEW_HELPER" ] && [ "$TAG_NEW_HELPER" != "$TAG_HELPER" ] &&
        [ "$TAG_RECOVER_TAG_PROP" = ssd-frame:ssd ] &&
        hook_tag_allows "$TAG_RECOVER_TAG" ssd-frame:ssd &&
        [ "$TAG_RECOVER_DECORATED" = False ] &&
        [ "$TAG_RECOVER_FRAMES" = 1 ] && [ "$P_TAG" = ssd-frame:ssd ] &&
        [ -n "$P_BACKUP" ] && [ "$P_BACKUP" != absent ] && echo 1 || echo 0)" \
    "helper=${TAG_NEW_HELPER:-none} old=${TAG_HELPER:-none} tag=${TAG_RECOVER_TAG:-none} prop=${TAG_RECOVER_TAG_PROP:-none} decorated=${TAG_RECOVER_DECORATED:-none} frames=${TAG_RECOVER_FRAMES:-none} backup=${P_BACKUP:-none}"

echo "== disable with a dead helper restores X11 decorations =="
DEAD_HELPER=$(x11_helper_pid)
check 'the X11 helper is live before the dead-helper disable' \
    "$([ -n "$DEAD_HELPER" ] && echo 1 || echo 0)" \
    "helper=${DEAD_HELPER:-none}"
DISABLE_MARK=$(wc -l < "$LOG")
kill -KILL "$DEAD_HELPER"
wait_log_since "$LOG" "$DISABLE_MARK" \
    '\[window-tweaks\] x11 decorations exited; restarting' 5 || true
check 'the supervisor schedules a restart after the SIGKILLed helper exits' \
    "$(tail -n +$((DISABLE_MARK + 1)) "$LOG" |
        grep -q '\[window-tweaks\] x11 decorations exited; restarting' &&
        echo 1 || echo 0)"
wait_until 5 'the killed helper exits before the dead-helper disable' \
    _helper_old_gone "$DEAD_HELPER" || true
gnome-extensions disable "$EXT_UUID" >"$STATE/disable-dead.log" 2>&1 || true
wait_log_since "$LOG" "$DISABLE_MARK" '\[window-tweaks\] disabled' 10 || true
wait_until 10 'the dead-helper disable restores the explicit original motif hints' \
    probe_restored "$ORIG_LOG" "$X11_ORIG_PID" "$ORIG_MOTIF_STATE" || true
wait_until 10 'the dead-helper disable restores the no-hints probe' \
    probe_restored "$ABSENT_LOG" "$ABSENT_PID" absent || true
wait_until 10 'the dead-helper disable restores the runtime-toggled SSD probe' \
    probe_restored "$SSD_LOG" "$X11_SSD_PID" "$MAIN_MOTIF_STATE" || true
wait_until 10 'the dead-helper disable restores the _GTK_FRAME_EXTENTS probe' \
    probe_restored "$FRAME_EXTENTS_LOG" "$FRAME_EXTENTS_PID" absent || true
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
    'sum(1 for w in d["windows"] if w["title"] in ("x11-ssd-probe", "x11-absent-probe", "x11-orig-probe", "x11-setting-disabled", "x11-frame-extents-probe") and w.get("decorated") == True)' \
    5 || true
wait_field DEAD_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") in ("x11-ssd-probe", "x11-absent-probe", "x11-orig-probe", "x11-dialog-probe", "x11-setting-dialog", "x11-restart-dialog", "x11-renamed-probe", "x11-setting-disabled", "x11-skip-taskbar", "x11-small", "x11-frame-extents-probe"))' \
    0 || true
check 'the dead-helper disable restores Mutter frames and removes Shell frames' \
    "$([ "$DEAD_DECORATED" = 5 ] && [ "$DEAD_FRAMES" = 0 ] && echo 1 || echo 0)" \
    "decorated=${DEAD_DECORATED:-none} frames=${DEAD_FRAMES:-none}"
check 'the dead-helper disable leaves the X11 clients open' \
    "$([ -e "/proc/$X11_SSD_PID" ] && [ -e "/proc/$ABSENT_PID" ] &&
        [ -e "/proc/$X11_ORIG_PID" ] && echo 1 || echo 0)" \
    "ssd=${X11_SSD_PID} absent=${ABSENT_PID} orig=${X11_ORIG_PID}"
wait_until 5 'no helper runs immediately after the dead-helper disable' \
    _helper_absent || true
# The supervisor restart delay is bounded by RESTART_MAX_MS (5s); stay past it
# to prove the disabled extension cancelled the pending restart.
sleep 5.5
HELPERS_AFTER=$(x11_helper_pids | tr '\n' ' ')
check 'no helper restarts while the extension is disabled' \
    "$([ -z "$HELPERS_AFTER" ] && echo 1 || echo 0)" \
    "helpers=${HELPERS_AFTER:-none}"

echo "== hung helper, changed hints and withdrawn window =="
enable_extension
wait_until 10 'the supervisor starts a helper for the hung-helper checks' \
    _helper_replaced "$DEAD_HELPER" || true
wait_acquired "$ABSENT_LOG" "$ABSENT_PID" x11-absent-probe ABSENT_TAG 10

FLICKER_LOG=$STATE/x11-flicker.log
spawn_group "$X11_PROBE" --title x11-flicker-probe \
    --class org.example.X11Probe --instance x11-probe-flicker \
    --geometry 360x220+180+320 --motif-decorated >"$FLICKER_LOG" 2>&1
FLICKER_PID=$SPAWNED_PID
WITHDRAW_LOG=$STATE/x11-withdraw.log
spawn_group "$X11_PROBE" --title x11-withdraw-probe \
    --class org.example.X11Probe --instance x11-probe-withdraw \
    --geometry 340x220+760+360 --motif-decorated >"$WITHDRAW_LOG" 2>&1
WITHDRAW_PID=$SPAWNED_PID
GRACE_LOG=$STATE/x11-grace.log
spawn_group "$X11_PROBE" --title x11-grace-probe \
    --class org.example.X11Probe --instance x11-probe-grace \
    --geometry 340x220+420+420 --motif-decorated >"$GRACE_LOG" 2>&1
GRACE_PID=$SPAWNED_PID
wait_log_contains "$FLICKER_LOG" '^x11-probe ready xid=' 5 || true
wait_log_contains "$WITHDRAW_LOG" '^x11-probe ready xid=' 5 || true
wait_log_contains "$GRACE_LOG" '^x11-probe ready xid=' 5 || true
check 'the hung-helper probes map their windows' \
    "$(grep -q '^x11-probe ready xid=' "$FLICKER_LOG" &&
        grep -q '^x11-probe ready xid=' "$WITHDRAW_LOG" &&
        grep -q '^x11-probe ready xid=' "$GRACE_LOG" && echo 1 || echo 0)"
wait_field FLICKER_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-flicker-probe")' 1 || true
wait_field WITHDRAW_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-withdraw-probe")' 1 || true
wait_field GRACE_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-grace-probe")' 1 || true
FLICKER_TAG=
wait_acquired "$FLICKER_LOG" "$FLICKER_PID" x11-flicker-probe FLICKER_TAG 10
wait_field FLICKER_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-flicker-probe"), None)' \
    False || true
wait_field FLICKER_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-flicker-probe")' \
    1 || true
WITHDRAW_TAG=
wait_acquired "$WITHDRAW_LOG" "$WITHDRAW_PID" x11-withdraw-probe WITHDRAW_TAG 10
wait_field WITHDRAW_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-withdraw-probe")' \
    1 || true
GRACE_TAG=
wait_acquired "$GRACE_LOG" "$GRACE_PID" x11-grace-probe GRACE_TAG 10
wait_field GRACE_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-grace-probe")' \
    1 || true
wait_field GRACE_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-grace-probe"), None)' \
    False || true
probe_read_state "$FLICKER_LOG" "$FLICKER_PID"
FLICKER_BACKUP=$P_BACKUP
probe_read_state "$WITHDRAW_LOG" "$WITHDRAW_PID"
WITHDRAW_BACKUP=$P_BACKUP
probe_read_state "$GRACE_LOG" "$GRACE_PID"
GRACE_BACKUP=$P_BACKUP
check 'the helper acquires the probes used for the hung-helper restore checks' \
    "$([ -n "$FLICKER_BACKUP" ] && [ "$FLICKER_BACKUP" != absent ] &&
        hook_tag_allows "$FLICKER_TAG" ssd-frame:ssd &&
        [ -n "$WITHDRAW_BACKUP" ] && [ "$WITHDRAW_BACKUP" != absent ] &&
        hook_tag_allows "$WITHDRAW_TAG" ssd-frame:ssd &&
        [ -n "$GRACE_BACKUP" ] && [ "$GRACE_BACKUP" != absent ] &&
        [ "$GRACE_BACKUP" = "$ORIG_BACKUP_STATE" ] &&
        hook_tag_allows "$GRACE_TAG" ssd-frame:ssd && echo 1 || echo 0)" \
    "flicker_tag=${FLICKER_TAG:-none} flicker_backup=${FLICKER_BACKUP:-none} withdraw_tag=${WITHDRAW_TAG:-none} withdraw_backup=${WITHDRAW_BACKUP:-none} grace_tag=${GRACE_TAG:-none} grace_backup=${GRACE_BACKUP:-none}"

HUNG_HELPER=$(x11_helper_pid)
check 'the X11 helper is live before being stopped' \
    "$([ -n "$HUNG_HELPER" ] && echo 1 || echo 0)" \
    "helper=${HUNG_HELPER:-none}"
call "$HOOK.Focus" x11-shape-probe
wait_until 10 'the irregular ShapeInput is active before the hung helper stops' \
    probe_state_value_is "$SHAPE_LOG" "$SHAPE_PID" input_shape \
    '0x57544953,0x4,0x1,0x2,0x0,0x0,0xc8,0x50,0x0,0x50,0x3c,0x78' || true
SHAPE_HUNG_PROP=$(probe_state_value "$(probe_state "$SHAPE_LOG" "$SHAPE_PID")" \
    input_shape || true)
SHAPE_HUNG_REGION=$(probe_state_value "$(probe_state "$SHAPE_LOG" "$SHAPE_PID")" \
    shape_region || true)
check 'the irregular ShapeInput is active before the hung helper stops' \
    "$([ "$SHAPE_HUNG_PROP" = '0x57544953,0x4,0x1,0x2,0x0,0x0,0xc8,0x50,0x0,0x50,0x3c,0x78' ] &&
        [ "$SHAPE_HUNG_REGION" != '2:0,0,200,80;0,80,60,120' ] && echo 1 || echo 0)" \
    "input_shape=${SHAPE_HUNG_PROP:-none} shape_region=${SHAPE_HUNG_REGION:-none}"
kill -STOP "$HUNG_HELPER"
wait_until 5 'the helper stops responding (SIGSTOP)' \
    pid_state_is "$HUNG_HELPER" T || true

FLICKER_LOG_MARK=$(wc -l < "$FLICKER_LOG")
kill -USR1 "$FLICKER_PID"
wait_log_since "$FLICKER_LOG" "$FLICKER_LOG_MARK" \
    '^x11-probe hints=undecorated decorations=0$' 3 || true
check 'the hung client changes its hints to decorations=0' \
    "$(tail -n +$((FLICKER_LOG_MARK + 1)) "$FLICKER_LOG" |
        grep -q '^x11-probe hints=undecorated decorations=0$' &&
        echo 1 || echo 0)"
probe_read_state "$FLICKER_LOG" "$FLICKER_PID"
FLICKER_HUNG_MOTIF=$P_MOTIF
FLICKER_HUNG_TAG=$P_TAG
FLICKER_HUNG_BACKUP=$P_BACKUP
check 'the client hint change reaches the X server while the helper is stopped' \
    "$([ "$FLICKER_HUNG_MOTIF" = "$UNDECORATED_MOTIF_STATE" ] &&
        [ "$FLICKER_HUNG_TAG" = ssd-frame:ssd ] &&
        [ -n "$FLICKER_HUNG_BACKUP" ] && [ "$FLICKER_HUNG_BACKUP" != absent ] &&
        echo 1 || echo 0)" \
    "motif=${FLICKER_HUNG_MOTIF:-none} tag=${FLICKER_HUNG_TAG:-none} backup=${FLICKER_HUNG_BACKUP:-none}"

# With the helper frozen, two runtime toggles leave the client asking for
# decorations=1 again; Mutter restores its own frame while the stale tag still
# exists. The extension must drop the Shell Frame after its liveness grace
# window instead of stacking two titlebars.
GRACE_LOG_MARK=$(wc -l < "$GRACE_LOG")
kill -USR1 "$GRACE_PID"
wait_log_since "$GRACE_LOG" "$GRACE_LOG_MARK" \
    '^x11-probe hints=undecorated decorations=0$' 3 || true
GRACE_LOG_MARK=$(wc -l < "$GRACE_LOG")
kill -USR1 "$GRACE_PID"
wait_log_since "$GRACE_LOG" "$GRACE_LOG_MARK" \
    '^x11-probe hints=decorated decorations=1$' 3 || true
check 'the hung client toggles back to decorated hints' \
    "$(tail -n +$((GRACE_LOG_MARK + 1)) "$GRACE_LOG" |
        grep -q '^x11-probe hints=decorated decorations=1$' &&
        echo 1 || echo 0)"
wait_field GRACE_DECORATED_NOW 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-grace-probe"), None)' \
    True || true
wait_field GRACE_GRACE_FRAMES 5 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-grace-probe")' \
    0 || true
probe_read_state "$GRACE_LOG" "$GRACE_PID"
GRACE_GRACE_MOTIF=$P_MOTIF
GRACE_GRACE_TAG=$P_TAG
GRACE_GRACE_BACKUP=$P_BACKUP
GRACE_HELPER_STATE=$(awk '/^State:/{print $2}' "/proc/$HUNG_HELPER/status" 2>/dev/null || true)
check 'the stalled helper loses its Shell Frame after the grace timeout while the tag remains' \
    "$([ "$GRACE_DECORATED_NOW" = True ] && [ "$GRACE_GRACE_FRAMES" = 0 ] &&
        [ "$GRACE_GRACE_MOTIF" = "$MAIN_MOTIF_STATE" ] &&
        [ "$GRACE_GRACE_TAG" = ssd-frame:ssd ] &&
        [ -n "$GRACE_GRACE_BACKUP" ] && [ "$GRACE_GRACE_BACKUP" != absent ] &&
        [ "$GRACE_HELPER_STATE" = T ] && echo 1 || echo 0)" \
    "decorated=${GRACE_DECORATED_NOW:-none} frames=${GRACE_GRACE_FRAMES:-none} motif=${GRACE_GRACE_MOTIF:-none} tag=${GRACE_GRACE_TAG:-none} backup=${GRACE_GRACE_BACKUP:-none} helper_state=${GRACE_HELPER_STATE:-gone}"

# Resume the helper: it reconciles the queued hint change, updates its backup
# to the client-authored decorated hints and the Shell Frame returns.
kill -CONT "$HUNG_HELPER"
wait_until 10 'the resumed helper updates the grace probe backup to the client hints' \
    probe_state_value_is "$GRACE_LOG" "$GRACE_PID" backup "$MAIN_BACKUP_STATE" || true
wait_until 10 'the resumed helper re-forces the grace probe motif hints' \
    probe_state_value_is "$GRACE_LOG" "$GRACE_PID" motif "$FORCED_MOTIF_STATE" || true
wait_field GRACE_RECOVER_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-grace-probe"), None)' \
    False || true
wait_field GRACE_RECOVER_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-grace-probe")' \
    1 || true
probe_read_state "$GRACE_LOG" "$GRACE_PID"
GRACE_RECOVER_MOTIF=$P_MOTIF
GRACE_RECOVER_TAG=$P_TAG
GRACE_RECOVER_BACKUP=$P_BACKUP
check 'the resumed helper reacquires the grace-tested window and recreates its Shell Frame' \
    "$([ "$GRACE_RECOVER_MOTIF" = "$FORCED_MOTIF_STATE" ] &&
        [ "$GRACE_RECOVER_TAG" = ssd-frame:ssd ] &&
        [ "$GRACE_RECOVER_BACKUP" = "$MAIN_BACKUP_STATE" ] &&
        [ "$GRACE_RECOVER_DECORATED" = False ] &&
        [ "$GRACE_RECOVER_FRAMES" = 1 ] &&
        hook_tag_allows "$GRACE_TAG" ssd-frame:ssd && echo 1 || echo 0)" \
    "motif=${GRACE_RECOVER_MOTIF:-none} tag=${GRACE_RECOVER_TAG:-none} backup=${GRACE_RECOVER_BACKUP:-none} decorated=${GRACE_RECOVER_DECORATED:-none} frames=${GRACE_RECOVER_FRAMES:-none}"

kill -STOP "$HUNG_HELPER"
wait_until 5 'the helper is stopped again before disable' \
    pid_state_is "$HUNG_HELPER" T || true

HUNG_DISABLE_MARK=$(wc -l < "$LOG")
gnome-extensions disable "$EXT_UUID" >"$STATE/disable-hung.log" 2>&1 || true
wait_log_since "$LOG" "$HUNG_DISABLE_MARK" '\[window-tweaks\] disabled' 10 || true
# Withdraw the window after the extension released its frame actors but before
# the supervisor's force-exit grace ends and --x11-restore scans the root
# children. Unmapping a managed window while its frame/rounder is live races
# the X11 actor disposal (the client close paths avoid that by keeping windows
# open until disabled).
WITHDRAW_LOG_MARK=$(wc -l < "$WITHDRAW_LOG")
kill -HUP "$WITHDRAW_PID"
wait_log_since "$WITHDRAW_LOG" "$WITHDRAW_LOG_MARK" \
    '^x11-probe withdrawn$' 3 || true
check 'the hung-helper withdrawal probe unmaps its window' \
    "$(tail -n +$((WITHDRAW_LOG_MARK + 1)) "$WITHDRAW_LOG" |
        grep -q '^x11-probe withdrawn$' && echo 1 || echo 0)"
probe_read_state "$WITHDRAW_LOG" "$WITHDRAW_PID"
WITHDRAW_HUNG_MOTIF=$P_MOTIF
WITHDRAW_HUNG_TAG=$P_TAG
WITHDRAW_HUNG_BACKUP=$P_BACKUP
WITHDRAW_HUNG_MAPPED=$P_MAPPED
check 'the withdrawn window keeps its backup for the root scan' \
    "$([ "$WITHDRAW_HUNG_MAPPED" = 0 ] &&
        [ "$WITHDRAW_HUNG_MOTIF" = "$ORIG_FORCED_MOTIF_STATE" ] &&
        [ "$WITHDRAW_HUNG_TAG" = ssd-frame:ssd ] &&
        [ -n "$WITHDRAW_HUNG_BACKUP" ] && [ "$WITHDRAW_HUNG_BACKUP" != absent ] &&
        echo 1 || echo 0)" \
    "mapped=${WITHDRAW_HUNG_MAPPED:-none} motif=${WITHDRAW_HUNG_MOTIF:-none} tag=${WITHDRAW_HUNG_TAG:-none} backup=${WITHDRAW_HUNG_BACKUP:-none}"
wait_until 8 'the hung helper is force-exited on disable' \
    _helper_old_gone "$HUNG_HELPER" || true
wait_until 10 'restore after the hung helper preserves the client hint change' \
    probe_restored "$FLICKER_LOG" "$FLICKER_PID" "$UNDECORATED_MOTIF_STATE" || true
wait_until 10 'restore after the hung helper reaches the withdrawn window' \
    probe_restored "$WITHDRAW_LOG" "$WITHDRAW_PID" "$ORIG_MOTIF_STATE" || true
wait_until 10 'restore after the hung helper restores the grace probe to its new client hints' \
    probe_restored "$GRACE_LOG" "$GRACE_PID" "$MAIN_MOTIF_STATE" || true
wait_until 10 'restore after the hung helper restores the irregular ShapeInput region' \
    probe_state_value_is "$SHAPE_LOG" "$SHAPE_PID" shape_region \
    '2:0,0,200,80;0,80,60,120' || true
SHAPE_RESTORED_STATE=$(probe_state "$SHAPE_LOG" "$SHAPE_PID")
SHAPE_RESTORED_REGION=$(probe_state_value "$SHAPE_RESTORED_STATE" \
    shape_region || true)
SHAPE_RESTORED_PROP=$(probe_state_value "$SHAPE_RESTORED_STATE" \
    input_shape || true)
check 'restore after the hung helper restores the irregular ShapeInput region' \
    "$([ "$SHAPE_RESTORED_REGION" = '2:0,0,200,80;0,80,60,120' ] &&
        [ "$SHAPE_RESTORED_PROP" = absent ] && echo 1 || echo 0)" \
    "shape_region=${SHAPE_RESTORED_REGION:-none} input_shape=${SHAPE_RESTORED_PROP:-none}"
probe_read_state "$FLICKER_LOG" "$FLICKER_PID"
HUNG_FLICKER_MOTIF=$P_MOTIF
HUNG_FLICKER_TAG=$P_TAG
HUNG_FLICKER_BACKUP=$P_BACKUP
probe_read_state "$WITHDRAW_LOG" "$WITHDRAW_PID"
HUNG_WITHDRAW_MOTIF=$P_MOTIF
HUNG_WITHDRAW_TAG=$P_TAG
HUNG_WITHDRAW_BACKUP=$P_BACKUP
probe_read_state "$GRACE_LOG" "$GRACE_PID"
HUNG_GRACE_MOTIF=$P_MOTIF
HUNG_GRACE_TAG=$P_TAG
HUNG_GRACE_BACKUP=$P_BACKUP
check 'the hung-helper disable preserves the client-changed hints and clears tag/backup' \
    "$([ "$HUNG_FLICKER_MOTIF" = "$UNDECORATED_MOTIF_STATE" ] &&
        [ "$HUNG_FLICKER_TAG" = absent ] && [ "$HUNG_FLICKER_BACKUP" = absent ] &&
        echo 1 || echo 0)" \
    "motif=${HUNG_FLICKER_MOTIF:-none} tag=${HUNG_FLICKER_TAG:-none} backup=${HUNG_FLICKER_BACKUP:-none} expected=$UNDECORATED_MOTIF_STATE"
check 'the hung-helper disable restores the withdrawn window through the root scan' \
    "$([ "$HUNG_WITHDRAW_MOTIF" = "$ORIG_MOTIF_STATE" ] &&
        [ "$HUNG_WITHDRAW_TAG" = absent ] && [ "$HUNG_WITHDRAW_BACKUP" = absent ] &&
        echo 1 || echo 0)" \
    "motif=${HUNG_WITHDRAW_MOTIF:-none} tag=${HUNG_WITHDRAW_TAG:-none} backup=${HUNG_WITHDRAW_BACKUP:-none} expected=$ORIG_MOTIF_STATE"
check 'the hung-helper disable restores the grace probe to its new client hints' \
    "$([ "$HUNG_GRACE_MOTIF" = "$MAIN_MOTIF_STATE" ] &&
        [ "$HUNG_GRACE_TAG" = absent ] && [ "$HUNG_GRACE_BACKUP" = absent ] &&
        echo 1 || echo 0)" \
    "motif=${HUNG_GRACE_MOTIF:-none} tag=${HUNG_GRACE_TAG:-none} backup=${HUNG_GRACE_BACKUP:-none} expected=$MAIN_MOTIF_STATE"

wait_field HUNG_FLICKER_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-flicker-probe"), None)' \
    False || true
wait_field HUNG_FLICKER_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-flicker-probe")' \
    0 || true
check 'the hint-changed window has no stale Shell frame or double titlebar' \
    "$([ "$HUNG_FLICKER_DECORATED" = False ] && [ "$HUNG_FLICKER_FRAMES" = 0 ] &&
        echo 1 || echo 0)" \
    "decorated=${HUNG_FLICKER_DECORATED:-none} frames=${HUNG_FLICKER_FRAMES:-none}"

wait_field HUNG_GRACE_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-grace-probe"), None)' \
    True || true
wait_field HUNG_GRACE_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-grace-probe")' \
    0 || true
check 'the restored grace probe gets its Mutter frame back without a Shell Frame' \
    "$([ "$HUNG_GRACE_DECORATED" = True ] && [ "$HUNG_GRACE_FRAMES" = 0 ] &&
        echo 1 || echo 0)" \
    "decorated=${HUNG_GRACE_DECORATED:-none} frames=${HUNG_GRACE_FRAMES:-none}"

WITHDRAW_REMAP_MARK=$(wc -l < "$WITHDRAW_LOG")
kill -ALRM "$WITHDRAW_PID"
wait_log_since "$WITHDRAW_LOG" "$WITHDRAW_REMAP_MARK" \
    '^x11-probe remapped$' 3 || true
check 'the restored withdrawn window maps again through the probe' \
    "$(tail -n +$((WITHDRAW_REMAP_MARK + 1)) "$WITHDRAW_LOG" |
        grep -q '^x11-probe remapped$' && echo 1 || echo 0)"
wait_field HUNG_WITHDRAW_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-withdraw-probe")' \
    1 || true
wait_field HUNG_WITHDRAW_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-withdraw-probe"), None)' \
    True || true
wait_field HUNG_WITHDRAW_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-withdraw-probe")' \
    0 || true
probe_read_state "$WITHDRAW_LOG" "$WITHDRAW_PID"
check 'the restored withdrawn window gets its Mutter frame back on remap' \
    "$([ "$HUNG_WITHDRAW_WINDOWS" = 1 ] && [ "$HUNG_WITHDRAW_DECORATED" = True ] &&
        [ "$HUNG_WITHDRAW_FRAMES" = 0 ] && [ "$P_MAPPED" = 1 ] &&
        echo 1 || echo 0)" \
    "windows=${HUNG_WITHDRAW_WINDOWS:-none} decorated=${HUNG_WITHDRAW_DECORATED:-none} frames=${HUNG_WITHDRAW_FRAMES:-none} mapped=${P_MAPPED:-none}"
wait_until 5 'no helper runs after the hung-helper disable' _helper_absent || true
stop_spawned "$FLICKER_PID"
stop_spawned "$WITHDRAW_PID"
stop_spawned "$GRACE_PID"
wait_until 3 'the hung-helper probes exit' \
    pids_gone "$FLICKER_PID" "$WITHDRAW_PID" "$GRACE_PID" || true

echo "== one-shot --x11-restore edge cases =="
RESTORE_CLIENT_LOG=$STATE/x11-restore-client.log
RESTORE_FORCED_LOG=$STATE/x11-restore-forced.log
RESTORE_INVALID_LOG=$STATE/x11-restore-invalid.log
RESTORE_INVALID_FORCED_LOG=$STATE/x11-restore-invalid-forced.log
RESTORE_NO_BACKUP_LOG=$STATE/x11-restore-no-backup.log
RESTORE_WITHDRAWN_LOG=$STATE/x11-restore-withdrawn.log
spawn_group "$X11_PROBE" --title x11-restore-client \
    --class org.example.X11Probe --instance x11-restore-client \
    --geometry 300x200+40+40 --motif-raw 0x2,0x0,0x1,0x0,0x0 \
    --backup-raw "$ORIG_BACKUP_STATE" --tag ssd-frame:ssd \
    >"$RESTORE_CLIENT_LOG" 2>&1
RESTORE_CLIENT_PID=$SPAWNED_PID
spawn_group "$X11_PROBE" --title x11-restore-forced \
    --class org.example.X11Probe --instance x11-restore-forced \
    --geometry 300x200+360+40 --motif-raw "$ORIG_FORCED_MOTIF_STATE" \
    --backup-raw "$ORIG_BACKUP_STATE" --tag ssd-frame:ssd \
    >"$RESTORE_FORCED_LOG" 2>&1
RESTORE_FORCED_PID=$SPAWNED_PID
spawn_group "$X11_PROBE" --title x11-restore-invalid \
    --class org.example.X11Probe --instance x11-restore-invalid \
    --geometry 300x200+680+40 --motif-raw 0x2,0x0,0x1,0x0,0x0 \
    --backup-raw "$BACKUP_INVALID_MAGIC" --tag ssd-frame:ssd \
    >"$RESTORE_INVALID_LOG" 2>&1
RESTORE_INVALID_PID=$SPAWNED_PID
spawn_group "$X11_PROBE" --title x11-restore-invalid-forced \
    --class org.example.X11Probe --instance x11-restore-invalid-forced \
    --geometry 300x200+40+300 --motif-raw "$FORCED_MOTIF_STATE" \
    --backup-raw "$BACKUP_INVALID_SHORT" --tag ssd-frame:ssd \
    >"$RESTORE_INVALID_FORCED_LOG" 2>&1
RESTORE_INVALID_FORCED_PID=$SPAWNED_PID
spawn_group "$X11_PROBE" --title x11-restore-no-backup \
    --class org.example.X11Probe --instance x11-restore-no-backup \
    --geometry 300x200+360+300 --motif-raw 0x2,0x0,0x0,0x0,0x0 \
    --tag ssd-frame:ssd >"$RESTORE_NO_BACKUP_LOG" 2>&1
RESTORE_NO_BACKUP_PID=$SPAWNED_PID
spawn_group "$X11_PROBE" --title x11-restore-withdrawn \
    --class org.example.X11Probe --instance x11-restore-withdrawn \
    --geometry 300x200+680+300 --withdrawn --motif-raw "$ORIG_FORCED_MOTIF_STATE" \
    --backup-raw "$ORIG_BACKUP_STATE" --tag ssd-frame:ssd \
    >"$RESTORE_WITHDRAWN_LOG" 2>&1
RESTORE_WITHDRAWN_PID=$SPAWNED_PID

RESTORE_READY=1
for restore_log in "$RESTORE_CLIENT_LOG" "$RESTORE_FORCED_LOG" \
    "$RESTORE_INVALID_LOG" "$RESTORE_INVALID_FORCED_LOG" \
    "$RESTORE_NO_BACKUP_LOG" "$RESTORE_WITHDRAWN_LOG"; do
    wait_log_contains "$restore_log" '^x11-probe ready xid=' 5 || true
    if ! grep -q '^x11-probe ready xid=' "$restore_log"; then
        RESTORE_READY=0
    fi
done
check 'the one-shot restore probes create their windows' \
    "$([ "$RESTORE_READY" = 1 ] && echo 1 || echo 0)"
wait_field RESTORE_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] in ("x11-restore-client", "x11-restore-forced", "x11-restore-invalid", "x11-restore-invalid-forced", "x11-restore-no-backup"))' \
    5 || true
wait_until 5 'the one-shot restore probes settle on the X server' \
    probe_state_value_is "$RESTORE_WITHDRAWN_LOG" "$RESTORE_WITHDRAWN_PID" mapped 0 || true
RESTORE_HELPERS=$(x11_helper_pids | tr '\n' ' ')
check 'no helper runs before the one-shot restore' \
    "$([ -z "$RESTORE_HELPERS" ] && echo 1 || echo 0)" \
    "helpers=${RESTORE_HELPERS:-none}"

RESTORE_LOG=$STATE/x11-restore.log
RESTORE_RC=0
timeout 10 "$PROBE" --x11-restore >"$RESTORE_LOG" 2>&1 || RESTORE_RC=$?
check 'the one-shot --x11-restore exits successfully' \
    "$([ "$RESTORE_RC" = 0 ] && echo 1 || echo 0)" \
    "rc=$RESTORE_RC log=$(tail -n 1 "$RESTORE_LOG" 2>/dev/null)"

probe_read_state "$RESTORE_CLIENT_LOG" "$RESTORE_CLIENT_PID"
R1_CLIENT_MOTIF=$P_MOTIF
R1_CLIENT_TAG=$P_TAG
R1_CLIENT_BACKUP=$P_BACKUP
probe_read_state "$RESTORE_FORCED_LOG" "$RESTORE_FORCED_PID"
R1_FORCED_MOTIF=$P_MOTIF
R1_FORCED_TAG=$P_TAG
R1_FORCED_BACKUP=$P_BACKUP
probe_read_state "$RESTORE_INVALID_LOG" "$RESTORE_INVALID_PID"
R1_INVALID_MOTIF=$P_MOTIF
R1_INVALID_TAG=$P_TAG
R1_INVALID_BACKUP=$P_BACKUP
probe_read_state "$RESTORE_INVALID_FORCED_LOG" "$RESTORE_INVALID_FORCED_PID"
R1_INVALID_FORCED_MOTIF=$P_MOTIF
R1_INVALID_FORCED_TAG=$P_TAG
R1_INVALID_FORCED_BACKUP=$P_BACKUP
probe_read_state "$RESTORE_NO_BACKUP_LOG" "$RESTORE_NO_BACKUP_PID"
R1_NO_BACKUP_MOTIF=$P_MOTIF
R1_NO_BACKUP_TAG=$P_TAG
R1_NO_BACKUP_BACKUP=$P_BACKUP
probe_read_state "$RESTORE_WITHDRAWN_LOG" "$RESTORE_WITHDRAWN_PID"
R1_WITHDRAWN_MOTIF=$P_MOTIF
R1_WITHDRAWN_TAG=$P_TAG
R1_WITHDRAWN_BACKUP=$P_BACKUP

check 'restore preserves client hints changed while the helper was dead' \
    "$([ "$R1_CLIENT_MOTIF" = 0x2,0x0,0x1,0x0,0x0 ] &&
        [ "$R1_CLIENT_TAG" = absent ] && [ "$R1_CLIENT_BACKUP" = absent ] &&
        echo 1 || echo 0)" \
    "motif=${R1_CLIENT_MOTIF:-none} tag=${R1_CLIENT_TAG:-none} backup=${R1_CLIENT_BACKUP:-none}"
check 'restore restores an unchanged forced window from its backup' \
    "$([ "$R1_FORCED_MOTIF" = "$ORIG_MOTIF_STATE" ] &&
        [ "$R1_FORCED_TAG" = absent ] && [ "$R1_FORCED_BACKUP" = absent ] &&
        echo 1 || echo 0)" \
    "motif=${R1_FORCED_MOTIF:-none} tag=${R1_FORCED_TAG:-none} backup=${R1_FORCED_BACKUP:-none}"
check 'an invalid backup keeps unmarked client hints' \
    "$([ "$R1_INVALID_MOTIF" = 0x2,0x0,0x1,0x0,0x0 ] &&
        [ "$R1_INVALID_TAG" = absent ] && [ "$R1_INVALID_BACKUP" = absent ] &&
        echo 1 || echo 0)" \
    "motif=${R1_INVALID_MOTIF:-none} tag=${R1_INVALID_TAG:-none} backup=${R1_INVALID_BACKUP:-none}"
check 'an invalid backup with forced hints deletes the motif property' \
    "$([ "$R1_INVALID_FORCED_MOTIF" = absent ] &&
        [ "$R1_INVALID_FORCED_TAG" = absent ] &&
        [ "$R1_INVALID_FORCED_BACKUP" = absent ] && echo 1 || echo 0)" \
    "motif=${R1_INVALID_FORCED_MOTIF:-none} tag=${R1_INVALID_FORCED_TAG:-none} backup=${R1_INVALID_FORCED_BACKUP:-none}"
check 'windows without a backup are left untouched' \
    "$([ "$R1_NO_BACKUP_MOTIF" = "$UNDECORATED_MOTIF_STATE" ] &&
        [ "$R1_NO_BACKUP_TAG" = ssd-frame:ssd ] &&
        [ "$R1_NO_BACKUP_BACKUP" = absent ] && echo 1 || echo 0)" \
    "motif=${R1_NO_BACKUP_MOTIF:-none} tag=${R1_NO_BACKUP_TAG:-none} backup=${R1_NO_BACKUP_BACKUP:-none}"
check 'restore scans withdrawn root windows with a backup' \
    "$([ "$R1_WITHDRAWN_MOTIF" = "$ORIG_MOTIF_STATE" ] &&
        [ "$R1_WITHDRAWN_TAG" = absent ] && [ "$R1_WITHDRAWN_BACKUP" = absent ] &&
        echo 1 || echo 0)" \
    "motif=${R1_WITHDRAWN_MOTIF:-none} tag=${R1_WITHDRAWN_TAG:-none} backup=${R1_WITHDRAWN_BACKUP:-none}"

RESTORE_DECORATED=
wait_field RESTORE_DECORATED 10 \
    'sum(1 for w in d["windows"] if w["title"] in ("x11-restore-client", "x11-restore-forced", "x11-restore-invalid", "x11-restore-invalid-forced") and w.get("decorated") == True)' \
    4 || true
RESTORE_UNDECORATED=
wait_field RESTORE_UNDECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-restore-no-backup"), None)' \
    False || true
RESTORE_FRAMES=$(field 'sum(1 for f in d.get("frames", []) if f.get("title") in ("x11-restore-client", "x11-restore-forced", "x11-restore-invalid", "x11-restore-invalid-forced", "x11-restore-no-backup", "x11-restore-withdrawn"))')
check 'the restored windows match their client decoration intent under Mutter' \
    "$([ "$RESTORE_DECORATED" = 4 ] && [ "$RESTORE_UNDECORATED" = False ] &&
        [ "$RESTORE_FRAMES" = 0 ] && echo 1 || echo 0)" \
    "decorated=${RESTORE_DECORATED:-none} undecorated=${RESTORE_UNDECORATED:-none} frames=${RESTORE_FRAMES:-none}"

RESTORE_SECOND_LOG=$STATE/x11-restore-second.log
RESTORE_SECOND_RC=0
timeout 10 "$PROBE" --x11-restore --exit-with-parent \
    >"$RESTORE_SECOND_LOG" 2>&1 || RESTORE_SECOND_RC=$?
check 'the one-shot restore is idempotent and accepts --exit-with-parent' \
    "$([ "$RESTORE_SECOND_RC" = 0 ] && echo 1 || echo 0)" \
    "rc=$RESTORE_SECOND_RC log=$(tail -n 1 "$RESTORE_SECOND_LOG" 2>/dev/null)"
probe_read_state "$RESTORE_CLIENT_LOG" "$RESTORE_CLIENT_PID"
R2_CLIENT_OK=$([ "$P_MOTIF" = "$R1_CLIENT_MOTIF" ] &&
    [ "$P_TAG" = absent ] && [ "$P_BACKUP" = absent ] && echo 1 || echo 0)
probe_read_state "$RESTORE_FORCED_LOG" "$RESTORE_FORCED_PID"
R2_FORCED_OK=$([ "$P_MOTIF" = "$R1_FORCED_MOTIF" ] &&
    [ "$P_TAG" = absent ] && [ "$P_BACKUP" = absent ] && echo 1 || echo 0)
probe_read_state "$RESTORE_INVALID_LOG" "$RESTORE_INVALID_PID"
R2_INVALID_OK=$([ "$P_MOTIF" = "$R1_INVALID_MOTIF" ] &&
    [ "$P_TAG" = absent ] && [ "$P_BACKUP" = absent ] && echo 1 || echo 0)
probe_read_state "$RESTORE_INVALID_FORCED_LOG" "$RESTORE_INVALID_FORCED_PID"
R2_INVALID_FORCED_OK=$([ "$P_MOTIF" = "$R1_INVALID_FORCED_MOTIF" ] &&
    [ "$P_TAG" = absent ] && [ "$P_BACKUP" = absent ] && echo 1 || echo 0)
probe_read_state "$RESTORE_NO_BACKUP_LOG" "$RESTORE_NO_BACKUP_PID"
R2_NO_BACKUP_OK=$([ "$P_MOTIF" = "$R1_NO_BACKUP_MOTIF" ] &&
    [ "$P_TAG" = ssd-frame:ssd ] && [ "$P_BACKUP" = absent ] && echo 1 || echo 0)
probe_read_state "$RESTORE_WITHDRAWN_LOG" "$RESTORE_WITHDRAWN_PID"
R2_WITHDRAWN_OK=$([ "$P_MOTIF" = "$R1_WITHDRAWN_MOTIF" ] &&
    [ "$P_TAG" = absent ] && [ "$P_BACKUP" = absent ] && echo 1 || echo 0)
check 'a second restore leaves every window at the same state' \
    "$([ "$R2_CLIENT_OK" = 1 ] && [ "$R2_FORCED_OK" = 1 ] &&
        [ "$R2_INVALID_OK" = 1 ] && [ "$R2_INVALID_FORCED_OK" = 1 ] &&
        [ "$R2_NO_BACKUP_OK" = 1 ] && [ "$R2_WITHDRAWN_OK" = 1 ] &&
        echo 1 || echo 0)" \
    "client=${R2_CLIENT_OK:-0} forced=${R2_FORCED_OK:-0} invalid=${R2_INVALID_OK:-0} invalid_forced=${R2_INVALID_FORCED_OK:-0} no_backup=${R2_NO_BACKUP_OK:-0} withdrawn=${R2_WITHDRAWN_OK:-0}"

RESTORE_WITHDRAW_REMAP_MARK=$(wc -l < "$RESTORE_WITHDRAWN_LOG")
kill -ALRM "$RESTORE_WITHDRAWN_PID"
wait_log_since "$RESTORE_WITHDRAWN_LOG" "$RESTORE_WITHDRAW_REMAP_MARK" \
    '^x11-probe remapped$' 3 || true
wait_field RESTORE_WITHDRAWN_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-restore-withdrawn")' \
    1 || true
wait_field RESTORE_WITHDRAWN_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-restore-withdrawn"), None)' \
    True || true
wait_field RESTORE_WITHDRAWN_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-restore-withdrawn")' \
    0 || true
probe_read_state "$RESTORE_WITHDRAWN_LOG" "$RESTORE_WITHDRAWN_PID"
check 'the restored withdrawn window gets its Mutter frame back on remap' \
    "$([ "$RESTORE_WITHDRAWN_WINDOWS" = 1 ] &&
        [ "$RESTORE_WITHDRAWN_DECORATED" = True ] &&
        [ "$RESTORE_WITHDRAWN_FRAMES" = 0 ] && [ "$P_MAPPED" = 1 ] &&
        echo 1 || echo 0)" \
    "windows=${RESTORE_WITHDRAWN_WINDOWS:-none} decorated=${RESTORE_WITHDRAWN_DECORATED:-none} frames=${RESTORE_WITHDRAWN_FRAMES:-none} mapped=${P_MAPPED:-none}"

stop_spawned "$RESTORE_CLIENT_PID"
stop_spawned "$RESTORE_FORCED_PID"
stop_spawned "$RESTORE_INVALID_PID"
stop_spawned "$RESTORE_INVALID_FORCED_PID"
stop_spawned "$RESTORE_NO_BACKUP_PID"
stop_spawned "$RESTORE_WITHDRAWN_PID"
wait_until 3 'the one-shot restore probes exit' \
    pids_gone "$RESTORE_CLIENT_PID" "$RESTORE_FORCED_PID" \
    "$RESTORE_INVALID_PID" "$RESTORE_INVALID_FORCED_PID" \
    "$RESTORE_NO_BACKUP_PID" "$RESTORE_WITHDRAWN_PID" || true

echo "== helper death with client hint change =="
enable_extension
wait_until 10 'the supervisor starts a helper for the helper-death recovery' \
    _helper_replaced "$HUNG_HELPER" || true
DEATH_LOG=$STATE/x11-death.log
spawn_group "$X11_PROBE" --title x11-death-probe \
    --class org.example.X11Probe --instance x11-probe-death \
    --geometry 360x220+560+240 --motif-decorated >"$DEATH_LOG" 2>&1
DEATH_PID=$SPAWNED_PID
wait_log_contains "$DEATH_LOG" '^x11-probe ready xid=' 5 || true
check 'the helper-death probe maps its window' \
    "$(grep -q '^x11-probe ready xid=' "$DEATH_LOG" && echo 1 || echo 0)"
wait_field DEATH_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-death-probe")' 1 || true
DEATH_TAG=
wait_acquired "$DEATH_LOG" "$DEATH_PID" x11-death-probe DEATH_TAG 10
wait_field DEATH_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-death-probe")' \
    1 || true
wait_field DEATH_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-death-probe"), None)' \
    False || true
probe_read_state "$DEATH_LOG" "$DEATH_PID"
DEATH_INITIAL_BACKUP=$P_BACKUP
check 'the helper backs up the probe before its death' \
    "$([ "$DEATH_INITIAL_BACKUP" = "$ORIG_BACKUP_STATE" ] &&
        hook_tag_allows "$DEATH_TAG" ssd-frame:ssd && echo 1 || echo 0)" \
    "backup=${DEATH_INITIAL_BACKUP:-none} tag=${DEATH_TAG:-none}"

DEATH_HELPER=$(x11_helper_pid)
check 'the X11 helper is live before the helper-death test' \
    "$([ -n "$DEATH_HELPER" ] && echo 1 || echo 0)" \
    "helper=${DEATH_HELPER:-none}"
# Crash once first so the restart backoff doubles to 2s; the following death
# then leaves a deterministic window to observe the liveness drop before the
# replacement helper reacquires the window.
kill -KILL "$DEATH_HELPER"
wait_until 5 'the first helper exits before the hint-change test' \
    _helper_old_gone "$DEATH_HELPER" || true
wait_until 10 'the supervisor restarts the helper once before the hint change' \
    _helper_replaced "$DEATH_HELPER" || true
DEATH_HELPER=$(x11_helper_pid)
wait_acquired "$DEATH_LOG" "$DEATH_PID" x11-death-probe DEATH_TAG 10
kill -KILL "$DEATH_HELPER"
wait_until 5 'the helper exits before the client hint change' \
    _helper_old_gone "$DEATH_HELPER" || true
# Let the supervisor's wait_async callback clear its live helper reference.
sleep 0.2

DEATH_LOG_MARK=$(wc -l < "$DEATH_LOG")
kill -USR1 "$DEATH_PID"
wait_log_since "$DEATH_LOG" "$DEATH_LOG_MARK" \
    '^x11-probe hints=undecorated decorations=0$' 3 || true
DEATH_LOG_MARK=$(wc -l < "$DEATH_LOG")
kill -USR1 "$DEATH_PID"
wait_log_since "$DEATH_LOG" "$DEATH_LOG_MARK" \
    '^x11-probe hints=decorated decorations=1$' 3 || true
check 'the client changes its hints while the helper is dead' \
    "$(tail -n +$((DEATH_LOG_MARK + 1)) "$DEATH_LOG" |
        grep -q '^x11-probe hints=decorated decorations=1$' &&
        echo 1 || echo 0)"

DEATH_DEAD_DECORATED=
wait_field DEATH_DEAD_DECORATED 1.0 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-death-probe"), None)' \
    True || true
DEATH_DEAD_FRAMES=
wait_field DEATH_DEAD_FRAMES 1.0 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-death-probe")' \
    0 || true
check 'the dead helper drops the Shell frame without a double titlebar' \
    "$([ "$DEATH_DEAD_DECORATED" = True ] && [ "$DEATH_DEAD_FRAMES" = 0 ] &&
        echo 1 || echo 0)" \
    "decorated=${DEATH_DEAD_DECORATED:-none} frames=${DEATH_DEAD_FRAMES:-none}"

wait_until 10 'the supervisor restarts the helper after the death test' \
    _helper_replaced "$DEATH_HELPER" || true
DEATH_NEW_HELPER=$(x11_helper_pid)
DEATH_RECOVER_TAG=
wait_acquired "$DEATH_LOG" "$DEATH_PID" x11-death-probe DEATH_RECOVER_TAG 10
wait_field DEATH_RECOVER_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-death-probe"), None)' \
    False || true
wait_field DEATH_RECOVER_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-death-probe")' \
    1 || true
probe_read_state "$DEATH_LOG" "$DEATH_PID"
check 'the restarted helper reacquires the window with the client-changed hints as its new backup' \
    "$([ -n "$DEATH_NEW_HELPER" ] && [ "$DEATH_NEW_HELPER" != "$DEATH_HELPER" ] &&
        [ "$P_MOTIF" = "$FORCED_MOTIF_STATE" ] &&
        [ "$P_TAG" = ssd-frame:ssd ] &&
        [ "$P_BACKUP" = "$MAIN_BACKUP_STATE" ] &&
        [ "$P_BACKUP" != "$ORIG_BACKUP_STATE" ] &&
        [ "$DEATH_RECOVER_DECORATED" = False ] &&
        [ "$DEATH_RECOVER_FRAMES" = 1 ] &&
        hook_tag_allows "$DEATH_RECOVER_TAG" ssd-frame:ssd &&
        echo 1 || echo 0)" \
    "helper=${DEATH_NEW_HELPER:-none} old=${DEATH_HELPER:-none} motif=${P_MOTIF:-none} tag=${P_TAG:-none} backup=${P_BACKUP:-none} decorated=${DEATH_RECOVER_DECORATED:-none} frames=${DEATH_RECOVER_FRAMES:-none}"

disable_extension
wait_until 5 'the helper exits on the helper-death disable' \
    _helper_old_gone "$DEATH_NEW_HELPER" || true
wait_until 10 'the helper-death disable restores the client-changed hints' \
    probe_restored "$DEATH_LOG" "$DEATH_PID" "$MAIN_MOTIF_STATE" || true
wait_field DEATH_RESTORED_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-death-probe"), None)' \
    True || true
wait_field DEATH_RESTORED_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-death-probe")' \
    0 || true
probe_read_state "$DEATH_LOG" "$DEATH_PID"
check 'the helper-death disable restores the new hints with no stale Shell frame' \
    "$([ "$P_MOTIF" = "$MAIN_MOTIF_STATE" ] && [ "$P_TAG" = absent ] &&
        [ "$P_BACKUP" = absent ] &&
        [ "$DEATH_RESTORED_DECORATED" = True ] &&
        [ "$DEATH_RESTORED_FRAMES" = 0 ] && echo 1 || echo 0)" \
    "motif=${P_MOTIF:-none} tag=${P_TAG:-none} backup=${P_BACKUP:-none} decorated=${DEATH_RESTORED_DECORATED:-none} frames=${DEATH_RESTORED_FRAMES:-none}"
wait_until 5 'no helper runs after the helper-death disable' _helper_absent || true
stop_spawned "$DEATH_PID"
wait_until 3 'the helper-death probe exits' pids_gone "$DEATH_PID" || true

echo "== restore failure retry blocks helper startup =="
wait_until 5 'no helper runs before the restore retry test' _helper_absent || true
enable_extension
wait_until 10 'the supervisor starts a helper for the restore retry test' \
    _helper_replaced "$DEATH_NEW_HELPER" || true
RETRY_HELPER=$(x11_helper_pid)
check 'the X11 helper is live before the restore retry test' \
    "$([ -n "$RETRY_HELPER" ] && echo 1 || echo 0)" \
    "helper=${RETRY_HELPER:-none}"
wait_acquired "$ABSENT_LOG" "$ABSENT_PID" x11-absent-probe ABSENT_TAG 10
wait_field RETRY_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-absent-probe")' 1 || true

: > "$WRAPPER_LOG"
rm -f "$WRAPPER_FAIL_FLAG" "$WRAPPER_FAIL_FLAG.used" \
    "$WRAPPER_GATE_FLAG" "$WRAPPER_FAILED_COUNT"
: > "$WRAPPER_FAIL_FLAG"
: > "$WRAPPER_GATE_FLAG"
RETRY_DISABLE_MARK=$(wc -l < "$LOG")
gnome-extensions disable "$EXT_UUID" >"$STATE/disable-restore-retry.log" 2>&1 || true
wait_log_since "$LOG" "$RETRY_DISABLE_MARK" '\[window-tweaks\] disabled' 10 || true
wait_until 5 'the restore wrapper records the failed restore' \
    grep -q '^restore-fail 1$' "$WRAPPER_LOG" || true
wait_until 5 'the helper exits before the restore retry' \
    _helper_old_gone "$RETRY_HELPER" || true
RETRY_FAILED=$(cat "$WRAPPER_FAILED_COUNT" 2>/dev/null || echo 0)
RETRY_HELPERS_PENDING=$(x11_helper_pids | tr '\n' ' ')
check 'a failed restore leaves no helper running while the retry is pending' \
    "$([ "$RETRY_FAILED" = 1 ] && [ -e "$WRAPPER_FAIL_FLAG.used" ] &&
        [ -z "$RETRY_HELPERS_PENDING" ] && echo 1 || echo 0)" \
    "failed=${RETRY_FAILED:-none} helpers=${RETRY_HELPERS_PENDING:-none}"

RETRY_PASS_BEFORE=$(grep -c '^restore-pass-start$' "$WRAPPER_LOG" || true)
RETRY_DELEGATE_BEFORE=$(grep -c '^restore-delegate$' "$WRAPPER_LOG" || true)
RETRY_ENABLE_MARK=$(wc -l < "$LOG")
gnome-extensions enable "$EXT_UUID" >/dev/null 2>&1 || true
wait_log_since "$LOG" "$RETRY_ENABLE_MARK" '\[window-tweaks\] enabled' 10 || true
RETRY_HELPERS_ENABLED=$(x11_helper_pids | tr '\n' ' ')
wait_until 5 'the pending restore retry starts' \
    grep -q '^restore-pass-start$' "$WRAPPER_LOG" || true
RETRY_PASS_COUNT=$(grep -c '^restore-pass-start$' "$WRAPPER_LOG" || true)
RETRY_HELPERS_DURING=$(x11_helper_pids | tr '\n' ' ')
check 're-enabling does not start a helper while the restore retry is pending' \
    "$([ "$RETRY_PASS_BEFORE" = 0 ] && [ "$RETRY_DELEGATE_BEFORE" = 0 ] &&
        [ "$RETRY_PASS_COUNT" = 1 ] && [ -z "$RETRY_HELPERS_ENABLED" ] &&
        [ -z "$RETRY_HELPERS_DURING" ] && echo 1 || echo 0)" \
    "pass_before=${RETRY_PASS_BEFORE:-none} pass_count=${RETRY_PASS_COUNT:-none} delegate_before=${RETRY_DELEGATE_BEFORE:-none} helpers_enabled=${RETRY_HELPERS_ENABLED:-none} helpers_during=${RETRY_HELPERS_DURING:-none}"

# Release the gated restore only after asserting helper startup stayed blocked
# while the retry was in flight.
rm -f "$WRAPPER_GATE_FLAG"
wait_until 10 'the gated restore retry delegates to the real proxy' \
    grep -q '^restore-delegate$' "$WRAPPER_LOG" || true

wait_until 10 'the supervisor starts the helper after the restore retry succeeds' \
    _helper_replaced "$RETRY_HELPER" || true
RETRY_NEW_HELPER=$(x11_helper_pid)
RETRY_TAG=
wait_acquired "$ABSENT_LOG" "$ABSENT_PID" x11-absent-probe RETRY_TAG 10
wait_field RETRY_DECORATED 10 \
    'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-absent-probe"), None)' \
    False || true
wait_field RETRY_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-absent-probe")' \
    1 || true
probe_read_state "$ABSENT_LOG" "$ABSENT_PID"
RETRY_TAG_PROP=$P_TAG
RETRY_BACKUP=$P_BACKUP
RETRY_MOTIF=$P_MOTIF
RETRY_DELEGATES=$(grep -c '^restore-delegate$' "$WRAPPER_LOG" || true)
check 'the restore retry succeeds and the helper reacquires the X11 window' \
    "$([ -n "$RETRY_NEW_HELPER" ] && [ "$RETRY_NEW_HELPER" != "$RETRY_HELPER" ] &&
        [ "$RETRY_TAG_PROP" = ssd-frame:ssd ] &&
        hook_tag_allows "$RETRY_TAG" ssd-frame:ssd &&
        [ -n "$RETRY_BACKUP" ] && [ "$RETRY_BACKUP" != absent ] &&
        [ "$RETRY_MOTIF" = "$FORCED_MOTIF_STATE" ] &&
        [ "$RETRY_DECORATED" = False ] && [ "$RETRY_FRAMES" = 1 ] &&
        [ "$RETRY_DELEGATES" = 1 ] && echo 1 || echo 0)" \
    "helper=${RETRY_NEW_HELPER:-none} old=${RETRY_HELPER:-none} delegates=${RETRY_DELEGATES:-none} tag=${RETRY_TAG_PROP:-none} backup=${RETRY_BACKUP:-none} motif=${RETRY_MOTIF:-none} decorated=${RETRY_DECORATED:-none} frames=${RETRY_FRAMES:-none}"

rm -f "$WRAPPER_GATE_FLAG" "$WRAPPER_FAIL_FLAG" "$WRAPPER_FAIL_FLAG.used"
RETRY_FINAL_DISABLE_MARK=$(wc -l < "$LOG")
gnome-extensions disable "$EXT_UUID" >/dev/null 2>&1 || true
wait_log_since "$LOG" "$RETRY_FINAL_DISABLE_MARK" '\[window-tweaks\] disabled' 10 || true
wait_until 5 'the retry-test helper exits on cleanup' \
    _helper_old_gone "$RETRY_NEW_HELPER" || true
wait_until 10 'the retry-test cleanup restores the X11 probe' \
    probe_restored "$ABSENT_LOG" "$ABSENT_PID" absent || true
wait_until 5 'no helper runs after the restore retry cleanup' _helper_absent || true

echo "== same-PID XID isolation =="
# Re-enable the extension for this final integration case; cleanup disables it
# again before closing the probe so the existing extension-disabled teardown
# section still starts from the same state.
enable_extension
wait_until 10 'the supervisor starts a helper for the same-PID test' \
    _helper_replaced "" || true
SIBLING_LOG=$STATE/x11-sibling.log
spawn_group "$X11_PROBE" --title x11-sibling-probe \
    --class org.example.X11SiblingProbe --instance x11-probe-sibling \
    --geometry 280x180+520+240 --decorated \
    --second-window --second-title x11-sibling-second \
    --second-class org.example.X11SecondProbe \
    --second-instance x11-probe-second \
    --second-geometry 200x140+840+260 \
    --retitle x11-sibling-renamed --reclass org.example.X11SiblingRenamed \
    >"$SIBLING_LOG" 2>&1
SIBLING_PID=$SPAWNED_PID
wait_log_contains "$SIBLING_LOG" '^x11-probe ready xid=' 5 || true
wait_log_contains "$SIBLING_LOG" '^x11-probe second xid=' 5 || true
SIBLING_XID=$(sed -n 's/^x11-probe ready xid=\(0x[0-9a-f]*\)$/\1/p' \
    "$SIBLING_LOG" | head -n 1)
SIBLING_SECOND_XID=$(sed -n \
    's/^x11-probe second xid=\(0x[0-9a-f]*\)$/\1/p' \
    "$SIBLING_LOG" | head -n 1)
SIBLING_XID_DEC=0
if [ -n "$SIBLING_XID" ]; then
    SIBLING_XID_DEC=$((SIBLING_XID))
fi
SIBLING_SECOND_XID_DEC=0
if [ -n "$SIBLING_SECOND_XID" ]; then
    SIBLING_SECOND_XID_DEC=$((SIBLING_SECOND_XID))
fi
check 'the same-PID probe maps two distinct X11 XIDs' \
    "$([ "$SIBLING_XID_DEC" -gt 0 ] && [ "$SIBLING_SECOND_XID_DEC" -gt 0 ] &&
        [ "$SIBLING_XID_DEC" != "$SIBLING_SECOND_XID_DEC" ] &&
        echo 1 || echo 0)" \
    "first=${SIBLING_XID:-none} second=${SIBLING_SECOND_XID:-none}"

wait_field SIBLING_WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] in ("x11-sibling-probe", "x11-sibling-second"))' \
    2 || true
SIBLING_MAIN_PID=$(field 'next((w.get("pid") for w in d["windows"] if w["title"] == "x11-sibling-probe"), 0)')
SIBLING_SECOND_PID=$(field 'next((w.get("pid") for w in d["windows"] if w["title"] == "x11-sibling-second"), 0)')
SIBLING_MAIN_XWINDOW=$(field 'next((w.get("xwindow") for w in d["windows"] if w["title"] == "x11-sibling-probe"), 0)')
SIBLING_SECOND_XWINDOW=$(field 'next((w.get("xwindow") for w in d["windows"] if w["title"] == "x11-sibling-second"), 0)')
check 'the same-PID windows share their client PID and expose distinct XIDs' \
    "$([ "$SIBLING_MAIN_PID" = "$SIBLING_PID" ] &&
        [ "$SIBLING_SECOND_PID" = "$SIBLING_PID" ] &&
        [ "$SIBLING_MAIN_XWINDOW" = "$SIBLING_XID_DEC" ] &&
        [ "$SIBLING_SECOND_XWINDOW" = "$SIBLING_SECOND_XID_DEC" ] &&
        echo 1 || echo 0)" \
    "pid=${SIBLING_MAIN_PID:-none}/${SIBLING_SECOND_PID:-none} probe=${SIBLING_PID:-none} xid=${SIBLING_MAIN_XWINDOW:-none}/${SIBLING_SECOND_XWINDOW:-none} expected=${SIBLING_XID_DEC:-none}/${SIBLING_SECOND_XID_DEC:-none}"

wait_until 10 'the helper tags the same-PID probe windows' \
    probe_state_value_is "$SIBLING_LOG" "$SIBLING_PID" tag ssd-frame:ssd || true
SIBLING_TAG_MAIN=
wait_for_hook_tag SIBLING_TAG_MAIN 10 x11-sibling-probe ssd-frame:ssd || true
SIBLING_TAG_SECOND=
wait_for_hook_tag SIBLING_TAG_SECOND 10 x11-sibling-second ssd-frame:ssd || true
wait_field SIBLING_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") in ("x11-sibling-probe", "x11-sibling-second"))' \
    2 || true
SIBLING_MAIN_FRAME_XWINDOW=$(field 'next((f.get("xwindow") for f in d.get("frames", []) if f.get("title") == "x11-sibling-probe"), 0)')
SIBLING_SECOND_FRAME_XWINDOW=$(field 'next((f.get("xwindow") for f in d.get("frames", []) if f.get("title") == "x11-sibling-second"), 0)')
SIBLING_MAIN_FRAME_ID_OLD=$(field 'next((f.get("frame_id") for f in d.get("frames", []) if f.get("title") == "x11-sibling-probe"), 0)')
SIBLING_SECOND_FRAME_ID_OLD=$(field 'next((f.get("frame_id") for f in d.get("frames", []) if f.get("title") == "x11-sibling-second"), 0)')
SIBLING_MAIN_RECT_OLD=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "x11-sibling-probe")')
SIBLING_SECOND_RECT_OLD=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "x11-sibling-second")')
SIBLING_SECOND_FRAME_RECT_OLD=$(field 'next("%d %d %d %d" % (f.get("x", 0), f.get("y", 0), f.get("width", 0), f.get("height", 0)) for f in d.get("frames", []) if f.get("title") == "x11-sibling-second")')
SIBLING_MAIN_CLASS_OLD=$(field 'next((w.get("wm_class") for w in d["windows"] if w["title"] == "x11-sibling-probe"), "")')
SIBLING_SECOND_CLASS_OLD=$(field 'next((w.get("wm_class") for w in d["windows"] if w["title"] == "x11-sibling-second"), "")')
SIBLING_SECOND_INSTANCE_OLD=$(field 'next((w.get("wm_class_instance") for w in d["windows"] if w["title"] == "x11-sibling-second"), "")')
check 'the same-PID probe windows expose their initial WM_CLASS values' \
    "$([ "$SIBLING_MAIN_CLASS_OLD" = org.example.X11SiblingProbe ] &&
        [ "$SIBLING_SECOND_CLASS_OLD" = org.example.X11SecondProbe ] &&
        echo 1 || echo 0)" \
    "main=${SIBLING_MAIN_CLASS_OLD:-none} second=${SIBLING_SECOND_CLASS_OLD:-none}"
check 'both same-PID X11 windows receive tags and Shell Frames by XID' \
    "$(hook_tag_allows "$SIBLING_TAG_MAIN" ssd-frame:ssd &&
        hook_tag_allows "$SIBLING_TAG_SECOND" ssd-frame:ssd &&
        [ "$SIBLING_MAIN_FRAME_XWINDOW" = "$SIBLING_XID_DEC" ] &&
        [ "$SIBLING_SECOND_FRAME_XWINDOW" = "$SIBLING_SECOND_XID_DEC" ] &&
        [ "$SIBLING_MAIN_FRAME_ID_OLD" != 0 ] &&
        [ "$SIBLING_SECOND_FRAME_ID_OLD" != 0 ] &&
        echo 1 || echo 0)" \
    "tag=${SIBLING_TAG_MAIN:-none}/${SIBLING_TAG_SECOND:-none} frame_xwindow=${SIBLING_MAIN_FRAME_XWINDOW:-none}/${SIBLING_SECOND_FRAME_XWINDOW:-none} frame_id=${SIBLING_MAIN_FRAME_ID_OLD:-none}/${SIBLING_SECOND_FRAME_ID_OLD:-none}"

call "$HOOK.StartFrameIdentityProbe"
SIBLING_LOG_MARK=$(wc -l < "$SIBLING_LOG")
kill -URG "$SIBLING_PID"
wait_log_since "$SIBLING_LOG" "$SIBLING_LOG_MARK" \
    '^x11-probe renamed title=x11-sibling-renamed class=org.example.X11SiblingRenamed$' \
    3 || true
check 'one same-PID X11 window renames its title and WM_CLASS' \
    "$(tail -n +$((SIBLING_LOG_MARK + 1)) "$SIBLING_LOG" |
        grep -q '^x11-probe renamed title=x11-sibling-renamed class=org.example.X11SiblingRenamed$' &&
        echo 1 || echo 0)"
wait_field SIBLING_WINDOWS_NEW 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-sibling-renamed")' 1 || true
wait_field SIBLING_WINDOWS_OLD 10 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-sibling-probe")' 0 || true
SIBLING_MAIN_CLASS_NEW=
wait_field SIBLING_MAIN_CLASS_NEW 10 \
    'next((w.get("wm_class") for w in d["windows"] if w["title"] == "x11-sibling-renamed"), "")' \
    org.example.X11SiblingRenamed || true
SIBLING_SECOND_CLASS_NEW=$(field 'next((w.get("wm_class") for w in d["windows"] if w["title"] == "x11-sibling-second"), "")')
SIBLING_SECOND_INSTANCE_NEW=$(field 'next((w.get("wm_class_instance") for w in d["windows"] if w["title"] == "x11-sibling-second"), "")')
wait_until 10 'the helper tag property stays ssd for the renamed sibling' \
    probe_state_value_is "$SIBLING_LOG" "$SIBLING_PID" tag ssd-frame:ssd || true
SIBLING_TAG_MAIN_AFTER=
wait_for_hook_tag SIBLING_TAG_MAIN_AFTER 10 x11-sibling-renamed ssd-frame:ssd || true
SIBLING_TAG_SECOND_AFTER=
wait_for_hook_tag SIBLING_TAG_SECOND_AFTER 10 x11-sibling-second ssd-frame:ssd || true
wait_field SIBLING_MAIN_FRAMES_NEW 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-sibling-renamed")' \
    1 || true
wait_field SIBLING_MAIN_FRAMES_OLD 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-sibling-probe")' \
    0 || true
wait_field SIBLING_SECOND_FRAMES_AFTER 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "x11-sibling-second")' \
    1 || true
SIBLING_MAIN_FRAME_ID_NEW=$(field 'next((f.get("frame_id") for f in d.get("frames", []) if f.get("title") == "x11-sibling-renamed"), 0)')
SIBLING_SECOND_FRAME_ID_NEW=$(field 'next((f.get("frame_id") for f in d.get("frames", []) if f.get("title") == "x11-sibling-second"), 0)')
SIBLING_MAIN_XWINDOW_NEW=$(field 'next((w.get("xwindow") for w in d["windows"] if w["title"] == "x11-sibling-renamed"), 0)')
SIBLING_SECOND_XWINDOW_NEW=$(field 'next((w.get("xwindow") for w in d["windows"] if w["title"] == "x11-sibling-second"), 0)')
SIBLING_MAIN_RECT_NEW=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "x11-sibling-renamed")')
SIBLING_SECOND_RECT_NEW=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "x11-sibling-second")')
SIBLING_SECOND_FRAME_RECT_NEW=$(field 'next("%d %d %d %d" % (f.get("x", 0), f.get("y", 0), f.get("width", 0), f.get("height", 0)) for f in d.get("frames", []) if f.get("title") == "x11-sibling-second")')
SIBLING_SECOND_DECORATED=$(field 'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-sibling-second"), None)')
SIBLING_MAIN_DECORATED=$(field 'next((w.get("decorated") for w in d["windows"] if w["title"] == "x11-sibling-renamed"), None)')
probe_read_state "$SIBLING_LOG" "$SIBLING_PID"
SIBLING_TAG_PROP=$P_TAG
check 'renaming one same-PID window keeps its tag and leaves its sibling unchanged' \
    "$([ "$SIBLING_TAG_PROP" = ssd-frame:ssd ] &&
        hook_tag_allows "$SIBLING_TAG_MAIN_AFTER" ssd-frame:ssd &&
        hook_tag_allows "$SIBLING_TAG_SECOND_AFTER" ssd-frame:ssd &&
        [ "$SIBLING_WINDOWS_NEW" = 1 ] && [ "$SIBLING_WINDOWS_OLD" = 0 ] &&
        [ "$SIBLING_MAIN_CLASS_NEW" = org.example.X11SiblingRenamed ] &&
        [ "$SIBLING_SECOND_CLASS_NEW" = "$SIBLING_SECOND_CLASS_OLD" ] &&
        [ "$SIBLING_SECOND_INSTANCE_NEW" = "$SIBLING_SECOND_INSTANCE_OLD" ] &&
        [ "$SIBLING_MAIN_FRAMES_NEW" = 1 ] &&
        [ "$SIBLING_MAIN_FRAMES_OLD" = 0 ] &&
        [ "$SIBLING_SECOND_FRAMES_AFTER" = 1 ] &&
        [ "$SIBLING_MAIN_DECORATED" = False ] &&
        [ "$SIBLING_SECOND_DECORATED" = False ] &&
        [ "$SIBLING_MAIN_XWINDOW_NEW" = "$SIBLING_XID_DEC" ] &&
        [ "$SIBLING_SECOND_XWINDOW_NEW" = "$SIBLING_SECOND_XID_DEC" ] &&
        [ "$SIBLING_MAIN_XWINDOW_NEW" = "$SIBLING_MAIN_XWINDOW" ] &&
        [ "$SIBLING_SECOND_XWINDOW_NEW" = "$SIBLING_SECOND_XWINDOW" ] &&
        [ "$SIBLING_MAIN_RECT_NEW" = "$SIBLING_MAIN_RECT_OLD" ] &&
        [ "$SIBLING_SECOND_RECT_NEW" = "$SIBLING_SECOND_RECT_OLD" ] &&
        [ "$SIBLING_SECOND_FRAME_RECT_NEW" = "$SIBLING_SECOND_FRAME_RECT_OLD" ] &&
        echo 1 || echo 0)" \
    "tag=${SIBLING_TAG_PROP:-none} hook_tag=${SIBLING_TAG_MAIN_AFTER:-none}/${SIBLING_TAG_SECOND_AFTER:-none} windows=${SIBLING_WINDOWS_OLD:-none}/${SIBLING_WINDOWS_NEW:-none} class=${SIBLING_MAIN_CLASS_OLD:-none}->${SIBLING_MAIN_CLASS_NEW:-none} sibling=${SIBLING_SECOND_CLASS_OLD:-none}->${SIBLING_SECOND_CLASS_NEW:-none}/${SIBLING_SECOND_INSTANCE_OLD:-none}->${SIBLING_SECOND_INSTANCE_NEW:-none} frames=${SIBLING_MAIN_FRAMES_NEW:-none}/${SIBLING_SECOND_FRAMES_AFTER:-none} xid=${SIBLING_MAIN_XWINDOW_NEW:-none}/${SIBLING_SECOND_XWINDOW_NEW:-none} rect=${SIBLING_MAIN_RECT_OLD:-none}->${SIBLING_MAIN_RECT_NEW:-none} sibling=${SIBLING_SECOND_RECT_OLD:-none}->${SIBLING_SECOND_RECT_NEW:-none}"

SIBLING_FRAME_PROBE_RAW=$(gdbus call --session --dest org.gnome.Shell \
    --object-path "$HOOK_PATH" --method "$HOOK.StopFrameIdentityProbe")
SIBLING_FRAME_SUMMARY=$(printf '%s' "$SIBLING_FRAME_PROBE_RAW" | python3 -c '
import ast, json, sys
value = ast.literal_eval(sys.stdin.read().strip())
payload = value[0] if isinstance(value, tuple) else value
data = json.loads(payload)
main_xid = int(sys.argv[1])
second_xid = int(sys.argv[2])
def only_xid(frames, xid):
    found = [f for f in frames if f.get("xwindow") == xid]
    return found[0] if len(found) == 1 else {}
def pair(frame):
    return (frame.get("frame_id", 0), frame.get("title"))
main_before = pair(only_xid(data.get("initial", []), main_xid))
main_after = pair(only_xid(data.get("final", []), main_xid))
second_before = pair(only_xid(data.get("initial", []), second_xid))
second_after = pair(only_xid(data.get("final", []), second_xid))
targets = {main_before[0], main_after[0], second_before[0], second_after[0]} - {0}
events = [e for e in data.get("events", []) if e.get("frame_id") in targets]
ok = int(
    main_before[0] > 0 and main_before == (main_before[0], "x11-sibling-probe") and
    main_after == (main_before[0], "x11-sibling-renamed") and
    second_before[0] > 0 and second_before == (second_before[0], "x11-sibling-second") and
    second_after == (second_before[0], "x11-sibling-second") and
    main_before[0] != second_before[0] and not events)
print(main_before[0], main_after[0], second_before[0], second_after[0],
    len(events), ok)
' "$SIBLING_XID_DEC" "$SIBLING_SECOND_XID_DEC")
read -r SIBLING_MAIN_FRAME_BEFORE SIBLING_MAIN_FRAME_AFTER \
    SIBLING_SECOND_FRAME_BEFORE SIBLING_SECOND_FRAME_AFTER \
    SIBLING_FRAME_EVENTS SIBLING_FRAME_OK <<<"$SIBLING_FRAME_SUMMARY"
check 'both same-PID Shell Frames stay identical while one window renames' \
    "$([ "$SIBLING_MAIN_FRAME_ID_OLD" = "$SIBLING_MAIN_FRAME_BEFORE" ] &&
        [ "$SIBLING_MAIN_FRAME_ID_NEW" = "$SIBLING_MAIN_FRAME_AFTER" ] &&
        [ "$SIBLING_MAIN_FRAME_BEFORE" = "$SIBLING_MAIN_FRAME_AFTER" ] &&
        [ "$SIBLING_SECOND_FRAME_ID_OLD" = "$SIBLING_SECOND_FRAME_BEFORE" ] &&
        [ "$SIBLING_SECOND_FRAME_ID_NEW" = "$SIBLING_SECOND_FRAME_AFTER" ] &&
        [ "$SIBLING_SECOND_FRAME_BEFORE" = "$SIBLING_SECOND_FRAME_AFTER" ] &&
        [ "$SIBLING_FRAME_EVENTS" = 0 ] && [ "$SIBLING_FRAME_OK" = 1 ] &&
        echo 1 || echo 0)" \
    "main=${SIBLING_MAIN_FRAME_ID_OLD:-none}->${SIBLING_MAIN_FRAME_ID_NEW:-none} probe=${SIBLING_MAIN_FRAME_BEFORE:-none}->${SIBLING_MAIN_FRAME_AFTER:-none} sibling=${SIBLING_SECOND_FRAME_ID_OLD:-none}->${SIBLING_SECOND_FRAME_ID_NEW:-none} probe=${SIBLING_SECOND_FRAME_BEFORE:-none}->${SIBLING_SECOND_FRAME_AFTER:-none} events=${SIBLING_FRAME_EVENTS:-unknown} ok=${SIBLING_FRAME_OK:-none}"

disable_extension
wait_until 5 'the same-PID test helper exits on disable' \
    _helper_absent || true
call "$HOOK.WindowClose" x11-sibling-renamed
wait_field SIBLING_REMAINING 10 \
    'sum(1 for w in d["windows"] if w["title"] in ("x11-sibling-renamed", "x11-sibling-second"))' \
    0 || true
wait_field SIBLING_REMAINING_FRAMES 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") in ("x11-sibling-renamed", "x11-sibling-second"))' \
    0 || true
check 'the same-PID X11 probe closes both windows together' \
    "$([ "$SIBLING_REMAINING" = 0 ] && [ "$SIBLING_REMAINING_FRAMES" = 0 ] &&
        echo 1 || echo 0)" \
    "windows=${SIBLING_REMAINING:-unknown} frames=${SIBLING_REMAINING_FRAMES:-unknown}"
stop_spawned "$SIBLING_PID"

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
EXTRA_LOGS=("$ORIG_LOG" "$ABSENT_LOG" "$SHAPE_LOG" "$DIALOG_LOG" \
    "$SET_DIALOG_LOG" "$SET_DISABLED_LOG" "$SKIP_LOG" "$SMALL_LOG" \
    "$SHUTDOWN_LOG" "$RESTART_DIALOG_LOG" "$RENAME_LOG" "$FRAME_EXTENTS_LOG")
EXTRA_MARKS=()
for extra_log in "${EXTRA_LOGS[@]}"; do
    EXTRA_MARKS+=("$(wc -l < "$extra_log")")
done
call "$HOOK.WindowClose" x11-ssd-probe
call "$HOOK.WindowClose" x11-csd-probe
call "$HOOK.WindowClose" x11-orig-probe
call "$HOOK.WindowClose" x11-absent-probe
call "$HOOK.WindowClose" x11-shape-probe
call "$HOOK.WindowClose" x11-dialog-probe
call "$HOOK.WindowClose" x11-setting-dialog
call "$HOOK.WindowClose" x11-setting-disabled
call "$HOOK.WindowClose" x11-skip-taskbar
call "$HOOK.WindowClose" x11-small
call "$HOOK.WindowClose" x11-shutdown-probe
call "$HOOK.WindowClose" x11-restart-dialog
call "$HOOK.WindowClose" x11-renamed-probe
call "$HOOK.WindowClose" x11-frame-extents-probe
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
    'sum(1 for w in d["windows"] if w["title"] in ("x11-ssd-probe", "x11-csd-probe", "x11-orig-probe", "x11-absent-probe", "x11-shape-probe", "x11-setting-disabled", "x11-skip-taskbar", "x11-small", "x11-shutdown-probe", "x11-renamed-probe", "x11-frame-extents-probe"))' \
    0 || true
check 'the X11 windows disappear from the Shell window list' \
    "$([ "$REMAINING_WINDOWS" = 0 ] && echo 1 || echo 0)" \
    "windows=${REMAINING_WINDOWS:-unknown}"
REMAINING_FRAMES=
wait_field REMAINING_FRAMES 5 \
    'sum(1 for f in d.get("frames", []) if f.get("title") in ("x11-ssd-probe", "x11-csd-probe", "x11-orig-probe", "x11-absent-probe", "x11-shape-probe", "x11-dialog-probe", "x11-setting-dialog", "x11-restart-dialog", "x11-renamed-probe", "x11-setting-disabled", "x11-skip-taskbar", "x11-small", "x11-shutdown-probe", "x11-frame-extents-probe"))' \
    0 || true
check 'the Shell Frames are gone after close' \
    "$([ "$REMAINING_FRAMES" = 0 ] && echo 1 || echo 0)" \
    "frames=${REMAINING_FRAMES:-unknown}"
# Match JS errors by their own stack block so unrelated GNOME Shell errors
# (for example dash.js on headless 51) do not mask extension failures. Only
# real GJS stack frames continue a block; unrelated log lines can contain `@`
# (for example `comm="... window-tweaks@yilozt"`).
EXT_ERRORS=$(tail -n +$((ERROR_MARK + 1)) "$LOG" | awk '
    /Gjs-CRITICAL|JS ERROR/ {
        active = 1
        block = $0 "\n"
        if ($0 ~ /window-tweaks|ssd-frame|\[decor\]/) found = block
        next
    }
    active && (/^#/ || /@(resource|file):\/\// || /Stack trace/) {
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
stop_spawned "$SHAPE_PID"
stop_spawned "$DIALOG_PID"
stop_spawned "$SET_DIALOG_PID"
stop_spawned "$SET_DISABLED_PID"
stop_spawned "$SKIP_PID"
stop_spawned "$SMALL_PID"
stop_spawned "$SHUTDOWN_PID"
stop_spawned "$RESTART_DIALOG_PID"
stop_spawned "$RENAME_PID"
stop_spawned "$FRAME_EXTENTS_PID"
# Stop the Shell before the keepalive client: on Mutter 51, dropping the last
# X11 client while the Shell is alive terminates Xwayland and logs a fatal
# Xwayland-exit error during teardown.
fixture_stop_shell "$NAME"
stop_spawned "$KEEPALIVE_PID"

finish_checks "$STATE"
