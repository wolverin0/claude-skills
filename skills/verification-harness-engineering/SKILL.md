---
name: verification-harness-engineering
description: "Use when building agent verification harnesses, locked anti-tampering gates, concurrent @anomaly/tear model tests, or Pareto autoresearch ratchets."
license: MIT
metadata:
  version: "2.0.0"
  author: "Jarvis"
  tags: [verification, harness, dark-factory, tear, dst, pbt, autoresearch, rsi, evals]
  related_skills: [tdd-workflow, validation]
---

# Verification Harness Engineering

Build and calibrate the outer verification, anti-tampering, browser smoke, cross-vendor review, and Pareto autoresearch layer around coding agents. Follow the Goldilocks law: keep the **inner agent loop thin** and make the **outer harness hard and deterministic**.

## Quick Bootstrap (Linux & Windows)

1. Isolate the pilot on a dedicated branch/worktree with remote push disabled (`git remote set-url --push origin DISABLED`).
2. Bootstrap any TS/Vite/Node/Python repo in one command:
   ```bash
   python3 scripts/init_harness.py /path/to/repo --mode observe
   ```
   - Detects stack automatically (for Python, probes `sys.executable -m pytest` — never `shutil.which('pytest')`, which can point to a different venv — and falls back to `unittest`).
   - Adds `!.harness/scripts/**` and `!.harness/evals/**` overrides in `.gitignore` so legacy wildcards (`verify_*`, `smoke_*`) never hide harness files in git worktrees.
   - Scaffolds an **External Holdout** directory outside the repo checkout (`~/.harness-holdouts/<repo>/`).

## Procedure

### 1. Measure Baseline & Prove Blind Spots
1. Capture a baseline JSON: markdown/skill footprint (files, bytes, est. tokens, ALL-CAPS boosters), existing check timings, and target build/runtime metrics.
2. Plant 2–3 realistic synthetic bugs (e.g. pricing corruption, disabled webhook replay window, role fail-open default), run existing tests to record CAUGHT vs ESCAPED, then revert with `git checkout --`.

### 2. Unhobble Prose & Enforce Boundaries
1. Apply `references/unhobbling-checklist.md`: delete dead archive `.md`, prune colliding or ghost-MCP skills, strip ALL-CAPS boosters, and convert enforceable rules into `.ael/boundaries.json` or tests.
2. Start `.harness/harness.json` in `HARNESS_MODE=observe`, then flip to `enforce`:
   - Lock evals, harness scripts, `.ael/`, and security/DST tests under `locked_paths` (any edit fails `exit 2` unless `HARNESS_ARCHITECT=1`).
   - Enforce `allow_skipped_tests: false`, `test_retries: 0`, secret scanning, and diff-scoped fast checks (`py_compile`, `bash -n`, `eslint --quiet` strictly on touched files so legacy debt never blocks fast feedback).
3. Adversarially test `scripts/verify_gate.sh` against a locked-file touch, `test.skip` / `@pytest.mark.skip`, and a synthetic secret token; confirm `exit 2` and revert.

### 3. Independent Oracles (`@anomaly/tear` + Browser Smoke + External Holdout)
1. For stateful/concurrent flows (webhooks, offline queues, inventory deduction), write a model test (`*.tear.ts`) or PBT (`@anomaly/tear/pbt/node`) following `references/tear-patterns.md`:
   - Drive real code with `concurrency: 2`; mock only external network boundaries.
   - API traps: `@anomaly/tear/mbt` `expect()` uses `.toEqual(...)` (not `.toBe(...)`); `propTest(name, () => property(...))` requires a thunk and rejects `{ runs }` in `AdapterTestOptions`.
   - Prove failure with `--plant-bug`, confirm shrinking, and replay the `tpbt1_...` token. If `tear` uncovers a real production concurrency bug, replay and report it — do not mask it (mark with `knownBug` only until fixed).
2. For web/Vite builds, run `scripts/smoke_browser.mjs` against `vite preview` (desktop + mobile 375px: HTTP <400, 0 `pageerror`, 0 failed lazy chunks, 0px mobile overflow).
3. Keep acceptance checks in the external holdout outside the repo so builders cannot inspect or weaken them.

### 4. Profiler-Guided Pareto Autoresearch Ratchet
1. Create an isolated worktree on `autoresearch/<tag>` with a frozen `.harness/evals/bench.*` emitting strict JSON + `.harness/artifacts/profiler-last.json`.
2. Run one hypothesis per step through `scripts/ratchet.py --hypothesis "..." --holdout <path>`:
   - Runs `verify_gate.sh` first, then frozen eval, then external holdout.
   - Accepts `KEEP` (primary improves >= `min_improvement_pct`) OR `KEEP_PARETO` (primary holds within `max_primary_drift_pct` and a secondary metric improves >= `secondary_min_improvement_pct` without secondary regressions); otherwise mechanically `DISCARD`s (`git reset --hard`) and logs to `results.tsv`.

### 5. Cold Cross-Vendor Review & Kaizen
1. Run `scripts/cold_review.py --base <sha>` using a different model vendor (set `max_tokens>=4096` and fall back to `reasoning_content` if reasoning models return empty `content`), feeding ONLY git diff, `proof-bundle.json`, `results.tsv`, and `harness-issues.jsonl`.
2. Log environment/tooling blockers via `scripts/report_harness_issue.py` and promote recurring misses into mechanical gates, never bloated prose.

## Bundled Assets
- `scripts/init_harness.py`, `scripts/verify_gate.sh`, `scripts/ratchet.py`, `scripts/check_ael_boundaries.mjs`, `scripts/smoke_browser.mjs`, `scripts/cold_review.py`, `scripts/report_harness_issue.py`
- `templates/harness.json`, `templates/boundaries.json`, `templates/program.md`, `templates/bench-vite.sh`, `templates/bench-python.py`
- `references/tear-patterns.md`, `references/unhobbling-checklist.md`

<!-- SKILLOPT_PROTECTED_START: slow-lessons -->
## Slow Lessons (Protected Invariants)
- Never bypass protected agent-instruction approval gates (`AGENTS.md`, `CLAUDE.md`, `SOUL.md`) via terminal/shell fallback; emit a proposed sibling file if approval times out.
- Never allow a builder agent to grade its own work or modify `locked_paths` / external holdout suites without explicit `HARNESS_ARCHITECT=1` human authorization.
- Never deploy unverified pilot changes directly to `main` or production; disable remote push URLs (`git remote set-url --push origin DISABLED`) in sandboxes.
- Goldilocks law: strip inner-loop prompt bloat, ALL-CAPS boosters, per-tool reviewers, and ghost-MCP rituals; harden outer deterministic oracles and profiler-backed ratchets.
<!-- SKILLOPT_PROTECTED_END: slow-lessons -->
