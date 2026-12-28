#!/bin/bash
# Shader-focused benchmark matrix for the window-tweaks extension.
#
# Runs a single fixed-size video-damaged SSD window in a private headless
# Shell and measures per-Shell GPU engine time, CPU and frame intervals for:
#   * the three corner shapes;
#   * 0/1/2/3/8 theme shadow layers;
#   * 1x/1.5x/2x monitor scales;
#   * straight edges vs large corners;
#   * the GPU-average titlebar fill path (sampled pattern);
#   * repeated full top-strip samples through the column summary shader.
# Environment metadata is written next to the raw results so a run can be
# reproduced on the same GPU/Shell/driver.
#
# Usage:
#   tests/perf-shader.sh
#   tests/perf-shader.sh --base 0a5507b
#   tests/perf-shader.sh --base 0a5507b --head HEAD --seconds 3
#
# Options:
#   --base REF       compare against a detached git worktree at REF
#   --head REF       use a detached git worktree at REF instead of the
#                    current working tree
#   --seconds N      video scenario measurement window (default 3)
#   --resamples N    column-shader resample calls (default 20)
#   --state DIR      state/results directory
#   --keep           keep temporary git worktrees
#
# Environment:
#   SSD_FRAME_SHADER_SECONDS, SSD_FRAME_SHADER_COLUMN_SECONDS,
#   SSD_FRAME_SHADER_RESAMPLES, SSD_FRAME_SHADER_WINDOW_WIDTH,
#   SSD_FRAME_SHADER_WINDOW_HEIGHT,
#   SSD_FRAME_SHADER_SHELL_SIZE, SSD_DECORATION_BIN, CARGO, TMPDIR.
# Results: <state>/perf-shader-results.json, <state>/environment.json and
#   <state>/{base,head}/metrics.jsonl; worktrees are removed unless --keep.
# Exit status: 0 successful run, 1 variant failure, 2 setup/bad usage.

set -u

export SSD_FRAME_DEBUG=${SSD_FRAME_DEBUG:-1}

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
RUN_SHELL=$ROOT/tests/run-test-shell.sh
CLIENT=${SSD_FRAME_TEST_CLIENT:-$ROOT/tests/clients/test-client.gjs}
PROXY=${SSD_DECORATION_BIN:-$ROOT/target/debug/ssd-decoration-proxy}
CARGO=${CARGO:-$HOME/.cargo/bin/cargo}
[ -x "$CARGO" ] || CARGO=cargo
SET_SCALE=$ROOT/tests/lib/set-monitor-scale.gjs

EXT_UUID=window-tweaks@yilozt
SCHEMA=org.gnome.shell.extensions.window-tweaks
HOOK=org.gnome.Shell.Extensions.SsdFrame.Test
HOOK_PATH=/org/gnome/Shell/Extensions/SsdFrame/Test

BASE_REF=
HEAD_REF=
SECONDS_PER_SCENARIO=${SSD_FRAME_SHADER_SECONDS:-3}
COLUMN_SECONDS=${SSD_FRAME_SHADER_COLUMN_SECONDS:-$SECONDS_PER_SCENARIO}
RESAMPLES=${SSD_FRAME_SHADER_RESAMPLES:-20}
WINDOW_WIDTH=${SSD_FRAME_SHADER_WINDOW_WIDTH:-640}
WINDOW_HEIGHT=${SSD_FRAME_SHADER_WINDOW_HEIGHT:-360}
SHELL_SIZE=${SSD_FRAME_SHADER_SHELL_SIZE:-1920x1080}
STATE=
KEEP=0

# shellcheck source=tests/lib/harness.sh
. "$HERE/lib/harness.sh"
# shellcheck source=tests/lib/hook.sh
. "$HERE/lib/hook.sh"
# shellcheck source=tests/lib/process.sh
. "$HERE/lib/process.sh"

usage() {
    sed -n '/^# Usage:/,/^# Exit status:/p' "$0" |
        sed '$d; s/^# \{0,1\}//'
}

