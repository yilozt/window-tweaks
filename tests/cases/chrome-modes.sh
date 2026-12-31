#!/bin/bash
# Chrome-modes case: settings, decoration layout, per-app chrome rules,
# compact/sliding/hover-capsule/hover-transparent modes, reduced motion, colour
# sampling, photo-top sampling and sampled sidebar partition.
#
# Preconditions: same private-shell theme fixture as the theme case; this case
# owns its shell and starts probe-default in the work area before assertions.
# Shared state between colour sampling/photo/sidebar checks is intentional and
# kept in this one case group.
# Run directly with: SSD_FRAME_TEST_NAME=... tests/cases/chrome-modes.sh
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

fixture_init ssd-chrome
fixture_prepare_theme_shell
fixture_launch_main_probe
fixture_wait_main_ready
THEME_BAR=$(field 'next((f.get("titlebar_height") for f in d.get("frames", []) if f.get("title") == "probe-default"), 0)')
SETUP_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
OLD_Y=$((SETUP_Y - THEME_BAR))
GTK_CSS=$STATE/config/gtk-4.0/gtk.css

echo "== settings =="
SCHEMA_DIR=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
GSETTINGS=(gsettings --schemadir "$SCHEMA_DIR")
BASE_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks titlebar-height 31
sleep 0.5
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the titlebar height setting moves the client' \
    "$([ "$NEW_Y" = $((BASE_Y - (THEME_BAR - 31))) ] && echo 1 || echo 0)" "y=$NEW_Y"
"${GSETTINGS[@]}" reset org.gnome.shell.extensions.window-tweaks titlebar-height
sleep 0.5
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'restoring the titlebar height restores the client' \
    "$([ "$NEW_Y" = "$BASE_Y" ] && echo 1 || echo 0)" "y=$NEW_Y"

"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks show-icon false
sleep 0.4
ICON_HIDDEN=$(field 'next((f.get("icon_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'turning the window icon off hides the titlebar icon' \
    "$([ "$ICON_HIDDEN" = False ] && echo 1 || echo 0)" \
    "icon=${ICON_HIDDEN:-unknown}"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks show-icon true
sleep 0.4
ICON_BACK=$(field 'next((f.get("icon_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'turning the window icon back on restores the titlebar icon' \
    "$([ "$ICON_BACK" = True ] && echo 1 || echo 0)" \
    "icon=${ICON_BACK:-unknown}"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks app-rules \
    '[{"glob":"*SsdProbeTest*","chrome":"none"}]'
sleep 0.6
check 'an app rule can drop the chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'drop .* rule' && echo 1 || echo 0)"
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'dropping the chrome releases the reserved strip' \
    "$([ "$NEW_Y" = $((BASE_Y - THEME_BAR)) ] && echo 1 || echo 0)" "y=$NEW_Y"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks app-rules '[]'
sleep 0.7
check 'removing the rule decorates the window again' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 're-decorating reserves the strip again' \
    "$([ "$NEW_Y" = "$BASE_Y" ] && echo 1 || echo 0)" "y=$NEW_Y"

# The corner-radius setting overrides the theme CSS radius, and resetting it
# falls back to the gtk.css radius.
cp "$GTK_CSS" "$GTK_CSS.radius"
python3 - "$GTK_CSS" <<'PY_RADIUS'
import sys
path = sys.argv[1]
text = open(path, encoding='utf-8').read()
text = text.replace('    --window-radius: var(--ssd-radius);\n', '')
text = text.replace(
    'window.csd { border-radius: 4px 6px 16px 20px; box-shadow: var(--ssd-shadow); }',
    'window.csd { box-shadow: var(--ssd-shadow); }')
open(path, 'w', encoding='utf-8').write(text)
PY_RADIUS
sleep 0.9
DEFAULT_RADII=$(field 'next(("|".join(str(round(float(x))) for x in w.get("content_radii", [])) for w in d["windows"] if w["title"] == "probe-default"), "")')
check 'without a gtk.css radius the window uses libadwaita' \
    "$([ "$DEFAULT_RADII" = "$ADW_DEFAULT_RADIUS|$ADW_DEFAULT_RADIUS|$ADW_DEFAULT_RADIUS|$ADW_DEFAULT_RADIUS" ] &&
        echo 1 || echo 0)" "radii=${DEFAULT_RADII:-none}"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks corner-radius 26
sleep 0.5
CUSTOM_RADII=$(field 'next(("|".join(str(round(float(x))) for x in w.get("content_radii", [])) for w in d["windows"] if w["title"] == "probe-default"), "")')
CUSTOM_TITLE=$(field 'next((f.get("titlebar_style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'the corner radius setting reaches the window' \
    "$([ "$CUSTOM_RADII" = '26|26|26|26' ] &&
        printf '%s' "$CUSTOM_TITLE" | grep -qF 'border-radius: 26px 26px 0 0' &&
        echo 1 || echo 0)" \
    "radii=${CUSTOM_RADII:-none} titlebar=${CUSTOM_TITLE:-none}"
mv "$GTK_CSS.radius" "$GTK_CSS"
sleep 0.9
OVERRIDE_RADII=$(field 'next(("|".join(str(round(float(x))) for x in w.get("content_radii", [])) for w in d["windows"] if w["title"] == "probe-default"), "")')
OVERRIDE_TITLE=$(field 'next((f.get("titlebar_style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'a custom corner radius setting overrides the gtk.css radius' \
    "$([ "$OVERRIDE_RADII" = '26|26|26|26' ] &&
        printf '%s' "$OVERRIDE_TITLE" | grep -qF 'border-radius: 26px 26px 0 0' &&
        echo 1 || echo 0)" \
    "radii=${OVERRIDE_RADII:-none} titlebar=${OVERRIDE_TITLE:-none}"
"${GSETTINGS[@]}" reset org.gnome.shell.extensions.window-tweaks corner-radius
sleep 0.9
CSS_RADII=$(field 'next(("|".join(str(round(float(x))) for x in w.get("content_radii", [])) for w in d["windows"] if w["title"] == "probe-default"), "")')
CSS_TITLE=$(field 'next((f.get("titlebar_style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'resetting the corner radius returns to the gtk.css radius' \
    "$([ "$CSS_RADII" = '4|6|16|20' ] &&
        printf '%s' "$CSS_TITLE" | grep -qF 'border-radius: 4px 6px 0 0' &&
        echo 1 || echo 0)" \
    "radii=${CSS_RADII:-none} titlebar=${CSS_TITLE:-none}"

echo "== corner shape =="
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks \
    corner-shape squircle
sleep 0.7
SHAPE_CHROME=$(field 'next(f.get("chrome", {}).get("corner_style") for f in d.get("frames", []) if f.get("title") == "probe-default")')
SHAPE_EFFECT=$(field 'next(w.get("effect_state", {}).get("corner_style") for w in d.get("windows", []) if w.get("title") == "probe-default")')
SHAPE_TITLE=$(field 'next(f.get("titlebar_style", "") for f in d.get("frames", []) if f.get("title") == "probe-default")')
check 'the corner shape reaches the chrome shader' \
    "$([ "$SHAPE_CHROME" = squircle ] && echo 1 || echo 0)" \
    "chrome=${SHAPE_CHROME:-none}"
check 'the corner shape reaches the content shader' \
    "$([ "$SHAPE_EFFECT" = squircle ] && echo 1 || echo 0)" \
    "effect=${SHAPE_EFFECT:-none}"
check 'the squircle titlebar drops its circular CSS radius' \
    "$(printf '%s' "$SHAPE_TITLE" | grep -qF 'border-radius: 0;' && echo 1 || echo 0)" \
    "titlebar=${SHAPE_TITLE:-none}"
SHAPE_MASK=$(field "next(('ok' if e and len(e['radii']) == 4 and e['radii'][0] == 6 and e['radii'][1] == 9 and len(e['window']) == 2 and e['window'][1] > e['actor'][1] and e['window'][1] >= 2 * e['radii'][0] else 'no') for w in d.get('windows', []) if w.get('title') == 'probe-default' for e in [w.get('effect_window')])")
check 'the squircle window mask covers the full window with scaled radii' \
    "$([ "$SHAPE_MASK" = ok ] && echo 1 || echo 0)" \
    "mask=${SHAPE_MASK:-$(field "next(str(w.get('effect_window')) for w in d.get('windows', []) if w.get('title') == 'probe-default')")}"
SHAPE_EFFECT_RADII=$(field 'next("|".join(str(round(float(x))) for x in w.get("effect_window", {}).get("radii", [])) for w in d.get("windows", []) if w.get("title") == "probe-default")')
check 'the squircle window mask uses all four scaled corner radii' \
    "$([ "$SHAPE_EFFECT_RADII" = '6|9|24|30' ] && echo 1 || echo 0)" \
    "radii=${SHAPE_EFFECT_RADII:-none}"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks \
    corner-shape continuous
sleep 0.7
CONT_CHROME=$(field 'next(f.get("chrome", {}).get("corner_style") for f in d.get("frames", []) if f.get("title") == "probe-default")')
CONT_EFFECT=$(field 'next(w.get("effect_state", {}).get("corner_style") for w in d.get("windows", []) if w.get("title") == "probe-default")')
CONT_TITLE=$(field 'next(f.get("titlebar_style", "") for f in d.get("frames", []) if f.get("title") == "probe-default")')
check 'the continuous corner shape reaches both shaders' \
    "$([ "$CONT_CHROME" = continuous ] && [ "$CONT_EFFECT" = continuous ] &&
        printf '%s' "$CONT_TITLE" | grep -qF 'border-radius: 0;' &&
        echo 1 || echo 0)" \
    "chrome=${CONT_CHROME:-none} effect=${CONT_EFFECT:-none} titlebar=${CONT_TITLE:-none}"
CONT_MASK=$(field "next(('ok' if e and len(e['radii']) == 4 and abs(e['radii'][0] - 6.11466) < 0.01 and abs(e['radii'][1] - 9.17199) < 0.01 and len(e['window']) == 2 and e['window'][1] > e['actor'][1] and e['window'][1] >= 2 * e['radii'][0] else 'no') for w in d.get('windows', []) if w.get('title') == 'probe-default' for e in [w.get('effect_window')])")
check 'the continuous window mask covers the full window with scaled radii' \
    "$([ "$CONT_MASK" = ok ] && echo 1 || echo 0)" \
    "mask=${CONT_MASK:-$(field "next(str(w.get('effect_window')) for w in d.get('windows', []) if w.get('title') == 'probe-default')")}"
CONT_EFFECT_RADII=$(field 'next("|".join(str(round(float(x))) for x in w.get("effect_window", {}).get("radii", [])) for w in d.get("windows", []) if w.get("title") == "probe-default")')
check 'the continuous window mask uses all four scaled corner radii' \
    "$([ "$CONT_EFFECT_RADII" = '6|9|24|31' ] && echo 1 || echo 0)" \
    "radii=${CONT_EFFECT_RADII:-none}"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks \
    corner-shape round
sleep 0.7
ROUND_CHROME=$(field 'next(f.get("chrome", {}).get("corner_style") for f in d.get("frames", []) if f.get("title") == "probe-default")')
ROUND_EFFECT=$(field 'next(w.get("effect_state", {}).get("corner_style") for w in d.get("windows", []) if w.get("title") == "probe-default")')
ROUND_TITLE=$(field 'next(f.get("titlebar_style", "") for f in d.get("frames", []) if f.get("title") == "probe-default")')
check 'switching the corner shape back restores round shaders' \
    "$([ "$ROUND_CHROME" = round ] && [ "$ROUND_EFFECT" = round ] &&
        printf '%s' "$ROUND_TITLE" | grep -qF 'border-radius: 4px 6px 0 0' &&
        echo 1 || echo 0)" \
    "chrome=${ROUND_CHROME:-none} effect=${ROUND_EFFECT:-none} titlebar=${ROUND_TITLE:-none}"

