#!/bin/bash
# X11 ShapeBounding + GPU decoration case: an X11 window gets a conservative
# rounded ShapeBounding mask, its original shape and depth-32 opaque region
# are backed up and restored, the Meta.WindowActor carries no ClutterEffect,
# and the proxy-rendered shadow/outline texture replaces the Shell chrome
# effect.

set -u
export SSD_FRAME_DEBUG=${SSD_FRAME_DEBUG:-1}

. "$(cd "$(dirname "$0")" && pwd)/../lib/harness.sh"
. "$LIB_DIR/process.sh"
. "$LIB_DIR/hook.sh"
. "$LIB_DIR/shell-fixture.sh"

fixture_init ssd-x11-shape
fixture_build_x11_probe
fixture_build_proxy
fixture_prepare_theme_shell

probe_state() {
    local log=$1 pid=$2 mark line
    mark=$(wc -l < "$log")
    kill -USR2 "$pid"
    wait_log_since "$log" "$mark" '^x11-probe state ' 3 || true
    line=$(tail -n +$((mark + 1)) "$log" |
        grep '^x11-probe state ' | tail -n 1)
    printf '%s\n' "$line"
}

probe_value() {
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

probe_value_is() {
    local log=$1 pid=$2 key=$3 expected=$4 state value
    state=$(probe_state "$log" "$pid")
    value=$(probe_value "$state" "$key" || true)
    printf '%s=%s\n' "$key" "${value:-none}"
    [ "$value" = "$expected" ]
}

# Xwayland is opened lazily by Mutter; spend its first connection on a
# throwaway window so the test probe is managed with a normal configure pass.
WARMUP_LOG=$STATE/x11-warmup.log
spawn_group "$X11_PROBE" --title x11-shape-warmup \
    --geometry 120x90+0+0 --undecorated >"$WARMUP_LOG" 2>&1
WARMUP_PID=$SPAWNED_PID
wait_log_contains "$WARMUP_LOG" '^x11-probe ready xid=' 5 || true
wait_field WARMUP_WIN 5 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-shape-warmup")' 1 || true
stop_spawned "$WARMUP_PID"
wait "$WARMUP_PID" 2>/dev/null || true
sleep 0.3

TITLE=x11-shape-probe
PROBE_LOG=$STATE/x11-shape-probe.log
ORIG_BOUND='1:20,20,200,160'
ORIG_BOUND_BACKUP='0x57544253,0x1,0x1,0x1,0x14,0x14,0xc8,0xa0'
ORIG_OPAQUE='0xa,0xa,0x32,0x32'
ORIG_OPAQUE_BACKUP='0x57544f50,0x1,0x1,0x1,0xa,0xa,0x32,0x32'
spawn_group "$X11_PROBE" --title "$TITLE" \
    --class org.example.X11ShapeProbe --instance x11-shape \
    --geometry 380x260+180+150 --decorated --argb \
    --bounding-rect 20,20,200,160 --opaque-rect 10,10,50,50 \
    >"$PROBE_LOG" 2>&1
PROBE_PID=$SPAWNED_PID
wait_log_contains "$PROBE_LOG" '^x11-probe ready xid=' 5 || true
XID=$(sed -n 's/^x11-probe ready xid=\(0x[0-9a-f]*\)$/\1/p' \
    "$PROBE_LOG" | head -n 1)
check 'the ARGB shape probe maps its window' \
    "$([ -n "$XID" ] && echo 1 || echo 0)" "xid=${XID:-none}"
wait_field WINDOW 10 \
    "sum(1 for w in d[\"windows\"] if w[\"title\"] == \"$TITLE\")" 1 || true
check 'the ARGB shape probe appears in the Shell window list' \
    "$([ "${WINDOW:-0}" = 1 ] && echo 1 || echo 0)"
wait_until 10 'the helper tags and backs up the ARGB shape probe' \
    probe_value_is "$PROBE_LOG" "$PROBE_PID" tag ssd-frame:ssd || true
wait_field FRAME 10 \
    "sum(1 for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\")" 1 || true
check 'the ARGB shape probe receives a Shell Frame' \
    "$([ "${FRAME:-0}" = 1 ] && echo 1 || echo 0)"

bounding_changed() {
    local state region
    state=$(probe_state "$1" "$2")
    region=$(probe_value "$state" bounding_region || true)
    printf 'region=%s\n' "${region:-none}"
    [ -n "$region" ] && [ "$region" != "$ORIG_BOUND" ]
}
wait_until 10 'the helper applies a rounded ShapeBounding region' \
    bounding_changed "$PROBE_LOG" "$PROBE_PID" || true
PROBE_STATE=$(probe_state "$PROBE_LOG" "$PROBE_PID")
BOUND_REGION=$(probe_value "$PROBE_STATE" bounding_region || true)
BOUND_BACKUP=$(probe_value "$PROBE_STATE" bounding_backup || true)
OPAQUE_REGION=$(probe_value "$PROBE_STATE" opaque_region || true)
OPAQUE_BACKUP=$(probe_value "$PROBE_STATE" opaque_backup || true)
DEPTH=$(probe_value "$PROBE_STATE" depth || true)
check 'the X11 client uses the ShapeBounding rounded mask' \
    "$([ -n "$BOUND_REGION" ] && [ "$BOUND_REGION" != "$ORIG_BOUND" ] &&
        [ "$BOUND_BACKUP" = "$ORIG_BOUND_BACKUP" ] && echo 1 || echo 0)" \
    "region=${BOUND_REGION:-none} backup=${BOUND_BACKUP:-none}"
