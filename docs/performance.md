# Performance

`tests/perf-check.sh` measures extension overhead before and after a change on
the same machine. It builds two detached git worktrees from the selected refs
and runs the same workloads against both:

- the libadwaita stylesheet cascade (`tests/perf-components.gjs`);
- a private headless Shell with no windows, then 4 SSD and 4 CSD managed
  windows in `always` and `capsule` chrome modes;
- a video-like SSD client that repaints its surface every frame, exercising
  the damage-driven colour sampler and content repaint path;
- real-pointer titlebar drag, overview show/hide transitions and a fullscreen
  scanout-eligibility check (`tests/perf-shell-probe.py` + test-hook probes).

The headless Shell uses the host's DRM render node when available, so the
numbers can reflect real GPU engine time and allocations rather than a
software rasterizer. Per-Shell GPU engine time, VRAM and GTT are read from the
process's `/dev/dri` fdinfo (`drm-engine-gfx`, `drm-total-vram`,
`drm-memory-gtt`), deduplicated by DRM client id. CPU and context switches come
from `/proc/<pid>/stat` and `/proc/<pid>/status`; frame intervals come from the
stage `after-update` signal during drag and overview transitions.

## Running

Use `--base` and `--head` to select the revisions:

```sh
tests/perf-check.sh --base ca0fbc3 --head deb56df
```

The script prints a summary table and writes raw results, logs and per-scenario
samples to its state directory (`perf-results.json` inside that directory).
Results are deliberately not committed: they depend on the implementation,
machine, GPU state and desktop load, and drift as soon as either side changes.
Keep result snapshots in CI artifacts or the review that requested the change.

## What the scenarios measure

- `empty`: Shell and extension floor with no decorated windows.
- `always` / `capsule`: 8 managed windows (4 SSD + 4 CSD) at steady state;
  main-thread and process CPU, voluntary context switches, per-process GPU
  engine time, VRAM/GTT and RSS.
- `video`: an additional SSD client continuously repaints a moving pattern
  (60 fps surface damage) with colour sampling enabled for the scenario;
  main-thread and process CPU, GPU engine time, VRAM/GTT and RSS. The
  rewritten titlebar surface answers palette changes with shader uniforms instead
  of per-sample St CSS writes.
- `drag`: a synthetic real-pointer titlebar drag; frame intervals, >20 ms
  frames, CPU and GPU engine time.
- `overview`: open and close transitions; frame intervals, VRAM while open and
  after closing (buffer-retention check).
- `fullscreen`: verifies the extension-side scanout precondition — the client
  actor is effect-free and the frame actor is hidden — and records GPU/VRAM
  while fullscreen.

## Limitations

- The headless Shell uses a virtual monitor and has no KMS mode-setting or DRM
  primary-plane assignment; the fullscreen scenario proves scanout eligibility
  only. Confirm actual plane assignment in a real session with `drm_info` and a
  fullscreen 4K video or GL client (see [`latency.md`](latency.md)).
- GPU engine time is per-process DRM engine busy time; a shared desktop GPU and
  clock scaling add run-to-run noise, so repeat runs on otherwise idle hardware
  before drawing conclusions.
- The `RoundedContentEffect` buffer policy is exercised by window creation,
  drag and overview; peak FBO retention is better judged with a fractional
  multi-monitor stress run or a real-session VRAM watch.
- CPU percentages on an idle Shell are small and sampled in 10 ms scheduler
  ticks.
- This script does not replace `tests/latency-check.sh` for content
  commit-to-presented latency.
