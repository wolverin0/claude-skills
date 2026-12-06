import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { digest, engines, within, url } from './common.mjs';
import { permits, redirectMethod, matchesOrigin } from './policy.mjs';

export function loadPlaywright() {
  for (const root of [process.env.QA_PLAYWRIGHT_ROOT, process.cwd()]
    .filter(Boolean)
    .map((p) => join(resolve(p), 'package.json'))
    .concat(import.meta.url)) {
    const require = createRequire(root);
    for (const name of ['playwright-core', 'playwright']) {
      let resolved;
      try {
        resolved = require.resolve(name);
      } catch {
        continue;
      }
      return require(resolved);
    }
  }
  throw Error('Install playwright-core in the app or set QA_PLAYWRIGHT_ROOT');
}
export function launch(headless = true, timeout = 30000) {
  return loadPlaywright().chromium.launch({
    headless,
    timeout,
    ...(process.env.QA_CHROMIUM_PATH ? { executablePath: process.env.QA_CHROMIUM_PATH } : {}),
  });
}

export function signals() {
  return {
    errors: [],
    errorFingerprints: [],
    http: [],
    network: [],
    blocked: [],
    counts: {},
    truncated: false,
  };
}
export function record(signals, key, value) {
  const kind = key === 'errors' ? value : key === 'http' && value.status >= 500 ? 'http5xx' : key;
  signals.counts[kind] = (signals.counts[kind] ?? 0) + 1;
  if (signals[key].length < 80) signals[key].push(value);
  else signals.truncated = true;
}
export function severity(signals) {
  if (
    signals?.counts?.http5xx ||
    signals?.errors?.includes('uncaught-page-error') ||
    signals?.counts?.['uncaught-page-error'] ||
    signals?.http?.some((r) => r.status >= 500)
  )
    return 'failed';
  if (
    signals?.errors?.length ||
    signals?.network?.length ||
    signals?.http?.length ||
    signals?.blocked?.some((r) => r.required) ||
    signals?.counts?.requiredBlock
  )
    return 'needs-review';
  return null;
}
export function signalProblem(row) {
  const sets = [
    ['page', row.signals],
    ['verify', row.verifier?.signals],
  ].filter(([, set]) => set);
  for (const [phase, set] of sets) {
    if (set.counts?.['uncaught-page-error'] || set.errors.includes('uncaught-page-error'))
      return {
        errorKind: 'uncaught-page-error',
        message: 'The page raised an uncaught exception.',
        phase,
      };
    const server = set.http.find((r) => r.status >= 500);
    if (server || set.counts?.http5xx)
      return {
        errorKind: 'http-server-error',
        message: 'A request returned a server error.',
        phase,
        observed: server ?? '5xx',
      };
  }
  for (const [phase, set] of sets) {
    if (set.errors.length)
      return { phase, errorKind: 'console-error', message: 'The console recorded an error.' };
    if (set.network.length)
      return {
        phase,
        errorKind: 'request-failed',
        message: 'A network request failed.',
        observed: set.network[0],
      };
    if (set.http.length)
      return {
        phase,
        errorKind: 'http-client-error',
        message: 'A request returned an error response.',
        observed: set.http[0],
      };
    if (set.counts?.requiredBlock || set.blocked.some((r) => r.required))
      return { phase, errorKind: 'scope-blocked', message: 'A required request was outside scope.' };
  }
  return null;
}
export function cleanURL(raw) {
  try {
    const target = url(raw);
    return target.origin + target.pathname;
  } catch {
    return 'non-http';
  }
}

