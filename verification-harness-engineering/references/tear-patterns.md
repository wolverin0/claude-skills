# @anomaly/tear Patterns & API Traps

## Layer Selection
- **Pure rule over single input** (pricing, rounding, parsers, serializers): `@anomaly/tear/pbt/node` (or `/vitest`, `/jest`, `/bun`) inside the repo's existing unit runner.
- **Stateful or concurrent flows** (webhooks, offline queues, stock deductions, double-claims, out-of-order deliveries): `@anomaly/tear/mbt` model test (`*.tear.ts`) executed via `tear test --runs 200 --concurrency 2` (requires Bun on `PATH`).

## Verified API Rules (`@anomaly/tear` 0.3.x)
1. **MBT assertions:** `@anomaly/tear/mbt`'s `expect(actual, label)` uses `.toEqual(expected)` — NOT `.toBe(...)`.
2. **Node PBT adapter:** `propTest(name, () => property(gen.tuple(g1, g2), ([a, b]) => { ... }))` takes a **thunk returning a `Property`**, and `AdapterTestOptions` does NOT accept `{ runs }` (omit options or use the property's own config).
3. **Never write a shadow re-implementation:** drive the real handler/service and stand in ONLY at external network boundaries (HTTP `fetchFn`, DB proxy, clock `nowMs`). Yield a microtask (`await Promise.resolve()`) inside boundary mocks so `concurrency: 2` genuinely interleaves async calls.
4. **Always prove the oracle can fail:** include a `bug: "<name>"` mode in the host, run `tear test <file> --plant-bug --runs 50`, confirm shrinking to minimal steps, and replay the emitted `tpbt1_...` token once before trusting a green run.
