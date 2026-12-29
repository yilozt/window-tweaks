#!/bin/bash
# Theme case: private-shell bootstrap, tagged window, published window list,
# real-session check, colour schemes, live gtk.css/libadwaita reload, hover art,
# high contrast and theme metrics.
#
# Preconditions: GTK4/GJS test client runtime, ssd-decoration-proxy build,
# gnome-shell with the extension under test.
# Run directly with: SSD_FRAME_TEST_NAME=... tests/cases/theme.sh
# or through tests/smoke-test.sh --case theme.
# Artifacts: $STATE/{shell.log,probe.log,env.sh,config/gtk-4.0/*,p0-window.png}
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

fixture_init ssd-theme
fixture_prepare_theme_shell
fixture_launch_main_probe

echo "== waiting for a tagged window =="
WINDOWS=0
wait_field WINDOWS 10 'len(d["windows"])' 1 || true
WINDOWS=${WINDOWS:-0}
check 'the client window appeared' "$([ "$WINDOWS" = 1 ] && echo 1 || echo 0)"

TAG=$(field 'd["windows"][0].get("tag", "")' 2>/dev/null || true)
check 'the proxy tagged the toplevel ssd-frame:ssd' \
    "$([ "$TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" "tag=${TAG:-none}"

wait_log_contains "$LOG" '\[window-tweaks\] decorate' 5 || true
check 'the Shell decorated the window' \
    "$(grep -qF '[window-tweaks] decorate' "$LOG" && echo 1 || echo 0)"
# Mutter's initial placement differs across Shell versions; move the window
# into the middle of the work area before checking the reserved layout.
call "$HOOK.WindowMove" probe-default 100 200
sleep 0.8
THEME_BAR=$(field 'next((f.get("titlebar_height") for f in d.get("frames", []) if f.get("title") == "probe-default"), 0)')
BELOW=$(field 'next((f.get("below") for f in d.get("frames", []) if f["title"] == "probe-default"), None)')
check 'the frame sits directly above its client' \
    "$([ "$BELOW" = probe-default ] && echo 1 || echo 0)" "below=${BELOW:-none}"
BUTTONS=$(field '"|".join(next((f["buttons"] for f in d.get("frames", []) if f["title"] == "probe-default"), []))')
check 'the titlebar buttons expose accessible names' \
    "$([ "$BUTTONS" = 'Minimize|Maximize|Close' ] && echo 1 || echo 0)" \
    "buttons=${BUTTONS:-none}"
SHADOW_LAYERS=$(field 'next((f.get("shadow_layers", 0) for f in d.get("frames", []) if f["title"] == "probe-default"), 0)')
CHROME_ACTIVE=$(field 'next((f["chrome"]["active"] for f in d.get("frames", []) if f["title"] == "probe-default" and f.get("chrome")), False)')
check 'the shadow layers are compiled into one chrome actor' \
    "$([ "$CHROME_ACTIVE" = True ] &&
        { [ "$SHADOW_LAYERS" = 1 ] || [ "$SHADOW_LAYERS" = 2 ]; } &&
        echo 1 || echo 0)" \
    "layers=${SHADOW_LAYERS:-0} chrome=${CHROME_ACTIVE:-none}"
RIM_STYLE=$(field 'next((f["rim"]["style"] for f in d.get("frames", []) if f["title"] == "probe-default" and f.get("rim")), "")')
check 'the window outline paints its own 1 px border' \
    "$(printf '%s' "$RIM_STYLE" |
        grep -qE 'border: 1px solid (rgba\(|#ff00ff)' && echo 1 || echo 0)" \
    "$RIM_STYLE"
