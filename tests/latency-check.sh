#!/bin/bash
# Content latency of the Shell frame path against native Wayland.
#
# Runs the raw presentation probe in a private headless Shell: once directly
# on the Shell's Wayland socket (native) and once through ssd-decoration-proxy
# (the Shell frame route). The client is the same, and the proxy does not
# render, so the delta is the route's overhead. The same pair is measured with
# full-window damage and with a small partial damage region so the rounded
# content effect's damage path is exercised too.
#
# The acceptance from docs/latency.md is p50 <= native + 4 ms and
# p95 <= native + 2 ms for both the full-window and partial-damage routes.
# The p50 allowance covers the extra compositing/offscreen pass on slow
# shared runners (GNOME 46 CI measured ~2-3 ms even after the strip cache);
# the p95 tail stays tight as the regression gate.
#
# Usage:
#   tests/latency-check.sh
#   SSD_FRAME_LATENCY_FRAMES=300 tests/latency-check.sh
#
# Preconditions: wayland-scanner, libwayland-dev/libxkbcommon-dev,
# ssd-decoration-proxy or SSD_DECORATION_BIN, headless gnome-shell.
# Environment: SSD_FRAME_LATENCY_FRAMES (default 180),
#   SSD_FRAME_LATENCY_ATTEMPTS (default 3), SSD_FRAME_LATENCY_P50_BUDGET
#   (default 4.0 ms), SSD_FRAME_LATENCY_P95_BUDGET (default 2.0 ms),
#   SSD_FRAME_LATENCY_PARTIAL (default 1), SSD_FRAME_TEST_NAME,
#   SSD_FRAME_TEST_STATE, SSD_DECORATION_BIN, CARGO, CC, TMPDIR.
# Artifacts: $STATE/{shell.log,native*.jsonl,shell*.jsonl,summary.json}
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
P50_BUDGET=${SSD_FRAME_LATENCY_P50_BUDGET:-4.0}
P95_BUDGET=${SSD_FRAME_LATENCY_P95_BUDGET:-2.0}
PARTIAL=${SSD_FRAME_LATENCY_PARTIAL:-1}
is_number() {
    [[ $1 =~ ^[0-9]+([.][0-9]+)?$ ]]
}
case "$PARTIAL" in
    0|1) ;;
    *) die "SSD_FRAME_LATENCY_PARTIAL must be 0 or 1" ;;
esac
is_number "$P50_BUDGET" ||
    die "SSD_FRAME_LATENCY_P50_BUDGET must be a non-negative number"
is_number "$P95_BUDGET" ||
    die "SSD_FRAME_LATENCY_P95_BUDGET must be a non-negative number"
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

run_pair() {
    local label=$1 native_log=$2 shell_log=$3 partial=$4
    rm -f "$STATE/$native_log" "$STATE/$shell_log"
    local -a partial_env=()
    [ "$partial" = 1 ] && partial_env+=(SSD_FRAME_PROBE_PARTIAL_DAMAGE=1)
    echo "== native Wayland ($label) =="
    env "${partial_env[@]}" \
        SSD_FRAME_PROBE_LOG="$STATE/$native_log" \
        SSD_FRAME_PROBE_LATENCY="$N" \
        timeout 90 "$CLIENT_PROBE" >/dev/null 2>"$STATE/native-$label.log" ||
        die "native $label run failed"
    echo "== through the decoration proxy ($label) =="
    env "${partial_env[@]}" \
        WAYLAND_DISPLAY="$PROXY_DISPLAY" \
        SSD_FRAME_PROBE_LOG="$STATE/$shell_log" \
        SSD_FRAME_PROBE_LATENCY="$N" \
        timeout 90 "$CLIENT_PROBE" >/dev/null 2>"$STATE/shell-$label.log" ||
        die "proxy $label run failed"
}

measure_attempt() {
    # Each attempt is an independent sample set; the probe appends otherwise.
    run_pair full native.jsonl shell.jsonl 0
    if [ "$PARTIAL" = 1 ]; then
        run_pair partial native-partial.jsonl shell-partial.jsonl 1
    fi

    local -a report_files=(
        "$STATE/native.jsonl" "$STATE/shell.jsonl"
    )
    if [ "$PARTIAL" = 1 ]; then
        report_files+=(
            "$STATE/native-partial.jsonl" "$STATE/shell-partial.jsonl"
        )
    fi
    "$REPORT" "${report_files[@]}"
    "$REPORT" --json "${report_files[@]}" > "$STATE/summary.json"

    python3 - "$STATE/summary.json" "$P50_BUDGET" "$P95_BUDGET" "$PARTIAL" <<'PY'
import json
import sys

summaries = json.load(open(sys.argv[1], encoding="utf-8"))
p50_budget = float(sys.argv[2])
p95_budget = float(sys.argv[3])
partial = sys.argv[4] == "1"


def find_stats(suffix):
    entry = next((item for item in summaries
                  if item["path"].endswith(suffix)), None)
    return entry["client"] if entry else None


labels = [("full", "native.jsonl", "shell.jsonl")]
if partial:
    labels.append(("partial", "native-partial.jsonl",
                   "shell-partial.jsonl"))

ok = True
for label, native_name, shell_name in labels:
    native = find_stats(native_name)
    shell = find_stats(shell_name)
    if not native or not shell or not native["n"] or not shell["n"]:
        print(f"!! no latency samples ({label})")
        sys.exit(2)
    passed = (shell["p50"] <= native["p50"] + p50_budget and
              shell["p95"] <= native["p95"] + p95_budget)
    ok = ok and passed
    print()
    print(f"{label} native p50 {native['p50']:.2f} ms "
          f"p95 {native['p95']:.2f} ms")
    print(f"{label} shell  p50 {shell['p50']:.2f} ms "
          f"p95 {shell['p95']:.2f} ms")
    print(f"{label} {'PASS' if passed else 'FAIL'}: "
          f"budget p50 +{p50_budget:.2f} ms, p95 +{p95_budget:.2f} ms")
sys.exit(0 if ok else 1)
PY
}

# A shared CI runner can add one-off scheduler noise to a single 180-frame
# window. Re-measure up to three times, keeping the same budget for every
# attempt; a real regression fails all of them.
ATTEMPTS=${SSD_FRAME_LATENCY_ATTEMPTS:-3}
[[ "$ATTEMPTS" =~ ^[1-9][0-9]*$ ]] ||
    die "SSD_FRAME_LATENCY_ATTEMPTS must be a positive integer"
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