die() {
    echo "!! $*" >&2
    exit 2
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --base)
            [ "$#" -ge 2 ] || die "--base needs a ref"
            BASE_REF=$2
            shift 2
            ;;
        --base=*)
            BASE_REF=${1#*=}
            shift
            ;;
        --head)
            [ "$#" -ge 2 ] || die "--head needs a ref"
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
        --resamples)
            [ "$#" -ge 2 ] || die "--resamples needs a value"
            RESAMPLES=$2
            shift 2
            ;;
        --resamples=*)
            RESAMPLES=${1#*=}
            shift
            ;;
        --state)
            [ "$#" -ge 2 ] || die "--state needs a directory"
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

case "$SECONDS_PER_SCENARIO" in
    ''|*[!0-9.]*) die "--seconds must be a number" ;;
esac
case "$RESAMPLES" in
    ''|*[!0-9]*) die "--resamples must be an integer" ;;
esac
[ "${RESAMPLES:-0}" -gt 0 ] || die "--resamples must be positive"
case "$SHELL_SIZE" in
    [0-9]*x[0-9]*) ;;
    *) die "SSD_FRAME_SHADER_SHELL_SIZE must look like 1920x1080" ;;
esac

STATE=${STATE:-${TMPDIR:-/tmp}/ssd-frame-shader-perf-$(id -u)-$$}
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
    [ -n "$BASE_REF" ] &&
        git -C "$ROOT" worktree remove --force "$BASE_WT" >/dev/null 2>&1
    [ -n "$HEAD_REF" ] &&
        git -C "$ROOT" worktree remove --force "$HEAD_WT" >/dev/null 2>&1
}
trap cleanup_worktrees EXIT INT TERM HUP

for tool in git gjs python3 gnome-shell dbus-run-session glib-compile-schemas \
    gsettings pgrep; do
    command -v "$tool" >/dev/null 2>&1 ||
        die "required tool not found: $tool"
done
if [ -n "${SSD_DECORATION_BIN:-}" ]; then
    [ -x "$PROXY" ] || die "SSD_DECORATION_BIN is not executable: $PROXY"
elif [ ! -x "$PROXY" ]; then
    "$CARGO" build -p ssd-decoration-proxy >/dev/null ||
        die "could not build ssd-decoration-proxy"
fi
[ -x "$CLIENT" ] || die "test client is not executable: $CLIENT"

if [ -n "$BASE_REF" ]; then
    rm -rf "$BASE_WT"
    git -C "$ROOT" worktree add --detach "$BASE_WT" "$BASE_REF" >/dev/null ||
        die "could not create base worktree at $BASE_REF"
    BASE_SRC=$BASE_WT/extension
    BASE_LABEL="$BASE_REF ($(git -C "$BASE_WT" rev-parse --short HEAD))"
else
    BASE_SRC=
    BASE_LABEL=
fi
if [ -n "$HEAD_REF" ]; then
    rm -rf "$HEAD_WT"
    git -C "$ROOT" worktree add --detach "$HEAD_WT" "$HEAD_REF" >/dev/null ||
        die "could not create head worktree at $HEAD_REF"
    HEAD_SRC=$HEAD_WT/extension
    HEAD_LABEL="$HEAD_REF ($(git -C "$HEAD_WT" rev-parse --short HEAD))"
else
    HEAD_SRC=$ROOT/extension
    HEAD_LABEL=working-tree
fi

