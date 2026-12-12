#!/usr/bin/env node
/**
 * Real Browser Smoke Gate against built production dist/ via `vite preview`.
 * Asserts:
 *   - HTTP status < 400
 *   - Zero uncaught `pageerror`
 *   - Non-empty `#root` rendered (proves lazy chunks actually loaded!)
 *   - Zero horizontal overflow at mobile 375x812
 * Emits .harness/artifacts/smoke-browser.json and proof screenshots.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { chromium } from 'playwright';

const routes = (process.env.SMOKE_ROUTES || '/,/orders,/store,/track')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const artifactsDir = path.resolve(process.env.HARNESS_ARTIFACTS || '.harness/artifacts');
fs.mkdirSync(artifactsDir, { recursive: true });

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

async function waitForHttp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Preview server did not respond at ${url} within ${timeoutMs}ms`);
}

const port = await findFreePort();
const baseUrl = `http://127.0.0.1:${port}`;
const server = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
  stdio: 'ignore',
  detached: false,
});

const report = { baseUrl, routes: [], overall: 'FAIL' };
let browser;
try {
  await waitForHttp(baseUrl);
  browser = await chromium.launch({ headless: true });

  for (const vp of [
    { name: 'desktop', width: 1280, height: 800 },
    { name: 'mobile', width: 375, height: 812 },
  ]) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    for (const route of routes) {
      const page = await ctx.newPage();
      const pageErrors = [];
      const consoleErrors = [];
      const failedChunks = [];
      page.on('pageerror', (e) => pageErrors.push(String(e)));
      page.on('console', (m) => {
        if (m.type() === 'error') {
          const txt = m.text();
          // Ignore expected sandbox Supabase network errors when offline/dummy URL
          if (!txt.includes('sandbox.supabase.co') && !txt.includes('ERR_NAME_NOT_RESOLVED')) {
            consoleErrors.push(txt);
          }
        }
      });
      page.on('response', (res) => {
        if (res.url().startsWith(baseUrl) && res.status() >= 400 && res.url().includes('/assets/')) {
          failedChunks.push(`${res.status()} ${res.url()}`);
        }
      });

      const resp = await page.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await page.waitForTimeout(1200);
      const metrics = await page.evaluate(() => {
        const root = document.querySelector('#root');
        return {
          rootHtmlLen: root ? root.innerHTML.length : 0,
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        };
      });
      const overflowPx = Math.max(0, metrics.scrollWidth - metrics.clientWidth);
      const passed =
        (resp?.status() ?? 500) < 400 &&
        pageErrors.length === 0 &&
        failedChunks.length === 0 &&
        metrics.rootHtmlLen > 20 &&
        (vp.name !== 'mobile' || overflowPx <= 2);

      if (route === '/' || !passed) {
        const safe = route.replace(/[^a-z0-9]/gi, '_') || 'home';
        await page.screenshot({ path: path.join(artifactsDir, `smoke-${vp.name}-${safe}.png`) });
      }
      report.routes.push({
        viewport: vp.name,
        route,
        httpStatus: resp?.status() ?? 0,
        rootHtmlLen: metrics.rootHtmlLen,
        overflowPx,
        pageErrors,
        consoleErrors,
        failedChunks,
        passed,
      });
      await page.close();
    }
    await ctx.close();
  }

  const allOk = report.routes.every((r) => r.passed);
  report.overall = allOk ? 'PASS' : 'FAIL';
  fs.writeFileSync(path.join(artifactsDir, 'smoke-browser.json'), JSON.stringify(report, null, 2));
  const passCount = report.routes.filter((r) => r.passed).length;
  console.log(`smoke_browser: ${report.overall} (${passCount}/${report.routes.length} route/viewport checks passed)`);
  if (!allOk) {
    for (const r of report.routes.filter((x) => !x.passed)) {
      console.error(`  FAIL [${r.viewport}] ${r.route}: http=${r.httpStatus} rootLen=${r.rootHtmlLen} overflow=${r.overflowPx}px pageErrors=${r.pageErrors.length} failedChunks=${r.failedChunks.length}`);
    }
    process.exitCode = 1;
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  server.kill('SIGTERM');
}
