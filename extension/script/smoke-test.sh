#!/bin/bash
# Headless smoke test for the Shell frame backend (P0).
#
# It starts a disposable GNOME Shell with the ssd-frame extension and its
# test hook, runs the decoration proxy around a GTK client, and checks:
#
#   * the proxy tags the toplevel ssd-frame:ssd and the Shell decorates it;
#   * the client is moved down by the titlebar height (reserved strip);
#   * dragging the titlebar moves the client window;
#   * double-clicking the titlebar maximizes it and hides the frame;
#   * restoring brings the frame back;
#   * the close button closes the client.
#
# The nested Adw backend is not involved. Nothing here touches the user's
# desktop: the shell, its D-Bus session and its Wayland socket are private.
#
# Usage:
#   extension/script/smoke-test.sh
#   extension/script/smoke-test.sh --name my-shell-test
#
# State, screenshots and logs stay under
# ${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-<name>.

set -u

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
RUN_SHELL=$ROOT/extension/test/run-test-shell.sh
PROBE=$ROOT/target/debug/ssd-decoration-proxy
CLIENT=$ROOT/apps/ssd-decoration-proxy/test/test-client
NAME=${SSD_FRAME_TEST_NAME:-ssd-shell-smoke-$$}
SIZE=1280x800
EXT_UUID=ssd-frame@local
HOOK=org.gnome.Shell.Extensions.SsdFrame.Test
HOOK_PATH=/org/gnome/Shell/Extensions/SsdFrame/Test
PROBE_PID=
PROBE2_PID=
PROBE3_PID=
PROBE4_PID=
PROBE5_PID=
PROBE6_PID=
ACTIVATED_PID=
ACTIVATED_CLIENT_PID=
OVERRIDE_PID=
OVERRIDE_CLIENT_PID=
CLIENT_CSD_PID=
CLIENT_SSD_PID=
STARTED=0
STARTED_NOEXT=0
STARTED_LATE=0
CHECKS=0
FAILURES=0

usage() {
    cat <<'EOF'
Run the Shell frame headless smoke test.

Usage:
  extension/script/smoke-test.sh [--name NAME] [--size WxH]

Options:
  --name NAME   private shell name (default ssd-shell-smoke-<pid>)
  --size WxH    virtual monitor size (default 1280x800)
  -h, --help    show this help
EOF
}

die() {
    echo "!! $*" >&2
    exit 2
}

check() {
    local label=$1 ok=$2 detail=${3:-}
    CHECKS=$((CHECKS + 1))
    if [ "$ok" = 1 ]; then
        printf '   ok   %s\n' "$label"
    else
        FAILURES=$((FAILURES + 1))
        printf '   FAIL %s%s\n' "$label" "${detail:+ ($detail)}"
    fi
}

info() {
    gdbus call --session --dest org.gnome.Shell --object-path "$HOOK_PATH" \
        --method "$HOOK.GetInfo" |
        python3 -c 'import ast,sys; print(ast.literal_eval(sys.stdin.read().strip())[0])'
}

field() {
    # field JSON_EXPR  (JSON_EXPR is a python expression over `d`)
    info | python3 -c "
import json, sys
d = json.load(sys.stdin)
print($1)
"
}

getenv() {
    gdbus call --session --dest org.gnome.Shell --object-path "$HOOK_PATH" \
        --method "$HOOK.GetEnv" "$1" |
        python3 -c 'import ast,sys; print(ast.literal_eval(sys.stdin.read().strip())[0])'
}

call() {
    gdbus call --session --dest org.gnome.Shell --object-path "$HOOK_PATH" \
        --method "$1" "${@:2}" >/dev/null
}

stop_all() {
    if [ -n "$PROBE_PID" ]; then
        kill -- "-$PROBE_PID" 2>/dev/null || kill "$PROBE_PID" 2>/dev/null
        PROBE_PID=
    fi
    if [ -n "$PROBE2_PID" ]; then
        kill -- "-$PROBE2_PID" 2>/dev/null || kill "$PROBE2_PID" 2>/dev/null
        PROBE2_PID=
    fi
    if [ -n "$PROBE3_PID" ]; then
        kill -- "-$PROBE3_PID" 2>/dev/null || kill "$PROBE3_PID" 2>/dev/null
        PROBE3_PID=
PROBE4_PID=
    fi
    if [ "$STARTED" = 1 ]; then
        "$RUN_SHELL" --name "$NAME" --stop >/dev/null 2>&1
        STARTED=0
    fi
    if [ "$STARTED_NOEXT" = 1 ]; then
        "$RUN_SHELL" --name "$NOEXT_NAME" --stop >/dev/null 2>&1
        STARTED_NOEXT=0
    fi
    if [ -n "$PROBE5_PID" ]; then
        kill -- "-$PROBE5_PID" 2>/dev/null || kill "$PROBE5_PID" 2>/dev/null
        PROBE5_PID=
    fi
    if [ -n "$PROBE6_PID" ]; then
        kill -- "-$PROBE6_PID" 2>/dev/null || kill "$PROBE6_PID" 2>/dev/null
        PROBE6_PID=
    fi
    if [ -n "$ACTIVATED_PID" ]; then
        kill -- "-$ACTIVATED_PID" 2>/dev/null || kill "$ACTIVATED_PID" 2>/dev/null
        ACTIVATED_PID=
    fi
    if [ -n "$ACTIVATED_CLIENT_PID" ]; then
        kill "$ACTIVATED_CLIENT_PID" 2>/dev/null
        ACTIVATED_CLIENT_PID=
    fi
    if [ -n "$OVERRIDE_PID" ]; then
        kill -- "-$OVERRIDE_PID" 2>/dev/null || kill "$OVERRIDE_PID" 2>/dev/null
        OVERRIDE_PID=
    fi
    if [ -n "$OVERRIDE_CLIENT_PID" ]; then
        kill "$OVERRIDE_CLIENT_PID" 2>/dev/null
        OVERRIDE_CLIENT_PID=
    fi
    for pid in "$CLIENT_CSD_PID" "$CLIENT_SSD_PID"; do
        [ -n "$pid" ] && kill "$pid" 2>/dev/null
    done
    CLIENT_CSD_PID=
    CLIENT_SSD_PID=
    if [ "$STARTED_LATE" = 1 ]; then
        "$RUN_SHELL" --name "$LATE_NAME" --stop >/dev/null 2>&1
        STARTED_LATE=0
    fi
}
trap stop_all EXIT INT TERM HUP

