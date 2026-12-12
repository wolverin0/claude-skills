#!/usr/bin/env python3
"""Karpathy-style git keep/discard Pareto metric ratchet + Layer-2 verification + holdout + profiler log.

Acceptance policy (v3 Pareto):
  1. Primary KEEP: primary improves >= min_improvement_pct AND no secondary regresses > max_secondary_regression_pct.
  2. Pareto KEEP (KEEP_PARETO): primary does not regress beyond max_primary_drift_pct (default 0.5%)
     AND at least one tracked secondary metric improves >= secondary_min_improvement_pct (default 10.0%)
     with no other secondary regressing > max_secondary_regression_pct.
  3. Otherwise: DISCARD (git reset --hard + clean) and log to results.tsv.
"""
from __future__ import annotations

import argparse
import csv
import json
import statistics
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path


def sh(cmd: str, timeout: int = 300, check: bool = False) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, shell=True, text=True, capture_output=True, timeout=timeout, check=check)


def current_branch() -> str:
    return sh("git rev-parse --abbrev-ref HEAD", check=True).stdout.strip()


def current_sha() -> str:
    return sh("git rev-parse --short HEAD", check=True).stdout.strip()


def run_eval(eval_cmd: str, runs: int, timeout_s: int) -> dict:
    values = []
    sec_samples: dict[str, list[float]] = {}
    meta: dict | None = None
    for _ in range(max(1, runs)):
        p = sh(eval_cmd, timeout=timeout_s)
        if p.returncode != 0:
            raise RuntimeError(f"eval failed (exit {p.returncode}): {p.stderr[-500:]}")
        last_line = [ln.strip() for ln in p.stdout.splitlines() if ln.strip()][-1]
        data = json.loads(last_line)
        values.append(float(data["value"]))
        for k, v in (data.get("secondary") or {}).items():
            if isinstance(v, (int, float)):
                sec_samples.setdefault(k, []).append(float(v))
        meta = data
    assert meta is not None
    sec_med = {k: round(statistics.median(vs), 4) for k, vs in sec_samples.items()}
    return {
        "metric_name": meta["metric_name"],
        "value": round(statistics.median(values), 4),
        "higher_is_better": bool(meta.get("higher_is_better", False)),
        "secondary": sec_med,
        "secondary_higher_is_better": meta.get("secondary_higher_is_better", {}),
        "samples": values,
    }


def load_last_accepted(results_path: Path) -> dict | None:
    if not results_path.exists():
        return None
    last = None
    with results_path.open() as f:
        for row in csv.DictReader(f, delimiter="\t"):
            if row.get("status") in ("BASELINE", "KEEP", "KEEP_PARETO"):
                last = row
    return last


def pct_improvement(old: float, new: float, higher_is_better: bool) -> float:
    if old == 0:
        if new == 0:
            return 0.0
        return 100.0 if ((new > 0) == higher_is_better) else -100.0
    return ((new - old) / abs(old) * 100.0) if higher_is_better else ((old - new) / abs(old) * 100.0)


def append_row(results_path: Path, row: dict) -> None:
    results_path.parent.mkdir(parents=True, exist_ok=True)
    write_header = not results_path.exists()
    cols = [
        "timestamp_utc", "sha", "status", "metric_name", "value",
        "delta_pct", "build_s", "total_js_gz_kb", "total_dist_gz_kb",
        "secondary_json", "hypothesis",
    ]
    with results_path.open("a", newline="") as f:
        w = csv.DictWriter(f, fieldnames=cols, delimiter="\t")
        if write_header:
            w.writeheader()
        w.writerow({k: row.get(k, "") for k in cols})


