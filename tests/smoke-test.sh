#!/bin/bash
# Headless smoke test for the Shell frame backend (P0).
#
# It starts a disposable GNOME Shell with the ssd-frame extension and its
# test hook, runs the decoration proxy around a GTK client, and checks:
#
#   * the proxy tags the toplevel ssd-frame:ssd and the Shell decorates it;
#   * the client is moved down by the titlebar height (reserved strip);
#   * dragging the titlebar moves the client window;
#   * double-clicking the titlebar maximizes it and hides the titlebar;
#   * restoring brings the reserved strip back;
#   * the window menu offers fullscreen to window, which keeps a fullscreen
#     client at its window rect with the frame, the panel and edge resizing;
#     the same entry works for a CSD window through its own window menu;
#   * the close button closes the client.
#
# Nothing here touches the user's
# desktop: the shell, its D-Bus session and its Wayland socket are private.
#
# Usage:
#   tests/smoke-test.sh
#   tests/smoke-test.sh --name my-shell-test
#
# State, screenshots and logs stay under
# ${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-<name>.

set -u

# Exercise the debug logs the smoke/perf checks assert on.
export SSD_FRAME_DEBUG=${SSD_FRAME_DEBUG:-1}

# The test sources each private shell's env.sh to talk to its bus and display.
# Keep the caller's display environment so secondary private shells (and the
# D-Bus services they activate) do not inherit a stale DISPLAY/XAUTHORITY or
# runtime dir from an earlier, already stopped shell.
BASE_UNSET=()
BASE_SET=()
for _base_var in DISPLAY XAUTHORITY WAYLAND_DISPLAY XDG_RUNTIME_DIR \
    DBUS_SESSION_BUS_ADDRESS GSETTINGS_SCHEMA_DIR; do
    if _base_val=$(printenv "$_base_var"); then
        BASE_SET+=("$_base_var=$_base_val")
    else
        BASE_UNSET+=(-u "$_base_var")
    fi
done
BASE_ENV=("${BASE_UNSET[@]}" "${BASE_SET[@]}")
unset _base_var _base_val BASE_UNSET BASE_SET

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
RUN_SHELL=$ROOT/tests/run-test-shell.sh
PROXY_OVERRIDE=${SSD_DECORATION_BIN:-}
PROBE=${PROXY_OVERRIDE:-$ROOT/target/debug/ssd-decoration-proxy}
export SSD_DECORATION_BIN=$PROBE
CLIENT=${SSD_FRAME_TEST_CLIENT:-$ROOT/tests/clients/test-client}
NAME=${SSD_FRAME_TEST_NAME:-ssd-shell-smoke-$$}
SIZE=1280x800
EXT_UUID=window-tweaks@yilozt
HOOK=org.gnome.Shell.Extensions.SsdFrame.Test
HOOK_PATH=/org/gnome/Shell/Extensions/SsdFrame/Test
PROBE_PID=
PROBE2_PID=
PROBE3_PID=
PROBE4_PID=
PROBE5_PID=
PROBE6_PID=
CSD_W2W_PID=
PHOTO_PROXY_PID=
ACTIVATED_PID=
ACTIVATED_CLIENT_PID=
OVERRIDE_PID=
OVERRIDE_CLIENT_PID=
CLIENT_CSD_PID=
CLIENT_SSD_PID=
CSD_SQUARE_PID=
UNTAGGED_W2W_PID=
DISABLE_CLIENT_PID=
RELAUNCHED_PID=
RESTART_CLIENT_PID=
STARTED=0
STARTED_NOEXT=0
STARTED_LATE=0
STARTED_DISABLE=0
CHECKS=0
FAILURES=0

usage() {
    cat <<'EOF'
Run the Shell frame smoke test.

Usage:
  tests/smoke-test.sh [--devkit] [--name NAME] [--size WxH]

Options:
  --devkit      nested/devkit shell in a window on the current display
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

click_dialog() {
    gdbus call --session --dest org.gnome.Shell --object-path "$HOOK_PATH" \
        --method "$HOOK.ClickDialogButton" "$1" 2>/dev/null |
        grep -q 'true'
}

# shot_check MODE PNG X Y R G B TOLERANCE - 'pixel' matches, 'avoid' must not.
shot_check() {
    gjs -m "$HERE/check-shot.gjs" "$@" >/dev/null 2>&1
}

proxy_pid() {
    python3 - "$XDG_RUNTIME_DIR" "$PROBE" "${1:-wayland-ssd}" <<'PY'
import os
import sys
runtime, probe, display = sys.argv[1:4]
for pid in os.listdir('/proc'):
    if not pid.isdigit():
        continue
    try:
        env = open(f'/proc/{pid}/environ', 'rb').read().split(b'\0')
        if f'XDG_RUNTIME_DIR={runtime}'.encode() not in env:
            continue
        cmd = open(f'/proc/{pid}/cmdline', 'rb').read().split(b'\0')
        if probe.encode() in cmd and b'--listen' in cmd and display.encode() in cmd:
            print(pid)
            break
    except OSError:
        continue
PY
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
    if [ -n "$CSD_W2W_PID" ]; then
        kill -- "-$CSD_W2W_PID" 2>/dev/null || kill "$CSD_W2W_PID" 2>/dev/null
        CSD_W2W_PID=
    fi
    if [ -n "$UNTAGGED_W2W_PID" ]; then
        kill -- "-$UNTAGGED_W2W_PID" 2>/dev/null ||
            kill "$UNTAGGED_W2W_PID" 2>/dev/null
        UNTAGGED_W2W_PID=
    fi
    if [ -n "$PHOTO_PROXY_PID" ]; then
        kill -- "-$PHOTO_PROXY_PID" 2>/dev/null ||
            kill "$PHOTO_PROXY_PID" 2>/dev/null
        PHOTO_PROXY_PID=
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
    for pid in "$CLIENT_CSD_PID" "$CLIENT_SSD_PID" "$CSD_SQUARE_PID" \
        "$DISABLE_CLIENT_PID" "$RELAUNCHED_PID" "$RESTART_CLIENT_PID"; do
        [ -n "$pid" ] && kill "$pid" 2>/dev/null
    done
    CLIENT_CSD_PID=
    CLIENT_SSD_PID=
    CSD_SQUARE_PID=
    DISABLE_CLIENT_PID=
    RELAUNCHED_PID=
    RESTART_CLIENT_PID=
    if [ "$STARTED_LATE" = 1 ]; then
        "$RUN_SHELL" --name "$LATE_NAME" --stop >/dev/null 2>&1
        STARTED_LATE=0
    fi
    if [ "$STARTED_DISABLE" = 1 ]; then
        "$RUN_SHELL" --name "$DISABLE_NAME" --stop >/dev/null 2>&1
        STARTED_DISABLE=0
    fi
}
trap stop_all EXIT INT TERM HUP

SHELL_MODE_ARGS=()
while [ $# -gt 0 ]; do
    case "$1" in
        --devkit)
            SHELL_MODE_ARGS=(--devkit)
            shift
            ;;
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

SHELL_VERSION=$(gnome-shell --version 2>/dev/null | awk '{print $NF}')
SHELL_MAJOR=${SHELL_VERSION%%.*}
case "$SHELL_MAJOR" in
    ''|*[!0-9]*) SHELL_MAJOR=0 ;;
esac
HAS_EXTERNAL_CONSTRAINT=0
# The constraint rectangle setter is in Shell 51+; 50's GI binding exposes
# ExternalConstraintInfo.new_rect as a read-only boxed copy.
[ "$SHELL_MAJOR" -ge 51 ] && HAS_EXTERNAL_CONSTRAINT=1
if [ "$SHELL_MAJOR" -le 47 ]; then
    ADW_DEFAULT_RADIUS=12
    ADW_DEFAULT_LAYERS=5
elif [ "$SHELL_MAJOR" -eq 48 ]; then
    ADW_DEFAULT_RADIUS=15
    ADW_DEFAULT_LAYERS=5
else
    ADW_DEFAULT_RADIUS=15
    ADW_DEFAULT_LAYERS=3
fi
if [ "$SHELL_MAJOR" -le 46 ]; then
    ADW_SHADE_PATTERN='0\.06|0\.18'
else
    ADW_SHADE_PATTERN='0\.12|0\.36'
fi
CSD_SHADOW_LAYERS=$ADW_DEFAULT_LAYERS
if [ "$SHELL_MAJOR" -le 48 ]; then
    CSD_SHADOW_LAYERS=$((CSD_SHADOW_LAYERS - 1))
fi