OPAQUE_WORDS=$(printf '%s\n' "$OPAQUE_REGION" | awk -F, '{ print NF }')
check 'the depth-32 opaque region is replaced with a conservative cross and backed up' \
    "$([ "$DEPTH" = 32 ] && [ "$OPAQUE_REGION" != "$ORIG_OPAQUE" ] &&
        [ "$OPAQUE_WORDS" = 8 ] &&
        [ "$OPAQUE_BACKUP" = "$ORIG_OPAQUE_BACKUP" ] && echo 1 || echo 0)" \
    "depth=${DEPTH:-none} opaque=${OPAQUE_REGION:-none} words=${OPAQUE_WORDS:-0} backup=${OPAQUE_BACKUP:-none}"

EFFECT_COUNT=$(field "next((w.get(\"effect_count\") for w in d[\"windows\"] if w[\"title\"] == \"$TITLE\"), -1)")
check 'the X11 Meta.WindowActor carries no ClutterEffect' \
    "$([ "$EFFECT_COUNT" = 0 ] && echo 1 || echo 0)" \
    "effects=${EFFECT_COUNT:-none}"

wait_field PROXY_CHROME 10 \
    "next((f.get(\"chrome\", {}).get(\"proxy\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), False)" \
    True || true
check 'the proxy GPU decoration texture replaces the Shell chrome effect' \
    "$([ "${PROXY_CHROME:-False}" = True ] && echo 1 || echo 0)" \
    "proxy=${PROXY_CHROME:-False}"

wait_field PROXY_TITLEBAR 10 \
    "next((f.get(\"titlebar_proxy\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), False)" \
    True || true
TITLEBAR_EFFECTS=$(field "next((f.get(\"titlebar_effects\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), -1)")
check 'the proxy GPU titlebar texture replaces the Shell titlebar surface' \
    "$([ "${PROXY_TITLEBAR:-False}" = True ] &&
        [ "$TITLEBAR_EFFECTS" = 0 ] && echo 1 || echo 0)" \
    "proxy=${PROXY_TITLEBAR:-False} effects=${TITLEBAR_EFFECTS:-none}"

# A CSD X11 window goes through the rounder's ShapeBounding path instead of
# the RoundedContentEffect, while its original shape remains reversible.
CSD_TITLE=x11-shape-csd
CSD_LOG=$STATE/x11-shape-csd.log
CSD_ORIG='1:0,0,100,80'
spawn_group "$X11_PROBE" --title "$CSD_TITLE" \
    --class org.example.X11ShapeCsd --instance x11-shape-csd \
    --geometry 300x220+620+220 --undecorated --frame-extents 0,0,30,30 \
    --bounding-rect 0,0,100,80 >"$CSD_LOG" 2>&1