NONSAMPLED_BAR=$(field 'next((f.get("titlebar_height") for f in d.get("frames", []) if f["title"] == "probe-default"), 0)')
NONSAMPLED_ACTOR=$(field 'next((f.get("titlebar_actor_height") for f in d.get("frames", []) if f["title"] == "probe-default"), 0)')
NONSAMPLED_OVERLAP=$(field 'next((f.get("titlebar_overlap") for f in d.get("frames", []) if f["title"] == "probe-default"), 0)')
NONSAMPLED_STYLE=$(field 'next((f.get("titlebar_style", "") for f in d.get("frames", []) if f["title"] == "probe-default"), "")')
check 'the non-sampled titlebar covers the 1 px overlap itself' \
    "$([ "$NONSAMPLED_OVERLAP" = 1 ] &&
        [ "$NONSAMPLED_ACTOR" = $((NONSAMPLED_BAR + NONSAMPLED_OVERLAP)) ] &&
        echo 1 || echo 0)" \
    "bar=$NONSAMPLED_BAR actor=$NONSAMPLED_ACTOR overlap=$NONSAMPLED_OVERLAP"
check 'the non-sampled titlebar keeps a 1 px theme separator at its bottom' \
    "$(printf '%s' "$NONSAMPLED_STYLE" |
        grep -qF 'background-color:' &&
        printf '%s' "$NONSAMPLED_STYLE" |
            grep -qF 'box-shadow: inset 0 -1px 0 -1px' && echo 1 || echo 0)" \
    "$NONSAMPLED_STYLE"

CLOSE_STYLE=$(field 'next((b.get("style", "") for f in d.get("frames", []) if f["title"] == "probe-default" for b in f.get("button_rects", []) if b.get("name") == "Close"), "")')
check 'a close control takes its gtk.css background' \
    "$(printf '%s' "$CLOSE_STYLE" | grep -qF 'background-color: #ff4245' &&
        echo 1 || echo 0)" "$CLOSE_STYLE"
check 'a close control takes its gtk.css radius' \
    "$(printf '%s' "$CLOSE_STYLE" | grep -qF 'border-radius: 9999px' &&
        echo 1 || echo 0)"
check 'a themed control keeps its theme size' \
    "$(printf '%s' "$CLOSE_STYLE" | grep -qF 'min-width: 12px' &&
        echo 1 || echo 0)" "$CLOSE_STYLE"
check 'the control spacing comes from gtk.css' \
    "$(grep -qF 'controls layout="appmenu:minimize,maximize,close" spacing=4' "$LOG" &&
        echo 1 || echo 0)"

BAR_STYLE=$(field 'next((f.get("titlebar_style", "") for f in d["frames"] if f["title"] == "probe-default"), "")')
check 'the titlebar top radius follows the window radius' \
    "$(printf '%s' "$BAR_STYLE" | grep -qF 'border-radius: 4px 6px 0 0' &&
        echo 1 || echo 0)" "$BAR_STYLE"
CLOSE_ICON_STYLE=$(field 'next((b.get("icon_style", "") for f in d["frames"] if f["title"] == "probe-default" for b in f.get("button_rects", []) if b.get("name") == "Close"), "")')
check 'a themed control keeps its glyph circle radius' \
    "$(printf '%s' "$CLOSE_ICON_STYLE" | grep -qF 'border-radius: 9999px' &&
        echo 1 || echo 0)" "$CLOSE_ICON_STYLE"
