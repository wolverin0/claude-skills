# Swarm briefs and closing evidence

<!-- doc-head: Worker inputs, terminal artifacts, agent completion and visual observations -->
The coordinator owns the plan and the run ledger. Give each worker its own lane.
<!-- /doc-head -->

| Worker | Required inputs | Return to coordinator |
|---|---|---|
| Source mapper | Checkout, revision and authorized source boundaries | Route, concrete seed, source path and line, expected behavior, role, uninspected surfaces |
| Browser explorer | Run directory, lane ID, target, identity, allowed operations, disposable fixture and stop conditions | Terminal receipt path, viewport, screenshots actually reviewed, visual observations, failed steps, blocked work |
| Verifier | Run directory, case ID, independent expected result, approved identity and fixture | Replay path, observed state and step, whether it agrees, unexplained differences, any build invalidation |

The [JSON Schema](agents.schema.json) defines the roster and review record.

Before dispatch, create `agents.json` in the run directory. Bind it to the run ID from plan.json. Record a real agent identifier only after launch and update status only on receipt of a terminal result. In serial mode use an empty roster. The browser verdict covers the scoped runner checks. Review the separate degraded flag before presenting swarm coverage.

~~~json
{
  "runId": "<run-id>",
  "mode": "native",
  "agents": [
    {"id": "<dispatch-id>", "role": "browser-explorer", "lane": "mobile", "status": "launched"}
  ],
  "visualReview": [
    {"lane": "mobile", "screenshot": "page-1.png", "reviewer": "<reviewer-id>", "observation": "The menu button overlaps the heading at 390 px."}
  ]
}
~~~

Use roles source-mapper, browser-explorer and verifier. Record status as launched, completed or blocked. Add one visualReview entry per screenshot actually opened. Tie the observation to the named file and viewport. Record what is visible, such as a clipped control or a legible dialog. An empty list means no visual review.

Case inventory uses passed, failed, blocked, skipped and pending. Pending covers work without a terminal case record. For the closing handoff attach the Markdown report, machine report, roster and specific evidence for open items. Report findings as confirmed only when the independent replay matches the original failure.
