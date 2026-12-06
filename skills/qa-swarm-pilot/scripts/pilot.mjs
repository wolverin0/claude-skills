import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFixture } from './fixture.mjs';
import { certify, recordLane, sha, writeNew } from './contract.mjs';

const args = process.argv.slice(2);
assert.ok(args.length === 0 || (args.length === 1 && args[0] === '--browser'), 'Usage: node scripts/pilot.mjs [--browser]');
const browserMode = args.includes('--browser');
const out = resolve(fileURLToPath(new URL('../qa-runs/', import.meta.url)));
await mkdir(out,{recursive:true});
const runRoot = await mkdtemp(join(out,'booking-'));
console.log('Artifacts: '+runRoot);
let browser;
if (browserMode) {
  const {chromium} = await import('playwright-core');
  browser = await chromium.launch({headless:true, ...(process.env.QA_CHROMIUM_PATH ?
    {executablePath:process.env.QA_CHROMIUM_PATH} : {})});
}

async function browserLane(url, root, lane, actor) {
  const mobile = lane === 'explorer';
  const context = await browser.newContext({viewport:mobile?{width:390,height:844}:{width:1366,height:768},
    isMobile:mobile, hasTouch:mobile});
  try {
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    page.on('console', event => { if (event.type() === 'error') errors.push(event.text()); });
    await page.goto(url+'/?actor='+actor);
    await page.getByText('Signed in as '+actor,{exact:true}).waitFor();
    await page.getByText(/^Seats booked: [01]$/).waitFor();
    let result;
    if (mobile) {
      const [response] = await Promise.all([page.waitForResponse(r=>r.url()===url+'/api/reserve'),
        page.getByRole('button',{name:'Reserve'}).click()]);
      await page.getByRole('status').filter({hasText:'Reserved'}).waitFor();
      result = {status:response.status(), uiStatus:await page.getByRole('status').innerText()};
    } else {
      const response = await context.request.get(url+'/api/seats?actor='+actor);
      const seats = await response.json();
      assert.equal(seats.actor, actor);
      result = {status:response.status(), booked:seats.booked, uiStatus:await page.locator('#inventory').innerText()};
    }
    const screenshot = join(root,lane+'.png');
    await page.screenshot({path:screenshot,animations:'disabled'});
    return {caseId:'last-seat',actor,...result,errors,
      overflow:await page.evaluate(()=>document.documentElement.scrollWidth > innerWidth),
      screenshotSha:sha(await readFile(screenshot))};
  } finally { await context.close(); }
}

async function scenario(variant) {
  const root = join(runRoot,variant);
  await mkdir(root);
  const fixture = await startFixture(variant);
  try {
    const {buildId,fixtureId,url} = fixture;
    const run = {buildId,fixtureId,mode:browserMode?'browser':'http'};
    const health = await fetch(url+'/health');
    assert.deepEqual(await health.json(),{buildId,fixtureId});
    await writeNew(root,'run.json',run);
    const initial = await fetch(url+'/api/seats?actor=reviewer');
    assert.equal(initial.status,200);
    const firstRead = await initial.json();
    assert.equal(firstRead.actor,'reviewer');
    await recordLane(root,run,'inventory',{caseId:'last-seat',initialBooked:firstRead.booked,expectedBooked:1});
    if (browserMode) {
      await recordLane(root,run,'explorer',await browserLane(url,root,'explorer','writer'));
      await recordLane(root,run,'verifier',await browserLane(url,root,'verifier','reviewer'));
    } else {
      const mutation = await fetch(url+'/api/reserve',{method:'POST',headers:{'x-fixture-actor':'writer'}});
      assert.equal((await mutation.json()).actor,'writer');
      await recordLane(root,run,'explorer',{caseId:'last-seat',actor:'writer',status:mutation.status});
      const read = await fetch(url+'/api/seats?actor=reviewer');
      const result = await read.json();
      assert.equal(result.actor,'reviewer');
      await recordLane(root,run,'verifier',{caseId:'last-seat',actor:'reviewer',status:read.status,booked:result.booked});
    }
    const report=await certify(root,run);
    await writeNew(root,'report.json',report);
    console.log(`${variant}: ${report.status} (expected booked=${report.expectedBooked}, observed=${report.observedBooked})`);
    return report.status;
  } finally { await fixture.close(); }
}

try {
  assert.equal(await scenario('healthy'),'passed','Healthy control must pass');
  assert.equal(await scenario('faulty'),'failed','False save must be detected');
  console.log('Pilot passed: healthy control green, planted defect detected. Mode: '+(browserMode?'browser':'http'));
} finally { await browser?.close(); }