check 'a GTK3 titlebutton rule does not reach a GTK4 control' \
    "$(printf '%s' "$CLOSE_STYLE" | grep -qF '#123456' && echo 0 || echo 1)" \
    "$CLOSE_STYLE"
 CURSORS=$(field '"|".join(h.get("cursor", "") for h in next((f.get("resize_handles", []) for f in d["frames"] if f["title"] == "probe-default"), []))')
 REACTIVE=$(field '"|".join("1" if h.get("reactive") else "0" for h in next((f.get("resize_handles", []) for f in d["frames"] if f["title"] == "probe-default"), []))')
 STAGE_INPUT=$(field '"|".join("1" if h.get("stage_input") else "0" for h in next((f.get("resize_handles", []) for f in d["frames"] if f["title"] == "probe-default"), []))')
 check 'the resize handles carry the edge cursors' \
     "$([ "$CURSORS" = 'nw|n|ne|w|e|sw|s|se' ] && echo 1 || echo 0)" \
     "cursors=$CURSORS"
 check 'the resize handles are reactive' \
     "$([ "$REACTIVE" = '1|1|1|1|1|1|1|1' ] && echo 1 || echo 0)" \
     "reactive=$REACTIVE"
 check 'Wayland resize handles stay out of the X11 stage input region' \
     "$([ "$STAGE_INPUT" = '0|0|0|0|0|0|0|0' ] && echo 1 || echo 0)" \
     "stage_input=$STAGE_INPUT"

echo "== published window list =="
WINDOW_FILE=$STATE/ssd-frame-windows.json
wait_until 4 "published window list $WINDOW_FILE" \
    test -s "$WINDOW_FILE" || true
