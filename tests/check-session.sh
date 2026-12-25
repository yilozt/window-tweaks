#!/bin/bash
# Real-session check for the Shell frame backend.
#
# Run inside the logged-in GNOME session after installing and enabling the
# extension. The headless smoke test covers the frame itself; this checks the
# live pieces it cannot reach: the running Shell version, the enabled
# extension, the readiness marker it refreshes, the published window list and
# the proxy the extension starts itself. It changes nothing.
#
# Usage:
#   tests/check-session.sh
#   tests/check-session.sh --strict   # a skip is a failure
#
# Preconditions: a live GNOME Shell session with the extension installed and
# enabled; changes nothing.
# Environment: XDG_RUNTIME_DIR, XDG_DATA_HOME, XDG_DATA_DIRS, HOME,
#   SSD_FRAME_READY_PATH, SSD_DECORATION_BIN (all optional overrides).
# Artifacts: none; reads the readiness marker and window list.
# Exit status: 0 when every required check passes (skips are allowed), 1 when
# one fails, or 2 on bad usage.

set -u

UUID=window-tweaks@yilozt
READY_MAX_AGE=90
STRICT=0
CHECKS=0
FAILURES=0
SKIPS=0

usage() {
    sed -n '/^# Usage:/,/^$/p' "$0" | sed 's/^# \{0,1\}//'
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

skip() {
    local label=$1 detail=${2:-}
    CHECKS=$((CHECKS + 1))
    if [ "$STRICT" = 1 ]; then
        FAILURES=$((FAILURES + 1))
        printf '   FAIL %s%s\n' "$label" "${detail:+ ($detail)}"
        return
    fi
    SKIPS=$((SKIPS + 1))
    printf '   skip %s%s\n' "$label" "${detail:+ ($detail)}"
}

while [ $# -gt 0 ]; do
    case "$1" in
        --strict) STRICT=1; shift ;;
        -h|--help) usage; exit 0 ;;
        *) die "unknown option: $1" ;;
    esac
done

RUNTIME=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
MARKER=${SSD_FRAME_READY_PATH:-$RUNTIME/ssd-frame-shell-ready}
WINDOWS=$(dirname "$MARKER")/ssd-frame-windows.json
SOCKET=$RUNTIME/wayland-ssd

echo "== Shell frame session check =="
echo "   marker:  $MARKER"
echo "   windows: $WINDOWS"
echo

# The extension supports GNOME Shell 46-51; older Shells will not load it.
VERSION=$(gnome-shell --version 2>/dev/null | awk '{print $NF}')
VERSION=${VERSION:-0}
MAJOR=${VERSION%%.*}
case "$MAJOR" in
    ''|*[!0-9]*) MAJOR=0 ;;
esac
check "GNOME Shell 46-51 (found ${VERSION:-unknown})" \
    "$([ "$MAJOR" -ge 46 ] && [ "$MAJOR" -le 51 ] && echo 1 || echo 0)"

if command -v gnome-extensions >/dev/null 2>&1; then
    # Keep the tool's own labels untranslated; GNOME 51 reports State: ACTIVE.
    # A freshly started Shell can briefly miss the state in its reply; retry
    # before falling back to the installed-but-not-loaded diagnosis.
    INFO=
    for attempt in 1 2 3 4 5 6 7 8 9 10; do
        INFO=$(LC_ALL=C gnome-extensions info "$UUID" 2>&1)
        printf '%s\n' "$INFO" | grep -Eq 'State: (ACTIVE|ENABLED)' && break
        [ "$attempt" -lt 10 ] && sleep 0.2
    done
    if printf '%s\n' "$INFO" | grep -Eq 'State: (ACTIVE|ENABLED)'; then
        check "the $UUID extension is enabled" 1
    elif printf '%s\n' "$INFO" | grep -q 'State:'; then
        STATE=$(printf '%s\n' "$INFO" | sed -n 's/.*State: *//p' | head -n 1)
        check "the $UUID extension is enabled" 0 "state=${STATE:-unknown}"
    else
        # A Shell started before the extension was installed never scans the
        # new directory; the extension is present and enabled but not loaded
        # until the next login. Say so instead of "not installed".
        FOUND=0
        DIRS=${XDG_DATA_DIRS:-/usr/local/share:/usr/share}
        for dir in "${XDG_DATA_HOME:-$HOME/.local/share}" \
            ${DIRS//:/ }; do
            [ -d "$dir/gnome-shell/extensions/$UUID" ] && FOUND=1
        done
        ENABLED=0
        if command -v gsettings >/dev/null 2>&1 &&
            gsettings get org.gnome.shell enabled-extensions 2>/dev/null |
                grep -q "$UUID"; then
            ENABLED=1
        fi
        if [ "$FOUND" = 1 ] && [ "$ENABLED" = 1 ]; then
            check "the $UUID extension is enabled" 0 \
                'installed and enabled; log out and back in so the Shell loads it'
        elif [ "$FOUND" = 1 ]; then
            check "the $UUID extension is enabled" 0 \
                'installed but not enabled; run gnome-extensions enable'
        else
            check "the $UUID extension is enabled" 0 'not installed'
        fi
    fi
else
    check 'gnome-extensions is available' 0 "install gnome-shell"
fi

if [ -r "$MARKER" ]; then
    MTIME=$(stat -c %Y "$MARKER" 2>/dev/null || echo 0)
    NOW=$(date +%s)
    AGE=$((NOW - MTIME))
    check 'the readiness marker is fresh' \
        "$([ "$AGE" -ge 0 ] && [ "$AGE" -lt "$READY_MAX_AGE" ] &&
           echo 1 || echo 0)" "age=${AGE}s"