STATE=${SSD_FRAME_TEST_STATE:-${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-$NAME}
NOEXT_NAME=$NAME-noext
NOEXT_STATE=${SSD_FRAME_TEST_STATE:-${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-$NAME}-noext
LATE_NAME=$NAME-late
LATE_STATE=${SSD_FRAME_TEST_STATE:-${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-$NAME}-late
DISABLE_NAME=$NAME-disable
DISABLE_STATE=${SSD_FRAME_TEST_STATE:-${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-$NAME}-disable

case "$STATE" in
    /*) ;;
    *) STATE=$PWD/$STATE ;;
esac
LOG=$STATE/shell.log
PROBE_LOG=$STATE/probe.log

echo "== building =="
CARGO=${CARGO:-cargo}
if [ -n "$PROXY_OVERRIDE" ]; then
    [ -x "$PROBE" ] || die "SSD_DECORATION_BIN is not executable: $PROBE"
else
    "$CARGO" build -p ssd-decoration-proxy >/dev/null ||
        die "could not build ssd-decoration-proxy"
fi
if [ -z "${SSD_FRAME_TEST_CLIENT:-}" ] &&
    { [ ! -x "$CLIENT" ] || [ "$ROOT/tests/clients/test-client.c" -nt "$CLIENT" ]; }; then
    # shellcheck disable=SC2046
    cc -O2 -o "$CLIENT" "$ROOT/tests/clients/test-client.c" \
        $(pkg-config --cflags --libs gtk4) || die "could not build the GTK client"
fi
[ -x "$CLIENT" ] || die "test client is not executable: $CLIENT"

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
/* GTK nests rules inside at-rules; a block reader that stops at the first }
   would lose every rule after these and drop the radius and control art. */
@media (prefers-color-scheme: dark) {
    :root { --ssd-nested-probe: 1; }
}
@keyframes ssd-nested-probe {
    from { opacity: 0; }
    to { opacity: 1; }
}
:root {
    --ssd-radius: 20px;
    --window-radius: var(--ssd-radius);
    --ssd-shadow: 0 0 0 2px #00ff00;
}
window.csd { border-radius: 4px 6px 16px 20px; box-shadow: var(--ssd-shadow); }
window.csd:backdrop { box-shadow: 0 0 0 3px #0000ff; }
/* The dark variant draws two hard border rings and a distinct outline. A
   dark sampled titlebar must take this whole border set, not the light one. */
@media (prefers-color-scheme: dark) {
    window.csd {
        outline: 1px solid #ff00ff;
        box-shadow: 0 0 0 2px #00ff00, 0 0 0 1px #0000ff;
    }
    window.csd:backdrop { box-shadow: 0 0 0 2px #00ff00, 0 0 0 1px #0000ff; }
}
windowcontrols { border-spacing: 4px; }
windowcontrols > button > image {
    padding: 0;
    background-color: transparent;
    border-radius: 9999px;
}
/* GTK4's GtkWindowControls is the tree the frame draws. The hover rule is the
   one a real theme (Tahoe-Dark) uses: it pads the control and pulls the
   layout back with a negative margin, which St cannot take. */
windowcontrols > button {
    min-width: 12px;
    min-height: 12px;
    padding: 0;
    margin: 0 2px;
    border-radius: 9999px;
    color: transparent;
    background-color: #345678;
}
windowcontrols > button.close { background-color: #ff4245; }
windowcontrols > button:hover {
    padding: 2px;
    margin: -2px 0;
    background-color: #00ff00;
}
windowcontrols > button:backdrop { opacity: 0.5; }
/* A GTK3-only titlebutton block stays in real themes; GTK4 never gives its
   window controls that class, so the frame must not paint it either. */
headerbar button.titlebutton.close { background-color: #123456; }

CSS

# The installed libadwaita sheet lives inside the mapped library. Point the
# probe at a copy so the test can replace the sheet the way a package update
# does; the extension watches the file and re-probes it.
ADW_CSS=$STATE/libadwaita.css
gjs -m "$ROOT/extension/lib/probe/adw-probe.js" > "$ADW_CSS" ||
    die "could not copy the libadwaita stylesheet"

echo "== starting the private shell =="
SSD_FRAME_TEST_HOOK=1 \
SSD_FRAME_TEST_ADWAITA_CSS=$ADW_CSS \
SSD_FRAME_TEST_EXTRA_EXTENSION=$EXT_UUID \
SSD_DECORATION_BIN=$PROBE \
SSD_FRAME_TEST_REVALIDATE_SECONDS=2 \
SSD_FRAME_TEST_EXTRA_EXTENSION_SRC=$ROOT/extension \
    "$RUN_SHELL" --name "$NAME" --size "$SIZE" "${SHELL_MODE_ARGS[@]}" >/dev/null || die "shell start failed"
STARTED=1

for _ in $(seq 1 50); do
    grep -qF '[window-tweaks] enabled' "$LOG" && break
    sleep 0.1
done
if ! grep -qF '[window-tweaks] enabled' "$LOG"; then
    echo "!! the Shell frame extension did not load" >&2
    grep -aE 'window-tweaks|JS ERROR|Extension' "$LOG" | tail -n 20 >&2
    exit 1
fi

# shellcheck disable=SC1090
. "$STATE/env.sh"
PROXY_DISPLAY=${SSD_FRAME_SESSION_DISPLAY:-wayland-ssd}
export SSD_DECORATION_TEST_SINGLE=1
export SSD_DECORATION_TEST_STAY=1
export SSD_DECORATION_TEST_RECOLOR_FILE=$STATE/recolor
rm -f "$STATE/recolor"
# The tag channel belongs to the extension-managed proxy on 46-48, so test
# clients connect to that proxy directly on every supported Shell version.
setsid env WAYLAND_DISPLAY="$PROXY_DISPLAY" "$CLIENT" >"$PROBE_LOG" 2>&1 &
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
    grep -qF '[window-tweaks] decorate' "$LOG" && break
    sleep 0.1
done
check 'the Shell decorated the window' \
    "$(grep -qF '[window-tweaks] decorate' "$LOG" && echo 1 || echo 0)"
# Mutter's initial placement differs across Shell versions; some releases put
# the window close to the work-area top where the reserved strip would extend
# above the panel and the frame correctly switches to overlay mode. Move it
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
check 'the resize handles carry the edge cursors' \
    "$([ "$CURSORS" = 'nw|n|ne|w|e|sw|s|se' ] && echo 1 || echo 0)" \
    "cursors=$CURSORS"
check 'the resize handles are reactive' \
    "$([ "$REACTIVE" = '1|1|1|1|1|1|1|1' ] && echo 1 || echo 0)" \
    "reactive=$REACTIVE"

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
    grep -F '[window-tweaks] titlebar ' | tail -n 1)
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
    grep -F '[window-tweaks] titlebar ' | tail -n 1)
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

# A theme may give its inner headerbar its own corners. The frame's top edge
# is the window, so it must keep the window radius the content clips below,
# not the headerbar's 2/8.
MARK=$(wc -l < "$LOG")
cp "$GTK_CSS" "$GTK_CSS.bar"
printf '\nheaderbar { border-top-left-radius: 2px; border-top-right-radius: 8px; }\n' \
    >> "$GTK_CSS"
sleep 0.6
BAR_STYLE=$(field 'next((f.get("titlebar_style", "") for f in d["frames"] if f["title"] == "probe-default"), "")')
check 'the titlebar keeps the window radius, not the headerbar radius' \
    "$(printf '%s' "$BAR_STYLE" | grep -qF 'border-radius: 4px 6px 0 0' &&
        echo 1 || echo 0)" "$BAR_STYLE"
mv "$GTK_CSS.bar" "$GTK_CSS"
sleep 0.4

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
sleep 1
check 'replacing the libadwaita sheet reloads the chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'libadwaita reloaded radius=21 shadow=' && echo 1 || echo 0)"
MARK=$(wc -l < "$LOG")
mv "$ADW_CSS.orig" "$ADW_CSS"
sleep 1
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
# The reserved strip puts the client THEME_BAR below the decorated frame
# origin. Use that origin as the baseline for the chrome-mode checks below,
# since the test moved the window after Mutter's initial placement.
OLD_Y=$((Y - THEME_BAR))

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
sleep 0.4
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
sleep 0.8
THEME_HEIGHT=$(field 'next((f.get("titlebar_height", 0) for f in d.get("frames", []) if f["title"] == "probe-default"), 0)')
check 'the theme headerbar height reaches the frame' \
    "$([ "$THEME_HEIGHT" = 43 ] && echo 1 || echo 0)" "height=${THEME_HEIGHT:-none}"
CLOSE_RECT=$(field 'next((b for f in d.get("frames", []) if f["title"] == "probe-default" for b in f.get("button_rects", []) if b.get("name") == "Close"), None)')
CLOSE_GAP=$(field 'next((f["titlebar_x"] + f["titlebar_width"] - (b["x"] + b["width"]) for f in d.get("frames", []) if f["title"] == "probe-default" for b in f.get("button_rects", []) if b.get("name") == "Close"), -1)')
check 'the theme controls padding reaches the frame' \
    "$([ "$CLOSE_GAP" -ge 13 ] && [ "$CLOSE_GAP" -le 24 ] && echo 1 || echo 0)" \
    "gap=${CLOSE_GAP:-none} rect=${CLOSE_RECT:-none}"
MARK=$(wc -l < "$LOG")
mv "$GTK_CSS.metrics" "$GTK_CSS"
sleep 0.8
THEME_HEIGHT=$(field 'next((f.get("titlebar_height", 0) for f in d.get("frames", []) if f["title"] == "probe-default"), 0)')
check 'the theme height returns after the edit' \
    "$([ "$THEME_HEIGHT" = "$THEME_BAR" ] && echo 1 || echo 0)" "height=${THEME_HEIGHT:-none}"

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
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 're-decorating reserves the strip again' \
    "$([ "$NEW_Y" = "$BASE_Y" ] && echo 1 || echo 0)" "y=$NEW_Y"

# The corner-radius setting overrides the libadwaita fallback, while an
# explicit radius in the user's gtk.css still wins over the setting.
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
    "$([ "$DEFAULT_RADII" = "0|0|$ADW_DEFAULT_RADIUS|$ADW_DEFAULT_RADIUS" ] &&
        echo 1 || echo 0)" "radii=${DEFAULT_RADII:-none}"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks corner-radius 26
sleep 0.5
CUSTOM_RADII=$(field 'next(("|".join(str(round(float(x))) for x in w.get("content_radii", [])) for w in d["windows"] if w["title"] == "probe-default"), "")')
CUSTOM_TITLE=$(field 'next((f.get("titlebar_style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'the corner radius setting reaches the window' \
    "$([ "$CUSTOM_RADII" = '0|0|26|26' ] &&
        printf '%s' "$CUSTOM_TITLE" | grep -qF 'border-radius: 26px 26px 0 0' &&
        echo 1 || echo 0)" \
    "radii=${CUSTOM_RADII:-none} titlebar=${CUSTOM_TITLE:-none}"
mv "$GTK_CSS.radius" "$GTK_CSS"
sleep 0.9
CSS_RADII=$(field 'next(("|".join(str(round(float(x))) for x in w.get("content_radii", [])) for w in d["windows"] if w["title"] == "probe-default"), "")')
CSS_TITLE=$(field 'next((f.get("titlebar_style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'an explicit gtk.css radius wins over the corner radius setting' \
    "$([ "$CSS_RADII" = '0|0|16|20' ] &&
        printf '%s' "$CSS_TITLE" | grep -qF 'border-radius: 4px 6px 0 0' &&
        echo 1 || echo 0)" \
    "radii=${CSS_RADII:-none} titlebar=${CSS_TITLE:-none}"
"${GSETTINGS[@]}" reset org.gnome.shell.extensions.window-tweaks corner-radius
sleep 0.5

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

echo "== sliding titlebar mode =="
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
check 'the sampled titlebar colour is logged' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'colours [0-9]+ #[0-9a-f]{6} dark rgb=[0-9]+,[0-9]+,[0-9]+ fg=#[0-9a-f]{6}' &&
        echo 1 || echo 0)"
# This fixture is in the light Shell scheme, but its dark blue sampled titlebar
# is dark, so it must take the dark theme's full border set: the #ff00ff
# outline and both the green and blue hard shadow rings.
for _ in $(seq 1 20); do
    tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'shadow [0-9]+ (focus|backdrop) ring=#ff00ff layers=2' && break
    sleep 0.05
done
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
check 'only the window top edge is sampled' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'colours .* strip=6' && echo 1 || echo 0)"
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

# Surface damage drives a coalesced sample: force a fresh periodic sample so
# its 800 ms timer restarts, then change the client's top-edge colour. The
# damage path must refresh the sampled colour well before that fallback fires.
MARK=$(wc -l < "$LOG")
TOKEN=$("${GSETTINGS[@]}" get org.gnome.shell.extensions.window-tweaks resample-colors)
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks resample-colors \
    $((TOKEN + 1))
for _ in $(seq 1 40); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* rgb=' && break
    sleep 0.05
done
MARK=$(wc -l < "$LOG")
START_NS=$(date +%s%N)
rm -f "$STATE/recolor"
touch "$STATE/recolor"
RECOLORED=0
DAMAGE_MS=-1
for _ in $(seq 1 30); do
    if tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'colours [0-9]+ #e8b84a .* uniform=yes'; then
        END_NS=$(date +%s%N)
        DAMAGE_MS=$(( (END_NS - START_NS) / 1000000 ))
        [ "$DAMAGE_MS" -lt 650 ] && RECOLORED=1
        break
    fi
    sleep 0.02
done
check 'surface damage refreshes the sampled colours in real time' \
    "$([ "$RECOLORED" = 1 ] && echo 1 || echo 0)" "ms=$DAMAGE_MS"
# The yellow top edge is a light sampled titlebar, so it switches to the light
# theme border set: the white 7% outline and the single green hard ring.
for _ in $(seq 1 20); do
    tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'shadow [0-9]+ (focus|backdrop) ring=rgba\(255, 255, 255, 0\.07\) layers=1' &&
        break
    sleep 0.05
done
check 'a light sampled titlebar takes the light theme border set' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'shadow [0-9]+ (focus|backdrop) ring=rgba\(255, 255, 255, 0\.07\) layers=1' &&
        echo 1 || echo 0)"

MARK=$(wc -l < "$LOG")
TOKEN=$("${GSETTINGS[@]}" get org.gnome.shell.extensions.window-tweaks resample-colors)
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks resample-colors \
    $((TOKEN + 1))
for _ in $(seq 1 40); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* rgb=' && break
    sleep 0.1
done
check 'refreshing the sample reads the window again' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* rgb=' && echo 1 || echo 0)"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks app-rules \
    '[{"glob":"*SsdProbeTest*","chrome":"full","colors":false}]'
for _ in $(seq 1 40); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* off' && break
    sleep 0.1
done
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
for _ in $(seq 1 40); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* rgb=' && break
    sleep 0.1
done
check 'removing the rule samples the window again' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* rgb=' && echo 1 || echo 0)"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors false
sleep 0.5
check 'turning sampling off restores the theme colours' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* off' && echo 1 || echo 0)"
check 'turning sampling off restores the libadwaita rim' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qE 'shadow [0-9]+ (focus|backdrop) ring=rgba\(255, 255, 255, 0\.07\)' &&
        echo 1 || echo 0)"

echo "== sampled photo top =="
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors true
setsid env WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    SSD_DECORATION_TEST_SINGLE=1 SSD_DECORATION_TEST_STAY=1 \
    SSD_DECORATION_TEST_PHOTO=1 SSD_DECORATION_TEST_NAME=probe-photo \
    "$CLIENT" >"$STATE/probe-photo.log" 2>&1 &
PHOTO_PROXY_PID=$!
for _ in $(seq 1 100); do
    [ "$(field 'len(d["windows"])' 2>/dev/null || echo 0)" -ge 2 ] && break
    sleep 0.1