echo "== decoration layout =="
MARK=$(wc -l < "$LOG")
gsettings set org.gnome.desktop.wm.preferences button-layout \
    'close,minimize:appmenu'
sleep 0.7
LAYOUT_BUTTONS=$(field '"|".join(next((f["buttons"] for f in d.get("frames", []) if f["title"] == "probe-default"), []))')
LAYOUT_CONTROLS_X=$(field 'next((f.get("controls_x") for f in d.get("frames", []) if f["title"] == "probe-default"), -1)')
LAYOUT_ICON_X=$(field 'next((f.get("icon_x") for f in d.get("frames", []) if f["title"] == "probe-default"), -1)')
LAYOUT_TITLE_X=$(field 'next((f.get("title_x") for f in d.get("frames", []) if f["title"] == "probe-default"), -1)')
check 'the user layout keeps only its two controls' \
    "$([ "$LAYOUT_BUTTONS" = 'Close|Minimize' ] && echo 1 || echo 0)" \
    "buttons=${LAYOUT_BUTTONS:-none}"
check 'the controls take the layout start side' \
    "$([ "$LAYOUT_CONTROLS_X" -ge 0 ] && [ "$LAYOUT_CONTROLS_X" -lt "$LAYOUT_ICON_X" ] &&
        echo 1 || echo 0)" \
    "controls=$LAYOUT_CONTROLS_X icon=$LAYOUT_ICON_X"
check 'the title sits between the controls and the icon' \
    "$([ "$LAYOUT_TITLE_X" -gt "$LAYOUT_CONTROLS_X" ] &&
       [ "$LAYOUT_TITLE_X" -lt "$LAYOUT_ICON_X" ] && echo 1 || echo 0)" \
    "title=$LAYOUT_TITLE_X controls=$LAYOUT_CONTROLS_X icon=$LAYOUT_ICON_X"
check 'a button-layout change is logged' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'button-layout "close,minimize:appmenu"' && echo 1 || echo 0)"
cp "$GTK_CSS" "$GTK_CSS.layout"
cat >> "$GTK_CSS" <<'CSS'
windowcontrols { padding: 0 9px; margin: 0 0 0 7px; }
CSS
sleep 0.8
LAYOUT_ICON_GAP=$(field 'next((f["titlebar_x"] + f["titlebar_width"] - (f["icon_x"] + f["icon_width"]) for f in d.get("frames", []) if f["title"] == "probe-default"), -1)')
LAYOUT_CONTROLS_GAP=$(field 'next((min(b["x"] for b in f["button_rects"]) - f["titlebar_x"] for f in d.get("frames", []) if f["title"] == "probe-default" and f["button_rects"]), -1)')
LAYOUT_GAP_DIFF=$((LAYOUT_ICON_GAP - LAYOUT_CONTROLS_GAP))
check 'the icon margin mirrors the inset of the controls on the other side' \
    "$([ "$LAYOUT_ICON_GAP" -ge 0 ] && [ "$LAYOUT_GAP_DIFF" -ge -1 ] &&
       [ "$LAYOUT_GAP_DIFF" -le 1 ] && echo 1 || echo 0)" \
    "icon=$LAYOUT_ICON_GAP controls=$LAYOUT_CONTROLS_GAP"
mv "$GTK_CSS.layout" "$GTK_CSS"
sleep 0.8
gsettings set org.gnome.desktop.wm.preferences button-layout \
    'appmenu:minimize,maximize,close'
sleep 0.7
LAYOUT_BUTTONS=$(field '"|".join(next((f["buttons"] for f in d.get("frames", []) if f["title"] == "probe-default"), []))')
LAYOUT_CONTROLS_X=$(field 'next((f.get("controls_x") for f in d.get("frames", []) if f["title"] == "probe-default"), -1)')
LAYOUT_ICON_X=$(field 'next((f.get("icon_x") for f in d.get("frames", []) if f["title"] == "probe-default"), -1)')
check 'the default layout restores the three controls' \
    "$([ "$LAYOUT_BUTTONS" = 'Minimize|Maximize|Close' ] && echo 1 || echo 0)" \
    "buttons=${LAYOUT_BUTTONS:-none}"
check 'the default layout puts the icon first' \
    "$([ "$LAYOUT_ICON_X" -ge 0 ] && [ "$LAYOUT_ICON_X" -lt "$LAYOUT_CONTROLS_X" ] &&
        echo 1 || echo 0)" \
    "icon=$LAYOUT_ICON_X controls=$LAYOUT_CONTROLS_X"

echo "== per-app chrome mode =="
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks app-rules \
    '[{"glob":"*SsdProbeTest*","chrome":"border"}]'
sleep 0.7
check 'an app rule can switch the chrome mode' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'chrome .* border' &&
        echo 1 || echo 0)"
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the per-app border reserves the slim titlebar strip' \
    "$([ "$NEW_Y" = $((OLD_Y + 16)) ] && echo 1 || echo 0)" \
    "y=$NEW_Y expected=$((OLD_Y + 16))"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks app-rules '[]'
sleep 0.7
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'removing the per-app mode reserves the strip again' \
    "$([ "$NEW_Y" = "$BASE_Y" ] && echo 1 || echo 0)" "y=$NEW_Y"

echo "== compact titlebar mode =="
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks chrome-mode border
sleep 0.7
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the compact titlebar reserves a 16 px strip' \
    "$([ -n "$OLD_Y" ] && [ "$NEW_Y" = $((OLD_Y + 16)) ] &&
        echo 1 || echo 0)" \
    "y=$NEW_Y expected=$((OLD_Y + 16))"
check 'the frame switches to the border chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'chrome .* border' && echo 1 || echo 0)"
check 'the compact titlebar draws the theme shadow' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'shadow [0-9]+ (focus|backdrop) .* layers=[1-9]' && echo 1 || echo 0)"
BORDER_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", [])), None)')
BORDER_H=$(field 'next((f.get("titlebar_height") for f in d.get("frames", [])), 0)')
BORDER_W=$(field 'next((f.get("titlebar_width") for f in d.get("frames", [])), 0)')
BORDER_X=$(field 'next((f.get("titlebar_x") for f in d.get("frames", [])), -1)')
BX=$(field 'd["windows"][0]["frame_rect"]["x"]')
BY=$(field 'd["windows"][0]["frame_rect"]["y"]')
BW=$(field 'd["windows"][0]["frame_rect"]["width"]')
check 'the compact titlebar is always visible, full width and 16 px tall' \
    "$([ "$BORDER_BAR" = True ] && [ "$BORDER_H" = 16 ] &&
        [ "$BORDER_W" -gt 0 ] && echo 1 || echo 0)" \
    "visible=$BORDER_BAR height=$BORDER_H width=$BORDER_W"
check 'the compact titlebar sits at the top of the window' \
    "$([ "$BORDER_X" = "$BX" ] && [ "$BORDER_W" = "$BW" ] &&
        echo 1 || echo 0)" \
    "x=$BORDER_X width=$BORDER_W window=$BX,$BW"
COMPACT_HIDDEN=$(field 'next(("yes" if not f.get("title_visible", False) and not f.get("icon_visible", False) and all(b.get("visible") is False for b in f.get("button_rects", [])) and f.get("dots_visible") and f.get("dot_count") == 3 else "no") for f in d["frames"] if f["title"] == "probe-default")')
check 'the compact titlebar hides the title, icon and buttons and shows three dots' \
    "$([ "$COMPACT_HIDDEN" = yes ] && echo 1 || echo 0)" \
    "hidden=$COMPACT_HIDDEN"
COMPACT_DOTS=$(field 'next(("yes" if f.get("dots_visible") and f.get("dot_count") == 3 and abs((f.get("dots_x", 0) + f.get("dots_width", 0) / 2) - (f["titlebar_x"] + f["titlebar_width"] / 2)) <= 2 and all(r["x"] >= f["titlebar_x"] and r["x"] + r["width"] <= f["titlebar_x"] + f["titlebar_width"] and r["y"] >= f.get("titlebar_stage_y", 0) and r["y"] + r["height"] <= f.get("titlebar_stage_y", 0) + f["titlebar_height"] for r in f.get("dot_rects", [])) else "no") for f in d["frames"] if f["title"] == "probe-default")')
check 'the compact titlebar draws three centred drag dots inside it' \
    "$([ "$COMPACT_DOTS" = yes ] && echo 1 || echo 0)" \
    "dots=$COMPACT_DOTS"
call "$HOOK.CaptureStage" "$STATE/chrome-border.png"

# A corner radius taller than the 16 px strip must clip both the titlebar
# and the client against the full outer rounded window, not the strip or
# the client rectangle.
"${GSETTINGS[@]}" set \
    org.gnome.shell.extensions.window-tweaks corner-radius 32
sleep 0.6
CORNER_RADII=$(field 'next(("|".join(str(round(float(x))) for x in w.get("content_radii", [])) for w in d["windows"] if w["title"] == "probe-default"), "")')
CORNER_TITLE=$(field 'next((f.get("titlebar_style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
CORNER_BACKDROP=$(field 'next(("visible=%s below=%s style=%s" % (f.get("titlebar_backdrop", {}).get("visible"), f.get("titlebar_backdrop", {}).get("below_titlebar"), f.get("titlebar_backdrop", {}).get("style", ""))) for f in d.get("frames", []) if f.get("title") == "probe-default")')
check 'a tall corner radius clips the compact strip content' \
    "$([ "$CORNER_RADII" = '32|32|32|32' ] &&
        printf '%s' "$CORNER_TITLE" | grep -qF 'border-radius: 32px 32px 0 0' &&
        printf '%s' "$CORNER_TITLE" | grep -qF 'background-color: transparent;' &&
        printf '%s' "$CORNER_BACKDROP" | grep -qF 'visible=True below=True' &&
        echo 1 || echo 0)" \
    "radii=${CORNER_RADII:-none} titlebar=${CORNER_TITLE:-none} backdrop=${CORNER_BACKDROP:-none}"
call "$HOOK.CaptureStage" "$STATE/chrome-border-radius.png"
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((BX + BW / 2))" "$((BY - 8))"
call "$HOOK.PointerButton" 1 true
sleep 0.1
call "$HOOK.PointerButton" 1 false
wait_log_since "$LOG" "$MARK" 'compact popup .* open' 2 || true
check 'clicking the compact dots opens the window-actions popup' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'compact popup .* open' && echo 1 || echo 0)"
call "$HOOK.Key" 65307
wait_log_since "$LOG" "$MARK" 'compact popup .* close' 2 || true
check 'Escape closes the compact popup' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'compact popup .* close' && echo 1 || echo 0)"
check 'the compact titlebar keeps the desktop outside the tall corner' \
    "$(shot_check avoid "$STATE/chrome-border-radius.png" \
        "$((BX + 8))" "$((BY - 8))" 122 31 31 24 && echo 1 || echo 0)" \
    "pixel=$((BX + 8)),$((BY - 8))"
check 'the compact corner clips the client outside the tall corner' \
    "$(shot_check avoid "$STATE/chrome-border-radius.png" \
        "$((BX + 2))" "$((BY + 4))" 36 52 71 24 && echo 1 || echo 0)" \
    "pixel=$((BX + 2)),$((BY + 4))"
