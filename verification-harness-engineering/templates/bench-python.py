#!/usr/bin/env python3
"""Frozen benchmark template for Python repos (emits strict JSON contract for ratchet.py)."""
from __future__ import annotations
import json, subprocess, sys, time
from pathlib import Path

t0 = time.monotonic()
p = subprocess.run(["pytest", "-q"], capture_output=True, text=True, timeout=180)
dur_s = round(time.monotonic() - t0, 4)
if p.returncode != 0:
    print(p.stdout[-800:], p.stderr[-800:], file=sys.stderr)
    sys.exit(1)

py_files = [f for f in Path(".").rglob("*.py") if ".git" not in f.parts and ".venv" not in f.parts and ".harness" not in f.parts]
total_loc = sum(len(f.read_text(errors="ignore").splitlines()) for f in py_files)
Path(".harness/artifacts").mkdir(parents=True, exist_ok=True)
Path(".harness/artifacts/profiler-last.json").write_text(json.dumps({
    "pytest_time_s": dur_s,
    "py_file_count": len(py_files),
    "total_loc": total_loc,
}, indent=2))

print(json.dumps({
    "metric_name": "pytest_time_s",
    "value": dur_s,
    "higher_is_better": False,
    "secondary": {"total_loc": total_loc},
}))
