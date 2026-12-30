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

helper_pid_changed() {
    local old=$1 current
    current=$(x11_helper_pids | head -n 1)
    [ -n "$current" ] && [ "$current" != "$old" ]
}

probe_value_is() {
    local log=$1 pid=$2 key=$3 expected=$4 state value
    state=$(probe_state "$log" "$pid")
    value=$(probe_value "$state" "$key" || true)
    printf '%s=%s\n' "$key" "${value:-none}"
    [ "$value" = "$expected" ]
}

frame_text_alpha() {
    local title=$1
    field "next(round(f['titlebar_text']['color'][3], 3) for f in d.get('frames', []) if f.get('title') == '$title' and f.get('titlebar_text'))"
}

frame_text_is_dimmed() {
    local alpha
    alpha=$(frame_text_alpha "$1")
    printf 'alpha=%s focused=%s\n' "${alpha:-none}" "$2"
    [ -n "$alpha" ] && awk -v a="$alpha" -v b="$2" \
        'BEGIN { exit !(a < b - 0.01) }'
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

wait_field TITLE_TEXT_PROXY 10 \
    "next((f.get(\"title_text_proxy\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), False)" \
    True || true
wait_field TITLE_TEXT_OPACITY 10 \
    "next((f.get(\"title_opacity\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), -1)" \
    0 || true
TITLE_TEXT_VISIBLE=$(field "next((f.get(\"title_visible\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), False)")
check 'the proxy GPU title text replaces the Shell title label' \
    "$([ "${TITLE_TEXT_PROXY:-False}" = True ] &&
        [ "$TITLE_TEXT_OPACITY" = 0 ] &&
        [ "$TITLE_TEXT_VISIBLE" = True ] &&
        [ "$TITLEBAR_EFFECTS" = 0 ] && echo 1 || echo 0)" \
    "proxy=${TITLE_TEXT_PROXY:-False} opacity=${TITLE_TEXT_OPACITY:-none} visible=${TITLE_TEXT_VISIBLE:-none} effects=${TITLEBAR_EFFECTS:-none}"

wait_field TITLE_TEXT_RENDERED 10 \
    "next((f.get(\"titlebar_text_rendered\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), False)" \
    True || true
check 'the helper reports the title glyphs as rendered' \
    "$([ "${TITLE_TEXT_RENDERED:-False}" = True ] && echo 1 || echo 0)" \
    "rendered=${TITLE_TEXT_RENDERED:-False}"

call "$HOOK.Focus" "$TITLE" || true
wait_field FOCUSED_TITLE 5 'd.get("focus", {}).get("title", "")' "$TITLE" || true
sleep 0.2
TITLE_GEOM=$(field "next('%d %d %d %d %d %d %d %d %d %d' % (int(round(f['titlebar_x'])), int(round(f['titlebar_stage_y'])), int(round(f['titlebar_width'])), int(round(f['titlebar_actor_height'])), int(round(f['titlebar_x'] + f['titlebar_text']['x'])), int(round(f['titlebar_stage_y'] + f['titlebar_text']['y'])), int(round(f['titlebar_text']['width'])), int(round(f['titlebar_text']['height'])), int(round(f.get('drag_x', 0))), int(round(f.get('drag_width', 0)))) for f in d.get('frames', []) if f.get('title') == '$TITLE' and f.get('titlebar_text') and f.get('titlebar_text', {}).get('width', 0) > 0)")
read -r BAR_X BAR_Y BAR_W BAR_H TX TY TW TH DRAG_X DRAG_W <<<"$TITLE_GEOM"
TITLE_CLEAR=$(field "next(('ok' if all(not b.get('visible', True) or ((f['titlebar_x'] + f['titlebar_text']['x'] + f['titlebar_text']['width']) <= b.get('x', 0) or (b.get('x', 0) + b.get('width', 0)) <= (f['titlebar_x'] + f['titlebar_text']['x'])) for b in f.get('button_rects', [])) and (not f.get('icon_visible') or (f.get('icon_x', 0) + f.get('icon_width', 0) <= f['titlebar_x'] + f['titlebar_text']['x']) or (f['titlebar_x'] + f['titlebar_text']['x'] + f['titlebar_text']['width'] <= f.get('icon_x', 0))) else 'overlap') for f in d.get('frames', []) if f.get('title') == '$TITLE' and f.get('titlebar_text'))")
check 'the title text rect sits inside the titlebar drag box and clear of controls' \
    "$([ -n "${TW:-}" ] && [ "$TW" -gt 10 ] && [ "$TH" -gt 5 ] &&
        [ "$TX" -ge "$BAR_X" ] && [ $((TX + TW)) -le $((BAR_X + BAR_W)) ] &&
        [ "$TY" -ge "$BAR_Y" ] && [ $((TY + TH)) -le $((BAR_Y + BAR_H)) ] &&
        [ "$DRAG_W" -gt 0 ] && [ "$DRAG_X" -ge "$BAR_X" ] &&
        [ $((DRAG_X + DRAG_W)) -le $((BAR_X + BAR_W)) ] &&
        [ "$TX" -ge "$DRAG_X" ] && [ $((TX + TW)) -le $((DRAG_X + DRAG_W)) ] &&
        [ "$TITLE_CLEAR" = ok ] && echo 1 || echo 0)" \
    "bar=${BAR_X},${BAR_Y} ${BAR_W}x${BAR_H} drag=${DRAG_X},${DRAG_W} text=${TX},${TY} ${TW}x${TH} clear=${TITLE_CLEAR:-none}"