done
for _ in $(seq 1 100); do
    [ "$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-photo")' 2>/dev/null || echo 0)" = 1 ] && break
    sleep 0.1
done
call "$HOOK.WindowMove" probe-photo 620 140
sleep 0.6
for _ in $(seq 1 60); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q 'colours .* uniform=no' && break
    sleep 0.1
done
call "$HOOK.SetOverview" false
call "$HOOK.Focus" probe-photo
sleep 0.8
RIM_VISIBLE=$(field 'next((f["rim"]["visible"] for f in d.get("frames", []) if f["title"] == "probe-photo" and f.get("rim")), False)')
check 'the window outline is visible over the client' \
    "$([ "$RIM_VISIBLE" = True ] && echo 1 || echo 0)" \
    "visible=${RIM_VISIBLE:-none}"
PHOTO_WIN=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-photo")')
read -r PHOTO_X PHOTO_Y PHOTO_W PHOTO_H <<<"$PHOTO_WIN"
PHOTO_FRAME=$(field 'next("%d %d %d %d %d" % (f["x"], f["y"], f["width"], f["height"], f["titlebar_height"]) for f in d["frames"] if f["title"] == "probe-photo")')
read -r _PHOTO_FX PHOTO_FY _PHOTO_FW PHOTO_FH PHOTO_BAR <<<"$PHOTO_FRAME"
check 'a photo top keeps the reserved titlebar strip' \
    "$([ "$PHOTO_FY" = $((PHOTO_Y - PHOTO_BAR)) ] &&
        [ "$PHOTO_FH" = $((PHOTO_H + PHOTO_BAR)) ] && echo 1 || echo 0)" \
    "frame=$PHOTO_FY+$PHOTO_FH window=$PHOTO_Y+$PHOTO_H bar=$PHOTO_BAR"
check 'the photo top is sampled as non-uniform' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'colours .* uniform=no' && echo 1 || echo 0)"
check 'only the photo top edge is sampled' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'colours .* strip=6' && echo 1 || echo 0)"
PHOTO_STYLE=$(field 'next((f.get("titlebar_style", "") for f in d["frames"] if f["title"] == "probe-photo"), "")')
check 'a non-uniform photo top keeps the theme titlebar' \
    "$(printf '%s' "$PHOTO_STYLE" | grep -qF 'background-color: #' &&
        ! printf '%s' "$PHOTO_STYLE" | grep -qF 'background-color: transparent' &&
        echo 1 || echo 0)" "$PHOTO_STYLE"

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

# A half-tiled window owns Mutter's rect and hides its titlebar; sampling
# must not move it or bring a floating bar back.
call "$HOOK.SetMaximizeFlags" probe-photo true false
sleep 0.8
PHOTO_TILE=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-photo")')
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors false
sleep 0.5
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors true
sleep 0.7
PHOTO_TILE_ON=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-photo")')
check 'sampling does not move a half-tiled photo window' \
    "$([ "$PHOTO_TILE_ON" = "$PHOTO_TILE" ] && echo 1 || echo 0)" \
    "tile=$PHOTO_TILE sampled=$PHOTO_TILE_ON"
PHOTO_TILE_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-photo"), None)')
check 'a sampled half-tiled window hides its titlebar' \
    "$([ "$PHOTO_TILE_BAR" = False ] && echo 1 || echo 0)" \
    "titlebar_visible=${PHOTO_TILE_BAR:-unknown}"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors false
sleep 0.5
call "$HOOK.SetMaximizeFlags" probe-photo false false
sleep 0.8
PHOTO_RESTORED=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-photo")')
check 'un-tiling keeps the reserved photo position' \
    "$([ "$PHOTO_RESTORED" = "$PHOTO_WIN" ] && echo 1 || echo 0)" \
    "reserved=$PHOTO_WIN restored=$PHOTO_RESTORED"
call "$HOOK.WindowClose" probe-photo
sleep 0.4
kill -- "-$PHOTO_PROXY_PID" 2>/dev/null || true
PHOTO_PROXY_PID=
for _ in $(seq 1 30); do
    [ "$(field 'len(d["windows"])' 2>/dev/null || echo 1)" = 1 ] && break
    sleep 0.1
done

echo "== sampled sidebar + border + content layout =="
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors true
sleep 0.4
for ORIENTATION in ltr rtl; do
    TITLE=probe-sidebar
    if [ "$ORIENTATION" = rtl ]; then
        TITLE=probe-sidebar-rtl
    fi
    MARK=$(wc -l < "$LOG")
    SIDEBAR_ENV=1
    [ "$ORIENTATION" = rtl ] && SIDEBAR_ENV=rtl
    setsid env WAYLAND_DISPLAY="$PROXY_DISPLAY" \
        SSD_DECORATION_TEST_SINGLE=1 SSD_DECORATION_TEST_STAY=1 \
        SSD_DECORATION_TEST_SIDEBAR="$SIDEBAR_ENV" \
        SSD_DECORATION_TEST_NAME="$TITLE" \
        "$CLIENT" >"$STATE/probe-$TITLE.log" 2>&1 &
    PHOTO_PROXY_PID=$!
    for _ in $(seq 1 100); do
        [ "$(field 'len(d["windows"])' 2>/dev/null || echo 0)" -ge 2 ] && break
        sleep 0.1
    done
    for _ in $(seq 1 100); do
        [ "$(field "sum(1 for f in d.get('frames', []) if f.get('title') == '$TITLE')" 2>/dev/null || echo 0)" = 1 ] && break
        sleep 0.1
    done
    call "$HOOK.WindowMove" "$TITLE" 620 180
    sleep 0.6
    PART_SIDE=left
    [ "$ORIENTATION" = rtl ] && PART_SIDE=right
    for _ in $(seq 1 80); do
        tail -n +$((MARK + 1)) "$LOG" |
            grep -q "colours .* partition=$PART_SIDE" && break
        sleep 0.1
    done
    call "$HOOK.SetOverview" false
    call "$HOOK.Focus" "$TITLE"
    sleep 0.8
    for _ in $(seq 1 50); do
        SIDEBAR_READY=$(field "next(('yes' if f['y'] + f['titlebar_height'] == next(w['frame_rect']['y'] for w in d['windows'] if w['title'] == '$TITLE') else 'no') for f in d.get('frames', []) if f['title'] == '$TITLE')" 2>/dev/null || true)
        [ "$SIDEBAR_READY" = yes ] && break
        sleep 0.1
    done
    check "the $ORIENTATION sidebar layout is sampled" \
        "$(tail -n +$((MARK + 1)) "$LOG" |
            grep -q "colours .* partition=$PART_SIDE" && echo 1 || echo 0)"

    SIDEBAR_WIN=$(field "next('%d %d %d %d' % (w['frame_rect']['x'], w['frame_rect']['y'], w['frame_rect']['width'], w['frame_rect']['height']) for w in d['windows'] if w['title'] == '$TITLE')")
    SIDEBAR_FRAME=$(field "next('%d %d %d %d %d %s' % (f['x'], f['y'], f['width'], f['height'], f['titlebar_height'], f.get('below') or '') for f in d['frames'] if f['title'] == '$TITLE')")
    read -r SIDEBAR_X SIDEBAR_Y SIDEBAR_W SIDEBAR_H <<<"$SIDEBAR_WIN"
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
    kill -- "-$PHOTO_PROXY_PID" 2>/dev/null || true
    PHOTO_PROXY_PID=
    for _ in $(seq 1 30); do
        [ "$(field 'len(d["windows"])' 2>/dev/null || echo 1)" = 1 ] && break
        sleep 0.1
    done
done

"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks auto-colors false
sleep 0.4

X=$(field 'd["windows"][0]["frame_rect"]["x"]')
Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
W=$(field 'd["windows"][0]["frame_rect"]["width"]')

echo "== dragging the titlebar =="
# Record every allocation pass during the drag: the frame and its shadow/rim
# must be allocated with the same client origin they are painted with, not a
# frame behind it.
call "$HOOK.StartAlignmentProbe" >/dev/null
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

# The chrome is a sibling actor of the client, so a drag moves it through a
# BindConstraint to the client actor instead of through the window rectangle.
# At rest the constraint must resolve to the same decorated rect the frame
# reports: the painted client position minus the titlebar strip.
FRAME_AT=$(field 'next("%d %d %d %d %d" % (f["x"], f["y"], f["width"], f["height"], f["titlebar_height"]) for f in d["frames"] if f["title"] == "probe-default")')
ACTOR_AT=$(field 'next("%d %d %d %d" % (w["actor_rect"]["x"], w["actor_rect"]["y"], w["actor_rect"]["width"], w["actor_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
read -r FRAME_X FRAME_Y FRAME_W FRAME_H FRAME_BAR <<<"$FRAME_AT"
read -r ACTOR_X ACTOR_Y ACTOR_W ACTOR_H <<<"$ACTOR_AT"
check 'the frame origin follows the painted client actor' \
    "$([ "$FRAME_X" = "$ACTOR_X" ] &&
        [ "$FRAME_Y" = $((ACTOR_Y - FRAME_BAR)) ] && echo 1 || echo 0)" \
    "frame=$FRAME_X,$FRAME_Y actor=$ACTOR_X,$ACTOR_Y bar=$FRAME_BAR"
check 'the frame size follows the painted client actor' \
    "$([ "$FRAME_W" = "$ACTOR_W" ] &&
        [ "$FRAME_H" = $((ACTOR_H + FRAME_BAR)) ] && echo 1 || echo 0)" \
    "frame=${FRAME_W}x$FRAME_H actor=${ACTOR_W}x$ACTOR_H bar=$FRAME_BAR"
FOLLOW_AT=$(field 'next("%d %d %d %d %d %d %d %d" % (f["x"], f["y"], f["chrome"]["x"], f["chrome"]["y"], f["chrome"]["frame"]["x"], f["chrome"]["frame"]["y"], f["chrome"]["pads"]["left"], f["chrome"]["pads"]["top"]) for f in d["frames"] if f["title"] == "probe-default")')
read -r _FRAME_X _FRAME_Y CHROME_X CHROME_Y CHROME_FX CHROME_FY PAD_L PAD_T <<<"$FOLLOW_AT"
check 'the chrome actor follows the frame origin with its shadow pads' \
    "$([ $((CHROME_X + PAD_L)) = "$FRAME_X" ] &&
        [ $((CHROME_Y + PAD_T)) = "$FRAME_Y" ] &&
        [ "$CHROME_FX" = "$FRAME_X" ] && [ "$CHROME_FY" = "$FRAME_Y" ] &&
        echo 1 || echo 0)" \
    "frame=$FRAME_X,$FRAME_Y chrome=$CHROME_X,$CHROME_Y frameRect=$CHROME_FX,$CHROME_FY pads=$PAD_L,$PAD_T"
ALIGN=$(gdbus call --session --dest org.gnome.Shell \
    --object-path "$HOOK_PATH" --method "$HOOK.StopAlignmentProbe" |
    python3 -c 'import ast,json,sys; print(ast.literal_eval(sys.stdin.read().strip())[0])')
ALIGN_SAMPLES=$(printf '%s' "$ALIGN" | python3 -c \
    'import json,sys; print(json.load(sys.stdin)["samples"])')
ALIGN_WORST=$(printf '%s' "$ALIGN" | python3 -c \
    'import json,sys; print(json.load(sys.stdin)["worst"])')
check 'the chrome is allocated with the client in every dragged frame' \
    "$([ "$ALIGN_SAMPLES" -gt 0 ] && [ "$ALIGN_WORST" -le 1 ] &&
        echo 1 || echo 0)" \
    "samples=$ALIGN_SAMPLES worst=$ALIGN_WORST"

echo "== the window menu =="
X=$NEW_X
Y=$NEW_Y
MENU_CLICK_X=$((X + W / 2))
MENU_CLICK_Y=$((Y - 19))
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$MENU_CLICK_X" "$MENU_CLICK_Y"
sleep 0.1
call "$HOOK.PointerClick" "$MENU_CLICK_X" "$MENU_CLICK_Y" 3
sleep 0.6
MENUS=$(field 'len(d.get("window_menus", []))')
check 'a right click opens the Shell window menu' \
    "$([ "$MENUS" = 1 ] && echo 1 || echo 0)" "menus=$MENUS"
