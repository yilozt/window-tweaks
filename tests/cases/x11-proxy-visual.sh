#!/bin/bash
# X11 proxy GPU decoration visual regression case: an X11 SSD window uses the
# proxy-rendered chrome shadow/outline and titlebar background textures, and
# the captured stage pixels show the themed titlebar fill, rounded top
# corners, 1 px bottom separator and outside shadow against the desktop.
#
# Preconditions: GNOME Shell 46-51, ssd-decoration-proxy build with EGL/GLES
# and Xlib development files for tests/build-x11-probe.sh.
# Run directly with: SSD_FRAME_TEST_NAME=... tests/cases/x11-proxy-visual.sh
# or through tests/smoke-test.sh --case x11-proxy-visual.
# Artifacts: $STATE/{shell.log,x11-*.log,env.sh,x11-proxy.png}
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

fixture_init ssd-x11-proxy-visual
fixture_build_x11_probe
fixture_build_proxy
fixture_prepare_theme_shell

# A 26 px corner radius leaves a corner cutout deeper than the fixture's hard
# 2 px shadow ring: the cutout pixel below is outside the rounded chrome and
# its shadow/outline, so only a rounded titlebar texture can leave the desktop
# background visible there. A square titlebar texture would paint its fill.
SCHEMA_DIR=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
GSETTINGS=(gsettings --schemadir "$SCHEMA_DIR")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks corner-radius 26
sleep 0.2

# Xwayland is opened lazily by Mutter; spend its first connection on a
# throwaway window so the test probe is managed with a normal configure pass.
WARMUP_LOG=$STATE/x11-warmup.log
spawn_group "$X11_PROBE" --title x11-proxy-warmup \
    --geometry 120x90+0+0 --undecorated >"$WARMUP_LOG" 2>&1
WARMUP_PID=$SPAWNED_PID
wait_log_contains "$WARMUP_LOG" '^x11-probe ready xid=' 5 || true
wait_field WARMUP_WINDOW 5 \
    'sum(1 for w in d["windows"] if w["title"] == "x11-proxy-warmup")' 1 || true
stop_spawned "$WARMUP_PID"
wait "$WARMUP_PID" 2>/dev/null || true
sleep 0.3

TITLE=x11-proxy-probe
PROBE_LOG=$STATE/x11-proxy-probe.log
spawn_group "$X11_PROBE" --title "$TITLE" \
    --class org.example.X11ProxyVisual --instance x11-proxy-visual \
    --geometry 420x280+120+160 --decorated >"$PROBE_LOG" 2>&1
wait_log_contains "$PROBE_LOG" '^x11-probe ready xid=' 5 || true
check 'the X11 proxy probe maps its window' \
    "$(grep -q '^x11-probe ready xid=' "$PROBE_LOG" && echo 1 || echo 0)"
wait_field WINDOW 10 \
    "sum(1 for w in d[\"windows\"] if w[\"title\"] == \"$TITLE\")" 1 || true
check 'the X11 proxy probe appears in the Shell window list' \
    "$([ "${WINDOW:-0}" = 1 ] && echo 1 || echo 0)"
CLASS=$(field "next((w.get(\"wm_class\") for w in d[\"windows\"] if w[\"title\"] == \"$TITLE\"), \"\")")
check 'the X11 proxy probe exposes its WM_CLASS' \
    "$([ "$CLASS" = org.example.X11ProxyVisual ] && echo 1 || echo 0)" \
    "class=${CLASS:-none}"
wait_field FRAME 10 \
    "sum(1 for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\")" 1 || true
check 'the X11 proxy probe receives a Shell Frame' \
    "$([ "${FRAME:-0}" = 1 ] && echo 1 || echo 0)"

call "$HOOK.WindowMove" "$TITLE" 160 240
wait_field POS 5 \
    "next(\"%d %d\" % (w[\"frame_rect\"][\"x\"], w[\"frame_rect\"][\"y\"]) for w in d[\"windows\"] if w[\"title\"] == \"$TITLE\")" \
    '160 240' || true
check 'the X11 proxy window moves through the Shell hook' \
    "$([ "${POS:-}" = '160 240' ] && echo 1 || echo 0)" "rect=${POS:-none}"

call "$HOOK.Focus" "$TITLE"
wait_field FOCUSED 5 \
    "next((w[\"title\"] for w in d[\"windows\"] if w.get(\"focused\")), \"\")" \
    "$TITLE" || true
