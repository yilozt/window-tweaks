#!/bin/bash
# Pure X11 cursor case: on GNOME Shell 46-48 an X11 compositor hover over a
# resize handle temporarily adds that handle to the Shell stage input region,
# so the X11 cursor changes on hover instead of only after the resize grab.
#
# Preconditions: GNOME Shell 46-48, Xvfb, Xlib/XFixes test helpers from
# tests/build-x11-probe.sh, and ssd-decoration-proxy.
# Run directly with: SSD_FRAME_TEST_NAME=... tests/cases/x11-cursor.sh
# or through tests/smoke-test.sh --case x11-cursor.
# Artifacts: $STATE/{shell.log,x11-*.log,env.sh}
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

fixture_init ssd-x11-cursor

if [ "$SHELL_MAJOR" -ge 50 ] ||
    ! gnome-shell --help 2>&1 | grep -q -- '--x11'; then
    skip 'pure X11 session is available' \
        "GNOME Shell $SHELL_VERSION has no X11 compositor"
    finish_checks "$STATE"
    exit $?
fi

fixture_build_x11_probe
SHELL_MODE_ARGS=(--x11)
fixture_prepare_theme_shell

check 'the private shell uses a pure X11 display' \
    "$([ -n "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ] &&
        echo 1 || echo 0)" \
    "DISPLAY=${DISPLAY:-none} WAYLAND_DISPLAY=${WAYLAND_DISPLAY:-none}"
check 'the pure X11 session skips the Wayland proxy' \
    "$(grep -qF 'proxy not started: invalid upstream display' "$LOG" &&
        echo 1 || echo 0)"
check 'the pure X11 session starts the X11 helper' \
    "$(grep -qF 'x11 decorations started' "$LOG" && echo 1 || echo 0)"

PROBE_TITLE=x11-cursor-probe
PROBE_LOG=$STATE/x11-cursor.log
spawn_group env -u WAYLAND_DISPLAY DISPLAY="$DISPLAY" "$X11_PROBE" \
    --title "$PROBE_TITLE" --class org.example.X11Cursor \
    --instance x11-cursor --geometry 440x300+160+180 --decorated \
    >"$PROBE_LOG" 2>&1
wait_log_contains "$PROBE_LOG" '^x11-probe ready xid=' 5 || true
check 'the X11 cursor probe maps its window' \
    "$(grep -q '^x11-probe ready xid=' "$PROBE_LOG" && echo 1 || echo 0)"

wait_field WINDOWS 10 \
    "sum(1 for w in d['windows'] if w['title'] == '$PROBE_TITLE')" 1 \
    >/dev/null 2>&1 || true
check 'the X11 cursor probe appears in the Shell window list' \
    "$([ "${WINDOWS:-0}" = 1 ] && echo 1 || echo 0)" \
    "windows=${WINDOWS:-0}"
wait_log_contains "$LOG" '\[window-tweaks\] decorate' 5 || true
call "$HOOK.Focus" "$PROBE_TITLE"
wait_field FOCUSED 5 \
    "next((w['title'] for w in d['windows'] if w.get('focused')), '')" \
    "$PROBE_TITLE" >/dev/null 2>&1 || true
check 'the X11 cursor probe gains focus' \
    "$([ "${FOCUSED:-}" = "$PROBE_TITLE" ] && echo 1 || echo 0)" \
    "focused=${FOCUSED:-none}"

HANDLE_QUERY="next(('%d %d %d %d' % (h['x'], h['y'], h['width'], h['height']) for f in d['frames'] if f['title'] == '$PROBE_TITLE' for h in f.get('resize_handles', []) if h.get('cursor') == 'e' and h.get('visible')), '')"
wait_field_nonempty HANDLE_RECT 5 "$HANDLE_QUERY" >/dev/null 2>&1 || true
check 'the focused X11 window exposes its right resize handle' \
    "$([ -n "${HANDLE_RECT:-}" ] && echo 1 || echo 0)" \
    "handle=${HANDLE_RECT:-none}"
read -r HANDLE_X HANDLE_Y HANDLE_W HANDLE_H <<<"${HANDLE_RECT:-0 0 0 0}"
HANDLE_MID_X=$((HANDLE_X + HANDLE_W / 2))
HANDLE_MID_Y=$((HANDLE_Y + HANDLE_H / 2))

