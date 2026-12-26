#!/bin/bash
# A/B performance check for the window-tweaks extension.
#
# Builds two detached worktrees (base and head refs), then measures the same
# workloads against each extension:
#
#   * component microbenchmarks (libadwaita stylesheet cascade, JS only)
#   * private headless Shell with no windows (floor)
#   * private headless Shell with 4 SSD + 4 CSD managed windows in "always"
#     chrome mode, measured by main-thread CPU, process CPU, context switches
#     and RSS over a fixed idle window
#   * the same 8 windows in "capsule" mode (all frames poll the pointer)
#   * a continuously repainting, video-like SSD client (surface damage every
#     frame), measured by main-thread CPU, process CPU, GPU engine time, VRAM
#     and RSS
#
#   * real-pointer titlebar drag and overview transition frame intervals
#   * per-Shell GPU engine time, VRAM and GTT from DRM fdinfo
#   * fullscreen effect/frame state (scanout eligibility; KMS planes need a
#     real session)
#
# Nothing touches the real desktop. State and logs stay under $TMPDIR.
#
# Usage:
#   tests/perf-check.sh
#   tests/perf-check.sh --base ca0fbc3 --head HEAD
#   tests/perf-check.sh --seconds 15 --state /tmp/ssd-frame-perf-mine
#
# Preconditions: git history with both refs, gjs, python3, headless
# gnome-shell, GTK4/GJS runtime, dbus-run-session, gsettings, and cargo unless
# SSD_DECORATION_BIN points at an existing proxy binary.
# Environment:
#   SSD_FRAME_PERF_BASE, SSD_FRAME_PERF_HEAD, SSD_FRAME_PERF_SECONDS,
#   SSD_FRAME_PERF_EMPTY_SECONDS, SSD_FRAME_PERF_VIDEO_SECONDS,
#   SSD_FRAME_PERF_SSD_CLIENTS, SSD_FRAME_PERF_CSD_CLIENTS,
#   SSD_DECORATION_BIN, CARGO, TMPDIR.
# Artifacts: <state>/perf-results.json and per-scenario logs; temporary git
# worktrees are removed unless --keep is passed.
# Exit status: 0 checks within budget, 1 regression, 2 setup/bad usage.

set -u

# Exercise the debug logs the smoke/perf checks assert on.
export SSD_FRAME_DEBUG=${SSD_FRAME_DEBUG:-1}

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
RUN_SHELL=$ROOT/tests/run-test-shell.sh
CLIENT=${SSD_FRAME_TEST_CLIENT:-$ROOT/tests/clients/test-client.gjs}
PROXY=${SSD_DECORATION_BIN:-$ROOT/target/debug/ssd-decoration-proxy}
CARGO=${CARGO:-$HOME/.cargo/bin/cargo}
[ -x "$CARGO" ] || CARGO=cargo
BASE_REF=${SSD_FRAME_PERF_BASE:-ca0fbc3}
HEAD_REF=${SSD_FRAME_PERF_HEAD:-HEAD}
SECONDS_PER_SCENARIO=${SSD_FRAME_PERF_SECONDS:-12}
EMPTY_SECONDS=${SSD_FRAME_PERF_EMPTY_SECONDS:-6}
VIDEO_SECONDS=${SSD_FRAME_PERF_VIDEO_SECONDS:-8}
SSD_CLIENTS=${SSD_FRAME_PERF_SSD_CLIENTS:-4}
CSD_CLIENTS=${SSD_FRAME_PERF_CSD_CLIENTS:-4}
STATE=
KEEP=0
EXT_UUID=window-tweaks@yilozt

usage() {
    cat <<'EOF'
Run an A/B performance comparison of two extension revisions.

Usage:
  tests/perf-check.sh [options]

Options:
  --base REF        baseline git ref (default: ca0fbc3 or SSD_FRAME_PERF_BASE)
  --head REF        optimized git ref (default: HEAD or SSD_FRAME_PERF_HEAD)
  --seconds N       measurement window for always/capsule (default: 12)
  --empty-seconds N measurement window with no windows (default: 6)
  --video-seconds N measurement window for the video-damage client (default: 8)
  --state DIR       state directory (default: ${TMPDIR:-/tmp}/ssd-frame-perf-<uid>-<pid>)
  --keep            keep the temporary worktrees (state/logs are always kept)
  -h, --help        show this help
EOF
}

