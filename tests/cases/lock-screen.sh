#!/bin/bash
# Lock-screen case: session mode transition, frame/chrome/effect redraw after
# unlock, and fullscreen-to-window survival across lock where supported.
#
# Preconditions: same private-shell theme fixture as the theme case; this case
# owns its shell and starts probe-default in the work area.
# Run directly with: SSD_FRAME_TEST_NAME=... tests/cases/lock-screen.sh
# Artifacts: $STATE/{shell.log,probe.log,env.sh}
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

fixture_init ssd-lock
fixture_prepare_theme_shell
fixture_launch_main_probe
fixture_wait_main_ready
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
SCHEMA_DIR=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
GSETTINGS=(gsettings --schemadir "$SCHEMA_DIR")

echo "== lock screen =="
# The extension stays enabled across the lock screen session mode; its
# content effect must keep painting without a resize recreating the buffer.
MARK=$(wc -l < "$LOG")
call "$HOOK.SetLocked" true
sleep 0.6
LOCK_MODE=$(field 'd.get("session_mode")')
LOCK_WINDOWS=$(field 'd.get("window_group_visible")')
check 'locking enters the unlock-dialog session mode' \
    "$([ "$LOCK_MODE" = unlock-dialog ] && echo 1 || echo 0)" \
    "mode=${LOCK_MODE:-unknown}"
check 'the lock screen hides the window group' \
    "$([ "$LOCK_WINDOWS" = False ] && echo 1 || echo 0)" \
    "visible=${LOCK_WINDOWS:-unknown}"
call "$HOOK.SetLocked" false
sleep 0.8
check 'unlocking returns to the user session mode' \
    "$(field '1 if d.get("session_mode") == "user" and d.get("window_group_visible") else 0')"
check 'the extension stays enabled across the lock screen' \
    "$(! tail -n +$((MARK + 1)) "$LOG" |
        grep -q '\[window-tweaks\] disabled' && echo 1 || echo 0)"
LOCK_FRAME=$(field 'next("%s %s %d" % ("yes" if f.get("visible") else "no", f.get("window_fullscreen"), f.get("shadow_layers", 0)) for f in d["frames"] if f.get("title") == "probe-default")')
read -r LOCK_VISIBLE _ LOCK_SHADOW <<<"$LOCK_FRAME"
check 'the frame and chrome return after unlock' \
    "$([ "$LOCK_VISIBLE" = yes ] && [ "$LOCK_SHADOW" -gt 0 ] && echo 1 || echo 0)" \
    "frame=$LOCK_FRAME"
LOCK_EFFECT=$(field 'next((w.get("effect_state") or {}) for w in d["windows"] if w["title"] == "probe-default")')
LOCK_EFFECT_OK=$(python3 - "$LOCK_EFFECT" <<'PYEOF'
import ast, sys
state = ast.literal_eval(sys.argv[1])
print(1 if state and state.get('enabled') and state.get('buffers', 0) > 0 else 0)
PYEOF
)
check 'the content effect repaints after unlock' \
    "$LOCK_EFFECT_OK" "effect=${LOCK_EFFECT:-none}"
LOCK_RADII=$(field 'next(("|".join(str(round(float(x))) for x in w.get("content_radii", [])) for w in d["windows"] if w["title"] == "probe-default"), "")')
check 'the unlocked content keeps its rounded corners' \
    "$([ -n "$LOCK_RADII" ] && [ "$LOCK_RADII" != '0|0|0|0' ] && echo 1 || echo 0)" \
    "radii=${LOCK_RADII:-none}"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks corner-shape squircle
sleep 0.5
call "$HOOK.SetLocked" true
sleep 0.6
call "$HOOK.SetLocked" false
sleep 0.8
LOCK_CLIP=$(field 'next(("%s %d" % (e.get("corner_style"), e.get("buffers", 0))) for w in d.get("windows", []) if w.get("title") == "probe-default" for e in [w.get("effect_state")] if e)')
check 'the squircle window mask repaints after unlock' \
    "$(printf '%s' "$LOCK_CLIP" |
        grep -qE '^squircle [1-9][0-9]*$' && echo 1 || echo 0)" \
    "clip=${LOCK_CLIP:-none}"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks corner-shape round
sleep 0.4

if [ "$HAS_EXTERNAL_CONSTRAINT" = 1 ]; then
# Fullscreen-to-window must survive the lock screen too, not just the effect.
call "$HOOK.ShowWindowMenu" probe-default
sleep 0.3
call "$HOOK.ActivateWindowMenuItem" 'Fullscreen to Window'
sleep 0.3
call "$HOOK.Key" 65307
sleep 0.2
call "$HOOK.SetFullscreen" probe-default true
sleep 0.7
W2W_LOCK_RECT=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
call "$HOOK.SetLocked" true
sleep 0.6
call "$HOOK.SetLocked" false
sleep 0.8
W2W_LOCK_MODE=$(field 'next((f.get("window_fullscreen") for f in d["frames"] if f.get("title") == "probe-default"), None)')
W2W_LOCK_VISIBLE=$(field 'next(("yes" if f.get("visible") else "no") for f in d["frames"] if f.get("title") == "probe-default")')
W2W_LOCK_RECT2=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
W2W_LOCK_EFFECT=$(field 'd["windows"][0].get("effect_count", -1)')
check 'fullscreen to window survives the lock screen' \
    "$([ "$W2W_LOCK_MODE" = True ] && [ "$W2W_LOCK_VISIBLE" = yes ] &&
        echo 1 || echo 0)" "mode=${W2W_LOCK_MODE:-unknown} frame=${W2W_LOCK_VISIBLE:-unknown}"
check 'the locked fullscreen window keeps its rect' \
    "$([ "$W2W_LOCK_RECT2" = "$W2W_LOCK_RECT" ] && echo 1 || echo 0)" \
    "window=$W2W_LOCK_RECT2 before=$W2W_LOCK_RECT"
check 'fullscreen to window keeps its content effect after unlock' \
    "$([ "${W2W_LOCK_EFFECT:-0}" -ge 1 ] && echo 1 || echo 0)" \
    "effects=${W2W_LOCK_EFFECT:-unknown}"
call "$HOOK.SetFullscreen" probe-default false
sleep 0.6
call "$HOOK.ShowWindowMenu" probe-default
sleep 0.3
call "$HOOK.ActivateWindowMenuItem" 'Fullscreen to Window'
sleep 0.3
call "$HOOK.Key" 65307
sleep 0.2
call "$HOOK.WindowMove" probe-default "$X" "$Y"
sleep 0.4

else
    echo "   skip fullscreen to window lock-screen checks"
fi

finish_checks "$STATE"
