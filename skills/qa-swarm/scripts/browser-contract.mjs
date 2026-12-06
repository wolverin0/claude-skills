import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkCase } from './runner.mjs';
import { launch } from './browser.mjs';
import { loadPlan } from './common.mjs';
import { init, runJob, report } from './qa.mjs';

const cli = fileURLToPath(new URL('./qa.mjs', import.meta.url));
const html =
  '<meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><link rel=icon href="data:,">';
async function fixture(t, handler, options = {}) {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push([req.method, req.url]);
    const send = (body, status = 200, headers = {}) => {
      res.writeHead(status, { 'content-type': 'text/html', ...headers });
      res.end(body);
    };
    const redirect = (to, status = 302) => send('', status, { location: to });
    if (req.url === '/app/build-alias') return redirect('/app/build', 308);
    if (req.url === '/app/build') {
      const value = options.build?.(req) ?? 'A';
      return send(JSON.stringify({ buildId: value }), value === 'offline' ? 503 : 200, {
        'content-type': 'application/json',
      });
    }
    handler(req, res, send, redirect);
  });
  if (options.upgrade) server.on('upgrade', options.upgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/app';
  const root = await mkdtemp(join(tmpdir(), 'qa-adversarial-'));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await rm(root, { recursive: true, force: true });
  });
  const dir = join(root, 'run');
  async function prepare(jobs, extra = {}, writes = false) {
    const config = join(root, 'input.json');
    await writeFile(
      config,
      JSON.stringify({
        baseUrl,
        prefixes: ['/app'],
        buildId: 'A',
        buildProbe: '/app/build',
        codeRoutes: [{ path: '/app/', source: 'fixture' }],
        jobs,
        ...extra,
      }),
    );
    if (writes) execFileSync(process.execPath, [cli, 'init', config, dir, '--allow-writes']);
    else await init(config, dir);
  }
  return { root, dir, baseUrl, hits, prepare };
}
const exact = (value, selector = 'main') => ({ op: 'text', selector, value });
const scenario = (id, path, steps) => ({ id, path, steps });

