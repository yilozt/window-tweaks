# Performance

`tests/perf-check.sh` measures extension overhead before and after a change on
the same machine. It builds two detached git worktrees from the selected refs
and runs the same workloads against both:

- the libadwaita stylesheet cascade (`tests/perf-components.gjs`);
- a private headless Shell with no windows, then 4 SSD and 4 CSD managed
  windows in `always` and `capsule` chrome modes.

CPU and context switches come from `/proc/<pid>/stat` and
`/proc/<pid>/status` (the main thread and the whole process); RSS is read from
the same status file. The script keeps logs and raw JSON under its state
directory and prints a summary table.

## Running

Use `--base` and `--head` to select the revisions:

```sh
tests/perf-check.sh --base 53e865f --head deb56df
```

Results are written to `perf-results.json` in the run's state directory and
are deliberately not committed: they depend on the implementation, machine,
GPU state and desktop load, and drift as soon as either side changes. Keep
result snapshots in CI artifacts or the review that requested the change.

## What the scenarios measure

- `empty`: Shell and extension floor with no decorated windows.
- `always` / `capsule`: 8 managed windows (4 SSD + 4 CSD) at steady state;
  main-thread and process CPU, voluntary context switches and RSS.
- Component benchmark: first cold and repeated warm libadwaita stylesheet
  cascade, including control-state computation.

## Limitations

- The headless Shell uses a virtual monitor and has no KMS scanout.
- CPU percentages on an idle Shell are small and sampled in 10 ms scheduler
  ticks.
- This script does not replace `tests/latency-check.sh` for content
  commit-to-presented latency.
