# shellcheck shell=bash
# Shared assertions, waits and result reporting for the shell test scripts.
#
# Contracts:
#   * Source this file before running any check.
#   * check LABEL OK [DETAIL] keeps the historical 1/0 assertion interface and
#     the exact "   ok   LABEL" / "   FAIL LABEL (DETAIL)" output format.
#   * check_eq LABEL ACTUAL EXPECTED [DETAIL] compares values and reports
#     expected / actual / detail on failure.
#   * wait_until TIMEOUT LABEL COMMAND... polls COMMAND until it succeeds or
#     TIMEOUT seconds pass; on timeout it reports the last captured output.
#   * finish_checks [STATE] prints the summary and returns non-zero on failure.
#
# Global state:
#   CHECKS, FAILURES, SKIPS counters; HERE/ROOT/LIB_DIR point at the test tree.

LIB_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
HERE=$(cd "$LIB_DIR/.." && pwd)
# shellcheck disable=SC2034  # exported for sourced test scripts
ROOT=$(cd "$HERE/.." && pwd)

CHECKS=${CHECKS:-0}
FAILURES=${FAILURES:-0}
SKIPS=${SKIPS:-0}

die() {
    echo "!! $*" >&2
    exit 2
}

require_tool() {
    local tool
    for tool in "$@"; do
        command -v "$tool" >/dev/null 2>&1 ||
            die "required tool not found: $tool"
    done
}

# check LABEL OK [DETAIL]
# check LABEL ACTUAL EXPECTED [DETAIL]
# The first form keeps the historical boolean interface and output format.
# With four arguments the second form compares ACTUAL with EXPECTED and
# reports expected / actual / detail on failure.
check() {
    local label=$1 ok detail
    if [ "$#" -ge 4 ]; then
        local actual=$2 expected=$3 extra=${4:-}
        detail="expected: ${expected:-<empty>}, actual: ${actual:-<empty>}"
        [ -n "$extra" ] && detail="$detail; detail: $extra"
        if [ "$actual" = "$expected" ]; then ok=1; else ok=0; fi
    else
        ok=$2
        detail=${3:-}
    fi
    CHECKS=$((CHECKS + 1))
    if [ "$ok" = 1 ]; then
        printf '   ok   %s\n' "$label"
    else
        FAILURES=$((FAILURES + 1))
        printf '   FAIL %s%s\n' "$label" "${detail:+ ($detail)}"
    fi
}

check_eq() {
    check "$1" "$2" "$3" "${4:-}"
}

skip() {
    local label=$1 detail=${2:-}
    CHECKS=$((CHECKS + 1))
    if [ "${STRICT:-0}" = 1 ]; then
        FAILURES=$((FAILURES + 1))
        printf '   FAIL %s%s\n' "$label" "${detail:+ ($detail)}"
        return
    fi
    SKIPS=$((SKIPS + 1))
    printf '   skip %s%s\n' "$label" "${detail:+ ($detail)}"
}

finish_checks() {
    local state=${1:-}
    echo
    echo "== $CHECKS checks, $FAILURES failed =="
    if [ "$SKIPS" -gt 0 ]; then
        echo "   skipped: $SKIPS"
    fi
    [ -n "$state" ] && echo "   state: $state"
    [ "$FAILURES" -eq 0 ]
}

shot_check() {
    # Dispatches to lib/check-shot.gjs:
    #   pixel/avoid PNG X Y R G B TOL     exact pixel matches / avoids
    #   same/different PNG X1 Y1 X2 Y2 TOL two pixels match / differ
    #   text PNG X Y W H BX BY TOL MIN   at least MIN pixels differ from (BX,BY)
    #   flat PNG X Y W H BX BY TOL MAX   at most MAX pixels differ from (BX,BY)
    # A screenshot can still be flushing on slower hosts right after
    # CaptureStage returns; check-shot exits 2 for a read error, so retry only
    # that transient case, never a colour mismatch (exit 1).
    local rc
    for _ in 1 2 3 4 5 6 7 8; do
        gjs -m "$LIB_DIR/check-shot.gjs" "$@" >/dev/null 2>&1
        rc=$?
        [ "$rc" -ne 2 ] && return "$rc"
        sleep 0.05
    done
    return 2
}

_now_ms() {
    date +%s%3N
}

_timeout_ms() {
    awk -v t="$1" 'BEGIN { printf "%d", t * 1000 }'
}

# wait_until TIMEOUT LABEL COMMAND...
# Polls COMMAND every WAIT_INTERVAL seconds (default 0.1). The last stdout/stderr
# from a failed attempt is printed when the deadline expires.
wait_until() {
    local timeout=$1 label=$2
    shift 2
    [ "$#" -gt 0 ] || die "wait_until needs a command"
    local deadline last='' output
    deadline=$(( $(_now_ms) + $(_timeout_ms "$timeout") ))
    while :; do
        if output=$("$@" 2>&1); then
            return 0
        fi
        last=${output:-$last}
        if [ "$(_now_ms)" -ge "$deadline" ]; then
            break
        fi
        sleep "${WAIT_INTERVAL:-0.1}"
    done
    echo "!! timed out after ${timeout}s: $label" >&2
    [ -n "$last" ] && printf '   last observed: %s\n' "$last" >&2
    return 1
}

_log_since_matches() {
    local log=$1 mark=$2 pattern=$3
    tail -n "+$((mark + 1))" "$log" 2>/dev/null | grep -qE -- "$pattern"
}

# wait_log_since LOG MARK PATTERN [TIMEOUT]
# Waits for PATTERN in lines appended after line MARK (0 = whole log). Reports
# the newest log line on timeout.
wait_log_since() {
    local log=$1 mark=$2 pattern=$3 timeout=${4:-5}
    if _log_since_matches "$log" "$mark" "$pattern"; then
        return 0
    fi
    if ! wait_until "$timeout" "log pattern '$pattern' in $log" \
        _log_since_matches "$log" "$mark" "$pattern"; then
        echo "   last log line: $(tail -n 1 "$log" 2>/dev/null)" >&2
        return 1
    fi
}

wait_log_contains() {
    local log=$1 pattern=$2 timeout=${3:-5}
    wait_log_since "$log" 0 "$pattern" "$timeout"
}
