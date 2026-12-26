#!/bin/bash
# Fullscreen case: fullscreen frame hiding/restoring, fullscreen-to-window
# (menu, geometry, drag, resize, panel), CSD and untagged-CSD fullscreen-to-
# window. The GNOME 51+ constraint checks are skipped on older Shells.
#
# Preconditions: same private-shell theme fixture as the theme case; this case
# owns its shell and starts probe-default in the work area.
# Run directly with: SSD_FRAME_TEST_NAME=... tests/cases/fullscreen.sh
# Artifacts: $STATE/{shell.log,probe*.log,env.sh,*.png}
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

fixture_init ssd-full
fixture_prepare_theme_shell
fixture_launch_main_probe
fixture_wait_main_ready

echo "== fullscreen =="
MARK=$(wc -l < "$LOG")
call "$HOOK.SetFullscreen" probe-default true
wait_log_since "$LOG" "$MARK" 'visible=false.*full=true' 2 || true
FULL=$(field 'd["windows"][0]["fullscreen"]')
check 'fullscreen hides the frame' \
    "$([ "$FULL" = True ] && tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=false.*full=true' && echo 1 || echo 0)"
check 'fullscreen disables the content effect' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'effect .* off' && echo 1 || echo 0)"
FULL_X=$(field 'd["windows"][0]["frame_rect"]["x"]')
FULL_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
FULL_W=$(field 'd["windows"][0]["frame_rect"]["width"]')
FULL_H=$(field 'd["windows"][0]["frame_rect"]["height"]')
MON_X=$(field 'd["monitors"][0]["x"]')
MON_Y=$(field 'd["monitors"][0]["y"]')
MON_W=$(field 'd["monitors"][0]["width"]')
MON_H=$(field 'd["monitors"][0]["height"]')
check 'fullscreen fills the whole monitor' \
    "$([ "$FULL_X $FULL_Y $FULL_W $FULL_H" = \
        "$MON_X $MON_Y $MON_W $MON_H" ] && echo 1 || echo 0)" \
    "window=$FULL_X,$FULL_Y ${FULL_W}x${FULL_H} monitor=$MON_X,$MON_Y ${MON_W}x${MON_H}"
FULL_EFFECTS=$(field 'd["windows"][0].get("effect_count", -1)')
check 'fullscreen leaves the client actor effect-free' \
    "$([ "$FULL_EFFECTS" = 0 ] && echo 1 || echo 0)" \
    "effects=${FULL_EFFECTS:-unknown}"
FULL_FRAME=$(field 'next((f.get("visible") for f in d["frames"] if f.get("title") == "probe-default"), None)')
check 'fullscreen keeps the frame actor hidden' \
    "$([ "$FULL_FRAME" = False ] && echo 1 || echo 0)" \
    "frame=${FULL_FRAME:-unknown}"
call "$HOOK.SetFullscreen" probe-default false
wait_log_since "$LOG" "$MARK" 'visible=true' 2 || true
FULL=$(field 'd["windows"][0]["fullscreen"]')
check 'leaving fullscreen restores the frame' \
    "$([ "$FULL" = False ] && tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=true' && echo 1 || echo 0)"
check 'leaving fullscreen restores the effect' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'effect .* on' && echo 1 || echo 0)"
REST_EFFECTS=$(field 'd["windows"][0].get("effect_count", -1)')
check 'leaving fullscreen reattaches the content effect' \
    "$([ "${REST_EFFECTS:-0}" -ge 1 ] && echo 1 || echo 0)" \
    "effects=${REST_EFFECTS:-unknown}"

echo "== fullscreen to window =="
call "$HOOK.Focus" probe-default
sleep 0.3
read -r X Y W H <<<"$(info | python3 -c '
import json, sys
r = json.load(sys.stdin)["windows"][0]["frame_rect"]
print(r["x"], r["y"], r["width"], r["height"])
')"
if [ "$HAS_EXTERNAL_CONSTRAINT" = 1 ]; then
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((X + W / 2))" "$((Y - 19))"
call "$HOOK.PointerClick" "$((X + W / 2))" "$((Y - 19))" 3
sleep 0.5
MENU_ITEM=$(field 'next(("yes" if "Fullscreen to Window" in m.get("items", []) else "no") for m in d.get("window_menus", []))')
check 'the window menu offers fullscreen to window' \
    "$([ "$MENU_ITEM" = yes ] && echo 1 || echo 0)" \
    "item=${MENU_ITEM:-missing}"