while [ $# -gt 0 ]; do
    case "$1" in
        --name)
            [ "$#" -ge 2 ] && [ -n "$2" ] || die "--name needs a value"
            NAME=$2
            shift 2
            ;;
        --name=*)
            NAME=${1#*=}
            shift
            ;;
        --size)
            [ "$#" -ge 2 ] && [ -n "$2" ] || die "--size needs a value"
            SIZE=$2
            shift 2
            ;;
        --size=*)
            SIZE=${1#*=}
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            die "unknown option: $1"
            ;;
    esac
done

STATE=${SSD_FRAME_TEST_STATE:-${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-$NAME}
NOEXT_NAME=$NAME-noext
NOEXT_STATE=${SSD_FRAME_TEST_STATE:-${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-$NAME}-noext
LATE_NAME=$NAME-late
LATE_STATE=${SSD_FRAME_TEST_STATE:-${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-$NAME}-late

case "$STATE" in
    /*) ;;
    *) STATE=$PWD/$STATE ;;
esac
LOG=$STATE/shell.log
PROBE_LOG=$STATE/probe.log

echo "== building =="
CARGO=${CARGO:-cargo}
"$CARGO" build -p ssd-decoration-proxy >/dev/null || die "could not build ssd-decoration-proxy"
if [ ! -x "$CLIENT" ] || [ "$ROOT/apps/ssd-decoration-proxy/test/test-client.c" -nt "$CLIENT" ]; then
    # shellcheck disable=SC2046
    cc -O2 -o "$CLIENT" "$ROOT/apps/ssd-decoration-proxy/test/test-client.c" \
        $(pkg-config --cflags --libs gtk4) || die "could not build the GTK client"
fi

echo "== user gtk.css =="
mkdir -p "$STATE/config/gtk-4.0" || die "cannot create $STATE/config"
cat > "$STATE/config/gtk-4.0/palette.css" <<'CSS'
@define-color window_bg_color #1b1b1b;
@define-color accent_bg_color #123456;
CSS
# The fixture exercises the parts of a theme file a user can have: an
# imported palette, named and variable colours, a shadow built from a
# variable, and a dark block that must not tint a light session.
cat > "$STATE/config/gtk-4.0/gtk.css" <<'CSS'
@import "palette.css";
@define-color window_fg_color white;
@define-color headerbar_bg_color #7a1f1f;
@define-color headerbar_fg_color white;
@media (prefers-color-scheme: dark) {
    @define-color headerbar_bg_color #202020;
}
:root {
    --ssd-radius: 20px;
    --window-radius: var(--ssd-radius);
    --ssd-shadow: 0 0 0 2px #00ff00;
}
window.csd { border-radius: 4px 6px 16px 20px; box-shadow: var(--ssd-shadow); }
window.csd:backdrop { box-shadow: 0 0 0 3px #0000ff; }
CSS

echo "== starting the private shell =="
SSD_FRAME_TEST_HOOK=1 \
SSD_FRAME_TEST_EXTRA_EXTENSION=$EXT_UUID \
SSD_DECORATION_BIN=$PROBE \
SSD_FRAME_TEST_REVALIDATE_SECONDS=2 \
SSD_FRAME_TEST_EXTRA_EXTENSION_SRC=$ROOT/extension \
    "$RUN_SHELL" --name "$NAME" --size "$SIZE" >/dev/null || die "shell start failed"
STARTED=1

for _ in $(seq 1 50); do
    grep -qF '[ssd-frame-shell] enabled' "$LOG" && break
    sleep 0.1
done
if ! grep -qF '[ssd-frame-shell] enabled' "$LOG"; then
    echo "!! the Shell frame extension did not load" >&2
    grep -aE 'ssd-frame-shell|JS ERROR|Extension' "$LOG" | tail -n 20 >&2
    exit 1
fi

# shellcheck disable=SC1090
. "$STATE/env.sh"
export SSD_DECORATION_TEST_SINGLE=1
export SSD_DECORATION_TEST_STAY=1
setsid "$PROBE" -- "$CLIENT" >"$PROBE_LOG" 2>&1 &
PROBE_PID=$!

echo "== waiting for a tagged window =="
WINDOWS=0
for _ in $(seq 1 100); do
    WINDOWS=$(field 'len(d["windows"])' 2>/dev/null || echo 0)
    [ "$WINDOWS" = 1 ] && break
    sleep 0.1
done
check 'the client window appeared' "$([ "$WINDOWS" = 1 ] && echo 1 || echo 0)"

TAG=$(field 'd["windows"][0].get("tag", "")' 2>/dev/null || true)
check 'the proxy tagged the toplevel ssd-frame:ssd' \
    "$([ "$TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" "tag=${TAG:-none}"

for _ in $(seq 1 50); do
    grep -qF '[ssd-frame-shell] decorate' "$LOG" && break
    sleep 0.1
done
check 'the Shell decorated the window' \
    "$(grep -qF '[ssd-frame-shell] decorate' "$LOG" && echo 1 || echo 0)"
ABOVE=$(field 'next((f.get("above") for f in d.get("frames", []) if f["title"] == "probe-default"), None)')
check 'the frame sits directly below its client' \
    "$([ "$ABOVE" = probe-default ] && echo 1 || echo 0)" "above=${ABOVE:-none}"
BUTTONS=$(field '"|".join(next((f["buttons"] for f in d.get("frames", []) if f["title"] == "probe-default"), []))')
check 'the titlebar buttons expose accessible names' \
    "$([ "$BUTTONS" = 'Minimize|Maximize|Close' ] && echo 1 || echo 0)" \
    "buttons=${BUTTONS:-none}"
SHADOW_LAYERS=$(field 'next((f.get("shadow_layers", 0) for f in d.get("frames", []) if f["title"] == "probe-default"), 0)')
check 'every shadow layer has its own actor' \
    "$([ "$SHADOW_LAYERS" = 2 ] && echo 1 || echo 0)" \
    "layers=${SHADOW_LAYERS:-0}"

echo "== published window list =="
WINDOW_FILE=$STATE/ssd-frame-windows.json
for _ in $(seq 1 40); do
    [ -s "$WINDOW_FILE" ] && break
    sleep 0.1
done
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
PUBLISHED_DECORATED=
for _ in $(seq 1 40); do
    PUBLISHED_DECORATED=$(python3 -c "
import json
try:
    data = json.load(open('$WINDOW_FILE'))
except Exception:
    data = []
entry = next((w for w in data if w.get('title') == 'probe-default'), None)
print('yes' if entry and entry.get('decorated') else 'no')
" 2>/dev/null || true)
    [ "$PUBLISHED_DECORATED" = yes ] && break
    sleep 0.1
done
check 'the published list marks the decorated window' \
    "$([ "$PUBLISHED_DECORATED" = yes ] && echo 1 || echo 0)" \
    "decorated=${PUBLISHED_DECORATED:-unknown}"

echo "== real-session check =="
SESSION_LOG=$STATE/check-session.log
if "$ROOT/extension/script/check-session.sh" >"$SESSION_LOG" 2>&1; then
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
    "$(grep -qF 'libadwaita radius=15 shadow=3 layers' "$LOG" && echo 1 || echo 0)"
check 'libadwaita supplies a high-contrast shadow' \
    "$(grep -qF 'contrast-shadow=yes' "$LOG" && echo 1 || echo 0)"
check 'libadwaita supplies a dialog shadow' \
    "$(grep -qF 'dialog-shadow=yes' "$LOG" && echo 1 || echo 0)"

# The headerbar separator and the control circles come from the installed
# libadwaita stylesheet, so the shade is the light or the dark one.
TITLEBAR_LINE=$(grep -F '[ssd-frame-shell] titlebar ' "$LOG" | tail -n 1)
check 'the titlebar draws the libadwaita headerbar shade' \
    "$(printf '%s\n' "$TITLEBAR_LINE" |
        grep -qE 'shade=rgba\(0, 0, 6, 0\.(12|36)\)' && echo 1 || echo 0)" \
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
gsettings set org.gnome.desktop.interface color-scheme prefer-dark
sleep 0.6
MARK=$(wc -l < "$LOG")
gsettings set org.gnome.desktop.interface color-scheme prefer-light
sleep 0.6
check 'the light scheme reaches the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'theme .* light' && echo 1 || echo 0)"
check 'the light gtk.css palette is read' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qF 'style radius=20 radii=4,6,16,20 headerbar=#7a1f1f accent=#123456 shadow=user' &&
        echo 1 || echo 0)"
LIGHT_TITLEBAR=$(tail -n +$((MARK + 1)) "$LOG" |
    grep -F '[ssd-frame-shell] titlebar ' | tail -n 1)
check 'the titlebar takes the light gtk.css colour' \
    "$(printf '%s\n' "$LIGHT_TITLEBAR" | grep -qF 'bg=#7a1f1f' &&
        echo 1 || echo 0)" "${LIGHT_TITLEBAR##*] }"
MARK=$(wc -l < "$LOG")
gsettings set org.gnome.desktop.interface color-scheme prefer-dark
sleep 0.6
check 'the dark scheme reaches the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'theme .* dark' && echo 1 || echo 0)"
check 'the dark gtk.css palette is read' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qF 'style radius=20 radii=4,6,16,20 headerbar=#202020 accent=#123456 shadow=user' &&
        echo 1 || echo 0)"
DARK_TITLEBAR=$(tail -n +$((MARK + 1)) "$LOG" |
    grep -F '[ssd-frame-shell] titlebar ' | tail -n 1)
check 'the titlebar takes the dark gtk.css colour' \
    "$(printf '%s\n' "$DARK_TITLEBAR" | grep -qF 'bg=#202020' &&
        echo 1 || echo 0)" "${DARK_TITLEBAR##*] }"
gsettings set org.gnome.desktop.interface color-scheme default
sleep 0.5

# Editing gtk.css must reach the open frames without a restart.
echo "== live gtk.css edit =="
GTK_CSS=$STATE/config/gtk-4.0/gtk.css
cp "$GTK_CSS" "$GTK_CSS.orig"
MARK=$(wc -l < "$LOG")
printf '\n@define-color headerbar_bg_color #6a1b1b;\n' >> "$GTK_CSS"
sleep 0.6
check 'editing gtk.css updates the chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qF 'headerbar=#6a1b1b' && echo 1 || echo 0)"
MARK=$(wc -l < "$LOG")
mv "$GTK_CSS.orig" "$GTK_CSS"
sleep 0.6
check 'restoring gtk.css updates the chrome again' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'headerbar=#(7a1f1f|202020)' && echo 1 || echo 0)"

# An imported palette is watched like the file that imports it.
PALETTE_CSS=$STATE/config/gtk-4.0/palette.css
cp "$PALETTE_CSS" "$PALETTE_CSS.orig"
MARK=$(wc -l < "$LOG")
printf '\n@define-color accent_bg_color #654321;\n' >> "$PALETTE_CSS"
sleep 0.6
check 'editing an imported gtk.css file updates the chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qF 'accent=#654321' && echo 1 || echo 0)"
MARK=$(wc -l < "$LOG")
mv "$PALETTE_CSS.orig" "$PALETTE_CSS"
sleep 0.6
check 'restoring the imported file updates the chrome again' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qF 'accent=#123456' && echo 1 || echo 0)"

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

TITLE_X=$((X + W / 2))
TITLE_Y=$((Y - 19))
call "$HOOK.PointerMove" "$TITLE_X" "$TITLE_Y"
call "$HOOK.CaptureStage" "$STATE/p0-window.png"
if [ -n "$RESERVE" ]; then
    OLD_Y=${RESERVE% *}
    GAP=$((Y - OLD_Y))
    check 'the frame reserves a 37 px titlebar strip' \
        "$([ "$GAP" = 37 ] && echo 1 || echo 0)" "gap=$GAP"
else
    check 'the frame reserves a 37 px titlebar strip' 0 'no reserve log'
fi

echo "== high contrast =="
MARK=$(wc -l < "$LOG")
gsettings set org.gnome.desktop.a11y.interface high-contrast true
sleep 0.6
check 'the high-contrast theme reaches the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'theme .* hc' && echo 1 || echo 0)"
check 'high contrast raises the window rim' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'shadow [0-9]+ (focus|backdrop) ring=rgba\(255, 255, 255, 0\.3\)' &&
        echo 1 || echo 0)"
HIGH_TITLEBAR=$(tail -n +$((MARK + 1)) "$LOG" |
    grep -F '[ssd-frame-shell] titlebar ' | tail -n 1)
check 'high contrast drops the headerbar shade for its border' \
    "$(printf '%s\n' "$HIGH_TITLEBAR" | grep -qF 'shade=none' &&
        echo 1 || echo 0)" "${HIGH_TITLEBAR##*] }"
check 'high contrast keeps its own titlebar palette' \
    "$(printf '%s\n' "$HIGH_TITLEBAR" |
        grep -qF 'bg=theme fg=theme' && echo 1 || echo 0)" \
    "${HIGH_TITLEBAR##*] }"
MARK=$(wc -l < "$LOG")
gsettings set org.gnome.desktop.a11y.interface high-contrast false
sleep 0.4
LIGHT_TITLEBAR=$(tail -n +$((MARK + 1)) "$LOG" |
    grep -F '[ssd-frame-shell] titlebar ' | tail -n 1)
check 'the headerbar shade returns after high contrast' \
    "$(printf '%s\n' "$LIGHT_TITLEBAR" | grep -qF 'shade=rgba(' &&
        echo 1 || echo 0)" "${LIGHT_TITLEBAR##*] }"

echo "== settings =="
SCHEMA_DIR=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
GSETTINGS=(gsettings --schemadir "$SCHEMA_DIR")
BASE_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame titlebar-height 31
sleep 0.5
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the titlebar height setting moves the client' \
    "$([ "$NEW_Y" = $((BASE_Y - 6)) ] && echo 1 || echo 0)" "y=$NEW_Y"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame titlebar-height 37
sleep 0.5
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'restoring the titlebar height restores the client' \
    "$([ "$NEW_Y" = "$BASE_Y" ] && echo 1 || echo 0)" "y=$NEW_Y"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame app-rules \
    '[{"glob":"*SsdProbeTest*","chrome":"none"}]'
sleep 0.6
check 'an app rule can drop the chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'drop .* rule' && echo 1 || echo 0)"
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'dropping the chrome releases the reserved strip' \
    "$([ "$NEW_Y" = $((BASE_Y - 37)) ] && echo 1 || echo 0)" "y=$NEW_Y"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame app-rules '[]'
sleep 0.7
check 'removing the rule decorates the window again' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'decorate' && echo 1 || echo 0)"
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 're-decorating reserves the strip again' \
    "$([ "$NEW_Y" = "$BASE_Y" ] && echo 1 || echo 0)" "y=$NEW_Y"

echo "== per-app chrome mode =="
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame app-rules \
    '[{"glob":"*SsdProbeTest*","chrome":"border"}]'
sleep 0.7
check 'an app rule can switch the chrome mode' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'chrome .* border' &&
        echo 1 || echo 0)"
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the per-app border releases the reserved strip' \
    "$([ "$NEW_Y" = "$OLD_Y" ] && echo 1 || echo 0)" \
    "y=$NEW_Y expected=$OLD_Y"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame app-rules '[]'
sleep 0.7
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'removing the per-app mode reserves the strip again' \
    "$([ "$NEW_Y" = "$BASE_Y" ] && echo 1 || echo 0)" "y=$NEW_Y"

echo "== compact border mode =="
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame chrome-mode border
sleep 0.7
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the compact border drops the reserved strip' \
    "$([ -n "$OLD_Y" ] && [ "$NEW_Y" = "$OLD_Y" ] && echo 1 || echo 0)" \
    "y=$NEW_Y expected=${OLD_Y:-unknown}"
check 'the frame switches to the border chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'chrome .* border' && echo 1 || echo 0)"
check 'the compact border draws no shadow' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'shadow .* border' && echo 1 || echo 0)"
BORDER_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", [])), None)')
check 'the compact border keeps its cluster hidden' \
    "$([ "$BORDER_BAR" = False ] && echo 1 || echo 0)" "visible=$BORDER_BAR"
call "$HOOK.CaptureStage" "$STATE/chrome-border.png"

BX=$(field 'd["windows"][0]["frame_rect"]["x"]')
BY=$(field 'd["windows"][0]["frame_rect"]["y"]')
BW=$(field 'd["windows"][0]["frame_rect"]["width"]')
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((BX + BW / 2))" "$((BY + 2))"
sleep 0.5
check 'hovering the top edge opens the compact cluster' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'cluster .* open' && echo 1 || echo 0)"
BORDER_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", [])), None)')
BC_X=$(field 'next((f.get("titlebar_x") for f in d.get("frames", [])), -1)')
BC_W=$(field 'next((f.get("titlebar_width") for f in d.get("frames", [])), 0)')
check 'the opened cluster is visible' \
    "$([ "$BORDER_BAR" = True ] && [ "$BC_W" -gt 0 ] && echo 1 || echo 0)" \
    "visible=$BORDER_BAR width=$BC_W"
CLUSTER_BELOW=$(field 'next((f.get("below") for f in d.get("frames", []) if f["title"] == "probe-default"), None)')
check 'the open cluster is stacked above its client' \
    "$([ "$CLUSTER_BELOW" = probe-default ] && echo 1 || echo 0)" \
    "below=${CLUSTER_BELOW:-none}"
check 'the cluster is small and sits at the right of the window' \
    "$([ "$BC_W" -lt $((BW / 2)) ] && [ $((BC_X - BX)) -gt $((BW / 2)) ] &&
       echo 1 || echo 0)" \
    "x=$BC_X width=$BC_W window=$BX,$BW"
call "$HOOK.CaptureStage" "$STATE/chrome-border-hover.png"

MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((BC_X + 20))" "$((BY + 24))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((BC_X + 80))" "$((BY + 24))"
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.5
MOVED_X=$(field 'd["windows"][0]["frame_rect"]["x"]')
check 'dragging the cluster moves the window' \
    "$([ $((MOVED_X - BX)) -ge 50 ] && [ $((MOVED_X - BX)) -le 70 ] &&
       echo 1 || echo 0)" "dx=$((MOVED_X - BX))"

MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((MOVED_X + BW / 2))" "$((BY + 200))"
sleep 0.6
check 'leaving the cluster closes it' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'cluster .* close' && echo 1 || echo 0)"
CLUSTER_ABOVE=$(field 'next((f.get("above") for f in d.get("frames", []) if f["title"] == "probe-default"), None)')
check 'the closed frame returns under its client' \
    "$([ "$CLUSTER_ABOVE" = probe-default ] && echo 1 || echo 0)" \
    "above=${CLUSTER_ABOVE:-none}"

echo "== sliding titlebar mode =="
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame chrome-mode sliding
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

SX=$(field 'd["windows"][0]["frame_rect"]["x"]')
SY=$(field 'd["windows"][0]["frame_rect"]["y"]')
SW=$(field 'd["windows"][0]["frame_rect"]["width"]')
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((SX + SW / 2))" "$((SY + 2))"
sleep 0.5
check 'hovering the top edge slides the titlebar out' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'slide .* open' && echo 1 || echo 0)"
check 'the sliding bar floats over the content' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* overlay' && echo 1 || echo 0)"
SLIDE_BELOW=$(field 'next((f.get("below") for f in d.get("frames", []) if f["title"] == "probe-default"), None)')
check 'the sliding bar is stacked above its client' \
    "$([ "$SLIDE_BELOW" = probe-default ] && echo 1 || echo 0)" \
    "below=${SLIDE_BELOW:-none}"
call "$HOOK.CaptureStage" "$STATE/chrome-sliding.png"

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

echo "== hover capsule mode =="
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame chrome-mode capsule
sleep 0.7
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the hover capsule drops the reserved strip' \
    "$([ "$NEW_Y" = "$SLID_Y" ] && echo 1 || echo 0)" \
    "y=$NEW_Y expected=$SLID_Y"
check 'the frame switches to the hover capsule' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'chrome .* capsule' && echo 1 || echo 0)"
check 'the capsule draws the compact outline' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'shadow .* border' && echo 1 || echo 0)"

MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((SLID_X + SLID_W / 2))" "$((SLID_Y + 2))"
sleep 0.5
check 'hovering the top edge opens the capsule' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'capsule .* open' && echo 1 || echo 0)"
call "$HOOK.CaptureStage" "$STATE/chrome-capsule.png"

MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((SLID_X + SLID_W / 2))" "$((SLID_Y + 200))"
sleep 0.5
check 'leaving the capsule closes it' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'capsule .* close' && echo 1 || echo 0)"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame chrome-mode always
sleep 0.7
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'switching back from the capsule reserves the titlebar strip' \
    "$([ "$NEW_Y" = $((SLID_Y + 37)) ] && echo 1 || echo 0)" "y=$NEW_Y"
check 'the always chrome is back' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'chrome .* always' && echo 1 || echo 0)"

echo "== colour sampling =="
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame auto-colors true
for _ in $(seq 1 40); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* rgb=' && break
    sleep 0.1
done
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
check 'the sampled titlebar and border are logged' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'colours [0-9]+ #[0-9a-f]{6} dark rgb=[0-9]+,[0-9]+,[0-9]+ border=#[0-9a-f]{6} fg=#[0-9a-f]{6}' &&
        echo 1 || echo 0)"
check 'the sampled border draws the frame rim' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'shadow [0-9]+ (focus|backdrop) ring=rgba\(' && echo 1 || echo 0)"

MARK=$(wc -l < "$LOG")
TOKEN=$("${GSETTINGS[@]}" get org.gnome.shell.extensions.ssd-frame resample-colors)
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame resample-colors \
    $((TOKEN + 1))
for _ in $(seq 1 40); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* rgb=' && break
    sleep 0.1
done
check 'refreshing the sample reads the window again' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* rgb=' && echo 1 || echo 0)"

MARK=$(wc -l < "$LOG")
SAMPLE_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame app-rules \
    '[{"glob":"*SsdProbeTest*","chrome":"full","colors":false}]'
for _ in $(seq 1 40); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* off' && break
    sleep 0.1
done
check 'an app rule can opt out of colour sampling' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* off' && echo 1 || echo 0)"
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the colour opt-out keeps the chrome' \
    "$([ "$NEW_Y" = "$SAMPLE_Y" ] && echo 1 || echo 0)" "y=$NEW_Y"

MARK=$(wc -l < "$LOG")
TOKEN=$("${GSETTINGS[@]}" get org.gnome.shell.extensions.ssd-frame resample-colors)
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame resample-colors \
    $((TOKEN + 1))
sleep 0.7
check 'a colour refresh leaves an opted-out window alone' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* rgb=' && echo 0 || echo 1)"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame app-rules '[]'
for _ in $(seq 1 40); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* rgb=' && break
    sleep 0.1
done
check 'removing the rule samples the window again' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* rgb=' && echo 1 || echo 0)"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame auto-colors false
sleep 0.5
check 'turning sampling off restores the theme colours' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* off' && echo 1 || echo 0)"
check 'turning sampling off restores the libadwaita rim' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'shadow [0-9]+ (focus|backdrop) ring=rgba\(255, 255, 255, 0\.07\)' &&
        echo 1 || echo 0)"

X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
W=$(field 'd["windows"][0]["frame_rect"]["width"]')

echo "== dragging the titlebar =="
call "$HOOK.PointerMove" "$((X + W / 2))" "$((Y - 19))"
sleep 0.1
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" $((X + W / 2 + 80)) $((Y + 21))
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.5

NEW_X=$(field 'd["windows"][0]["frame_rect"]["x"]')
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
DX=$((NEW_X - X))
DY=$((NEW_Y - Y))
check 'the client moved horizontally with the titlebar drag' \
    "$([ "$DX" -ge 70 ] && [ "$DX" -le 90 ] && echo 1 || echo 0)" "dx=$DX"
check 'the client moved down with the titlebar drag' \
    "$([ "$DY" -ge 30 ] && [ "$DY" -le 50 ] && echo 1 || echo 0)" "dy=$DY"

echo "== maximizing and restoring =="
X=$NEW_X
Y=$NEW_Y
SCHEMA_DIR=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
GSETTINGS=(gsettings --schemadir "$SCHEMA_DIR")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame panel-merge false
sleep 0.3
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((X + W / 2))" "$((Y - 19))"
call "$HOOK.PointerClick" "$((X + W / 2))" "$((Y - 19))" 1
call "$HOOK.PointerClick" "$((X + W / 2))" "$((Y - 19))" 1
sleep 0.8
MAX=$(field 'd["windows"][0]["maximized"]')
check 'double-click maximizes the window' \
    "$([ "$MAX" = True ] && echo 1 || echo 0)"
check 'panel-merge=false keeps an overlay strip' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* overlay' && echo 1 || echo 0)"
check 'panel-merge=false keeps the frame visible' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=false.*max=true' && echo 0 || echo 1)"
PANEL=$(field 'd.get("panel_title_visible")')
check 'panel-merge=false keeps the panel title hidden' \
    "$([ "$PANEL" = False ] && echo 1 || echo 0)" "panel=${PANEL:-unknown}"
FRAME_STYLE=$(field 'next((f.get("style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'a maximized frame is square' \
    "$(printf '%s\n' "$FRAME_STYLE" |
        grep -qF 'border-radius: 0px 0px 0px 0px' && echo 1 || echo 0)" \
    "$FRAME_STYLE"
TITLEBAR_STYLE=$(field 'next((f.get("titlebar_style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'an overlay titlebar is flush with the edge' \
    "$(printf '%s\n' "$TITLEBAR_STYLE" | grep -qF 'border-radius: 0;' &&
        echo 1 || echo 0)" "$TITLEBAR_STYLE"
MAX_EFFECTS=$(field 'd["windows"][0].get("effect_count", -1)')
check 'a maximized window leaves the actor effect-free' \
    "$([ "$MAX_EFFECTS" = 0 ] && echo 1 || echo 0)" \
    "effects=${MAX_EFFECTS:-unknown}"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame panel-merge true
sleep 0.7
check 'enabling panel-merge takes the title into the panel' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'panel title [0-9]' && echo 1 || echo 0)"
check 'enabling panel-merge hides the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=false.*max=true' && echo 1 || echo 0)"
PANEL=$(field 'd.get("panel_title_visible")')
check 'enabling panel-merge shows the panel title' \
    "$([ "$PANEL" = True ] && echo 1 || echo 0)" "panel=${PANEL:-unknown}"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame panel-merge false
sleep 0.6
check 'turning panel-merge off clears the panel title' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'panel title cleared' &&
        echo 1 || echo 0)"
PANEL=$(field 'd.get("panel_title_visible")')
check 'turning panel-merge off keeps the panel title hidden' \
    "$([ "$PANEL" = False ] && echo 1 || echo 0)" "panel=${PANEL:-unknown}"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame panel-merge true
sleep 0.6
PANEL=$(field 'd.get("panel_title_visible")')
check 'turning panel-merge back on shows the panel title' \
    "$([ "$PANEL" = True ] && echo 1 || echo 0)" "panel=${PANEL:-unknown}"
call "$HOOK.CaptureStage" "$STATE/p0-maximized.png"

MARK=$(wc -l < "$LOG")
call "$HOOK.SetMaximized" probe-default false
sleep 0.8
MAX=$(field 'd["windows"][0]["maximized"]')
check 'the window restores' "$([ "$MAX" = False ] && echo 1 || echo 0)"
check 'the frame returns after restore' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=true' && echo 1 || echo 0)"
check 'the panel title clears after restore' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'panel title cleared' && echo 1 || echo 0)"

X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
call "$HOOK.CaptureStage" "$STATE/p0-restored.png"

echo "== half-maximized (edge tiled) window =="
MARK=$(wc -l < "$LOG")
call "$HOOK.SetMaximizeFlags" probe-default true false
sleep 0.8
HALF=$(field 'd["windows"][0]["maximized"]')
check 'a half-maximized window stays unmaximized' \
    "$([ "$HALF" = False ] && echo 1 || echo 0)"
HALF_STYLE=$(field 'next((f.get("style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'a half-maximized window draws a square frame' \
    "$(printf '%s\n' "$HALF_STYLE" |
        grep -qF 'border-radius: 0px 0px 0px 0px' && echo 1 || echo 0)" \
    "$HALF_STYLE"
check 'a half-maximized window drops the content effect' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'effect .* off' &&
        echo 1 || echo 0)"
HALF_EFFECTS=$(field 'd["windows"][0].get("effect_count", -1)')
check 'a half-maximized window leaves the actor effect-free' \
    "$([ "$HALF_EFFECTS" = 0 ] && echo 1 || echo 0)" \
    "effects=${HALF_EFFECTS:-unknown}"
MARK=$(wc -l < "$LOG")
call "$HOOK.SetMaximizeFlags" probe-default false false
sleep 0.8
RESTORED_STYLE=$(field 'next((f.get("style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'leaving the half-maximized state restores the frame radius' \
    "$(printf '%s\n' "$RESTORED_STYLE" |
        grep -qF '16px 20px' && echo 1 || echo 0)" "$RESTORED_STYLE"
check 'leaving the half-maximized state restores the content effect' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'effect .* on' &&
        echo 1 || echo 0)"
REST_HALF_EFFECTS=$(field 'd["windows"][0].get("effect_count", -1)')
check 'leaving the half-maximized state reattaches the effect' \
    "$([ "${REST_HALF_EFFECTS:-0}" -ge 1 ] && echo 1 || echo 0)" \
    "effects=${REST_HALF_EFFECTS:-unknown}"

echo "== fullscreen =="
MARK=$(wc -l < "$LOG")
call "$HOOK.SetFullscreen" probe-default true
sleep 0.8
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
    "window=$FULL_X,$FULL_Y ${FULL_W}x${FULL_H} " \
    "monitor=$MON_X,$MON_Y ${MON_W}x${MON_H}"
FULL_EFFECTS=$(field 'd["windows"][0].get("effect_count", -1)')
check 'fullscreen leaves the client actor effect-free' \
    "$([ "$FULL_EFFECTS" = 0 ] && echo 1 || echo 0)" \
    "effects=${FULL_EFFECTS:-unknown}"
FULL_FRAME=$(field 'next((f.get("visible") for f in d["frames"] if f.get("title") == "probe-default"), None)')
check 'fullscreen keeps the frame actor hidden' \
    "$([ "$FULL_FRAME" = False ] && echo 1 || echo 0)" \
    "frame=${FULL_FRAME:-unknown}"
call "$HOOK.SetFullscreen" probe-default false
sleep 0.8
FULL=$(field 'd["windows"][0]["fullscreen"]')
check 'leaving fullscreen restores the frame' \
    "$([ "$FULL" = False ] && tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=true' && echo 1 || echo 0)"
check 'leaving fullscreen restores the effect' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'effect .* on' && echo 1 || echo 0)"
REST_EFFECTS=$(field 'd["windows"][0].get("effect_count", -1)')
check 'leaving fullscreen reattaches the content effect' \
    "$([ "${REST_EFFECTS:-0}" -ge 1 ] && echo 1 || echo 0)" \
    "effects=${REST_EFFECTS:-unknown}"

echo "== overview =="
MARK=$(wc -l < "$LOG")
call "$HOOK.SetOverview" true
sleep 0.9
check 'the overview hides the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=false' && echo 1 || echo 0)"
call "$HOOK.SetOverview" false
sleep 0.9
check 'leaving the overview restores the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=true' && echo 1 || echo 0)"

echo "== minimize =="
MARK=$(wc -l < "$LOG")
call "$HOOK.SetMinimized" probe-default true
sleep 0.6
check 'minimizing hides the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=false.*min=true' && echo 1 || echo 0)"
call "$HOOK.SetMinimized" probe-default false
sleep 0.7
check 'restoring from minimize shows the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=true' && echo 1 || echo 0)"

echo "== workspaces =="
MARK=$(wc -l < "$LOG")
call "$HOOK.SwitchWorkspace" 1 true
sleep 0.9
check 'the frame hides on another workspace' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=false' && echo 1 || echo 0)"
call "$HOOK.SwitchWorkspace" 0 false
sleep 0.9
check 'the frame returns on the original workspace' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=true' && echo 1 || echo 0)"

echo "== disabling and re-enabling the extension =="
CURRENT_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
MARK=$(wc -l < "$LOG")
gnome-extensions disable "$EXT_UUID"
for _ in $(seq 1 50); do
    tail -n +$((MARK + 1)) "$LOG" |
        grep -qF '[ssd-frame-shell] disabled' && break
    sleep 0.1
done
check 'the extension disables cleanly' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qF '[ssd-frame-shell] disabled' && echo 1 || echo 0)"
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'disabling the extension releases the reserved strip' \
    "$([ "$NEW_Y" = $((CURRENT_Y - 37)) ] && echo 1 || echo 0)" \
    "y=$NEW_Y expected=$((CURRENT_Y - 37))"
check 'disabling logs no JS error' \
    "$(! tail -n +$((MARK + 1)) "$LOG" | grep -qE 'JS ERROR|CRITICAL.*ssd-frame-shell' && echo 1 || echo 0)"
check 'disabling removes the published window list' \
    "$([ ! -e "$WINDOW_FILE" ] && echo 1 || echo 0)"

MARK=$(wc -l < "$LOG")
gnome-extensions enable "$EXT_UUID"
for _ in $(seq 1 50); do
    tail -n +$((MARK + 1)) "$LOG" |
        grep -qF '[ssd-frame-shell] enabled' && break
    sleep 0.1
done
FRAMES=$(tail -n +$((MARK + 1)) "$LOG" | grep -c 'decorate')
check 'the extension can be enabled again' \
    "$([ "$FRAMES" -ge 1 ] && echo 1 || echo 0)" "frames=$FRAMES"
check 're-enabling decorates the window exactly once' \
    "$([ "$FRAMES" = 1 ] && echo 1 || echo 0)" "frames=$FRAMES"
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 're-enabling reserves the strip without drift' \
    "$([ "$NEW_Y" = "$CURRENT_Y" ] && echo 1 || echo 0)" \
    "y=$NEW_Y expected=$CURRENT_Y"

echo "== resizing from the edges =="
call "$HOOK.Focus" probe-default
sleep 0.4
read -r X Y W H <<<"$(info | python3 -c '
import json, sys
r = json.load(sys.stdin)["windows"][0]["frame_rect"]
print(r["x"], r["y"], r["width"], r["height"])
')"
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((X + W - 2))" "$((Y + H / 2))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((X + W + 78))" "$((Y + H / 2))"
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.5
NEW_W=$(field 'd["windows"][0]["frame_rect"]["width"]')
check 'the right edge resizes the window' \
    "$([ "$NEW_W" -ge $((W + 70)) ] && [ "$NEW_W" -le $((W + 90)) ] && echo 1 || echo 0)" \
    "width=$NEW_W"
W=$NEW_W

Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
H=$(field 'd["windows"][0]["frame_rect"]["height"]')
TOP=$((Y - 37 + 2))
call "$HOOK.PointerMove" "$((X + W / 2))" "$TOP"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((X + W / 2))" "$((TOP - 40))"
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.5
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
NEW_H=$(field 'd["windows"][0]["frame_rect"]["height"]')
check 'the top edge grows the window upwards' \
    "$([ "$NEW_Y" -le $((Y - 35)) ] && [ "$NEW_H" -ge $((H + 35)) ] && echo 1 || echo 0)" \
    "y=$NEW_Y height=$NEW_H"
Y=$NEW_Y
H=$NEW_H

echo "== snapping to the left half =="
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((X + W / 2))" "$((Y - 19))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" 6 300
sleep 0.3
call "$HOOK.CaptureStage" "$STATE/p1-snap-preview.png"
call "$HOOK.PointerButton" 1 false
sleep 0.8

read -r SX SY SW SH <<<"$(info | python3 -c '
import json, sys
r = json.load(sys.stdin)["windows"][0]["frame_rect"]
print(r["x"], r["y"], r["width"], r["height"])
')"
check 'the drag snaps to the left half' \
    "$([ "$SX" = 0 ] && [ "$SY" = 32 ] && [ "$SW" = 640 ] && [ "$SH" = 768 ] && echo 1 || echo 0)" \
    "rect=$SX,$SY ${SW}x$SH"
check 'the frame switches to overlay mode' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* overlay' && echo 1 || echo 0)"
check 'the overlay window uses a flat shadow' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'shadow .* flat' && echo 1 || echo 0)"
RADII=$(field '" ".join(str(x) for x in d["windows"][0].get("content_radii", []))')
check 'the snapped window squares its bottom corners' \
    "$([ "$RADII" = "0 0 0 0" ] && echo 1 || echo 0)" \
    "radii=${RADII:-none}"
call "$HOOK.CaptureStage" "$STATE/p1-snapped.png"

echo "== dragging away from the top edge =="
# The snapped window has no reserved strip: its bar is drawn over the top of
# the content. Pulling it down has to reserve the strip in the same motion,
# or the bar jumps above the pointer and the client stays un-offset.
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((SW / 2))" "$((SY + 19))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((SW / 2 + 40))" "$((SY + 219))"
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.6
DRAG_X=$(field 'd["windows"][0]["frame_rect"]["x"]')
DRAG_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'the drag takes the window off the top edge' \
    "$([ "$DRAG_X" = 40 ] && [ "$DRAG_Y" -gt $((SY + 100)) ] && echo 1 || echo 0)" \
    "rect=$DRAG_X,$DRAG_Y"
check 'leaving the top edge reserves the titlebar strip' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'reserve .* drag' && echo 1 || echo 0)"
check 'the bar keeps following the pointer out of the overlay' \
    "$([ "$DRAG_Y" = $((SY + 200 + 37)) ] && echo 1 || echo 0)" \
    "y=$DRAG_Y expected=$((SY + 200 + 37))"
check 'the frame returns to the reserved layout' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* reserved' && echo 1 || echo 0)"

# Dragging a reserved window up keeps its bar in the work area instead of
# letting it slide behind the top panel and flipping the frame to overlay.
MARK=$(wc -l < "$LOG")
BAR_Y=$((DRAG_Y - 37))
call "$HOOK.PointerMove" "$((DRAG_X + SW / 2))" "$((BAR_Y + 19))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((DRAG_X + SW / 2))" 0
sleep 0.3
TOP_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'dragging a reserved window up stops the bar at the work area top' \
    "$([ "$TOP_Y" = 69 ] && echo 1 || echo 0)" "y=$TOP_Y"
check 'the reserved window does not flip into the overlay' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* overlay' && echo 0 || echo 1)"
call "$HOOK.PointerMove" "$((DRAG_X + SW / 2))" 120
sleep 0.2
call "$HOOK.PointerButton" 1 false
sleep 0.5

MARK=$(wc -l < "$LOG")
call "$HOOK.WindowMove" probe-default "$SX" "$SY"
sleep 0.6
RESTORED_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'moving back to the top edge returns to the overlay strip' \
    "$([ "$RESTORED_Y" = "$SY" ] && tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'mode .* overlay' && echo 1 || echo 0)" "y=$RESTORED_Y"

# The window is tiled at the top edge now. It may still remember a reserved
# strip from an earlier state, but an overlay window keeps Mutter's rect; a
# rule that drops the chrome must not shift it up by the titlebar height.
echo "== releasing an overlay window =="
OVERLAY_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame app-rules \
    '[{"glob":"*SsdProbeTest*","chrome":"none"}]'
sleep 0.7
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'dropping the chrome keeps an overlay window in place' \
    "$([ "$NEW_Y" = "$OVERLAY_Y" ] && echo 1 || echo 0)" \
    "y=$NEW_Y expected=$OVERLAY_Y"
check 'the overlay window drops its chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'drop .* rule' && echo 1 || echo 0)"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame app-rules '[]'
sleep 0.7
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 're-decorating the overlay window leaves it in place' \
    "$([ "$NEW_Y" = "$OVERLAY_Y" ] && echo 1 || echo 0)" \
    "y=$NEW_Y expected=$OVERLAY_Y"
check 'the overlay window regains its chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'decorate' && echo 1 || echo 0)"

echo "== closing from the overlay titlebar =="
call "$HOOK.PointerClick" "$((SW - 18))" "$((SY + 19))" 1
CLOSED=0
for _ in $(seq 1 30); do
    [ "$(field 'len(d["windows"])')" = 0 ] && CLOSED=1 && break
    sleep 0.1
done
check 'the close button closes the client' "$CLOSED"

echo "== Qt client =="
QT_BIN=$ROOT/apps/ssd-decoration-proxy/test/test-client-qt
if pkg-config --exists Qt6Widgets; then
    if [ ! -x "$QT_BIN" ] ||
        [ "$ROOT/apps/ssd-decoration-proxy/test/test-client-qt.cpp" -nt "$QT_BIN" ]; then
        # shellcheck disable=SC2046
        g++ -std=c++17 -fPIC -O2 -o "$QT_BIN" \
            "$ROOT/apps/ssd-decoration-proxy/test/test-client-qt.cpp" \
            $(pkg-config --cflags --libs Qt6Widgets) ||
            die "could not build the Qt client"
    fi
    MARK=$(wc -l < "$LOG")
    setsid "$PROBE" -- "$QT_BIN" >"$STATE/probe-qt.log" 2>&1 &
    PROBE3_PID=
PROBE4_PID=$!
    COUNT=0
    for _ in $(seq 1 100); do
        COUNT=$(field 'len(d["windows"])' 2>/dev/null || echo 0)
        [ "$COUNT" -ge 2 ] && break
        sleep 0.1
    done
    QT_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["title"] == "qt-default"), "")' 2>/dev/null || true)
    FRAME_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["title"] == "qt-frameless"), "")' 2>/dev/null || true)
    check 'the Qt client windows appeared' \
        "$([ "$COUNT" -ge 2 ] && echo 1 || echo 0)" "windows=$COUNT"
    check 'the Qt default window is tagged SSD' \
        "$([ "$QT_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" "tag=${QT_TAG:-none}"
    check 'the Qt frameless window is not tagged SSD' \
        "$([ "$FRAME_TAG" != ssd-frame:ssd ] && echo 1 || echo 0)" "tag=${FRAME_TAG:-none}"
    check 'the Shell decorated the Qt window' \
        "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'decorate.*qt-default' && echo 1 || echo 0)"
    call "$HOOK.Focus" qt-frameless
    sleep 0.4
    check 'losing focus marks the frame as a backdrop' \
        "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'focus .* false' && echo 1 || echo 0)"
    check 'the backdrop shadow replaces the focused shadow' \
        "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'shadow .* backdrop' && echo 1 || echo 0)"
    check 'the backdrop titlebar takes the gtk.css window colour' \
        "$(tail -n +$((MARK + 1)) "$LOG" |
            grep -q 'titlebar .* bg=#1b1b1b ' && echo 1 || echo 0)"
    check 'the backdrop fades the titlebar contents to half' \
        "$(tail -n +$((MARK + 1)) "$LOG" |
            grep -q 'focus .* false handle=128' && echo 1 || echo 0)"
    call "$HOOK.WindowClose" qt-default
    call "$HOOK.WindowClose" qt-frameless
    sleep 0.3
    kill -- "-$PROBE3_PID" 2>/dev/null || true
    PROBE3_PID=
PROBE4_PID=
else
    echo "   skip Qt: Qt6Widgets is not installed"
fi

echo "== a dialog child in a CSD application =="
MARK=$(wc -l < "$LOG")
SSD_DECORATION_TEST_SSD_CHILD=1 setsid "$PROBE" -- "$CLIENT" \
    >"$STATE/probe-dialog.log" 2>&1 &
PROBE4_PID=$!
COUNT=0
for _ in $(seq 1 100); do
    COUNT=$(field 'len(d["windows"])' 2>/dev/null || echo 0)
    [ "$COUNT" -ge 2 ] && break
    sleep 0.1
done
CHILD_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["title"] == "probe-ssd-child"), "")' 2>/dev/null || true)
MAIN_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["title"] == "probe-csd-main"), "")' 2>/dev/null || true)
check 'the SSD dialog child appeared' \
    "$([ "$COUNT" -ge 2 ] && echo 1 || echo 0)" "windows=$COUNT"
check 'the dialog child is tagged SSD' \
    "$([ "$CHILD_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" "tag=${CHILD_TAG:-none}"
for _ in $(seq 1 30); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q 'decorate.*probe-ssd-child' && break
    sleep 0.1
done
check 'the Shell decorates the dialog child' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'decorate.*probe-ssd-child' && echo 1 || echo 0)"
check 'the CSD main window stays untagged' \
    "$([ "$MAIN_TAG" != ssd-frame:ssd ] && echo 1 || echo 0)" "tag=${MAIN_TAG:-none}"
call "$HOOK.WindowClose" probe-ssd-child
call "$HOOK.WindowClose" probe-csd-main
sleep 0.3
kill -- "-$PROBE4_PID" 2>/dev/null || true
PROBE4_PID=

echo "== a transient dialog =="
MARK=$(wc -l < "$LOG")
SSD_DECORATION_TEST_DIALOG=1 setsid "$PROBE" -- "$CLIENT" \
    >"$STATE/probe-modal.log" 2>&1 &
PROBE4_PID=$!
for _ in $(seq 1 100); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q 'decorate .* "probe-dialog"' && break
    sleep 0.1
done
sleep 0.3
check 'the modal dialog is decorated' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'decorate .* "probe-dialog"' && echo 1 || echo 0)"
DIALOG_BUTTONS=$(field 'next((f["buttons"] for f in d["frames"] if f["title"] == "probe-dialog"), [])' 2>/dev/null || true)
check 'a dialog offers only the close control' \
    "$([ "$DIALOG_BUTTONS" = "['Close']" ] && echo 1 || echo 0)" \
    "buttons=${DIALOG_BUTTONS:-none}"
MAIN_BUTTONS=$(field 'next((f["buttons"] for f in d["frames"] if f["title"] == "probe-default"), [])' 2>/dev/null || true)
check 'a normal window keeps all three controls' \
    "$([ "$MAIN_BUTTONS" = "['Minimize', 'Maximize', 'Close']" ] && echo 1 || echo 0)" \
    "buttons=${MAIN_BUTTONS:-none}"
call "$HOOK.WindowClose" probe-dialog
call "$HOOK.WindowClose" probe-default
sleep 0.3
kill -- "-$PROBE4_PID" 2>/dev/null || true
PROBE4_PID=

echo "== multiple windows in one client =="
MARK=$(wc -l < "$LOG")
setsid env -u SSD_DECORATION_TEST_SINGLE \
    SSD_DECORATION_TEST_STAY=1 "$PROBE" -- "$CLIENT" \
    >"$STATE/probe-multi.log" 2>&1 &
PROBE6_PID=$!
COUNT=0
for _ in $(seq 1 100); do
    COUNT=$(field 'len(d["windows"])' 2>/dev/null || echo 0)
    [ "$COUNT" -ge 3 ] && break
    sleep 0.1
done
TAGGED=$(field 'sum(1 for w in d["windows"] if w.get("tag") == "ssd-frame:ssd")' 2>/dev/null || echo 0)
check 'the multi-window client opened three windows' \
    "$([ "$COUNT" -ge 3 ] && echo 1 || echo 0)" "windows=$COUNT"
check 'every SSD toplevel is tagged' \
    "$([ "$TAGGED" -ge 2 ] && echo 1 || echo 0)" "tagged=$TAGGED"
for _ in $(seq 1 30); do
    [ "$(tail -n +$((MARK + 1)) "$LOG" | grep -c 'decorate')" -ge "$TAGGED" ] && break
    sleep 0.1
done
FRAMES=$(tail -n +$((MARK + 1)) "$LOG" | grep -c 'decorate')
check 'each tagged toplevel gets its own frame' \
    "$([ "$FRAMES" -ge "$TAGGED" ] && echo 1 || echo 0)" "frames=$FRAMES tagged=$TAGGED"
check 'the CSD window gets no frame' \
    "$([ "$FRAMES" = "$TAGGED" ] && echo 1 || echo 0)" "frames=$FRAMES tagged=$TAGGED"
for title in probe-default probe-custom probe-undecorated; do
    call "$HOOK.WindowClose" "$title"
done
sleep 0.3
kill -- "-$PROBE6_PID" 2>/dev/null || true
PROBE6_PID=

echo "== upstream selection and socket activation =="
ORIGINAL_DISPLAY=$(getenv WAYLAND_DISPLAY)

# The listening socket is never a valid upstream: the proxy would connect to
# its own acceptor. The guard runs before binding, so the name stays free.
if timeout 3 env SSD_DECORATION_UPSTREAM=wayland-own \
    WAYLAND_DISPLAY=wayland-own "$PROBE" --listen wayland-own \
    >"$STATE/own-upstream.log" 2>&1; then
    OWN_STATUS=0
else
    OWN_STATUS=1
fi
check 'the proxy refuses its own socket as upstream' "$OWN_STATUS"
check 'the refusal names the upstream variable' \
    "$(grep -q 'SSD_DECORATION_UPSTREAM' "$STATE/own-upstream.log" && echo 1 || echo 0)"

# With WAYLAND_DISPLAY pointing at the proxy itself, only the explicit
# upstream can reach Mutter. This is the layout the user service uses.
MARK=$(wc -l < "$LOG")
WAYLAND_DISPLAY=wayland-ssd SSD_DECORATION_UPSTREAM=$ORIGINAL_DISPLAY \
    setsid "$PROBE" --listen override-proxy >"$STATE/upstream-proxy.log" 2>&1 &
OVERRIDE_PID=$!
for _ in $(seq 1 50); do
    [ -S "$XDG_RUNTIME_DIR/override-proxy" ] && break
    sleep 0.1
done
check 'the proxy listens with an explicit upstream' \
    "$([ -S "$XDG_RUNTIME_DIR/override-proxy" ] && echo 1 || echo 0)"
check 'the proxy logs the upstream override' \
    "$(grep -q "session proxy -> $ORIGINAL_DISPLAY" \
        "$STATE/upstream-proxy.log" && echo 1 || echo 0)"
WAYLAND_DISPLAY=override-proxy setsid "$CLIENT" \
    >"$STATE/override-client.log" 2>&1 &
OVERRIDE_CLIENT_PID=$!
WINDOWS=0
for _ in $(seq 1 100); do
    WINDOWS=$(field 'len(d["windows"])' 2>/dev/null || echo 0)
    [ "$WINDOWS" -ge 1 ] && break
    sleep 0.1
done
OVERRIDE_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["tag"] == "ssd-frame:ssd"), "")' 2>/dev/null || true)
check 'a client through the explicit upstream is tagged' \
    "$([ "$OVERRIDE_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" \
    "tag=${OVERRIDE_TAG:-none}"
for _ in $(seq 1 30); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q 'decorate' && break
    sleep 0.1
done
check 'the Shell decorates the client from the explicit upstream' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'decorate' && echo 1 || echo 0)"
call "$HOOK.WindowClose" probe-default
kill "$OVERRIDE_CLIENT_PID" 2>/dev/null || true
OVERRIDE_CLIENT_PID=
for _ in $(seq 1 50); do
    [ "$(field 'len(d["windows"])' 2>/dev/null || echo 0)" = 0 ] && break
    sleep 0.1
done
kill "$OVERRIDE_PID" 2>/dev/null || true
OVERRIDE_PID=
sleep 0.2

# The installed user socket owns wayland-ssd and passes the listening fd to
# the service. Simulate systemd: a Python parent binds, moves the fd to 3 and
# execs the proxy with LISTEN_FDS, so the proxy must not create or unlink the
# socket itself.
ACTIVATED=wayland-activated
MARK=$(wc -l < "$LOG")
python3 - "$XDG_RUNTIME_DIR/$ACTIVATED" "$PROBE" "$ACTIVATED" "$ORIGINAL_DISPLAY" \
    >"$STATE/activated-proxy.log" 2>&1 <<'PY' &
import os
import socket
import sys

path, proxy, name, upstream = sys.argv[1:5]
try:
    os.unlink(path)
except FileNotFoundError:
    pass
sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
sock.bind(path)
sock.listen(16)
fd = sock.fileno()
os.set_inheritable(fd, True)
os.dup2(fd, 3)
os.environ["LISTEN_FDS"] = "1"
os.environ["LISTEN_PID"] = str(os.getpid())
os.environ["SSD_DECORATION_UPSTREAM"] = upstream
os.environ["WAYLAND_DISPLAY"] = name
os.execv(proxy, [proxy, "--listen", name])
PY
ACTIVATED_PID=$!
for _ in $(seq 1 50); do
    "$PROBE" --check --display "$ACTIVATED" >/dev/null 2>&1 && break
    sleep 0.1
done
check 'the activated proxy answers the connectivity check' \
    "$("$PROBE" --check --display "$ACTIVATED" >/dev/null 2>&1 && echo 1 || echo 0)"
check 'the proxy logs the inherited socket' \
    "$(grep -q 'socket activation' "$STATE/activated-proxy.log" && echo 1 || echo 0)"
WAYLAND_DISPLAY=$ACTIVATED setsid "$CLIENT" \
    >"$STATE/activated-client.log" 2>&1 &
ACTIVATED_CLIENT_PID=$!
WINDOWS=0
for _ in $(seq 1 100); do
    WINDOWS=$(field 'len(d["windows"])' 2>/dev/null || echo 0)
    [ "$WINDOWS" -ge 1 ] && break
    sleep 0.1
done
ACTIVATED_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["tag"] == "ssd-frame:ssd"), "")' 2>/dev/null || true)
check 'a client on the activated socket is tagged' \
    "$([ "$ACTIVATED_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" \
    "tag=${ACTIVATED_TAG:-none}"
for _ in $(seq 1 30); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q 'decorate' && break
    sleep 0.1
done
check 'the Shell decorates a client from the activated socket' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'decorate' && echo 1 || echo 0)"
call "$HOOK.WindowClose" probe-default
kill "$ACTIVATED_CLIENT_PID" 2>/dev/null || true
ACTIVATED_CLIENT_PID=
for _ in $(seq 1 50); do
    [ "$(field 'len(d["windows"])' 2>/dev/null || echo 0)" = 0 ] && break
    sleep 0.1
done
kill "$ACTIVATED_PID" 2>/dev/null || true
ACTIVATED_PID=
check 'the activated proxy leaves the socket to systemd' \
    "$([ -S "$XDG_RUNTIME_DIR/$ACTIVATED" ] && echo 1 || echo 0)"
rm -f "$XDG_RUNTIME_DIR/$ACTIVATED"

echo "== session helper =="
ORIGINAL_DISPLAY=$(getenv WAYLAND_DISPLAY)
check 'the proxy check rejects a missing socket' \
    "$("$PROBE" --check --display wayland-ssd >/dev/null 2>&1 && echo 0 || echo 1)"
MARK=$(wc -l < "$LOG")
SSD_DECORATION_BIN=$PROBE apps/ssd-decoration-proxy/script/ssd-decoration-session \
    --setup >"$STATE/session-setup.log" 2>&1
for _ in $(seq 1 50); do
    [ -S "$XDG_RUNTIME_DIR/wayland-ssd" ] && break
    sleep 0.1
done
check 'the session helper starts the listening proxy' \
    "$([ -S "$XDG_RUNTIME_DIR/wayland-ssd" ] && echo 1 || echo 0)"
check 'the listening proxy answers the connectivity check' \
    "$("$PROBE" --check --display wayland-ssd >/dev/null 2>&1 && echo 1 || echo 0)"
check 'the session helper records the service upstream' \
    "$([ "$(cat "$XDG_RUNTIME_DIR/ssd-decoration-session/env" 2>/dev/null)" = \
        "SSD_DECORATION_UPSTREAM=$WAYLAND_DISPLAY" ] && echo 1 || echo 0)"
for _ in $(seq 1 50); do
    [ "$(getenv WAYLAND_DISPLAY)" = wayland-ssd ] && break
    sleep 0.2
done
check 'the extension routes new launches at the proxy' \
    "$([ "$(getenv WAYLAND_DISPLAY)" = wayland-ssd ] && echo 1 || echo 0)" \
    "display=$(getenv WAYLAND_DISPLAY)"
SSD_DECORATION_BIN=$PROBE \
SSD_DECORATION_TEST_SINGLE=1 SSD_DECORATION_TEST_STAY=1 \
    setsid apps/ssd-decoration-proxy/script/ssd-decoration-session \
    --run -- "$CLIENT" >"$STATE/session-client.log" 2>&1 &
SESSION_CLIENT_PID=$!
WINDOWS=0
for _ in $(seq 1 100); do
    WINDOWS=$(field 'len(d["windows"])' 2>/dev/null || echo 0)
    [ "$WINDOWS" -ge 1 ] && break
    sleep 0.1
done
SESSION_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["tag"] == "ssd-frame:ssd"), "")' 2>/dev/null || true)
check 'a client launched through the helper is tagged' \
    "$([ "$SESSION_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" "tag=${SESSION_TAG:-none}"
for _ in $(seq 1 30); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q 'decorate' && break
    sleep 0.1
done
check 'the helper client is decorated' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'decorate' && echo 1 || echo 0)"
call "$HOOK.WindowClose" probe-default
kill "$SESSION_CLIENT_PID" 2>/dev/null || true
sleep 0.3

"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame route-launches false
for _ in $(seq 1 50); do
    [ "$(getenv WAYLAND_DISPLAY)" = "$ORIGINAL_DISPLAY" ] && break
    sleep 0.2
done
check 'turning launch routing off restores the Shell display' \
    "$([ "$(getenv WAYLAND_DISPLAY)" = "$ORIGINAL_DISPLAY" ] && echo 1 || echo 0)" \
    "display=$(getenv WAYLAND_DISPLAY)"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.ssd-frame route-launches true
for _ in $(seq 1 50); do
    [ "$(getenv WAYLAND_DISPLAY)" = wayland-ssd ] && break
    sleep 0.2
done
check 'turning launch routing back on routes again' \
    "$([ "$(getenv WAYLAND_DISPLAY)" = wayland-ssd ] && echo 1 || echo 0)" \
    "display=$(getenv WAYLAND_DISPLAY)"

MARK=$(wc -l < "$LOG")
call "$HOOK.Spawn" \
    "env SSD_DECORATION_TEST_SINGLE=1 SSD_DECORATION_TEST_STAY=1 $CLIENT"
WINDOWS=0
for _ in $(seq 1 100); do
    WINDOWS=$(field 'len(d["windows"])' 2>/dev/null || echo 0)
    [ "$WINDOWS" -ge 1 ] && break
    sleep 0.1
done
LAUNCH_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["tag"] == "ssd-frame:ssd"), "")' 2>/dev/null || true)
check 'a Shell launch inherits the proxy display' \
    "$([ "$LAUNCH_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" "tag=${LAUNCH_TAG:-none}"
for _ in $(seq 1 30); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q 'decorate' && break
    sleep 0.1
done
check 'the Shell decorates a launched client' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'decorate' && echo 1 || echo 0)"
call "$HOOK.WindowClose" probe-default
sleep 0.3

apps/ssd-decoration-proxy/script/ssd-decoration-session --stop \
    >/dev/null 2>&1 || true
for _ in $(seq 1 50); do
    [ "$(getenv WAYLAND_DISPLAY)" = "$ORIGINAL_DISPLAY" ] && break
    sleep 0.2
done
check 'stopping the proxy restores the Shell display' \
    "$([ "$(getenv WAYLAND_DISPLAY)" = "$ORIGINAL_DISPLAY" ] && echo 1 || echo 0)" \
    "display=$(getenv WAYLAND_DISPLAY)"

# A crashed proxy leaves its socket file behind. The next liveness probe must
# stop routing instead of sending launches to a dead socket.
SSD_DECORATION_BIN=$PROBE apps/ssd-decoration-proxy/script/ssd-decoration-session \
    --setup >"$STATE/session-restart.log" 2>&1
for _ in $(seq 1 50); do
    [ -S "$XDG_RUNTIME_DIR/wayland-ssd" ] &&
        [ "$(getenv WAYLAND_DISPLAY)" = wayland-ssd ] && break
    sleep 0.2
done
check 'the restarted proxy routes launches again' \
    "$([ "$(getenv WAYLAND_DISPLAY)" = wayland-ssd ] && echo 1 || echo 0)" \
    "display=$(getenv WAYLAND_DISPLAY)"
PROXY_PID=$(cat "$XDG_RUNTIME_DIR/ssd-decoration-session/pid" 2>/dev/null ||
    true)
[ -n "$PROXY_PID" ] && kill -9 "$PROXY_PID" 2>/dev/null || true
for _ in $(seq 1 50); do
    [ "$(getenv WAYLAND_DISPLAY)" = "$ORIGINAL_DISPLAY" ] && break
    sleep 0.2
done
check 'a crashed proxy restores the Shell display' \
    "$([ "$(getenv WAYLAND_DISPLAY)" = "$ORIGINAL_DISPLAY" ] && echo 1 || echo 0)" \
    "display=$(getenv WAYLAND_DISPLAY)"
UPSTREAM=$(cat "$XDG_RUNTIME_DIR/ssd-decoration-session/upstream")
FALLBACK=$(SSD_DECORATION_BIN=$PROBE \
    apps/ssd-decoration-proxy/script/ssd-decoration-session --print-env)
check 'the session helper falls back to Mutter at a stale socket' \
    "$(printf '%s\n' "$FALLBACK" | grep -qF "WAYLAND_DISPLAY=$UPSTREAM" &&
        echo 1 || echo 0)" "${FALLBACK:-empty}"
apps/ssd-decoration-proxy/script/ssd-decoration-session --stop \
    >/dev/null 2>&1 || true
sleep 0.3

echo "== session installer =="
if "$ROOT/apps/ssd-decoration-proxy/script/check-install.sh" \
    >"$STATE/install-check.log" 2>&1; then
    check 'the session installer installs and uninstalls its files' 1
else
    check 'the session installer installs and uninstalls its files' 0
    cat "$STATE/install-check.log"
fi

echo "== without the extension: no SSD advertisement =="
SSD_FRAME_TEST_HOOK=1 \
    "$RUN_SHELL" --name "$NOEXT_NAME" --size "$SIZE" >/dev/null ||
    die "the no-extension shell did not start"
STARTED_NOEXT=1
# shellcheck disable=SC1090
. "$NOEXT_STATE/env.sh"
setsid "$PROBE" -- "$CLIENT" >"$STATE/probe-noext.log" 2>&1 &
PROBE2_PID=$!
WINDOWS=0
for _ in $(seq 1 100); do
    WINDOWS=$(field 'len(d["windows"])' 2>/dev/null || echo 0)
    [ "$WINDOWS" = 1 ] && break
    sleep 0.1
done
check 'the client still maps without the extension' \
    "$([ "$WINDOWS" = 1 ] && echo 1 || echo 0)"
TAG=$(field 'd["windows"][0].get("tag", "")' 2>/dev/null || true)
check 'no toplevel tag without the extension' \
    "$([ -z "$TAG" ] && echo 1 || echo 0)" "tag=${TAG:-none}"
check 'the proxy reports the extension is missing' \
    "$(grep -q 'shell_ready=false' "$STATE/probe-noext.log" && echo 1 || echo 0)"
call "$HOOK.WindowClose" probe-default
sleep 0.5
"$RUN_SHELL" --name "$NOEXT_NAME" --stop >/dev/null 2>&1
STARTED_NOEXT=0

echo "== a proxy started before the extension =="
SSD_FRAME_TEST_HOOK=1 \
SSD_FRAME_TEST_EXTRA_EXTENSION=$EXT_UUID \
SSD_FRAME_TEST_EXTRA_EXTENSION_DISABLED=1 \
SSD_FRAME_TEST_EXTRA_EXTENSION_SRC=$ROOT/extension \
    "$RUN_SHELL" --name "$LATE_NAME" --size "$SIZE" >/dev/null ||
    die "the late-readiness shell did not start"
STARTED_LATE=1
# shellcheck disable=SC1090
. "$LATE_STATE/env.sh"
LATE_LOG=$LATE_STATE/shell.log
LATE_PROXY_LOG=$LATE_STATE/proxy.log
setsid "$PROBE" --listen late-proxy >"$LATE_PROXY_LOG" 2>&1 &
PROBE5_PID=$!
for _ in $(seq 1 50); do
    [ -S "$XDG_RUNTIME_DIR/late-proxy" ] && break
    sleep 0.1
done
check 'the proxy starts without the extension' \
    "$(grep -q 'shell_ready=false' "$LATE_PROXY_LOG" && echo 1 || echo 0)"

WAYLAND_DISPLAY=late-proxy SSD_DECORATION_TEST_SINGLE=1 \
SSD_DECORATION_TEST_STAY=1 setsid "$CLIENT" \
    >"$LATE_STATE/client-csd.log" 2>&1 &
CLIENT_CSD_PID=$!
WINDOWS=0
for _ in $(seq 1 100); do
    WINDOWS=$(field 'len(d["windows"])' 2>/dev/null || echo 0)
    [ "$WINDOWS" -ge 1 ] && break
    sleep 0.1
done
TAG=$(field 'd["windows"][0].get("tag", "")' 2>/dev/null || true)
check 'a client before the extension stays untagged' \
    "$([ "$WINDOWS" -ge 1 ] && [ -z "$TAG" ] && echo 1 || echo 0)" "tag=${TAG:-none}"

gnome-extensions enable "$EXT_UUID"
for _ in $(seq 1 50); do
    grep -qF '[ssd-frame-shell] enabled' "$LATE_LOG" && break
    sleep 0.1
done
check 'the extension can be enabled at runtime' \
    "$(grep -qF '[ssd-frame-shell] enabled' "$LATE_LOG" && echo 1 || echo 0)"

WAYLAND_DISPLAY=late-proxy SSD_DECORATION_TEST_SINGLE=1 \
SSD_DECORATION_TEST_STAY=1 setsid "$CLIENT" \
    >"$LATE_STATE/client-ssd.log" 2>&1 &
CLIENT_SSD_PID=$!
WINDOWS=0
for _ in $(seq 1 100); do
    WINDOWS=$(field 'len(d["windows"])' 2>/dev/null || echo 0)
    [ "$WINDOWS" -ge 2 ] && break
    sleep 0.1
done
TAGGED=$(field 'sum(1 for w in d["windows"] if w.get("tag") == "ssd-frame:ssd")' 2>/dev/null || echo 0)
check 'the next client through the same proxy is tagged' \
    "$([ "$TAGGED" -ge 1 ] && echo 1 || echo 0)" "tagged=$TAGGED"
check 'the Shell decorates the late client' \
    "$(grep -q 'decorate' "$LATE_LOG" && echo 1 || echo 0)"
call "$HOOK.WindowClose" probe-default
call "$HOOK.WindowClose" probe-default
kill "$CLIENT_CSD_PID" "$CLIENT_SSD_PID" 2>/dev/null || true
kill "$PROBE5_PID" 2>/dev/null || true
PROBE5_PID=
sleep 0.3
"$RUN_SHELL" --name "$LATE_NAME" --stop >/dev/null 2>&1
STARTED_LATE=0

echo "== colour derivation =="
COLORS_LOG=$STATE/colors.log
gjs -m "$HERE/check-colors.gjs" >"$COLORS_LOG" 2>&1
COLORS_STATUS=$?
check 'the colour derivation checks exit cleanly' \
    "$([ "$COLORS_STATUS" = 0 ] && echo 1 || echo 0)"
while IFS= read -r line; do
    case "$line" in
        "ok "*) check "${line#ok }" 1 ;;
        "fail "*) check "${line#fail }" 0 ;;
    esac
done <"$COLORS_LOG"
if [ "$COLORS_STATUS" != 0 ]; then
    sed 's/^/     /' "$COLORS_LOG" | tail -n 20 >&2
fi

echo "== window style parsing =="
STYLE_LOG=$STATE/style.log
gjs -m "$HERE/check-style.gjs" >"$STYLE_LOG" 2>&1
STYLE_STATUS=$?
check 'the libadwaita style checks exit cleanly' \
    "$([ "$STYLE_STATUS" = 0 ] && echo 1 || echo 0)"
while IFS= read -r line; do
    case "$line" in
        "ok "*) check "${line#ok }" 1 ;;
        "fail "*) check "${line#fail }" 0 ;;
    esac
done <"$STYLE_LOG"
if [ "$STYLE_STATUS" != 0 ]; then
    sed 's/^/     /' "$STYLE_LOG" | tail -n 20 >&2
fi

echo "== preferences window =="
# shellcheck disable=SC1090
. "$STATE/env.sh"
PREFS_LOG=$STATE/prefs.log
GSETTINGS_SCHEMA_DIR=$SCHEMA_DIR GDK_BACKEND=wayland \
    gjs -m "$HERE/check-prefs.gjs" >"$PREFS_LOG" 2>&1
PREFS_STATUS=$?
check 'the preferences window builds' \
    "$([ "$PREFS_STATUS" = 0 ] && echo 1 || echo 0)"
check 'the preferences window logs no warnings' \
    "$(! grep -qE 'CRITICAL|WARNING' "$PREFS_LOG" && echo 1 || echo 0)"
while IFS= read -r line; do
    case "$line" in
        "ok "*) check "${line#ok }" 1 ;;
        "fail "*) check "${line#fail }" 0 ;;
    esac
done <"$PREFS_LOG"
if [ "$PREFS_STATUS" != 0 ]; then
    sed 's/^/     /' "$PREFS_LOG" | tail -n 20 >&2
fi

echo "== installed preferences launcher =="
MARK=$(wc -l < "$LOG")
gnome-extensions prefs "$EXT_UUID" >"$STATE/prefs-app.log" 2>&1
for _ in $(seq 1 60); do
    tail -n +$((MARK + 1)) "$LOG" |
        grep -qF '[ssd-frame-prefs] window filled' && break
    sleep 0.1
done
check 'gnome-extensions prefs opens the installed window' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qF '[ssd-frame-prefs] window filled' && echo 1 || echo 0)"
sleep 0.3
call "$HOOK.CaptureStage" "$STATE/prefs-window.png"
# The prefs window lives in the session's extension-prefs service; stop that
# one process (it belongs to this private bus) so the shell can shut down.
PREFS_OWNER=$(gdbus call --session --dest org.freedesktop.DBus \
    --object-path /org/freedesktop/DBus \
    --method org.freedesktop.DBus.GetNameOwner \
    org.gnome.Shell.Extensions 2>/dev/null |
    sed -E "s/.*'(:[^']+)'.*/\1/")
PREFS_PID=$(gdbus call --session --dest org.freedesktop.DBus \
    --object-path /org/freedesktop/DBus \
    --method org.freedesktop.DBus.GetConnectionUnixProcessID \
    "$PREFS_OWNER" 2>/dev/null | tr -dc '0-9')
[ -n "$PREFS_PID" ] && kill "$PREFS_PID" 2>/dev/null || true

echo
echo "== St shadow definitions =="
SHADOW_WARNINGS=$(grep -ac 'Ignoring excess values in shadow definition' "$LOG" || true)
check 'St accepts every shadow definition' \
    "$([ "${SHADOW_WARNINGS:-0}" = 0 ] && echo 1 || echo 0)" \
    "warnings=${SHADOW_WARNINGS:-0}"

echo
echo "== $CHECKS checks, $FAILURES failed =="
echo "   state: $STATE"
if [ "$FAILURES" -gt 0 ]; then
    exit 1
fi
