---
name: qa-swarm-pilot
description: Explicit invocation only. Run the explicit, local synthetic-user QA pilot with healthy and false-save controls, independent read-only reviews, and artifact-backed pass/fail outcomes. Do not use as production QA or a security assessment.
disable-model-invocation: true
---

# QA swarm pilot

Use only when asked to run the pilot. Read [RUN.md](RUN.md) for setup and expected artifacts. Its deterministic runner has three lanes; **these are not three model agents**.

1. Run the contract tests and browser pilot in this skill directory. If Chromium is unavailable, run the HTTP pilot as a partial result and say browser was not tested.
2. When native subagents are available, before looking at their conclusions, explicitly launch two independent, read-only jobs: one maps `scripts/fixture.mjs` from interaction to state, the other reconstructs observed UI/API outcomes from the runner artifacts without reading the fixture source. Allow those two to run in parallel. Then use a fresh third subagent to review the discrepancies against the expected behavior and the deterministic gate. It receives the case and evidence, not a vote tally. Wait for terminal results. No shared state edits. No real credentials or targets.
3. Report deterministic and agent coverage separately. Agent failure, skipped work, missing viewport, invalid screenshot or unavailable tools cannot become green agent/browser coverage. Do not treat a synthetic run as a certification of another app or claim that three agent reviews ran from the runner's lane files alone.

No integration with battle-test's release gate yet. No installs outside the pilot folder, production targets, load tests, automatic fixes, issue writes, pushes or deployments initiated by this skill.