call "$HOOK.ActivateWindowMenuItem" 'Fullscreen to Window'
sleep 0.4
call "$HOOK.Key" 65307 # A menu that stayed open would eat the next click.
sleep 0.2
check 'the window menu turns the mode on' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'window-fullscreen .* on' && echo 1 || echo 0)"
MODE=$(field 'next((f.get("window_fullscreen") for f in d["frames"] if f.get("title") == "probe-default"), None)')
check 'the frame carries the fullscreen-to-window mode' \
    "$([ "$MODE" = True ] && echo 1 || echo 0)" "mode=${MODE:-unknown}"

call "$HOOK.SetFullscreen" probe-default true
sleep 0.8
FULL=$(field 'd["windows"][0]["fullscreen"]')
read -r FX FY FW FH <<<"$(info | python3 -c '
import json, sys
r = json.load(sys.stdin)["windows"][0]["frame_rect"]
print(r["x"], r["y"], r["width"], r["height"])
')"
check 'fullscreen to window is still fullscreen to the client' \
    "$([ "$FULL" = True ] && echo 1 || echo 0)"
check 'fullscreen to window keeps the window rect' \
    "$([ "$FX $FY $FW $FH" = "$X $Y $W $H" ] && echo 1 || echo 0)" \
    "window=$FX,$FY ${FW}x$FH before=$X,$Y ${W}x$H"
W2W_FRAME=$(field 'next("%s %s %d" % ("yes" if f.get("visible") else "no", f.get("window_fullscreen"), f.get("height", 0)) for f in d["frames"] if f.get("title") == "probe-default")')
read -r W2W_VISIBLE _ W2W_FH <<<"$W2W_FRAME"
W2W_BAR=$((W2W_FH - FH))
check 'the frame stays visible in fullscreen to window' \
    "$([ "$W2W_VISIBLE" = yes ] && echo 1 || echo 0)" \
    "visible=${W2W_VISIBLE:-unknown}"
check 'fullscreen to window drops the reserved titlebar strip' \
    "$([ "$W2W_BAR" = 0 ] && echo 1 || echo 0)" \
    "bar=$W2W_BAR"
W2W_TBAR=$(field 'next((f.get("titlebar_height") for f in d["frames"] if f.get("title") == "probe-default"), 0)')
W2W_HIDDEN=$(field 'next((f.get("titlebar_visible") for f in d["frames"] if f.get("title") == "probe-default"), None)')
check 'fullscreen to window starts with the transparent titlebar hidden' \
    "$([ "$W2W_HIDDEN" = False ] && echo 1 || echo 0)" \
    "titlebar_visible=${W2W_HIDDEN:-unknown}"
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((FX + FW / 2))" "$((FY + 2))"
sleep 0.5
check 'hovering the top edge opens the fullscreen titlebar' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'transparent .* open' && echo 1 || echo 0)"
W2W_BAR_STYLE=$(field 'next((f.get("titlebar_style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'the fullscreen titlebar is transparent' \
    "$(printf '%s' "$W2W_BAR_STYLE" | grep -qF 'background-color: transparent' &&
        echo 1 || echo 0)" "$W2W_BAR_STYLE"
call "$HOOK.CaptureStage" "$STATE/w2w-overlay.png"
W2W_EFFECTS=$(field 'd["windows"][0].get("effect_count", -1)')
check 'fullscreen to window keeps the content effect' \
    "$([ "${W2W_EFFECTS:-0}" -ge 1 ] && echo 1 || echo 0)" \
    "effects=${W2W_EFFECTS:-unknown}"
W2W_STYLE=$(field 'next((f.get("style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'a window-sized fullscreen keeps its rounded corners' \
    "$(printf '%s\n' "$W2W_STYLE" | grep -qF 'border-radius:' &&
        ! printf '%s\n' "$W2W_STYLE" |
            grep -qF 'border-radius: 0px 0px 0px 0px' && echo 1 || echo 0)" \
    "$W2W_STYLE"