"${GSETTINGS[@]}" reset \
    org.gnome.shell.extensions.window-tweaks corner-radius
sleep 0.6

call "$HOOK.PointerMove" "$((BX + BW / 2))" "$((BY + 200))"
sleep 0.4
BORDER_STILL=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", [])), None)')
check 'the compact titlebar stays visible with the pointer away' \
    "$([ "$BORDER_STILL" = True ] && echo 1 || echo 0)" \
    "visible=$BORDER_STILL"
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((BX + BW / 2))" "$((BY - 8))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((BX + BW / 2 + 60))" "$((BY - 8))"
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.5
MOVED_X=$(field 'd["windows"][0]["frame_rect"]["x"]')
check 'dragging the compact titlebar moves the window' \
    "$([ $((MOVED_X - BX)) -ge 50 ] && [ $((MOVED_X - BX)) -le 70 ] &&
       echo 1 || echo 0)" "dx=$((MOVED_X - BX))"
BORDER_STILL=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", [])), None)')
check 'the compact titlebar remains visible after dragging' \
    "$([ "$BORDER_STILL" = True ] && echo 1 || echo 0)" \
    "visible=$BORDER_STILL"

echo "== compact overlay mode =="
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks app-rules \
    '[{"glob":"*SsdProbeTest*","chrome":"compact-overlay","autoHide":false}]'
sleep 0.8
check 'the compact overlay uses the transparent overlay chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'chrome .* compact-overlay' && echo 1 || echo 0)"
CO_GEOMETRY=$(field 'next(("ok" if f.get("titlebar_visible") and f.get("titlebar_height") == 16 and f.get("titlebar_width") == w["frame_rect"]["width"] and f.get("titlebar_stage_y") == w["frame_rect"]["y"] and f.get("dots_visible") and f.get("dot_count") == 3 and not f.get("title_visible") and not f.get("icon_visible") and all(not b.get("visible") for b in f.get("button_rects", [])) else "no") for f in d.get("frames", []) if f.get("title") == "probe-default" for w in d.get("windows", []) if w.get("title") == "probe-default")')
check 'the compact overlay draws the slim dotted strip over the client' \
    "$([ "$CO_GEOMETRY" = ok ] && echo 1 || echo 0)" \
    "geometry=${CO_GEOMETRY:-missing} bar=$(field 'next(str((f.get("titlebar_visible"), f.get("titlebar_height"), f.get("titlebar_stage_y"), f.get("dots_visible"), f.get("dot_count"))) for f in d.get("frames", []) if f.get("title") == "probe-default")')"
call "$HOOK.CaptureStage" "$STATE/chrome-compact-overlay.png"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks app-rules '[]'
sleep 0.8

echo "== sliding titlebar mode =="
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks corner-shape squircle
sleep 0.5
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks chrome-mode sliding
sleep 0.7
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the sliding chrome drops the reserved strip' \
    "$([ -n "$OLD_Y" ] && [ "$NEW_Y" = "$OLD_Y" ] && echo 1 || echo 0)" \
    "y=$NEW_Y expected=${OLD_Y:-unknown}"
check 'the frame switches to the sliding chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'chrome .* sliding' && echo 1 || echo 0)"
SLIDING_CLIP=$(field 'next((f.get("clip") for f in d.get("frames", [])), None)')
check 'the sliding frame clips the retracted titlebar' \
    "$([ "$SLIDING_CLIP" = True ] && echo 1 || echo 0)" "clip=$SLIDING_CLIP"
SLIDING_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", [])), None)')
check 'the retracted sliding titlebar is hidden' \
    "$([ "$SLIDING_BAR" = False ] && echo 1 || echo 0)" "visible=$SLIDING_BAR"
SLIDING_BACKDROP=$(field "next(('ok' if not (f.get('titlebar_backdrop') or {}).get('visible') else 'no') for f in d.get('frames', []) if f.get('title') == 'probe-default')")
check 'the retracted sliding mode hides the titlebar backdrop' \
    "$([ "$SLIDING_BACKDROP" = ok ] && echo 1 || echo 0)" \
    "backdrop=${SLIDING_BACKDROP:-missing}"
SLIDING_STYLE=$(field 'next(f.get("titlebar_style", "") for f in d.get("frames", []) if f.get("title") == "probe-default")')
check 'the sliding titlebar keeps its background while clipped' \
    "$(printf '%s' "$SLIDING_STYLE" | grep -qF 'background-color: transparent' && echo 0 || echo 1)" \
    "style=${SLIDING_STYLE:-none}"

SX=$(field 'd["windows"][0]["frame_rect"]["x"]')
SY=$(field 'd["windows"][0]["frame_rect"]["y"]')
SW=$(field 'd["windows"][0]["frame_rect"]["width"]')
SH=$(field 'd["windows"][0]["frame_rect"]["height"]')
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((SX + SW / 2))" "$((SY + 2))"
sleep 0.5
check 'hovering the top edge slides the titlebar out' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'slide .* open' && echo 1 || echo 0)"
check 'the sliding bar floats over the content' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* overlay' && echo 1 || echo 0)"
SLIDE_CORNER=$(field "next(('ok' if not f.get('frame_effects') and (w.get('effect_state') or {}).get('corner_style') == 'squircle' and (w.get('effect_state') or {}).get('buffers', 0) > 0 else 'no') for f in d.get('frames', []) if f.get('title') == 'probe-default' for w in d.get('windows', []) if w.get('title') == 'probe-default')")
check 'the sliding squircle window is masked once by the content effect' \
    "$([ "$SLIDE_CORNER" = ok ] && echo 1 || echo 0)" \
    "corner=${SLIDE_CORNER:-missing} effects=$(field "next(str(f.get('frame_effects')) for f in d.get('frames', []) if f.get('title') == 'probe-default')")"
SLIDE_BELOW=$(field 'next((f.get("below") for f in d.get("frames", []) if f["title"] == "probe-default"), None)')
check 'the sliding bar is stacked above its client' \
    "$([ "$SLIDE_BELOW" = probe-default ] && echo 1 || echo 0)" \
    "below=${SLIDE_BELOW:-none}"
SLIDE_CHROME=$(field 'next("%d %d %d %d" % (f["chrome"]["frame"]["x"], f["chrome"]["frame"]["y"], f["chrome"]["frame"]["width"], f["chrome"]["frame"]["height"]) for f in d["frames"] if f["title"] == "probe-default" and f.get("chrome") and f["chrome"].get("frame"))')
check 'the sliding bar keeps the compact outline around the window' \
    "$([ "$SLIDE_CHROME" = "$((SX - 1)) $((SY - 1)) $((SW + 2)) $((SH + 2))" ] &&
        echo 1 || echo 0)" \
    "chrome=$SLIDE_CHROME expected=$((SX - 1)) $((SY - 1)) $((SW + 2)) $((SH + 2))"
call "$HOOK.CaptureStage" "$STATE/chrome-sliding.png"

TOP_X=$((SX + SW / 2))
TOP_Y=$((SY + 19))
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$TOP_X" "$TOP_Y"
sleep 0.1
call "$HOOK.PointerClick" "$TOP_X" "$TOP_Y" 3
sleep 0.5
check 'right clicking the revealed sliding bar opens the window menu' \
    "$([ "$(field 'len(d.get("window_menus", []))')" = 1 ] &&
        echo 1 || echo 0)"
call "$HOOK.Key" 65307 # Escape closes the popup before the drag below.
sleep 0.4
check 'Escape closes the window menu on the sliding bar' \
    "$([ "$(field 'len(d.get("window_menus", []))')" = 0 ] &&
        echo 1 || echo 0)"
call "$HOOK.PointerMove" "$TOP_X" "$TOP_Y"
sleep 0.4
TOP_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'the sliding bar stays open after the window menu closes' \
    "$([ "$TOP_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${TOP_BAR:-unknown}"
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((TOP_X + 40))" "$TOP_Y"
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.5
TOP_MOVED_X=$(field 'd["windows"][0]["frame_rect"]["x"]')
TOP_MOVED_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
TOP_MOVED_H=$(field 'd["windows"][0]["frame_rect"]["height"]')
check 'dragging the top edge of the revealed bar moves the window' \
    "$([ $((TOP_MOVED_X - SX)) -ge 30 ] &&
        [ $((TOP_MOVED_X - SX)) -le 50 ] &&
        [ "$TOP_MOVED_Y" = "$SY" ] && [ "$TOP_MOVED_H" = "$SH" ] &&
        echo 1 || echo 0)" \
    "dx=$((TOP_MOVED_X - SX)) dy=$((TOP_MOVED_Y - SY)) height=$TOP_MOVED_H expected=$SH"
check 'the top edge drag keeps the managed frame grab' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'handoff ' &&
        echo 0 || echo 1)"
SX=$TOP_MOVED_X
SW=$(field 'd["windows"][0]["frame_rect"]["width"]')

MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((SX + SW / 2))" "$((SY + 19))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((SX + SW / 2 + 60))" "$((SY + 19))"
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.5
SLID_X=$(field 'd["windows"][0]["frame_rect"]["x"]')
SLID_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
SLID_W=$(field 'd["windows"][0]["frame_rect"]["width"]')
check 'the revealed bar drags the window' \
    "$([ $((SLID_X - SX)) -ge 50 ] && [ $((SLID_X - SX)) -le 70 ] && \
        [ "$SLID_Y" = "$SY" ] && echo 1 || echo 0)" \
    "dx=$((SLID_X - SX)) dy=$((SLID_Y - SY))"

MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((SLID_X + SLID_W / 2))" "$((SLID_Y + 200))"
sleep 0.6
check 'leaving the bar slides it away' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'slide .* close' && echo 1 || echo 0)"

echo "== reduced motion =="
MARK=$(wc -l < "$LOG")
gsettings set org.gnome.desktop.interface enable-animations false
sleep 0.3
call "$HOOK.PointerMove" "$((SLID_X + SLID_W / 2))" "$((SLID_Y + 2))"
sleep 0.3
check 'reduced motion opens the sliding bar at once' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'slide .* open instant' && echo 1 || echo 0)"
call "$HOOK.PointerMove" "$((SLID_X + SLID_W / 2))" "$((SLID_Y + 200))"
sleep 0.3
check 'reduced motion retracts the bar at once' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'slide .* close instant' && echo 1 || echo 0)"
gsettings set org.gnome.desktop.interface enable-animations true
sleep 0.3
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks corner-shape round
sleep 0.5

echo "== hover capsule mode =="
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks chrome-mode capsule
sleep 0.7
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the hover capsule drops the reserved strip' \
    "$([ "$NEW_Y" = "$SLID_Y" ] && echo 1 || echo 0)" \
    "y=$NEW_Y expected=$SLID_Y"
check 'the frame switches to the hover capsule' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'chrome .* capsule' && echo 1 || echo 0)"
check 'the capsule draws the compact outline and theme shadow' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'shadow [0-9]+ border .* layers=[1-9]' && echo 1 || echo 0)"

MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((SLID_X + SLID_W / 2))" "$((SLID_Y + 2))"
sleep 0.5
check 'hovering the top edge opens the capsule' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'capsule .* open' && echo 1 || echo 0)"
CAPSULE_PILL_X=$(field 'next(f["controls_pill"]["x"] + f["controls_pill"]["width"] // 2 for f in d["frames"] if f["title"] == "probe-default" and f.get("controls_pill") and f["controls_pill"]["visible"])')
CAPSULE_PILL_TOP=$(field 'next(f["controls_pill"]["y"] for f in d["frames"] if f["title"] == "probe-default" and f.get("controls_pill") and f["controls_pill"]["visible"])')
CAPSULE_PILL_Y=$(field 'next(f["controls_pill"]["y"] + f["controls_pill"]["height"] // 2 for f in d["frames"] if f["title"] == "probe-default" and f.get("controls_pill") and f["controls_pill"]["visible"])')
check 'the capsule controls pill is laid out on screen' \
    "$([ -n "$CAPSULE_PILL_X" ] && [ -n "$CAPSULE_PILL_TOP" ] && [ -n "$CAPSULE_PILL_Y" ] && echo 1 || echo 0)" \
    "pill=${CAPSULE_PILL_X:-?},${CAPSULE_PILL_TOP:-?},${CAPSULE_PILL_Y:-?}"
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$CAPSULE_PILL_X" "$((CAPSULE_PILL_TOP - 1))"
sleep 0.3
check 'the capsule stays open while crossing the gap to its pills' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'capsule .* close' && echo 0 || echo 1)"
call "$HOOK.PointerMove" "$CAPSULE_PILL_X" "$CAPSULE_PILL_Y"
sleep 0.3
check 'the capsule stays open over the controls pill' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'capsule .* close' && echo 0 || echo 1)"
CAPSULE_SPLIT=$(field 'next(("yes" if f.get("title_pill") and f.get("controls_pill") and f["title_pill"]["visible"] and f["controls_pill"]["visible"] and f["title_pill"]["width"] > 0 and f["controls_pill"]["width"] > 0 and f["title_pill"]["x"] <= f.get("icon_x", -1) and f.get("icon_x", -1) + f.get("icon_width", 0) <= f["title_pill"]["x"] + f["title_pill"]["width"] and f["title_pill"]["x"] <= f.get("title_x", -1) and f.get("title_x", -1) + f.get("title_width", 0) <= f["title_pill"]["x"] + f["title_pill"]["width"] and f["controls_pill"]["x"] >= f["title_pill"]["x"] + f["title_pill"]["width"] and len(f.get("button_rects", [])) > 0 and all(b.get("visible") and b["x"] >= f["controls_pill"]["x"] and b["x"] + b["width"] <= f["controls_pill"]["x"] + f["controls_pill"]["width"] for b in f.get("button_rects", [])) else "no") for f in d["frames"] if f["title"] == "probe-default")')
check 'the capsule splits into a title pill and a window-controls pill' \
    "$([ "$CAPSULE_SPLIT" = yes ] && echo 1 || echo 0)" \
    "split=$CAPSULE_SPLIT"
CAPSULE_SIDES=$(field 'next(("yes" if f.get("title_pill") and f.get("controls_pill") and 8 <= f["title_pill"]["x"] - w["frame_rect"]["x"] <= 12 and 8 <= (w["frame_rect"]["x"] + w["frame_rect"]["width"]) - (f["controls_pill"]["x"] + f["controls_pill"]["width"]) <= 12 and f["controls_pill"]["x"] - (f["title_pill"]["x"] + f["title_pill"]["width"]) >= 24 else "no") for f in d["frames"] if f["title"] == "probe-default" for w in d["windows"] if w.get("title") == "probe-default")')
check 'the title and controls pills sit against the two sides of the window' \
    "$([ "$CAPSULE_SIDES" = yes ] && echo 1 || echo 0)" \
    "sides=$CAPSULE_SIDES"
CAPSULE_TITLE=$(field 'next(("yes" if f.get("title_pill") and f.get("app") and f["app"]["visible"] and f["app"]["text"] and f["app"]["x"] >= f["title_pill"]["x"] and f["app"]["x"] + f["app"]["width"] <= f["title_pill"]["x"] + f["title_pill"]["width"] and f["app"]["y"] > f.get("title_y", 0) and f["app"]["x"] >= f["icon_x"] + f["icon_width"] else "no") for f in d["frames"] if f["title"] == "probe-default")')
check 'the title pill shows the icon beside the title over the application name' \
    "$([ "$CAPSULE_TITLE" = yes ] && echo 1 || echo 0)" \
    "content=$CAPSULE_TITLE"
CAPSULE_SIZED=$(field 'next(("yes" if f.get("title_pill") and f.get("controls_pill") and f["title_pill"]["width"] < w["frame_rect"]["width"] // 2 and f["controls_pill"]["width"] < w["frame_rect"]["width"] // 2 else "no") for f in d["frames"] if f["title"] == "probe-default" for w in d["windows"] if w.get("title") == "probe-default")')
check 'the capsule pills are sized to their own contents' \
    "$([ "$CAPSULE_SIZED" = yes ] && echo 1 || echo 0)" \
    "sized=$CAPSULE_SIZED"
call "$HOOK.CaptureStage" "$STATE/chrome-capsule.png"
CAPSULE_PILL_H=$(field 'next(f["controls_pill"]["height"] for f in d["frames"] if f["title"] == "probe-default" and f.get("controls_pill") and f["controls_pill"]["visible"])')
CAPSULE_TITLE_X=$(field 'next(f["title_pill"]["x"] + f["title_pill"]["width"] // 2 for f in d["frames"] if f["title"] == "probe-default" and f.get("title_pill") and f["title_pill"]["visible"])')
CAPSULE_TITLE_TOP=$(field 'next(f["title_pill"]["y"] for f in d["frames"] if f["title"] == "probe-default" and f.get("title_pill") and f["title_pill"]["visible"])')
check 'the capsule pill fill covers its interior' \
    "$(shot_check pixel "$STATE/chrome-capsule.png" \
        "$CAPSULE_PILL_X" "$((CAPSULE_PILL_TOP + 4))" 122 31 31 3 &&
        shot_check pixel "$STATE/chrome-capsule.png" \
        "$CAPSULE_TITLE_X" "$((CAPSULE_TITLE_TOP + 4))" 122 31 31 3 &&
        echo 1 || echo 0)"
check 'the capsule pill outline draws above its fill' \
    "$(shot_check pixel "$STATE/chrome-capsule.png" \
        "$CAPSULE_PILL_X" "$CAPSULE_PILL_TOP" 110 28 28 4 &&
        echo 1 || echo 0)"
check 'the capsule shadow stays visible below an opaque pill' \
    "$(shot_check avoid "$STATE/chrome-capsule.png" \
        "$CAPSULE_PILL_X" "$((CAPSULE_PILL_TOP + CAPSULE_PILL_H + 2))" \
        36 52 71 4 && echo 1 || echo 0)" \
    "pill=${CAPSULE_PILL_X:-?},${CAPSULE_PILL_TOP:-?},${CAPSULE_PILL_H:-?}"

MARK=$(wc -l < "$LOG")
CAPSULE_DRAG_X=$((SLID_X + SLID_W / 2))
CAPSULE_DRAG_Y=$((SLID_Y + 19))
call "$HOOK.PointerMove" "$CAPSULE_DRAG_X" "$CAPSULE_DRAG_Y"
sleep 0.2
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((CAPSULE_DRAG_X + 40))" "$((CAPSULE_DRAG_Y + 24))"
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.5
CAPSULE_NEW_X=$(field 'd["windows"][0]["frame_rect"]["x"]')
CAPSULE_NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'dragging the capsule top trigger strip moves the window' \
    "$([ $((CAPSULE_NEW_X - SLID_X)) -ge 38 ] && \
        [ $((CAPSULE_NEW_X - SLID_X)) -le 42 ] && \
        [ $((CAPSULE_NEW_Y - SLID_Y)) -ge 22 ] && \
        [ $((CAPSULE_NEW_Y - SLID_Y)) -le 26 ] && echo 1 || echo 0)" \
    "dx=$((CAPSULE_NEW_X - SLID_X)) dy=$((CAPSULE_NEW_Y - SLID_Y))"
SLID_X=$CAPSULE_NEW_X
SLID_Y=$CAPSULE_NEW_Y

MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((SLID_X + SLID_W / 2))" "$((SLID_Y + 200))"
sleep 0.5
check 'leaving the capsule closes it' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'capsule .* close' && echo 1 || echo 0)"

echo "== hover transparent mode =="
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks chrome-mode hover-transparent
sleep 0.7
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the transparent chrome drops the reserved strip' \
    "$([ "$NEW_Y" = "$SLID_Y" ] && echo 1 || echo 0)" \
    "y=$NEW_Y expected=$SLID_Y"
check 'the frame switches to the hover transparent chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'chrome .* hover-transparent' && echo 1 || echo 0)"
HT_BELOW=$(field 'next((f.get("below") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'the transparent frame sits above its client' \
    "$([ "$HT_BELOW" = probe-default ] && echo 1 || echo 0)" \
    "below=${HT_BELOW:-none}"
HT_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'the hover transparent titlebar starts hidden' \
    "$([ "$HT_BAR" = False ] && echo 1 || echo 0)" \
    "titlebar_visible=${HT_BAR:-unknown}"
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((SLID_X + SLID_W / 2))" "$((SLID_Y + 5))"
sleep 0.3
check 'the transparent titlebar ignores the area below its trigger' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'transparent .* open' && echo 0 || echo 1)"

MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((SLID_X + SLID_W / 2))" "$((SLID_Y + 2))"
sleep 0.5
check 'hovering the top edge opens the transparent titlebar' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'transparent .* open' && echo 1 || echo 0)"
HT_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
HT_X=$(field 'next((f.get("titlebar_x") for f in d.get("frames", []) if f.get("title") == "probe-default"), -1)')
HT_W=$(field 'next((f.get("titlebar_width") for f in d.get("frames", []) if f.get("title") == "probe-default"), 0)')
HT_STYLE=$(field 'next((f.get("titlebar_style", "") for f in d.get("frames", []) if f.get("title") == "probe-default"), "")')
check 'the transparent titlebar covers the window width' \
    "$([ "$HT_BAR" = True ] && [ "$HT_X" = "$SLID_X" ] &&
        [ "$HT_W" = "$SLID_W" ] && echo 1 || echo 0)" \
    "visible=${HT_BAR:-none} x=$HT_X width=$HT_W window=$SLID_X,$SLID_W"
check 'the transparent titlebar has a transparent background' \
    "$(printf '%s' "$HT_STYLE" | grep -qF 'background-color: transparent' &&
        echo 1 || echo 0)" "$HT_STYLE"
call "$HOOK.CaptureStage" "$STATE/chrome-hover-transparent.png"

MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((SLID_X + SLID_W / 2))" "$((SLID_Y + 200))"
sleep 0.5
check 'leaving the transparent titlebar hides it' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'transparent .* close' && echo 1 || echo 0)"
HT_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'the transparent titlebar is hidden after leaving' \
    "$([ "$HT_BAR" = False ] && echo 1 || echo 0)" \
    "titlebar_visible=${HT_BAR:-unknown}"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks chrome-mode always
sleep 0.7
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'switching back from the transparent bar reserves the titlebar strip' \
    "$([ "$NEW_Y" = $((SLID_Y + THEME_BAR)) ] && echo 1 || echo 0)" "y=$NEW_Y"
check 'the always chrome is back' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'chrome .* always' && echo 1 || echo 0)"
ALWAYS_Y=$NEW_Y

echo "== colour sampling =="
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors true
wait_log_since "$LOG" "$MARK" 'colours .* rgb=' 4 || true
SAMPLE=$(tail -n +$((MARK + 1)) "$LOG" |
    sed -n 's/.*colours [0-9]* .* rgb=\([0-9]*\),\([0-9]*\),\([0-9]*\).*/\1 \2 \3/p' |
    tail -n 1)