sleep 0.2
call "$HOOK.CaptureStage" "$STATE/x11-shape-title.png" || true
TEXT_BG_X=$((BAR_X + 3))
TEXT_BG_Y=$((BAR_Y + BAR_H / 2))
TITLE_TEXT_PIXELS=$(shot_check text "$STATE/x11-shape-title.png" \
    "$TX" "$TY" "$TW" "$TH" "$TEXT_BG_X" "$TEXT_BG_Y" 60 20 && echo yes || echo no)
check 'the proxy renders visible title pixels inside the title rect' \
    "$([ "$TITLE_TEXT_PIXELS" = yes ] && echo 1 || echo 0)" \
    "pixels=${TITLE_TEXT_PIXELS:-no} rect=${TX},${TY} ${TW}x${TH}"

TITLE_ALPHA_FOCUSED=$(frame_text_alpha "$TITLE")
RENAME_TITLE=x11-shape-rename-probe
RENAMED_TITLE=x11-shape-renamed
RENAME_LOG=$STATE/x11-shape-rename.log
spawn_group "$X11_PROBE" --title "$RENAME_TITLE" \
    --class org.example.X11ShapeRename --instance x11-shape-rename \
    --geometry 240x160+760+120 --decorated \
    --retitle "$RENAMED_TITLE" --reclass org.example.X11ShapeRenamed \
    >"$RENAME_LOG" 2>&1
RENAME_PID=$SPAWNED_PID
wait_log_contains "$RENAME_LOG" '^x11-probe ready xid=' 5 || true
wait_field RENAME_FRAME 10 \
    "sum(1 for f in d.get(\"frames\", []) if f.get(\"title\") == \"$RENAME_TITLE\")" 1 || true
wait_field RENAME_TEXT 10 \
    "next((f.get(\"titlebar_text\", {}).get(\"title\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$RENAME_TITLE\" and f.get(\"title_text_proxy\") and f.get(\"titlebar_text_rendered\")), '')" \
    "$RENAME_TITLE" || true
check 'the retitle probe renders its proxy title text' \
    "$([ "${RENAME_FRAME:-0}" = 1 ] && [ "${RENAME_TEXT:-}" = "$RENAME_TITLE" ] &&
        echo 1 || echo 0)" \
    "frame=${RENAME_FRAME:-0} text=${RENAME_TEXT:-none}"
