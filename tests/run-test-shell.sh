#!/bin/bash
# Start a disposable GNOME Shell for the ssd-frame tests.
#
#   * the test extension is copied into a private XDG_DATA_HOME, never into
#     the user's real extension directory
#   * a private D-Bus session and a private dconf database
#   * headless mode uses a private XDG_RUNTIME_DIR, so its Wayland socket is
#     completely separate from the desktop and from other agents
#   * --name is required; the state directory, the client-facing
#     WAYLAND_DISPLAY and the PID file are per name
#   * it only stops the shell it started, never another agent's shell
#
# Usage:
#   tests/run-test-shell.sh --name ssd-frame
#   tests/run-test-shell.sh --name ssd-frame --devkit
#       (--wayland --devkit on GNOME 49+, --wayland --nested on 46-48)
#   tests/run-test-shell.sh --name ssd-frame --x11
#       (private GNOME Shell on X11 backed by Xvfb, GNOME 46-48)
#   tests/run-test-shell.sh --name ssd-frame --exec ./app
#   tests/run-test-shell.sh --name ssd-frame --stop
#
# Afterwards:
#   source /tmp/ssd-frame-test-<uid>-<name>/env.sh
#
# Environment:
#   SSD_FRAME_TEST_HOOK=1  enable the D-Bus input/screenshot test hook

set -u

HERE=$(cd "$(dirname "$0")" && pwd)
EXT_SRC=$(cd "$HERE/shell" && pwd)
EXT_UUID=ssd-frame-test@local
EXTRA_EXTENSION=${SSD_FRAME_TEST_EXTRA_EXTENSION:-}
EXTRA_EXTENSION_SRC=${SSD_FRAME_TEST_EXTRA_EXTENSION_SRC:-}
EXTRA_EXTENSION_DISABLED=${SSD_FRAME_TEST_EXTRA_EXTENSION_DISABLED:-0}

NAME=${SSD_FRAME_TEST_NAME:-}
MODE=headless
SHELL_DEVKIT=0
SHELL_NESTED=0
SHELL_X11=0
SIZE=1920x1080
ACTION=start
FRACTIONAL_SCALING=0
EXEC_CMD=()
STARTED=0

usage() {
    cat <<'EOF'
Start a disposable GNOME Shell for the ssd-frame tests.

Usage:
  tests/run-test-shell.sh --name NAME [options]
  tests/run-test-shell.sh --name NAME --stop

Options:
  --name NAME        unique per-agent name (or SSD_FRAME_TEST_NAME)
  --headless         private headless shell (default)
  --devkit           nested shell in a window on the current display
                     (--devkit on GNOME 49+, --nested on 46-48)
  --x11              private headless X11 shell on Xvfb (GNOME 46-48)
  --fractional-scaling
                     enable Mutter's fractional-scaling test fixture
                     (sets the experimental flag on GNOME 46-49)
  --size WxH         virtual monitor size (default 1920x1080)
  --exec CMD [ARGS]  run CMD inside the shell after it is ready
  --exec=CMD         same, but ARGS are split on whitespace
  --stop             stop the shell with this name and exit
  -h, --help         show this help

Environment (read by the extension):
  SSD_FRAME_TEST_HOOK=1        opt-in D-Bus input/screenshot test hook
  SSD_FRAME_TEST_STATE=DIR     override the per-name state directory
  SSD_FRAME_READY_PATH=FILE    set by this script; keeps a devkit shell's
                               readiness marker out of the login runtime

The script prints the env.sh to source for clients. It only stops shells that
carry its own SSD_FRAME_TEST_ID, never another agent's shell.
EOF
}

die() {
    echo "!! $*" >&2
    exit 2
}

fail() {
    echo "!! $*" >&2
    if [ "$STARTED" = 1 ]; then
        stop_shell
    fi
    exit 1
}

require_value() {
    local opt=$1
    shift
    if [ "$#" -lt 1 ] || [ -z "$1" ]; then
        die "$opt needs a value"
    fi
}