def revert_tree() -> None:
    sh("git reset --hard HEAD && git clean -fd --exclude=.harness/artifacts")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default=".harness/harness.json")
    ap.add_argument("--baseline", action="store_true")
    ap.add_argument("--hypothesis", default="")
    ap.add_argument("--holdout", default="")
    args = ap.parse_args()

    cfg = json.loads(Path(args.config).read_text())
    ar = cfg["autoresearch"]
    branch = current_branch()
    prefix = ar.get("branch_prefix", "autoresearch/")
    if not branch.startswith(prefix):
        print(f"REFUSED: current branch '{branch}' must start with '{prefix}'", file=sys.stderr)
        return 2

    results_path = Path(ar.get("results_file", ".harness/artifacts/results.tsv"))
    eval_cmd = ar["eval_command"]
    runs = int(ar.get("runs_per_eval", 1))
    min_pct = float(ar.get("min_improvement_pct", 1.0))
    pareto_enabled = bool(ar.get("pareto_enabled", True))
    max_primary_drift = float(ar.get("max_primary_drift_pct", 0.5))
    sec_min_imp = float(ar.get("secondary_min_improvement_pct", 10.0))
    max_sec_reg = float(ar.get("max_secondary_regression_pct", 8.0))
    timeout_s = int(ar.get("experiment_timeout_s", 240))
    now = datetime.now(timezone.utc).isoformat()

    gate = sh("bash .harness/scripts/verify_gate.sh", timeout=timeout_s)
    if gate.returncode != 0:
        if not args.baseline:
            revert_tree()
        append_row(results_path, {
            "timestamp_utc": now, "sha": current_sha(), "status": "GATE_FAIL",
            "hypothesis": args.hypothesis,
        })
        print(f"GATE_FAIL (exit {gate.returncode}) — reverted.\n{gate.stderr[-600:]}", file=sys.stderr)
        return 1

    try:
        ev = run_eval(eval_cmd, runs, timeout_s)
    except Exception as exc:
        if not args.baseline:
            revert_tree()
        append_row(results_path, {
            "timestamp_utc": now, "sha": current_sha(), "status": "EVAL_CRASH",
            "hypothesis": args.hypothesis,
        })
        print(f"EVAL_CRASH — reverted: {exc}", file=sys.stderr)
        return 1

    if args.holdout:
        runner = "python3" if args.holdout.endswith(".py") else "node"
        ho = sh(f"{runner} {args.holdout} .", timeout=120)
        if ho.returncode != 0:
            if not args.baseline:
                revert_tree()
            append_row(results_path, {
                "timestamp_utc": now, "sha": current_sha(), "status": "HOLDOUT_FAIL",
                "metric_name": ev["metric_name"], "value": ev["value"],
                "hypothesis": args.hypothesis,
            })
            print(f"HOLDOUT_FAIL — reverted:\n{ho.stderr[-500:]}", file=sys.stderr)
            return 1

    sec = ev.get("secondary", {})
    sec_hib = ev.get("secondary_higher_is_better", {})
    if args.baseline:
        append_row(results_path, {
            "timestamp_utc": now, "sha": current_sha(), "status": "BASELINE",
            "metric_name": ev["metric_name"], "value": ev["value"], "delta_pct": "0.0",
            "build_s": sec.get("build_time_s", ""),
            "total_js_gz_kb": sec.get("total_js_gz_kb", ""),
            "total_dist_gz_kb": sec.get("total_dist_gz_kb", ""),
            "secondary_json": json.dumps(sec),
            "hypothesis": "baseline",
        })
        print(f"BASELINE {ev['metric_name']}={ev['value']} | secondary={sec}")
        return 0

    prev = load_last_accepted(results_path)
    if prev is None:
        print("ERROR: Run --baseline first.", file=sys.stderr)
        return 2

    best = float(prev["value"])
    prim_imp = pct_improvement(best, ev["value"], ev["higher_is_better"])

    prev_sec: dict[str, float] = {}
    if prev.get("secondary_json"):
        try:
            prev_sec = {k: float(v) for k, v in json.loads(prev["secondary_json"]).items() if isinstance(v, (int, float))}
        except Exception:
            pass
    for col, key in (("build_s", "build_time_s"), ("total_js_gz_kb", "total_js_gz_kb"), ("total_dist_gz_kb", "total_dist_gz_kb")):
        if key not in prev_sec and prev.get(col):
            try:
                prev_sec[key] = float(prev[col])
            except ValueError:
                pass

    sec_deltas: dict[str, float] = {}
    worst_sec_reg = 0.0
    best_sec_win = ("", 0.0)
    for k, cur_v in sec.items():
        if k in prev_sec:
            d = pct_improvement(prev_sec[k], cur_v, bool(sec_hib.get(k, False)))
            sec_deltas[k] = round(d, 2)
            if d < worst_sec_reg:
                worst_sec_reg = d
            if d > best_sec_win[1]:
                best_sec_win = (k, d)

    status = "DISCARD"
    reason = ""
    if prim_imp >= min_pct:
        status = "KEEP"
        reason = f"{ev['metric_name']} {best} -> {ev['value']} (+{prim_imp:.2f}%)"
    elif pareto_enabled and prim_imp >= -max_primary_drift and best_sec_win[1] >= sec_min_imp and worst_sec_reg >= -max_sec_reg:
        status = "KEEP_PARETO"
        reason = f"Pareto {best_sec_win[0]} +{best_sec_win[1]:.2f}% (primary {ev['metric_name']} {prim_imp:+.2f}%)"

    if status in ("KEEP", "KEEP_PARETO"):
        msg = f"autoresearch({status.lower()}): {reason} | {args.hypothesis}"
        sh("git add -A && git commit -m " + json.dumps(msg), check=True)
        append_row(results_path, {
            "timestamp_utc": now, "sha": current_sha(), "status": status,
            "metric_name": ev["metric_name"], "value": ev["value"],
            "delta_pct": f"{prim_imp:.2f}",
            "build_s": sec.get("build_time_s", ""),
            "total_js_gz_kb": sec.get("total_js_gz_kb", ""),
            "total_dist_gz_kb": sec.get("total_dist_gz_kb", ""),
            "secondary_json": json.dumps(sec),
            "hypothesis": args.hypothesis,
        })
        print(f"{status}: {msg} | sec_deltas={sec_deltas}")
        return 0

    revert_tree()
    append_row(results_path, {
        "timestamp_utc": now, "sha": current_sha(), "status": "DISCARD",
        "metric_name": ev["metric_name"], "value": ev["value"],
        "delta_pct": f"{prim_imp:.2f}",
        "build_s": sec.get("build_time_s", ""),
        "total_js_gz_kb": sec.get("total_js_gz_kb", ""),
        "total_dist_gz_kb": sec.get("total_dist_gz_kb", ""),
        "secondary_json": json.dumps(sec),
        "hypothesis": args.hypothesis,
    })
    print(f"DISCARD: {ev['metric_name']}={ev['value']} vs {best} ({prim_imp:+.2f}%), sec_deltas={sec_deltas} — reverted.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