W2W_PANEL=$(field 'd.get("panel_visible")')
check 'the panel stays visible for a window-sized fullscreen' \
    "$([ "$W2W_PANEL" = True ] && echo 1 || echo 0)" \
    "panel=${W2W_PANEL:-unknown}"

DX=60
DY=30
W2W_BAR_Y=$((FY + W2W_TBAR / 2))
call "$HOOK.PointerMove" "$((FX + FW / 2))" "$W2W_BAR_Y"
sleep 0.1
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" $((FX + FW / 2 + DX)) $((W2W_BAR_Y + DY))
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.5
read -r MX MY MW MH <<<"$(info | python3 -c '
import json, sys
r = json.load(sys.stdin)["windows"][0]["frame_rect"]
print(r["x"], r["y"], r["width"], r["height"])
')"
check 'a window-sized fullscreen window drags' \
    "$([ "$MX" -ge $((FX + DX - 2)) ] && [ "$MX" -le $((FX + DX + 2)) ] &&
        [ "$MY" -ge $((FY + DY - 2)) ] && [ "$MY" -le $((FY + DY + 2)) ] &&
        echo 1 || echo 0)" \
    "moved=$MX,$MY expected=$((FX + DX)),$((FY + DY))"

call "$HOOK.PointerMove" "$((MX + MW - 2))" "$((MY + MH / 2))"
sleep 0.1
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((MX + MW + 58))" "$((MY + MH / 2))"
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.6
call "$HOOK.CaptureStage" "$STATE/w2w-resize.png"
read -r RX RY RW RH <<<"$(info | python3 -c '
import json, sys
r = json.load(sys.stdin)["windows"][0]["frame_rect"]
print(r["x"], r["y"], r["width"], r["height"])
')"
check 'a window-sized fullscreen window resizes' \
    "$([ "$RW" -ge $((MW + 50)) ] && [ "$RW" -le $((MW + 68)) ] &&
        echo 1 || echo 0)" "width=$RW was=$MW"
FULL=$(field 'd["windows"][0]["fullscreen"]')
check 'resizing keeps the client fullscreen' \
    "$([ "$FULL" = True ] && echo 1 || echo 0)"

call "$HOOK.SetFullscreen" probe-default false
sleep 0.8
RESTORED=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
read -r NX NY NW NH <<<"$RESTORED"
check 'leaving fullscreen keeps the moved and resized window' \
    "$([ "$NX" -ge $((RX - 2)) ] && [ "$NX" -le $((RX + 2)) ] &&
        [ "$NY" -ge $((RY - 2)) ] && [ "$NY" -le $((RY + 2)) ] &&
        [ "$NW" -ge $((RW - 2)) ] && [ "$NW" -le $((RW + 2)) ] &&
        [ "$NH" -ge $((RH - 2)) ] && [ "$NH" -le $((RH + 2)) ] &&
        echo 1 || echo 0)" "restored=$NX,$NY ${NW}x$NH expected=$RX,$RY ${RW}x$RH"
MODE=$(field 'next((f.get("window_fullscreen") for f in d["frames"] if f.get("title") == "probe-default"), None)')
check 'leaving fullscreen keeps the mode armed' \
    "$([ "$MODE" = True ] && echo 1 || echo 0)" "mode=${MODE:-unknown}"

# Toggling the mode off while the client is fullscreen gives the monitor
# back to it at once, and the frame hides like any fullscreen window.
call "$HOOK.SetFullscreen" probe-default true
sleep 0.7
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((NX + NW / 2))" "$((NY + 2))"
sleep 0.5
call "$HOOK.PointerMove" "$((NX + NW / 2))" "$((NY + W2W_TBAR / 2))"
call "$HOOK.PointerClick" "$((NX + NW / 2))" "$((NY + W2W_TBAR / 2))" 3
sleep 0.5
call "$HOOK.ActivateWindowMenuItem" 'Fullscreen to Window'
sleep 0.8
check 'turning the mode off expands to the monitor' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'window-fullscreen .* off' && echo 1 || echo 0)"
W2W_FULL=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
MON=$(field '"%d %d %d %d" % (d["monitors"][0]["x"], d["monitors"][0]["y"], d["monitors"][0]["width"], d["monitors"][0]["height"])')
check 'the mode-off fullscreen fills the monitor' \
    "$([ "$W2W_FULL" = "$MON" ] && echo 1 || echo 0)" \
    "window=$W2W_FULL monitor=$MON"