check 'the X11 proxy window gains focus' \
    "$([ "${FOCUSED:-}" = "$TITLE" ] && echo 1 || echo 0)" \
    "focused=${FOCUSED:-none}"

# Warm up the layout so the titlebar geometry fields are allocated, leave the
# overview and move the pointer away from the window before capturing.
call "$HOOK.Warmup"
call "$HOOK.Key" 65307
call "$HOOK.PointerMove" 4 760
sleep 0.4

wait_field PROXY_CHROME 10 \
    "next((f.get(\"chrome\", {}).get(\"proxy\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), False)" \
    True || true
check 'the proxy GPU decoration texture is active' \
    "$([ "${PROXY_CHROME:-False}" = True ] && echo 1 || echo 0)" \
    "proxy=${PROXY_CHROME:-False}"

wait_field PROXY_TITLEBAR 10 \
    "next((f.get(\"titlebar_proxy\") for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), False)" \
    True || true
check 'the proxy GPU titlebar background texture is active' \
    "$([ "${PROXY_TITLEBAR:-False}" = True ] && echo 1 || echo 0)" \
    "proxy=${PROXY_TITLEBAR:-False}"

wait_field RADII 5 \
    "next(('|'.join(str(round(float(x))) for x in f.get('chrome', {}).get('radii', [])) for f in d.get('frames', []) if f.get('title') == '$TITLE'), '')" \
    '26|26|26|26' || true
RADII=$(field "next(('|'.join(str(round(float(x))) for x in f.get(\"chrome\", {}).get(\"radii\", [])) for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\"), '')")
check 'the configured corner radius reaches the X11 proxy frame' \
    "$([ "${RADII:-}" = '26|26|26|26' ] && echo 1 || echo 0)" \
    "radii=${RADII:-none}"

wait_field TITLEBAR_LAYOUT 5 \
    "next(\"ok\" for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\" and f.get(\"titlebar_visible\") and f.get(\"titlebar_height\", 0) > 0 and f.get(\"titlebar_width\", 0) > 0)" \
    ok || true
check 'the Shell Frame titlebar strip is laid out' \
    "$([ "${TITLEBAR_LAYOUT:-}" = ok ] && echo 1 || echo 0)"

# Read and validate the geometry before capturing so every pixel coordinate
# is well formed even when a hook field is missing.
read -r FRAME_X FRAME_Y FRAME_W FRAME_H <<<"$(field \
    "next(\"%d %d %d %d\" % (f[\"x\"], f[\"y\"], f[\"width\"], f[\"height\"]) for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\")")"
read -r TITLEBAR_X TITLEBAR_Y TITLEBAR_W TITLEBAR_H TITLEBAR_ACTOR_H <<<"$(field \
    "next(\"%d %d %d %d %d\" % (f[\"titlebar_x\"], f[\"titlebar_stage_y\"], f[\"titlebar_width\"], f[\"titlebar_height\"], f[\"titlebar_actor_height\"]) for f in d.get(\"frames\", []) if f.get(\"title\") == \"$TITLE\")")"
is_uint() {
    case "${1:-}" in
        ''|*[!0-9]*) return 1 ;;
    esac
    return 0
}
GEOMETRY_OK=1
for value in "$FRAME_X" "$FRAME_Y" "$FRAME_W" "$FRAME_H" \
    "$TITLEBAR_X" "$TITLEBAR_Y" "$TITLEBAR_W" "$TITLEBAR_H" \
    "$TITLEBAR_ACTOR_H"; do
    is_uint "$value" || GEOMETRY_OK=0
done
if [ "$GEOMETRY_OK" = 1 ]; then
    [ "$FRAME_W" -gt 0 ] && [ "$FRAME_H" -gt 0 ] &&
        [ "$TITLEBAR_W" -gt 0 ] && [ "$TITLEBAR_H" -gt 0 ] &&
        [ "$TITLEBAR_ACTOR_H" -ge "$TITLEBAR_H" ] || GEOMETRY_OK=0
fi
check 'the Frame reports integer titlebar strip geometry' \
    "$GEOMETRY_OK" \
    "frame=${FRAME_X:-?},${FRAME_Y:-?} ${FRAME_W:-?}x${FRAME_H:-?} titlebar=${TITLEBAR_X:-?},${TITLEBAR_Y:-?} ${TITLEBAR_W:-?}x${TITLEBAR_H:-?} actor=${TITLEBAR_ACTOR_H:-?}"
