# Unhobbling & Prose-to-Code Audit Checklist

Based on Anthropic *Unhobbling Agent Harnesses* (2026-12), *How Claude Code Thinks About Verification* (2026-11), and `@poteto` / `@ram4_dev`:

1. **Inventory markdown surface:** count root `.md`, `.claude/rules/`, `.claude/skills/`, and `.planning/` files (LOC, bytes, estimated tokens, ALL-CAPS boosters `IMPORTANT|MUST|CRITICAL|NEVER|ALWAYS|MANDATORY`).
2. **Classify into 4 buckets:**
   - **Delete (git is the archive):** completed audit reports, superseded roadmaps, stale snapshots.
   - **Prune colliding / ghost-tool skills:** overlapping review/audit skills and instructions for MCPs not installed in the runtime.
   - **Promote to code:** auth fail-closed defaults, forbidden imports, secret prefix guards -> `.ael/boundaries.json`, ESLint rules, or unit/security tests.
   - **Keep minimal human-judgment prose (<120 lines):** only rules a machine cannot check.
3. **Avoid costly inner-loop crutches:**
   - Per-tool-call reviewer agent (+89% cost, 0% accuracy) -> replace with ONE end-of-run `verify_gate.sh` + cold cross-vendor review.
   - Forced specialist sub-agent delegation (+55% cost) -> keep single builder + skills.
   - Verification rituals in prompts (+23% cost) & ALL-CAPS boosters (+11% cost) -> remove.
4. **Roll out new gates safely:** start in `HARNESS_MODE=observe`, collect real evidence + log environment blockers in `harness-issues.jsonl`, then flip to `enforce`.