die() {
    echo "!! $*" >&2
    exit 2
}

while [ $# -gt 0 ]; do
    case "$1" in
        --base)
            [ "$#" -ge 2 ] || die "--base needs a value"
            BASE_REF=$2
            shift 2
            ;;
        --base=*)
            BASE_REF=${1#*=}
            shift
            ;;
        --head)
            [ "$#" -ge 2 ] || die "--head needs a value"
            HEAD_REF=$2
            shift 2
            ;;
        --head=*)
            HEAD_REF=${1#*=}
            shift
            ;;
        --seconds)
            [ "$#" -ge 2 ] || die "--seconds needs a value"
            SECONDS_PER_SCENARIO=$2
            shift 2
            ;;
        --seconds=*)
            SECONDS_PER_SCENARIO=${1#*=}
            shift
            ;;
        --empty-seconds)
            [ "$#" -ge 2 ] || die "--empty-seconds needs a value"
            EMPTY_SECONDS=$2
            shift 2
            ;;
        --empty-seconds=*)
            EMPTY_SECONDS=${1#*=}
            shift
            ;;
        --video-seconds)
            [ "$#" -ge 2 ] || die "--video-seconds needs a value"
            VIDEO_SECONDS=$2
            shift 2
            ;;
        --video-seconds=*)
            VIDEO_SECONDS=${1#*=}
            shift
            ;;
        --state)
            [ "$#" -ge 2 ] || die "--state needs a value"
            STATE=$2
            shift 2
            ;;
        --state=*)
            STATE=${1#*=}
            shift
            ;;
        --keep)
            KEEP=1
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            die "unknown option: $1"
            ;;
    esac
done

