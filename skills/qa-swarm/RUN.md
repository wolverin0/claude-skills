# Run QA Swarm

<!-- doc-head: Node setup, CLI invocation and verification -->
Requires Node 20+ and Chromium. Use a private run directory and synthetic accounts.
<!-- /doc-head -->

Invoke $qa-swarm in Codex or /qa-swarm in Claude Code with the authorized checkout, preview and scope. Read references/plan.md before enabling writes.

From the skill directory, install the version pinned in the included package-lock.json and run the local suites.

~~~sh
npm ci
npx --no-install playwright-core install chromium
npm test
npm run test:browser
npm run test:pilot
~~~

The browser suite includes a synthetic headed login. On a headless Linux host run it with xvfb-run -a npm run test:browser.

For a copied skill, the runner also resolves playwright-core or playwright from the current app checkout. To keep dependencies entirely outside the skill, install playwright-core@1.57.0 in a separate npm prefix, set QA_PLAYWRIGHT_ROOT to that prefix and QA_CHROMIUM_PATH to a compatible Chromium executable. The pilot stores both synthetic controls under the system temporary directory.

~~~sh
node scripts/qa.mjs login http://localhost:3000 private/test-session.json
node scripts/qa.mjs init plan.json /private/run-001
node scripts/qa.mjs run /private/run-001 desktop
node scripts/qa.mjs replay /private/run-001 desktop case-id
node scripts/qa.mjs import /private/run-001 playwright-results.json
node scripts/qa.mjs report /private/run-001 /private/report.json
node scripts/qa.mjs report /private/run-001 /private/summary.md
~~~

Login is interactive in a headed browser. Create the private parent directory first. The file contains reusable credentials and may include PII. Keep it outside Git or under an ignored path and pass only its relative path to the plan.

For a failed discovery page, replay its report-provided replayId (for example @page-1) in place of case-id. The replay uses one read-only seed and a fresh browser.

Use a fresh directory per run and a separate file per report. Exit 1 means findings and exit 2 means incomplete or invalid. Exit 0 includes limited coverage. Read open items, missing routes, agent completion and the visual review alongside the verdict. A source or build hash detects accidental mixups only. A local writer with access to all artifacts can fabricate them.
