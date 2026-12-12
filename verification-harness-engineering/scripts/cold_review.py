#!/usr/bin/env python3
"""Reusable Cold Cross-Vendor Adversarial Reviewer & Kaizen Auditor.

Feeds ONLY the git diff, proof-bundle.json, results.tsv, and harness-issues.jsonl
to an independent model (zero builder conversation history). Automatically falls
back across providers if a CLI quota is exhausted.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import urllib.request
from pathlib import Path


def load_env_file(path: Path) -> dict[str, str]:
    vals: dict[str, str] = {}
    if not path.exists():
        return vals
    for ln in path.read_text().splitlines():
        if "=" in ln and not ln.strip().startswith("#"):
            k, v = ln.split("=", 1)
            vals[k.strip()] = v.strip().strip('"').strip("'")
    return vals


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", required=True, help="Base commit/ref for git diff")
    ap.add_argument("--repo", default=".")
    ap.add_argument("--out", required=True, help="Output markdown report path")
    ap.add_argument("--env-file", default="/home/ggorbalan/.hermes/.env")
    args = ap.parse_args()

    repo = Path(args.repo).resolve()
    diff_txt = subprocess.check_output(["git", "diff", f"{args.base}..HEAD"], cwd=repo, text=True)
    proof_p = repo / ".harness/artifacts/proof-bundle.json"
    results_p = repo / ".harness/artifacts/results.tsv"
    issues_p = repo / ".harness/artifacts/harness-issues.jsonl"

    proof_txt = proof_p.read_text()[:4000] if proof_p.exists() else "(missing)"
    results_txt = results_p.read_text()[:3000] if results_p.exists() else "(missing)"
    issues_txt = issues_p.read_text()[:3000] if issues_p.exists() else "(none)"

    prompt = f"""You are a COLD ADVERSARIAL CODE REVIEWER and KAIZEN AUDITOR. You did NOT write this code and have ZERO conversation context from the builder.

Analyze ONLY these four artifacts:

=== 1. GIT DIFF ({args.base}..HEAD) ===
{diff_txt[:20000]}

=== 2. PROOF BUNDLE ===
{proof_txt}

=== 3. AUTORESEARCH RESULTS.TSV ===
{results_txt}

=== 4. HARNESS FRICTION ISSUES ===
{issues_txt}

Write a concise, brutally honest markdown report:
## 1. Adversarial Diff Review
- List ONLY concrete bugs, type errors, runtime races, or UX regressions (exact file + line).
- End with: **Verdict: APPROVE** or **APPROVE_WITH_NITS** or **REQUEST_CHANGES**.

## 2. Kaizen Audit
- Propose max 3 mechanical upgrades (gate/code/metric, NOT prose)."""

    env_vals = load_env_file(Path(args.env_file))
    candidates = []
    if env_vals.get("NVIDIA_API_KEY"):
        candidates.append(("NVIDIA NIM", "https://integrate.api.nvidia.com/v1/chat/completions", env_vals["NVIDIA_API_KEY"], "nvidia/nemotron-3-ultra-550b-a55b"))
        candidates.append(("NVIDIA NIM", "https://integrate.api.nvidia.com/v1/chat/completions", env_vals["NVIDIA_API_KEY"], "meta/llama-3.3-70b-instruct"))
    if env_vals.get("OPENROUTER_API_KEY"):
        candidates.append(("OpenRouter", "https://openrouter.ai/api/v1/chat/completions", env_vals["OPENROUTER_API_KEY"], "openai/gpt-4o-mini"))

    for prov, url, key, model in candidates:
        try:
            req = urllib.request.Request(
                url,
                data=json.dumps({
                    "model": model,
                    "messages": [{"role": "user", "content": prompt}],
                    "temperature": 0.2,
                    "max_tokens": 4096,
                }).encode(),
                headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json", "User-Agent": "Hermes/1.0"},
            )
            with urllib.request.urlopen(req, timeout=120) as r:
                resp = json.loads(r.read().decode())
            msg = resp["choices"][0]["message"]
            content = (msg.get("content") or msg.get("reasoning_content") or "").strip()
            if not content:
                raise RuntimeError("Empty response content")
            usage = resp.get("usage", {})
            out = Path(args.out)
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_text(f"<!-- Cold Cross-Vendor Reviewer: {model} via {prov} | usage={usage} -->\n\n{content}\n")
            print(f"COLD_REVIEW_OK: {model} via {prov} -> {out}")
            print(content[:1800])
            return 0
        except Exception as exc:
            print(f"SKIP {prov}/{model}: {exc}", file=sys.stderr)

    print("ERROR: All cross-vendor reviewers failed.", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