W2W_FRAME_VISIBLE=$(field 'next(("yes" if f.get("visible") else "no") for f in d["frames"] if f.get("title") == "probe-default")')
check 'the frame hides for a real fullscreen' \
    "$([ "$W2W_FRAME_VISIBLE" = no ] && echo 1 || echo 0)" \
    "visible=${W2W_FRAME_VISIBLE:-unknown}"
W2W_PANEL=$(field 'd.get("panel_visible")')
check 'the panel hides for a real fullscreen' \
    "$([ "$W2W_PANEL" = False ] && echo 1 || echo 0)" \
    "panel=${W2W_PANEL:-unknown}"
call "$HOOK.SetFullscreen" probe-default false
sleep 0.8
W2W_BACK=$(field 'next(("yes" if f.get("visible") else "no") for f in d["frames"] if f.get("title") == "probe-default")')
check 'the frame returns after the mode-off fullscreen' \
    "$([ "$W2W_BACK" = yes ] && echo 1 || echo 0)" \
    "visible=${W2W_BACK:-unknown}"
# The later edge tests grow the window to the right; put it back where this
# section found it so they keep room before the monitor edge.
call "$HOOK.WindowMove" probe-default "$X" "$Y"
sleep 0.5

else
    echo "   skip fullscreen to window: needs Meta.ExternalConstraintInfo.set_rect (GNOME 51+)"
fi

if [ "$HAS_EXTERNAL_CONSTRAINT" = 1 ]; then
echo "== CSD fullscreen to window =="
MARK=$(wc -l < "$LOG")
spawn_group env WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    SSD_DECORATION_TEST_CSD_ONLY=1 SSD_DECORATION_TEST_STAY=1 \
    "$CLIENT" >"$STATE/probe-csd-w2w.log" 2>&1
CSD_W2W_PID=$SPAWNED_PID
RECT=
wait_field_nonempty RECT 10 \
    'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-custom" and w["frame_rect"]["width"] > 200)' '' || true
read -r CX CY CW CH <<<"$RECT" || true
CX=${CX:-0}
CY=${CY:-0}
CW=${CW:-0}
CH=${CH:-0}
check 'the CSD client window appeared' \
    "$([ -n "${CX:-}" ] && echo 1 || echo 0)" "rect=${CX:-none}"
call "$HOOK.Focus" probe-custom
sleep 0.5
call "$HOOK.ShowWindowMenu" probe-custom
sleep 0.6
CSD_MENU_ITEM=$(field 'next(("yes" if "Fullscreen to Window" in m.get("items", []) else "no") for m in d.get("window_menus", []))')
check 'the CSD window menu offers fullscreen to window' \
    "$([ "$CSD_MENU_ITEM" = yes ] && echo 1 || echo 0)" \
    "item=${CSD_MENU_ITEM:-missing}"
CSD_FRAME=$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-custom")')
check 'the menu creates the dormant CSD mode frame' \
    "$([ "$CSD_FRAME" = 1 ] && echo 1 || echo 0)" "frames=$CSD_FRAME"
C_MODE=$(field 'next((f.get("window_fullscreen") for f in d.get("frames", []) if f.get("title") == "probe-custom"), None)')
check 'the dormant CSD frame starts off' \
    "$([ "$C_MODE" = False ] && echo 1 || echo 0)" "mode=${C_MODE:-unknown}"
call "$HOOK.ActivateWindowMenuItem" 'Fullscreen to Window'
sleep 0.4
call "$HOOK.Key" 65307
sleep 0.2
check 'the CSD menu turns the mode on' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'window-fullscreen .* on' && echo 1 || echo 0)"