PUBLISHED=$(python3 -c "
import json
try:
    data = json.load(open('$WINDOW_FILE'))
except Exception:
    data = []
print(next((w.get('wm_class', '') for w in data
            if w.get('title') == 'probe-default'), ''))
" 2>/dev/null || true)
check 'the extension publishes the open windows' \
    "$([ "$PUBLISHED" = org.example.SsdProbeTest ] && echo 1 || echo 0)" \
    "class=${PUBLISHED:-none}"
_published_decorated() {
    local state
    state=$(python3 -c "
import json
try:
    data = json.load(open('$WINDOW_FILE'))
except Exception:
    data = []
entry = next((w for w in data if w.get('title') == 'probe-default'), None)
print('yes' if entry and entry.get('decorated') else 'no')
" 2>/dev/null || true)
    printf 'decorated=%s\n' "${state:-unknown}"
    [ "$state" = yes ]
}
wait_until 4 'published list marks the decorated window' \
    _published_decorated || true
PUBLISHED_DECORATED=$(python3 -c "
import json
try:
    data = json.load(open('$WINDOW_FILE'))
except Exception:
    data = []
entry = next((w for w in data if w.get('title') == 'probe-default'), None)
print('yes' if entry and entry.get('decorated') else 'no')
" 2>/dev/null || true)
check 'the published list marks the decorated window' \
    "$([ "$PUBLISHED_DECORATED" = yes ] && echo 1 || echo 0)" \
    "decorated=${PUBLISHED_DECORATED:-unknown}"

echo "== real-session check =="
SESSION_LOG=$STATE/check-session.log
if "$ROOT/tests/check-session.sh" >"$SESSION_LOG" 2>&1; then
    SESSION_OK=1
else
    SESSION_OK=0
fi
check 'the real-session check accepts the private shell' "$SESSION_OK" \
    "$(tail -n 1 "$SESSION_LOG" 2>/dev/null)"
check 'the real-session check sees a decorated window' \
    "$(grep -q 'at least one open window carries the Shell frame' \
        "$SESSION_LOG" && echo 1 || echo 0)"
check 'the chrome reads gtk.css colours, radius and shadow' \
    "$(grep -qE 'style radius=20 radii=4,6,16,20 headerbar=#(7a1f1f|202020) accent=#123456 shadow=user backdrop-shadow=user' "$LOG" && echo 1 || echo 0)"
check 'libadwaita supplies the default radius and shadow' \
    "$(grep -qF "libadwaita radius=$ADW_DEFAULT_RADIUS shadow=$ADW_DEFAULT_LAYERS layers" "$LOG" && echo 1 || echo 0)"
check 'libadwaita supplies a high-contrast shadow' \
    "$(grep -qF 'contrast-shadow=yes' "$LOG" && echo 1 || echo 0)"
check 'libadwaita supplies a dialog shadow' \
    "$(grep -qF 'dialog-shadow=yes' "$LOG" && echo 1 || echo 0)"

# The headerbar separator and the control circles come from the installed
# libadwaita stylesheet, so the shade is the light or the dark one.
TITLEBAR_LINE=$(grep -F '[window-tweaks] titlebar ' "$LOG" | tail -n 1)
check 'the titlebar draws the libadwaita headerbar shade' \
    "$(printf '%s\n' "$TITLEBAR_LINE" |
        grep -qE "shade=rgba\(0, 0, (0|6), ($ADW_SHADE_PATTERN)\)" &&
        echo 1 || echo 0)" \
    "${TITLEBAR_LINE##*] }"
check 'the controls circle in the gtk.css headerbar text colour' \
    "$(printf '%s\n' "$TITLEBAR_LINE" | grep -qF 'controls=on-dark' &&
        echo 1 || echo 0)" "${TITLEBAR_LINE##*] }"

# A theme file can carry a dark block; switching the Shell scheme has to
# select it and re-read the file instead of keeping the other palette. Force
# the opposite scheme first so both changes are real on every host theme.
echo "== colour scheme =="
call "$HOOK.Focus" probe-default
sleep 0.3
MARK=$(wc -l < "$LOG")
gsettings set org.gnome.desktop.interface color-scheme prefer-dark
wait_log_since "$LOG" "$MARK" 'theme .* dark' 2 || true
MARK=$(wc -l < "$LOG")
gsettings set org.gnome.desktop.interface color-scheme prefer-light
wait_log_since "$LOG" "$MARK" 'theme .* light' 2 || true
wait_log_since "$LOG" "$MARK" \
    'style radius=20 radii=4,6,16,20 headerbar=#7a1f1f accent=#123456 shadow=user' \
    2 || true
check 'the light scheme reaches the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'theme .* light' && echo 1 || echo 0)"
check 'the light gtk.css palette is read' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qF 'style radius=20 radii=4,6,16,20 headerbar=#7a1f1f accent=#123456 shadow=user' &&
        echo 1 || echo 0)"
LIGHT_TITLEBAR=$(tail -n +$((MARK + 1)) "$LOG" |
    grep -F '[window-tweaks] titlebar ' | tail -n 1)
check 'the titlebar takes the light gtk.css colour' \
    "$(printf '%s\n' "$LIGHT_TITLEBAR" | grep -qF 'bg=#7a1f1f' &&
        echo 1 || echo 0)" "${LIGHT_TITLEBAR##*] }"
MARK=$(wc -l < "$LOG")
gsettings set org.gnome.desktop.interface color-scheme prefer-dark
wait_log_since "$LOG" "$MARK" 'theme .* dark' 2 || true
wait_log_since "$LOG" "$MARK" \
    'style radius=20 radii=4,6,16,20 headerbar=#202020 accent=#123456 shadow=user' \
    2 || true
check 'the dark scheme reaches the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'theme .* dark' && echo 1 || echo 0)"
check 'the dark gtk.css palette is read' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qF 'style radius=20 radii=4,6,16,20 headerbar=#202020 accent=#123456 shadow=user' &&
        echo 1 || echo 0)"
DARK_TITLEBAR=$(tail -n +$((MARK + 1)) "$LOG" |
    grep -F '[window-tweaks] titlebar ' | tail -n 1)
check 'the titlebar takes the dark gtk.css colour' \
    "$(printf '%s\n' "$DARK_TITLEBAR" | grep -qF 'bg=#202020' &&
        echo 1 || echo 0)" "${DARK_TITLEBAR##*] }"
gsettings set org.gnome.desktop.interface color-scheme default
sleep 0.2

# Editing gtk.css must reach the open frames without a restart.
echo "== live gtk.css edit =="
GTK_CSS=$STATE/config/gtk-4.0/gtk.css
cp "$GTK_CSS" "$GTK_CSS.orig"
MARK=$(wc -l < "$LOG")
printf '\n@define-color headerbar_bg_color #6a1b1b;\n' >> "$GTK_CSS"
wait_log_since "$LOG" "$MARK" 'headerbar=#6a1b1b' 2 || true
check 'editing gtk.css updates the chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qF 'headerbar=#6a1b1b' && echo 1 || echo 0)"
MARK=$(wc -l < "$LOG")
mv "$GTK_CSS.orig" "$GTK_CSS"
wait_log_since "$LOG" "$MARK" 'headerbar=#(7a1f1f|202020)' 2 || true
check 'restoring gtk.css updates the chrome again' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'headerbar=#(7a1f1f|202020)' && echo 1 || echo 0)"