if [ "$GEOMETRY_OK" != 1 ]; then
    FRAME_X=0 FRAME_Y=0 FRAME_W=0 FRAME_H=0
    TITLEBAR_X=0 TITLEBAR_Y=0 TITLEBAR_W=0 TITLEBAR_H=0 TITLEBAR_ACTOR_H=0
fi

# Sample inside the titlebar between the left icon and the centered title:
# one sixth of the width is past the icon padding and well clear of the label
# and the right-side controls on the fixture's 420 px probe window.
INTERIOR_X=$((TITLEBAR_X + TITLEBAR_W / 6))
INTERIOR_Y=$((TITLEBAR_Y + TITLEBAR_H / 2))
BG_X=$((FRAME_X + FRAME_W + 20))
BG_Y=$((FRAME_Y + FRAME_H / 2))
SHADOW_X=$((FRAME_X + FRAME_W))
SHADOW_Y=$BG_Y
SEP_X=$INTERIOR_X
SEP_Y=$((TITLEBAR_Y + TITLEBAR_ACTOR_H - 1))
# With the 26 px radius, a 4 px offset is ~30 px from the corner center: past
# the 2 px spread shadow's 28 px arc and outside both the 19 px clamped
# titlebar corner and the chrome shape.
CORNER_OFFSET=4
CORNER_LEFT_X=$((FRAME_X + CORNER_OFFSET))
CORNER_RIGHT_X=$((FRAME_X + FRAME_W - 1 - CORNER_OFFSET))
CORNER_Y=$((FRAME_Y + CORNER_OFFSET))

# The proxy textures are uploaded asynchronously; give the stage a paint turn
# before reading pixels so the screenshot sees the rendered decoration.
sleep 0.4
PNG=$STATE/x11-proxy.png
call "$HOOK.CaptureStage" "$PNG"

check 'the proxy titlebar paints the themed fill' \
    "$(shot_check pixel "$PNG" "$INTERIOR_X" "$INTERIOR_Y" 122 31 31 4 &&
        shot_check different "$PNG" "$INTERIOR_X" "$INTERIOR_Y" "$BG_X" "$BG_Y" 30 &&
        echo 1 || echo 0)" \
    "pixel=$INTERIOR_X,$INTERIOR_Y fill=122,31,31 background=$BG_X,$BG_Y"

check 'the proxy titlebar rounds its top corners to the background' \
    "$(shot_check same "$PNG" "$CORNER_LEFT_X" "$CORNER_Y" "$BG_X" "$BG_Y" 4 &&
        shot_check different "$PNG" "$CORNER_LEFT_X" "$CORNER_Y" \
            "$INTERIOR_X" "$INTERIOR_Y" 30 &&
        shot_check same "$PNG" "$CORNER_RIGHT_X" "$CORNER_Y" "$BG_X" "$BG_Y" 4 &&
        shot_check different "$PNG" "$CORNER_RIGHT_X" "$CORNER_Y" \
            "$INTERIOR_X" "$INTERIOR_Y" 30 &&
        echo 1 || echo 0)" \
    "top_left=$CORNER_LEFT_X,$CORNER_Y top_right=$CORNER_RIGHT_X,$CORNER_Y background=$BG_X,$BG_Y fill=$INTERIOR_X,$INTERIOR_Y"

check 'the proxy titlebar draws a bottom separator line' \
    "$(shot_check different "$PNG" "$SEP_X" "$SEP_Y" \
            "$INTERIOR_X" "$INTERIOR_Y" 3 &&
        shot_check pixel "$PNG" "$SEP_X" "$((SEP_Y - 1))" 122 31 31 4 &&
        shot_check avoid "$PNG" "$SEP_X" "$SEP_Y" 36 52 71 12 &&
        echo 1 || echo 0)" \
    "separator=$SEP_X,$SEP_Y fill=$INTERIOR_X,$INTERIOR_Y"

check 'the proxy chrome paints the fixture shadow outside the frame' \
    "$(shot_check pixel "$PNG" "$SHADOW_X" "$SHADOW_Y" 0 255 0 12 &&
        shot_check different "$PNG" "$SHADOW_X" "$SHADOW_Y" \
            "$BG_X" "$BG_Y" 30 &&
        echo 1 || echo 0)" \
    "shadow=$SHADOW_X,$SHADOW_Y expected=0,255,0 background=$BG_X,$BG_Y"

"${GSETTINGS[@]}" reset org.gnome.shell.extensions.window-tweaks corner-radius

finish_checks "$STATE"
