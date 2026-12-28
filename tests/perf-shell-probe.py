#!/usr/bin/env python3
"""Sample a private headless Shell's CPU, GPU engine time, VRAM and frames.

Subcommands:
  idle PID SECONDS LABEL SCENARIO
  video PID SECONDS LABEL SCENARIO
  column PID SECONDS LABEL SCENARIO SCHEMA_DIR RESAMPLES
  drag PID LABEL
  overview PID LABEL
  fullscreen PID LABEL

All commands print one JSON object per line. The Shell process may use the
amdgpu render node; per-client DRM fdinfo supplies engine time and VRAM/GTT
without needing root or global GPU counters.
"""

import ast
import json
import os
import subprocess
import sys
import time

HOOK_PATH = "/org/gnome/Shell/Extensions/SsdFrame/Test"
HOOK_IFACE = "org.gnome.Shell.Extensions.SsdFrame.Test"


def hook(method, *args, timeout=30):
    cmd = [
        "gdbus", "call", "--session",
        "--dest", "org.gnome.Shell",
        "--object-path", HOOK_PATH,
        "--method", f"{HOOK_IFACE}.{method}",
        *[str(arg) for arg in args],
    ]
    out = subprocess.check_output(cmd, text=True, timeout=timeout).strip()
    try:
        return ast.literal_eval(out)
    except (ValueError, SyntaxError):
        return out


def hook_json(method, *args):
    value = hook(method, *args)
    if isinstance(value, tuple):
        value = value[0]
    if isinstance(value, str):
        return json.loads(value)
    return value


def stat_ticks(prefix):
    text = open(f"{prefix}/stat", encoding="utf-8").read()
    rest = text[text.rfind(")") + 2:].split()
    return int(rest[11]), int(rest[12])


def status_values(prefix):
    values = {}
    for line in open(f"{prefix}/status", encoding="utf-8"):
        if line.startswith(("voluntary_ctxt_switches:",
                            "nonvoluntary_ctxt_switches:", "VmRSS:")):
            key, value = line.split(":", 1)
            values[key] = int(value.strip().split()[0])
    return values


def parse_kb(text):
    parts = text.strip().split()
    if not parts:
        return 0.0
    value = float(parts[0])
    unit = parts[1] if len(parts) > 1 else "KiB"
    scale = {"B": 1 / 1024, "KiB": 1, "MiB": 1024, "GiB": 1024 * 1024}
    return value * scale.get(unit, 1)


def parse_ns(text):
    parts = text.strip().split()
    if not parts:
        return 0
    value = float(parts[0])
    unit = parts[1] if len(parts) > 1 else "ns"
    scale = {"ns": 1, "us": 1000, "ms": 1_000_000, "s": 1_000_000_000}
    return int(value * scale.get(unit, 1))


def drm_stats(pid):
    clients = {}
    fdinfo_dir = f"/proc/{pid}/fdinfo"
    fd_dir = f"/proc/{pid}/fd"
    try:
        names = os.listdir(fdinfo_dir)
    except OSError:
        return {"clients": 0, "vram_kb": 0.0, "gtt_kb": 0.0,
                "gfx_ns": 0, "compute_ns": 0}
    for name in names:
        try:
            target = os.readlink(f"{fd_dir}/{name}")
        except OSError:
            continue
        if not target.startswith("/dev/dri/"):
            continue
        try:
            info = open(f"{fdinfo_dir}/{name}", encoding="utf-8").read()
        except OSError:
            continue
        fields = {}
        for line in info.splitlines():
            if ":" in line:
                key, value = line.split(":", 1)
                fields[key.strip()] = value.strip()
        client_id = fields.get("drm-client-id")
        if not client_id:
            continue
        entry = {
            "vram_kb": parse_kb(fields.get("drm-total-vram", "0 KiB")),
            "gtt_kb": parse_kb(fields.get("drm-memory-gtt", "0 KiB")),
            "gfx_ns": parse_ns(fields.get("drm-engine-gfx", "0 ns")),
            "compute_ns": parse_ns(fields.get("drm-engine-compute", "0 ns")),
        }
        previous = clients.get(client_id)
        if previous is None or entry["vram_kb"] > previous["vram_kb"]:
            clients[client_id] = entry
    return {
        "clients": len(clients),
        "vram_kb": sum(value["vram_kb"] for value in clients.values()),
        "gtt_kb": sum(value["gtt_kb"] for value in clients.values()),
        "gfx_ns": sum(value["gfx_ns"] for value in clients.values()),
        "compute_ns": sum(value["compute_ns"] for value in clients.values()),
    }