STATE=${STATE:-${TMPDIR:-/tmp}/ssd-frame-perf-$(id -u)-$$}
case "$STATE" in
    /*) ;;
    *) STATE=$PWD/$STATE ;;
esac
mkdir -p "$STATE" || die "cannot create $STATE"
STATE=$(cd "$STATE" && pwd)

BASE_WT=$STATE/base-worktree
HEAD_WT=$STATE/head-worktree

cleanup_worktrees() {
    if [ "$KEEP" = 1 ]; then
        return
    fi
    git -C "$ROOT" worktree remove --force "$BASE_WT" >/dev/null 2>&1 || true
    git -C "$ROOT" worktree remove --force "$HEAD_WT" >/dev/null 2>&1 || true
}
trap cleanup_worktrees EXIT INT TERM HUP

for tool in git gjs python3 gnome-shell dbus-run-session glib-compile-schemas \
    gsettings pgrep; do
    command -v "$tool" >/dev/null 2>&1 ||
        die "required tool not found: $tool"
done

echo "== prerequisites =="
if [ -n "${SSD_DECORATION_BIN:-}" ]; then
    [ -x "$PROXY" ] || die "SSD_DECORATION_BIN is not executable: $PROXY"
else
    "$CARGO" build -p ssd-decoration-proxy >/dev/null ||
        die "could not build ssd-decoration-proxy"
fi
if [ ! -x "$CLIENT" ]; then
    die "test client is not executable: $CLIENT"
fi

rm -rf "$BASE_WT" "$HEAD_WT"
git -C "$ROOT" worktree add --detach "$BASE_WT" "$BASE_REF" >/dev/null ||
    die "could not create base worktree at $BASE_REF"
git -C "$ROOT" worktree add --detach "$HEAD_WT" "$HEAD_REF" >/dev/null ||
    die "could not create head worktree at $HEAD_REF"
echo "   base: $BASE_REF ($(git -C "$BASE_WT" rev-parse --short HEAD))"
echo "   head: $HEAD_REF ($(git -C "$HEAD_WT" rev-parse --short HEAD))"
echo "   state: $STATE"

# One libadwaita sheet, read through the current probe, is shared by both
# component runs so only the cascade implementation differs.
gjs -m "$ROOT/extension/lib/probe/adw-probe.js" > "$STATE/libadwaita.css" ||
    die "could not read the libadwaita stylesheet"

# Run the pure component benchmark three times and keep the median per metric.
measure_components() {
    local label=$1 ext_dir=$2 out=$3
    local runs=() i
    for i in 1 2 3; do
        local run_file="$STATE/$label-components-$i.json"
        SSD_PERF_EXT_DIR="$ext_dir" SSD_PERF_ADW_CSS="$STATE/libadwaita.css" \
            gjs -m "$ROOT/tests/perf-components.gjs" > "$run_file" ||
            die "component benchmark failed for $label"
        runs+=("$run_file")
    done
    python3 - "$out" "${runs[@]}" <<'PY'
import json
import statistics
import sys

out = sys.argv[1]
rows = [json.load(open(path, encoding="utf-8")) for path in sys.argv[2:]]
merged = {}
for key in rows[0]:
    values = [row[key] for row in rows]
    if all(isinstance(value, (int, float)) for value in values):
        merged[key] = statistics.median(values)
    else:
        merged[key] = values[0]
with open(out, "w", encoding="utf-8") as handle:
    json.dump(merged, handle, indent=2, sort_keys=True)
PY
}

echo "== component benchmarks =="
measure_components base "$BASE_WT/extension" "$STATE/base-components.json"
measure_components head "$HEAD_WT/extension" "$STATE/head-components.json"

# Sample /proc CPU, context switches, RSS and DRM fdinfo GPU engine/VRAM
# before and after a fixed window. The Shell PID itself is the main thread;
# process CPU includes compositor helper threads.
sample_shell() {
    local scenario=$1 pid=$2 seconds=$3 out=$4 label=$5
    python3 "$ROOT/tests/perf-shell-probe.py" idle \
        "$pid" "$seconds" "$label" "$scenario" >> "$out"
}

run_action() {
    local action=$1 pid=$2 label=$3 out=$4
    python3 "$ROOT/tests/perf-shell-probe.py" "$action" \
        "$pid" "$label" >> "$out"
}

# Run one extension variant in an isolated subshell: start a private headless
# Shell, optionally open managed windows, measure scenarios, stop everything.
run_variant() {
    local label=$1 ext_src=$2 out_dir=$3
    local run_state=$STATE/shell-$label
    local name="ssd-perf-${label}-$$"
    local log=$run_state/shell.log
    local start_out=$STATE/start-$label.out
    local metrics=$out_dir/metrics.jsonl
    mkdir -p "$out_dir"
    rm -rf "$run_state" "$metrics"
    : > "$metrics"

    (
        set -u
        CLIENT_PIDS=()
        stop_variant() {
            local pid
            for pid in "${CLIENT_PIDS[@]:-}"; do
                [ -n "$pid" ] || continue
                kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
            done
            SSD_FRAME_TEST_STATE="$run_state" "$RUN_SHELL" \
                --name "$name" --stop >/dev/null 2>&1 || true
        }
        trap stop_variant EXIT INT TERM HUP

        SSD_FRAME_TEST_HOOK=1 \
        SSD_FRAME_TEST_EXTRA_EXTENSION=$EXT_UUID \
        SSD_FRAME_TEST_EXTRA_EXTENSION_SRC="$ext_src" \
        SSD_DECORATION_BIN="$PROXY" \
        SSD_FRAME_TEST_STATE="$run_state" \
            "$RUN_SHELL" --name "$name" --size 1280x800 \
            >"$start_out" 2>&1 || {
                echo "!! shell failed to start for $label" >&2
                tail -n 20 "$start_out" >&2 || true
                exit 1
            }

        for _ in $(seq 1 100); do
            grep -qF '[window-tweaks] enabled' "$log" && break
            sleep 0.1
        done
        if ! grep -qF '[window-tweaks] enabled' "$log"; then
            echo "!! extension did not load for $label" >&2
            tail -n 20 "$log" >&2 || true
            exit 1
        fi

        SHELL_PID=$(sed -n 's/.*shell pid: *\([0-9][0-9]*\).*/\1/p' \
            "$start_out" | tail -n 1)
        [ -n "${SHELL_PID:-}" ] || {
            echo "!! could not find Shell pid for $label" >&2
            exit 1
        }

        # Scenario 0: no decorated windows, measures the Shell + extension
        # floor without per-window work.
        sleep 2
        sample_shell empty "$SHELL_PID" "$EMPTY_SECONDS" "$metrics" "$label"

        # shellcheck disable=SC1090
        . "$run_state/env.sh"
        local i
        local proxy_display=${SSD_FRAME_SESSION_DISPLAY:-wayland-ssd}
        # Connect through the extension-managed proxy: on 46-48 the fallback
        # tag channel belongs to that proxy, while 49+ tags natively and the
        # channel carries client-PID metadata.
        for i in $(seq 1 "$SSD_CLIENTS"); do
            setsid env WAYLAND_DISPLAY="$proxy_display" \
                SSD_DECORATION_TEST_SINGLE=1 \
                SSD_DECORATION_TEST_STAY=1 \
                "$CLIENT" \
                >"$run_state/ssd-$i.log" 2>&1 &
            CLIENT_PIDS+=("$!")
        done
        for i in $(seq 1 "$CSD_CLIENTS"); do
            setsid env WAYLAND_DISPLAY="$proxy_display" \
                SSD_DECORATION_TEST_CSD_ONLY=1 \
                SSD_DECORATION_TEST_STAY=1 \
                "$CLIENT" \
                >"$run_state/csd-$i.log" 2>&1 &
            CLIENT_PIDS+=("$!")
        done

        for _ in $(seq 1 150); do
            local ssd_count csd_count
            ssd_count=$(grep -acF '[window-tweaks] decorate' "$log" || true)
            csd_count=$(grep -acF '[window-tweaks] csd round' "$log" || true)
            if [ "$ssd_count" -ge "$SSD_CLIENTS" ] &&
                [ "$csd_count" -ge "$CSD_CLIENTS" ]; then
                break
            fi
            sleep 0.1
        done
        sleep 3

        local ssd_count csd_count
        ssd_count=$(grep -acF '[window-tweaks] decorate' "$log" || true)
        csd_count=$(grep -acF '[window-tweaks] csd round' "$log" || true)
        if [ "$ssd_count" -lt "$SSD_CLIENTS" ] ||
            [ "$csd_count" -lt "$CSD_CLIENTS" ]; then
            echo "!! $label: expected $SSD_CLIENTS SSD + $CSD_CLIENTS CSD," \
                 "got $ssd_count SSD + $csd_count CSD" >&2
        fi

        sample_shell always "$SHELL_PID" "$SECONDS_PER_SCENARIO" "$metrics" "$label"
        run_action drag "$SHELL_PID" "$label" "$metrics"

        # Scenario: a video-like client damages its surface every frame while
        # colour sampling and rounded content painting run continuously.
        local schema_dir="$run_state/data/gnome-shell/extensions/$EXT_UUID/schemas"
        gsettings --schemadir "$schema_dir" set \
            org.gnome.shell.extensions.window-tweaks auto-colors true \
            >/dev/null 2>&1 || echo "!! could not enable colour sampling for $label" >&2
        sleep 2
        local video_before video_count
        video_before=$(grep -acF '[window-tweaks] decorate' "$log" || true)
        setsid env WAYLAND_DISPLAY="$proxy_display" \
            SSD_DECORATION_TEST_SINGLE=1 \
            SSD_DECORATION_TEST_STAY=1 \
            SSD_DECORATION_TEST_VIDEO=1 \
            "$CLIENT" >"$run_state/video.log" 2>&1 &
        local video_pid=$!
        CLIENT_PIDS+=("$video_pid")
        for _ in $(seq 1 150); do
            video_count=$(grep -acF '[window-tweaks] decorate' "$log" || true)
            [ "$video_count" -gt "$video_before" ] && break
            sleep 0.1
        done
        sleep 1
        video_count=$(grep -acF '[window-tweaks] decorate' "$log" || true)
        if [ "$video_count" -le "$video_before" ]; then
            echo "!! $label: video client did not decorate" >&2
        fi
        sample_shell video "$SHELL_PID" "$VIDEO_SECONDS" "$metrics" "$label"
        kill -- "-$video_pid" 2>/dev/null || kill "$video_pid" 2>/dev/null || true
        wait "$video_pid" 2>/dev/null || true
        local kept=() pid
        for pid in "${CLIENT_PIDS[@]:-}"; do
            [ -n "$pid" ] && [ "$pid" != "$video_pid" ] && kept+=("$pid")
        done
        CLIENT_PIDS=("${kept[@]:-}")
        gsettings --schemadir "$schema_dir" set \
            org.gnome.shell.extensions.window-tweaks auto-colors false \
            >/dev/null 2>&1 || echo "!! could not disable colour sampling for $label" >&2
        sleep 1

        gsettings --schemadir "$schema_dir" set \
            org.gnome.shell.extensions.window-tweaks chrome-mode capsule \
            >/dev/null 2>&1 || echo "!! could not switch to capsule mode for $label" >&2
        sleep 2
        sample_shell capsule "$SHELL_PID" "$SECONDS_PER_SCENARIO" "$metrics" "$label"

        # Overview transition frame times and buffer retention, then the
        # fullscreen effect/frame state used for scanout eligibility.
        run_action overview "$SHELL_PID" "$label" "$metrics"
        run_action fullscreen "$SHELL_PID" "$label" "$metrics"
    ) || {
        echo "!! variant $label failed" >&2
        return 1
    }
}