call "$HOOK.Focus" "$RENAME_TITLE" || true
wait_field BACKDROP_TITLE 5 'd.get("focus", {}).get("title", "")' "$RENAME_TITLE" || true
wait_until 10 'the unfocused title text alpha dims' \
    frame_text_is_dimmed "$TITLE" "$TITLE_ALPHA_FOCUSED" || true
TITLE_ALPHA_BACKDROP=$(frame_text_alpha "$TITLE")
check 'the unfocused proxy title text is dimmed like the St label' \
    "$([ -n "$TITLE_ALPHA_BACKDROP" ] && [ -n "$TITLE_ALPHA_FOCUSED" ] &&
        awk -v a="$TITLE_ALPHA_BACKDROP" -v b="$TITLE_ALPHA_FOCUSED" \
            'BEGIN { exit !(a < b - 0.01 && a > 0) }' && echo 1 || echo 0)" \
    "focused=${TITLE_ALPHA_FOCUSED:-none} backdrop=${TITLE_ALPHA_BACKDROP:-none}"
RENAME_LOG_MARK=$(wc -l < "$RENAME_LOG")
kill -URG "$RENAME_PID"
wait_log_since "$RENAME_LOG" "$RENAME_LOG_MARK" \
    "^x11-probe renamed title=$RENAMED_TITLE " 3 || true
wait_field RENAMED_FRAME 10 \
    "sum(1 for f in d.get(\"frames\", []) if f.get(\"title\") == \"$RENAMED_TITLE\")" 1 || true
wait_field RENAMED_TEXT 10 \
    "next((f.get(\"titlebar_text\", {}).get(\"title\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$RENAMED_TITLE\" and f.get(\"title_text_proxy\") and f.get(\"titlebar_text_rendered\")), '')" \
    "$RENAMED_TITLE" || true
check 'a runtime title rename updates the proxy title text' \
    "$([ "${RENAMED_FRAME:-0}" = 1 ] && [ "${RENAMED_TEXT:-}" = "$RENAMED_TITLE" ] &&
        echo 1 || echo 0)" \
    "frame=${RENAMED_FRAME:-0} text=${RENAMED_TEXT:-none}"
call "$HOOK.Focus" "$TITLE" || true
wait_field TITLE_ALPHA_RESTORED 10 \
    "next(round(f['titlebar_text']['color'][3], 3) for f in d.get('frames', []) if f.get('title') == '$TITLE' and f.get('titlebar_text'))" \
    "$TITLE_ALPHA_FOCUSED" || true
check 'refocusing restores the focused proxy title alpha' \
    "$([ "${TITLE_ALPHA_RESTORED:-}" = "$TITLE_ALPHA_FOCUSED" ] && echo 1 || echo 0)" \
    "restored=${TITLE_ALPHA_RESTORED:-none} focused=${TITLE_ALPHA_FOCUSED:-none}"

# A render-failure status (kind 2) must drop both the stale proxy titlebar
# texture and its baked title glyphs, restoring the Shell titlebar effect and
# the St title label until a later successful render.
call "$HOOK.FailDecoration" "$TITLE" || true
wait_field FAIL_TITLEBAR_PROXY 5 \
    "next((f.get(\"titlebar_proxy\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), True)" \
    False || true
wait_field FAIL_TITLE_TEXT_PROXY 5 \
    "next((f.get(\"title_text_proxy\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), True)" \
    False || true
wait_field FAIL_TEXT_RENDERED 5 \
    "next((f.get(\"titlebar_text_rendered\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), True)" \
    False || true
wait_field FAIL_TITLE_OPACITY 5 \
    "next((f.get(\"title_opacity\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), -1)" \
    255 || true
