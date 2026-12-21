#!/bin/bash
# Content latency of the Shell frame path against native Wayland.
#
# Runs the raw presentation probe twice in a private headless Shell: once
# directly on the Shell's Wayland socket (native) and once through
# ssd-decoration-proxy (the Shell frame route). The client is the same, and
# the proxy does not render, so the delta is the route's overhead.
#
# The acceptance from docs/latency.md is p50 <= native + 1 ms and
# p95 <= native + 2 ms.
#
# Usage:
#   tests/latency-check.sh
#   SSD_FRAME_LATENCY_FRAMES=300 tests/latency-check.sh

set -u

# Exercise the debug log the readiness wait checks for.
export SSD_FRAME_DEBUG=${SSD_FRAME_DEBUG:-1}

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
RUN_SHELL=$ROOT/tests/run-test-shell.sh
BUILD_PROBE=$ROOT/tests/build-probe.sh
REPORT=$ROOT/tests/latency-report.py
PROXY=$ROOT/target/debug/ssd-decoration-proxy
PROBE=$ROOT/target/probe/client-probe
NAME=${SSD_FRAME_TEST_NAME:-ssd-shell-latency-$$}
N=${SSD_FRAME_LATENCY_FRAMES:-180}
STATE=${SSD_FRAME_TEST_STATE:-${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-$NAME}
STARTED=0

die() {
    echo "!! $*" >&2
    exit 2
}

stop_all() {
    if [ "$STARTED" = 1 ]; then
        "$RUN_SHELL" --name "$NAME" --stop >/dev/null 2>&1
        STARTED=0
    fi
}
trap stop_all EXIT INT TERM HUP

case "$STATE" in
    /*) ;;
    *) STATE=$PWD/$STATE ;;
esac
mkdir -p "$STATE" || die "cannot create $STATE"
LOG=$STATE/shell.log

"$BUILD_PROBE" >/dev/null || die "could not build the probe"
CARGO=${CARGO:-cargo}
"$CARGO" build -p ssd-decoration-proxy >/dev/null || die "could not build the proxy"

echo "== starting the private shell =="
SSD_FRAME_TEST_HOOK=1 \
SSD_FRAME_TEST_EXTRA_EXTENSION=window-tweaks@yilozt \
SSD_FRAME_TEST_EXTRA_EXTENSION_SRC=$ROOT/extension \
SSD_DECORATION_BIN=$PROXY \
    "$RUN_SHELL" --name "$NAME" --size 1280x800 >/dev/null ||
    die "shell start failed"
STARTED=1

for _ in $(seq 1 50); do
    grep -qF '[window-tweaks] enabled' "$LOG" && break
    sleep 0.1
done
grep -qF '[window-tweaks] enabled' "$LOG" || die "extension did not load"

# shellcheck disable=SC1090
. "$STATE/env.sh"

echo "== native Wayland =="
SSD_FRAME_PROBE_LOG="$STATE/native.jsonl" \
SSD_FRAME_PROBE_LATENCY="$N" \
    timeout 90 "$PROBE" >/dev/null 2>"$STATE/native.log" ||
    die "native run failed"

echo "== through the decoration proxy =="
PROXY_DISPLAY=${SSD_FRAME_SESSION_DISPLAY:-wayland-ssd}
SSD_FRAME_PROBE_LOG="$STATE/shell.jsonl" \
SSD_FRAME_PROBE_LATENCY="$N" \
WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    timeout 90 "$PROBE" >/dev/null 2>"$STATE/shell.log" ||
    die "proxy run failed"

"$REPORT" "$STATE/native.jsonl" "$STATE/shell.jsonl"
"$REPORT" --json "$STATE/native.jsonl" "$STATE/shell.jsonl" \
    > "$STATE/summary.json"

python3 - "$STATE/summary.json" <<'PY'
import json
import sys

summaries = json.load(open(sys.argv[1], encoding="utf-8"))
native = next(entry["client"] for entry in summaries
              if entry["path"].endswith("native.jsonl"))
shell = next(entry["client"] for entry in summaries
             if entry["path"].endswith("shell.jsonl"))
if not native["n"] or not shell["n"]:
    print("!! no latency samples")
    sys.exit(2)

ok = shell["p50"] <= native["p50"] + 1.0 and \
    shell["p95"] <= native["p95"] + 2.0
print()
print(f"native p50 {native['p50']:.2f} ms p95 {native['p95']:.2f} ms")
print(f"shell  p50 {shell['p50']:.2f} ms p95 {shell['p95']:.2f} ms")
print("PASS: shell frame is within native + 1/2 ms" if ok
      else "FAIL: shell frame exceeds the native + 1/2 ms budget")
sys.exit(0 if ok else 1)
PY