call "$HOOK.SetFullscreen" probe-custom true
sleep 0.8
C_FULL=$(field 'next((w["fullscreen"] for w in d["windows"] if w["title"] == "probe-custom"), None)')
C_RECT=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-custom")')
check 'the CSD client is still fullscreen' \
    "$([ "$C_FULL" = True ] && echo 1 || echo 0)"
check 'CSD fullscreen to window keeps the window rect' \
    "$([ "$C_RECT" = "$CX $CY $CW $CH" ] && echo 1 || echo 0)" \
    "window=$C_RECT before=$CX $CY $CW $CH"
C_CSD_EFFECTS=$(field 'next((w.get("effect_count", 0) for w in d["windows"] if w["title"] == "probe-custom"), 0)')
C_RADII=$(field 'next(("|".join(str(x) for x in w.get("content_radii", [])) for w in d["windows"] if w["title"] == "probe-custom"), "")')
check 'a CSD window-sized fullscreen keeps its rounding shader' \
    "$([ "${C_CSD_EFFECTS:-0}" -ge 1 ] && [ -n "$C_RADII" ] &&
        [ "$C_RADII" != '0|0|0|0' ] && echo 1 || echo 0)" \
    "effects=${C_CSD_EFFECTS:-none} radii=${C_RADII:-none}"
C_FRAME=$(field 'next("%s %s" % (f.get("visible"), f.get("window_fullscreen")) for f in d.get("frames", []) if f.get("title") == "probe-custom")')
read -r C_VISIBLE C_MODE <<<"$C_FRAME"
check 'the CSD mode frame is active in fullscreen' \
    "$([ "$C_VISIBLE" = True ] && [ "$C_MODE" = True ] && echo 1 || echo 0)" \
    "visible=${C_VISIBLE:-none} mode=${C_MODE:-none}"
C_PANEL=$(field 'd.get("panel_visible")')
check 'the panel stays visible for a CSD window-sized fullscreen' \
    "$([ "$C_PANEL" = True ] && echo 1 || echo 0)" \
    "panel=${C_PANEL:-unknown}"
call "$HOOK.CaptureStage" "$STATE/csd-w2w-fullscreen.png"

# The CSD window has no titlebar of its own in fullscreen; the frame's
# transparent hover bar appears at the top edge and is the drag handle.
# Park the pointer away first so the open transition is fresh after MARK.
call "$HOOK.PointerMove" 4 700
sleep 0.3
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((CX + CW / 2))" "$((CY + 3))"
wait_log_since "$LOG" "$MARK" 'transparent .* open' 3 || true
call "$HOOK.CaptureStage" "$STATE/csd-w2w-capsule.png"
check 'hovering the top edge opens the CSD fullscreen titlebar' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'transparent .* open' && echo 1 || echo 0)"
C_BAR=$(field 'next(("yes" if f.get("titlebar_visible") else "no") for f in d.get("frames", []) if f.get("title") == "probe-custom")')
check 'the CSD mode transparent bar opens on the top edge' \
    "$([ "$C_BAR" = yes ] && echo 1 || echo 0)" "bar=${C_BAR:-unknown}"
C_BAR_STYLE=$(field 'next((f.get("titlebar_style", "") for f in d.get("frames", []) if f.get("title") == "probe-custom"), "")')
check 'the CSD fullscreen titlebar is transparent' \
    "$(printf '%s' "$C_BAR_STYLE" | grep -qF 'background-color: transparent' &&
        echo 1 || echo 0)" "$C_BAR_STYLE"
C_BAR_Y=$((CY + 24))
call "$HOOK.PointerMove" "$((CX + CW / 2))" "$C_BAR_Y"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((CX + CW / 2 + 40))" "$((C_BAR_Y + 30))"
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.5
C_MOVED=$(field 'next("%d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"]) for w in d["windows"] if w["title"] == "probe-custom")')
read -r C_MX C_MY <<<"$C_MOVED"
check 'a CSD window-sized fullscreen window drags by its capsule' \
    "$([ "$C_MX" -ge $((CX + 38)) ] && [ "$C_MX" -le $((CX + 42)) ] &&
        [ "$C_MY" -ge $((CY + 28)) ] && [ "$C_MY" -le $((CY + 32)) ] &&
        echo 1 || echo 0)" \
    "moved=$C_MX,$C_MY expected=$((CX + 40)),$((CY + 30))"