MENU_ITEMS=$(field 'len(d["window_menus"][0]["items"]) if d.get("window_menus") else 0')
MENU_MIN_ITEMS=7
[ "$HAS_EXTERNAL_CONSTRAINT" = 1 ] && MENU_MIN_ITEMS=8
check 'the window menu carries the Shell entries' \
    "$([ "$MENU_ITEMS" -ge "$MENU_MIN_ITEMS" ] && echo 1 || echo 0)" \
    "items=$MENU_ITEMS min=$MENU_MIN_ITEMS"
if [ "$HAS_EXTERNAL_CONSTRAINT" = 0 ]; then
    W2W_MENU=$(field 'next(("yes" if "Fullscreen to Window" in m.get("items", []) else "no") for m in d.get("window_menus", []))')
    check 'the window menu hides fullscreen to window' \
        "$([ "$W2W_MENU" = no ] && echo 1 || echo 0)" \
        "item=${W2W_MENU:-missing}"
fi
MENU_SETTINGS=$(field 'next(("yes" if "Window Settings" in m.get("items", []) else "no") for m in d.get("window_menus", []))')
check 'the window menu offers window settings' \
    "$([ "$MENU_SETTINGS" = yes ] && echo 1 || echo 0)" \
    "item=${MENU_SETTINGS:-missing}"
MENU_AT=$(field 'next("%d %d" % (m["x"], m["y"]) for m in d.get("window_menus", []))')
read -r MENU_X MENU_Y <<<"$MENU_AT"
check 'the window menu opens at the click' \
    "$([ "$MENU_X" -ge $((MENU_CLICK_X - 96)) ] &&
        [ "$MENU_X" -le $((MENU_CLICK_X + 8)) ] &&
        [ "$MENU_Y" -ge $((MENU_CLICK_Y - 4)) ] &&
        [ "$MENU_Y" -le $((MENU_CLICK_Y + 60)) ] && echo 1 || echo 0)" \
    "menu=$MENU_X,$MENU_Y click=$MENU_CLICK_X,$MENU_CLICK_Y"
check 'the right click is logged' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'menu [0-9]* x=' && echo 1 || echo 0)"
call "$HOOK.CaptureStage" "$STATE/window-menu.png"
call "$HOOK.Key" 65307 # Escape closes the popup.
sleep 0.4
MENUS=$(field 'len(d.get("window_menus", []))')
check 'Escape closes the window menu' \
    "$([ "$MENUS" = 0 ] && echo 1 || echo 0)" "menus=$MENUS"
AFTER_MENU=$(field 'next("%d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'the right click leaves the window in place' \
    "$([ "$AFTER_MENU" = "$X $Y $W" ] && echo 1 || echo 0)" \
    "before=$X $Y $W after=$AFTER_MENU"

echo "== maximizing and restoring =="
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((X + W / 2))" "$((Y - 19))"
call "$HOOK.PointerClick" "$((X + W / 2))" "$((Y - 19))" 1
call "$HOOK.PointerClick" "$((X + W / 2))" "$((Y - 19))" 1
sleep 0.8
MAX=$(field 'd["windows"][0]["maximized"]')
check 'double-click maximizes the window' \
    "$([ "$MAX" = True ] && echo 1 || echo 0)"
check 'a maximized window switches to the overlay state' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* overlay' && echo 1 || echo 0)"
check 'a maximized window keeps the frame visible' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=false.*max=true' && echo 0 || echo 1)"
FRAME_STYLE=$(field 'next((f.get("style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'a maximized frame is square' \
    "$(printf '%s\n' "$FRAME_STYLE" |
        grep -qF 'border-radius: 0px 0px 0px 0px' && echo 1 || echo 0)" \
    "$FRAME_STYLE"
MAX_BAR=$(field 'next((f.get("titlebar_visible") for f in d["frames"] if f.get("title") == "probe-default"), None)')
check 'a maximized window hides its titlebar' \
    "$([ "$MAX_BAR" = False ] && echo 1 || echo 0)" \
    "titlebar_visible=${MAX_BAR:-unknown}"
MAX_EFFECTS=$(field 'd["windows"][0].get("effect_count", -1)')
check 'a maximized window leaves the actor effect-free' \
    "$([ "$MAX_EFFECTS" = 0 ] && echo 1 || echo 0)" \
    "effects=${MAX_EFFECTS:-unknown}"
call "$HOOK.CaptureStage" "$STATE/p0-maximized.png"

MARK=$(wc -l < "$LOG")
call "$HOOK.SetMaximized" probe-default false
sleep 0.8
MAX=$(field 'd["windows"][0]["maximized"]')
check 'the window restores' "$([ "$MAX" = False ] && echo 1 || echo 0)"
check 'the frame returns to a reserved strip after restore' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* reserved' &&
        echo 1 || echo 0)"
FRAME_VISIBLE=$(field 'next((f.get("visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'the frame stays visible after restore' \
    "$([ "$FRAME_VISIBLE" = True ] && echo 1 || echo 0)" \
    "visible=${FRAME_VISIBLE:-unknown}"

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
HALF_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'a left/right half-tiled window hides its titlebar' \
    "$([ "$HALF_BAR" = False ] && echo 1 || echo 0)" \
    "titlebar_visible=${HALF_BAR:-unknown}"
call "$HOOK.SetMaximizeFlags" probe-default false true
sleep 0.8
VERT_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'a top/bottom half-tiled window hides its titlebar' \
    "$([ "$VERT_BAR" = False ] && echo 1 || echo 0)" \
    "titlebar_visible=${VERT_BAR:-unknown}"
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
read -r W2W_VISIBLE W2W_MODE W2W_FH <<<"$W2W_FRAME"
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
read -r LOCK_VISIBLE LOCK_W2W LOCK_SHADOW <<<"$LOCK_FRAME"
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

if [ "$HAS_EXTERNAL_CONSTRAINT" = 1 ]; then
echo "== CSD fullscreen to window =="
MARK=$(wc -l < "$LOG")
SSD_DECORATION_TEST_CSD_ONLY=1 SSD_DECORATION_TEST_STAY=1 \
    setsid env WAYLAND_DISPLAY="$PROXY_DISPLAY" "$CLIENT" \
    >"$STATE/probe-csd-w2w.log" 2>&1 &
CSD_W2W_PID=$!
read -r CX CY CW CH <<<"$(for _ in $(seq 1 100); do
    RECT=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-custom" and w["frame_rect"]["width"] > 200)' 2>/dev/null || true)
    [ -n "$RECT" ] && echo "$RECT" && break
    sleep 0.1
done)"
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
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((CX + CW / 2))" "$((CY + 3))"
sleep 0.6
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
kill -- "-$CSD_W2W_PID" 2>/dev/null || true
CSD_W2W_PID=

echo "== untagged CSD fullscreen to window =="
# A client launched directly on Mutter's socket (not through the proxy) has
# no ssd-frame tag; the CSD mode frame must still be available on demand.
MARK=$(wc -l < "$LOG")
SSD_DECORATION_TEST_CSD_ONLY=1 SSD_DECORATION_TEST_STAY=1 \
    setsid "$CLIENT" >"$STATE/probe-untagged-w2w.log" 2>&1 &
UNTAGGED_W2W_PID=$!
read -r UX UY UW UH <<<"$(for _ in $(seq 1 100); do
    RECT=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-custom" and w["frame_rect"]["width"] > 200)' 2>/dev/null || true)
    [ -n "$RECT" ] && echo "$RECT" && break
    sleep 0.1
done)"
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
kill -- "-$UNTAGGED_W2W_PID" 2>/dev/null || true
UNTAGGED_W2W_PID=

else
    echo "   skip CSD fullscreen to window: needs Meta.ExternalConstraintInfo.set_rect (GNOME 51+)"
fi

echo "== overview =="
MARK=$(wc -l < "$LOG")
call "$HOOK.SetOverview" true
sleep 0.9
check 'the overview hides the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=false' && echo 1 || echo 0)"
OVERVIEW_OK=$(field '(lambda o: 1 if o and o.get("live_groups", 0) > 0 and o.get("decorations") and o.get("direct_window_clones", 0) == 0 and all(d["preview_visible"] and d["group_visible"] and d["group_opacity"] == 0 and d["content_clone"] and d["frame_clone"] and d["frame_visible"] and d["chrome_clone"] and d["chrome_visible"] and d["aligned"] and d["stacked"] and d["group_size"] == d["client_size"] for d in o["decorations"]) else 0)(d.get("overview"))')
check 'the overview previews draw the aligned frame and shadow' \
    "$OVERVIEW_OK" "overview=$(field 'str(d.get("overview"))')"
call "$HOOK.CaptureStage" "$STATE/overview.png"
call "$HOOK.SetOverview" false
sleep 0.9
check 'leaving the overview restores the frame' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=true' && echo 1 || echo 0)"
OVERVIEW_RELEASED=$(field '(lambda o: 1 if o and not o.get("visible") and o.get("live_groups", 0) == 0 and not o.get("decorations") else 0)(d.get("overview"))')
check 'leaving the overview destroys the clone source groups' \
    "$OVERVIEW_RELEASED" "overview=$(field 'str(d.get("overview"))')"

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
WV_HIDE=$(field '(lambda v: 1 if v and v.get("hidden") and all(not f["frame_visible"] and not f["chrome_visible"] and not f["resize_visible"] for f in v["hidden"]) else 0)(d.get("workspace_visibility"))')
check 'the frame and chrome hide with the client at the slide end' \
    "$WV_HIDE" "hidden=$(field 'str((d.get("workspace_visibility") or {}).get("hidden"))')"
WV_ANIM=$(field '(lambda a: 1 if a and a.get("groups_seen", 0) > 0 and a.get("windows") and all(w["frame_clone"] and w["chrome_clone"] and w["aligned"] and w["stacked"] and w["frame_visible"] and w["chrome_visible"] for w in a["windows"]) else 0)(d.get("workspace_animation"))')
check 'the workspace slide carries the aligned frame, chrome and outline' \
    "$WV_ANIM" "animation=$(field 'str(d.get("workspace_animation"))')"
call "$HOOK.SwitchWorkspace" 0 false
sleep 0.9
check 'the frame returns on the original workspace' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'visible=true' && echo 1 || echo 0)"
WV_SHOW=$(field '(lambda v: 1 if v and v.get("shown") and all(f["frame_visible"] and f["chrome_visible"] for f in v["shown"]) else 0)(d.get("workspace_visibility"))')
check 'the frame and chrome show with the client on return' \
    "$WV_SHOW" "shown=$(field 'str((d.get("workspace_visibility") or {}).get("shown"))')"
WV_ANIM_BACK=$(field '(lambda a: 1 if a and a.get("groups_seen", 0) > 0 and a.get("windows") and all(w["frame_clone"] and w["chrome_clone"] and w["aligned"] and w["stacked"] and w["frame_visible"] and w["chrome_visible"] for w in a["windows"]) else 0)(d.get("workspace_animation"))')
check 'the returning slide carries the aligned frame and chrome too' \
    "$WV_ANIM_BACK" "animation=$(field 'str(d.get("workspace_animation"))')"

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
TOP=$((Y - THEME_BAR + 2))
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

# A top resize that runs into the panel must stop at the work-area top: the
# reserved titlebar is part of the window, so the client may not be resized
# under the panel and flip the frame into the overlay state with its
# titlebar hidden.
AREA_Y=$(field 'next(f["work_area"]["y"] for f in d.get("frames", []) if f["title"] == "probe-default")')
MARK=$(wc -l < "$LOG")
TOP=$((Y - THEME_BAR + 2))
call "$HOOK.PointerMove" "$((X + W / 2))" "$TOP"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((X + W / 2))" "$((AREA_Y + 1))"
sleep 0.4
call "$HOOK.PointerButton" 1 false
sleep 0.5
FRAME_TOP=$(field 'next(f["y"] for f in d.get("frames", []) if f["title"] == "probe-default")')
FRAME_BAR=$(field 'next(f["titlebar_height"] for f in d.get("frames", []) if f["title"] == "probe-default")')
NEW_WIN_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
NEW_H=$(field 'd["windows"][0]["frame_rect"]["height"]')
check 'a top resize stops at the work area top' \
    "$([ "$FRAME_TOP" -ge "$AREA_Y" ] && echo 1 || echo 0)" \
    "frame_y=$FRAME_TOP area_y=$AREA_Y"
