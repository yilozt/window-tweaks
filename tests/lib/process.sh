# shellcheck shell=bash
# shellcheck disable=SC2034  # spawned pids are read by callers
# Track background child processes and clean them up as a set.
#
# spawn_bg and spawn_group append "proc:PID" or "group:PID" to SPAWNED_PROCS
# and set SPAWNED_PID to the new pid. spawn_group uses setsid so the pid is
# also the process-group leader; cleanup signals the whole group. Callers can
# use stop_spawned PID to stop one child early or cleanup_spawned to stop all
# registered children (the shell fixture calls it from its EXIT trap).

SPAWNED_PROCS=()
SPAWNED_PID=

_spawn_register() {
    local mode=$1 pid=$2
    SPAWNED_PID=$pid
    SPAWNED_PROCS+=("$mode:$pid")
}

# track_pid PID [MODE]
# Register an already-running external pid (default proc, or group) so
# cleanup_spawned/stop_spawned stop it too.
track_pid() {
    local pid=$1 mode=${2:-proc}
    [ -n "$pid" ] || return 0
    SPAWNED_PROCS+=("$mode:$pid")
}

spawn_bg() {
    "$@" &
    _spawn_register proc "$!"
}

spawn_group() {
    setsid "$@" &
    _spawn_register group "$!"
}

_spawn_mode_of() {
    local pid=$1 entry
    for entry in "${SPAWNED_PROCS[@]}"; do
        [ -n "$entry" ] || continue
        if [ "${entry#*:}" = "$pid" ]; then
            printf '%s\n' "${entry%%:*}"
            return 0
        fi
    done
    return 1
}

_spawn_kill() {
    local mode=$1 pid=$2
    if [ "$mode" = group ]; then
        kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null
    else
        kill "$pid" 2>/dev/null
    fi
}

# stop_spawned PID - stop one tracked child and forget it.
stop_spawned() {
    local pid=$1 mode entry i
    [ -n "$pid" ] || return 0
    if mode=$(_spawn_mode_of "$pid"); then
        _spawn_kill "$mode" "$pid"
    else
        kill "$pid" 2>/dev/null || true
    fi
    for i in "${!SPAWNED_PROCS[@]}"; do
        entry=${SPAWNED_PROCS[$i]}
        [ -n "$entry" ] || continue
        if [ "${entry#*:}" = "$pid" ]; then
            SPAWNED_PROCS[i]=''
        fi
    done
}

cleanup_spawned() {
    local entry mode pid
    for entry in "${SPAWNED_PROCS[@]}"; do
        [ -n "$entry" ] || continue
        mode=${entry%%:*}
        pid=${entry#*:}
        _spawn_kill "$mode" "$pid"
    done
    SPAWNED_PROCS=()
}

# x11_helper_pids
# Prints one pid per line for the live X11 decoration helper processes owned by
# the current private Shell runtime (and SSD_FRAME_TEST_ID when set). Disabled
# or restarted helpers are not matched; the one-shot --x11-restore process has
# a different argument and is not included.
x11_helper_pids() {
    python3 - "$XDG_RUNTIME_DIR" "${SSD_FRAME_TEST_ID:-}" <<'PY'
import os
import sys

runtime, test_id = sys.argv[1:3]
runtime_env = f'XDG_RUNTIME_DIR={runtime}'.encode()
test_env = f'SSD_FRAME_TEST_ID={test_id}'.encode() if test_id else None
for pid in os.listdir('/proc'):
    if not pid.isdigit():
        continue
    try:
        entries = open(f'/proc/{pid}/environ', 'rb').read().split(b'\0')
        if runtime_env not in entries:
            continue
        if test_env and test_env not in entries:
            continue
        cmdline = open(f'/proc/{pid}/cmdline', 'rb').read().split(b'\0')
        if b'--x11-decorations' in cmdline:
            print(pid)
    except OSError:
        continue
PY
}

# x11_helper_pid
# Prints the first live X11 decoration helper pid for this Shell, if any.
x11_helper_pid() {
    x11_helper_pids | head -n 1
}

# proxy_pid [DISPLAY]
# Prints the pid of the ssd-decoration-proxy listening on DISPLAY inside the
# current private runtime directory, or nothing when it is not running.
proxy_pid() {
    local display=${1:-wayland-ssd}
    python3 - "$XDG_RUNTIME_DIR" "$PROBE" "$display" <<'PY'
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