echo "== headless Shell idle workloads =="
echo "   base: $BASE_REF"
run_variant base "$BASE_WT/extension" "$STATE/base" || die "base run failed"
echo "   head: $HEAD_REF"
run_variant head "$HEAD_WT/extension" "$STATE/head" || die "head run failed"

python3 - "$STATE" <<'PY' | tee "$STATE/perf-summary.txt"
import json
import os
import sys

state = sys.argv[1]

def load_components(label):
    return json.load(open(os.path.join(state, f"{label}-components.json"),
                          encoding="utf-8"))

def load_metrics(label):
    rows = {}
    path = os.path.join(state, label, "metrics.jsonl")
    if not os.path.exists(path):
        return rows
    for line in open(path, encoding="utf-8"):
        line = line.strip()
        if not line:
            continue
        row = json.loads(line)
        rows[row["scenario"]] = row
    return rows

base_c = load_components("base")
head_c = load_components("head")
base_m = load_metrics("base")
head_m = load_metrics("head")

def change(before, after):
    if before in (None, 0):
        return "n/a"
    return f"{(after - before) / before * 100:+.1f}%"

print("\n== component: libadwaita cascade (median of 3 gjs runs) ==")
component_rows = [
    ("cold_light_compute_ms", "cold compute: light (ms)", "lower"),
    ("cold_light_startup_controls_ms", "startup controls touch (ms)", "lower"),
    ("cold_light_startup_total_ms", "cold light + startup controls (ms)", "lower"),
    ("cold_light_all_total_ms", "cold light + all 108 control states (ms)", "lower"),
    ("warm_light_compute_ms", "warm light compute (ms)", "lower"),
    ("warm_light_with_controls_ms", "warm light + all controls (ms)", "lower"),
    ("cold_dark_compute_ms", "cold dark compute (ms)", "lower"),
    ("warm_dark_compute_ms", "warm dark compute (ms)", "lower"),
]
for key, title, _ in component_rows:
    before = base_c.get(key)
    after = head_c.get(key)
    print(f"{title:44s} base={before:10.3f}  head={after:10.3f}  "
          f"delta={change(before, after)}")

