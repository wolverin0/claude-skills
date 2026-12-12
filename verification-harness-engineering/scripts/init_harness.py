#!/usr/bin/env python3
"""Cross-platform (Linux + Windows) 1-command installer for the Outer Verification Harness.

Usage:
  python3 init_harness.py /path/to/target-repo [--mode observe|enforce] [--holdout-root ~/.harness-holdouts]
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path

KIT_ROOT = Path(__file__).resolve().parent.parent


def detect_stack(repo: Path) -> str:
    pkg_p = repo / "package.json"
    if pkg_p.exists():
        pkg = json.loads(pkg_p.read_text(errors="ignore"))
        deps = {**pkg.get("dependencies", {}), **pkg.get("devDependencies", {})}
        if "vite" in deps:
            return "vite-ts" if "typescript" in deps else "vite-js"
        return "node-ts" if "typescript" in deps else "node-js"
    if (
        (repo / "pyproject.toml").exists()
        or (repo / "requirements.txt").exists()
        or (repo / "setup.py").exists()
        or list(repo.glob("*.py"))
        or list((repo / "src").glob("*.py"))
        or list((repo / "tests").glob("*.py"))
    ):
        return "python"
    return "generic"


def build_harness_config(repo: Path, stack: str, mode: str) -> dict:
    name = repo.name
    if stack.startswith("vite"):
        gates = [
            {"id": "ael_boundaries", "description": "AST/import boundary checks", "command": "node .harness/scripts/check_ael_boundaries.mjs", "required": True, "timeout_s": 30},
            {"id": "unit", "description": "Project unit tests", "command": "npm test", "required": True, "timeout_s": 120},
        ]
        eval_cmd = "bash .harness/evals/bench.sh"
        mutable = ["src/**", "vite.config.ts", "index.html", "package.json"]
    elif stack == "python":
        has_pytest = subprocess.run([sys.executable, "-m", "pytest", "--version"], capture_output=True).returncode == 0
        py_cmd = "python3 -m pytest -q" if has_pytest else "PYTHONPATH=. python3 -m unittest discover -s tests -v"
        gates = [
            {"id": "python_tests", "description": "Zero-skip Python test suite", "command": py_cmd, "required": True, "timeout_s": 120},
        ]
        eval_cmd = "python3 .harness/evals/bench.py"
        mutable = ["src/**", "app/**", "*.py"]
    else:
        gates = [
            {"id": "unit", "description": "Project test suite", "command": "npm test", "required": True, "timeout_s": 120},
        ]
        eval_cmd = "bash .harness/evals/bench.sh"
        mutable = ["src/**"]

    return {
        "$schema_version": 3,
        "project": name,
        "stack": stack,
        "mode": mode,
        "base_ref": "HEAD",
        "diff_eslint": stack.startswith(("vite", "node")),
        "locked_paths": [
            ".harness/evals/**",
            ".harness/scripts/**",
            ".harness/harness.json",
            ".ael/**",
            "tests/holdout/**",
            "tests/tear/**",
        ],
        "mutable_paths": mutable,
        "limits": {
            "max_changed_files": 25,
            "allow_skipped_tests": False,
            "test_retries": 0,
            "context_handoff_tokens": 200000,
        },
        "gates": gates,
        "autoresearch": {
            "branch_prefix": "autoresearch/",
            "eval_command": eval_cmd,
            "runs_per_eval": 1,
            "min_improvement_pct": 1.0,
            "pareto_enabled": True,
            "max_primary_drift_pct": 0.5,
            "secondary_min_improvement_pct": 10.0,
            "max_secondary_regression_pct": 8.0,
            "max_experiments_per_session": 8,
            "experiment_timeout_s": 240,
            "results_file": ".harness/artifacts/results.tsv",
        },
    }


def ensure_gitignore(repo: Path) -> None:
    gi = repo / ".gitignore"
    txt = gi.read_text() if gi.exists() else ""
    additions = []
    if ".harness/artifacts/" not in txt:
        additions.append(".harness/artifacts/")
    if "!.harness/scripts/**" not in txt:
        additions.append("!.harness/scripts/**")
    if "!.harness/evals/**" not in txt:
        additions.append("!.harness/evals/**")
    if additions:
        sep = "" if (not txt or txt.endswith("\n")) else "\n"
        gi.write_text(txt + sep + "\n# Outer verification harness\n" + "\n".join(additions) + "\n")


def scaffold_holdout(holdout_root: Path, project: str, stack: str) -> Path:
    hdir = holdout_root / project
    hdir.mkdir(parents=True, exist_ok=True)
    hfile = hdir / "holdout_verify.py"
    if not hfile.exists():
        hfile.write_text(
            '#!/usr/bin/env python3\n'
            '"""External holdout verifier (outside repo checkout)."""\n'
            'import sys\n'
            'from pathlib import Path\n\n'
            'target = Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()\n'
            'assert (target / ".harness" / "harness.json").exists(), "Missing .harness/harness.json"\n'
            f'print("HOLDOUT ({project}/{stack}): PASS")\n'
        )
        os.chmod(hfile, os.stat(hfile).st_mode | stat.S_IXUSR)
    return hfile


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("target", help="Target repository directory")
    ap.add_argument("--mode", default="observe", choices=["observe", "enforce"])
    ap.add_argument("--holdout-root", default=str(Path.home() / ".harness-holdouts"))
    args = ap.parse_args()

    repo = Path(args.target).resolve()
    if not repo.is_dir():
        raise SystemExit(f"Target directory does not exist: {repo}")

    stack = detect_stack(repo)
    h_scripts = repo / ".harness" / "scripts"
    h_evals = repo / ".harness" / "evals"
    ael_dir = repo / ".ael"
    h_scripts.mkdir(parents=True, exist_ok=True)
    h_evals.mkdir(parents=True, exist_ok=True)
    ael_dir.mkdir(parents=True, exist_ok=True)

    # Copy executable scripts from starter-kit
    for script in ("verify_gate.sh", "ratchet.py", "check_ael_boundaries.mjs", "report_harness_issue.py", "cold_review.py", "smoke_browser.mjs"):
        src = KIT_ROOT / "scripts" / script
        if src.exists():
            dst = h_scripts / script
            shutil.copy2(src, dst)
            os.chmod(dst, os.stat(dst).st_mode | stat.S_IXUSR)

    # Write harness.json if missing
    cfg_path = repo / ".harness" / "harness.json"
    if not cfg_path.exists():
        cfg_path.write_text(json.dumps(build_harness_config(repo, stack, args.mode), indent=2) + "\n")

    # Write program.md if missing
    prog_src = KIT_ROOT / "program.md"
    prog_dst = repo / ".harness" / "program.md"
    if prog_src.exists() and not prog_dst.exists():
        shutil.copy2(prog_src, prog_dst)

    # Write default .ael/boundaries.json if missing
    ael_dst = ael_dir / "boundaries.json"
    if not ael_dst.exists():
        ael_dst.write_text(json.dumps({"$schema": "ael-boundary-contract/v1", "project": repo.name, "boundaries": []}, indent=2) + "\n")

    ensure_gitignore(repo)
    holdout_file = scaffold_holdout(Path(args.holdout_root).expanduser(), repo.name, stack)
    print(f"INIT_HARNESS_OK: repo={repo} stack={stack} mode={args.mode} holdout={holdout_file}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