def snapshot(pid):
    proc = f"/proc/{pid}"
    main = f"/proc/{pid}/task/{pid}"
    proc_stat = stat_ticks(proc)
    main_stat = stat_ticks(main)
    main_status = status_values(main)
    return {
        "t": time.monotonic(),
        "proc_user": proc_stat[0],
        "proc_sys": proc_stat[1],
        "main_user": main_stat[0],
        "main_sys": main_stat[1],
        "voluntary": main_status.get("voluntary_ctxt_switches", 0),
        "nonvoluntary": main_status.get("nonvoluntary_ctxt_switches", 0),
        "rss_kb": main_status.get("VmRSS", 0),
        "drm": drm_stats(pid),
    }


def delta(before, after, label, scenario):
    hz = os.sysconf(os.sysconf_names["SC_CLK_TCK"])
    dt = max(after["t"] - before["t"], 0.001)
    main_ticks = (after["main_user"] - before["main_user"] +
                  after["main_sys"] - before["main_sys"])
    proc_ticks = (after["proc_user"] - before["proc_user"] +
                  after["proc_sys"] - before["proc_sys"])
    gfx_ns = after["drm"]["gfx_ns"] - before["drm"]["gfx_ns"]
    compute_ns = after["drm"]["compute_ns"] - before["drm"]["compute_ns"]
    return {
        "variant": label,
        "scenario": scenario,
        "seconds": round(dt, 3),
        "main_cpu_pct": round(main_ticks / hz / dt * 100, 3),
        "main_user_cpu_pct": round(
            (after["main_user"] - before["main_user"]) / hz / dt * 100, 3),
        "main_sys_cpu_pct": round(
            (after["main_sys"] - before["main_sys"]) / hz / dt * 100, 3),
        "process_cpu_pct": round(proc_ticks / hz / dt * 100, 3),
        "main_voluntary_ctxt_switches_per_s": round(
            (after["voluntary"] - before["voluntary"]) / dt, 2),
        "main_nonvoluntary_ctxt_switches_per_s": round(
            (after["nonvoluntary"] - before["nonvoluntary"]) / dt, 2),
        "rss_kb": after["rss_kb"],
        "gpu_vram_mb": round(after["drm"]["vram_kb"] / 1024, 2),
        "gpu_gtt_mb": round(after["drm"]["gtt_kb"] / 1024, 2),
        "gpu_engine_gfx_pct": round(gfx_ns / 1e9 / dt * 100, 3),
        "gpu_engine_compute_pct": round(compute_ns / 1e9 / dt * 100, 3),
        "gpu_clients": after["drm"]["clients"],
    }


def frame_fields(prefix, frame):
    return {
        f"{prefix}_frames": frame.get("frames", 0),
        f"{prefix}_fps": frame.get("fps", 0),
        f"{prefix}_p50_ms": frame.get("p50_ms", 0),
        f"{prefix}_p95_ms": frame.get("p95_ms", 0),
        f"{prefix}_p99_ms": frame.get("p99_ms", 0),
        f"{prefix}_max_ms": frame.get("max_ms", 0),
        f"{prefix}_over_20ms": frame.get("over_20ms", 0),
        f"{prefix}_over_34ms": frame.get("over_34ms", 0),
    }


def cmd_idle(pid, seconds, label, scenario):
    before = snapshot(pid)
    time.sleep(float(seconds))
    after = snapshot(pid)
    print(json.dumps(delta(before, after, label, scenario)))


def cmd_video(pid, seconds, label, scenario):
    hook("StartFrameProbe")
    before = snapshot(pid)
    time.sleep(float(seconds))
    after = snapshot(pid)
    frame = hook_json("StopFrameProbe")
    row = delta(before, after, label, scenario)
    row.update(frame_fields("frame", frame))
    print(json.dumps(row))


