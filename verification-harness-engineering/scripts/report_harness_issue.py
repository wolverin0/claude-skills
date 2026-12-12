#!/usr/bin/env python3
"""Anthropic Unhobbling pattern: structured harness-friction reporter for unattended runs."""
import argparse, json
from datetime import datetime, timezone
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument("--category", required=True, choices=["env", "tooling", "flaky", "missing_dep", "git_hygiene", "config"])
ap.add_argument("--severity", default="medium", choices=["low", "medium", "high"])
ap.add_argument("--summary", required=True)
ap.add_argument("--fix", default="")
ap.add_argument("--out", default=".harness/artifacts/harness-issues.jsonl")
args = ap.parse_args()

p = Path(args.out)
p.parent.mkdir(parents=True, exist_ok=True)
entry = {
    "ts_utc": datetime.now(timezone.utc).isoformat(),
    "category": args.category,
    "severity": args.severity,
    "summary": args.summary,
    "suggested_fix": args.fix,
}
with p.open("a") as f:
    f.write(json.dumps(entry) + "\n")
print(f"Logged harness issue [{args.severity}/{args.category}]: {args.summary}")
