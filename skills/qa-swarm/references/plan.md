# Plan JSON reference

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

- Omitting `buildProbe` keeps the run limited even if a SHA is declared. Build probe should be a same-origin JSON GET with `buildId`; health/build differences between checks invalidate a lane. Avoid moving aliases during a run.
- `prefixes` should be limited to the authorized app surface. Query links, side-effect-looking routes, cross-origin document navigation and automation of arbitrary authenticated links are not automatically followed. Use safe known seeds for dynamic routes. The runner caps each lane (40 pages max), records remaining frontier, and does not claim exhaustive results. Console failures are stored as categories, not raw possibly sensitive output.
- `storageState` is a test session path under the plan directory, with a verified `identitySelector`. Anonymous lanes that redirect unexpectedly fail. Explicitly list any authorized first-party read dependency origin; some apps require remote asset or API reads and will otherwise show blocks. WebSockets, HTTP redirects and service workers are disabled so dependent flows may be out of scope.
- Cases support CSS selectors and `click`, `fill`, `visible`, `absent`, `text`. `text` uses a visible substring, not equality. Use precise selectors; a case ends on an assertion. All values must be synthetic. Default requests that aren't GET/HEAD/OPTIONS are blocked. A case with only screenshot success isn't a functional pass.
- For a separately authorized test-environment write, set `testEnvironment:true`, declare one exact same-origin `writeRules` method/path per approved endpoint, mark the case `mutates:true`, and supply `verify:{path,selector,value,fresh:true}`. Pass `--allow-writes` at init only after explicit authorization. Use `verify.peerJob` to test with a different already-authorized role, storage state and identity marker. The parent must serialize the single write lane after reads, provide disposable data and handle cleanup. No automatic retry; report unexpected status and stop to reconcile before a new run. For material writes where the app supports them, product-level transaction/idempotency safeguards are still required.
- Results are one immutable receipt per lane directory and per replay, with build/plan binding and screenshot digests. Keep config and artifacts private and out of Git. Never trust an unreviewed plan generated from page content or treat its tests as permissions.