print("\n== headless Shell: CPU / switches / GPU engine / VRAM ==")
print(f"{'scenario':10s} {'metric':36s} {'base':>10s} {'head':>10s} {'delta':>9s}")
scenarios = ("empty", "always", "capsule", "video", "drag", "overview",
             "fullscreen")
for scenario in scenarios:
    b = base_m.get(scenario)
    h = head_m.get(scenario)
    if not b or not h:
        print(f"{scenario:10s} missing measurement")
        continue
    metrics = [
        ("main_cpu_pct", "main thread CPU %", "pct"),
        ("process_cpu_pct", "process CPU %", "pct"),
        ("main_voluntary_ctxt_switches_per_s",
         "main voluntary ctxt switches/s", "num"),
        ("gpu_engine_gfx_pct", "GPU gfx engine time % of wall", "pct"),
        ("gpu_vram_mb", "GPU VRAM (MB)", "num"),
        ("gpu_gtt_mb", "GPU GTT (MB)", "num"),
        ("rss_kb", "Shell RSS (MB)", "kb"),
    ]
    for key, title, kind in metrics:
        if key not in b or key not in h:
            continue
        before = b.get(key)
        after = h.get(key)
        if kind == "kb":
            before = float(before) / 1024.0
            after = float(after) / 1024.0
            title = "Shell RSS (MB)"
        print(f"{scenario:10s} {title:36s} {before:10.2f} {after:10.2f} "
              f"{change(before, after):>9s}")

