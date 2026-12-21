# shellcheck shell=bash
# Query and control the private test shell's D-Bus hook.
#
# Requires HOOK, HOOK_PATH and LIB_DIR (set by the shell fixture/harness).
# All calls talk to the current private session bus; source env.sh first.
# The cast functions write to stdout and return non-zero if gdbus fails.

hook_get_info_raw() {
    gdbus call --session --dest org.gnome.Shell --object-path "$HOOK_PATH" \
        --method "$HOOK.GetInfo"
}

info() {
    hook_get_info_raw | python3 "$LIB_DIR/hook-query.py" info
}

# field EXPR - evaluate a Python expression over the decoded GetInfo JSON `d`.
# The expression is passed as argv to hook-query.py, never interpolated into
# a Python program string.
field() {
    hook_get_info_raw | python3 "$LIB_DIR/hook-query.py" field "$1"
}

getenv() {
    gdbus call --session --dest org.gnome.Shell --object-path "$HOOK_PATH" \
        --method "$HOOK.GetEnv" "$1" |
        python3 "$LIB_DIR/hook-query.py" getenv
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

# wait_field VAR TIMEOUT EXPR EXPECTED
# Polls field EXPR until it equals EXPECTED, storing the last observed value
# in the caller's VAR. Reports expected / actual on timeout.
wait_field() {
    local -n _wait_field_out=$1
    local timeout=$2 expr=$3 expected=$4
    local deadline value
    deadline=$(( $(_now_ms) + $(_timeout_ms "$timeout") ))
    value=
    while :; do
        value=$(field "$expr" 2>/dev/null || true)
        _wait_field_out=$value
        if [ "$value" = "$expected" ]; then
            return 0
        fi
        if [ "$(_now_ms)" -ge "$deadline" ]; then
            echo "!! timed out after ${timeout}s waiting for $expr" >&2
            echo "   expected: ${expected:-<empty>} actual: ${value:-<empty>}" >&2
            return 1
        fi
        sleep "${WAIT_INTERVAL:-0.1}"
    done
}

# wait_field_ge VAR TIMEOUT EXPR MIN
# Polls a numeric field until it is >= MIN, storing the last value in VAR.
wait_field_ge() {
    local -n _wait_ge_out=$1
    local timeout=$2 expr=$3 minimum=$4
    local deadline value
    deadline=$(( $(_now_ms) + $(_timeout_ms "$timeout") ))
    value=
    while :; do
        value=$(field "$expr" 2>/dev/null || true)
        _wait_ge_out=$value
        if [ -n "$value" ] && [ "$value" -ge "$minimum" ] 2>/dev/null; then
            return 0
        fi
        if [ "$(_now_ms)" -ge "$deadline" ]; then
            echo "!! timed out after ${timeout}s waiting for $expr >= $minimum" >&2
            echo "   actual: ${value:-<empty>}" >&2
            return 1
        fi
        sleep "${WAIT_INTERVAL:-0.1}"
    done
}

# wait_field_nonempty VAR TIMEOUT EXPR
# Polls a field until it produces a non-empty value, storing it in VAR.
wait_field_nonempty() {
    local -n _wait_nonempty_out=$1
    local timeout=$2 expr=$3
    local deadline value
    deadline=$(( $(_now_ms) + $(_timeout_ms "$timeout") ))
    value=
    while :; do
        value=$(field "$expr" 2>/dev/null || true)
        _wait_nonempty_out=$value
        if [ -n "$value" ]; then
            return 0
        fi
        if [ "$(_now_ms)" -ge "$deadline" ]; then
            echo "!! timed out after ${timeout}s waiting for non-empty $expr" >&2
            echo "   actual: ${value:-<empty>}" >&2
            return 1
        fi
        sleep "${WAIT_INTERVAL:-0.1}"
    done
}