FAIL_TITLEBAR_EFFECTS=$(field "next((f.get(\"titlebar_effects\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), -1)")
FAIL_CHROME_PROXY=$(field "next((f.get(\"chrome\", {}).get(\"proxy\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), True)")
FAIL_TITLE_VISIBLE=$(field "next((f.get(\"title_visible\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), False)")
check 'a render failure drops stale proxy textures and restores the St fallback' \
    "$([ "${FAIL_TITLEBAR_PROXY:-True}" = False ] &&
        [ "${FAIL_TITLE_TEXT_PROXY:-True}" = False ] &&
        [ "${FAIL_TEXT_RENDERED:-True}" = False ] &&
        [ "${FAIL_TITLE_OPACITY:-0}" = 255 ] &&
        [ "${FAIL_CHROME_PROXY:-True}" = False ] &&
        [ "${FAIL_TITLE_VISIBLE:-False}" = True ] &&
        [ "${FAIL_TITLEBAR_EFFECTS:-0}" != 0 ] && echo 1 || echo 0)" \
    "titlebar=${FAIL_TITLEBAR_PROXY:-none} text=${FAIL_TITLE_TEXT_PROXY:-none} rendered=${FAIL_TEXT_RENDERED:-none} opacity=${FAIL_TITLE_OPACITY:-none} chrome=${FAIL_CHROME_PROXY:-none} effects=${FAIL_TITLEBAR_EFFECTS:-none}"

call "$HOOK.Focus" "$RENAMED_TITLE" || true
wait_field FAIL_REACT_TITLEBAR 10 \
    "next(('on' if f.get('titlebar_proxy') and f.get('title_text_proxy') and f.get('titlebar_text_rendered') and f.get('title_opacity') == 0 else 'off') for f in d.get('frames', []) if f.get('title') == '$TITLE')" \
    on || true
check 'a later successful render reactivates the proxy titlebar and title text' \
    "$([ "${FAIL_REACT_TITLEBAR:-off}" = on ] && echo 1 || echo 0)" \
    "state=${FAIL_REACT_TITLEBAR:-off}"
call "$HOOK.Focus" "$TITLE" || true
wait_field FAIL_REFOCUS 5 'd.get("focus", {}).get("title", "")' "$TITLE" || true
wait_field FAIL_REFOCUS_PROXY 5 \
    "next(('on' if f.get('titlebar_proxy') and f.get('title_text_proxy') and f.get('titlebar_text_rendered') and f.get('title_opacity') == 0 else 'off') for f in d.get('frames', []) if f.get('title') == '$TITLE')" \
    on || true
check 'refocusing after failure recovery keeps the proxy title active' \
    "$([ "${FAIL_REFOCUS_PROXY:-off}" = on ] && echo 1 || echo 0)" \
    "state=${FAIL_REFOCUS_PROXY:-off}"

stop_spawned "$RENAME_PID"
wait "$RENAME_PID" 2>/dev/null || true

# Killing the helper closes the render channel; the supervisor must invalidate
# proxy textures immediately, then recover once the restarted helper renders.
HELPER_PID=$(x11_helper_pids | head -n 1)
SHELL_LOG_MARK=$(wc -l < "$STATE/shell.log")
HELPER_LOG_OK=0
HELPER_RESTARTED_PID=
if [ -n "$HELPER_PID" ]; then
    kill -KILL "$HELPER_PID" || true
    wait_log_since "$STATE/shell.log" "$SHELL_LOG_MARK" \
        '\[window-tweaks\] x11 decorations exited; restarting' 10 ||
        HELPER_LOG_OK=$?
    wait_until 20 'the restarted helper gets a new PID' \
        helper_pid_changed "$HELPER_PID" || true
    HELPER_RESTARTED_PID=$(x11_helper_pids | head -n 1)
else
    HELPER_LOG_OK=1
fi
wait_field HELPER_RECOVERED 20 \
    "next(('on' if f.get('titlebar_proxy') and f.get('title_text_proxy') and f.get('titlebar_text_rendered') and f.get('title_opacity') == 0 else 'off') for f in d.get('frames', []) if f.get('title') == '$TITLE')" \
    on || true
check 'proxy textures recover after the helper exits and restarts' \
    "$([ -n "$HELPER_PID" ] && [ "$HELPER_LOG_OK" = 0 ] &&
        [ -n "$HELPER_RESTARTED_PID" ] &&
        [ "$HELPER_RESTARTED_PID" != "$HELPER_PID" ] &&
        [ "${HELPER_RECOVERED:-off}" = on ] && echo 1 || echo 0)" \
    "pid=${HELPER_PID:-none} new_pid=${HELPER_RESTARTED_PID:-none} log=${HELPER_LOG_OK} state=${HELPER_RECOVERED:-off}"

