# Run QA Swarm

Open Codex or Claude Code in an app checkout. The skill may reside in a separate checkout. If not registered in your CLI's skills directory, explicitly point the agent at its SKILL.md:

> Leé /ruta/claude-skills/skills/qa-swarm/SKILL.md. Ejecutá el workflow completo sobre este repo y mi preview autorizado en http://localhost:3000. Usá subagentes nativos para mapear el código, explorar la app y verificar hallazgos. Primero en lectura sin escrituras. Armá vos el plan y corré las pruebas; no me des solo una lista de comandos.

If registered, invoke `/qa-swarm` in Claude Code or `$qa-swarm` in Codex with the same target and scope. Setup is local to this skill, not a global install:

```text
cd skills/qa-swarm
npm ci
npx --no-install playwright-core install chromium
npm test
npm run test:browser
```

The integration test is self-contained. The actual skill audits your chosen app, not that integration fixture. You can use a compatible preinstalled Chromium with `QA_CHROMIUM_PATH`. In PowerShell set it with `$env:QA_CHROMIUM_PATH = 'C:\path\to\chrome.exe'`.

## What happens during a real run

The agent writes a plan, runs `init`, and assigns independent jobs to native subagents. Each browser job visits routes, follows in-scope links, snapshots visible UI, takes screenshots and executes declarative flow assertions. The verifier repeats qualifying non-mutating failures in a fresh browser instance. The parent produces the consolidated result. This all happens in the invocation; no additional code implementing the workflow is needed. Protected apps still require legitimate test sessions; domain-specific expected behavior needs evidence or a user decision.

## Manual runner (optional)

```text
node scripts/qa.mjs init /path/to/plan.json /path/to/run-001
node scripts/qa.mjs run /path/to/run-001 mobile
node scripts/qa.mjs run /path/to/run-001 desktop
node scripts/qa.mjs replay /path/to/run-001 desktop case-id
node scripts/qa.mjs report /path/to/run-001 /path/to/report.json
```

Use a fresh run path each time. Existing lane directories cannot be overwritten. Exit 1 from report means at least one finding; exit 2 means incomplete or invalid. Exit 0 can still mean limited coverage: read `verdict`, `open`, `issues` and `missing`. Paths, screenshots and traces may contain test data; keep them local. The runner is browser-level scope enforcement, not an OS sandbox or application security certificate.