check 'a top resize keeps the reserved titlebar' \
    "$(! tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'mode .* overlay' && echo 1 || echo 0)"
check 'a top resize keeps the content below the titlebar' \
    "$([ "$NEW_WIN_Y" -ge $((FRAME_TOP + FRAME_BAR)) ] && echo 1 || echo 0)" \
    "window_y=$NEW_WIN_Y frame=$FRAME_TOP+$FRAME_BAR"
Y=$NEW_WIN_Y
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
SNAP_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'a snapped window hides its titlebar' \
    "$([ "$SNAP_BAR" = False ] && echo 1 || echo 0)" \
    "titlebar_visible=${SNAP_BAR:-unknown}"
call "$HOOK.CaptureStage" "$STATE/p1-snapped.png"

echo "== moving a snapped window off the top edge =="
# The snapped window has no reserved strip and no titlebar. Moving the client
# away from the work-area top returns it to the reserved layout.
MARK=$(wc -l < "$LOG")
DRAG_X=40
DRAG_Y=$((SY + 200 + THEME_BAR))
call "$HOOK.WindowMove" probe-default "$DRAG_X" "$DRAG_Y"
sleep 0.7
DRAG_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
DRAG_X=$(field 'd["windows"][0]["frame_rect"]["x"]')
check 'moving the snapped window off the top edge clears the overlay' \
    "$([ "$DRAG_X" = 40 ] && [ "$DRAG_Y" = $((SY + 200 + THEME_BAR)) ] &&
        echo 1 || echo 0)" "rect=$DRAG_X,$DRAG_Y"
check 'the frame returns to the reserved layout' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* reserved' && echo 1 || echo 0)"
MOVED_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'leaving the top edge shows the titlebar again' \
    "$([ "$MOVED_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${MOVED_BAR:-unknown}"

# Dragging a reserved window up keeps its bar in the work area instead of
# letting it slide behind the top panel and flipping the frame to overlay.
MARK=$(wc -l < "$LOG")
BAR_Y=$((DRAG_Y - THEME_BAR))
call "$HOOK.PointerMove" "$((DRAG_X + SW / 2))" "$((BAR_Y + 19))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((DRAG_X + SW / 2))" 0
sleep 0.3
TOP_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'dragging a reserved window up stops the bar at the work area top' \
    "$([ "$TOP_Y" = $((AREA_Y + THEME_BAR)) ] && echo 1 || echo 0)" \
    "y=$TOP_Y expected=$((AREA_Y + THEME_BAR))"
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
check 'moving back to the top edge returns to the overlay state' \
    "$([ "$RESTORED_Y" = "$SY" ] && tail -n +$((MARK + 1)) "$LOG" |
        grep -q 'mode .* overlay' && echo 1 || echo 0)" "y=$RESTORED_Y"

# The window is tiled at the top edge now. It may still remember a reserved
# strip from an earlier state, but an overlay window keeps Mutter's rect; a
# rule that drops the chrome must not shift it up by the titlebar height.
echo "== releasing an overlay window =="
OVERLAY_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks app-rules \
    '[{"glob":"*SsdProbeTest*","chrome":"none"}]'
sleep 0.7
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 'dropping the chrome keeps an overlay window in place' \
    "$([ "$NEW_Y" = "$OVERLAY_Y" ] && echo 1 || echo 0)" \
    "y=$NEW_Y expected=$OVERLAY_Y"
check 'the overlay window drops its chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'drop .* rule' && echo 1 || echo 0)"

MARK=$(wc -l < "$LOG")
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks app-rules '[]'
sleep 0.7
NEW_Y=$(field 'd["windows"][0]["frame_rect"]["y"]')
check 're-decorating the overlay window leaves it in place' \
    "$([ "$NEW_Y" = "$OVERLAY_Y" ] && echo 1 || echo 0)" \
    "y=$NEW_Y expected=$OVERLAY_Y"
check 'the overlay window regains its chrome' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"

echo "== closing from the reserved titlebar =="
call "$HOOK.WindowMove" probe-default 100 300
sleep 0.7
RESERVED_BAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'moving an overlay window away restores its titlebar' \
    "$([ "$RESERVED_BAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${RESERVED_BAR:-unknown}"

echo "== quarter snapping and drag restore =="
QWIN=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
read -r QX QY QW QH <<<"$QWIN"
QAREA=$(field 'next("%d %d %d %d" % (f["work_area"]["x"], f["work_area"]["y"], f["work_area"]["width"], f["work_area"]["height"]) for f in d.get("frames", []) if f.get("title") == "probe-default")')
read -r AX AY AW AH <<<"$QAREA"
QHALF_W=$((AW / 2))
QHALF_H=$((AH / 2))
call "$HOOK.PointerMove" "$((QX + QW / 2))" "$((QY - 19))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((AX + 6))" "$((AY + 2))"
sleep 0.3
call "$HOOK.PointerButton" 1 false
sleep 0.8
QPOS=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
check 'the drag snaps to the top-left quarter' \
    "$([ "$QPOS" = "$AX $AY $QHALF_W $QHALF_H" ] && echo 1 || echo 0)" \
    "rect=$QPOS expected=$AX,$AY ${QHALF_W}x${QHALF_H}"
QSTYLE=$(field 'next((f.get("style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'a quarter-tiled frame is square' \
    "$(printf '%s\n' "$QSTYLE" |
        grep -qF 'border-radius: 0px 0px 0px 0px' && echo 1 || echo 0)" \
    "$QSTYLE"
QEFFECTS=$(field 'next(w.get("effect_count", -1) for w in d["windows"] if w["title"] == "probe-default")')
check 'a quarter-tiled window drops the content effect' \
    "$([ "$QEFFECTS" = 0 ] && echo 1 || echo 0)" \
    "effects=${QEFFECTS:-unknown}"
QBAR=$(field 'next((f.get("titlebar_visible") for f in d.get("frames", []) if f.get("title") == "probe-default"), None)')
check 'a quarter-tiled window keeps a draggable titlebar' \
    "$([ "$QBAR" = True ] && echo 1 || echo 0)" \
    "titlebar_visible=${QBAR:-unknown}"
MARK=$(wc -l < "$LOG")
call "$HOOK.PointerMove" "$((AX + QHALF_W / 2))" "$((AY + 19))"
call "$HOOK.PointerButton" 1 true
sleep 0.2
call "$HOOK.PointerMove" "$((AX + QHALF_W / 2))" "$((AY + 19 + 150))"
sleep 0.3
call "$HOOK.PointerButton" 1 false
sleep 0.8
QREST=$(field 'next("%d %d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"], w["frame_rect"]["height"]) for w in d["windows"] if w["title"] == "probe-default")')
read -r RX RY RW RH <<<"$QREST"
check 'dragging the quarter titlebar restores the normal width' \
    "$([ "$RW" = "$QW" ] && echo 1 || echo 0)" \
    "rect=$QREST width=$QW"
check 'dragging the quarter titlebar restores a normal height' \
    "$([ "$RH" -gt "$QHALF_H" ] && [ "$RY" -gt "$AY" ] && echo 1 || echo 0)" \
    "rect=$QREST"
check 'the restored window returns to the reserved layout' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q 'mode .* reserved' && echo 1 || echo 0)"
QREST_STYLE=$(field 'next((f.get("style", "") for f in d["frames"] if f.get("title") == "probe-default"), "")')
check 'the restored quarter window gets its radius back' \
    "$(printf '%s\n' "$QREST_STYLE" |
        grep -qF 'border-radius: 0px 0px 0px 0px' && echo 0 || echo 1)" \
    "$QREST_STYLE"
QREST_EFFECTS=$(field 'next(w.get("effect_count", -1) for w in d["windows"] if w["title"] == "probe-default")')
check 'the restored quarter window reattaches the content effect' \
    "$([ "${QREST_EFFECTS:-0}" -ge 1 ] && echo 1 || echo 0)" \
    "effects=${QREST_EFFECTS:-unknown}"

CLOSE_POS=$(field 'next((str(b["x"] + b["width"] // 2) + "," +
    str(b["y"] + b["height"] // 2) for f in d.get("frames", [])
    if f.get("title") == "probe-default"
    for b in f.get("button_rects", []) if b.get("name") == "Close"), "0,0")')
CLOSE_X=${CLOSE_POS%,*}
CLOSE_Y=${CLOSE_POS#*,}
echo "   close button at $CLOSE_POS (window width $SW)"
call "$HOOK.PointerClick" "$CLOSE_X" "$CLOSE_Y" 1
CLOSED=0
for _ in $(seq 1 30); do
    [ "$(field 'len(d["windows"])')" = 0 ] && CLOSED=1 && break
    sleep 0.1
done
check 'the close button closes the client' "$CLOSED"

echo "== Qt client =="
QT_BIN=$ROOT/tests/clients/test-client-qt
if command -v pkg-config >/dev/null 2>&1 && pkg-config --exists Qt6Widgets; then
    if [ ! -x "$QT_BIN" ] ||
        [ "$ROOT/tests/clients/test-client-qt.cpp" -nt "$QT_BIN" ]; then
        # shellcheck disable=SC2046
        g++ -std=c++17 -fPIC -O2 -o "$QT_BIN" \
            "$ROOT/tests/clients/test-client-qt.cpp" \
            $(pkg-config --cflags --libs Qt6Widgets) ||
            die "could not build the Qt client"
    fi
    MARK=$(wc -l < "$LOG")
    setsid env WAYLAND_DISPLAY="$PROXY_DISPLAY" "$QT_BIN" \
        >"$STATE/probe-qt.log" 2>&1 &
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
    QT_BARE_EFFECTS=$(field 'next((w.get("effect_count", 0) for w in d["windows"] if w["title"] == "qt-frameless"), 0)')
    check 'a frameless window gets no rounding effect' \
        "$([ "$QT_BARE_EFFECTS" = 0 ] && echo 1 || echo 0)" \
        "frameless=$QT_BARE_EFFECTS"
    check 'the Shell decorated the Qt window' \
        "$(tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate.*qt-default' && echo 1 || echo 0)"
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
SSD_DECORATION_TEST_SSD_CHILD=1 setsid env WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    "$CLIENT" >"$STATE/probe-dialog.log" 2>&1 &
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
    tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate.*probe-ssd-child' && break
    sleep 0.1
done
check 'the Shell decorates the dialog child' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate.*probe-ssd-child' && echo 1 || echo 0)"
check 'the CSD main window stays untagged' \
    "$([ "$MAIN_TAG" != ssd-frame:ssd ] && echo 1 || echo 0)" "tag=${MAIN_TAG:-none}"
call "$HOOK.WindowClose" probe-ssd-child
call "$HOOK.WindowClose" probe-csd-main
sleep 0.3
kill -- "-$PROBE4_PID" 2>/dev/null || true
PROBE4_PID=

echo "== a transient dialog =="
MARK=$(wc -l < "$LOG")
SSD_DECORATION_TEST_DIALOG=1 setsid env WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    "$CLIENT" >"$STATE/probe-modal.log" 2>&1 &
PROBE4_PID=$!
for _ in $(seq 1 100); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate .* "probe-dialog"' && break
    sleep 0.1
done
sleep 0.3
check 'the modal dialog is decorated' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate .* "probe-dialog"' && echo 1 || echo 0)"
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
    WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    SSD_DECORATION_TEST_STAY=1 "$CLIENT" \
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
    [ "$(tail -n +$((MARK + 1)) "$LOG" | grep -c '\[window-tweaks\] decorate')" -ge "$TAGGED" ] && break
    sleep 0.1
done
FRAMES=$(tail -n +$((MARK + 1)) "$LOG" | grep -c '\[window-tweaks\] decorate')
check 'each tagged toplevel gets its own frame' \
    "$([ "$FRAMES" -ge "$TAGGED" ] && echo 1 || echo 0)" "frames=$FRAMES tagged=$TAGGED"
check 'the CSD window gets no frame' \
    "$([ "$FRAMES" = "$TAGGED" ] && echo 1 || echo 0)" "frames=$FRAMES tagged=$TAGGED"

for _ in $(seq 1 30); do
    CSD_RADII=$(field 'next(("|".join(str(x) for x in w.get("content_radii", [])) for w in d["windows"] if w["title"] == "probe-custom"), "")' 2>/dev/null || true)
    [ -n "$CSD_RADII" ] && break
    sleep 0.1
done
check 'the CSD window gets the rounding shader' \
    "$([ -n "$CSD_RADII" ] && [ "$CSD_RADII" != '0|0|0|0' ] &&
       echo 1 || echo 0)" "radii=${CSD_RADII:-none}"