SCHEMA_DIR=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
GSETTINGS=(gsettings --schemadir "$SCHEMA_DIR")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks show-title false
wait_field SHOW_TITLE_OFF 10 \
    "next(('off' if not f.get('titlebar_text', {}).get('visible', True) and not f.get('title_text_proxy', True) and not f.get('title_visible', True) and not f.get('titlebar_text_rendered', True) else 'on') for f in d.get('frames', []) if f.get('title') == '$TITLE')" \
    off || true
check 'disabling show-title removes the proxy title text' \
    "$([ "${SHOW_TITLE_OFF:-}" = off ] && echo 1 || echo 0)" \
    "state=${SHOW_TITLE_OFF:-none}"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks show-title true
wait_field SHOW_TITLE_ON 10 \
    "next(('on' if f.get('titlebar_text', {}).get('visible') and f.get('title_text_proxy') and f.get('titlebar_text_rendered') and f.get('title_opacity') == 0 else 'off') for f in d.get('frames', []) if f.get('title') == '$TITLE')" \
    on || true
check 're-enabling show-title restores the proxy title text' \
    "$([ "${SHOW_TITLE_ON:-}" = on ] && echo 1 || echo 0)" \
    "state=${SHOW_TITLE_ON:-none}"

"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks chrome-mode border
wait_field BORDER_MODE 10 \
    "next(('ok' if f.get('titlebar_height') == 16 and not f.get('titlebar_text', {}).get('visible', True) and not f.get('title_text_proxy', True) and not f.get('title_visible', True) and not f.get('titlebar_text_rendered', True) else 'no') for f in d.get('frames', []) if f.get('title') == '$TITLE')" \
    ok || true
check 'the compact border mode hides the proxy title text' \
    "$([ "${BORDER_MODE:-}" = ok ] && echo 1 || echo 0)" \
    "state=${BORDER_MODE:-none}"
sleep 0.2
call "$HOOK.CaptureStage" "$STATE/x11-shape-border.png" || true
BORDER_GEOM=$(field "next('%d %d %d %d' % (int(round(f['titlebar_x'])), int(round(f['titlebar_stage_y'])), int(round(f['titlebar_width'])), int(round(f['titlebar_actor_height']))) for f in d.get('frames', []) if f.get('title') == '$TITLE')")
read -r BX BY BW BH <<<"$BORDER_GEOM"
BORDER_LEFT=$((BX + 20))
BORDER_W=$((BW / 2 - 45))
BORDER_BG_X=$((BX + 8))
BORDER_BG_Y=$((BY + BH / 2))
BORDER_FLAT=none
if [ "$BORDER_W" -gt 10 ]; then
    BORDER_FLAT=$(shot_check flat "$STATE/x11-shape-border.png" \
        "$BORDER_LEFT" "$((BY + 3))" "$BORDER_W" "$((BH - 6))" \
        "$BORDER_BG_X" "$BORDER_BG_Y" 30 0 && echo yes || echo no)
fi
check 'the compact border strip has no proxy title pixels' \
    "$([ "$BORDER_FLAT" = yes ] && echo 1 || echo 0)" \
    "flat=${BORDER_FLAT:-no} region=${BORDER_LEFT}+${BORDER_W}x$((BH - 6))"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks chrome-mode always
wait_field ALWAYS_MODE 10 \
    "next(('ok' if f.get('titlebar_height') > 16 and f.get('titlebar_text', {}).get('visible') and f.get('title_text_proxy') and f.get('titlebar_text_rendered') and f.get('title_visible') else 'no') for f in d.get('frames', []) if f.get('title') == '$TITLE')" \
    ok || true
check 'leaving compact border restores the proxy title text' \
    "$([ "${ALWAYS_MODE:-}" = ok ] && echo 1 || echo 0)" \
    "state=${ALWAYS_MODE:-none}"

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