record_environment() {
    local out=$1
    python3 - "$out" <<'PY'
import glob
import json
import os
import platform
import subprocess
import sys

def command(*args):
    try:
        result = subprocess.run(args, text=True, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, timeout=5)
        if result.returncode == 0:
            return result.stdout.strip().splitlines()[0]
    except Exception:
        pass
    return None

def os_pretty_name():
    try:
        for line in open('/etc/os-release', encoding='utf-8'):
            if line.startswith('PRETTY_NAME='):
                return line.split('=', 1)[1].strip().strip('"')
    except OSError:
        pass
    return platform.platform()

def cpu_model():
    try:
        for line in open('/proc/cpuinfo', encoding='utf-8'):
            if line.startswith('model name'):
                return line.split(':', 1)[1].strip()
    except OSError:
        pass
    return platform.processor() or platform.machine()

def gpu_info():
    info = {}
    for path in sorted(glob.glob('/sys/class/drm/card*/device/uevent')):
        try:
            for line in open(path, encoding='utf-8'):
                if '=' not in line:
                    continue
                key, value = line.strip().split('=', 1)
                if key in ('DRIVER', 'PCI_ID', 'PCI_SUBSYS_ID') and key not in info:
                    info[key] = value
        except OSError:
            pass
        if info:
            break
    try:
        out = subprocess.check_output(['lspci', '-nn'], text=True,
            stderr=subprocess.DEVNULL, timeout=5)
        matches = [line.strip() for line in out.splitlines()
            if any(tag in line for tag in ('VGA', '3D', 'Display'))]
        if matches:
            info['lspci'] = matches[0]
    except Exception:
        pass
    return info

data = {
    'os': os_pretty_name(),
    'kernel': platform.release(),
    'arch': platform.machine(),
    'cpu': cpu_model(),
    'logical_cpus': os.cpu_count(),
    'gnome_shell': command('gnome-shell', '--version'),
    'mutter': command('mutter', '--version'),
    'gjs': command('gjs', '--version'),
    'gpu': gpu_info(),
    'glx_renderer': None,
    'mesa': None,
}
glx = None
try:
    glx = subprocess.check_output(['glxinfo', '-B'], text=True,
        stderr=subprocess.DEVNULL, timeout=10)
except Exception:
    pass
if glx:
    for line in glx.splitlines():
        if 'OpenGL renderer string:' in line:
            data['glx_renderer'] = line.split(':', 1)[1].strip()
        elif 'OpenGL version string:' in line:
            data['glx_version'] = line.split(':', 1)[1].strip()
            if 'Mesa' in data['glx_version']:
                data['mesa'] = data['glx_version'].split('Mesa', 1)[1].strip()
for package in ('libgl1-mesa-dri', 'mesa'):
    if data.get('mesa'):
        break
    version = command('dpkg-query', '-W', '-f=${Version}', package)
    if version:
        data['mesa'] = version
        break
with open(sys.argv[1], 'w', encoding='utf-8') as handle:
    json.dump(data, handle, indent=2, sort_keys=True)
print(json.dumps(data, indent=2, sort_keys=True))
PY
}

write_theme() {
    local state=$1 layers=$2
    local dir=$state/config/gtk-4.0
    mkdir -p "$dir" || die "cannot create $dir"
    local shadow='0 0 0 0 rgba(0, 0, 0, 0)'
    if [ "$layers" -gt 0 ]; then
        local i layer
        shadow=
        for ((i = 0; i < layers; i++)); do
            layer="0 $((i % 3))px $((i + 1))px $((i % 2))px rgba(0, 0, 0, 0.05)"
            [ -n "$shadow" ] && shadow+=", "
            shadow+=$layer
        done
    fi
    local tmp=$dir/gtk.css.tmp
    cat > "$tmp" <<CSS
@define-color window_bg_color #1b1b1b;
@define-color window_fg_color #ffffff;
@define-color headerbar_bg_color #7a1f1f;
@define-color headerbar_fg_color #ffffff;
window.csd { border-radius: 20px; box-shadow: ${shadow}; }
window.csd:backdrop { box-shadow: ${shadow}; }
CSS
    mv "$tmp" "$dir/gtk.css"
}

echo "== environment =="
record_environment "$STATE/environment.json"
echo "   head: $HEAD_LABEL"
[ -n "$BASE_LABEL" ] && echo "   base: $BASE_LABEL"
echo "   state: $STATE"