CSD_EFFECT_WINDOW=$(field 'next(("|".join(str(x) for x in (w.get("effect_window") or {}).get("window", [])) for w in d["windows"] if w["title"] == "probe-custom"), "")')
CSD_EFFECT_OFFSET=$(field 'next(("|".join(str(x) for x in (w.get("effect_window") or {}).get("offset", [])) for w in d["windows"] if w["title"] == "probe-custom"), "")')
CSD_EFFECT_ACTOR=$(field 'next(("|".join(str(x) for x in (w.get("effect_window") or {}).get("actor", [])) for w in d["windows"] if w["title"] == "probe-custom"), "")')
check 'the CSD effect masks the frame inside the actor' \
    "$([ -n "$CSD_EFFECT_WINDOW" ] && [ -n "$CSD_EFFECT_OFFSET" ] &&
       [ -n "$CSD_EFFECT_ACTOR" ] &&
       [ "${CSD_EFFECT_OFFSET%%|*}" -gt 0 ] &&
       [ "${CSD_EFFECT_ACTOR%%|*}" -gt "${CSD_EFFECT_WINDOW%%|*}" ] &&
       echo 1 || echo 0)" \
    "window=$CSD_EFFECT_WINDOW offset=$CSD_EFFECT_OFFSET actor=$CSD_EFFECT_ACTOR"
CSD_SELF_EFFECTS=$(field 'next((w.get("effect_count", 0) for w in d["windows"] if w["title"] == "probe-custom"), 0)')
SSD_EFFECTS=$(field 'next((w.get("effect_count", 0) for w in d["windows"] if w["title"] == "probe-default"), 0)')
BARE_EFFECTS=$(field 'next((w.get("effect_count", 0) for w in d["windows"] if w["title"] == "probe-undecorated"), 0)')
check 'the CSD window gets one effect' \
    "$([ "$CSD_SELF_EFFECTS" = 1 ] && echo 1 || echo 0)" \
    "csd=$CSD_SELF_EFFECTS"
check 'the tagged window keeps only its frame effect' \
    "$([ "$SSD_EFFECTS" = 1 ] && echo 1 || echo 0)" \
    "ssd=$SSD_EFFECTS"
check 'a tagged bare window gets no extra CSD effect' \
    "$([ "$BARE_EFFECTS" -le 1 ] && echo 1 || echo 0)" \
    "bare=$BARE_EFFECTS"
for title in probe-default probe-custom probe-undecorated; do
    call "$HOOK.WindowClose" "$title"
done
sleep 0.3
kill -- "-$PROBE6_PID" 2>/dev/null || true
PROBE6_PID=

echo "== CSD rounded corners and shadow =="
# The app's own square corners must win over the smoke test's gtk.css radius,
# which would otherwise round the GTK window itself and hide a mask that stops
# short of the edge. Keep the file for the later checks and put it back after.
CSD_CSS=$STATE/config/gtk-4.0/gtk.css
if [ -f "$CSD_CSS" ]; then
    cp "$CSD_CSS" "$CSD_CSS.csd"
fi
printf '/* square CSD corner fixture */\n' > "$CSD_CSS"
sleep 0.6
MARK=$(wc -l < "$LOG")
SSD_DECORATION_TEST_CSD_ONLY=1 SSD_DECORATION_TEST_SQUARE=1 \
    SSD_DECORATION_TEST_CORNER=1 SSD_DECORATION_TEST_STAY=1 \
    setsid "$CLIENT" >"$STATE/csd-square.log" 2>&1 &
CSD_SQUARE_PID=$!
for _ in $(seq 1 80); do
    CSD_TITLE=$(field 'next((w["title"] for w in d["windows"] if w["title"] == "probe-custom"), "")' 2>/dev/null || true)
    [ -n "$CSD_TITLE" ] && break
    sleep 0.1
done
for _ in $(seq 1 80); do
    CSD_EFFECT=$(info | python3 -c '
import json, sys
d = json.load(sys.stdin)
w = next((w for w in d["windows"] if w["title"] == "probe-custom"), None)
ch = (w or {}).get("chrome") or {}
fx = (w or {}).get("effect_window") or {}
print(len(ch.get("shadows") or []),
      "|".join(str(x) for x in (fx.get("fbo") or [])))
' 2>/dev/null || true)
    CSD_SHADOW=${CSD_EFFECT%% *}
    CSD_FBO=${CSD_EFFECT#* }
    # The chrome shadow is set on update; fboMap appears once the effect has
    # painted, so wait for both instead of racing the first frame.
    [ -n "$CSD_SHADOW" ] && [ "$CSD_SHADOW" != 0 ] && \
        [ -n "$CSD_FBO" ] && break
    sleep 0.1
done
check 'the square CSD window gets the rounding shader' \
    "$([ "${CSD_SHADOW:-0}" != 0 ] &&
        printf '%s' "${CSD_FBO:-}" | awk -F'|' 'NF == 4 && $3 > 0 && $4 > 0 {ok = 1} END {exit ok ? 0 : 1}' &&
        echo 1 || echo 0)" \
    "shadow=${CSD_SHADOW:-none} fbo=${CSD_FBO:-none}"
check 'the CSD chrome draws the theme window shadow' \
    "$([ "${CSD_SHADOW:-0}" = "$CSD_SHADOW_LAYERS" ] && echo 1 || echo 0)" \
    "layers=${CSD_SHADOW:-none} expected=$CSD_SHADOW_LAYERS fbo=${CSD_FBO:-none}"
check 'the CSD shader maps the offscreen framebuffer' \
    "$(printf '%s' "${CSD_FBO:-}" | awk -F'|' 'NF == 4 && $3 > 0 && $4 > 0 {ok = 1} END {exit ok ? 0 : 1}' &&
        echo 1 || echo 0)" "fbo=${CSD_FBO:-none}"

call "$HOOK.Focus" probe-custom
sleep 0.5
call "$HOOK.CaptureStage" "$STATE/csd-square.png"
read -r CSD_X CSD_Y CSD_W CSD_H <<<"$(info | python3 -c '
import json, sys
d = json.load(sys.stdin)
r = next(w["frame_rect"] for w in d["windows"] if w["title"] == "probe-custom")
print(r["x"], r["y"], r["width"], r["height"])
')"
CSD_IN_X=$((CSD_X + CSD_W / 4))
CSD_IN_Y=$((CSD_Y + CSD_H / 4))
check 'the CSD content stays inside its radius' \
    "$(shot_check pixel "$STATE/csd-square.png" "$CSD_IN_X" "$CSD_IN_Y" 58 43 69 8 &&
        echo 1 || echo 0)" "pixel=$CSD_IN_X,$CSD_IN_Y"
# The square client's corner text would show through a mask that stops short
# of the frame edge, and its square shadow would leave a dark block there.
for POINT in "$((CSD_X + CSD_W - 1)) $((CSD_Y + CSD_H - 1))" \
    "$((CSD_X + CSD_W - 1)) $((CSD_Y + CSD_H - 3))" \
    "$((CSD_X + CSD_W - 3)) $((CSD_Y + CSD_H - 1))"; do
    set -- $POINT
    check "the CSD corner $1,$2 keeps no content" \
        "$(shot_check avoid "$STATE/csd-square.png" "$1" "$2" 58 43 69 24 &&
            echo 1 || echo 0)"
    check "the CSD corner $1,$2 keeps no corner text" \
        "$(shot_check avoid "$STATE/csd-square.png" "$1" "$2" 255 85 102 40 &&
            echo 1 || echo 0)"
done
# The corner square outside the rounded curve must be covered by the chrome
# shadow, not left as bare background (the ring strips used to stop at the
# outline band, leaving a rectangular cutout there).
CORNER_X=$((CSD_X + 3))
CORNER_Y=$((CSD_Y + CSD_H - 3))
check 'the CSD shadow fills the rounded corner square' \
    "$(shot_check avoid "$STATE/csd-square.png" "$CORNER_X" "$CORNER_Y" \
        255 255 255 6 && echo 1 || echo 0)" "pixel=$CORNER_X,$CORNER_Y"
MARK=$(wc -l < "$LOG")
call "$HOOK.SwitchWorkspace" 1 true
sleep 0.9
CSD_WV_HIDE=$(field '(lambda v: 1 if v and v.get("hidden") and all(not c["chrome_visible"] for c in v["hidden"]) else 0)(d.get("workspace_csd_visibility"))')
check 'the CSD chrome hides with its client on workspace switch' \
    "$([ "$CSD_WV_HIDE" = 1 ] && echo 1 || echo 0)" \
    "hidden=$(field 'str((d.get("workspace_csd_visibility") or {}).get("hidden"))')"
call "$HOOK.SwitchWorkspace" 0 false
sleep 0.9
CSD_WV_SHOW=$(field '(lambda v: 1 if v and v.get("shown") and all(c["chrome_visible"] for c in v["shown"]) else 0)(d.get("workspace_csd_visibility"))')
check 'the CSD chrome returns with its client on workspace switch' \
    "$([ "$CSD_WV_SHOW" = 1 ] && echo 1 || echo 0)" \
    "shown=$(field 'str((d.get("workspace_csd_visibility") or {}).get("shown"))')"

"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks csd-corner-radius 22
sleep 0.5
CSD_RADII=$(field 'next(("|".join(str(round(float(x))) for x in w.get("content_radii", [])) for w in d["windows"] if w["title"] == "probe-custom"), "")' 2>/dev/null || true)
check 'a custom CSD corner radius reaches the shader' \
    "$([ "$CSD_RADII" = '22|22|22|22' ] && echo 1 || echo 0)" \
    "radii=${CSD_RADII:-none}"
"${GSETTINGS[@]}" reset org.gnome.shell.extensions.window-tweaks csd-corner-radius
sleep 0.4
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks csd-theme-shadow false
sleep 0.5
CSD_SHADOW_OFF=$(field 'next(((w.get("chrome") or {}).get("shadow_layers") for w in d["windows"] if w["title"] == "probe-custom"), -1)' 2>/dev/null || true)
check 'turning the CSD theme shadow off drops the shadow layers' \
    "$([ "${CSD_SHADOW_OFF:-x}" = 0 ] && echo 1 || echo 0)" \
    "layers=${CSD_SHADOW_OFF:-unknown}"
"${GSETTINGS[@]}" reset org.gnome.shell.extensions.window-tweaks csd-theme-shadow
sleep 0.4
call "$HOOK.WindowClose" probe-custom
sleep 0.3
kill "$CSD_SQUARE_PID" 2>/dev/null || true
CSD_SQUARE_PID=
if [ -f "$CSD_CSS.csd" ]; then
    mv "$CSD_CSS.csd" "$CSD_CSS"
else
    rm -f "$CSD_CSS"
fi
sleep 0.5

echo "== upstream selection and socket activation =="
ORIGINAL_DISPLAY=$(sed -n "s/.*\[window-tweaks\] proxy started .* (${PROXY_DISPLAY} -> \(.*\))\$/\1/p" "$LOG" | tail -n 1)
[ -n "$ORIGINAL_DISPLAY" ] || ORIGINAL_DISPLAY=$(getenv WAYLAND_DISPLAY)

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
WAYLAND_DISPLAY=$PROXY_DISPLAY SSD_DECORATION_UPSTREAM=$ORIGINAL_DISPLAY \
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
if [ "$SHELL_MAJOR" -ge 49 ]; then
    check 'a client through the explicit upstream is tagged' \
        "$([ "$OVERRIDE_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" \
        "tag=${OVERRIDE_TAG:-none}"
    for _ in $(seq 1 30); do
        tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate' && break
        sleep 0.1
    done
    check 'the Shell decorates the client from the explicit upstream' \
        "$(tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"
