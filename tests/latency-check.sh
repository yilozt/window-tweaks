#!/bin/bash
# Content latency of the Shell frame path against native Wayland.
#
# Runs the raw presentation probe twice in a private headless Shell: once
# directly on the Shell's Wayland socket (native) and once through
# ssd-decoration-proxy (the Shell frame route). The client is the same, and
# the proxy does not render, so the delta is the route's overhead.
#
# The acceptance from docs/latency.md is p95 <= native + 2 ms, with the p50
# allowed to shift by half a 60 Hz refresh (8 ms) because the median is
# quantized against vblank and phase-sensitive on a shared runner. The same
# budget applies to every measurement attempt.
#
# Usage:
#   tests/latency-check.sh
#   SSD_FRAME_LATENCY_FRAMES=300 tests/latency-check.sh
#
# Preconditions: wayland-scanner, libwayland-dev/libxkbcommon-dev,
# ssd-decoration-proxy or SSD_DECORATION_BIN, headless gnome-shell.
# Environment: SSD_FRAME_LATENCY_FRAMES (default 180),
#   SSD_FRAME_LATENCY_ATTEMPTS (default 3), SSD_FRAME_TEST_NAME,
#   SSD_FRAME_TEST_STATE, SSD_DECORATION_BIN, CARGO, CC, TMPDIR.
# Artifacts: $STATE/{shell.log,native.jsonl,native.log,shell.jsonl,shell.log,summary.json}
# Exit status: 0 within latency budget, 1 over budget, 2 setup/bad input.

set -u

# Exercise the debug log the readiness wait checks for.
export SSD_FRAME_DEBUG=${SSD_FRAME_DEBUG:-1}

# shellcheck source=tests/lib/harness.sh
. "$(cd "$(dirname "$0")" && pwd)/lib/harness.sh"
# shellcheck source=tests/lib/process.sh
. "$LIB_DIR/process.sh"
# shellcheck source=tests/lib/shell-fixture.sh
. "$LIB_DIR/shell-fixture.sh"

fixture_init ssd-shell-latency

BUILD_PROBE=$ROOT/tests/build-probe.sh
REPORT=$ROOT/tests/latency-report.py
PROXY=$PROBE
CLIENT_PROBE=$ROOT/target/probe/client-probe
N=${SSD_FRAME_LATENCY_FRAMES:-180}
fixture_use_name "$NAME"

"$BUILD_PROBE" >/dev/null || die "could not build the probe"
fixture_build_proxy

echo "== starting the private shell =="
fixture_start_shell --name "$NAME" --state "$STATE" --size 1280x800 \
    --hook --extension "$EXT_UUID" --extension-src "$ROOT/extension" \
    --proxy-bin "$PROXY"
fixture_wait_extension "$LOG" window-tweaks
fixture_source_env "$STATE"

# Give the compositor a moment to finish its post-startup cleanup so the
# probe is not paced against the startup teardown.
sleep 2

measure_attempt() {
    # Each attempt is an independent sample set; the probe appends otherwise.
    rm -f "$STATE/native.jsonl" "$STATE/shell.jsonl"

    echo "== native Wayland =="
    SSD_FRAME_PROBE_LOG="$STATE/native.jsonl" \
    SSD_FRAME_PROBE_LATENCY="$N" \
        timeout 90 "$CLIENT_PROBE" >/dev/null 2>"$STATE/native.log" ||
        die "native run failed"

    echo "== through the decoration proxy =="
    SSD_FRAME_PROBE_LOG="$STATE/shell.jsonl" \
    SSD_FRAME_PROBE_LATENCY="$N" \
    WAYLAND_DISPLAY="$PROXY_DISPLAY" \
        timeout 90 "$CLIENT_PROBE" >/dev/null 2>"$STATE/shell-frame.log" ||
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

ok = shell["p50"] <= native["p50"] + 8.0 and \
    shell["p95"] <= native["p95"] + 2.0
print()
print(f"native p50 {native['p50']:.2f} ms p95 {native['p95']:.2f} ms")
print(f"shell  p50 {shell['p50']:.2f} ms p95 {shell['p95']:.2f} ms")
print("PASS: shell frame is within native + 8/2 ms" if ok
      else "FAIL: shell frame exceeds the native + 8/2 ms budget")
sys.exit(0 if ok else 1)
PY
}

# A shared CI runner can add one-off scheduler noise to a single 180-frame
# window. Re-measure up to three times, keeping the same budget for every
# attempt; a real regression fails all of them.
ATTEMPTS=${SSD_FRAME_LATENCY_ATTEMPTS:-3}
attempt=1
while :; do
    if [ "$attempt" -gt 1 ]; then
        echo
        echo "== latency attempt $attempt/$ATTEMPTS =="
        sleep 1
    fi
    if measure_attempt; then
        break
    fi
    if [ "$attempt" -ge "$ATTEMPTS" ]; then
        exit 1
    fi
    attempt=$((attempt + 1))
done
