import assert from 'node:assert/strict';
import { join } from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { severity, signalProblem } from './browser.mjs';
import { saveNew, encode, digest, json, loadPlan, url } from './common.mjs';
async function validateImage(leaf, row) {
  if (!row.screenshot) return false;
  if (!/^(?:page-[1-9][0-9]*|(?:case|verify)-[a-z0-9_-]+)\.png$/i.test(row.screenshot)) return false;
  const p = join(leaf, row.screenshot);
  if (!(await lstat(p)).isFile()) return false;
  const bytes = await readFile(p);
  return (
    bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' && digest(bytes) === row.screenshotSha
  );
}

function binding(receipt, plan, planSha, job, replay) {
  assert.ok(
    typeof plan.runId === 'string' &&
      receipt.runId === plan.runId &&
      receipt.planSha === planSha &&
      receipt.terminal === true &&
      receipt.jobId === job.id &&
      receipt.role === job.role &&
      receipt.viewport === job.viewport &&
      receipt.replay === replay,
    'Unbound receipt',
  );
}
function builds(row, plan, phases) {
  if (!plan.buildProbe) return;
  assert.deepEqual(
    row.builds.map((b) => b.phase),
    phases,
    'Missing build checks',
  );
  assert.ok(
    row.builds.every((b) => b.expected === plan.buildId && b.observed === plan.buildId && !b.errorKind),
    'Build mismatch',
  );
}
async function assess(leaf, row) {
  for (const item of [row, row.verifier].filter(Boolean)) {
    if (item.screenshot) assert.ok(await validateImage(leaf, item), 'Screenshot mismatch');
  }
  if (!['passed', 'observed', 'failed', 'needs-review', 'blocked', 'skipped'].includes(row.status))
    throw Error('Unexpected receipt status');
  if (['passed', 'observed'].includes(row.status))
    assert.ok(row.screenshot && row.signals, 'Missing browser evidence');
  const levels = [severity(row.signals), severity(row.verifier?.signals)];
  if (levels.includes('failed')) row.status = 'failed';
  else if (levels.includes('needs-review') && ['observed', 'passed'].includes(row.status))
    row.status = 'needs-review';
  row.problem ??= signalProblem(row);
}
function signature(row) {
  const signals = [row.signals, row.verifier?.signals].filter(Boolean);
  return JSON.stringify([
    row.problem,
    row.completedSteps,
    row.expectation,
    row.verifier?.observed,
    ...signals.map((s) => [s.errors, s.errorFingerprints, s.http.filter((r) => r.status >= 500)]),
  ]);
}
function caseBuilds(row, test, plan) {
  if (row.status === 'blocked') return;
  if (row.status === 'passed') {
    assert.equal(row.completedSteps, test.steps.length, 'Incomplete assertions');
    assert.equal(row.steps, test.steps.length, 'Step count differs from plan');
    assert.ok(!test.verify || row.verifier, 'Missing verifier evidence');
  }
  const verified = row.verifier || (row.status === 'passed' && test.verify);
  builds(row, plan, ['case-start', ...(verified ? ['verify-start', 'verify-end'] : []), 'case-end']);
}
async function optionalFile(file) {
  try {
    return await json(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
export async function importNative(dir, file) {
  const { plan, planSha } = await loadPlan(dir);
  const data = await json(file);
  assert.ok(
    data.config?.metadata?.runId === plan.runId && data.config.metadata.planSha === planSha,
    'Unbound Playwright JSON',
  );
  const items = [];
  function visit(suite) {
    for (const spec of suite.specs ?? [])
      for (const test of spec.tests) {
        const status = {
          expected: 'passed',
          unexpected: 'failed',
          flaky: 'needs-review',
          skipped: 'skipped',
        }[test.status];
        assert.ok(status, 'Unknown native result');
        items.push({ item: spec.id, lane: test.projectName || 'native', status });
      }
    for (const child of suite.suites ?? []) visit(child);
  }
  assert.ok(Array.isArray(data.errors), 'Missing Playwright errors array');
  visit(data);
  assert.ok(items.length, 'Empty Playwright report');
  await saveNew(
    join(dir, 'native.json'),
    encode({ runId: plan.runId, planSha, items, errors: data.errors.length }),
  );
}
export async function report(dir) {
  const { plan, planSha } = await loadPlan(dir);
  const receipts = [],
    missing = [],
    issues = [],
    open = [],
    advisory = [],
    invalidated = [],
    inventory = [];
  for (const job of plan.jobs) {
    const leaf = join(dir, job.id);
    try {
      const rec = await json(join(leaf, 'receipt.json'));
      binding(rec, plan, planSha, job, null);
      if (rec.status === 'invalidated') {
        invalidated.push(job.id);
        receipts.push(rec);
        continue;
      }
      assert.deepEqual(
        rec.cases.map((c) => c.id),
        job.cases.map((c) => c.id),
        'Case coverage differs',
      );
      assert.ok(rec.pages.length && rec.pages.length <= job.maxPages, 'Missing page evidence');
      builds(rec, plan, ['walk-start', 'walk-end']);
      for (const row of [...rec.pages, ...rec.cases]) {
        await assess(leaf, row);
        const item = row.url ?? row.id;
        if (row.overflow)
          advisory.push({ lane: job.id, item, category: 'layout', observation: 'horizontal overflow' });
        if (row.loadingShell) {
          advisory.push({ lane: job.id, item, category: 'loading', observation: 'page remained on loading spinner' });
          open.push(job.id + '/' + item + ': page remained on loading spinner');
        }
        if (row.truncated || row.signals?.truncated || row.verifier?.signals?.truncated)
          open.push(job.id + '/' + item + ': evidence truncated');
        if (row.id)
          caseBuilds(
            row,
            job.cases.find((c) => c.id === row.id),
            plan,
          );
        if (['observed', 'passed'].includes(row.status)) continue;
        const issue = {
          item,
          lane: job.id,
          status: row.status,
          errorKind: row.problem?.errorKind,
          confidence: 'unconfirmed',
        };
        issues.push(issue);
        if (row.status !== 'failed') continue;
        const replayId = row.id ?? '@page-' + (rec.pages.indexOf(row) + 1);
        issue.replayId = replayId;
        const test = job.cases.find((c) => c.id === row.id);
        if (test?.mutates) {
          open.push(job.id + '/' + row.id + ': reset fixture before repeating');
          continue;
        }
        const replayDir = join(dir, 'replay-' + job.id + '-' + replayId);
        const replay = await optionalFile(join(replayDir, 'receipt.json'));
        if (!replay) {
          open.push(job.id + '/' + replayId + ': replay unavailable');
          continue;
        }
        binding(replay, plan, planSha, job, replayId);
        if (replay.status === 'invalidated') {
          invalidated.push(job.id + '/' + replayId + ' replay');
          issue.replay = 'invalidated';
          issue.replayProblem = replay.problem ?? replay.cases[0]?.problem;
          continue;
        }
        let repeat;
        if (row.id) {
          assert.equal(replay.cases.length, 1);
          repeat = replay.cases[0];
          assert.equal(repeat.id, row.id);
          caseBuilds(repeat, test, plan);
        } else {
          builds(replay, plan, ['walk-start', 'walk-end']);
          assert.equal(replay.pages.length, 1);
          repeat = replay.pages[0];
          assert.equal(repeat.url, row.url);
        }
        await assess(replayDir, repeat);
        issue.replay = repeat.status;
        if (
          repeat.status === 'failed' &&
          row.screenshot &&
          repeat.screenshot &&
          !row.verifier?.captureError &&
          !repeat.verifier?.captureError &&
          signature(row) === signature(repeat)
        )
          issue.confidence = 'confirmed';
        else {
          issue.confidence = 'inconclusive';
          open.push(job.id + '/' + replayId + ': replay disagreed');
        }
      }
      if (rec.remaining.length) open.push(job.id + ': browser frontier incomplete');
      receipts.push(rec);
    } catch {
      missing.push(job.id);
    }
  }
  for (const job of plan.jobs)
    for (const test of job.cases) {
      const status = receipts
        .find((rec) => rec.jobId === job.id)
        ?.cases.find((row) => row.id === test.id)?.status;
      inventory.push({
        lane: job.id,
        item: test.id,
        status: !status
          ? 'pending'
          : ['needs-review', 'invalidated'].includes(status)
            ? 'blocked'
            : status,
      });
    }
  const normalize = (path) => path.replace(/\/+$/, '') || '/';
  const visited = new Set();
  for (const receipt of receipts) {
    const observations = [
      ...(receipt.pages ?? []),
      ...receipt.cases.flatMap((row) => [row, row.verifier]),
    ];
    for (const row of observations) {
      if (!row?.visitedURL) continue;
      for (const raw of [row.visitedURL, row.requestedURL ?? row.url].filter(Boolean))
        visited.add(normalize(url(raw).pathname));
    }
  }
  const missingCodeRoutes = plan.codeRoutes.filter((r) => !visited.has(normalize(r.path)));
  if (missingCodeRoutes.length) open.push('Code-declared routes not visited.');
  if (!plan.codeRoutes.length) open.push('Code inventory unavailable.');
  if (!plan.buildProbe) open.push('No independent build probe.');
  if (!inventory.length) open.push('No planned cases.');
  open.push(...plan.notes);
  const native = await optionalFile(join(dir, 'native.json'));
  if (native) {
    assert.ok(native.runId === plan.runId && native.planSha === planSha, 'Unbound native results');
    if (native.errors) invalidated.push('native runner errors');
    inventory.push(
      ...native.items.map((item) => ({
        ...item,
        status: item.status === 'needs-review' ? 'blocked' : item.status,
      })),
    );
    issues.push(...native.items.filter((item) => item.status !== 'passed'));
  }
  const roster = await optionalFile(join(dir, 'agents.json'));
  if (roster) {
    assert.ok(
      roster.runId === plan.runId &&
        ['native', 'serial'].includes(roster.mode) &&
        Array.isArray(roster.agents) &&
        Array.isArray(roster.visualReview),
      'Invalid agent roster',
    );
    assert.equal(new Set(roster.agents.map((a) => a.id)).size, roster.agents.length, 'Duplicate agent');
    for (const agent of roster.agents)
      assert.ok(
        typeof agent.id === 'string' &&
          agent.id.length &&
          ['launched', 'completed', 'blocked'].includes(agent.status) &&
          ['source-mapper', 'browser-explorer', 'verifier'].includes(agent.role),
        'Invalid agent',
      );
    const images = new Set(
      receipts.flatMap((r) =>
        [...(r.pages ?? []), ...r.cases].flatMap((row) =>
          [row.screenshot, row.verifier?.screenshot].filter(Boolean).map((name) => r.jobId + '/' + name),
        ),
      ),
    );
    for (const review of roster.visualReview)
      assert.ok(
        images.has(review.lane + '/' + review.screenshot) &&
          typeof review.reviewer === 'string' &&
          review.reviewer.trim() &&
          typeof review.observation === 'string' &&
          review.observation.trim(),
        'Invalid visual review record',
      );
    if (roster.agents.some((a) => a.status !== 'completed')) open.push('Agent work outstanding.');
  }
  const degraded =
    !roster ||
    roster.mode === 'serial' ||
    !roster.agents.length ||
    roster.agents.some((a) => a.status !== 'completed');
  const verdict =
    missing.length || invalidated.length
      ? 'incomplete'
      : issues.some((i) => i.status === 'failed' && i.confidence !== 'inconclusive')
        ? 'findings'
        : issues.length || open.length
          ? 'limited'
          : 'verified-scoped';
  return {
    verdict,
    runId: plan.runId,
    planSha,
    scope: 'planned browser jobs only',
    declaredSourceSha: plan.sourceSha,
    degraded,
    agents: roster?.agents ?? [],
    visualReview: roster?.visualReview ?? [],
    inventory,
    advisory,
    open,
    missing,
    invalidated,
    missingCodeRoutes,
    issues,
    receipts,
  };
}
function cell(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\|\[\]\x60*_!#]/g, (char) => '\\' + char)
    .replace(/[\r\n]+/g, ' ');
}
function table(title, rows, columns) {
  if (!rows.length) return '## ' + title + '\n\nNone';
  return [
    '## ' + title,
    '',
    '| ' + columns.join(' | ') + ' |',
    '| ' + columns.map(() => '---').join(' | ') + ' |',
    ...rows.map((row) => '| ' + columns.map((key) => cell(row[key])).join(' | ') + ' |'),
  ].join('\n');
}
export function markdown(result) {
  const list = (title, values) =>
    '## ' + title + '\n\n' + (values.length ? values.map((v) => '- ' + cell(v)).join('\n') : 'None');
  return (
    [
      '# QA swarm report',
      'Verdict: **' + result.verdict + '**',
      'Degraded: ' + result.degraded,
      list('open', result.open),
      table('missingCodeRoutes', result.missingCodeRoutes, ['path', 'source']),
      table(
        'needs-review',
        result.issues.filter((i) => i.status === 'needs-review'),
        ['lane', 'item', 'errorKind'],
      ),
      list('Missing lanes', result.missing),
      list('Invalidated work', result.invalidated),
      table('Issues', result.issues, [
        'lane',
        'item',
        'status',
        'errorKind',
        'confidence',
        'replayId',
        'replay',
      ]),
      table('Layout advisories', result.advisory, ['lane', 'item', 'observation']),
      table('Case inventory', result.inventory, ['lane', 'item', 'status']),
      table('Agent ledger', result.agents, ['id', 'role', 'lane', 'status']),
      table('Visual review', result.visualReview, ['lane', 'screenshot', 'reviewer', 'observation']),
    ].join('\n\n') + '\n'
  );
}