test('Chromium native redirects, mobile drawer, hydrated text, streaming reads and analytics blocks', async (t) => {
  const f = await fixture(t, (req, res, send, redirect) => {
    if (req.url === '/app') return redirect('/app/dashboard', 308);
    if (req.url === '/app/dashboard')
      return send(
        html +
          '<div id="root"></div><script>setTimeout(()=>root.innerHTML=\'<main>Dashboard</main><button aria-expanded=false aria-controls=nav onclick="nav.hidden=false">Menu</button><nav id=nav hidden><a href=/app/orders/>Orders</a><a href=/app/cerrar_sesion>Exit</a></nav>\',100);new EventSource("/app/events");fetch("/app/poll");</script><img src="http://127.0.0.1:1/analytics">',
      );
    if (req.url === '/app/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ready\n\n');
      return;
    }
    if (req.url === '/app/poll') return;
    if (req.url === '/app/orders/') return redirect('/app/orders', 301);
    return send(html + '<main>Orders</main>');
  });
  await f.prepare([
    { id: 'mobile', viewport: 'mobile', cases: [scenario('spa', '/app', [exact('Dashboard')])] },
  ]);
  const rec = await runJob(f.dir, 'mobile');
  assert.equal(rec.pages.length, 2);
  assert.ok(!f.hits.some(([, p]) => p.includes('cerrar')));
  assert.equal(rec.pages[1].visitedURL, f.baseUrl + '/orders');
  assert.equal(rec.cases[0].status, 'passed', JSON.stringify(rec.cases[0]));
  assert.ok(rec.pages[0].signals.blocked.length);
  assert.equal((await report(f.dir)).verdict, 'verified-scoped');
});
test('HTML POST and 303, DSL controls, authenticated writer and anonymous fresh peer', async (t) => {
  let saved = false;
  const f = await fixture(t, (req, res, send, redirect) => {
    const who = req.headers.cookie?.includes('role=writer') ? 'Writer' : 'Guest';
    const identity = '<p id=who>' + who + '</p>';
    if (req.url === '/app/save' && req.method === 'POST') {
      assert.equal(who, 'Writer');
      saved = true;
      return redirect('/app/result', 303);
    }
    if (req.url === '/app/result')
      return send(html + identity + '<main>' + (saved ? 'Saved' : 'Empty') + '</main>');
    return send(
      html +
        identity +
        '<form action=/app/save method=post><label for=size>Size</label><select id=size><option>Small<option>Large</select><label>Ready<input type=checkbox></label><button>Submit</button></form>',
    );
  });
  await writeFile(
    join(f.root, 'writer.json'),
    JSON.stringify({
      cookies: [{ name: 'role', value: 'writer', domain: '127.0.0.1', path: '/' }],
      origins: [],
    }),
  );
  const peer = { id: 'peer', viewport: 'desktop', identitySelector: '#who', identityText: 'Guest' };
  const write = {
    ...scenario('save', '/app', [
      { op: 'select', label: 'Size', value: 'Large' },
      { op: 'check', label: 'Ready' },
      { op: 'uncheck', label: 'Ready' },
      { op: 'press', role: 'button', name: 'Submit', value: 'Enter' },
      { op: 'waitForURL', value: '/app/result' },
      exact('Saved'),
    ]),
    mutates: true,
    verify: { path: '/app/result', selector: 'main', value: 'Saved', fresh: true, peerJob: 'peer' },
  };
  await f.prepare(
    [
      peer,
      { ...peer, id: 'writer', identityText: 'Writer', storageState: 'writer.json', cases: [write] },
    ],
    {
      testEnvironment: true,
      writeRules: [{ method: 'POST', path: '/app/save' }],
      codeRoutes: [{ path: '/app/result/', source: 'fixture' }],
      buildProbe: '/app/build-alias',
    },
    true,
  );
  await runJob(f.dir, 'peer');
  const result = await runJob(f.dir, 'writer');
  assert.equal(result.cases[0].status, 'passed', JSON.stringify(result));
  assert.deepEqual(
    result.cases[0].builds.map((b) => b.observed),
    ['A', 'A', 'A', 'A'],
  );
  assert.equal(f.hits.filter(([verb]) => verb === 'POST').length, 1);
  assert.equal((await report(f.dir)).verdict, 'verified-scoped');
});
test('out-of-scope redirected hops, iframes and GETs never reach the server', async (t) => {
  const f = await fixture(t, (req, res, send, redirect) => {
    if (req.url === '/app/inner') return redirect('/app/frame-ok');
    if (req.url === '/app/frame-ok') return send(html + '<main>Inner</main>');
    if (req.url === '/app/first') return redirect('/app/second');
    if (req.url === '/app/second') return redirect('/outside');
    return send(
      html +
        '<main>Scoped</main><iframe src=/app/inner></iframe><iframe src=/outside-frame></iframe><script>fetch("/outside-read").catch(()=>{})</script>',
    );
  });
  await f.prepare([
    { id: 'lane', viewport: 'desktop', cases: [scenario('hop', '/app/first', [exact('Scoped')])] },
  ]);
  const rec = await runJob(f.dir, 'lane');
  assert.deepEqual(
    f.hits.filter(([, p]) => p.startsWith('/outside')),
    [],
  );
  assert.ok(f.hits.some(([, p]) => p === '/app/frame-ok'));
  assert.ok(rec.pages[0].signals.blocked.some((b) => b.type === 'document'));
  assert.ok(rec.cases[0].signals.blocked.some((b) => b.type === 'redirect'));
});
test('strict absence, exact/regex/contains, diagnostics and independent verifier screenshot', async (t) => {
  const f = await fixture(t, (req, res, send) =>
    send(
      html +
        '<main>Unsaved changes</main><div id=badge>Dismiss</div><button onclick="badge.remove()">Close</button>',
    ),
  );
  await f.prepare([
    {
      id: 'lane',
      viewport: 'desktop',
      cases: [
        scenario('substring', '/app', [exact('saved')]),
        scenario('typo', '/app', [{ op: 'absent', selector: '#badg' }]),
        scenario('witness', '/app', [
          { ...exact('changes'), match: 'contains' },
          { ...exact('^Unsaved'), match: 'regex' },
          { op: 'visible', selector: '#badge' },
          { op: 'click', role: 'button', name: 'Close' },
          { op: 'absent', selector: '#badge' },
        ]),
        {
          ...scenario('verify', '/app', [exact('Unsaved changes')]),
          verify: { fresh: true, path: '/app', selector: 'main', value: 'Saved' },
        },
        scenario('ambiguous', '/app', [{ op: 'visible', selector: 'main,button' }]),
      ],
    },
  ]);
  const { cases } = await runJob(f.dir, 'lane');
  assert.deepEqual(
    cases.map((c) => c.status),
    ['failed', 'needs-review', 'passed', 'failed', 'needs-review'],
  );
  assert.equal(cases[0].problem.errorKind, 'assertion-mismatch');
  assert.equal(cases[1].problem.errorKind, 'prior-presence-missing');
  assert.equal(cases[4].problem.errorKind, 'strict-mode-selector');
  assert.equal(cases[3].verifier.observed, 'Unsaved changes');
  assert.ok((await readFile(join(f.dir, 'lane', cases[3].verifier.screenshot))).length > 100);
});
test('fresh verify and replay build drift and offline probe invalidate work', async (t) => {
  let count = 0;
  const f = await fixture(t, (req, res, send) => send(html + '<main>Here</main>'), {
    build: () => (++count === 4 ? 'B' : 'A'),
  });
  await f.prepare([
    {
      id: 'lane',
      viewport: 'desktop',
      cases: [
        {
          ...scenario('fresh', '/app', [exact('Here')]),
          verify: { fresh: true, path: '/app', selector: 'main', value: 'Here' },
        },
      ],
    },
  ]);
  const rec = await runJob(f.dir, 'lane');
  assert.equal(rec.cases[0].status, 'invalidated');
  assert.equal(rec.cases[0].problem.errorKind, 'build-changed');
  assert.ok(rec.cases[0].builds.some((b) => b.phase === 'verify-start' && b.observed === 'B'));
  assert.equal((await report(f.dir)).verdict, 'incomplete');
  let build = 'A';
  const other = await fixture(t, (req, res, send) => send(html + '<main>Wrong</main>'), {
    build: () => build,
  });
  await other.prepare([
    { id: 'lane', viewport: 'desktop', cases: [scenario('read', '/app', [exact('Correct')])] },
  ]);
  await runJob(other.dir, 'lane');
  build = 'offline';
  const replay = await runJob(other.dir, 'lane', 'read');
  assert.equal(replay.cases[0].problem.errorKind, 'build-probe-failed');
  assert.equal(spawnSync(process.execPath, [cli, 'report', other.dir]).status, 2);
});
test('page errors and 500s produce findings; policy and layout are distinguishable', async (t) => {
  const f = await fixture(t, (req, res, send) => {
    if (req.url === '/app/error') return send('Fault', 500);
    return send(
      html +
        '<main style="width:2222px">Observed</main><script>fetch("/app/error");throw Error("fixture")</script>',
    );
  });
  await f.prepare([
    { id: 'lane', viewport: 'desktop', cases: [scenario('runtime', '/app', [exact('Observed')])] },
  ]);
  const rec = await runJob(f.dir, 'lane');
  assert.equal(rec.cases[0].status, 'failed');
  assert.equal(rec.pages[0].status, 'failed');
  await runJob(f.dir, 'lane', 'runtime');
  await runJob(f.dir, 'lane', '@page-1');
  const r = await report(f.dir);
  assert.ok(r.advisory.length);
  assert.deepEqual(r.missingCodeRoutes, []);
  assert.equal(r.issues.find((i) => i.item === 'runtime').confidence, 'confirmed');
  assert.equal(r.issues.find((i) => i.replayId === '@page-1').confidence, 'confirmed');
  assert.equal(spawnSync(process.execPath, [cli, 'report', f.dir]).status, 1);
});
test('deadline closes a stalled lane with an incomplete receipt', async (t) => {
  const f = await fixture(t, () => {});
  await f.prepare([{ id: 'lane', viewport: 'desktop' }], { laneTimeoutMs: 1100 });
  const rec = await runJob(f.dir, 'lane');
  assert.equal(rec.problem.errorKind, 'lane-timeout');
  assert.equal((await report(f.dir)).verdict, 'incomplete');
});

