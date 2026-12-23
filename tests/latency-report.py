#!/usr/bin/env python3
"""Summarise SSD frame and client latency traces as p50/p95/p99.

Input files are JSONL in either format:

* ssd-frame trace (`SSD_FRAME_TRACE_LATENCY=1|path`): one record per stage with
  `frame_id`, `stage`, `delta_us` and `since_commit_us`.
* client probe (`SSD_FRAME_PROBE_LATENCY=N` or the Xwayland probe): records
  with `"event":"latency"` and `latency_us`.

Usage:

    latency-report.py FILE [FILE ...]
    latency-report.py --json FILE [...]      # machine readable

With several files, each gets its own section, which
`tests/latency-check.sh` uses to compare native and proxy routes.
"""

from __future__ import annotations

import json
import sys
from collections import defaultdict
from pathlib import Path


def percentile(values: list[float], fraction: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, int(round(fraction * (len(ordered) - 1)))))
    return ordered[index]


def summarise(values: list[float]) -> dict[str, float]:
    return {
        "n": len(values),
        "p50": percentile(values, 0.50),
        "p95": percentile(values, 0.95),
        "p99": percentile(values, 0.99),
        "max": max(values) if values else 0.0,
    }


def read_lines(path: Path):
    with path.open("r", encoding="utf-8", errors="replace") as handle:
        for line in handle:
            line = line.strip()
            if not line or not line.startswith("{"):
                continue
            try:
                yield json.loads(line)
            except json.JSONDecodeError:
                continue


def analyse(path: Path) -> dict:
    stages: dict[str, list[float]] = defaultdict(list)
    end_to_end: list[float] = []
    client: list[float] = []
    refresh: list[float] = []
    direct: list[float] = []
    estimated = 0
    presented = 0
    commits: list[float] = []
    pending: dict[int, float] = {}
    for record in read_lines(path):
        if record.get("event") == "latency":
            client.append(float(record.get("latency_us", 0)) / 1000.0)
            if record.get("refresh_us"):
                refresh.append(float(record["refresh_us"]) / 1000.0)
            continue
        stage = record.get("stage")
        if not stage:
            continue
        stages[stage].append(float(record.get("delta_us", 0)) / 1000.0)
        if stage == "commit":
            commits.append(float(record.get("mono_us", 0)))
        elif stage == "direct_export" and "seq" in record and commits:
            # The commit immediately before this export belongs to the frame.
            pending[int(record["seq"])] = commits[-1]
        elif stage == "host_presentation" and "seq" in record:
            seq = int(record["seq"])
            started = pending.pop(seq, None)
            if started is not None:
                direct.append(
                    (float(record.get("presented_us", 0)) - started) / 1000.0
                )
        if stage == "host_after_paint":
            end_to_end.append(float(record.get("since_commit_us", 0)) / 1000.0)
            presented += 1
            if record.get("estimated"):
                estimated += 1
    # The first frames include shell/proxy warmup and can skew percentiles.
    warm = 10 if len(client) > 30 else 0
    client_stats = client[warm:] if warm else client
    refresh_stats = refresh[warm:] if warm and len(refresh) > warm else refresh
    return {
        "path": path,
        "stages": {name: summarise(values) for name, values in stages.items()},
        "end_to_end": summarise(end_to_end),
        "client": summarise(client_stats),
        "direct": summarise(direct),
        "refresh": summarise(refresh_stats),
        "presented": presented,
        "estimated": estimated,
    }


def print_table(title: str, rows: dict[str, dict[str, float]], unit: str) -> None:
    if not rows:
        return
    print(f"\n{title}")
    print(f"{'name':34} {'n':>6} {'p50':>9} {'p95':>9} {'p99':>9} {'max':>9}  {unit}")
    for name, stats in rows.items():
        print(
            f"{name:34} {int(stats['n']):6d} {stats['p50']:9.2f} "
            f"{stats['p95']:9.2f} {stats['p99']:9.2f} {stats['max']:9.2f}"
        )


def main(argv: list[str]) -> int:
    as_json = False
    paths: list[Path] = []
    for argument in argv:
        if argument == "--json":
            as_json = True
        else:
            paths.append(Path(argument))
    if not paths:
        print(__doc__, file=sys.stderr)
        return 2

    results = [analyse(path) for path in paths]
    if as_json:
        print(
            json.dumps(
                [
                    {
                        "path": str(result["path"]),
                        "stages": result["stages"],
                        "end_to_end": result["end_to_end"],
                        "client": result["client"],
                        "direct": result["direct"],
                        "refresh": result["refresh"],
                        "presented": result["presented"],
                        "estimated": result["estimated"],
                    }
                    for result in results
                ],
                indent=2,
            )
        )
        return 0

    for result in results:
        print(f"== {result['path']} ==")
        print_table(
            "ssd-frame stage deltas (ms)",
            result["stages"],
            "ms",
        )
        if result["end_to_end"]["n"]:
            print_table(
                "ssd-frame commit -> host after-paint (ms)",
                {"end-to-end": result["end_to_end"]},
                "ms",
            )
            print(
                f"presented reports: {result['presented']}, "
                f"estimated time: {result['estimated']}"
            )
        if result["direct"]["n"]:
            print_table(
                "ssd trace commit -> host presented, direct frames (ms)",
                {"direct": result["direct"]},
                "ms",
            )
        if result["client"]["n"]:
            print_table(
                "client commit -> presented (ms)",
                {"client": result["client"]},
                "ms",
            )
            if result["refresh"]["n"]:
                print(
                    "reported refresh: "
                    f"p50 {result['refresh']['p50']:.2f} ms"
                )

    if len(results) > 1:
        print("\n== comparison ==")
        print(f"{'source':34} {'n':>6} {'p50':>9} {'p95':>9} {'p99':>9}")
        for result in results:
            stats = result["client"]
            if not stats["n"]:
                stats = result["direct"]
                name = f"{result['path']} (trace direct)"
                if not stats["n"]:
                    stats = result["end_to_end"]
                    name = f"{result['path']} (commit->paint)"
            else:
                name = f"{result['path']} (client)"
            print(
                f"{name:34} {int(stats['n']):6d} {stats['p50']:9.2f} "
                f"{stats['p95']:9.2f} {stats['p99']:9.2f}"
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