run_variant() {
    local label=$1 ext_src=$2 out=$3
    local run_state=$STATE/shell-$label
    local name="ssd-shader-${label}-$$"
    local log=$run_state/shell.log
    local start_out=$STATE/start-$label.out
    local schema_dir=$run_state/data/gnome-shell/extensions/$EXT_UUID/schemas
    local -a GSETTINGS=(gsettings --schemadir "$schema_dir")
    local STOPPED=0
    local SHELL_PID=
    local CLIENT_PID=

    mkdir -p "$out"
    rm -rf "$run_state" "$out/metrics.jsonl"
    : > "$out/metrics.jsonl"
    write_theme "$run_state" 2

    stop_variant() {
        if [ "$STOPPED" = 1 ]; then
            return
        fi
        STOPPED=1
        cleanup_spawned
        SSD_FRAME_TEST_STATE="$run_state" "$RUN_SHELL" \
            --name "$name" --stop >/dev/null 2>&1 || true
    }

    (
        trap stop_variant EXIT INT TERM HUP
        SSD_FRAME_TEST_HOOK=1 \
        SSD_FRAME_TEST_EXTRA_EXTENSION=$EXT_UUID \
        SSD_FRAME_TEST_EXTRA_EXTENSION_SRC="$ext_src" \
        SSD_DECORATION_BIN="$PROXY" \
        SSD_FRAME_TEST_STATE="$run_state" \
            "$RUN_SHELL" --name "$name" --size "$SHELL_SIZE" \
            --fractional-scaling >"$start_out" 2>&1 || {
            tail -n 20 "$start_out" >&2 || true
            exit 1
        }

        SHELL_PID=$(sed -n 's/.*shell pid: *\([0-9][0-9]*\).*/\1/p' \
            "$start_out" | tail -n 1)
        [ -n "${SHELL_PID:-}" ] || {
            echo "!! could not find Shell pid for $label" >&2
            exit 1
        }
        for _ in $(seq 1 100); do
            grep -qF '[window-tweaks] enabled' "$log" && break
            sleep 0.1
        done
        if ! grep -qF '[window-tweaks] enabled' "$log"; then
            tail -n 20 "$log" >&2 || true
            exit 1
        fi

        # shellcheck disable=SC1090,SC1091
        . "$run_state/env.sh"
        LOCAL_DISPLAY=${SSD_FRAME_SESSION_DISPLAY:-wayland-ssd}
        # The first absolute motion on a fresh virtual pointer can drop one
        # axis (Mutter 51); spend it before any hover-driven scenario.
        call "$HOOK.Warmup" || true

        spawn_video() {
            local client_log=$1
            shift
            spawn_group env WAYLAND_DISPLAY="$LOCAL_DISPLAY" \
                SSD_DECORATION_TEST_SINGLE=1 \
                SSD_DECORATION_TEST_STAY=1 \
                SSD_DECORATION_TEST_VIDEO=1 \
                SSD_DECORATION_TEST_WIDTH="$WINDOW_WIDTH" \
                SSD_DECORATION_TEST_HEIGHT="$WINDOW_HEIGHT" \
                "$@" "$CLIENT" >"$client_log" 2>&1
            CLIENT_PID=$SPAWNED_PID
        }

        wait_for_client() {
            local mark=$1
            wait_log_since "$log" "$mark" '\[window-tweaks\] decorate' 8 ||
                true
            wait_field RESULT 6 'len(d["windows"])' 1 || true
            call "$HOOK.WindowMove" probe-default 80 60
            call "$HOOK.Focus" probe-default
            sleep 1.2
        }

        measure_video() {
            python3 "$ROOT/tests/perf-shell-probe.py" video \
                "$SHELL_PID" "$SECONDS_PER_SCENARIO" "$label" "$1" \
                >> "$out/metrics.jsonl"
        }

        set_style() {
            local style=$1
            "${GSETTINGS[@]}" set "$SCHEMA" corner-shape "$style"
            wait_field RESULT 6 \
                'next((f.get("chrome") or {}).get("corner_style") for f in d.get("frames", []) if f.get("title") == "probe-default")' \
                "$style" || return 1
            sleep 0.4
        }

        set_shadow_layers() {
            local layers=$1
            write_theme "$run_state" "$layers"
            wait_field RESULT 6 \
                'next(f.get("shadow_layers", -1) for f in d.get("frames", []) if f.get("title") == "probe-default")' \
                "$layers" || return 1
            sleep 0.4
        }

        set_radius() {
            local radius=$1
            "${GSETTINGS[@]}" set "$SCHEMA" corner-radius "$radius"
            wait_field RESULT 6 \
                "next(('yes' if [round(float(x)) for x in w.get('content_radii', [])] == [$radius, $radius, $radius, $radius] else 'no') for w in d.get('windows', []) if w.get('title') == 'probe-default')" \
                yes || return 1
            sleep 0.4
        }

        set_scale() {
            local scale=$1 applied expected
            applied=$(gjs -m "$SET_SCALE" "$scale" 2>/dev/null | tail -n 1)
            [ -n "$applied" ] || return 1
            expected=$(awk -v w="$STAGE_WIDTH" -v s="$applied" \
                'BEGIN { printf "%d", int(w / s + 0.5) }')
            wait_field RESULT 8 'd["monitors"][0]["width"]' \
                "$expected" || true
            call "$HOOK.WindowMove" probe-default 80 60
            call "$HOOK.Focus" probe-default
            sleep 0.8
        }

        "${GSETTINGS[@]}" set "$SCHEMA" chrome-mode always
        "${GSETTINGS[@]}" set "$SCHEMA" auto-colors false
        "${GSETTINGS[@]}" set "$SCHEMA" corner-shape round
        "${GSETTINGS[@]}" set "$SCHEMA" corner-radius 20
        sleep 0.5
        STAGE_WIDTH=$(field 'd["monitors"][0]["width"]')

        MARK=$(wc -l < "$log")
        spawn_video "$run_state/video.log"
        wait_for_client "$MARK"

        echo "   [$label] baseline"
        measure_video baseline

        for style in squircle continuous; do
            echo "   [$label] style $style"
            set_style "$style" || exit 1
            measure_video "style-$style"
        done
        set_style round || exit 1

        for layers in 0 1 2 3 8; do
            echo "   [$label] shadow layers $layers"
            set_shadow_layers "$layers" || exit 1
            measure_video "shadow-$layers"
        done
        set_shadow_layers 2 || exit 1

        for scale in 1.5 2; do
            echo "   [$label] scale $scale"
            set_scale "$scale" || exit 1
            measure_video "scale-$scale"
        done
        set_scale 1 || exit 1

        echo "   [$label] straight edges (radius 0)"
        set_radius 0 || exit 1
        measure_video straight-edges
        echo "   [$label] large corners (radius 26)"
        set_radius 26 || exit 1
        measure_video large-corners
        set_radius 20 || exit 1

        echo "   [$label] capsule open"
        "${GSETTINGS[@]}" set "$SCHEMA" chrome-mode capsule
        sleep 0.5
        call "$HOOK.WindowMove" probe-default 80 60
        call "$HOOK.Focus" probe-default
        sleep 0.5
        CAPSULE_RECT=$(field 'next("%d %d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"], w["frame_rect"]["width"]) for w in d["windows"] if w.get("title") == "probe-default")')
        read -r CAPSULE_X CAPSULE_Y CAPSULE_W <<<"$CAPSULE_RECT"
        CAPSULE_MARK=$(wc -l < "$log")
        CAPSULE_OPEN=0
        for OFFSET in 2 1 3 4 5 6 8 10 12 16 20 24 28 32; do
            call "$HOOK.PointerMove" "$((CAPSULE_X + CAPSULE_W / 2))" \
                "$((CAPSULE_Y + OFFSET))"
            sleep 0.2
            if tail -n +$((CAPSULE_MARK + 1)) "$log" |
                grep -q 'capsule .* open'; then
                CAPSULE_OPEN=1
                break
            fi
        done
        if [ "$CAPSULE_OPEN" != 1 ]; then
            echo "!! [$label] capsule did not open (rect=$CAPSULE_RECT)" >&2
            exit 1
        fi
        CAPSULE_PILL=$(field 'next(("%d %d" % (f["controls_pill"]["x"] + f["controls_pill"]["width"] // 2, f["controls_pill"]["y"] + f["controls_pill"]["height"] // 2) for f in d["frames"] if f.get("title") == "probe-default" and f.get("controls_pill") and f["controls_pill"]["visible"] and f["controls_pill"]["x"] is not None), "")') || true
        read -r CAPSULE_PILL_X CAPSULE_PILL_Y <<<"$CAPSULE_PILL"
        [ -n "${CAPSULE_PILL_X:-}" ] &&
            call "$HOOK.PointerMove" "$CAPSULE_PILL_X" "$CAPSULE_PILL_Y"
        sleep 0.4
        measure_video capsule-open
        call "$HOOK.PointerMove" 4 700
        sleep 0.4
        "${GSETTINGS[@]}" set "$SCHEMA" chrome-mode always
        sleep 0.7
        call "$HOOK.WindowMove" probe-default 80 60
        call "$HOOK.Focus" probe-default
        sleep 0.4

        echo "   [$label] sampled pattern titlebar"
        "${GSETTINGS[@]}" set "$SCHEMA" auto-colors true
        wait_field RESULT 12 \
            'next(("yes" if f.get("titlebar_surface", {}).get("sampled_fill", 0) == 2 and f.get("gpu_sample", {}).get("valid") else "no") for f in d.get("frames", []) if f.get("title") == "probe-default")' \
            yes || echo "!! [$label] sampled fill mode 2 was not reached"
        sleep 0.8
        measure_video sampled-pattern
        set_scale 2 || exit 1
        wait_field RESULT 12 \
            'next(("yes" if f.get("titlebar_surface", {}).get("sampled_fill", 0) == 2 and f.get("gpu_sample", {}).get("valid") else "no") for f in d.get("frames", []) if f.get("title") == "probe-default")' \
            yes || echo "!! [$label] sampled fill mode 2 at 2x was not reached"
        sleep 0.6
        measure_video sampled-pattern-2x
        "${GSETTINGS[@]}" set "$SCHEMA" auto-colors false
        set_scale 1 || exit 1
        sleep 0.6

        stop_spawned "$CLIENT_PID"
        CLIENT_PID=
        wait_field RESULT 6 'len(d["windows"])' 0 || true

        echo "   [$label] column summary full samples"
        MARK=$(wc -l < "$log")
        spawn_group env WAYLAND_DISPLAY="$LOCAL_DISPLAY" \
            SSD_DECORATION_TEST_SINGLE=1 \
            SSD_DECORATION_TEST_STAY=1 \
            SSD_DECORATION_TEST_PHOTO=1 \
            SSD_DECORATION_TEST_WIDTH="$WINDOW_WIDTH" \
            SSD_DECORATION_TEST_HEIGHT="$WINDOW_HEIGHT" \
            "$CLIENT" >"$run_state/photo.log" 2>&1
        CLIENT_PID=$SPAWNED_PID
        wait_for_client "$MARK"
        "${GSETTINGS[@]}" set "$SCHEMA" auto-colors true
        sleep 1.0
        python3 "$ROOT/tests/perf-shell-probe.py" column \
            "$SHELL_PID" "$COLUMN_SECONDS" "$label" column \
            "$schema_dir" "$RESAMPLES" >> "$out/metrics.jsonl"
        "${GSETTINGS[@]}" set "$SCHEMA" auto-colors false
        sleep 0.3
        stop_spawned "$CLIENT_PID"
        CLIENT_PID=
        wait_field RESULT 6 'len(d["windows"])' 0 || true
    ) || {
        echo "!! variant $label failed" >&2
        ( stop_variant )
        return 1
    }
    stop_variant
}