call "$HOOK.PointerMove" "$((C_MX + CW - 2))" "$((C_MY + CH / 2))"
sleep 0.1
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((C_MX + CW + 48))" "$((C_MY + CH / 2))"
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.6
C_W=$(field 'next((w["frame_rect"]["width"] for w in d["windows"] if w["title"] == "probe-custom"), 0)')
check 'a CSD window-sized fullscreen window resizes' \
    "$([ "$C_W" -ge $((CW + 42)) ] && [ "$C_W" -le $((CW + 56)) ] &&
        echo 1 || echo 0)" "width=$C_W was=$CW"

MARK=$(wc -l < "$LOG")
call "$HOOK.ShowWindowMenu" probe-custom
sleep 0.5
call "$HOOK.ActivateWindowMenuItem" 'Fullscreen to Window'
sleep 0.8
check 'turning the CSD mode off expands to the monitor' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'window-fullscreen .* off' && echo 1 || echo 0)"
C_MON=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-custom")')
MON=$(field '"%d %d %d %d" % (d["monitors"][0]["x"], d["monitors"][0]["y"], d["monitors"][0]["width"], d["monitors"][0]["height"])')
check 'the CSD mode-off fullscreen fills the monitor' \
    "$([ "$C_MON" = "$MON" ] && echo 1 || echo 0)" \
    "window=$C_MON monitor=$MON"
C_CSD_EFFECTS=$(field 'next((w.get("effect_count", 0) for w in d["windows"] if w["title"] == "probe-custom"), 0)')
check 'a real CSD fullscreen drops the rounding shader' \
    "$([ "${C_CSD_EFFECTS:-0}" = 0 ] && echo 1 || echo 0)" \
    "effects=${C_CSD_EFFECTS:-unknown}"
C_PANEL=$(field 'd.get("panel_visible")')
check 'the panel hides for a real CSD fullscreen' \
    "$([ "$C_PANEL" = False ] && echo 1 || echo 0)" \
    "panel=${C_PANEL:-unknown}"
call "$HOOK.SetFullscreen" probe-custom false
sleep 0.8
C_CSD_EFFECTS=$(field 'next((w.get("effect_count", 0) for w in d["windows"] if w["title"] == "probe-custom"), 0)')
check 'the CSD window gets its rounding back after fullscreen' \
    "$([ "${C_CSD_EFFECTS:-0}" -ge 1 ] && echo 1 || echo 0)" \
    "effects=${C_CSD_EFFECTS:-unknown}"
call "$HOOK.WindowClose" probe-custom
sleep 0.4
stop_spawned "$CSD_W2W_PID"
CSD_W2W_PID=

echo "== untagged CSD fullscreen to window =="
# A client launched directly on Mutter's socket (not through the proxy) has
# no ssd-frame tag; the CSD mode frame must still be available on demand.
MARK=$(wc -l < "$LOG")
spawn_group env SSD_DECORATION_TEST_CSD_ONLY=1 SSD_DECORATION_TEST_STAY=1 \
    "$CLIENT" >"$STATE/probe-untagged-w2w.log" 2>&1
UNTAGGED_W2W_PID=$SPAWNED_PID
RECT=
wait_field_nonempty RECT 10 \
    'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-custom" and w["frame_rect"]["width"] > 200)' '' || true
read -r UX UY UW UH <<<"$RECT" || true
UX=${UX:-0}
UY=${UY:-0}
UW=${UW:-0}
UH=${UH:-0}
check 'the untagged CSD client window appeared' \
    "$([ -n "${UX:-}" ] && echo 1 || echo 0)" "rect=${UX:-none}"
U_TAG=$(field 'next((w.get("tag") or "" for w in d["windows"] if w["title"] == "probe-custom"), "missing")')
check 'the direct client carries no decoration tag' \
    "$([ -z "$U_TAG" ] && echo 1 || echo 0)" "tag=${U_TAG:-missing}"