read -r CR CG CB <<<"$SAMPLE"
check 'the window content is sampled' \
    "$([ -n "$SAMPLE" ] && echo 1 || echo 0)" "rgb=${SAMPLE:-none}"
check 'the sample is the client dark blue' \
    "$([ -n "$SAMPLE" ] && [ "$CB" -gt "$CG" ] && [ "$CG" -gt "$CR" ] && \
        [ "$CB" -lt 128 ] && echo 1 || echo 0)" "rgb=${SAMPLE:-none}"
check 'dark content picks the dark chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'colours .* dark rgb=' && echo 1 || echo 0)"
check 'the sampled titlebar colour is logged' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'colours [0-9]+ #[0-9a-f]{6} dark rgb=[0-9]+,[0-9]+,[0-9]+ fg=#[0-9a-f]{6}' &&
        echo 1 || echo 0)"
# This fixture is in the light Shell scheme, but its dark blue sampled titlebar
# is dark, so it must take the dark theme's full border set: the #ff00ff
# outline and both the green and blue hard shadow rings.
wait_log_since "$LOG" "$MARK" \
    'shadow [0-9]+ (focus|backdrop) ring=#ff00ff layers=2' 1 || true
SAMPLED_OUTLINE=$(field 'next((f.get("chrome", {}).get("outline_css", "") for f in d["frames"] if f["title"] == "probe-default"), "")')
SAMPLED_SHADOWS=$(field 'next((len(f.get("chrome", {}).get("shadows", [])) for f in d["frames"] if f["title"] == "probe-default"), 0)')
check 'a dark sampled titlebar takes the dark theme border set' \
    "$([ "$SAMPLED_OUTLINE" = '#ff00ff' ] && [ "$SAMPLED_SHADOWS" = 2 ] &&
        echo 1 || echo 0)" "outline=$SAMPLED_OUTLINE shadows=$SAMPLED_SHADOWS"
check 'the dark theme draws both of its hard border rings' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'shadow [0-9]+ (focus|backdrop) ring=#ff00ff layers=2' &&
        echo 1 || echo 0)"
check 'the sampled top strip is logged as uniform' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'colours .* uniform=yes' && echo 1 || echo 0)"
check 'a static titlebar has no motion between samples' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'colours .* motion=0\.00' && echo 1 || echo 0)"
check 'only the middle band of the window top edge is sampled' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'colours .* strip=4' && echo 1 || echo 0)"
check 'the top strip is reduced by the shader' \
    "$(grep -qF '[window-tweaks] strip shader ready' "$LOG" &&
        echo 1 || echo 0)"
SAMPLE_FRAME_H=$(field 'next((f.get("height") for f in d.get("frames", []) if f["title"] == "probe-default"), 0)')
SAMPLE_FRAME_BAR=$(field 'next((f.get("titlebar_height") for f in d.get("frames", []) if f["title"] == "probe-default"), 0)')
SAMPLE_BAR_OVERLAP=$(field 'next((f.get("titlebar_overlap", 0) for f in d.get("frames", []) if f["title"] == "probe-default"), 0)')
SAMPLE_WIN_H=$(field 'd["windows"][0]["frame_rect"]["height"]')
SAMPLE_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the reserved titlebar overlaps the content by 1 px' \
    "$([ "$SAMPLE_BAR_OVERLAP" = 1 ] && echo 1 || echo 0)" \
    "overlap=${SAMPLE_BAR_OVERLAP:-none}"
SAMPLE_ACTOR_H=$(field 'next((f.get("titlebar_actor_height") for f in d.get("frames", []) if f["title"] == "probe-default"), 0)')
SAMPLE_OVERLAP_STYLE=$(field 'next((f.get("titlebar_style", "") for f in d.get("frames", []) if f["title"] == "probe-default"), "")')
check 'the sampled titlebar covers the overlap with the sampled colour' \
    "$([ "$SAMPLE_ACTOR_H" = $((SAMPLE_FRAME_BAR + SAMPLE_BAR_OVERLAP)) ] &&
        printf '%s' "$SAMPLE_OVERLAP_STYLE" | grep -qF 'background-color: #' &&
        echo 1 || echo 0)" \
    "bar=$SAMPLE_FRAME_BAR actor=$SAMPLE_ACTOR_H overlap=$SAMPLE_BAR_OVERLAP style=$SAMPLE_OVERLAP_STYLE"
check 'sampling still reserves the titlebar strip' \
    "$([ "$SAMPLE_Y" = "$ALWAYS_Y" ] && echo 1 || echo 0)" \
    "y=$SAMPLE_Y reserved=$ALWAYS_Y"
check 'the sampled frame covers the bar and the client' \
    "$([ "$SAMPLE_FRAME_H" = $((SAMPLE_WIN_H + SAMPLE_FRAME_BAR)) ] &&
        echo 1 || echo 0)" \
    "frame=$SAMPLE_FRAME_H window=$SAMPLE_WIN_H bar=$SAMPLE_FRAME_BAR"
check 'the sampled titlebar draws no separator' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -F '[window-tweaks] titlebar ' | grep -q 'shade=none' &&
        echo 1 || echo 0)"

SAMPLE_CSS=$(field 'next((f.get("titlebar_css", "") for f in d.get("frames", []) if f["title"] == "probe-default"), "")')
SAMPLE_SURFACE=$(field 'next((f.get("titlebar_surface") for f in d.get("frames", []) if f["title"] == "probe-default"), None)')
check 'the sampled titlebar paints its background through the GPU surface, not St CSS' \
    "$([ "$SAMPLE_SURFACE" != None ] && [ "$SAMPLE_SURFACE" != null ] &&
        printf '%s' "$SAMPLE_CSS" | grep -qF 'background-color: transparent' &&
        ! printf '%s' "$SAMPLE_CSS" | grep -qF 'background-color: #' &&
        echo 1 || echo 0)" \
    "css=$SAMPLE_CSS surface=$SAMPLE_SURFACE"
SAMPLE_SAMPLED_FILL=$(field 'next((f.get("titlebar_surface", {}).get("sampled_fill", 0) for f in d.get("frames", []) if f["title"] == "probe-default"), 0)')
SAMPLE_SAMPLE_MODE=$(field 'next((f.get("titlebar_surface", {}).get("shader_sampled_mode", -1) for f in d.get("frames", []) if f["title"] == "probe-default"), -1)')
SAMPLE_BOUND=$(field 'next((f.get("titlebar_surface", {}).get("bound_sample", False) for f in d.get("frames", []) if f["title"] == "probe-default"), False)')
SAMPLE_GPU=$(field 'next((f.get("gpu_sample") for f in d.get("frames", []) if f["title"] == "probe-default"), None)')
check 'the sampled titlebar uses the GPU top-band average texture' \
    "$([ "$SAMPLE_GPU" != None ] && [ "$SAMPLE_GPU" != null ] &&
        [ "$SAMPLE_BOUND" = True ] && [ "$SAMPLE_SAMPLED_FILL" = 1 ] &&
        [ "$SAMPLE_SAMPLE_MODE" = 1 ] && echo 1 || echo 0)" \
    "gpu=$SAMPLE_GPU fill=$SAMPLE_SAMPLED_FILL mode=$SAMPLE_SAMPLE_MODE bound=$SAMPLE_BOUND"

# The shadow layers used to be children of the frame: St paints a shadow's
# interior too, so they tinted the whole content. They live below the client
# now; a content pixel must be the client's own colour.
call "$HOOK.CaptureStage" "$STATE/sampled.png"
read -r WIN_X WIN_Y WIN_W WIN_H <<<"$(info | python3 -c '
import json, sys
d = json.load(sys.stdin)
r = next(w["frame_rect"] for w in d["windows"] if w["title"] == "probe-default")
print(r["x"], r["y"], r["width"], r["height"])
')"
SHOT_X=$((WIN_X + WIN_W / 5))
SHOT_Y=$((WIN_Y + WIN_H / 4))
check 'the sampled frame does not shade the content' \
    "$(shot_check pixel "$STATE/sampled.png" "$SHOT_X" "$SHOT_Y" 36 52 71 6 &&
        echo 1 || echo 0)" "pixel=$SHOT_X,$SHOT_Y"
SHOT_X=$((WIN_X + WIN_W * 4 / 5))
check 'the sampled shadow stays below the client' \
    "$(shot_check pixel "$STATE/sampled.png" "$SHOT_X" "$SHOT_Y" 36 52 71 6 &&
        echo 1 || echo 0)" "pixel=$SHOT_X,$SHOT_Y"

# No timer wakes the Shell while the window is idle: after the sample
# settles, the readback count stays unchanged.
sleep 0.5
IDLE_SAMPLES_BEFORE=$(field 'next(f.get("sampler", {}).get("samples", 0) for f in d["frames"] if f.get("title") == "probe-default")')
sleep 1.2
IDLE_SAMPLES_AFTER=$(field 'next(f.get("sampler", {}).get("samples", 0) for f in d["frames"] if f.get("title") == "probe-default")')
check 'an idle window is not sampled on a timer' \
    "$([ -n "$IDLE_SAMPLES_BEFORE" ] &&
        [ "$IDLE_SAMPLES_AFTER" = "$IDLE_SAMPLES_BEFORE" ] &&
        echo 1 || echo 0)" \
    "samples=$IDLE_SAMPLES_BEFORE->${IDLE_SAMPLES_AFTER:-unknown}"

# Restart the sampling with a fresh readback first: an overdue retry must not
# win the race between the client repaint and the 50 ms coalesced damage
# sample, or the source=damage line would never be logged.
MARK=$(wc -l < "$LOG")
TOKEN=$("${GSETTINGS[@]}" get org.gnome.shell.extensions.window-tweaks resample-colors)
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks resample-colors \
    $((TOKEN + 1))
wait_log_since "$LOG" "$MARK" 'colours .* rgb=' 2 || true

# Surface damage drives a coalesced sample: change the client's top-edge
# colour and wait for a sample that carries source=damage. The generous window
# covers the client's own poll/commit delay on a loaded CI runner.
MARK=$(wc -l < "$LOG")
START_NS=$(date +%s%N)
rm -f "$STATE/recolor"
touch "$STATE/recolor"
RECOLORED=0
DAMAGE_MS=-1
if wait_log_since "$LOG" "$MARK" \
    'colours [0-9]+ #e8b84a .* uniform=yes.*source=damage' 2; then
    END_NS=$(date +%s%N)
    DAMAGE_MS=$(( (END_NS - START_NS) / 1000000 ))
    RECOLORED=1
fi
check 'surface damage refreshes the sampled colours in real time' \
    "$([ "$RECOLORED" = 1 ] && echo 1 || echo 0)" "ms=$DAMAGE_MS"
# The yellow top edge is a light sampled titlebar, so it switches to the light
# theme border set: the white 7% outline and the single green hard ring.
wait_log_since "$LOG" "$MARK" \
    'shadow [0-9]+ (focus|backdrop) ring=rgba\(255, 255, 255, 0\.07\) layers=1' 1 || true
check 'a light sampled titlebar takes the light theme border set' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'shadow [0-9]+ (focus|backdrop) ring=rgba\(255, 255, 255, 0\.07\) layers=1' &&
        echo 1 || echo 0)"

MARK=$(wc -l < "$LOG")
TOKEN=$("${GSETTINGS[@]}" get org.gnome.shell.extensions.window-tweaks resample-colors)
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks resample-colors \
    $((TOKEN + 1))