TRACK_EXPR="next((('1' if h.get('stage_input') else '0') for f in d['frames'] if f['title'] == '$PROBE_TITLE' for h in f.get('resize_handles', []) if h.get('cursor') == 'e'), '0')"

cursor_hash() {
    printf '%s\n' "$1" | sed -n 's/.*hash=\([0-9a-f]*\).*/\1/p'
}

"$X11_POINTER" warp 1200 700
sleep 0.3
AWAY_CURSOR=$("$X11_POINTER" cursor)
AWAY_HASH=$(cursor_hash "$AWAY_CURSOR")
check 'the X11 pointer starts outside the probe' \
    "$([ -n "$AWAY_HASH" ] && echo 1 || echo 0)" "cursor=$AWAY_CURSOR"

"$X11_POINTER" warp "$HANDLE_MID_X" "$HANDLE_MID_Y"
wait_field TRACKED 5 "$TRACK_EXPR" 1 >/dev/null 2>&1 || true
check 'hovering the pure X11 handle tracks it in the stage input region' \
    "$([ "${TRACKED:-}" = 1 ] && echo 1 || echo 0)" \
    "tracked=${TRACKED:-0} handle=$HANDLE_MID_X,$HANDLE_MID_Y"
HOVER_CURSOR=$("$X11_POINTER" cursor)
HOVER_HASH=$(cursor_hash "$HOVER_CURSOR")
check 'hovering the pure X11 handle changes the cursor before pressing' \
    "$([ -n "$HOVER_HASH" ] && [ "$HOVER_HASH" != "$AWAY_HASH" ] &&
        echo 1 || echo 0)" \
    "away=$AWAY_CURSOR hover=$HOVER_CURSOR"

"$X11_POINTER" warp 1200 700
wait_field TRACKED 5 "$TRACK_EXPR" 0 >/dev/null 2>&1 || true
check 'leaving the pure X11 handle clears its stage input tracking' \
    "$([ "${TRACKED:-}" = 0 ] && echo 1 || echo 0)" \
    "tracked=${TRACKED:-0}"
LEFT_CURSOR=$("$X11_POINTER" cursor)
LEFT_HASH=$(cursor_hash "$LEFT_CURSOR")
check 'leaving the pure X11 handle restores the default cursor' \
    "$([ -n "$LEFT_HASH" ] && [ "$LEFT_HASH" = "$AWAY_HASH" ] &&
        echo 1 || echo 0)" \
    "away=$AWAY_CURSOR left=$LEFT_CURSOR"

OTHER_TITLE=x11-cursor-other
OTHER_LOG=$STATE/x11-other.log
spawn_group env -u WAYLAND_DISPLAY DISPLAY="$DISPLAY" "$X11_PROBE" \
    --title "$OTHER_TITLE" --class org.example.X11CursorOther \
    --instance x11-cursor-other --geometry 260x180+900+500 --decorated \
    >"$OTHER_LOG" 2>&1
wait_field WINDOWS 10 \
    "sum(1 for w in d['windows'] if w['title'] == '$OTHER_TITLE')" 1 \
    >/dev/null 2>&1 || true
call "$HOOK.Focus" "$PROBE_TITLE"
wait_field FOCUSED 5 \
    "next((w['title'] for w in d['windows'] if w.get('focused')), '')" \
    "$PROBE_TITLE" >/dev/null 2>&1 || true
"$X11_POINTER" warp "$HANDLE_MID_X" "$HANDLE_MID_Y"
wait_field TRACKED 5 "$TRACK_EXPR" 1 >/dev/null 2>&1 || true
check 're-hovering the X11 handle tracks it again' \
    "$([ "${TRACKED:-}" = 1 ] && echo 1 || echo 0)" \
    "tracked=${TRACKED:-0}"
call "$HOOK.Focus" "$OTHER_TITLE"
wait_field FOCUSED 5 \
    "next((w['title'] for w in d['windows'] if w.get('focused')), '')" \
    "$OTHER_TITLE" >/dev/null 2>&1 || true
wait_field TRACKED 5 "$TRACK_EXPR" 0 >/dev/null 2>&1 || true
check 'losing focus releases the hovered pure X11 handle' \
    "$([ "${TRACKED:-}" = 0 ] && echo 1 || echo 0)" \
    "tracked=${TRACKED:-0} focused=${FOCUSED:-none}"

finish_checks "$STATE"