test('an error emitted during the actual case screenshot changes its terminal status', async (t) => {
  const f = await fixture(t, (req, res, send) => send(html + '<main>Good</main>'));
  await f.prepare([
    { id: 'late', viewport: 'desktop', cases: [scenario('late', '/app', [exact('Good')])] },
  ]);
  const { plan } = await loadPlan(f.dir);
  const browser = await launch();
  t.after(() => browser.close());
  const instrumented = {
    newContext: async (options) => {
      const context = await browser.newContext(options);
      context.on('page', (page) => {
        const capture = page.screenshot.bind(page);
        page.screenshot = async (args) => {
          await page.evaluate(() => console.error('synthetic late error'));
          return capture(args);
        };
      });
      return context;
    },
  };
  const result = await checkCase(instrumented, plan.jobs[0], plan, plan.jobs[0].cases[0], f.dir);
  assert.equal(result.status, 'needs-review');
  assert.deepEqual(result.signals.errors, ['console-error']);
});
test('sixth redirect is blocked before the destination receives a request', async (t) => {
  const f = await fixture(t, (req, res, send, redirect) => {
    const hop = Number(req.url.split('/').pop()) || 0;
    if (hop === 6) return send(html + '<main>Bad</main>');
    redirect('/app/' + (hop + 1));
  });
  await f.prepare([{ id: 'lane', viewport: 'desktop' }]);
  const rec = await runJob(f.dir, 'lane');
  assert.ok(!f.hits.some(([, path]) => path === '/app/6'));
  assert.ok(rec.pages[0].signals.blocked.some((r) => r.type === 'redirect'));
});