wait_log_since "$LOG" "$MARK" 'colours .* rgb=' 4 || true
check 'refreshing the sample reads the window again' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* rgb=' && echo 1 || echo 0)"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks app-rules \
    '[{"glob":"*SsdProbeTest*","chrome":"full","colors":false}]'
wait_log_since "$LOG" "$MARK" 'colours .* off' 4 || true
check 'an app rule can opt out of colour sampling' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* off' && echo 1 || echo 0)"
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the colour opt-out keeps the reserved strip' \
    "$([ "$NEW_Y" = "$SAMPLE_Y" ] && echo 1 || echo 0)" \
    "y=$NEW_Y sampled=$SAMPLE_Y"

MARK=$(wc -l < "$LOG")
TOKEN=$("${GSETTINGS[@]}" get org.gnome.shell.extensions.window-tweaks resample-colors)
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks resample-colors \
    $((TOKEN + 1))
sleep 0.7
check 'a colour refresh leaves an opted-out window alone' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* rgb=' && echo 0 || echo 1)"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks app-rules '[]'
wait_log_since "$LOG" "$MARK" 'colours .* rgb=' 4 || true
check 'removing the rule samples the window again' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* rgb=' && echo 1 || echo 0)"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors false
wait_log_since "$LOG" "$MARK" 'colours .* off' 2 || true
wait_log_since "$LOG" "$MARK" \
    'shadow [0-9]+ (focus|backdrop) ring=rgba\(255, 255, 255, 0\.07\)' 2 ||
    true
check 'turning sampling off restores the theme colours' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* off' && echo 1 || echo 0)"
check 'turning sampling off restores the libadwaita rim' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'shadow [0-9]+ (focus|backdrop) ring=rgba\(255, 255, 255, 0\.07\)' &&
        echo 1 || echo 0)"

echo "== sampled photo top =="
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors true
spawn_group env WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    SSD_DECORATION_TEST_SINGLE=1 SSD_DECORATION_TEST_STAY=1 \
    SSD_DECORATION_TEST_PHOTO=1 SSD_DECORATION_TEST_NAME=probe-photo \
    "$CLIENT" >"$STATE/probe-photo.log" 2>&1
PHOTO_PROXY_PID=$SPAWNED_PID
wait_field_ge WINDOWS 10 'len(d["windows"])' 2 || true
wait_field WINDOWS 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-photo")' 1 || true
call "$HOOK.WindowMove" probe-photo 620 140
sleep 0.6
wait_log_since "$LOG" "$MARK" 'colours .* uniform=no' 6 || true
call "$HOOK.SetOverview" false
call "$HOOK.Focus" probe-photo
sleep 0.8
RIM_VISIBLE=$(field 'next((f["rim"]["visible"] for f in d.get("frames", []) if f["title"] == "probe-photo" and f.get("rim")), False)')
check 'the window outline is visible over the client' \
    "$([ "$RIM_VISIBLE" = True ] && echo 1 || echo 0)" \
    "visible=${RIM_VISIBLE:-none}"
PHOTO_WIN=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-photo")')
read -r _ PHOTO_Y _ PHOTO_H <<<"$PHOTO_WIN"
PHOTO_FRAME=$(field 'next("%d %d %d %d %d" % (f["x"], f["y"], f["width"], f["height"], f["titlebar_height"]) for f in d["frames"] if f["title"] == "probe-photo")')
read -r _PHOTO_FX PHOTO_FY _PHOTO_FW PHOTO_FH PHOTO_BAR <<<"$PHOTO_FRAME"
check 'a photo top keeps the reserved titlebar strip' \
    "$([ "$PHOTO_FY" = $((PHOTO_Y - PHOTO_BAR)) ] &&
        [ "$PHOTO_FH" = $((PHOTO_H + PHOTO_BAR)) ] && echo 1 || echo 0)" \
    "frame=$PHOTO_FY+$PHOTO_FH window=$PHOTO_Y+$PHOTO_H bar=$PHOTO_BAR"
check 'the photo top is sampled as non-uniform' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'colours .* uniform=no' && echo 1 || echo 0)"
check 'only the middle band of the photo top edge is sampled' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'colours .* strip=4' && echo 1 || echo 0)"
PHOTO_STYLE=$(field 'next((f.get("titlebar_style", "") for f in d["frames"] if f["title"] == "probe-photo"), "")')
PHOTO_SAMPLE=$(tail -n +$((MARK + 1)) "$LOG" |
    grep -E 'colours [0-9]+ #[0-9a-f]{6} .* uniform=no' | tail -n 1)
PHOTO_BG=$(printf '%s\n' "$PHOTO_SAMPLE" |
    sed -n 's/.*colours [0-9]* \(#[0-9a-f]\{6\}\) .*/\1/p')
PHOTO_TONE=$(printf '%s\n' "$PHOTO_SAMPLE" |
    sed -n 's/.*colours [0-9]* #[0-9a-f]\{6\} \(dark\|light\) .*/\1/p')
check 'a non-uniform photo top tints the titlebar with its sampled colour' \
    "$([ -n "$PHOTO_BG" ] && [ "$PHOTO_BG" != '#7a1f1f' ] &&
        printf '%s' "$PHOTO_STYLE" | grep -qF "background-color: $PHOTO_BG" &&
        echo 1 || echo 0)" \
    "bg=$PHOTO_BG tone=$PHOTO_TONE style=$PHOTO_STYLE"
check 'the photo titlebar follows the sampled brightness' \
    "$([ "$PHOTO_TONE" = dark ] &&
        printf '%s' "$PHOTO_STYLE" | grep -qF 'color: #ffffff' &&
        echo 1 || echo 0)" \
    "tone=$PHOTO_TONE style=$PHOTO_STYLE"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors false
sleep 0.7
PHOTO_WIN_OFF=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-photo")')
PHOTO_FRAME_OFF=$(field 'next("%d %d %d %d" % (f["x"], f["y"], f["width"], f["height"]) for f in d["frames"] if f["title"] == "probe-photo")')
check 'turning sampling off keeps the photo window in place' \
    "$([ "$PHOTO_WIN_OFF" = "$PHOTO_WIN" ] && [ "$PHOTO_FRAME_OFF" = "$_PHOTO_FX $PHOTO_FY $_PHOTO_FW $PHOTO_FH" ] &&
        echo 1 || echo 0)" \
    "window=$PHOTO_WIN_OFF frame=$PHOTO_FRAME_OFF before=$PHOTO_WIN"

"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors true
sleep 0.7
PHOTO_WIN_ON=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-photo")')
PHOTO_FRAME_ON=$(field 'next("%d %d %d %d" % (f["x"], f["y"], f["width"], f["height"]) for f in d["frames"] if f["title"] == "probe-photo")')
check 'turning sampling on keeps the photo window in place' \
    "$([ "$PHOTO_WIN_ON" = "$PHOTO_WIN" ] && [ "$PHOTO_FRAME_ON" = "$_PHOTO_FX $PHOTO_FY $_PHOTO_FW $PHOTO_FH" ] &&
        echo 1 || echo 0)" \
    "window=$PHOTO_WIN_ON frame=$PHOTO_FRAME_ON before=$PHOTO_WIN"

# A half-tiled photo window owns its tile state; sampling must not move its
# client and the reserved always mode keeps the titlebar visible.
call "$HOOK.Focus" probe-photo
call "$HOOK.ShowWindowMenu" probe-photo
sleep 0.5
call "$HOOK.ActivateWindowMenuItem" 'Tile Left'
call "$HOOK.Key" 65307
sleep 0.8
PHOTO_TILE_STATE=$(field 'next((f.get("tile_state") for f in d.get("frames", []) if f.get("title") == "probe-photo"), "none")')
check 'the photo window enters the owned left tile from the menu' \
    "$([ "$PHOTO_TILE_STATE" = left ] && echo 1 || echo 0)" \
    "tile_state=${PHOTO_TILE_STATE:-none}"
PHOTO_TILE_FLAGS=$(field 'next("%s %s" % (w["maximized_horizontally"], w["maximized_vertically"]) for w in d["windows"] if w["title"] == "probe-photo")')
check 'the photo tile clears Mutter maximize flags' \
    "$([ "$PHOTO_TILE_FLAGS" = 'False False' ] && echo 1 || echo 0)" \
    "flags=${PHOTO_TILE_FLAGS:-unknown}"
PHOTO_TILE=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-photo")')
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors false
sleep 0.5
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors true
sleep 0.7
PHOTO_TILE_ON=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-photo")')
check 'sampling does not move a tiled photo window' \
    "$([ "$PHOTO_TILE_ON" = "$PHOTO_TILE" ] && echo 1 || echo 0)" \
    "tile=$PHOTO_TILE sampled=$PHOTO_TILE_ON"
PHOTO_TILE_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-photo"), None)')
check 'a sampled tiled window keeps its reserved titlebar' \
    "$([ "$PHOTO_TILE_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${PHOTO_TILE_BAR:-unknown}"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors false
sleep 0.5
call "$HOOK.ShowWindowMenu" probe-photo
sleep 0.5
call "$HOOK.ActivateWindowMenuItem" 'Tile Left'
call "$HOOK.Key" 65307
sleep 0.8
PHOTO_RESTORED=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-photo")')
check 'un-tiling keeps the reserved photo position' \
    "$([ "$PHOTO_RESTORED" = "$PHOTO_WIN" ] && echo 1 || echo 0)" \
    "reserved=$PHOTO_WIN restored=$PHOTO_RESTORED"
call "$HOOK.WindowClose" probe-photo
sleep 0.4
stop_spawned "$PHOTO_PROXY_PID"
PHOTO_PROXY_PID=
WINDOWS=1
wait_field WINDOWS 3 'len(d["windows"])' 1 || true
: "$WINDOWS"
: "$WINDOWS"

echo "== sampled translucent top =="
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors true
sleep 0.4
MARK=$(wc -l < "$LOG")
spawn_group env -u SSD_DECORATION_TEST_RECOLOR_FILE \
    WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    SSD_DECORATION_TEST_SINGLE=1 SSD_DECORATION_TEST_STAY=1 \
    SSD_DECORATION_TEST_TRANSLUCENT=1 \
    SSD_DECORATION_TEST_NAME=probe-translucent \
    "$CLIENT" >"$STATE/probe-translucent.log" 2>&1
TRANSLUCENT_PROXY_PID=$SPAWNED_PID
wait_field_ge WINDOWS 10 'len(d["windows"])' 2 || true
wait_field WINDOWS 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-translucent")' 1 || true
call "$HOOK.WindowMove" probe-translucent 620 140
call "$HOOK.SetOverview" false
call "$HOOK.Focus" probe-translucent
wait_field_ge TRANSLUCENT_REV 5 \
    'next(f.get("gpu_sample", {}).get("revision", 0) for f in d.get("frames", []) if f.get("title") == "probe-translucent")' 1 || true
sleep 0.8
wait_log_since "$LOG" "$MARK" \
    'colours .* uniform=yes .*alpha=0\.50' 8 || true
TRANSLUCENT_SAMPLE=$(tail -n +$((MARK + 1)) "$LOG" |
    grep -E 'colours .* uniform=yes .*alpha=0\.50' | tail -n 1)
check 'a translucent top is sampled as uniform with its alpha' \
    "$([ -n "$TRANSLUCENT_SAMPLE" ] && echo 1 || echo 0)" \
    "sample=${TRANSLUCENT_SAMPLE:-none}"
TRANSLUCENT_COLOR=$(printf '%s\n' "$TRANSLUCENT_SAMPLE" |
    sed -n 's/.*colours [0-9]* \(#[0-9a-f]\{6\}\).*/\1/p')