def cmd_column(pid, seconds, label, scenario, schema_dir, resamples):
    count = max(1, int(resamples))
    schema = "org.gnome.shell.extensions.window-tweaks"
    key = "resample-colors"

    def gsettings(*args):
        return subprocess.check_output(
            ["gsettings", "--schemadir", schema_dir, *args],
            text=True, stderr=subprocess.DEVNULL).strip()

    def token():
        digits = "".join(ch for ch in gsettings("get", schema, key)
            if ch.isdigit())
        return int(digits) if digits else 0

    def frame_samples():
        info = hook_json("GetInfo")
        frame = next((item for item in info.get("frames", [])
            if item.get("title") == "probe-default"), {})
        return int((frame.get("sampler") or {}).get("samples", 0))

    current = token()
    before = snapshot(pid)
    samples_before = frame_samples()
    interval = max(0.01, float(seconds) / count)
    for _ in range(count):
        current += 1
        subprocess.run(
            ["gsettings", "--schemadir", schema_dir, "set", schema, key,
                str(current)],
            check=True, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL)
        time.sleep(interval)
    time.sleep(0.25)
    after = snapshot(pid)
    samples_after = frame_samples()
    samples = max(1, samples_after - samples_before)
    row = delta(before, after, label, scenario)
    gfx_ns = max(0, after["drm"]["gfx_ns"] - before["drm"]["gfx_ns"])
    compute_ns = max(0, after["drm"]["compute_ns"] -
        before["drm"]["compute_ns"])
    row.update({
        "resample_calls": count,
        "samples": samples_after - samples_before,
        "gpu_gfx_ms_per_sample": round(gfx_ns / 1e6 / samples, 3),
        "gpu_compute_ms_per_sample": round(compute_ns / 1e6 / samples, 3),
    })
    print(json.dumps(row))


def cmd_drag(pid, label):
    hook("Warmup")
    before = snapshot(pid)
    hook("StartFrameProbe")
    hook("DragWindow", "probe-default", 120, 30, 60, 16)
    # DragWindow returns before the async motion completes on GNOME 46/48;
    # wait for the scheduled sequence (60 steps * 16ms + margins).
    time.sleep(2.0)
    frame = hook_json("StopFrameProbe")
    after = snapshot(pid)
    row = delta(before, after, label, "drag")
    row.update(frame_fields("frame", frame))
    print(json.dumps(row))


def cmd_overview(pid, label):
    before = snapshot(pid)
    hook("StartFrameProbe")
    hook("SetOverview", "true")
    time.sleep(1.0)
    show = hook_json("StopFrameProbe")
    open_snapshot = snapshot(pid)
    time.sleep(0.2)

    hook("StartFrameProbe")
    hook("SetOverview", "false")
    time.sleep(1.0)
    hide = hook_json("StopFrameProbe")
    time.sleep(0.5)
    after_500 = snapshot(pid)
    time.sleep(2.0)
    after_2500 = snapshot(pid)

    row = delta(before, after_2500, label, "overview")
    row.update(frame_fields("overview_show", show))
    row.update(frame_fields("overview_hide", hide))
    row["gpu_vram_open_mb"] = round(open_snapshot["drm"]["vram_kb"] / 1024, 2)
    row["gpu_vram_hide_500ms_mb"] = round(
        after_500["drm"]["vram_kb"] / 1024, 2)
    row["gpu_vram_hide_2500ms_mb"] = round(
        after_2500["drm"]["vram_kb"] / 1024, 2)
    print(json.dumps(row))


def cmd_fullscreen(pid, label):
    hook("SetFullscreen", "probe-default", "true")
    time.sleep(0.8)
    before = snapshot(pid)
    time.sleep(1.0)
    after = snapshot(pid)
    info = hook_json("GetInfo")
    windows = info.get("windows", [])
    win = next((item for item in windows
                if item.get("fullscreen") and
                "probe-default" in str(item.get("title", ""))), {})
    if not win:
        win = next((item for item in windows
                    if "probe-default" in str(item.get("title", ""))), {})
    frame = next((item for item in info.get("frames", [])
                  if item.get("window_id") == win.get("id")), {})
    effect_count = win.get("effect_count")
    frame_visible = frame.get("visible")
    row = delta(before, after, label, "fullscreen")
    row.update({
        "fullscreen": bool(win.get("fullscreen")),
        "fullscreen_effect_count": effect_count,
        "fullscreen_frame_visible": frame_visible,
        "scanout_eligible": bool(
            win.get("fullscreen") and effect_count == 0 and
            frame_visible is False),
    })
    hook("SetFullscreen", "probe-default", "false")
    time.sleep(0.6)
    print(json.dumps(row))


def main():
    if len(sys.argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    command = sys.argv[1]
    if command == "idle":
        cmd_idle(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5])
    elif command == "video":
        cmd_video(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5])
    elif command == "column":
        cmd_column(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5],
            sys.argv[6], sys.argv[7])
    elif command == "drag":
        cmd_drag(sys.argv[2], sys.argv[3])
    elif command == "overview":
        cmd_overview(sys.argv[2], sys.argv[3])
    elif command == "fullscreen":
        cmd_fullscreen(sys.argv[2], sys.argv[3])
    else:
        print(f"unknown command: {command}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