print("\n== drag / overview frame timing and buffer retention ==")
frame_rows = [
    ("drag", "frame", "drag frame"),
    ("overview", "overview_show", "overview show"),
    ("overview", "overview_hide", "overview hide"),
]
print(f"{'scenario':22s} {'metric':20s} {'base':>10s} {'head':>10s} {'delta':>9s}")
for scenario, prefix, title in frame_rows:
    b = base_m.get(scenario)
    h = head_m.get(scenario)
    if not b or not h:
        continue
    for suffix, label in (("frames", "frames"), ("fps", "fps"),
                          ("p50_ms", "p50 ms"), ("p95_ms", "p95 ms"),
                          ("p99_ms", "p99 ms"), ("max_ms", "max ms"),
                          ("over_20ms", ">20ms frames")):
        key = f"{prefix}_{suffix}"
        if key not in b or key not in h:
            continue
        before, after = b[key], h[key]
        print(f"{title:22s} {label:20s} {before:10.2f} {after:10.2f} "
              f"{(after - before):+9.2f}")

b = base_m.get("overview")
h = head_m.get("overview")
if b and h:
    for key, title in (
        ("gpu_vram_open_mb", "VRAM while overview open (MB)"),
        ("gpu_vram_hide_500ms_mb", "VRAM 0.5s after close (MB)"),
        ("gpu_vram_hide_2500ms_mb", "VRAM 2.5s after close (MB)"),
    ):
        if key in b and key in h:
            print(f"{'overview':22s} {title:20s} {b[key]:10.2f} "
                  f"{h[key]:10.2f} {change(b[key], h[key]):>9s}")

b = base_m.get("fullscreen")
h = head_m.get("fullscreen")
if b and h:
    print(f"{'fullscreen':22s} {'scanout eligible':20s} "
          f"{str(bool(b.get('scanout_eligible'))):>10s} "
          f"{str(bool(h.get('scanout_eligible'))):>10s}")
    print(f"{'fullscreen':22s} {'effect count':20s} "
          f"{b.get('fullscreen_effect_count'):>10} "
          f"{h.get('fullscreen_effect_count'):>10}")
    print(f"{'fullscreen':22s} {'frame visible':20s} "
          f"{str(bool(b.get('fullscreen_frame_visible'))):>10s} "
          f"{str(bool(h.get('fullscreen_frame_visible'))):>10s}")

summary = {
    "components": {"base": base_c, "head": head_c},
    "shell": {"base": base_m, "head": head_m},
}
with open(os.path.join(state, "perf-results.json"), "w", encoding="utf-8") as handle:
    json.dump(summary, handle, indent=2, sort_keys=True)
print(f"\nraw results: {os.path.join(state, 'perf-results.json')}")
PY
echo "state/logs: $STATE"