call "$HOOK.Focus" probe-custom
sleep 0.5
call "$HOOK.ShowWindowMenu" probe-custom
sleep 0.6
U_MENU_ITEM=$(field 'next(("yes" if "Fullscreen to Window" in m.get("items", []) else "no") for m in d.get("window_menus", []))')
check 'the untagged CSD window menu offers fullscreen to window' \
    "$([ "$U_MENU_ITEM" = yes ] && echo 1 || echo 0)" \
    "item=${U_MENU_ITEM:-missing}"
U_FRAME=$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-custom")')
check 'the menu creates a dormant mode frame for the untagged window' \
    "$([ "$U_FRAME" = 1 ] && echo 1 || echo 0)" "frames=$U_FRAME"
call "$HOOK.ActivateWindowMenuItem" 'Fullscreen to Window'
sleep 0.4
call "$HOOK.Key" 65307
sleep 0.2
check 'the untagged CSD menu turns the mode on' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'window-fullscreen .* on' && echo 1 || echo 0)"
call "$HOOK.SetFullscreen" probe-custom true
sleep 0.8
U_RECT=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-custom")')
check 'untagged CSD fullscreen to window keeps the window rect' \
    "$([ "$U_RECT" = "$UX $UY $UW $UH" ] && echo 1 || echo 0)" \
    "window=$U_RECT before=$UX $UY $UW $UH"
U_PANEL=$(field 'd.get("panel_visible")')
check 'the panel stays visible for an untagged CSD window-sized fullscreen' \
    "$([ "$U_PANEL" = True ] && echo 1 || echo 0)" \
    "panel=${U_PANEL:-unknown}"
call "$HOOK.WindowClose" probe-custom
sleep 0.4
stop_spawned "$UNTAGGED_W2W_PID"
UNTAGGED_W2W_PID=

else
    echo "   skip CSD fullscreen to window: needs Meta.ExternalConstraintInfo.set_rect (GNOME 51+)"
fi

echo "== fullscreen colour sampling =="
SCHEMA_DIR=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
GSETTINGS=(gsettings --schemadir "$SCHEMA_DIR")
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors true
wait_log_since "$LOG" "$MARK" 'colours [0-9]+ ' 4 || true
SAMPLER_PENDING=
wait_field SAMPLER_PENDING 3 \
    'next(f.get("sampler", {}).get("pending") for f in d["frames"] if f.get("title") == "probe-default")' \
    True || true
check 'sampling schedules a sample while the window is visible' \
    "$([ "$SAMPLER_PENDING" = True ] && echo 1 || echo 0)" \
    "pending=${SAMPLER_PENDING:-unknown}"
call "$HOOK.SetFullscreen" probe-default true
SAMPLER_PENDING=
wait_field SAMPLER_PENDING 3 \
    'next(f.get("sampler", {}).get("pending") for f in d["frames"] if f.get("title") == "probe-default")' \
    False || true
check 'fullscreen cancels colour sampling timers' \
    "$([ "$SAMPLER_PENDING" = False ] && echo 1 || echo 0)" \
    "pending=${SAMPLER_PENDING:-unknown}"
SAMPLER_DAMAGED=$(field 'next(f.get("sampler", {}).get("damaged") for f in d["frames"] if f.get("title") == "probe-default")')
check 'fullscreen drops the sampler damage handler' \
    "$([ "$SAMPLER_DAMAGED" = False ] && echo 1 || echo 0)" \
    "damaged=${SAMPLER_DAMAGED:-unknown}"
call "$HOOK.SetFullscreen" probe-default false
SAMPLER_PENDING=
wait_field SAMPLER_PENDING 3 \
    'next(f.get("sampler", {}).get("pending") for f in d["frames"] if f.get("title") == "probe-default")' \
    True || true
SAMPLER_DAMAGED=$(field 'next(f.get("sampler", {}).get("damaged") for f in d["frames"] if f.get("title") == "probe-default")')
check 'leaving fullscreen resumes colour sampling' \
    "$([ "$SAMPLER_PENDING" = True ] && [ "$SAMPLER_DAMAGED" = True ] &&
        echo 1 || echo 0)" \
    "pending=${SAMPLER_PENDING:-unknown} damaged=${SAMPLER_DAMAGED:-unknown}"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors false

finish_checks "$STATE"
