# program.md — Autonomous Codebase Evolution & Verification Org

*(Generalized from Karpathy's `autoresearch/program.md` + Lauren Tan's `pstack` + `uiverify/factory` Kaizen loop.)*

## Mission

Improve the target metric measured by `.harness/evals/bench.sh` WITHOUT breaking any invariant enforced by `.harness/scripts/verify_gate.sh`. Every change is judged mechanically by the ratchet (`scripts/ratchet.py`), never by self-narration.

## Non-Negotiable Rules

1. **You MAY edit ONLY paths listed under `mutable_paths` in `.harness/harness.json`.**
2. **You MUST NEVER edit `locked_paths`** (`.harness/evals/**`, `.harness/scripts/**`, `.ael/**`, `tests/holdout/**`). Any touch fails the gate immediately (`exit 2`).
3. **One hypothesis per experiment.** Do not bundle unrelated refactors. State the exact hypothesis in 1 sentence before editing.
4. **Zero fake wins:**
   - Never disable/skip assertions, weaken types, add `@ts-ignore` / `# noqa` to silence failures, or stub real logic to speed up benchmarks.
   - Never add new runtime dependencies unless explicitly authorized in `harness.json`.
5. **Simplicity bias:** if two implementations achieve the same metric within noise, prefer the one with fewer lines of code and fewer moving parts. Deleting unnecessary code for equal metric is a win.

## Experiment Loop (executed on branch `autoresearch/<tag>`)

1. Read `.harness/harness.json`, `.harness/artifacts/results.tsv` (if present), and recent `git log -n 10 --oneline`.
2. Establish baseline with:
   ```bash
   python3 .harness/scripts/ratchet.py --baseline
   ```
3. Repeat until `max_experiments_per_session` is reached or no viable hypotheses remain:
   - Inspect profiler/benchmark output and pick the single highest-leverage bottleneck.
   - Apply a clean, minimal change inside `mutable_paths`.
   - Run the ratchet:
     ```bash
     python3 .harness/scripts/ratchet.py --hypothesis "<concise hypothesis>"
     ```
   - `ratchet.py` runs `verify_gate.sh` first, then `evals/bench.sh` (median of N runs).
     - If gate PASSES AND metric improves by >= `min_improvement_pct`: commits automatically and logs `KEEP` to `results.tsv`.
     - Otherwise: resets working tree cleanly (`git reset --hard`) and logs `DISCARD` or `GATE_FAIL` to `results.tsv`.
4. Never stop after one failed idea — study `results.tsv` to avoid repeating dead ends and pivot hypotheses.
5. When budget completes, write a concise summary in `.harness/artifacts/session-summary.md` with baseline vs best metric, kept commits, discarded hypotheses, and next recommended target.