# A theme may give its inner headerbar its own corners. The frame's top edge
# is the window, so it must keep the window radius the content clips below,
# not the headerbar's 2/8.
MARK=$(wc -l < "$LOG")
cp "$GTK_CSS" "$GTK_CSS.bar"
printf '\nheaderbar { border-top-left-radius: 2px; border-top-right-radius: 8px; }\n' \
    >> "$GTK_CSS"
wait_log_since "$LOG" "$MARK" 'headerbar=#(7a1f1f|202020)|theme ' 2 || true
BAR_STYLE=$(field 'next((f.get("titlebar_style", "") for f in d["frames"] if f["title"] == "probe-default"), "")')
check 'the titlebar keeps the window radius, not the headerbar radius' \
    "$(printf '%s' "$BAR_STYLE" | grep -qF 'border-radius: 4px 6px 0 0' &&
        echo 1 || echo 0)" "$BAR_STYLE"
mv "$GTK_CSS.bar" "$GTK_CSS"
sleep 0.2

# An imported palette is watched like the file that imports it.
PALETTE_CSS=$STATE/config/gtk-4.0/palette.css
cp "$PALETTE_CSS" "$PALETTE_CSS.orig"
MARK=$(wc -l < "$LOG")
printf '\n@define-color accent_bg_color #654321;\n' >> "$PALETTE_CSS"
wait_log_since "$LOG" "$MARK" 'accent=#654321' 2 || true
check 'editing an imported gtk.css file updates the chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qF 'accent=#654321' && echo 1 || echo 0)"
MARK=$(wc -l < "$LOG")
mv "$PALETTE_CSS.orig" "$PALETTE_CSS"
wait_log_since "$LOG" "$MARK" 'accent=#123456' 2 || true
check 'restoring the imported file updates the chrome again' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qF 'accent=#123456' && echo 1 || echo 0)"

# The libadwaita stylesheet is part of the mapped library; a package update
# replaces it. The probe reads the test copy, so editing that file exercises
# the same watch-and-reload path.
echo "== live libadwaita sheet =="
cp "$ADW_CSS" "$ADW_CSS.orig"
MARK=$(wc -l < "$LOG")
if grep -q -- '--window-radius:' "$ADW_CSS"; then
    sed -i '0,/--window-radius: [0-9.]*px/s//--window-radius: 21px/' "$ADW_CSS"
else
    python3 - "$ADW_CSS" <<'PY'
import re, sys
path = sys.argv[1]
text = open(path, encoding='utf-8').read()
updated, count = re.subn(
    r'(window\.csd\s*\{[^}]*?border-radius:\s*)[0-9.]+px',
    r'\g<1>21px', text, count=1)
if count == 0:
    raise SystemExit('no window.csd radius found in libadwaita sheet')
open(path, 'w', encoding='utf-8').write(updated)
PY
fi
wait_log_since "$LOG" "$MARK" 'libadwaita reloaded radius=21 shadow=' 3 || true
check 'replacing the libadwaita sheet reloads the chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'libadwaita reloaded radius=21 shadow=' && echo 1 || echo 0)"
MARK=$(wc -l < "$LOG")
mv "$ADW_CSS.orig" "$ADW_CSS"
wait_log_since "$LOG" "$MARK" "libadwaita reloaded radius=$ADW_DEFAULT_RADIUS shadow=" 3 || true
check 'restoring the libadwaita sheet reloads the chrome again' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q "libadwaita reloaded radius=$ADW_DEFAULT_RADIUS shadow=" && echo 1 || echo 0)"

