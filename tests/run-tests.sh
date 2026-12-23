#!/bin/bash
# Unified entry point for the Window Tweaks test suite.
#
# Usage:
#   tests/run-tests.sh --fast [--verbose]
#   tests/run-tests.sh --integration [--include-perf]
#   tests/run-tests.sh --case NAME [--name SHELL_NAME] [--size WxH]
#   tests/run-tests.sh --list
#
# Layers:
#   fast        pure GJS logic tests, installer layout, bash -n, shellcheck and
#               Python bytecode compilation; no GNOME Shell or display needed.
#   integration headless Shell suites (smoke-*), latency and (with
#               --include-perf or RUN_PERF=1) performance checks.
#   case        one smoke-test scenario (see --list).
#
# Environment:
#   SHELLCHECK_EXCLUDES  extra space-separated codes to exclude (default none)
#   RUN_PERF=1           include perf-check.sh in --integration
#   VERBOSE=1            echo every command run by --fast/--integration

set -u

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
MODE=
VERBOSE=${VERBOSE:-0}
CASE=
SHELL_NAME=
SHELL_SIZE=
INCLUDE_PERF=${RUN_PERF:-0}

usage() {
    sed -n '/^# Usage:/,/^# Environment:/p' "$0" |
        sed '$d; s/^# \{0,1\}//'
}

die() {
    echo "!! $*" >&2
    exit 2
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --fast) MODE=fast; shift ;;
        --integration) MODE=integration; shift ;;
        --include-perf) INCLUDE_PERF=1; shift ;;
        --case)
            [ "$#" -ge 2 ] && [ -n "$2" ] || die "--case needs a value"
            MODE=case
            CASE=$2
            shift 2
            ;;
        --case=*)
            MODE=case
            CASE=${1#*=}
            shift
            ;;
        --name)
            [ "$#" -ge 2 ] && [ -n "$2" ] || die "--name needs a value"
            SHELL_NAME=$2
            shift 2
            ;;
        --name=*)
            SHELL_NAME=${1#*=}
            shift
            ;;
        --size)
            [ "$#" -ge 2 ] && [ -n "$2" ] || die "--size needs a value"
            SHELL_SIZE=$2
            shift 2
            ;;
        --size=*)
            SHELL_SIZE=${1#*=}
            shift
            ;;
        --list) MODE=list; shift ;;
        --verbose|-v) VERBOSE=1; shift ;;
        -h|--help) usage; exit 0 ;;
        *) die "unknown option: $1" ;;
    esac
done

[ -n "$MODE" ] || { usage >&2; exit 2; }

FAST_FAILURES=0

run_step() {
    local label=$1
    shift
    echo
    echo "== $label =="
    if [ "$VERBOSE" = 1 ]; then
        echo "   \$ $*"
    fi
    if "$@"; then
        echo "   PASS $label"
    else
        echo "   FAIL $label"
        FAST_FAILURES=$((FAST_FAILURES + 1))
    fi
}

run_gjs() {
    local script=$1
    echo "   \$ gjs -m $script"
    gjs -m "$script"
}

