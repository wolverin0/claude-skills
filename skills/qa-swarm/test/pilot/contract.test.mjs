import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {certify, recordLane, sha} from './contract.mjs';
import {startFixture} from './fixture.mjs';

const run = {buildId:'build-A', fixtureId:'fresh', mode:'http'};
const data = {
  inventory:{caseId:'last-seat', initialBooked:0, expectedBooked:1},
  explorer:{caseId:'last-seat', actor:'writer', status:201},
  verifier:{caseId:'last-seat', actor:'reviewer', status:200, booked:1}
};
async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(),'qa-contract-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return root;
}
async function seed(root, values=data, identity=run) {
  await Promise.all(Object.entries(values).map(([lane,evidence])=>recordLane(root,identity,lane,evidence)));
}

test('healthy and false-save separated by durable state, not the success receipt', async t=>{
  const good=await workspace(t), bad=await workspace(t);
  await seed(good);
  await seed(bad,{...data,verifier:{...data.verifier,booked:0}});
  assert.equal((await certify(good,run)).status,'passed');
  assert.equal((await certify(bad,run)).status,'failed');
});
test('missing terminal lane must not certify', async t=>{
  const root=await workspace(t);
  await seed(root,{inventory:data.inventory, explorer:data.explorer});
  await assert.rejects(certify(root,run),{code:'ENOENT'});
});
test('a screenshot or claim cannot replace the independent numeric observation', async t=>{
  const root=await workspace(t);
  await seed(root,{...data,verifier:{...data.verifier,booked:undefined,assertion:'Success'}});
  await assert.rejects(certify(root,run),/No valid durable-state observation/);
});
test('cross-build or cross-fixture evidence must not certify', async t=>{
  const root=await workspace(t);
  await seed(root,{inventory:data.inventory,explorer:data.explorer});
  await recordLane(root,{...run,fixtureId:'stale'},'verifier',data.verifier);
  await assert.rejects(certify(root,run),/Wrong fixtureId/);
  await assert.rejects(certify(root,{...run,buildId:'other'}),/Wrong buildId/);
});
test('two writers for a lane cannot overwrite the first terminal receipt',async t=>{
  const root=await workspace(t);
  const outcomes=await Promise.allSettled([recordLane(root,run,'inventory',data.inventory),
    recordLane(root,run,'inventory',data.inventory)]);
  assert.equal(outcomes.filter(o=>o.status==='fulfilled').length,1);
  assert.equal(outcomes.find(o=>o.status==='rejected').reason.code,'EEXIST');
});
test('browser receipt stays bound to its captured screenshot',async t=>{
  const root=await workspace(t), browserRun={...run,mode:'browser'};
  const png=Buffer.from('89504e470d0a1a0a','hex'); // stub bytes, not a browser test
  const view={errors:[],overflow:false,screenshotSha:sha(png)};
  await seed(root,{...data,explorer:{...data.explorer,...view,uiStatus:'Reserved'},
    verifier:{...data.verifier,...view,uiStatus:'Seats booked: 1'}},browserRun);
  await writeFile(join(root,'explorer.png'),png);
  await writeFile(join(root,'verifier.png'),Buffer.concat([png,Buffer.from('changed')]));
  await assert.rejects(certify(root,browserRun),/Screenshot altered/);
});
test('two requests competing for the only seat do not both succeed on the healthy fixture',async t=>{
  let claim, release;
  const claimed = new Promise(done => { claim = done; });
  const gate = new Promise(done => { release = done; });
  const f = await startFixture('healthy', async () => { claim(); await gate; });
  t.after(() => f.close());
  const reserve = actor => fetch(f.url+'/api/reserve', {
    method:'POST', headers:{'x-fixture-actor':actor}, signal:AbortSignal.timeout(4000)
  });
  const first = reserve('writer');
  try {
    await claimed;
    // The writer holds the only seat and has not committed yet.
    assert.equal((await reserve('reviewer')).status,409);
  } finally { release(); }
  assert.equal((await first).status,201);
  assert.equal((await (await fetch(f.url+'/api/seats?actor=reviewer')).json()).booked,1);
});