while [ $# -gt 0 ]; do
    case "$1" in
        --name)
            require_value "$@"
            NAME=$2
            shift 2
            ;;
        --name=*)
            NAME=${1#*=}
            shift
            ;;
        --headless)
            MODE=headless
            shift
            ;;
        --devkit)
            MODE=devkit
            shift
            ;;
        --x11)
            SHELL_X11=1
            shift
            ;;
        --fractional-scaling)
            FRACTIONAL_SCALING=1
            shift
            ;;
        --size)
            require_value "$@"
            SIZE=$2
            shift 2
            ;;
        --size=*)
            SIZE=${1#*=}
            shift
            ;;
        --stop)
            ACTION=stop
            shift
            ;;
        --exec)
            shift
            [ "$#" -gt 0 ] || die "--exec needs a command"
            EXEC_CMD=("$@")
            break
            ;;
        --exec=*)
            [ -n "${1#*=}" ] || die "--exec needs a command"
            read -r -a EXEC_CMD <<< "${1#*=}"
            shift
            ;;
        --)
            shift
            [ "$#" -gt 0 ] || die "'--' needs a command"
            EXEC_CMD=("$@")
            break
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "unknown option: $1" >&2
            echo "try --help" >&2
            exit 2
            ;;
    esac
done

if [ -z "$NAME" ]; then
    echo "!! --name (or SSD_FRAME_TEST_NAME) is required so agents do not" \
         "share a shell" >&2
    exit 2
fi
case "$NAME" in
    [a-zA-Z0-9]*)
        case "$NAME" in
            *[!a-zA-Z0-9._-]*) die "invalid name '$NAME'" ;;
        esac
        ;;
    *) die "invalid name '$NAME'" ;;
esac
if ! [[ $SIZE =~ ^[1-9][0-9]*x[1-9][0-9]*$ ]]; then
    die "invalid --size '$SIZE' (expected WxH, e.g. 1920x1080)"
fi

MUTTER_VERSION=$(mutter --version 2>/dev/null | awk '{print $NF}')
[ -n "$MUTTER_VERSION" ] ||
    MUTTER_VERSION=$(gnome-shell --version 2>/dev/null | awk '{print $NF}')
MUTTER_MAJOR=${MUTTER_VERSION%%.*}
case "$MUTTER_MAJOR" in
    ''|*[!0-9]*) MUTTER_MAJOR=0 ;;
esac