test('only the configured WebSocket endpoint receives a handshake', async (t) => {
  const upgrades = [];
  const f = await fixture(
    t,
    (req, res, send) =>
      send(
        html +
          '<main>Starting</main><script>const base="ws://"+location.host;new WebSocket(base+"/ignored");new WebSocket(base+"/hmr").onopen=()=>document.querySelector("main").textContent="Connected"</script>',
      ),
    {
      upgrade(req, socket) {
        upgrades.push(req.url);
        const accept = createHash('sha1')
          .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
          .digest('base64');
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' +
            accept +
            '\r\n\r\n',
        );
        socket.on('data', () => socket.end());
        socket.on('error', () => {});
      },
    },
  );
  await f.prepare(
    [{ id: 'dev', viewport: 'desktop', cases: [scenario('socket', '/app', [exact('Connected')])] }],
    { webSockets: [new URL('/hmr', f.baseUrl).href.replace('http:', 'ws:')] },
  );
  const rec = await runJob(f.dir, 'dev');
  assert.equal(rec.cases[0].status, 'passed', JSON.stringify(rec.cases[0]));
  assert.ok(upgrades.length);
  assert.ok(upgrades.every((path) => path === '/hmr'));
  assert.ok(rec.cases[0].signals.blocked.some((b) => b.type === 'websocket'));
});

test('interactive login persists a synthetic session and rejects visible Git paths', async (t) => {
  const f = await fixture(t, (req, res, send) =>
    send(html + '<main>Fixture identity</main>', 200, {
      'set-cookie': 'test-role=reviewer; Path=/; HttpOnly',
    }),
  );
  execFileSync('git', ['init', '-q', f.root]);
  const state = join(f.root, 'session.json');
  const refused = spawnSync(process.execPath, [cli, 'login', f.baseUrl, state], { encoding: 'utf8' });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /ignored by Git/);
  await writeFile(join(f.root, '.gitignore'), 'session.json\n');
  const child = spawn(process.execPath, [cli, 'login', f.baseUrl, state], {
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 20000,
  });
  let output = '',
    errors = '';
  child.stderr.on('data', (chunk) => {
    errors += chunk;
  });
  child.stdout.on('data', (chunk) => {
    output += chunk;
    if (output.includes('Press Enter') && !child.stdin.writableEnded) child.stdin.end('\n');
  });
  const [status] = await once(child, 'close');
  assert.equal(status, 0, errors);
  assert.match(output, /credentials and PII/);
  const saved = JSON.parse(await readFile(state, 'utf8'));
  assert.ok(saved.cookies.some((cookie) => cookie.name === 'test-role' && cookie.value === 'reviewer'));
});