# The frame reserves a titlebar strip: the client moves down by exactly the
# titlebar height from Mutter's placement. The extension logs both values.
RESERVE=$(sed -n 's/.*reserve [0-9]* y \([0-9]*\) -> \([0-9]*\).*/\1 \2/p' \
    "$LOG" | tail -n 1)
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
X=$(field 'd["windows"][0]["frame_rect"]["x"]')
W=$(field 'd["windows"][0]["frame_rect"]["width"]')

call "$HOOK.Warmup"
call "$HOOK.Key" 65307 # Escape leaves the overview.
sleep 0.4

CLOSE_POS=$(field 'next((str(b["x"] + b["width"] // 2) + "," +
    str(b["y"] + b["height"] // 2) for f in d.get("frames", [])
    if f.get("title") == "probe-default"
    for b in f.get("button_rects", []) if b.get("name") == "Close"), "0,0")')
call "$HOOK.PointerMove" "${CLOSE_POS%,*}" "${CLOSE_POS#*,}"
sleep 0.3
HOVER_STYLE=$(field 'next((b.get("style", "") for f in d.get("frames", []) if f["title"] == "probe-default" for b in f.get("button_rects", []) if b.get("name") == "Close"), "")')
check 'a hovered control takes its gtk.css hover art' \
    "$(printf '%s' "$HOVER_STYLE" | grep -qF 'background-color: #00ff00' &&
        echo 1 || echo 0)" "$HOVER_STYLE"
# A hovered control grows by its 2 px padding and no more: a negative margin
# the reader forwards to St makes the box report an overflowed height and
# stretches every control into a pill.
HOVER_MAX_H=$(field 'max((b["height"] for f in d.get("frames", []) for b in f.get("button_rects", [])), default=0)')
check 'a hovered control keeps its size' \
    "$([ "$HOVER_MAX_H" -ge 16 ] && [ "$HOVER_MAX_H" -le 22 ] &&
        echo 1 || echo 0)" "height=$HOVER_MAX_H"
HOVER_OTHERS=$(field '"|".join(str(b["height"]) for f in d.get("frames", []) for b in f.get("button_rects", []) if b.get("name") != "Close")')
check 'a hovered control does not stretch its cluster' \
    "$([ "$HOVER_OTHERS" = '16|16' ] && echo 1 || echo 0)" \
    "heights=$HOVER_OTHERS"
call "$HOOK.PointerMove" 4 700

TITLE_X=$((X + W / 2))
TITLE_Y=$((Y - 19))
call "$HOOK.PointerMove" "$TITLE_X" "$TITLE_Y"
call "$HOOK.CaptureStage" "$STATE/p0-window.png"
if [ -n "$RESERVE" ]; then
    RESERVE_FROM=${RESERVE% *}
    RESERVE_TO=${RESERVE#* }
    GAP=$((RESERVE_TO - RESERVE_FROM))
    check "the frame reserves a $THEME_BAR px titlebar strip" \
        "$([ "$GAP" = "$THEME_BAR" ] && echo 1 || echo 0)" "gap=$GAP"
else
    check "the frame reserves a $THEME_BAR px titlebar strip" 0 'no reserve log'
fi

echo "== high contrast =="
MARK=$(wc -l < "$LOG")
gsettings set org.gnome.desktop.a11y.interface high-contrast true
wait_log_since "$LOG" "$MARK" 'theme .* hc' 2 || true
# The palette, titlebar and shadow lines follow the theme line in separate
# layout passes; wait for them before reading the log.
wait_log_since "$LOG" "$MARK" 'titlebar .* shade=none' 2 || true
wait_log_since "$LOG" "$MARK" \
    'shadow [0-9]+ (focus|backdrop) ring=rgba\(255, 255, 255, 0\.3\)' 2 || true
check 'the high-contrast theme reaches the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'theme .* hc' && echo 1 || echo 0)"
check 'high contrast raises the window rim' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'shadow [0-9]+ (focus|backdrop) ring=rgba\(255, 255, 255, 0\.3\)' &&
        echo 1 || echo 0)"