TRANSLUCENT_NEAR=0
if [ -n "$TRANSLUCENT_COLOR" ]; then
    TR=$((16#${TRANSLUCENT_COLOR:1:2}))
    TG=$((16#${TRANSLUCENT_COLOR:3:2}))
    TB=$((16#${TRANSLUCENT_COLOR:5:2}))
    if [ "$TR" -ge 34 ] && [ "$TR" -le 38 ] &&
        [ "$TG" -ge 50 ] && [ "$TG" -le 54 ] &&
        [ "$TB" -ge 69 ] && [ "$TB" -le 73 ]; then
        TRANSLUCENT_NEAR=1
    fi
fi
check 'a translucent top keeps its unpremultiplied colour' \
    "$TRANSLUCENT_NEAR" "colour=${TRANSLUCENT_COLOR:-none}"
TRANSLUCENT_STYLE=$(field 'next((f.get("titlebar_style", "") for f in d.get("frames", []) if f.get("title") == "probe-translucent"), "")')
check 'a translucent top tints the titlebar with its sampled colour' \
    "$([ -n "$TRANSLUCENT_COLOR" ] &&
        printf '%s' "$TRANSLUCENT_STYLE" |
        grep -qF "background-color: $TRANSLUCENT_COLOR" && echo 1 || echo 0)" \
    "$TRANSLUCENT_STYLE"
call "$HOOK.CaptureStage" "$STATE/translucent.png"
TRANSLUCENT_BAR=$(field 'next("%d %d %d %d" % (f.get("titlebar_x", 0), f.get("titlebar_stage_y", 0), f.get("titlebar_width", 0), f.get("titlebar_height", 0)) for f in d.get("frames", []) if f["title"] == "probe-translucent")')
read -r TRANSLUCENT_X TRANSLUCENT_Y TRANSLUCENT_W TRANSLUCENT_H <<<"$TRANSLUCENT_BAR"
TRANSLUCENT_PX=$((TRANSLUCENT_X + TRANSLUCENT_W / 4))
TRANSLUCENT_PY=$((TRANSLUCENT_Y + TRANSLUCENT_H / 2))
check 'the blurred translucent titlebar paints the raw sampled colour' \
    "$(shot_check pixel "$STATE/translucent.png" \
        "$TRANSLUCENT_PX" "$TRANSLUCENT_PY" 36 52 71 8 &&
        echo 1 || echo 0)" \
    "pixel=$TRANSLUCENT_PX,$TRANSLUCENT_PY bar=$TRANSLUCENT_BAR"
TRANSLUCENT_GPU_BEFORE=$(field 'next(f.get("gpu_sample", {}).get("revision", 0) for f in d.get("frames", []) if f["title"] == "probe-translucent")')
sleep 0.8
TRANSLUCENT_GPU_AFTER=$(field 'next(f.get("gpu_sample", {}).get("revision", 0) for f in d.get("frames", []) if f["title"] == "probe-translucent")')
check 'an idle translucent titlebar does not recapture GPU samples' \
    "$([ -n "$TRANSLUCENT_GPU_BEFORE" ] &&
        [ "$TRANSLUCENT_GPU_BEFORE" -ge 1 ] &&
        [ "$TRANSLUCENT_GPU_AFTER" = "$TRANSLUCENT_GPU_BEFORE" ] &&
        echo 1 || echo 0)" \
    "revision=$TRANSLUCENT_GPU_BEFORE->${TRANSLUCENT_GPU_AFTER:-unknown}"
call "$HOOK.WindowClose" probe-translucent
sleep 0.4
stop_spawned "$TRANSLUCENT_PROXY_PID"
TRANSLUCENT_PROXY_PID=
WINDOWS=1
wait_field WINDOWS 3 'len(d["windows"])' 1 || true
: "$WINDOWS"

echo "== sampled middle band =="
MARK=$(wc -l < "$LOG")
spawn_group env -u SSD_DECORATION_TEST_RECOLOR_FILE \
    WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    SSD_DECORATION_TEST_SINGLE=1 SSD_DECORATION_TEST_STAY=1 \
    SSD_DECORATION_TEST_BAND=1 \
    SSD_DECORATION_TEST_NAME=probe-band \
    "$CLIENT" >"$STATE/probe-band.log" 2>&1
BAND_PROXY_PID=$SPAWNED_PID
wait_field_ge WINDOWS 10 'len(d["windows"])' 2 || true
wait_field WINDOWS 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-band")' 1 || true
call "$HOOK.WindowMove" probe-band 620 140
call "$HOOK.SetOverview" false
call "$HOOK.Focus" probe-band
sleep 0.8
# Read the settled window once: the first frame may still be arriving while
# the window is created, so the manual refresh is what checks the band rows.
MARK=$(wc -l < "$LOG")
TOKEN=$("${GSETTINGS[@]}" get org.gnome.shell.extensions.window-tweaks resample-colors)
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks resample-colors \
    $((TOKEN + 1))
wait_log_since "$LOG" "$MARK" \
    'colours .* rgb=30,138,60 .*strip=4' 4 || true
BAND_SAMPLE=$(tail -n +$((MARK + 1)) "$LOG" |
    grep -E 'colours .* rgb=30,138,60 .*strip=4' | head -n 1)
check 'the middle band of the top edge is sampled' \
    "$([ -n "$BAND_SAMPLE" ] && echo 1 || echo 0)" \
    "sample=${BAND_SAMPLE:-none}"
check 'the rows outside the middle band are not sampled' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'colours .* rgb=(192,28,40|245,194,17) ' && echo 0 || echo 1)"
call "$HOOK.WindowClose" probe-band
sleep 0.4
stop_spawned "$BAND_PROXY_PID"
BAND_PROXY_PID=
WINDOWS=1
wait_field WINDOWS 3 'len(d["windows"])' 1 || true
: "$WINDOWS"

echo "== sampled sidebar + border + content layout =="
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors true
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks corner-shape squircle
sleep 0.4
for ORIENTATION in ltr rtl; do
    TITLE=probe-sidebar
    if [ "$ORIENTATION" = rtl ]; then
        TITLE=probe-sidebar-rtl
    fi
    MARK=$(wc -l < "$LOG")
    SIDEBAR_ENV=1
    [ "$ORIENTATION" = rtl ] && SIDEBAR_ENV=rtl
    spawn_group env WAYLAND_DISPLAY="$PROXY_DISPLAY" \
        SSD_DECORATION_TEST_SINGLE=1 SSD_DECORATION_TEST_STAY=1 \
        SSD_DECORATION_TEST_SIDEBAR="$SIDEBAR_ENV" \
        SSD_DECORATION_TEST_NAME="$TITLE" \
        "$CLIENT" >"$STATE/probe-$TITLE.log" 2>&1
    PHOTO_PROXY_PID=$SPAWNED_PID
    wait_field_ge WINDOWS 10 'len(d["windows"])' 2 || true
    wait_field SIDEBAR_FRAME_COUNT 10 \
        "sum(1 for f in d.get('frames', []) if f.get('title') == '$TITLE')" \
        1 || true
    call "$HOOK.WindowMove" "$TITLE" 620 180
    sleep 0.6
    PART_SIDE=left
    [ "$ORIENTATION" = rtl ] && PART_SIDE=right
    wait_log_since "$LOG" "$MARK" "colours .* partition=$PART_SIDE" 8 ||
        true
    call "$HOOK.SetOverview" false
    call "$HOOK.Focus" "$TITLE"
    sleep 0.8
    check "the $ORIENTATION sidebar layout is sampled" \
        "$(tail -n +$((MARK + 1)) "$LOG" |
            grep -q "colours .* partition=$PART_SIDE" && echo 1 || echo 0)"

    SIDEBAR_WIN=$(field "next('%d %d %d %d' % (w['frame_rect']['x'], w['frame_rect']['y'], w['frame_rect']['width'], w['frame_rect']['height']) for w in d['windows'] if w['title'] == '$TITLE')")
    SIDEBAR_FRAME=$(field "next('%d %d %d %d %d %s' % (f['x'], f['y'], f['width'], f['height'], f['titlebar_height'], f.get('below') or '') for f in d['frames'] if f['title'] == '$TITLE')")
    read -r _ SIDEBAR_Y _ SIDEBAR_H <<<"$SIDEBAR_WIN"
    read -r SFX SFY SFW SFH SBAR SBELOW <<<"$SIDEBAR_FRAME"
    check "the $ORIENTATION sidebar layout keeps the titlebar strip reserved" \
        "$([ "$SFY" = $((SIDEBAR_Y - SBAR)) ] &&
            [ "$SFH" = $((SIDEBAR_H + SBAR)) ] &&
            [ "$SBELOW" = "$TITLE" ] && echo 1 || echo 0)" \
        "frame=$SFY+$SFH window=$SIDEBAR_Y+$SIDEBAR_H bar=$SBAR below=$SBELOW"

    if [ "$ORIENTATION" = ltr ]; then
        EXPECTED_SEGMENTS="[['sidebar', [29, 35, 41]], ['border', [60, 70, 80]], ['content', [37, 45, 54]]]"
        EXPECTED_SIDE=True
        EXPECTED_LEFT_STYLE="rgb(29, 35, 41)"
        EXPECTED_LINE_STYLE="rgb(60, 70, 80)"
        EXPECTED_RIGHT_STYLE="rgb(37, 45, 54)"
    else
        EXPECTED_SEGMENTS="[['content', [37, 45, 54]], ['border', [60, 70, 80]], ['sidebar', [29, 35, 41]]]"
        EXPECTED_SIDE=False
        EXPECTED_LEFT_STYLE="rgb(37, 45, 54)"
        EXPECTED_LINE_STYLE="rgb(60, 70, 80)"
        EXPECTED_RIGHT_STYLE="rgb(29, 35, 41)"
    fi
    SIDEBAR_PART=$(field "next(('ok' if (p and p['visible'] and p['sidebar_on_left'] == $EXPECTED_SIDE and [[s['role'], s['color']] for s in p['segments']] == $EXPECTED_SEGMENTS) else 'no') for f in d['frames'] if f['title'] == '$TITLE' for p in [f.get('partition')])" 2>/dev/null || true)
    check "the $ORIENTATION sidebar layout partitions the titlebar colours" \
        "$([ "$SIDEBAR_PART" = ok ] && echo 1 || echo 0)" \
        "partition=${SIDEBAR_PART:-missing}"
    SIDEBAR_BG=$(field "next(('ok' if (len(p['children']) == 3 and all(c['visible'] for c in p['children']) and p['children'][0]['x'] == 0 and p['children'][0]['width'] > 0 and p['children'][1]['width'] >= 1 and p['children'][2]['x'] == p['children'][0]['width'] + p['children'][1]['width'] and p['children'][2]['x'] + p['children'][2]['width'] == f['titlebar_width'] and p['children'][0]['height'] == f['titlebar_height'] + f['titlebar_overlap'] and '$EXPECTED_LEFT_STYLE' in p['children'][0]['style'] and '$EXPECTED_LINE_STYLE' in p['children'][1]['style'] and '$EXPECTED_RIGHT_STYLE' in p['children'][2]['style'] and 'border-radius:' in p['children'][0]['style'] and 'border-radius:' in p['children'][2]['style'] and 'background-color: transparent' in f['titlebar_style']) else 'no') for f in d['frames'] if f['title'] == '$TITLE' for p in [f.get('partition')])" 2>/dev/null || true)
    check "the $ORIENTATION titlebar inherits the sidebar divider as its own border" \
        "$([ "$SIDEBAR_BG" = ok ] && echo 1 || echo 0)" \
        "background=${SIDEBAR_BG:-missing} style=$(field "next(f.get('titlebar_style', '') for f in d['frames'] if f['title'] == '$TITLE')" 2>/dev/null || true)"
    SIDEBAR_CORNERS=$(field "next(('ok' if 'border-radius: 0px 0 0 0' in p['children'][0]['style'] and 'border-radius: 0 0px 0 0' in p['children'][2]['style'] else 'no') for f in d['frames'] if f['title'] == '$TITLE' for p in [f.get('partition')] if p)" 2>/dev/null || true)
    check "the $ORIENTATION squircle partition lets the mask own the corners" \
        "$([ "$SIDEBAR_CORNERS" = ok ] && echo 1 || echo 0)" \
        "corners=${SIDEBAR_CORNERS:-missing}"
    call "$HOOK.CaptureStage" "$STATE/sidebar-$ORIENTATION.png"
    SIDEBAR_LINE_X=$(field "next(f['x'] + int(round((p['segments'][1]['start'] + p['segments'][1]['end']) / 2 * f['titlebar_width'])) for f in d['frames'] if f['title'] == '$TITLE' for p in [f.get('partition')])" 2>/dev/null || echo 0)
    if [ "$ORIENTATION" = ltr ]; then
        LEFT_RGB="29 35 41"
        RIGHT_RGB="37 45 54"
    else
        LEFT_RGB="37 45 54"
        RIGHT_RGB="29 35 41"
    fi
    read -r LR LG LB <<<"$LEFT_RGB"
    read -r RR RG RB <<<"$RIGHT_RGB"
    SIDEBAR_Y=$((SFY + 4))
    check "the $ORIENTATION titlebar paints the sidebar band" \
        "$(shot_check pixel "$STATE/sidebar-$ORIENTATION.png" \
            $((SFX + 40)) "$SIDEBAR_Y" $LR $LG $LB 6 && echo 1 || echo 0)" \
        "pixel=$((SFX + 40)),$SIDEBAR_Y expected=$LEFT_RGB"
    check "the $ORIENTATION titlebar paints the inherited divider" \
        "$(shot_check pixel "$STATE/sidebar-$ORIENTATION.png" \
            "$SIDEBAR_LINE_X" "$SIDEBAR_Y" 60 70 80 6 && echo 1 || echo 0)" \
        "pixel=${SIDEBAR_LINE_X:-none},$SIDEBAR_Y expected=60 70 80"
    check "the $ORIENTATION titlebar paints the content band" \
        "$(shot_check pixel "$STATE/sidebar-$ORIENTATION.png" \
            $((SFX + SFW - 40)) "$SIDEBAR_Y" $RR $RG $RB 6 && echo 1 || echo 0)" \
        "pixel=$((SFX + SFW - 40)),$SIDEBAR_Y expected=$RIGHT_RGB"
    call "$HOOK.WindowClose" "$TITLE"
    sleep 0.4
    stop_spawned "$PHOTO_PROXY_PID"
    PHOTO_PROXY_PID=
    WINDOWS=1
    wait_field WINDOWS 3 'len(d["windows"])' 1 || true
    : "$WINDOWS"