test('case build change aborts remaining cases even when the DOM assertion passed', async (t) => {
  let probes = 0;
  const f = await fixture(t, (req, res, send) => send(html + '<main>Stable text</main>'), {
    build: () => (++probes >= 4 ? 'B' : 'A'),
  });
  await f.prepare([
    {
      id: 'lane',
      viewport: 'desktop',
      cases: [
        scenario('first', '/app', [exact('Stable text')]),
        scenario('second', '/app', [exact('Stable text')]),
      ],
    },
  ]);
  const receipt = await runJob(f.dir, 'lane');
  assert.equal(receipt.cases.length, 1);
  assert.equal(receipt.cases[0].completedSteps, 1);
  assert.equal(receipt.cases[0].problem.errorKind, 'build-changed');
  assert.equal(receipt.cases[0].builds.at(-1).phase, 'case-end');
  const summary = await report(f.dir);
  assert.equal(summary.verdict, 'incomplete');
  assert.equal(summary.inventory[1].status, 'pending');
});

test('lazy spinner settles automatically while stuck spinner flags loadingShell', async (t) => {
  const f = await fixture(t, (req, res, send) => {
    if (req.url === '/app/stuck') return send(html + '<div id=root>Cargando tienda...</div>');
    return send(
      html +
        '<div id=root>Cargando...</div><script>setTimeout(()=>{root.innerHTML="<main>Loaded Store</main>"},400)</script>',
    );
  });
  await f.prepare(
    [
      {
        id: 'lazy',
        viewport: 'desktop',
        seeds: ['/app'],
        cases: [scenario('settled', '/app', [exact('Loaded Store')])],
      },
      {
        id: 'stuck',
        viewport: 'desktop',
        seeds: ['/app/stuck'],
        cases: [],
      },
    ],
    { settleTimeoutMs: 1200 },
  );
  const lazyRec = await runJob(f.dir, 'lazy');
  assert.equal(lazyRec.pages[0].status, 'observed');
  assert.equal(Boolean(lazyRec.pages[0].loadingShell), false);
  assert.equal(lazyRec.cases[0].status, 'passed');

  const rootStuck = await mkdtemp(join(tmpdir(), 'qa-stuck-'));
  t.after(() => rm(rootStuck, { recursive: true, force: true }));
  const stuckCfg = join(rootStuck, 'plan.json');
  const stuckDir = join(rootStuck, 'run');
  await writeFile(
    stuckCfg,
    JSON.stringify({
      baseUrl: f.baseUrl,
      prefixes: ['/app'],
      buildId: 'A',
      buildProbe: '/app/build',
      settleTimeoutMs: 300,
      codeRoutes: [{ path: '/app/stuck', source: 'fixture' }],
      jobs: [{ id: 'stuck', viewport: 'desktop', seeds: ['/app/stuck'], cases: [] }],
    }),
  );
  await init(stuckCfg, stuckDir);
  const stuckRec = await runJob(stuckDir, 'stuck');
  assert.equal(stuckRec.pages[0].loadingShell, true);
  const rep = await report(stuckDir);
  assert.equal(rep.advisory.some((a) => a.category === 'loading'), true);
  assert.equal(rep.open.some((o) => o.includes('loading spinner')), true);
});