STATE=${SSD_FRAME_TEST_STATE:-${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-$NAME}
case "$STATE" in
    /*) ;;
    *) STATE=$PWD/$STATE ;;
esac
PRIVATE_RUNTIME=$STATE/runtime
DATA=$STATE/data
CONFIG=$STATE/config
CACHE=$STATE/cache
LOG=$STATE/shell.log
ENV_FILE=$STATE/env.sh
PID_FILE=$STATE/shell.pid
XVFB_PID_FILE=$STATE/xvfb.pid
XVFB_DISPLAY_FILE=$STATE/xvfb.display
CLIENT_DISPLAY=$NAME

is_our_shell() {
    local pid=${1:-}
    [ -n "$pid" ] && [ -r "/proc/$pid/environ" ] || return 1
    tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null |
        grep -qxF "SSD_FRAME_TEST_ID=$NAME"
}

process_pgid() {
    ps -o pgid= -p "$1" 2>/dev/null | tr -d ' '
}

stop_xvfb() {
    local pid
    [ -f "$XVFB_PID_FILE" ] || return 1
    pid=$(cat "$XVFB_PID_FILE" 2>/dev/null) || pid=
    rm -f "$XVFB_PID_FILE"
    [ -n "$pid" ] || return 1
    [ -r "/proc/$pid/cmdline" ] || return 1
    tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null |
        grep -qE '(^|/)Xvfb( |$)' || return 1
    kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 50); do
        kill -0 "$pid" 2>/dev/null || return 0
        sleep 0.1
    done
    kill -KILL "$pid" 2>/dev/null || true
    return 0
}

# Stop only the shell whose environment carries SSD_FRAME_TEST_ID=$NAME. The
# PID file normally names the setsid/dbus-run-session group leader; if it is
# missing or stale, fall back to the marked gnome-shell process. Returns 0 if
# something was stopped, 1 if nothing matched.
stop_shell() {
    local pid pidfile_pid pgid my_pgid pids=() alive

    my_pgid=$(process_pgid $$)
    if [ -f "$PID_FILE" ]; then
        pidfile_pid=$(cat "$PID_FILE" 2>/dev/null) || pidfile_pid=
        if is_our_shell "$pidfile_pid"; then
            pids+=("$pidfile_pid")
        fi
        rm -f "$PID_FILE"
    fi

    if [ ${#pids[@]} -eq 0 ]; then
        while IFS= read -r pid; do
            [ -n "$pid" ] || continue
            is_our_shell "$pid" && pids+=("$pid")
        done < <(pgrep -x gnome-shell 2>/dev/null || true)
    fi

    if [ ${#pids[@]} -eq 0 ]; then
        rm -f "$PRIVATE_RUNTIME/gnome-shell-disable-extensions"
        stop_xvfb || true
        return 1
    fi

    for pid in "${pids[@]}"; do
        pgid=$(process_pgid "$pid")
        # Never signal our own process group, even if a stale PID file points
        # at this script.
        if [ -n "$pgid" ] && [ "$pgid" != "$my_pgid" ]; then
            kill -TERM -- "-$pgid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
        else
            kill -TERM "$pid" 2>/dev/null
        fi
    done

    for _ in $(seq 1 50); do
        alive=0
        for pid in "${pids[@]}"; do
            kill -0 "$pid" 2>/dev/null && alive=1
        done
        [ "$alive" = 0 ] && break
        sleep 0.1
    done
    if [ "$alive" = 1 ]; then
        for pid in "${pids[@]}"; do
            pgid=$(process_pgid "$pid")
            if [ -n "$pgid" ] && [ "$pgid" != "$my_pgid" ]; then
                kill -KILL -- "-$pgid" 2>/dev/null ||
                    kill -KILL "$pid" 2>/dev/null
            else
                kill -KILL "$pid" 2>/dev/null
            fi
        done
    fi
    sleep 0.2

    # A killed startup may have left the safe-mode marker behind; it would
    # disable user extensions on the next start of this private shell.
    rm -f "$PRIVATE_RUNTIME/gnome-shell-disable-extensions"
    stop_xvfb || true
    return 0
}

if [ "$ACTION" = stop ]; then
    if stop_shell; then
        echo "stopped '$NAME' ($STATE)"
    else
        echo "'$NAME' is not running ($STATE)"
    fi
    exit 0
fi

for tool in gnome-shell dbus-run-session glib-compile-schemas gsettings pgrep; do
    command -v "$tool" >/dev/null 2>&1 ||
        fail "required tool not found: $tool"
done
if [ "$SHELL_X11" = 1 ]; then
    [ "$MODE" = headless ] ||
        fail "--x11 cannot be combined with $MODE"
    command -v Xvfb >/dev/null 2>&1 ||
        fail "required tool not found: Xvfb"
    SHELL_HELP=$(gnome-shell --help 2>&1 || true)
    case "$SHELL_HELP" in
        *--x11*) ;;
        *) fail "this GNOME Shell has no X11 session support" ;;
    esac
fi
if [ "$MODE" = devkit ]; then
    # GNOME 49+ has --devkit (mutter-devkit viewer).  GNOME 46-48 have no
    # devkit; the reference nested invocation is `gnome-shell --wayland
    # --nested`, which opens a nested Wayland compositor in an X11 window
    # (see gnome-shell docs/building-and-running.md for 46-48 and mutter
    # docs/building-and-running.md, plus tools/toolbox/run-gnome-shell.sh).
    SHELL_HELP=$(gnome-shell --help 2>&1 || true)
    case "$SHELL_HELP" in
        *--devkit*) SHELL_DEVKIT=1 ;;
    esac
    case "$SHELL_HELP" in
        *--nested*) SHELL_NESTED=1 ;;
    esac
    if [ "$SHELL_DEVKIT" = 0 ] && [ "$SHELL_NESTED" = 0 ]; then
        fail "gnome-shell has neither --devkit nor --nested support"
    fi
    if [ "$SHELL_DEVKIT" = 0 ] && [ -z "${DISPLAY:-}" ]; then
        fail "--devkit on this GNOME Shell uses --wayland --nested and needs DISPLAY"
    fi
    if [ -z "${WAYLAND_DISPLAY:-}" ] && [ -z "${DISPLAY:-}" ]; then
        fail "--devkit needs WAYLAND_DISPLAY or DISPLAY to show its window"
    fi
fi

if [ -f "$PID_FILE" ]; then
    pid=$(cat "$PID_FILE" 2>/dev/null) || pid=
    if is_our_shell "$pid"; then
        echo "!! '$NAME' is already running (pid $pid)" >&2
        echo "   use another --name, or --stop first" >&2
        exit 1
    fi
    rm -f "$PID_FILE"
fi

mkdir -p "$PRIVATE_RUNTIME" "$DATA" "$CONFIG" "$CACHE" ||
    fail "cannot create the state directory under $STATE"
chmod 700 "$PRIVATE_RUNTIME" || fail "cannot secure $PRIVATE_RUNTIME"
# A plain white desktop keeps the screenshot checks about the window and its
# shadow, not the wallpaper. It is the private test dconf, never the user's.
BACKGROUND=$STATE/background.png
printf '%s' 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGP8//8/AwMDEwMYAAAkBgMBXaJOiAAAAABJRU5ErkJggg==' |
    base64 -d > "$BACKGROUND" || fail "cannot write the test background"
# Clear leftovers from a previous failed start: the safe-mode marker disables
# user extensions on the next start, and start.marker is only for this run.
rm -f "$PRIVATE_RUNTIME/gnome-shell-disable-extensions"
rm -f "$STATE/start.marker"
touch "$STATE/start.marker" || fail "cannot write $STATE/start.marker"
rm -f "$XVFB_PID_FILE" "$XVFB_DISPLAY_FILE"
if [ "$SHELL_X11" = 1 ]; then
    X11_SCREEN_W=${SIZE%x*}
    X11_SCREEN_H=${SIZE#*x}
    Xvfb -displayfd 3 \
        -screen 0 "${X11_SCREEN_W}x${X11_SCREEN_H}x24" \
        -nolisten tcp -ac 3>"$XVFB_DISPLAY_FILE" \
        >"$STATE/xvfb.log" 2>&1 &
    XVFB_PID=$!
    echo "$XVFB_PID" > "$XVFB_PID_FILE" ||
        fail "cannot write $XVFB_PID_FILE"
    STARTED=1
    for _ in $(seq 1 100); do
        [ -s "$XVFB_DISPLAY_FILE" ] && break
        kill -0 "$XVFB_PID" 2>/dev/null ||
            fail "Xvfb exited during startup"
        sleep 0.1
    done
    X11_DISPLAY_NUM=$(tr -d '[:space:]' < "$XVFB_DISPLAY_FILE")
    [ -n "$X11_DISPLAY_NUM" ] ||
        fail "Xvfb did not report a display number"
    SHELL_X11_DISPLAY=":$X11_DISPLAY_NUM"
fi

# The test extension is installed into the private data home, never into
# ~/.local/share/gnome-shell/extensions.
rm -rf "$DATA/gnome-shell/extensions/$EXT_UUID"
mkdir -p "$DATA/gnome-shell/extensions"
cp -a "$EXT_SRC" "$DATA/gnome-shell/extensions/$EXT_UUID" ||
    fail "could not install the extension into $DATA"
if [ -n "$EXTRA_EXTENSION" ] && [ -n "$EXTRA_EXTENSION_SRC" ]; then
    rm -rf "$DATA/gnome-shell/extensions/$EXTRA_EXTENSION"
    cp -a "$EXTRA_EXTENSION_SRC" "$DATA/gnome-shell/extensions/$EXTRA_EXTENSION" ||
        fail "could not install the extra extension $EXTRA_EXTENSION"
    # Extension.getSettings() loads the schema from the extension directory.
    extra_schemas=("$DATA/gnome-shell/extensions/$EXTRA_EXTENSION"/schemas/*.gschema.xml)
    if [ -e "${extra_schemas[0]}" ]; then
        glib-compile-schemas "$DATA/gnome-shell/extensions/$EXTRA_EXTENSION/schemas" ||
            fail "could not compile $EXTRA_EXTENSION GSettings schemas"
    fi
fi

# Extension.getSettings() reads a compiled schema from the extension's own
# schemas/ directory; the gsettings CLI in a test client finds it through
# XDG_DATA_HOME. Compile for both when the test extension ships one.
schema_sources=("$EXT_SRC"/schemas/*.gschema.xml)
if [ -e "${schema_sources[0]}" ]; then
    for schema_dir in \
        "$DATA/gnome-shell/extensions/$EXT_UUID/schemas" \
        "$DATA/glib-2.0/schemas"; do
        mkdir -p "$schema_dir"
        cp "${schema_sources[@]}" "$schema_dir"/
        glib-compile-schemas "$schema_dir" ||
            fail "could not compile the test extension schema"
    done
fi

# headless: its own runtime dir and socket.
# devkit: the outer runtime/display is needed to open the devkit window; the
#         nested socket name is still unique and recorded in env.sh.
if [ "$SHELL_X11" = 1 ]; then
    SHELL_RUNTIME=$PRIVATE_RUNTIME
    SHELL_WAYLAND=
    SHELL_ARGS=(--x11 --mode=user)
elif [ "$MODE" = headless ]; then
    SHELL_RUNTIME=$PRIVATE_RUNTIME
    SHELL_WAYLAND=
    SHELL_ARGS=(--headless --virtual-monitor="$SIZE")
    # Space-separated additional monitors, for the multi-monitor tests.
    for extra in ${SSD_FRAME_TEST_EXTRA_MONITORS:-}; do
        if ! [[ $extra =~ ^[1-9][0-9]*x[1-9][0-9]*$ ]]; then
            fail "invalid SSD_FRAME_TEST_EXTRA_MONITORS entry '$extra'"
        fi
        SHELL_ARGS+=(--virtual-monitor="$extra")
    done
else
    SHELL_RUNTIME=${XDG_RUNTIME_DIR:-}
    SHELL_WAYLAND=${WAYLAND_DISPLAY:-}
    [ -n "$SHELL_RUNTIME" ] || fail "--devkit needs XDG_RUNTIME_DIR"
    # A devkit shell shares the login runtime with the host session, whose
    # extension owns the default wayland-ssd socket. Give the nested shell its
    # own proxy socket so Shell launches route to the devkit, not the host.
    SHELL_PROXY_DISPLAY=${SSD_FRAME_SESSION_DISPLAY:-wayland-ssd-$NAME}
    if [ "$SHELL_DEVKIT" = 1 ]; then
        SHELL_ARGS=(--wayland --devkit)
    else
        SHELL_ARGS=(--wayland --nested)
    fi
fi

{
    echo '#!/bin/bash'
    echo 'set -e'
    printf 'export XDG_RUNTIME_DIR=%q\n' "$SHELL_RUNTIME"
    printf 'export XDG_DATA_HOME=%q\n' "$DATA"
    printf 'export XDG_CONFIG_HOME=%q\n' "$CONFIG"
    printf 'export XDG_CACHE_HOME=%q\n' "$CACHE"
    echo 'export GSETTINGS_BACKEND=dconf'
    # Do not let an inherited GSETTINGS_SCHEMA_DIR hide the system schemas
    # (org.gnome.shell) from the gsettings calls below.
    echo 'unset GSETTINGS_SCHEMA_DIR'
    # Let the private test extension (and an optional extension under test)
    # load against older Shell majors without editing their metadata.
    echo 'gsettings set org.gnome.shell disable-extension-version-validation true >/dev/null'
    printf 'export SSD_FRAME_TEST_ID=%q\n' "$NAME"
    printf 'export SSD_FRAME_TEST_HOOK=%q\n' "${SSD_FRAME_TEST_HOOK:-0}"
    if [ -n "$SHELL_WAYLAND" ]; then
        printf 'export WAYLAND_DISPLAY=%q\n' "$SHELL_WAYLAND"
    fi
    if [ "$SHELL_X11" = 1 ]; then
        echo 'unset WAYLAND_DISPLAY'
        printf 'export DISPLAY=%q\n' "$SHELL_X11_DISPLAY"
    fi
    if [ "$MODE" = devkit ]; then
        printf 'export MUTTER_DEBUG_DUMMY_MODE_SPECS=%q\n' "$SIZE"
    fi
    # The private dconf starts from the schema default, which is the GNOME
    # close-only layout. Give the tests the usual three controls; a test that
    # checks the layout changes this setting itself.
    echo "gsettings set org.gnome.desktop.wm.preferences button-layout 'appmenu:minimize,maximize,close' >/dev/null"
    # Pin the private Shell's colour scheme explicitly instead of inheriting
    # the host's schema default (which may be prefer-dark).
    echo "gsettings set org.gnome.desktop.interface color-scheme default >/dev/null"
    # Keep startup errors in the headless session from popping a notification
    # banner over window input targets.
    echo "gsettings set org.gnome.desktop.notifications show-banners false >/dev/null"
    # The schema default also leaves edge tiling off. The extension hands
    # titlebar drags to Mutter for native edge tiling and maximize, so enable
    # it in the private dconf like a desktop session.
    echo "gsettings set org.gnome.mutter edge-tiling true >/dev/null"
    if [ "$FRACTIONAL_SCALING" = 1 ]; then
        # Mutter 46-49 hide fractional monitor scales behind this experimental
        # feature; Mutter 50+ enable them by default and removed the key.
        if [ "$MUTTER_MAJOR" -ge 46 ] && [ "$MUTTER_MAJOR" -le 49 ]; then
            echo "gsettings set org.gnome.mutter experimental-features \"['scale-monitor-framebuffer']\" >/dev/null"
        fi
    fi
    # A plain white desktop keeps the screenshot checks about the window and
    # its shadow, not the wallpaper. It is the private test dconf, never the
    # user's.
    printf "gsettings set org.gnome.desktop.background picture-uri 'file://%s' >/dev/null\n" "$BACKGROUND"
    printf "gsettings set org.gnome.desktop.background picture-uri-dark 'file://%s' >/dev/null\n" "$BACKGROUND"
    echo "gsettings set org.gnome.desktop.background picture-options 'stretched' >/dev/null"
    echo "gsettings set org.gnome.desktop.background primary-color '#ffffff' >/dev/null"
    echo "gsettings set org.gnome.desktop.background color-shading-type 'solid' >/dev/null"
    if [ -n "$EXTRA_EXTENSION" ] && [ "$EXTRA_EXTENSION_DISABLED" != 1 ]; then
        echo "gsettings set org.gnome.shell enabled-extensions \"['$EXT_UUID', '$EXTRA_EXTENSION']\" >/dev/null"
    else
        echo "gsettings set org.gnome.shell enabled-extensions \"['$EXT_UUID']\" >/dev/null"
    fi
    echo 'gsettings set org.gnome.shell disable-user-extensions false >/dev/null'
    printf 'exec gnome-shell'
    for arg in "${SHELL_ARGS[@]}"; do
        printf ' %q' "$arg"
    done
    printf '\n'
} > "$STATE/start-shell.sh"
chmod +x "$STATE/start-shell.sh"

: > "$LOG" || fail "cannot write $LOG"
echo "== starting private $MODE shell '$NAME' =="

START_ENV=(
    SSD_FRAME_TEST_ID="$NAME"
    SSD_FRAME_TEST_HOOK="${SSD_FRAME_TEST_HOOK:-0}"
    SSD_FRAME_DEBUG="${SSD_FRAME_DEBUG:-1}"
    GLOBALMENU_DEBUG="${GLOBALMENU_DEBUG:-0}"
    XDG_RUNTIME_DIR="$SHELL_RUNTIME"
    XDG_DATA_HOME="$DATA"
    XDG_CONFIG_HOME="$CONFIG"
    XDG_CACHE_HOME="$CACHE"
    # A devkit Shell shares the login runtime; keep its readiness marker out
    # of the real session's path so the real proxy cannot mistake it for the
    # installed extension. Headless uses the same override for symmetry.
    SSD_FRAME_READY_PATH="$STATE/ssd-frame-shell-ready"
)
if [ "$MODE" = devkit ]; then
    START_ENV+=(WAYLAND_DISPLAY="$SHELL_WAYLAND"
        SSD_FRAME_SESSION_DISPLAY="$SHELL_PROXY_DISPLAY")
    setsid env "${START_ENV[@]}" dbus-run-session -- \
        "$STATE/start-shell.sh" >"$LOG" 2>&1 &
elif [ "$SHELL_X11" = 1 ]; then
    START_ENV+=(LANGUAGE=C DISPLAY="$SHELL_X11_DISPLAY")
    setsid env -u WAYLAND_DISPLAY "${START_ENV[@]}" dbus-run-session -- \
        "$STATE/start-shell.sh" >"$LOG" 2>&1 &
else
    START_ENV+=(LANGUAGE=C)
    setsid env "${START_ENV[@]}" dbus-run-session -- \
        "$STATE/start-shell.sh" >"$LOG" 2>&1 &
fi
echo $! > "$PID_FILE" || fail "cannot write $PID_FILE"
STARTED=1

on_signal() {
    trap - INT TERM HUP
    echo
    echo "!! interrupted during startup" >&2
    stop_shell
    exit 130
}
trap on_signal INT TERM HUP

# Find the gnome-shell that carries this run's marker, not another shell.
SHELL_PID=
for _ in $(seq 1 300); do
    for pid in $(pgrep -x gnome-shell 2>/dev/null); do
        if is_our_shell "$pid"; then
            SHELL_PID=$pid
            break
        fi
    done
    [ -n "$SHELL_PID" ] && break
    sleep 0.1
done
if [ -z "$SHELL_PID" ]; then
    echo "!! the private shell did not start" >&2
    tail -n 30 "$LOG" >&2
    fail "startup failed"
fi

BUS=$(tr '\0' '\n' < "/proc/$SHELL_PID/environ" 2>/dev/null |
    sed -n 's/^DBUS_SESSION_BUS_ADDRESS=//p')
if [ -z "$BUS" ]; then
    echo "!! could not read the private D-Bus address" >&2
    tail -n 40 "$LOG" >&2
    fail "startup failed"
fi

WAYLAND_SOCK=
if [ "$SHELL_X11" = 1 ]; then
    CLIENT_RUNTIME=$PRIVATE_RUNTIME
    CLIENT_DISPLAY=
else
    for _ in $(seq 1 100); do
        WAYLAND_SOCK=$(sed -n "s/.*Using Wayland display name '\([^']*\)'.*/\1/p" \
            "$LOG" | tail -n 1)
        [ -n "$WAYLAND_SOCK" ] && break
        if ! kill -0 "$SHELL_PID" 2>/dev/null; then
            echo "!! the shell exited during startup" >&2
            tail -n 40 "$LOG" >&2
            fail "startup failed"
        fi
        sleep 0.1
    done
    if [ -z "$WAYLAND_SOCK" ] || [ ! -S "$SHELL_RUNTIME/$WAYLAND_SOCK" ]; then
        echo "!! no Wayland socket in $SHELL_RUNTIME" >&2
        tail -n 40 "$LOG" >&2
        fail "startup failed"
    fi
    if [ "$MODE" = headless ]; then
        CLIENT_RUNTIME=$PRIVATE_RUNTIME
        rm -f "$PRIVATE_RUNTIME/$CLIENT_DISPLAY"
        ln -s "$WAYLAND_SOCK" "$PRIVATE_RUNTIME/$CLIENT_DISPLAY" ||
            fail "could not create the client Wayland display symlink"
    else
        CLIENT_RUNTIME=$SHELL_RUNTIME
        CLIENT_DISPLAY=$WAYLAND_SOCK
    fi
fi

# With the hook enabled, wait until it reports the startup cover pane gone;
# input before that is swallowed by the cover pane. Without the hook there is
# nothing to wait for beyond the extension.
READY_LINE='[ssd-frame] enabled'
if [ "${SSD_FRAME_TEST_HOOK:-0}" = 1 ]; then
    READY_LINE='[ssd-frame] test hook ready'
fi
printf '   waiting for the test shell'
for _ in $(seq 1 600); do
    grep -qF "$READY_LINE" "$LOG" && break
    if ! kill -0 "$SHELL_PID" 2>/dev/null; then
        echo
        echo "!! the shell exited while loading the extension" >&2
        tail -n 40 "$LOG" >&2
        fail "extension load failed"
    fi
    printf '.'
    sleep 0.1
done
echo
if ! grep -qF "$READY_LINE" "$LOG"; then
    echo "!! the test shell did not become ready; see $LOG" >&2
    grep -aE 'ssd-frame|extension|Extension' "$LOG" | tail -n 20 >&2
    fail "extension load failed"
fi

if [ "$SHELL_X11" = 1 ]; then
    XDISP=$SHELL_X11_DISPLAY
    XAUTH=
else
    XDISP=$(sed -n 's/.*Using public X11 display \([^,]*\),.*/\1/p' \
        "$LOG" | tail -n 1)
    XAUTH=$(find "$SHELL_RUNTIME" -maxdepth 1 \
        -name '.mutter-Xwaylandauth.*' \
        -newer "$STATE/start.marker" 2>/dev/null | head -n 1)
fi

{
    printf 'export XDG_RUNTIME_DIR=%q\n' "$CLIENT_RUNTIME"
    if [ "$SHELL_X11" = 1 ]; then
        echo 'unset WAYLAND_DISPLAY'
    else
        printf 'export WAYLAND_DISPLAY=%q\n' "$CLIENT_DISPLAY"
    fi
    printf 'export XDG_DATA_HOME=%q\n' "$DATA"
    printf 'export XDG_CONFIG_HOME=%q\n' "$CONFIG"
    printf 'export XDG_CACHE_HOME=%q\n' "$CACHE"
    printf 'export DBUS_SESSION_BUS_ADDRESS=%q\n' "$BUS"
    echo 'export GSETTINGS_BACKEND=dconf'
    if [ -n "${GSETTINGS_SCHEMA_DIR:-}" ]; then
        printf 'export GSETTINGS_SCHEMA_DIR=%q\n' \
            "$DATA/glib-2.0/schemas:${GSETTINGS_SCHEMA_DIR:-}"
    fi
    printf 'export SSD_FRAME_TEST_ID=%q\n' "$NAME"
    printf 'export SSD_FRAME_TEST_HOOK=%q\n' "${SSD_FRAME_TEST_HOOK:-0}"
    printf 'export SSD_FRAME_DEBUG=%q\n' "${SSD_FRAME_DEBUG:-1}"
    if [ "$MODE" = headless ]; then
        printf 'export LANGUAGE=C\n'
    fi
    printf 'export SSD_FRAME_READY_PATH=%q\n' "$STATE/ssd-frame-shell-ready"
    if [ "$MODE" = devkit ]; then
        printf 'export SSD_FRAME_SESSION_DISPLAY=%q\n' "$SHELL_PROXY_DISPLAY"
    fi
    [ -n "$XDISP" ] && printf 'export DISPLAY=%q\n' "$XDISP"
    [ -n "$XAUTH" ] && printf 'export XAUTHORITY=%q\n' "$XAUTH"
    if [ "$SHELL_X11" = 1 ]; then
        printf 'export SSD_FRAME_TEST_X11_SESSION=1\n'
    fi
} > "$ENV_FILE"

echo
echo "== ready =="
echo "   name:      $NAME"
echo "   state:     $STATE"
echo "   shell pid: $SHELL_PID"
if [ "$SHELL_X11" = 1 ]; then
    echo "   display:   $SHELL_X11_DISPLAY (Xvfb)"
else
    echo "   display:   $CLIENT_DISPLAY -> $WAYLAND_SOCK"
fi
echo "   runtime:   $CLIENT_RUNTIME"
echo "   bus:       $BUS"
echo "   log:       $LOG"
echo
echo "   source $ENV_FILE"
echo "   $0 --name $NAME --stop"

# From here on, Ctrl-C should reach the exec'd app rather than stop the shell.
trap - INT TERM HUP

if [ ${#EXEC_CMD[@]} -gt 0 ]; then
    MARK=$(wc -l < "$LOG")
    echo
    echo "== running '${EXEC_CMD[*]}' in the private shell =="
    # shellcheck disable=SC1090
    ( . "$ENV_FILE" && exec "${EXEC_CMD[@]}" ) >"$STATE/app.log" 2>&1
    echo "   app exit: $?"
    echo
    echo "== extension log =="
    tail -n +"$((MARK + 1))" "$LOG" |
        grep -aE '\[ssd-frame\]' | tail -n 30 | sed 's/^/   /'
    echo "   application log: $STATE/app.log"
fi
