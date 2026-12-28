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

## Shader matrix

Use `tests/perf-shader.sh` to compare shader paths with one fixed-size
damaged SSD window in a private headless Shell. The matrix varies:
`round`/`squircle`/`continuous` corner shapes, 0/1/2/3/8 theme shadow layers,
1x/1.5x/2x monitor scales, straight edges (radius 0) vs large corners
(radius 26), an open hover capsule, a sampled pattern titlebar (including
2x), and repeated full top-strip samples that run the column summary shader.
Each video scenario records GPU engine time, main-thread CPU, frame intervals
and VRAM; the column scenario records GPU ms per full sample.

```sh
tests/perf-shader.sh --base 0a5507b
```

Pass `--base REF` to compare against a detached worktree; without it only the
current working tree is measured. Pass `--head REF` to measure a detached ref
instead of the working tree. Raw metrics, per-scenario logs and the
environment snapshot (`perf-shader-results.json`, `environment.json`) stay in
the state directory. The default virtual monitor is 1920x1080; a high-DPI run
uses the same environment overrides as `run-test-shell.sh`:

```sh
SSD_FRAME_SHADER_SHELL_SIZE=3840x2160 \
SSD_FRAME_SHADER_WINDOW_WIDTH=1600 \
SSD_FRAME_SHADER_WINDOW_HEIGHT=900 \
    tests/perf-shader.sh --seconds 3 --resamples 20
```

`sampled-pattern` vs `baseline` (and `sampled-pattern-2x` vs `scale-2`)
bounds the combined cost of the GPU top-band capture, 1x1 average reduction
and per-fragment shaded-fill conversion; if that delta is inside GPU-engine
noise at high resolution, keeping the existing per-fragment `srgbToLinear`
path avoids a second 1x1 target and a CPU readback. The GPU capture target
is already a narrow band: `ceil(width * scale) x ceil(4 * scale)` rendered at
the 50 ms capture cadence,
so its bandwidth scales with the number of damaged top-band windows; measure
the high-DPI scenario before considering a lower horizontal capture
resolution.

## Limitations

- The headless Shell uses a virtual monitor and has no KMS mode-setting or DRM
  primary-plane assignment; the fullscreen scenario proves scanout eligibility
  only. Confirm actual plane assignment in a real session with `drm_info` and a
  fullscreen 4K video or GL client (see [`latency.md`](latency.md)).
- GPU engine time is per-process DRM engine busy time; a shared desktop GPU and
  clock scaling add run-to-run noise, so repeat runs on otherwise idle hardware
  before drawing conclusions. A two-second scenario is a screening signal, not
  a substitute for repeating a promising configuration.
- `tests/perf-shader.sh` uses a private headless virtual monitor; high-DPI
  capture cost is measured per window, and multiple damaged top-band windows
  scale that per-window cost linearly rather than exercising physical
  multi-monitor scanout.
- The `RoundedContentEffect` buffer policy is exercised by window creation,
  drag and overview; peak FBO retention is better judged with a fractional
  multi-monitor stress run or a real-session VRAM watch.
- CPU percentages on an idle Shell are small and sampled in 10 ms scheduler
  ticks.
- This script does not replace `tests/latency-check.sh` for content
  commit-to-presented latency.
