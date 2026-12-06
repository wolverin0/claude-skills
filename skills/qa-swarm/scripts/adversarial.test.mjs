import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { normalizePlan, init } from './plan.mjs';
import { permits, actionableRoute, redirectMethod } from './policy.mjs';
import { record, severity, signals } from './browser.mjs';
import { report, markdown, importNative } from './report.mjs';
import { loadPlan, digest } from './common.mjs';
import { redact } from './runner.mjs';

const step = { op: 'visible', selector: 'main' };
const lane = { id: 'app', viewport: 'desktop', cases: [{ id: 'case', path: '/app', steps: [step] }] };
const raw = {
  baseUrl: 'http://localhost/app',
  prefixes: ['/app'],
  jobs: [lane],
  buildId: 'one',
  buildProbe: '/app/build',
  codeRoutes: [{ path: '/app/', source: 'routes.js' }],
};
test('unexpected fields, locator ambiguity and wrong types fail closed', () => {
  for (const conf of [
    { ...raw, typo: true },
    { ...raw, jobs: [{ ...lane, case: [] }] },
    { ...raw, jobs: [{ ...lane, cases: [{ ...lane.cases[0], mutates: 'true' }] }] },
    { ...raw, jobs: [{ ...lane, cases: [{ ...lane.cases[0], steps: [{ ...step, label: 'also' }] }] }] },
    { ...raw, readOrigins: null },
    { ...raw, testEnvironment: 'false' },
  ])
    assert.throws(() => normalizePlan(conf));
});
test('Spanish and English destructive routes and configured terms are excluded', () => {
  const plan = normalizePlan({ ...raw, blockedRouteTerms: ['custom-exit'] });
  for (const word of [
    'cerrar-sesion',
    'cerrar_sesión',
    'sign_out',
    'log-out',
    'salir',
    'eliminar',
    'borrar',
    'cancelar',
    'cancel',
    'pagar',
    'billing',
    'custom_exit',
  ])
    assert.equal(actionableRoute('/app/' + word + '/1', plan), null, word);
  assert.ok(actionableRoute('/app/orders', plan));
});
test('forms, all document frames, same-origin reads and external API rules share policy', () => {
  const plan = normalizePlan(
    {
      ...raw,
      testEnvironment: true,
      readOrigins: ['https://demo.supabase.co'],
      writeRules: [
        { method: 'POST', path: '/app/submit' },
        { method: 'DELETE', pathPattern: '/app/orders/:id' },
        {
          origin: 'https://*.supabase.co',
          method: 'PATCH',
          pathPrefix: '/rest/v1/orders',
          query: { id: 'eq.123' },
        },
      ],
    },
    true,
  );
  const can = (method, url, document = false) =>
    permits({ method, url: new URL(url, raw.baseUrl).href }, plan, true, document);
  assert.ok(can('POST', '/app/submit', true));
  assert.ok(!can('GET', '/private'));
  assert.ok(!can('GET', '/private', true));
  assert.ok(!can('GET', 'https://demo.supabase.co/a', true));
  assert.ok(can('DELETE', '/app/orders/72'));
  assert.ok(!can('DELETE', '/app/orders/72/sub'));
  assert.ok(can('PATCH', 'https://demo.supabase.co/rest/v1/orders?id=eq.123'));
  for (const target of [
    'https://other.com',
    'https://demo.supabase.co.attacker.test',
    'https://supabase.co',
  ])
    assert.ok(!can('PATCH', target + '/rest/v1/orders?id=eq.123'));
  assert.ok(!can('PATCH', 'https://demo.supabase.co/rest/v1/orders?id=eq.123&id=eq.2'));
  assert.equal(redirectMethod(303, 'POST'), 'GET');
  assert.equal(redirectMethod(307, 'POST'), 'POST');
});
test('signal caps are per page and preserve late severe events past the cap', () => {
  const one = signals(),
    two = signals();
  for (let i = 0; i < 100; i++) record(one, 'http', { status: 404 });
  record(one, 'http', { status: 503 });
  record(two, 'errors', 'uncaught-page-error');
  assert.ok(one.truncated);
  assert.equal(one.http.length, 80);
  assert.equal(severity(one), 'failed');
  assert.equal(severity(two), 'failed');
  assert.equal(two.truncated, false);
});
test('diagnostic text removes labeled secrets and authorization headers', () => {
  for (const value of [
    'password="short password"',
    'Bearer abc.123',
    'session_token: secret',
    'Cookie: session=abc',
    'api-key=sensitive',
  ])
    assert.equal(redact(value), '[redacted]');
});
async function seeded(t) {
  const root = await mkdtemp(join(tmpdir(), 'qa-proof-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'run'),
    config = join(root, 'config.json');
  await writeFile(config, JSON.stringify(raw));
  const plan = await init(config, dir);
  const { planSha } = await loadPlan(dir);
  const base = {
    terminal: true,
    runId: plan.runId,
    planSha,
    jobId: 'app',
    role: 'guest',
    viewport: 'desktop',
    replay: null,
  };
  const checks = (...phases) => phases.map((phase) => ({ phase, expected: 'one', observed: 'one' }));
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const row = {
    status: 'passed',
    signals: signals(),
    screenshot: 'case-case.png',
    screenshotSha: digest(png),
  };
  const receipt = {
    ...base,
    builds: checks('walk-start', 'walk-end'),
    remaining: [],
    pages: [{ ...row, status: 'observed', url: raw.baseUrl, visitedURL: raw.baseUrl }],
    cases: [
      { ...row, id: 'case', completedSteps: 1, steps: 1, builds: checks('case-start', 'case-end') },
    ],
  };
  const save = async (data, folder = 'app') => {
    const leaf = join(dir, folder);
    await mkdir(leaf, { recursive: true });
    await writeFile(join(leaf, row.screenshot), png);
    await writeFile(join(leaf, 'receipt.json'), JSON.stringify(data));
  };
  await save(receipt);
  return { dir, receipt, save, plan, planSha, root };
}
test('report reclassifies inconsistent passed receipts, including scope-blocked and layout', async (t) => {
  const { dir, receipt, save } = await seeded(t);
  receipt.pages[0].overflow = true;
  record(receipt.pages[0].signals, 'blocked', { required: false, errorKind: 'scope-blocked' });
  await save(receipt);
  assert.equal((await report(dir)).verdict, 'verified-scoped');
  record(receipt.cases[0].signals, 'errors', 'console-error');
  await save(receipt);
  const limited = await report(dir);
  assert.equal(limited.verdict, 'limited');
  assert.equal(limited.advisory.length, 1);
  record(receipt.cases[0].signals, 'http', { status: 500 });
  await save(receipt);
  assert.equal((await report(dir)).verdict, 'findings');
});
test('different run ID, missing case build proof or mismatched replay invalidates report', async (t) => {
  const { dir, receipt, save } = await seeded(t);
  await save({ ...receipt, runId: 'another' });
  assert.equal((await report(dir)).verdict, 'incomplete');
  receipt.cases[0].builds.pop();
  await save(receipt);
  assert.equal((await report(dir)).verdict, 'incomplete');
});
test('passing replay is inconclusive and invalidated replay never confirms', async (t) => {
  const { dir, receipt, save } = await seeded(t);
  const replay = structuredClone({ ...receipt, replay: 'case' });
  receipt.cases[0].status = 'failed';
  await save(receipt);
  await save(replay, 'replay-app-case');
  const r = await report(dir);
  assert.equal(r.verdict, 'limited');
  assert.equal(r.issues[0].confidence, 'inconclusive');
  await save({ ...replay, status: 'invalidated' }, 'replay-app-case');
  assert.equal((await report(dir)).verdict, 'incomplete');
});
test('native Playwright JSON binds to this run and exposes skipped and failed tests', async (t) => {
  const { dir, plan, planSha, root } = await seeded(t);
  const file = join(root, 'pw.json');
  const data = {
    config: { metadata: { runId: 'other', planSha } },
    errors: [],
    suites: [
      {
        specs: [
          { id: 'a', tests: [{ projectName: 'desktop', status: 'skipped' }] },
          { id: 'b', tests: [{ status: 'unexpected' }] },
        ],
      },
    ],
  };
  await writeFile(file, JSON.stringify(data));
  await assert.rejects(importNative(dir, file), /Unbound/);
  data.config.metadata.runId = plan.runId;
  await writeFile(file, JSON.stringify(data));
  await importNative(dir, file);
  const summary = await report(dir);
  assert.equal(summary.verdict, 'findings');
  for (const field of ['Verdict', 'Degraded', 'open', 'missingCodeRoutes', 'needs-review', 'skipped'])
    assert.ok(markdown(summary).includes(field));
});

test('agent completion and screenshot review are bound to the run and shown in the human report', async (t) => {
  const { dir, plan } = await seeded(t);
  const file = join(dir, 'agents.json');
  const roster = {
    runId: plan.runId,
    mode: 'native',
    agents: [{ id: 'worker', role: 'browser-explorer', status: 'launched', lane: 'app' }],
    visualReview: [
      {
        reviewer: 'reviewer',
        lane: 'app',
        screenshot: 'case-case.png',
        observation: 'Dialog fits at desktop width.',
      },
    ],
  };
  await writeFile(file, JSON.stringify(roster));
  assert.equal((await report(dir)).degraded, true);
  roster.agents[0].status = 'completed';
  await writeFile(file, JSON.stringify(roster));
  const summary = await report(dir);
  assert.equal(summary.degraded, false);
  assert.ok(markdown(summary).includes('Dialog fits at desktop width.'));
  roster.visualReview[0].screenshot = 'unknown.png';
  await writeFile(file, JSON.stringify(roster));
  await assert.rejects(report(dir), /visual review/);
});

test('ignoreBlockedOrigins, buildProbeField, buildHeader and loadingShell reporting validate strictly', async (t) => {
  const sameOriginConf = { ...raw, ignoreBlockedOrigins: ['http://localhost'] };
  await assert.rejects(
    (async () => {
      const root = await mkdtemp(join(tmpdir(), 'qa-ignore-same-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const config = join(root, 'config.json');
      await writeFile(config, JSON.stringify(sameOriginConf));
      return init(config, join(root, 'run'));
    })(),
    /same-origin/,
  );

  const { buildProbe: _bp, buildId: _bi, ...noProbe } = raw;
  for (const bad of [
    { ...raw, buildProbe: '/app/b', buildId: '1', buildProbeField: '__proto__.polluted' },
    { ...raw, buildProbe: '/app/b', buildId: '1', buildProbeField: 'a.constructor' },
    { ...raw, buildProbe: '/app/b', buildId: '1', buildProbeField: 'ok', buildHeader: 'x-build' },
    { ...noProbe, buildProbeField: 'status' },
    { ...noProbe, buildHeader: 'x-build' },
  ]) {
    const root = await mkdtemp(join(tmpdir(), 'qa-probe-bad-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const config = join(root, 'config.json');
    await writeFile(config, JSON.stringify(bad));
    await assert.rejects(init(config, join(root, 'run')));
  }

  const root = await mkdtemp(join(tmpdir(), 'qa-ignore-ok-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config.json');
  await writeFile(
    config,
    JSON.stringify({
      ...raw,
      ignoreBlockedOrigins: ['https://*.ingest.us.sentry.io', 'https://telemetry.example.org'],
    }),
  );
  const plan = await init(config, join(root, 'run'));
  assert.equal(plan.ignoreBlockedOrigins.length, 2);
  assert.equal(permits({ url: 'https://o123.ingest.us.sentry.io/api/1/envelope/', method: 'POST' }, plan, false, false), false);

  const { dir, receipt, save } = await seeded(t);
  receipt.pages[0].loadingShell = true;
  await save(receipt);
  const rep = await report(dir);
  assert.equal(rep.advisory.some((a) => a.category === 'loading'), true);
  assert.equal(rep.open.some((o) => o.includes('loading spinner')), true);
});