else
    check 'an external proxy without the fd channel leaves 46-48 untagged' \
        "$([ -z "$OVERRIDE_TAG" ] && echo 1 || echo 0)" \
        "tag=${OVERRIDE_TAG:-none}"
    check 'the Shell leaves an external-proxy client undecorated on 46-48' \
        "$(! tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"
fi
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
if [ "$SHELL_MAJOR" -ge 49 ]; then
    check 'a client on the activated socket is tagged' \
        "$([ "$ACTIVATED_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" \
        "tag=${ACTIVATED_TAG:-none}"
    for _ in $(seq 1 30); do
        tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate' && break
        sleep 0.1
    done
    check 'the Shell decorates a client from the activated socket' \
        "$(tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"
else
    check 'an activated external proxy leaves 46-48 untagged' \
        "$([ -z "$ACTIVATED_TAG" ] && echo 1 || echo 0)" \
        "tag=${ACTIVATED_TAG:-none}"
    check 'the Shell leaves an activated-proxy client undecorated on 46-48' \
        "$(! tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"
fi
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

echo "== extension-managed proxy =="
check 'the extension started the listening proxy' \
    "$([ -S "$XDG_RUNTIME_DIR/$PROXY_DISPLAY" ] && echo 1 || echo 0)"
check 'the extension proxy answers the connectivity check' \
    "$("$PROBE" --check --display "$PROXY_DISPLAY" >/dev/null 2>&1 && echo 1 ||
        echo 0)"
for _ in $(seq 1 50); do
    [ "$(getenv WAYLAND_DISPLAY)" = "$PROXY_DISPLAY" ] && break
    sleep 0.2
done
check 'the extension routes new launches at its proxy' \
    "$([ "$(getenv WAYLAND_DISPLAY)" = "$PROXY_DISPLAY" ] && echo 1 || echo 0)" \
    "display=$(getenv WAYLAND_DISPLAY)"

"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks route-launches false
for _ in $(seq 1 50); do
    [ "$(getenv WAYLAND_DISPLAY)" = "$ORIGINAL_DISPLAY" ] && break
    sleep 0.2
done
check 'turning launch routing off restores the Shell display' \
    "$([ "$(getenv WAYLAND_DISPLAY)" = "$ORIGINAL_DISPLAY" ] && echo 1 || echo 0)" \
    "display=$(getenv WAYLAND_DISPLAY) expected=$ORIGINAL_DISPLAY"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks route-launches true
for _ in $(seq 1 50); do
    [ "$(getenv WAYLAND_DISPLAY)" = "$PROXY_DISPLAY" ] && break
    sleep 0.2
done
check 'turning launch routing back on routes again' \
    "$([ "$(getenv WAYLAND_DISPLAY)" = "$PROXY_DISPLAY" ] && echo 1 || echo 0)" \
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
    tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate' && break
    sleep 0.1
done
check 'the Shell decorates a launched client' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"
call "$HOOK.WindowClose" probe-default
sleep 0.3

PROXY_OLD=$(proxy_pid "$PROXY_DISPLAY")
check 'the extension proxy is a child of the Shell session' \
    "$([ -n "$PROXY_OLD" ] && echo 1 || echo 0)"
if [ -n "$PROXY_OLD" ]; then
    kill -9 "$PROXY_OLD" 2>/dev/null || true
fi
PROXY_NEW=
for _ in $(seq 1 100); do
    PROXY_NEW=$(proxy_pid "$PROXY_DISPLAY")
    if [ -n "$PROXY_NEW" ] && [ "$PROXY_NEW" != "$PROXY_OLD" ] &&
        "$PROBE" --check --display "$PROXY_DISPLAY" >/dev/null 2>&1; then
        break
    fi
    sleep 0.1
done
check 'the extension restarts a crashed proxy' \
    "$([ -n "$PROXY_NEW" ] && [ "$PROXY_NEW" != "$PROXY_OLD" ] &&
        "$PROBE" --check --display "$PROXY_DISPLAY" >/dev/null 2>&1 &&
        echo 1 || echo 0)" \
    "old=${PROXY_OLD:-none} new=${PROXY_NEW:-none}"
LEGACY_TAG_DIR="ssd-frame-""tags"
check 'the proxy uses the inherited channel, not tag files' \
    "$([ ! -e "$STATE/$LEGACY_TAG_DIR" ] &&
        [ ! -e "$XDG_RUNTIME_DIR/$LEGACY_TAG_DIR" ] && echo 1 || echo 0)"
sleep 0.3
MARK=$(wc -l < "$LOG")
WAYLAND_DISPLAY=$PROXY_DISPLAY setsid env SSD_DECORATION_TEST_SINGLE=1 \
    SSD_DECORATION_TEST_STAY=1 "$CLIENT" \
    >"$STATE/probe-restart.log" 2>&1 &
RESTART_CLIENT_PID=$!
for _ in $(seq 1 100); do
    [ "$(field 'len(d["windows"])' 2>/dev/null || echo 0)" -ge 1 ] && break
    sleep 0.1
done
RESTART_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["tag"] == "ssd-frame:ssd"), "")' 2>/dev/null || true)
check 'the restarted proxy channel tags a new client' \
    "$([ "$RESTART_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" \
    "tag=${RESTART_TAG:-none}"
for _ in $(seq 1 50); do
    tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate' && break
    sleep 0.1
done
check 'the Shell decorates a client through the rebuilt channel' \
    "$(tail -n +$((MARK + 1)) "$LOG" | grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"
call "$HOOK.WindowClose" probe-default
kill "$RESTART_CLIENT_PID" 2>/dev/null || true
RESTART_CLIENT_PID=
sleep 0.3

echo "== extension installer =="
if "$ROOT/tests/check-install.sh" \
    >"$STATE/install-check.log" 2>&1; then
    check 'the extension installer installs and uninstalls its files' 1
else
    check 'the extension installer installs and uninstalls its files' 0
    cat "$STATE/install-check.log"
fi

echo "== without the extension: no SSD advertisement =="
SSD_FRAME_TEST_HOOK=1 \
    env "${BASE_ENV[@]}" "$RUN_SHELL" --name "$NOEXT_NAME" --size "$SIZE" "${SHELL_MODE_ARGS[@]}" >/dev/null ||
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
    env "${BASE_ENV[@]}" "$RUN_SHELL" --name "$LATE_NAME" --size "$SIZE" "${SHELL_MODE_ARGS[@]}" >/dev/null ||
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
    grep -qF '[window-tweaks] enabled' "$LATE_LOG" && break
    sleep 0.1
done
check 'the extension can be enabled at runtime' \
    "$(grep -qF '[window-tweaks] enabled' "$LATE_LOG" && echo 1 || echo 0)"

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
if [ "$SHELL_MAJOR" -ge 49 ]; then
    check 'the next client through the same proxy is tagged' \
        "$([ "$TAGGED" -ge 1 ] && echo 1 || echo 0)" "tagged=$TAGGED"
    for _ in $(seq 1 50); do
        grep -q '\[window-tweaks\] decorate' "$LATE_LOG" && break
        sleep 0.1
    done
    check 'the Shell decorates the late client' \
        "$(grep -q '\[window-tweaks\] decorate' "$LATE_LOG" && echo 1 || echo 0)"
else
    check 'a pre-existing external proxy stays untagged on 46-48' \
        "$([ "$TAGGED" -eq 0 ] && echo 1 || echo 0)" "tagged=$TAGGED"
    check 'the Shell leaves the external-proxy client undecorated on 46-48' \
        "$(! grep -q '\[window-tweaks\] decorate' "$LATE_LOG" && echo 1 || echo 0)"
fi
call "$HOOK.WindowClose" probe-default
call "$HOOK.WindowClose" probe-default
kill "$CLIENT_CSD_PID" "$CLIENT_SSD_PID" 2>/dev/null || true
kill "$PROBE5_PID" 2>/dev/null || true
PROBE5_PID=
sleep 0.3
"$RUN_SHELL" --name "$LATE_NAME" --stop >/dev/null 2>&1
STARTED_LATE=0

echo "== disable confirmation with connected SSD clients =="
mkdir -p "$DISABLE_STATE/data/applications" || die "cannot stage the desktop entry"
cat > "$DISABLE_STATE/probe-client" <<EOF
#!/bin/sh
export SSD_DECORATION_TEST_SINGLE=1
export SSD_DECORATION_TEST_STAY=1
export SSD_DECORATION_TEST_NAME=probe-reopen
exec "$CLIENT" "\$@"
EOF
chmod +x "$DISABLE_STATE/probe-client"
cat > "$DISABLE_STATE/data/applications/org.example.SsdProbeTest.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Probe Client
Exec=$DISABLE_STATE/probe-client
Terminal=false
EOF
SSD_FRAME_TEST_HOOK=1 \
SSD_FRAME_TEST_EXTRA_EXTENSION=$EXT_UUID \
SSD_FRAME_TEST_EXTRA_EXTENSION_SRC=$ROOT/extension \
SSD_DECORATION_BIN=$PROBE \
SSD_FRAME_TEST_REVALIDATE_SECONDS=2 \
    env "${BASE_ENV[@]}" "$RUN_SHELL" --name "$DISABLE_NAME" --size "$SIZE" "${SHELL_MODE_ARGS[@]}" >/dev/null ||
    die "the disable-confirmation shell did not start"
STARTED_DISABLE=1
# shellcheck disable=SC1090
. "$DISABLE_STATE/env.sh"
D_LOG=$DISABLE_STATE/shell.log
D_READY=$DISABLE_STATE/ssd-frame-shell-ready
D_WINDOWS=$DISABLE_STATE/ssd-frame-windows.json
D_DISPLAY=${SSD_FRAME_SESSION_DISPLAY:-wayland-ssd}
D_SOCKET=$XDG_RUNTIME_DIR/$D_DISPLAY
for _ in $(seq 1 100); do
    grep -qF '[window-tweaks] enabled' "$D_LOG" &&
        "$PROBE" --check --display "$D_DISPLAY" >/dev/null 2>&1 && break
    sleep 0.1
done
check 'the disable test shell starts with its proxy' \
    "$(grep -qF '[window-tweaks] enabled' "$D_LOG" &&
        "$PROBE" --check --display "$D_DISPLAY" >/dev/null 2>&1 && echo 1 || echo 0)"

WAYLAND_DISPLAY=$D_DISPLAY \
SSD_DECORATION_TEST_SINGLE=1 SSD_DECORATION_TEST_STAY=1 \
SSD_DECORATION_TEST_NAME=probe-ssd \
    setsid "$CLIENT" >"$DISABLE_STATE/client-ssd.log" 2>&1 &
DISABLE_CLIENT_PID=$!
for _ in $(seq 1 100); do
    [ "$(field 'sum(1 for w in d["windows"] if w["title"] == "probe-ssd")' \
        2>/dev/null || echo 0)" = 1 ] && break
    sleep 0.1
done
check 'a client on the extension proxy maps in the disable test shell' \
    "$([ "$(field 'sum(1 for w in d["windows"] if w["title"] == "probe-ssd")')" = 1 ] &&
        echo 1 || echo 0)"
for _ in $(seq 1 80); do
    [ "$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-ssd")' \
        2>/dev/null || echo 0)" = 1 ] && break
    sleep 0.1
done
D_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["title"] == "probe-ssd"), "")')
D_Y=$(field 'next(w["frame_rect"]["y"] for w in d["windows"] if w["title"] == "probe-ssd")')
D_PROXY_BEFORE=$(proxy_pid "$D_DISPLAY")
check 'the managed client is tagged and decorated' \
    "$([ "$D_TAG" = ssd-frame:ssd ] && [ -n "$D_PROXY_BEFORE" ] &&
        [ "$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-ssd")')" = 1 ] &&
        echo 1 || echo 0)" "tag=${D_TAG:-none}"

D_MARK=$(wc -l < "$D_LOG")
gnome-extensions disable "$EXT_UUID" >"$DISABLE_STATE/disable-1.log" 2>&1 || true
for _ in $(seq 1 50); do
    [ "$(field 'd.get("dialog", {}).get("visible", False)' 2>/dev/null)" = True ] &&
        break
    sleep 0.1