done

echo "== damage-driven sampling =="
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors true
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks corner-shape round
sleep 0.4
spawn_group env WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    SSD_DECORATION_TEST_SINGLE=1 SSD_DECORATION_TEST_STAY=1 \
    SSD_DECORATION_TEST_VIDEO=1 SSD_DECORATION_TEST_NAME=probe-video \
    SSD_DECORATION_TEST_SIDEBAR_FILE="$STATE/video-sidebar-trigger" \
    "$CLIENT" >"$STATE/probe-video.log" 2>&1
VIDEO_PROXY_PID=$SPAWNED_PID
wait_field_ge WINDOWS 10 'len(d["windows"])' 2 || true
wait_field WINDOWS 10 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-video")' 1 || true
call "$HOOK.WindowMove" probe-video 620 140
call "$HOOK.SetOverview" false
call "$HOOK.Focus" probe-video
wait_field_ge VIDEO_SAMPLES 8 \
    'next(f.get("sampler", {}).get("samples", 0) for f in d["frames"] if f.get("title") == "probe-video")' \
    1 || true
sleep 0.3
VIDEO_BEFORE=$(field 'next(f.get("sampler", {}).get("samples", 0) for f in d["frames"] if f.get("title") == "probe-video")')
VIDEO_GPU_BEFORE=$(field 'next(f.get("gpu_sample", {}).get("revision", 0) for f in d["frames"] if f.get("title") == "probe-video")')
VIDEO_PAINT_BEFORE=$(field 'next(f.get("titlebar_surface", {}).get("paint_count", 0) for f in d["frames"] if f.get("title") == "probe-video")')
sleep 1
VIDEO_AFTER=$(field 'next(f.get("sampler", {}).get("samples", 0) for f in d["frames"] if f.get("title") == "probe-video")')
VIDEO_GPU_AFTER=$(field 'next(f.get("gpu_sample", {}).get("revision", 0) for f in d["frames"] if f.get("title") == "probe-video")')
VIDEO_PAINT_AFTER=$(field 'next(f.get("titlebar_surface", {}).get("paint_count", 0) for f in d["frames"] if f.get("title") == "probe-video")')
check 'continuous top-edge damage updates the GPU background sample in real time' \
    "$([ -n "$VIDEO_GPU_BEFORE" ] &&
        [ $((VIDEO_GPU_AFTER - VIDEO_GPU_BEFORE)) -ge 8 ] &&
        echo 1 || echo 0)" "revision=$VIDEO_GPU_BEFORE->${VIDEO_GPU_AFTER:-unknown}"
check 'the GPU-filled titlebar repaints for new GPU samples' \
    "$([ -n "$VIDEO_PAINT_BEFORE" ] &&
        [ $((VIDEO_PAINT_AFTER - VIDEO_PAINT_BEFORE)) -ge 8 ] &&
        echo 1 || echo 0)" "paints=$VIDEO_PAINT_BEFORE->${VIDEO_PAINT_AFTER:-unknown}"
check 'continuous damage keeps CPU sampling slow while GPU fill is active' \
    "$([ -n "$VIDEO_BEFORE" ] &&
        [ "${VIDEO_AFTER:-0}" -gt "$VIDEO_BEFORE" ] &&
        [ "${VIDEO_AFTER:-0}" -le "$((VIDEO_BEFORE + 6))" ] &&
        echo 1 || echo 0)" "samples=$VIDEO_BEFORE->${VIDEO_AFTER:-unknown}"
VIDEO_AVGS=$(field 'next(f.get("sampler", {}).get("gpu_averages", 0) for f in d["frames"] if f.get("title") == "probe-video")')
check 'the slow contrast refresh reads the 1x1 GPU average texture' \
    "$([ -n "$VIDEO_AVGS" ] && [ "$VIDEO_AVGS" -ge 1 ] &&
        echo 1 || echo 0)" "gpu_averages=${VIDEO_AVGS:-unknown}"
VIDEO_FILL_ACTIVE=$(field 'next((f.get("sampled_fill_active") for f in d["frames"] if f.get("title") == "probe-video"), None)')
VIDEO_FILL_MODE=$(field 'next((f.get("titlebar_surface", {}).get("shader_sampled_mode", -1) for f in d["frames"] if f.get("title") == "probe-video"), -1)')
VIDEO_BOUND=$(field 'next((f.get("titlebar_surface", {}).get("bound_sample", False) for f in d["frames"] if f.get("title") == "probe-video"), False)')
VIDEO_GPU=$(field 'next((f.get("gpu_sample") for f in d["frames"] if f.get("title") == "probe-video"), None)')
check 'the video titlebar pattern fill samples the GPU average texture' \
    "$([ "$VIDEO_GPU" != None ] && [ "$VIDEO_GPU" != null ] &&
        [ "$VIDEO_FILL_ACTIVE" = True ] && [ "$VIDEO_BOUND" = True ] &&
        [ "$VIDEO_FILL_MODE" = 2 ] && echo 1 || echo 0)" \
    "gpu=$VIDEO_GPU active=$VIDEO_FILL_ACTIVE mode=$VIDEO_FILL_MODE bound=$VIDEO_BOUND"
VIDEO_CAPTURE_SURFACES=$(field 'next((f.get("gpu_sample", {}).get("capture_surfaces", 0) for f in d["frames"] if f.get("title") == "probe-video"), 0)')
VIDEO_EXCLUDED_FRAME=$(field 'next((f.get("gpu_sample", {}).get("excluded_frame", False) for f in d["frames"] if f.get("title") == "probe-video"), False)')
check 'GPU sampling captures client surfaces and excludes the embedded frame' \
    "$([ "${VIDEO_CAPTURE_SURFACES:-0}" -ge 1 ] &&
        [ "$VIDEO_EXCLUDED_FRAME" = True ] && echo 1 || echo 0)" \
    "surfaces=${VIDEO_CAPTURE_SURFACES:-0} excluded=$VIDEO_EXCLUDED_FRAME"
# A continuously repainting pattern window that switches to a flat
# sidebar + divider + content layout must be reclassified by the periodic
# full column-summary refresh, restoring the automatic sidebar partition.
VIDEO_SIDEBAR_MARK=$(wc -l < "$LOG")
: > "$STATE/video-sidebar-trigger"
wait_log_since "$LOG" "$VIDEO_SIDEBAR_MARK" \
    "colours .* partition=left" 8 || true
VIDEO_SIDEBAR_LOG=$(tail -n +$((VIDEO_SIDEBAR_MARK + 1)) "$LOG" |
    grep -q "colours .* partition=left" && echo 1 || echo 0)
check 'continuous pattern damage still redetects an automatic sidebar partition' \
    "$([ "$VIDEO_SIDEBAR_LOG" = 1 ] && echo 1 || echo 0)"
sleep 0.5
VIDEO_PART_OK=$(field "next(('ok' if p and p['visible'] and p['sidebar_on_left'] and len(p['segments']) == 3 else 'no') for f in d['frames'] if f.get('title') == 'probe-video' for p in [f.get('partition')])" 2>/dev/null || true)
check 'the video-to-sidebar switch restores the sidebar bands' \
    "$([ "$VIDEO_PART_OK" = ok ] && echo 1 || echo 0)" \
    "partition=${VIDEO_PART_OK:-missing}"
VIDEO_PART_FILL=$(field 'next((f.get("sampled_fill_active") for f in d["frames"] if f.get("title") == "probe-video"), None)' 2>/dev/null || true)
VIDEO_PART_STATE=$(field 'next((f.get("titlebar_surface", {}).get("sampled_fill", -1) for f in d["frames"] if f.get("title") == "probe-video"), -1)' 2>/dev/null || true)
check 'the sidebar partition hands the titlebar back to the per-band fills' \
    "$([ "$VIDEO_PART_FILL" = False ] && [ "$VIDEO_PART_STATE" = 0 ] &&
        echo 1 || echo 0)" "active=$VIDEO_PART_FILL sampled_fill=$VIDEO_PART_STATE"
call "$HOOK.WindowClose" probe-video
sleep 0.4
stop_spawned "$VIDEO_PROXY_PID"
VIDEO_PROXY_PID=
WINDOWS=1
wait_field WINDOWS 3 'len(d["windows"])' 1 || true
: "$WINDOWS"

"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors false
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks corner-shape round
sleep 0.4
finish_checks "$STATE"