echo
echo "== headless Shell shader matrix =="
if [ -n "$BASE_LABEL" ]; then
    echo "   running base: $BASE_LABEL"
    run_variant base "$BASE_SRC" "$STATE/base" || exit 1
fi
echo "   running head: $HEAD_LABEL"
run_variant head "$HEAD_SRC" "$STATE/head" || exit 1

python3 - "$STATE" "$BASE_LABEL" "$HEAD_LABEL" <<'PY' | tee "$STATE/perf-shader-summary.txt"
import json
import os
import sys

state, base_label, head_label = sys.argv[1:4]

def load(label):
    rows = {}
    path = os.path.join(state, label, "metrics.jsonl")
    if not os.path.exists(path):
        return rows
    for line in open(path, encoding="utf-8"):
        line = line.strip()
        if line:
            row = json.loads(line)
            rows[row["scenario"]] = row
    return rows

base = load("base")
head = load("head")
scenarios = base if base else head
order = list(head.keys())
if base:
    order = [name for name in order if name in base]

def value(row, key):
    return row.get(key) if row else None

def change(before, after):
    if before in (None, 0) or after is None:
        return "n/a"
    return f"{(after - before) / before * 100:+.1f}%"

print("\n== environment ==")
env_path = os.path.join(state, "environment.json")
if os.path.exists(env_path):
    env = json.load(open(env_path, encoding="utf-8"))
    print(f"os: {env.get('os')}  kernel: {env.get('kernel')}")
    print(f"shell: {env.get('gnome_shell')}  gjs: {env.get('gjs')}")
    print(f"cpu: {env.get('cpu')}  gpus: {env.get('logical_cpus')}")
    print(f"gpu: {env.get('gpu')}")
    if env.get("glx_renderer"):
        print(f"glx: {env.get('glx_renderer')}  "
              f"mesa: {env.get('mesa')}")

