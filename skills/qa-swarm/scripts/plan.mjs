import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { id, array, str, url, scoped, prefix, json, saveNew, encode, engines } from './common.mjs';
import { fields, writeRule, originRule, matchesOrigin } from './policy.mjs';

function boolean(object, key) {
  if (!(key in object)) return false;
  assert.equal(typeof object[key], 'boolean', key + ' must be boolean');
  return object[key];
}
function optional(object, key) {
  return key in object ? str(object[key]) : null;
}
function list(object, key, max) {
  return key in object ? array(object[key], max, key) : [];
}
function integer(value, min, max) {
  assert.ok(Number.isInteger(value) && value >= min && value <= max, 'Invalid numeric limit');
  return value;
}
function steps(raw, route) {
  const supported = [
    'click',
    'fill',
    'visible',
    'absent',
    'text',
    'press',
    'select',
    'check',
    'uncheck',
    'waitForURL',
    'url',
  ];
  const result = array(raw, 16, 'steps').map((step) => {
    const { op } = step;
    assert.ok(supported.includes(op), 'Unknown step');
    if (['url', 'waitForURL'].includes(op)) {
      fields(step, ['op', 'value']);
      return { op, value: route(step.value) };
    }
    const keys = ['op', 'role', 'name', 'label', 'selector'];
    if (['fill', 'text', 'press', 'select'].includes(op)) keys.push('value');
    if (op === 'text') keys.push('match');
    fields(step, keys);
    assert.equal(['role', 'label', 'selector'].filter((k) => k in step).length, 1, 'Choose one locator');
    if ('name' in step) assert.ok(step.role, 'name requires role');
    for (const [key, value] of Object.entries(step)) str(value, 1500);
    if (keys.includes('value')) str(step.value, 1500);
    if ('match' in step)
      assert.ok(['exact', 'regex', 'contains'].includes(step.match), 'Invalid text match');
    if (step.match === 'regex') new RegExp(step.value);
    return step;
  });
  assert.ok(
    ['visible', 'absent', 'text', 'url', 'waitForURL'].includes(result.at(-1)?.op),
    'Case must end in an assertion',
  );
  return result;
}
function parseCase(raw, plan, route) {
  fields(raw, ['id', 'path', 'steps', 'mutates', 'verify']);
  const mutates = boolean(raw, 'mutates');
  let verify = null;
  if ('verify' in raw) {
    const input = raw.verify;
    fields(input, ['path', 'selector', 'value', 'fresh', 'peerJob']);
    verify = {
      path: route(input.path),
      selector: str(input.selector),
      value: str(input.value),
      fresh: boolean(input, 'fresh'),
      peerJob: 'peerJob' in input ? id(input.peerJob) : null,
    };
  }
  if (mutates) {
    assert.ok(plan.writeRules.length, 'Mutation not authorized');
    assert.ok(verify?.fresh, 'Write case needs independent fresh read');
  }
  return { id: id(raw.id), path: route(raw.path), steps: steps(raw.steps, route), mutates, verify };
}
export function normalizePlan(raw, allowWrites = false) {
  fields(raw, [
    'baseUrl',
    'prefixes',
    'entry',
    'sourceSha',
    'buildId',
    'buildProbe',
    'buildProbeField',
    'buildHeader',
    'readySelector',
    'readyTextNot',
    'settleTimeoutMs',
    'readOrigins',
    'ignoreBlockedOrigins',
    'testEnvironment',
    'writeRules',
    'codeRoutes',
    'notes',
    'jobs',
    'blockedRouteTerms',
    'webSockets',
    'laneTimeoutMs',
  ]);
  const baseUrl = url(str(raw.baseUrl)).href;
  assert.ok(!url(baseUrl).search && !url(baseUrl).hash, 'Use a clean base URL');
  const prefixes = 'prefixes' in raw ? list(raw, 'prefixes', 20).map(prefix) : ['/'];
  const route = (value) => scoped(str(value), baseUrl, prefixes).href;
  const plan = {
    baseUrl,
    prefixes,
    entry: route('entry' in raw ? raw.entry : url(baseUrl).pathname),
    testEnvironment: boolean(raw, 'testEnvironment'),
    sourceSha: optional(raw, 'sourceSha'),
    buildId: optional(raw, 'buildId'),
    buildProbe: 'buildProbe' in raw ? route(raw.buildProbe) : null,
    buildProbeField: optional(raw, 'buildProbeField'),
    buildHeader: optional(raw, 'buildHeader'),
    readySelector: optional(raw, 'readySelector'),
    readyTextNot: optional(raw, 'readyTextNot'),
    settleTimeoutMs: integer('settleTimeoutMs' in raw ? raw.settleTimeoutMs : 4000, 0, 15000),
    blockedRouteTerms: list(raw, 'blockedRouteTerms', 100).map((term) => str(term)),
    notes: list(raw, 'notes', 100).map((note) => str(note, 1000)),
    laneTimeoutMs: integer('laneTimeoutMs' in raw ? raw.laneTimeoutMs : 180000, 1000, 1800000),
    readOrigins: list(raw, 'readOrigins', 12).map((value) => {
      const origin = url(str(value)).origin;
      assert.equal(value.replace(/\/$/, ''), origin, 'Expected origin');
      return origin;
    }),
    ignoreBlockedOrigins: list(raw, 'ignoreBlockedOrigins', 12).map((value) => {
      const rule = originRule(str(value));
      assert.ok(!matchesOrigin(url(baseUrl).origin, rule), 'Cannot ignore same-origin blocks');
      return rule;
    }),
    webSockets: list(raw, 'webSockets', 12).map((value) => {
      const endpoint = new URL(str(value));
      assert.ok(
        ['ws:', 'wss:'].includes(endpoint.protocol) &&
          !endpoint.username &&
          !endpoint.password &&
          !endpoint.search &&
          !endpoint.hash,
        'Invalid websocket endpoint',
      );
      return endpoint.href;
    }),
    codeRoutes: list(raw, 'codeRoutes', 800).map((item) => {
      fields(item, ['path', 'source']);
      return { path: prefix(item.path), source: str(item.source) };
    }),
  };
  if (plan.readyTextNot) new RegExp(plan.readyTextNot, 'i');
  if (plan.buildProbeField) {
    assert.ok(/^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+){0,5}$/.test(plan.buildProbeField), 'Invalid buildProbeField');
    assert.ok(
      !plan.buildProbeField.split('.').some((s) => ['__proto__', 'constructor', 'prototype'].includes(s)),
      'Unsafe buildProbeField',
    );
  }
  if (plan.buildHeader) assert.ok(/^[a-zA-Z0-9-]{1,64}$/.test(plan.buildHeader), 'Invalid buildHeader');
  assert.ok(!(plan.buildProbeField && plan.buildHeader), 'Choose buildProbeField or buildHeader, not both');
  if (plan.buildProbeField || plan.buildHeader) {
    assert.ok(plan.buildProbe, 'buildProbeField/buildHeader requires buildProbe');
  }
  if (plan.buildProbe) assert.ok(plan.buildId, 'buildProbe requires buildId');
  assert.ok(!allowWrites || plan.testEnvironment, 'Writes require a test environment');
  const rules = list(raw, 'writeRules', 25);
  assert.ok(allowWrites || !rules.length, 'Write rules require --allow-writes');
  plan.writeRules = rules.map((rule) => writeRule(rule, plan));
  plan.jobs = array(raw.jobs, 36, 'jobs').map((job) => {
    fields(job, [
      'id',
      'role',
      'viewport',
      'maxPages',
      'storageState',
      'identitySelector',
      'identityText',
      'seeds',
      'cases',
    ]);
    assert.ok(
      typeof job.viewport === 'string' && Object.hasOwn(engines, job.viewport),
      'Unknown viewport',
    );
    const lane = {
      id: id(job.id),
      role: 'role' in job ? id(job.role) : 'guest',
      viewport: job.viewport,
      maxPages: integer('maxPages' in job ? job.maxPages : 12, 1, 40),
      identitySelector: optional(job, 'identitySelector'),
      identityText: optional(job, 'identityText'),
      storageState: optional(job, 'storageState'),
      seeds: 'seeds' in job ? list(job, 'seeds', 40).map(route) : [plan.entry],
      cases: list(job, 'cases', 25).map((c) => parseCase(c, plan, route)),
    };
    assert.ok(lane.seeds.length, 'Empty seeds');
    if (lane.storageState || lane.identityText)
      assert.ok(lane.identitySelector, 'Identity selector required');
    assert.equal(new Set(lane.cases.map((c) => c.id)).size, lane.cases.length, 'Duplicate cases');
    return lane;
  });
  assert.ok(plan.jobs.length, 'No lanes');
  assert.equal(new Set(plan.jobs.map((j) => j.id)).size, plan.jobs.length, 'Duplicate jobs');
  assert.ok(plan.jobs.filter((j) => j.cases.some((c) => c.mutates)).length <= 1, 'Use one write lane');
  for (const job of plan.jobs)
    for (const { verify } of job.cases)
      if (verify?.peerJob) {
        const peer = plan.jobs.find((j) => j.id === verify.peerJob);
        assert.ok(
          verify.fresh &&
            peer &&
            job.storageState !== peer.storageState &&
            (!peer.storageState ||
              peer.identitySelector !== job.identitySelector ||
              peer.identityText !== job.identityText),
          'Peer verifier needs distinct identity and fresh context',
        );
      }
  return plan;
}
export async function init(configPath, dir, allowWrites = false) {
  const plan = normalizePlan(await json(configPath), allowWrites);
  plan.configDir = await realpath(dirname(resolve(configPath)));
  plan.runId = randomUUID();
  await mkdir(dir, { recursive: false });
  const git = (...args) => spawnSync('git', ['-C', resolve(dir), ...args], { stdio: 'ignore' }).status;
  if (git('rev-parse', '--show-toplevel') === 0 && git('check-ignore', '-q', 'receipt.json') !== 0)
    console.warn('Run directory is visible to Git. Keep screenshots and session data private.');
  await saveNew(join(dir, 'plan.json'), encode(plan));
  return plan;
}