export async function browserContext(browser, job, plan, allowMutation) {
  const [width, height] = engines[job.viewport];
  let storageState;
  if (job.storageState) {
    storageState = within(plan.configDir, await realpath(resolve(plan.configDir, job.storageState)));
    assert.ok((await lstat(storageState)).isFile(), 'Invalid storage state');
  }
  const context = await browser.newContext({
    viewport: { width, height },
    storageState,
    isMobile: job.viewport === 'mobile',
    hasTouch: job.viewport !== 'desktop',
    serviceWorkers: 'block',
    acceptDownloads: false,
  });
  const pages = new WeakMap();
  const denied = new WeakSet();
  function block(state, method, raw, type, required) {
    if (!state) return;
    state.blockedURLs.add(cleanURL(raw));
    if (required) state.signals.counts.requiredBlock = (state.signals.counts.requiredBlock ?? 0) + 1;
    record(state.signals, 'blocked', {
      errorKind: 'scope-blocked',
      method,
      url: cleanURL(raw),
      type,
      required,
    });
  }
  async function guardRedirects(session, state) {
    const hops = new Map();
    session.on('Fetch.requestPaused', async (event) => {
      const { requestId, networkId, request, responseStatusCode: status } = event;
      try {
        const location = event.responseHeaders?.find((h) => h.name.toLowerCase() === 'location')?.value;
        if (location && [301, 302, 303, 307, 308].includes(status)) {
          const target = new URL(location, request.url).href;
          const method = redirectMethod(status, request.method);
          const count = (hops.get(networkId) ?? 0) + 1;
          hops.set(networkId, count);
          if (
            count > 5 ||
            !permits({ url: target, method }, plan, allowMutation, event.resourceType === 'Document')
          ) {
            state.blockedURLs.add(cleanURL(request.url));
            const required =
              count > 5 ||
              event.resourceType === 'Document' ||
              new URL(target).origin === url(plan.baseUrl).origin ||
              !['GET', 'HEAD', 'OPTIONS'].includes(method);
            block(state, method, target, 'redirect', required);
            await session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
            return;
          }
        } else hops.delete(networkId);
        await session.send('Fetch.continueResponse', { requestId });
      } catch {
        await session.send('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(() => {});
      }
    });
    await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Response' }] });
  }
  // A renderer can move a child frame into another process. Check the live
  // frame target at each new document and inherit the parent's guard only
  // when Chromium says they share a target.
  const frameGuards = new WeakMap();
  async function guardFrame(frame, state) {
    if (!frame.parentFrame()) return;
    if (!frameGuards.has(frame)) {
      const pending = (async () => {
        let session;
        try {
          session = await context.newCDPSession(frame);
        } catch (error) {
          if (!error.message.includes('part of the parent frame')) throw error;
          return guardFrame(frame.parentFrame(), state);
        }
        await guardRedirects(session, state);
        return session;
      })();
      frameGuards.set(frame, pending);
    }
    await frameGuards.get(frame);
  }
  await context.routeWebSocket('**/*', async (ws) => {
    // Unregistered pages have no socket authorization.
    await ws.close({ code: 1008, reason: 'QA scope' });
  });
  await context.route('**/*', async (route) => {
    const req = route.request();
    let frame, state;
    try {
      frame = req.frame();
      state = pages.get(frame.page());
    } catch {}
    const document = req.isNavigationRequest();
    let allowed = false;
    try {
      allowed =
        state && permits({ url: req.url(), method: req.method() }, plan, allowMutation, document);
    } catch {}
    if (allowed) {
      try {
        await guardFrame(frame, state);
      } catch {
        allowed = false;
      }
      if (allowed) return route.continue();
    }
    denied.add(req);
    const reqOrigin = (() => {
      try {
        return new URL(req.url()).origin;
      } catch {
        return null;
      }
    })();
    const baseOrigin = url(plan.baseUrl).origin;
    const ignoredExternal =
      !document &&
      Boolean(reqOrigin) &&
      reqOrigin !== baseOrigin &&
      (plan.ignoreBlockedOrigins || []).some((rule) => matchesOrigin(reqOrigin, rule));
    block(
      state,
      req.method(),
      req.url(),
      req.resourceType(),
      !ignoredExternal &&
        (document ||
          reqOrigin === baseOrigin ||
          !['GET', 'HEAD', 'OPTIONS'].includes(req.method())),
    );
    return route.abort('blockedbyclient');
  });
  async function pageFor() {
    const page = await context.newPage();
    const state = { signals: signals(), blockedURLs: new Set() };
    pages.set(page, state);
    page.on('framenavigated', (frame) => {
      const prior = frameGuards.get(frame);
      frameGuards.delete(frame);
      prior?.then((session) => session?.detach()).catch(() => {});
    });
    page.setDefaultTimeout(4500);
    page.setDefaultNavigationTimeout(12000);
    page.on('pageerror', (error) => {
      record(state.signals, 'errors', 'uncaught-page-error');
      if (state.signals.errorFingerprints.length < 80)
        state.signals.errorFingerprints.push(digest(error.name + '\n' + error.message));
    });
    page.on('console', (msg) => {
      if (
        msg.type() === 'error' &&
        !(
          msg.text().includes('ERR_BLOCKED_BY_CLIENT') &&
          state.blockedURLs.has(cleanURL(msg.location().url))
        )
      )
        record(state.signals, 'errors', 'console-error');
    });
    page.on('response', (response) => {
      if (response.status() >= 400)
        record(state.signals, 'http', { url: cleanURL(response.url()), status: response.status() });
    });
    page.on('requestfailed', (req) => {
      const failure = req.failure()?.errorText;
      if (
        !denied.has(req) &&
        failure !== 'net::ERR_ABORTED' &&
        !(failure?.includes('ERR_BLOCKED_BY_CLIENT') && state.blockedURLs.has(cleanURL(req.url())))
      )
        record(state.signals, 'network', { url: cleanURL(req.url()), type: req.resourceType() });
    });
    await page.routeWebSocket('**/*', async (ws) => {
      const target = new URL(ws.url());
      target.search = '';
      if (plan.webSockets.includes(target.href)) {
        ws.connectToServer();
        return;
      }
      block(state, 'WS', target.href, 'websocket', false);
      await ws.close({ code: 1008, reason: 'QA scope' });
    });
    // Playwright's request route only sees the first hop. Inspect redirect
    // headers in Chromium before allowing it to send the subsequent request.
    // Streaming bodies remain in the browser, including SSE and long polls.
    const session = await context.newCDPSession(page);
    await guardRedirects(session, state);
    return { page, signals: state.signals };
  }
  return { context, pageFor };
}