if base:
    print(f"\nbase: {base_label}   head: {head_label}")
    print(f"{'scenario':18s} {'gpu gfx %':>10s} {'main CPU %':>10s} "
          f"{'fps':>8s} {'p95 ms':>8s} {'VRAM MB':>9s} {'delta gpu':>10s}")
    for name in order:
        b = base.get(name, {})
        h = head.get(name, {})
        print(f"{name:18s} {value(h, 'gpu_engine_gfx_pct') or 0:10.3f} "
              f"{value(h, 'main_cpu_pct') or 0:10.2f} "
              f"{value(h, 'frame_fps') or 0:8.2f} "
              f"{value(h, 'frame_p95_ms') or 0:8.2f} "
              f"{value(h, 'gpu_vram_mb') or 0:9.2f} "
              f"{change(value(b, 'gpu_engine_gfx_pct'), value(h, 'gpu_engine_gfx_pct')):>10s}")
        if name == "column":
            print(f"  column gpu ms/sample: base="
                  f"{value(b, 'gpu_gfx_ms_per_sample')} head="
                  f"{value(h, 'gpu_gfx_ms_per_sample')} samples="
                  f"{value(h, 'samples')}")
else:
    print(f"\nhead: {head_label}")
    print(f"{'scenario':18s} {'gpu gfx %':>10s} {'main CPU %':>10s} "
          f"{'fps':>8s} {'p95 ms':>8s} {'VRAM MB':>9s}")
    for name in order:
        h = head.get(name, {})
        print(f"{name:18s} {value(h, 'gpu_engine_gfx_pct') or 0:10.3f} "
              f"{value(h, 'main_cpu_pct') or 0:10.2f} "
              f"{value(h, 'frame_fps') or 0:8.2f} "
              f"{value(h, 'frame_p95_ms') or 0:8.2f} "
              f"{value(h, 'gpu_vram_mb') or 0:9.2f}")
    column = head.get("column", {})
    if column:
        print(f"  column gpu ms/sample: "
              f"{column.get('gpu_gfx_ms_per_sample')} "
              f"samples={column.get('samples')}")

results = {
    "base_label": base_label or None,
    "head_label": head_label,
    "base": base,
    "head": head,
}
with open(os.path.join(state, "perf-shader-results.json"), "w",
        encoding="utf-8") as handle:
    json.dump(results, handle, indent=2, sort_keys=True)
print(f"\nraw results: {os.path.join(state, 'perf-shader-results.json')}")
PY

echo "state/logs: $STATE"
