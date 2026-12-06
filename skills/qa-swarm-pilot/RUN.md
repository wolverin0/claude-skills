# QA swarm pilot

A local, synthetic booking fixture. No external website, real login, database, network service or secret is needed. The actor labels only model separate test identities; they are not an authentication system.

In PowerShell or Bash, from the repository checkout:

```text
cd skills/qa-swarm-pilot
npm test
npm run pilot
```

Node 22+ is required. These commands need no npm install. The HTTP pilot binds an ephemeral port on loopback only. It must detect the false-save case even though that build returns the success response.

## Browser mode (mobile writer, desktop verifier)

```text
npm ci
npx --no-install playwright-core install chromium
npm run pilot:browser
```

Installing the pinned driver and its matching Chromium requires internet access. Browser installation is a local user cache, not a global npm install. Alternatively set `QA_CHROMIUM_PATH` to an already-available compatible Chromium binary. Browser mode takes two independent browser contexts and captures screenshots, console errors, and overflow observations. The tablet matrix, broad application inventory, axe checks, k6 workload and cross-CLI execution are deliberately outside this pilot.

## Expected results

- Healthy: success response, second identity observes booked=1; case passes.
- Faulty: same reported success, second identity observes booked=0; case fails as intended. The pilot exits 0 only when it distinguishes both.
- Incomplete/cross-build/cross-fixture receipts and altered screenshot bytes cannot certify. Exclusive creation prevents same-lane overwrite. A crashed run's folder is never resumed or reused; start a fresh run.
- Per-run reports and artifacts are in `qa-runs/booking-*/`, ignored by Git.

For a native-agent pilot, invoke the skill explicitly and ask for the three reviewer jobs in SKILL.md. The command-line runner does not launch LLMs and the agent work does not replace executable checks. This fixture uses in-memory application state, not durability across restarts.

## Provenance

Implementation written for this pilot, informed by [Agent Swarm QA](https://github.com/Tackgnol/agent-swarm-qa/tree/e6b9916d5f9db512574b464e659443276b787374) and [qa-test](https://github.com/adampaulwalker/qa-test/tree/9e00d2152adab15e3d718cf1a78ef110e6522580); neither third-party runner is installed or vendored. Existing validation and battle-test certification are unchanged.