done
check 'disabling opens the confirmation dialog' \
    "$([ "$(field 'd.get("dialog", {}).get("visible", False)')" = True ] &&
        echo 1 || echo 0)"
D_LABELS=$(field '"|".join(d.get("dialog", {}).get("labels", []))')
D_BUTTONS=$(field '"|".join(d.get("dialog", {}).get("buttons", []))')
check 'the dialog warns that managed SSD apps will be closed' \
    "$(printf '%s' "$D_LABELS" |
        grep -qF 'Disable Window Tweaks?' &&
        printf '%s' "$D_LABELS" |
            grep -qF 'Applications using the Shell frame' &&
        printf '%s' "$D_LABELS" | grep -qF 'Save your work' &&
        echo 1 || echo 0)" "$D_LABELS"
check 'the dialog lists the managed application title and path' \
    "$(printf '%s' "$D_LABELS" | grep -qF 'probe-ssd' &&
        printf '%s' "$D_LABELS" | grep -qF 'probe-client' &&
        echo 1 || echo 0)" "$D_LABELS"
check 'the dialog shows a list row with the application icon' \
    "$([ "$(field 'd.get("dialog", {}).get("rows", 0)')" = 1 ] &&
        [ "$(field 'd.get("dialog", {}).get("icons", 0)')" = 1 ] &&
        echo 1 || echo 0)" \
    "rows=$(field 'd.get("dialog", {}).get("rows", 0)') icons=$(field 'd.get("dialog", {}).get("icons", 0)')"
check 'the dialog offers cancel, close and reopen choices' \
    "$(printf '%s' "$D_BUTTONS" | grep -qF 'Cancel' &&
        printf '%s' "$D_BUTTONS" | grep -qF 'Close and Disable' &&
        printf '%s' "$D_BUTTONS" | grep -qF 'Reopen and Disable' &&
        echo 1 || echo 0)" "$D_BUTTONS"
sleep 0.5
check 'the confirmation keeps the extension enabled while waiting' \
    "$(! tail -n +$((D_MARK + 1)) "$D_LOG" |
        grep -qF '[window-tweaks] disabled' &&
        gsettings get org.gnome.shell enabled-extensions |
            grep -qF "$EXT_UUID" && echo 1 || echo 0)"
check 'the unconfirmed disable keeps the proxy and client alive' \
    "$([ "$(proxy_pid "$D_DISPLAY")" = "$D_PROXY_BEFORE" ] &&
        "$PROBE" --check --display "$D_DISPLAY" >/dev/null 2>&1 &&
        kill -0 "$DISABLE_CLIENT_PID" 2>/dev/null &&
        [ "$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-ssd")')" = 1 ] &&
        echo 1 || echo 0)"

check 'the cancel dialog button is clickable' \
    "$(click_dialog Cancel && echo 1 || echo 0)"
for _ in $(seq 1 50); do
    [ "$(field 'd.get("dialog", {}).get("visible", False)' 2>/dev/null)" = False ] &&
        break
    sleep 0.1
done
check 'cancelling closes the dialog and keeps everything running' \
    "$([ "$(field 'd.get("dialog", {}).get("visible", False)')" = False ] &&
        [ "$(proxy_pid "$D_DISPLAY")" = "$D_PROXY_BEFORE" ] &&
        kill -0 "$DISABLE_CLIENT_PID" 2>/dev/null &&
        ! tail -n +$((D_MARK + 1)) "$D_LOG" |
            grep -qF '[window-tweaks] disabled' &&
        echo 1 || echo 0)"

D_MARK=$(wc -l < "$D_LOG")
gnome-extensions disable "$EXT_UUID" >"$DISABLE_STATE/disable-2.log" 2>&1 || true
for _ in $(seq 1 50); do
    [ "$(field 'd.get("dialog", {}).get("visible", False)' 2>/dev/null)" = True ] &&
        break
    sleep 0.1
done
check 'the second disable attempt opens the dialog again' \
    "$([ "$(field 'd.get("dialog", {}).get("visible", False)')" = True ] &&
        echo 1 || echo 0)"
check 'the close dialog button is clickable' \
    "$(click_dialog 'Close and Disable' && echo 1 || echo 0)"
for _ in $(seq 1 80); do
    tail -n +$((D_MARK + 1)) "$D_LOG" |
        grep -qF '[window-tweaks] disabled' && break
    sleep 0.1
done
for _ in $(seq 1 80); do
    [ ! -S "$D_SOCKET" ] && ! kill -0 "$DISABLE_CLIENT_PID" 2>/dev/null &&
        break
    sleep 0.1
done
check 'confirming close disables the extension cleanly' \
    "$(tail -n +$((D_MARK + 1)) "$D_LOG" |
        grep -qF '[window-tweaks] disabled' &&
        tail -n +$((D_MARK + 1)) "$D_LOG" |
            grep -qF '[window-tweaks] proxy stopped for disable' &&
        echo 1 || echo 0)"
check 'confirming close stops the proxy and removes its socket' \
    "$([ ! -S "$D_SOCKET" ] && [ -z "$(proxy_pid "$D_DISPLAY")" ] &&
        ! "$PROBE" --check --display "$D_DISPLAY" >/dev/null 2>&1 && echo 1 || echo 0)"
check 'confirming close kills the connected SSD client' \
    "$(! kill -0 "$DISABLE_CLIENT_PID" 2>/dev/null &&
        [ "$(field 'sum(1 for w in d["windows"] if w["title"] == "probe-ssd")' 2>/dev/null || echo 0)" = 0 ] &&
        echo 1 || echo 0)"
DISABLE_CLIENT_PID=
check 'confirming close clears the readiness marker and window list' \
    "$([ ! -e "$D_READY" ] && [ ! -e "$D_WINDOWS" ] && echo 1 || echo 0)"
check 'the disable confirmation leaves no JS error' \
    "$(! tail -n +$((D_MARK + 1)) "$D_LOG" |
        grep -qE 'JS ERROR|CRITICAL.*ssd-frame-shell' && echo 1 || echo 0)"

D_MARK=$(wc -l < "$D_LOG")
gnome-extensions enable "$EXT_UUID"
for _ in $(seq 1 80); do
    tail -n +$((D_MARK + 1)) "$D_LOG" |
        grep -qF '[window-tweaks] enabled' && break
    sleep 0.1
done
for _ in $(seq 1 80); do
    D_PROXY_NEW=$(proxy_pid "$D_DISPLAY")
    if [ -n "$D_PROXY_NEW" ] && [ "$D_PROXY_NEW" != "$D_PROXY_BEFORE" ] &&
        "$PROBE" --check --display "$D_DISPLAY" >/dev/null 2>&1; then
        break
    fi
    sleep 0.1
done
D_PROXY_NEW=$(proxy_pid "$D_DISPLAY")
check 're-enabling after a confirmed close starts a fresh proxy' \
    "$([ -n "$D_PROXY_NEW" ] && [ "$D_PROXY_NEW" != "$D_PROXY_BEFORE" ] &&
        "$PROBE" --check --display "$D_DISPLAY" >/dev/null 2>&1 && echo 1 || echo 0)" \
    "before=${D_PROXY_BEFORE:-none} after=${D_PROXY_NEW:-none}"
check 're-enabling refreshes the readiness marker' \
    "$(test -e "$D_READY" && echo 1 || echo 0)"

WAYLAND_DISPLAY=$D_DISPLAY \
SSD_DECORATION_TEST_SINGLE=1 SSD_DECORATION_TEST_STAY=1 \
SSD_DECORATION_TEST_NAME=probe-reopen \
    setsid "$CLIENT" >"$DISABLE_STATE/client-reopen.log" 2>&1 &
DISABLE_CLIENT_PID=$!
for _ in $(seq 1 100); do
    [ "$(field 'sum(1 for w in d["windows"] if w["title"] == "probe-reopen")' \
        2>/dev/null || echo 0)" = 1 ] && break
    sleep 0.1
done
for _ in $(seq 1 80); do
    [ "$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-reopen")' \
        2>/dev/null || echo 0)" = 1 ] && break
    sleep 0.1
done
REOPEN_OLD_PID=$DISABLE_CLIENT_PID
check 'a second managed client is decorated before reopen disable' \
    "$([ "$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-reopen")')" = 1 ] &&
        echo 1 || echo 0)"

D_MARK=$(wc -l < "$D_LOG")
gnome-extensions disable "$EXT_UUID" >"$DISABLE_STATE/disable-3.log" 2>&1 || true
for _ in $(seq 1 50); do
    [ "$(field 'd.get("dialog", {}).get("visible", False)' 2>/dev/null)" = True ] &&
        break
    sleep 0.1
done
D_REOPEN_LABELS=$(field '"|".join(d.get("dialog", {}).get("labels", []))')
check 'the reopen confirmation lists the new client' \
    "$(printf '%s' "$D_REOPEN_LABELS" | grep -qF 'probe-reopen' &&
        echo 1 || echo 0)" "$D_REOPEN_LABELS"
check 'the reopen dialog button is clickable' \
    "$(click_dialog 'Reopen and Disable' && echo 1 || echo 0)"
for _ in $(seq 1 80); do
    tail -n +$((D_MARK + 1)) "$D_LOG" |
        grep -qF '[window-tweaks] disabled' && break
    sleep 0.1
done
for _ in $(seq 1 80); do
    ! kill -0 "$REOPEN_OLD_PID" 2>/dev/null &&
        [ ! -S "$D_SOCKET" ] && break
    sleep 0.1
done
check 'reopen-and-disable stops the proxy for the confirmed disable' \
    "$(tail -n +$((D_MARK + 1)) "$D_LOG" |
        grep -qF '[window-tweaks] proxy stopped for disable' &&
        tail -n +$((D_MARK + 1)) "$D_LOG" |
            grep -qF 'disable confirmed (reopen=true)' &&
        ! kill -0 "$REOPEN_OLD_PID" 2>/dev/null && echo 1 || echo 0)"
DISABLE_CLIENT_PID=
RELAUNCHED_PID=
for _ in $(seq 1 120); do
    NEW_PID=$(field 'next((w["pid"] for w in d["windows"] if w["title"] == "probe-reopen"), 0)' \
        2>/dev/null || echo 0)
    if [ "${NEW_PID:-0}" != 0 ] &&
        [ "$NEW_PID" != "$REOPEN_OLD_PID" ]; then
        RELAUNCHED_PID=$NEW_PID
        break
    fi
    sleep 0.1
done
check 'reopen-and-disable relaunches the application' \
    "$([ -n "$RELAUNCHED_PID" ] &&
        [ "$RELAUNCHED_PID" != "$REOPEN_OLD_PID" ] &&
        kill -0 "$RELAUNCHED_PID" 2>/dev/null &&
        [ "$(field 'sum(1 for w in d["windows"] if w["title"] == "probe-reopen")')" = 1 ] &&
        echo 1 || echo 0)" "old=$REOPEN_OLD_PID new=${RELAUNCHED_PID:-none}"
D_NEW_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["title"] == "probe-reopen"), "")')
check 'the relaunched client uses CSD instead of SSD' \
    "$([ "$D_NEW_TAG" != ssd-frame:ssd ] &&
        [ "$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-reopen")')" = 0 ] &&
        echo 1 || echo 0)" "tag=${D_NEW_TAG:-none}"
check 'the reopen-and-disable path logs no JS error' \
    "$(! tail -n +$((D_MARK + 1)) "$D_LOG" |
        grep -qE 'JS ERROR|CRITICAL.*ssd-frame-shell' && echo 1 || echo 0)"
call "$HOOK.WindowClose" probe-reopen
for _ in $(seq 1 50); do
    [ "$(field 'sum(1 for w in d["windows"] if w["title"] == "probe-reopen")' \
        2>/dev/null || echo 0)" = 0 ] && break
    sleep 0.1
done
if [ -n "$RELAUNCHED_PID" ]; then
    kill "$RELAUNCHED_PID" 2>/dev/null || true
fi
RELAUNCHED_PID=
"$RUN_SHELL" --name "$DISABLE_NAME" --stop >/dev/null 2>&1
STARTED_DISABLE=0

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
    "$(if grep -E 'CRITICAL|WARNING' "$PREFS_LOG" |
        grep -v 'Theme parser error' | grep -q .; then
        echo 0
    else
        echo 1
    fi)"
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