run_fast() {
    local script rc
    run_step "pure geometry tests" run_gjs "$HERE/test-geometry.gjs"
    run_step "pure feature contract tests" run_gjs "$HERE/test-contracts.gjs"
    run_step "pure state key tests" run_gjs "$HERE/test-state-key.gjs"
    run_step "pure mode tests" run_gjs "$HERE/test-modes.gjs"
    run_step "pure compatibility tests" run_gjs "$HERE/test-compat.gjs"
    run_step "compat dependency boundaries" "$HERE/check-boundaries.sh"
    run_step "colour derivation checks" run_gjs "$HERE/check-colors.gjs"
    run_step "paint clip checks" run_gjs "$HERE/check-paint-clip.gjs"
    run_step "installer layout checks" "$HERE/check-install.sh"

    echo
    echo "== bash -n =="
    local syntax_failed=0
    while IFS= read -r script; do
        if [ "$VERBOSE" = 1 ]; then
            echo "   \$ bash -n $script"
        fi
        if ! bash -n "$script"; then
            echo "   FAIL bash -n $script"
            syntax_failed=1
        fi
    done < <(find "$HERE" "$ROOT/scripts" \
        "$ROOT/.github/workflows/scripts" -name '*.sh' -type f | sort)
    if [ "$syntax_failed" = 0 ]; then
        echo "   PASS bash -n"
    else
        echo "   FAIL bash -n"
        FAST_FAILURES=$((FAST_FAILURES + 1))
    fi

    echo
    echo "== shellcheck =="
    if command -v shellcheck >/dev/null 2>&1; then
        local -a sc_args=(-x -S warning)
        local excludes=${SHELLCHECK_EXCLUDES:-}
        if [ -n "$excludes" ]; then
            # shellcheck disable=SC2206
            local -a extra=()
            for code in $excludes; do
                extra+=(-e "$code")
            done
            sc_args+=("${extra[@]}")
        fi
        local -a shell_files=()
        while IFS= read -r script; do
            shell_files+=("$script")
        done < <(find "$HERE" "$ROOT/scripts" \
            "$ROOT/.github/workflows/scripts" -name '*.sh' -type f | sort)
        if [ "$VERBOSE" = 1 ]; then
            echo "   \$ shellcheck ${sc_args[*]} ${#shell_files[@]} files"
        fi
        if shellcheck "${sc_args[@]}" "${shell_files[@]}"; then
            echo "   PASS shellcheck"
        else
            echo "   FAIL shellcheck"
            FAST_FAILURES=$((FAST_FAILURES + 1))
        fi
    else
        echo "   skip shellcheck (not installed)"
    fi

    echo
    echo "== python compileall =="
    if python3 -m compileall -q "$HERE" >/dev/null; then
        echo "   PASS python compileall"
    else
        echo "   FAIL python compileall"
        FAST_FAILURES=$((FAST_FAILURES + 1))
    fi

    echo
    if [ "$FAST_FAILURES" -gt 0 ]; then
        echo "== fast tests: $FAST_FAILURES failed =="
        return 1
    fi
    echo "== fast tests: all passed =="
    return 0
}

run_integration_suite() {
    local rc=0
    local script
    for script in \
        "$HERE/smoke-test.sh" \
        "$HERE/smoke-monitors.sh" \
        "$HERE/smoke-scale.sh" \
        "$HERE/smoke-hotplug.sh" \
        "$HERE/smoke-rtl.sh" \
        "$HERE/latency-check.sh"; do
        echo
        echo "== integration: $(basename "$script") =="
        if [ "$VERBOSE" = 1 ]; then
            echo "   \$ $script"
        fi
        if ! "$script"; then
            echo "   FAIL $(basename "$script")"
            rc=1
        fi
    done
    if [ "$INCLUDE_PERF" = 1 ]; then
        echo
        echo "== integration: perf-check.sh =="
        if ! "$HERE/perf-check.sh"; then
            echo "   FAIL perf-check.sh"
            rc=1
        fi
    fi
    return "$rc"
}

case "$MODE" in
    fast)
        run_fast
        ;;
    integration)
        run_integration_suite
        ;;
    case)
        args=(--case "$CASE")
        [ -n "$SHELL_NAME" ] && args+=(--name "$SHELL_NAME")
        [ -n "$SHELL_SIZE" ] && args+=(--size "$SHELL_SIZE")
        exec "$HERE/smoke-test.sh" "${args[@]}"
        ;;
    list)
        echo "Fast checks:"
        echo "  test-geometry.gjs"
        echo "  test-contracts.gjs"
        echo "  test-state-key.gjs"
        echo "  test-modes.gjs"
        echo "  test-compat.gjs"
        echo "  check-boundaries.sh"
        echo "  check-colors.gjs"
        echo "  check-paint-clip.gjs"
        echo "  check-install.sh"
        echo "  bash -n, shellcheck, python3 -m compileall"
        echo
        echo "Integration checks:"
        echo "  smoke-test.sh (all cases)"
        echo "  smoke-monitors.sh"
        echo "  smoke-scale.sh"
        echo "  smoke-hotplug.sh"
        echo "  smoke-rtl.sh"
        echo "  latency-check.sh"
        echo "  perf-check.sh (--include-perf or RUN_PERF=1)"
        echo
        echo "Smoke cases:"
        "$HERE/smoke-test.sh" --list
        ;;
esac