else
    check 'the readiness marker is fresh' 0 "missing: the Shell extension is not running"
fi

TOTAL=0
DECORATED=0
if [ -s "$WINDOWS" ]; then
    read -r TOTAL DECORATED <<<"$(python3 - "$WINDOWS" <<'PY'
import json, sys
try:
    data = json.load(open(sys.argv[1]))
    if not isinstance(data, list):
        raise ValueError('not a list')
    entries = [entry for entry in data if isinstance(entry, dict)]
except Exception:
    print(-1, -1)
    raise SystemExit(0)
print(len(entries), sum(1 for entry in entries if entry.get('decorated')))
PY
)"
fi
check 'the extension publishes its window list' \
    "$([ "${TOTAL:--1}" -ge 0 ] && [ -s "$WINDOWS" ] && echo 1 || echo 0)" \
    "windows=${TOTAL:-none}"
if [ "${DECORATED:-0}" -gt 0 ]; then
    check 'at least one open window carries the Shell frame' 1 \
        "decorated=$DECORATED of ${TOTAL:-0}"
else
    skip 'at least one open window carries the Shell frame' \
        'open an SSD app'
fi

PROXY=${SSD_DECORATION_BIN:-}
if [ -z "$PROXY" ]; then
    for dir in "${XDG_DATA_HOME:-$HOME/.local/share}" \
        ${XDG_DATA_DIRS:-/usr/local/share:/usr/share}; do
        candidate=$dir/gnome-shell/extensions/$UUID/bin/ssd-decoration-proxy
        if [ -x "$candidate" ]; then
            PROXY=$candidate
            break
        fi
    done
fi
if [ -n "$PROXY" ] && [ -x "$PROXY" ]; then
    if [ -S "$SOCKET" ]; then
        if "$PROXY" --check --display wayland-ssd >/dev/null 2>&1; then
            check 'the extension proxy answers on wayland-ssd' 1
        else
            check 'the extension proxy answers on wayland-ssd' 0 \
                'stale socket; disable and re-enable the extension'
        fi
    else
        check 'the extension proxy answers on wayland-ssd' 0 \
            'socket not created; the extension did not start its proxy'
    fi
else
    skip 'the extension proxy answers on wayland-ssd' \
        'bundled ssd-decoration-proxy binary not found'
fi

echo
if [ "$FAILURES" -gt 0 ]; then
    echo "== $CHECKS checks, $FAILURES failed, $SKIPS skipped =="
else
    echo "== $CHECKS checks, 0 failed, $SKIPS skipped =="
fi

cat <<'EOF'

Real-session checks that need a human:
  * open a 4K video fullscreen: the frame must disappear, and playback must
    keep direct scanout (no rounded corners, no shadow);
  * move a window across monitors at 1, 1.25 and 1.5/1.6667: the titlebar,
    reserved strip and compact border must follow the scale;
  * force an RTL locale and check that the controls move to the left;
  * pull a monitor out and plug it back in with a decorated window on it:
    the frame must follow, with no Mutter warnings in the journal.

Capture a frame with the GPU debugger if a pixel looks wrong; the shader and
the actor geometry are documented in docs/theme-and-rendering.md.
EOF

[ "$FAILURES" -eq 0 ]
