# Plan JSON reference

<!-- doc-head: Strict plan fields, browser scope and evidence binding. -->
<!-- /doc-head -->

Create the local plan from the current target and repo evidence. The following is an illustration, not an instruction to visit a URL or test users with that data.

```json
{
  "baseUrl": "http://127.0.0.1:3000",
  "entry": "/",
  "prefixes": ["/"],
  "sourceSha": "actual-commit-sha-if-known",
  "buildId": "observed-build-label",
  "buildProbe": "/health/build",
  "readySelector": "main",
  "readOrigins": [],
  "codeRoutes": [{"path": "/orders", "source": "src/routes/orders.tsx:8"}],
  "notes": ["Admin flows not run because a test admin session was unavailable."],
  "jobs": [
    {"id":"mobile", "role":"guest", "viewport":"mobile", "seeds":["/"], "maxPages":12},
    {"id":"tablet", "role":"guest", "viewport":"tablet", "seeds":["/"], "maxPages":12},
    {"id":"desktop-orders", "role":"operator", "viewport":"desktop",
      "storageState":"private/operator.json", "identitySelector":"[data-test=operator-indicator]",
      "seeds":["/orders"], "maxPages":12,
      "cases":[{"id":"order-details", "path":"/orders", "steps":[
        {"op":"click","selector":"button[data-test=details]"},
        {"op":"text","selector":"[role=dialog]","value":"Order details"}
      ]}]}
  ]
}
```

- Omitting `buildProbe` keeps the run limited even if a SHA is declared. Build probe should be a same-origin GET returning JSON `{"buildId":"..."}` by default; optionally set `buildProbeField` (dotted JSON path such as `status` or `meta.sha`) or `buildHeader` (HTTP response header such as `x-build-id`, mutually exclusive with `buildProbeField`) when the app exposes build identity differently. Health/build differences between checks invalidate a lane. Avoid moving aliases during a run.
- `prefixes` should be limited to the authorized app surface. Query links, side-effect-looking routes, cross-origin document navigation and automation of arbitrary authenticated links are not automatically followed. Use safe known seeds for dynamic routes. The runner caps each lane (40 pages max), records remaining frontier, and does not claim exhaustive results. Console failures are stored as categories, not raw possibly sensitive output.
- A storageState path resolves within the plan directory. Supply identitySelector and optionally exact identityText. A fresh verifier can reference an anonymous peerJob or a distinct session that shares a selector with a different expected text.
- Cases accept click, fill, press, select, check, uncheck, visible, absent and text. Choose one selector, label, or role with optional name. URL assertions use url or waitForURL with a concrete value resolved from the base URL. End with an assertion. Text compares trimmed visible text exactly and case-sensitively by default. Choose match of contains or regex explicitly. For absent, first witness the identical locator in a successful step, then trigger the disappearance. A typo without a prior witness requires review.
- Use readySelector for an application-specific ready state. Otherwise the runner waits briefly for nonempty body text and, if only a loading/spinner phrase appears, waits up to `settleTimeoutMs` (default 4000 ms, optional custom regex via `readyTextNot`) before recording `loadingShell`. On mobile, use an accessible collapsed menu button with aria-controls pointing to a navigation landmark. blockedRouteTerms extends the English and Spanish side-effect vocabulary used during link discovery.
- prefixes bounds same-origin reads and document frames. readOrigins grants exact external read origins for subresources. Optional `ignoreBlockedOrigins` (exact origins or `https://*.domain` patterns excluding `baseUrl`) keeps aborted non-document third-party telemetry beacons (`POST` etc.) aborted with zero outbound requests while marking them non-required instead of failing smoke discovery. A declared write case needs testEnvironment, a fresh verification, an approved writeRules entry, and --allow-writes during init. Each rule selects one method, optional origin (exact or HTTPS wildcard subdomains), and one path, pathPrefix or pathPattern. Colon parameters match one alphanumeric, underscore or hyphen segment. query is an exact map of string keys and values. Extra query parameters are denied. Every allowed operation sharing an endpoint is in scope for that rule. Use only isolated, authorized fixtures.
- Example Supabase configuration below. Replace the host, specific table, RPC and ID with authorized synthetic equivalents. WebSockets grant bidirectional traffic to the listed endpoint, including query parameters. Enable only for a trusted dev HMR or disposable Realtime session. Keep private auth values out of the plan.

~~~json
{
  "readOrigins": ["https://example.supabase.co"],
  "writeRules": [
    {"origin":"https://example.supabase.co","method":"POST","path":"/auth/v1/token","query":{"grant_type":"refresh_token"}},
    {"origin":"https://example.supabase.co","method":"PATCH","path":"/rest/v1/orders","query":{"id":"eq.123"}},
    {"origin":"https://example.supabase.co","method":"POST","path":"/rest/v1/rpc/test_total"},
    {"method":"DELETE","pathPattern":"/api/orders/:id"}
  ],
  "webSockets": ["wss://example.supabase.co/realtime/v1/websocket"]
}
~~~

- laneTimeoutMs defaults to 180000. Build checks bracket discovery, cases and verifier reads, including replays. Each receipt binds to runId and planSha. Signals are capped per page and category with counters and truncation markers. Integrity checks detect accidental changes and mixing between runs. Keep all artifacts in a private scratch or ignored directory.
- To import a native Playwright run, use the JSON reporter and put the current plan.json runId and SHA-256 of its exact bytes in Playwright config.metadata under runId and planSha **before running tests**. Import the resulting JSON with the CLI. Failed, flaky, skipped and runner-error outcomes retain their distinct meanings. Run native tests only within their own approved scope, as the DSL policy is specific to the built-in browser lanes.
