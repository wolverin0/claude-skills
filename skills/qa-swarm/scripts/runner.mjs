import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { digest, encode, saveNew, loadPlan, id, scoped, json } from './common.mjs';
import { actionableRoute } from './policy.mjs';
import { browserContext, launch, severity, cleanURL, signalProblem } from './browser.mjs';
import { snapshot } from './snapshot.mjs';

const DEFAULT_LOADING_RE =
  /^(?:loading|cargando|inicializando|initializing|please wait|esper[ae]|un momento)(?:[\s.\u2026a-zA-Z0-9áéíóúñÁÉÍÓÚÑ_-]{0,28})$/i;

const messages = {
  'build-changed': 'The build ID changed.',
  'build-probe-failed': 'Build identity could not be read.',
  'strict-mode-selector': 'The locator matched multiple elements.',
  timeout: 'The action timed out.',
  'unexpected-redirect': 'Navigation left the expected route.',
  'blank-page': 'The body remained empty.',
  'identity-missing': 'The expected identity marker was missing.',
  'assertion-mismatch': 'The expected state was not observed.',
  'verify-failed': 'The independent read did not match.',
  'scope-blocked': 'The network policy stopped the request.',
  'navigation-failed': 'Navigation did not complete.',
  'capture-failed': 'Screenshot capture failed.',
  'prior-presence-missing': 'The locator was never witnessed visible.',
  'lane-timeout': 'The lane exceeded its time budget.',
  'invalid-selector': 'The browser could not parse the locator.',
  'action-failed': 'The browser action failed.',
};
function errorKind(error, phase) {
  if (error.kind) return error.kind;
  if (/strict mode violation/i.test(error.message)) return 'strict-mode-selector';
  if (/not a valid selector|unexpected token|unknown engine|unsupported token/i.test(error.message))
    return 'invalid-selector';
  if (/ERR_BLOCKED_BY_CLIENT/.test(error.message)) return 'scope-blocked';
  if (error.name === 'TimeoutError') return 'timeout';
  return { verify: 'verify-failed', navigation: 'navigation-failed' }[phase] ?? 'action-failed';
}
function problem(error, phase, step = null) {
  const kind = errorKind(error, phase);
  // Playwright call logs can contain form values and full DOM fragments.
  // Retain numeric and transport diagnostics without serializing those logs.
  const detail = error.message.match(
    /\b(?:resolved to \d+ elements|Timeout \d+ms exceeded|net::ERR_[A-Z_]+)\b/i,
  )?.[0];
  const message = messages[kind] + (detail ? ' ' + detail : '');
  return { errorKind: kind, message, phase, step };
}
function fault(kind) {
  return Object.assign(Error(messages[kind]), { kind });
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export function redact(value) {
  return String(value ?? '')
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[redacted]')
    .replace(
      /\b(?:[\w.-]*(?:token|cookie|secret|session|password|api[_-]?key|authorization)[\w.-]*)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\n]*)/gi,
      '[redacted]',
    )
    .replace(/\b[\w.-]+@[\w.-]+\.\w+\b/g, '[email]')
    .replace(/[A-Za-z0-9_-]{24,}(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}
async function screenshot(page, leaf, name) {
  const bytes = await page.screenshot({ path: join(leaf, name), timeout: 4000, animations: 'disabled' });
  return { screenshot: name, screenshotSha: digest(bytes) };
}
async function checkBuild(context, plan, row, phase) {
  if (!plan.buildProbe) return true;
  const build = { phase, expected: plan.buildId, observed: null };
  row.builds.push(build);
  let response;
  try {
    let probe = plan.buildProbe;
    for (let hop = 0; hop <= 5; hop++) {
      response = await context.request.get(probe, { maxRedirects: 0, timeout: 5000 });
      const location = response.headers().location;
      if (!location || ![301, 302, 303, 307, 308].includes(response.status())) break;
      if (hop === 5) throw Error('Build redirect limit');
      probe = scoped(new URL(location, probe).href, plan.baseUrl, plan.prefixes).href;
      await response.dispose();
      response = null;
    }
    build.httpStatus = response.status();
    if (!response.ok()) throw Error();
    let rawVal;
    if (plan.buildHeader) {
      rawVal = response.headers()[plan.buildHeader.toLowerCase()];
      if (typeof rawVal !== 'string' || !rawVal.length) throw Error();
    } else {
      let cur = await response.json();
      const field = plan.buildProbeField || 'buildId';
      for (const part of field.split('.')) {
        if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, part)) {
          cur = undefined;
          break;
        }
        cur = cur[part];
      }
      if (plan.buildProbeField) {
        if (typeof cur === 'string') rawVal = cur;
        else if ((typeof cur === 'number' && Number.isFinite(cur)) || typeof cur === 'boolean')
          rawVal = String(cur);
        if (typeof rawVal !== 'string' || !rawVal.length) throw Error();
      } else {
        if (typeof cur !== 'string') throw Error();
        rawVal = cur;
      }
    }
    build.observed = rawVal === plan.buildId ? rawVal : redact(rawVal);
    if (rawVal === plan.buildId) return true;
    build.errorKind = 'build-changed';
  } catch {
    build.errorKind = 'build-probe-failed';
  } finally {
    await response?.dispose();
  }
  row.status = 'invalidated';
  row.problem = problem(fault(build.errorKind), phase);
  return false;
}
function locator(page, step) {
  if (step.role) return page.getByRole(step.role, { name: step.name, exact: true });
  if (step.label) return page.getByLabel(step.label, { exact: true });
  return page.locator(step.selector);
}
async function readText(target, value, mode = 'exact', evidence = {}) {
  await target.waitFor({ state: 'visible' });
  const regex = mode === 'regex' ? new RegExp(value) : null;
  const until = Date.now() + 4000;
  do {
    const actual = (await target.innerText()).trim();
    evidence.expected = redact(value);
    evidence.observed = redact(actual);
    if (regex ? regex.test(actual) : mode === 'contains' ? actual.includes(value) : actual === value)
      return;
    await sleep(80);
  } while (Date.now() < until);
  throw fault('assertion-mismatch');
}
async function navigate(page, path, job, plan, row) {
  scoped(path, plan.baseUrl, plan.prefixes);
  row.requestedURL = cleanURL(path);
  const reply = await page.goto(path, { waitUntil: 'domcontentloaded' });
  scoped(page.url(), plan.baseUrl, plan.prefixes);
  row.visitedURL = cleanURL(page.url());
  if (!reply || reply.status() >= 400) throw fault('navigation-failed');
  const chain = [];
  for (let req = reply.request(); req; req = req.redirectedFrom()) chain.push(req.url());
  if (!chain.some((raw) => cleanURL(raw) === cleanURL(path))) throw fault('unexpected-redirect');
  if (job.identitySelector) {
    const marker = page.locator(job.identitySelector);
    try {
      await marker.waitFor({ state: 'visible' });
      if (job.identityText) await readText(marker, job.identityText);
    } catch {
      throw fault('identity-missing');
    }
  }
  if (plan.readySelector) await page.locator(plan.readySelector).waitFor({ state: 'visible' });
  try {
    await page.waitForFunction(() => Boolean(document.body?.innerText.trim()), null, { timeout: 2500 });
  } catch {
    throw fault('blank-page');
  }
  const settleMs = plan.settleTimeoutMs ?? 4000;
  if (!plan.readySelector && (settleMs > 0 || plan.readyTextNot)) {
    const src = plan.readyTextNot || DEFAULT_LOADING_RE.source;
    const stillLoading = await page.evaluate((reSrc) => {
      const t = (document.body?.innerText || '').trim();
      return Boolean(t) && new RegExp(reSrc, 'i').test(t);
    }, src);
    if (stillLoading) {
      if (settleMs <= 0) row.loadingShell = true;
      else {
        try {
          await page.waitForFunction(
            (reSrc) => {
              const t = (document.body?.innerText || '').trim();
              return Boolean(t) && !new RegExp(reSrc, 'i').test(t);
            },
            src,
            { timeout: settleMs },
          );
        } catch {
          row.loadingShell = true;
        }
      }
    }
  }
}
async function mobileMenu(page) {
  const toggle = page.locator('button[aria-expanded="false"], [role="button"][aria-expanded="false"]');
  for (const button of (await toggle.all()).slice(0, 12)) {
    const nav = await button.evaluate((el) => {
      if (el.tagName === 'BUTTON' && el.type === 'submit' && el.form) return false;
      const target = document.getElementById(el.getAttribute('aria-controls'));
      if (target)
        return Boolean(
          target.matches('nav,[role=navigation]') || target.querySelector('nav,[role=navigation]'),
        );
      const label = (el.getAttribute('aria-label') || el.textContent).trim();
      return /^(?:(?:open|abrir|toggle) )?(?:menu|menú|navigation|navegación)(?: principal)?$/i.test(
        label,
      );
    });
    if (nav && (await button.isVisible())) {
      await button.click();
      return;
    }
  }
}
function finalize(row, success) {
  if (row.status === 'invalidated') return;
  const states = [severity(row.signals), severity(row.verifier?.signals)];
  if (states.includes('failed')) row.status = 'failed';
  else if (
    [
      'timeout',
      'strict-mode-selector',
      'prior-presence-missing',
      'invalid-selector',
      'scope-blocked',
      'capture-failed',
      'identity-missing',
    ].includes(row.problem?.errorKind)
  )
    row.status = 'needs-review';
  else if (row.problem) row.status = 'failed';
  else row.status = states.includes('needs-review') ? 'needs-review' : success;
  row.problem ??= signalProblem(row);
}
async function walk(browser, job, plan, leaf) {
  const { context, pageFor } = await browserContext(browser, job, plan, false);
  const result = { pages: [], remaining: [], builds: [] };
  const visited = new Set(),
    todo = [...job.seeds];
  try {
    if (!(await checkBuild(context, plan, result, 'walk-start'))) return result;
    while (todo.length && result.pages.length < job.maxPages) {
      const next = todo.shift();
      if (visited.has(next)) continue;
      visited.add(next);
      const { page, signals } = await pageFor();
      const row = { url: next, signals };
      let phase = 'navigation';
      try {
        await navigate(page, next, job, plan, row);
        if (job.viewport === 'mobile') await mobileMenu(page);
        const view = await snapshot(page);
        row.title = redact(view.title);
        row.overflow = view.overflow;
        row.elements = view.elements.slice(0, 300).map((el) => ({ ...el, label: redact(el.label) }));
        row.truncated = view.links.length > 300 || view.elements.length > 300;
        for (const raw of view.links) {
          const link = actionableRoute(raw, plan);
          if (link && !visited.has(link) && !todo.includes(link)) {
            if (todo.length < 500) todo.push(link);
            else row.truncated = true;
          }
        }
        phase = 'capture';
        Object.assign(row, await screenshot(page, leaf, 'page-' + (result.pages.length + 1) + '.png'));
      } catch (error) {
        row.problem = problem(phase === 'capture' ? fault('capture-failed') : error, phase);
      } finally {
        await page.close();
      }
      finalize(row, 'observed');
      result.pages.push(row);
    }
    result.remaining = todo;
    await checkBuild(context, plan, result, 'walk-end');
    return result;
  } finally {
    await context.close();
  }
}
async function executeStep(page, step, witnessed, evidence) {
  if (['url', 'waitForURL'].includes(step.op)) {
    await page.waitForURL((target) => target.href === step.value);
    return;
  }
  const target = locator(page, step);
  const key = JSON.stringify([step.selector, step.role, step.name, step.label]);
  if (step.op === 'absent') {
    if (!witnessed.has(key)) throw fault('prior-presence-missing');
    await target.waitFor({ state: 'hidden' });
    return;
  }
  switch (step.op) {
    case 'click':
      await target.click();
      break;
    case 'fill':
      await target.fill(step.value);
      break;
    case 'press':
      await target.press(step.value);
      break;
    case 'select':
      await target.selectOption(step.value);
      break;
    case 'check':
      await target.check();
      break;
    case 'uncheck':
      await target.uncheck();
      break;
    case 'visible':
      await target.waitFor({ state: 'visible' });
      break;
    case 'text':
      await readText(target, step.value, step.match, evidence);
      break;
  }
  witnessed.add(key);
}
async function verify(browser, primary, job, plan, test, leaf, row) {
  const { fresh, peerJob, path, selector, value } = test.verify;
  const peer = plan.jobs.find((j) => j.id === peerJob) ?? job;
  const other = fresh ? await browserContext(browser, peer, plan, false) : primary;
  try {
    if (!(await checkBuild(other.context, plan, row, 'verify-start'))) return;
    const { page, signals } = await other.pageFor();
    const evidence = (row.verifier = { jobId: peer.id, signals, expected: redact(value) });
    try {
      await navigate(page, path, peer, plan, evidence);
      await readText(page.locator(selector), value, 'exact', evidence);
    } catch (error) {
      row.problem = problem(
        error.kind === 'assertion-mismatch' ? fault('verify-failed') : error,
        'verify',
      );
      if (!('observed' in evidence))
        evidence.observed = redact(
          await page
            .locator(selector)
            .first()
            .textContent({ timeout: 250 })
            .catch(() => null),
        );
    } finally {
      Object.assign(
        evidence,
        await screenshot(page, leaf, 'verify-' + test.id + '.png').catch(() => ({
          captureError: 'capture-failed',
        })),
      );
      if (evidence.captureError) row.problem ??= problem(fault('capture-failed'), 'verify');
      await page.close();
    }
    await checkBuild(other.context, plan, row, 'verify-end');
  } finally {
    if (fresh) await other.context.close();
  }
}
export async function checkCase(browser, job, plan, test, leaf) {
  const primary = await browserContext(browser, job, plan, test.mutates);
  const row = { id: test.id, completedSteps: 0, steps: test.steps.length, builds: [] };
  try {
    if (!(await checkBuild(primary.context, plan, row, 'case-start'))) return row;
    const { page, signals } = await primary.pageFor();
    row.signals = signals;
    let phase = 'navigation';
    try {
      await navigate(page, test.path, job, plan, row);
      phase = 'step';
      const witnessed = new Set();
      for (const step of test.steps) {
        row.expectation = {
          op: step.op,
          locator: redact(step.selector ?? step.label ?? step.name ?? step.role),
          ...(['text', 'url', 'waitForURL'].includes(step.op) ? { expected: redact(step.value) } : {}),
        };
        await executeStep(page, step, witnessed, row.expectation);
        row.completedSteps++;
      }
    } catch (error) {
      row.problem = problem(error, phase, row.completedSteps);
    }
    if (!row.problem && test.verify) await verify(browser, primary, job, plan, test, leaf, row);
    try {
      Object.assign(row, await screenshot(page, leaf, 'case-' + test.id + '.png'));
    } catch {
      row.problem ??= problem(fault('capture-failed'), 'capture');
    }
    await page.close();
    await checkBuild(primary.context, plan, row, 'case-end');
  } finally {
    await primary.context.close();
  }
  finalize(row, 'passed');
  return row;
}
export async function runJob(dir, jobId, replay = null) {
  id(jobId);
  const pageReplay = replay && /^@page-([1-9][0-9]?)$/.exec(replay);
  if (replay && !pageReplay) id(replay);
  const { plan, planSha } = await loadPlan(dir);
  const job = plan.jobs.find((j) => j.id === jobId);
  assert.ok(job, 'Unknown job');
  const selected = job.cases.find((c) => c.id === replay);
  let replaySeed;
  if (pageReplay) {
    const original = await json(join(dir, job.id, 'receipt.json'));
    assert.ok(
      original.runId === plan.runId &&
        original.planSha === planSha &&
        original.jobId === job.id &&
        !original.replay,
      'Unbound discovery receipt',
    );
    const row = original.pages[Number(pageReplay[1]) - 1];
    assert.ok(
      row && (row.status === 'failed' || severity(row.signals) === 'failed'),
      'Replay requires failed discovery',
    );
    replaySeed = scoped(row.url, plan.baseUrl, plan.prefixes).href;
  } else if (replay) assert.ok(selected && !selected.mutates, 'Only non-mutating cases can be replayed');
  const leaf = join(dir, replay ? 'replay-' + job.id + '-' + replay : job.id);
  await mkdir(leaf);
  const result = {
    runId: plan.runId,
    planSha,
    jobId,
    role: job.role,
    viewport: job.viewport,
    replay,
    terminal: true,
    cases: [],
  };
  const started = Date.now();
  let browser;
  try {
    browser = await launch(true, plan.laneTimeoutMs);
  } catch (error) {
    if (error.name !== 'TimeoutError' && Date.now() - started < plan.laneTimeoutMs) throw error;
    result.status = 'invalidated';
    result.problem = problem(fault('lane-timeout'), 'launch');
    await saveNew(join(leaf, 'receipt.json'), encode(result));
    return result;
  }
  let timer,
    timedOut = false;
  async function execute() {
    if (pageReplay) {
      Object.assign(
        result,
        await walk(browser, { ...job, maxPages: 1, seeds: [replaySeed] }, plan, leaf),
      );
      return;
    }
    if (!replay) Object.assign(result, await walk(browser, job, plan, leaf));
    let uncertain = false;
    for (const test of replay ? [selected] : job.cases) {
      if (result.status === 'invalidated') break;
      if (test.mutates && uncertain) {
        result.cases.push({
          id: test.id,
          status: 'blocked',
          problem: { errorKind: 'prior-write-needs-reconciliation' },
        });
        continue;
      }
      const row = await checkCase(browser, job, plan, test, leaf);
      result.cases.push(row);
      if (row.status === 'invalidated') result.status = 'invalidated';
      if (test.mutates && row.status !== 'passed') uncertain = true;
    }
  }
  const running = execute();
  try {
    await Promise.race([
      running,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(fault('lane-timeout')),
          Math.max(0, plan.laneTimeoutMs - (Date.now() - started)),
        );
      }),
    ]);
  } catch (error) {
    if (error.kind !== 'lane-timeout') throw error;
    timedOut = true;
  } finally {
    clearTimeout(timer);
    await browser.close();
  }
  if (timedOut) {
    await running.catch(() => {});
    result.status = 'invalidated';
    result.problem = problem(fault('lane-timeout'), 'lane');
  }
  await saveNew(join(leaf, 'receipt.json'), encode(result));
  return result;
}
export async function login(raw, output) {
  const target = new URL(raw);
  assert.ok(
    ['http:', 'https:'].includes(target.protocol) && !target.username && !target.password,
    'Invalid login URL',
  );
  const dir = dirname(resolve(output));
  if (spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { stdio: 'ignore' }).status === 0)
    assert.equal(
      spawnSync('git', ['-C', dir, 'check-ignore', '-q', '--', resolve(output)], { stdio: 'ignore' })
        .status,
      0,
      'Session file must be ignored by Git',
    );
  const browser = await launch(false);
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const context = await browser.newContext();
    await (await context.newPage()).goto(target.href);
    await input.question(
      'Sign in with a synthetic test account. Session files contain credentials and PII. Press Enter to save privately. ',
    );
    await writeFile(output, encode(await context.storageState()), { flag: 'wx', mode: 0o600 });
  } finally {
    input.close();
    await browser.close();
  }
}