test('ignoreBlockedOrigins aborts external POST telemetry without marking required while keeping unlisted external POST required', async (t) => {
  const extHits = [];
  const extServer = createServer((req, res) => {
    extHits.push([req.method, req.url]);
    res.writeHead(200);
    res.end('ok');
  });
  extServer.listen(0, '127.0.0.1');
  await once(extServer, 'listening');
  t.after(() => {
    extServer.closeAllConnections();
    extServer.close();
  });
  const extOrigin = 'http://127.0.0.1:' + extServer.address().port;

  const f = await fixture(t, (req, res, send) => {
    if (req.url === '/app/unlisted') {
      return send(
        html + '<main>Unlisted</main><script>fetch("http://127.0.0.1:1/beacon",{method:"POST"}).catch(()=>{})</script>',
      );
    }
    return send(
      html +
        '<main>OK</main><script>fetch("' +
        extOrigin +
        '/envelope/",{method:"POST",body:"x"}).catch(()=>{})</script>',
    );
  });
  await f.prepare(
    [
      {
        id: 'ok',
        viewport: 'desktop',
        seeds: ['/app'],
        cases: [scenario('home', '/app', [exact('OK')])],
      },
      {
        id: 'fail',
        viewport: 'desktop',
        seeds: ['/app/unlisted'],
        cases: [],
      },
    ],
    {
      ignoreBlockedOrigins: [extOrigin],
      codeRoutes: [{ path: '/app/', source: 'fixture' }, { path: '/app/unlisted', source: 'fixture' }],
    },
  );
  const okRec = await runJob(f.dir, 'ok');
  assert.equal(extHits.length, 0);
  assert.equal(okRec.pages[0].status, 'observed');
  assert.equal(okRec.pages[0].signals.blocked[0].required, false);
  assert.equal(okRec.cases[0].status, 'passed');

  const failRec = await runJob(f.dir, 'fail');
  assert.equal(failRec.pages[0].status, 'needs-review');
  assert.equal(failRec.pages[0].signals.blocked[0].required, true);
});

test('buildProbeField and buildHeader read flexible build identity and detect drift', async (t) => {
  let metaVal = 'M1';
  let hdrVal = 'H1';
  const f = await fixture(t, (req, res, send) => {
    if (req.url === '/app/meta') {
      return send(JSON.stringify({ meta: { sha: metaVal } }), 200, { 'content-type': 'application/json' });
    }
    if (req.url === '/app/hdr') {
      return send('ok', 200, { 'content-type': 'text/plain', 'x-build-id': hdrVal });
    }
    return send(html + '<main>Flexible</main>');
  });

  const rootMeta = await mkdtemp(join(tmpdir(), 'qa-meta-'));
  t.after(() => rm(rootMeta, { recursive: true, force: true }));
  const metaCfg = join(rootMeta, 'plan.json');
  const metaDir = join(rootMeta, 'run');
  await writeFile(
    metaCfg,
    JSON.stringify({
      baseUrl: f.baseUrl,
      prefixes: ['/app'],
      buildProbe: '/app/meta',
      buildProbeField: 'meta.sha',
      buildId: 'M1',
      jobs: [{ id: 'd', viewport: 'desktop', cases: [scenario('c', '/app', [exact('Flexible')])] }],
    }),
  );
  await init(metaCfg, metaDir);
  const rMeta = await runJob(metaDir, 'd');
  assert.equal(rMeta.cases[0].status, 'passed');
  assert.equal(rMeta.cases[0].builds[0].observed, 'M1');

  const rootHdr = await mkdtemp(join(tmpdir(), 'qa-hdr-'));
  t.after(() => rm(rootHdr, { recursive: true, force: true }));
  const hdrCfg = join(rootHdr, 'plan.json');
  const hdrDir = join(rootHdr, 'run');
  await writeFile(
    hdrCfg,
    JSON.stringify({
      baseUrl: f.baseUrl,
      prefixes: ['/app'],
      buildProbe: '/app/hdr',
      buildHeader: 'x-build-id',
      buildId: 'H1',
      jobs: [{ id: 'd', viewport: 'desktop', cases: [scenario('c', '/app', [exact('Flexible')])] }],
    }),
  );
  await init(hdrCfg, hdrDir);
  const rHdr = await runJob(hdrDir, 'd');
  assert.equal(rHdr.cases[0].status, 'passed');
  hdrVal = 'H2';
  const rDrift = await runJob(hdrDir, 'd', 'c');
  assert.equal(rDrift.cases[0].status, 'invalidated');
  assert.equal(rDrift.cases[0].problem.errorKind, 'build-changed');
});