CSD_PID=$SPAWNED_PID
wait_log_contains "$CSD_LOG" '^x11-probe ready xid=' 5 || true
wait_field CSD_ROUNDABLE 10 \
    "next((w.get(\"csd_rounder_roundable\") for w in d[\"windows\"] if w[\"title\"] == \"$CSD_TITLE\"), None)" \
    True || true
wait_until 10 'the helper applies ShapeBounding to the X11 CSD window' \
    probe_value_is "$CSD_LOG" "$CSD_PID" bounding_backup \
    '0x57544253,0x1,0x1,0x1,0x0,0x0,0x64,0x50' || true
CSD_STATE=$(probe_state "$CSD_LOG" "$CSD_PID")
CSD_REGION=$(probe_value "$CSD_STATE" bounding_region || true)
CSD_BACKUP=$(probe_value "$CSD_STATE" bounding_backup || true)
check 'the X11 CSD window gets a rounded ShapeBounding mask' \
    "$([ "$CSD_ROUNDABLE" = True ] && [ -n "$CSD_REGION" ] &&
        [ "$CSD_REGION" != "$CSD_ORIG" ] &&
        [ "$CSD_BACKUP" = '0x57544253,0x1,0x1,0x1,0x0,0x0,0x64,0x50' ] &&
        echo 1 || echo 0)" \
    "roundable=${CSD_ROUNDABLE:-none} region=${CSD_REGION:-none} backup=${CSD_BACKUP:-none}"
CSD_EFFECTS=$(field "next((w.get(\"effect_count\") for w in d[\"windows\"] if w[\"title\"] == \"$CSD_TITLE\"), -1)")
check 'the X11 CSD Meta.WindowActor carries no ClutterEffect' \
    "$([ "$CSD_EFFECTS" = 0 ] && echo 1 || echo 0)" \
    "effects=${CSD_EFFECTS:-none}"

# Disabling the extension restores the original bounding shape and opaque
# region and deletes the backup properties.
MARK=$(wc -l < "$LOG")
gnome-extensions disable "$EXT_UUID" >/dev/null 2>&1 || true
wait_log_since "$LOG" "$MARK" '\[window-tweaks\] disabled' 10 || true
wait_until 10 'the ARGB probe restores its bounding shape and opaque region' \
    probe_value_is "$PROBE_LOG" "$PROBE_PID" bounding_region "$ORIG_BOUND" || true
PROBE_STATE=$(probe_state "$PROBE_LOG" "$PROBE_PID")
BOUND_BACKUP=$(probe_value "$PROBE_STATE" bounding_backup || true)
OPAQUE_REGION=$(probe_value "$PROBE_STATE" opaque_region || true)
OPAQUE_BACKUP=$(probe_value "$PROBE_STATE" opaque_backup || true)
check 'disable restores the ARGB bounding shape and opaque region and clears backups' \
    "$([ "$OPAQUE_REGION" = "$ORIG_OPAQUE" ] &&
        [ "$BOUND_BACKUP" = absent ] && [ "$OPAQUE_BACKUP" = absent ] &&
        echo 1 || echo 0)" \
    "opaque=${OPAQUE_REGION:-none} bound_backup=${BOUND_BACKUP:-none} opaque_backup=${OPAQUE_BACKUP:-none}"
wait_until 10 'the CSD probe restores its bounding shape' \
    probe_value_is "$CSD_LOG" "$CSD_PID" bounding_region "$CSD_ORIG" || true
CSD_STATE=$(probe_state "$CSD_LOG" "$CSD_PID")
CSD_BACKUP=$(probe_value "$CSD_STATE" bounding_backup || true)
check 'disable restores the CSD bounding shape and clears its backup' \
    "$([ "$CSD_BACKUP" = absent ] && echo 1 || echo 0)" \
    "backup=${CSD_BACKUP:-none}"

finish_checks "$STATE"