HIGH_TITLEBAR=$(tail -n +$((MARK + 1)) "$LOG" |
    grep -F '[window-tweaks] titlebar ' | tail -n 1)
check 'high contrast drops the headerbar shade for its border' \
    "$(printf '%s\n' "$HIGH_TITLEBAR" | grep -qF 'shade=none' &&
        echo 1 || echo 0)" "${HIGH_TITLEBAR##*] }"
check 'high contrast keeps its own titlebar palette' \
    "$(printf '%s\n' "$HIGH_TITLEBAR" |
        grep -qF 'bg=theme fg=theme' && echo 1 || echo 0)" \
    "${HIGH_TITLEBAR##*] }"
MARK=$(wc -l < "$LOG")
gsettings set org.gnome.desktop.a11y.interface high-contrast false
wait_log_since "$LOG" "$MARK" 'titlebar .* shade=rgba\(' 2 || true
LIGHT_TITLEBAR=$(tail -n +$((MARK + 1)) "$LOG" |
    grep -F '[window-tweaks] titlebar ' | tail -n 1)
check 'the headerbar shade returns after high contrast' \
    "$(printf '%s\n' "$LIGHT_TITLEBAR" | grep -qF 'shade=rgba(' &&
        echo 1 || echo 0)" "${LIGHT_TITLEBAR##*] }"

echo "== theme metrics =="
GTK_CSS=$STATE/config/gtk-4.0/gtk.css
cp "$GTK_CSS" "$GTK_CSS.metrics"
MARK=$(wc -l < "$LOG")
cat >> "$GTK_CSS" <<'CSS'
headerbar.default-decoration { min-height: 43px; }
windowcontrols { padding: 0 9px; }
CSS
THEME_HEIGHT=0
wait_field THEME_HEIGHT 2 'next((f.get("titlebar_height", 0) for f in d.get("frames", []) if f["title"] == "probe-default"), 0)' 43 || true
check 'the theme headerbar height reaches the frame' \
    "$([ "$THEME_HEIGHT" = 43 ] && echo 1 || echo 0)" "height=${THEME_HEIGHT:-none}"
CLOSE_RECT=$(field 'next((b for f in d.get("frames", []) if f["title"] == "probe-default" for b in f.get("button_rects", []) if b.get("name") == "Close"), None)')
CLOSE_GAP=$(field 'next((f["titlebar_x"] + f["titlebar_width"] - (b["x"] + b["width"]) for f in d.get("frames", []) if f["title"] == "probe-default" for b in f.get("button_rects", []) if b.get("name") == "Close"), -1)')
check 'the theme controls padding reaches the frame' \
    "$([ "$CLOSE_GAP" -ge 13 ] && [ "$CLOSE_GAP" -le 24 ] && echo 1 || echo 0)" \
    "gap=${CLOSE_GAP:-none} rect=${CLOSE_RECT:-none}"
MARK=$(wc -l < "$LOG")
mv "$GTK_CSS.metrics" "$GTK_CSS"
THEME_HEIGHT=0
wait_field THEME_HEIGHT 2 'next((f.get("titlebar_height", 0) for f in d.get("frames", []) if f["title"] == "probe-default"), 0)' "$THEME_BAR" || true
check 'the theme height returns after the edit' \
    "$([ "$THEME_HEIGHT" = "$THEME_BAR" ] && echo 1 || echo 0)" "height=${THEME_HEIGHT:-none}"

finish_checks "$STATE"
