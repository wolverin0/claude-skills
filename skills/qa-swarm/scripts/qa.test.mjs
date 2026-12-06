import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {init,permits,report,scoped} from './qa.mjs';

const raw={baseUrl:'http://127.0.0.1:4000/',prefixes:['/app'],entry:'/app',
  jobs:[{id:'mobile',viewport:'mobile'},{id:'desktop',viewport:'desktop'}]};
async function setup(t,conf,allowWrites=false){
  const root=await mkdtemp(join(tmpdir(),'qa-swarm-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const config=join(root,'config.json'),run=join(root,'run');
  await writeFile(config,JSON.stringify(conf));
  return {root,run,config,plan:await init(config,run,allowWrites)};
}
test('a run is incomplete without all terminal lane receipts',async t=>{
  const {run}=await setup(t,raw);
  const r=await report(run);
  assert.equal(r.verdict,'incomplete');
  assert.deepEqual(r.missing,['mobile','desktop']);
});
test('a fabricated or wrong-plan receipt cannot pass',async t=>{
  const {run}=await setup(t,raw);
  await mkdir(join(run,'mobile'));
  await writeFile(join(run,'mobile','receipt.json'),JSON.stringify({terminal:true,planSha:'other'}));
  assert.deepEqual((await report(run)).missing,['mobile','desktop']);
});
test('path prefix does not include sibling and navigation does not leak origins',()=>{
  assert.throws(()=>scoped('/apple',raw.baseUrl,raw.prefixes),/outside/);
  assert.throws(()=>scoped('https://example.com/app',raw.baseUrl,raw.prefixes),/Cross-origin/);
  assert.equal(scoped('/app/orders',raw.baseUrl,raw.prefixes).pathname,'/app/orders');
});
test('default policy blocks mutations, cross-origin document navigation and unapproved reads',async t=>{
  const {plan}=await setup(t,{...raw,readOrigins:['https://static.example.org']});
  assert.equal(permits({url:raw.baseUrl+'app',method:'POST'},plan,false,false),false);
  assert.equal(permits({url:'https://static.example.org/css',method:'GET'},plan,false,true),false);
  assert.equal(permits({url:'https://static.example.org/css',method:'GET'},plan,false,false),true);
  assert.equal(permits({url:'https://other.example.org/css',method:'GET'},plan,false,false),false);
});
test('write rules are exact, opt-in and require a test environment',async t=>{
  const withRules={...raw,writeRules:[{method:'POST',path:'/app/save'}]};
  await assert.rejects(setup(t,withRules),/allow-writes/);
  await assert.rejects(setup(t,withRules,true),/test environment/);
  const {plan}=await setup(t,{...withRules,testEnvironment:true},true);
  const can=(path,writing)=>permits({url:new URL(path,raw.baseUrl).href,method:'POST'},plan,writing,false);
  assert.equal(can('/app/save',false),false);
  assert.equal(can('/app/save',true),true);
  assert.equal(can('/app/save/another',true),false);
  assert.equal(can('/app/save?unexpected=1',true),false);
});
test('manual E2E cases need an explicit assertion and mutation needs fresh read',async t=>{
  const conf={...raw,jobs:[{id:'j',viewport:'desktop',cases:[{id:'bad',path:'/app',steps:[{op:'click',selector:'button'}]}]}]};
  await assert.rejects(setup(t,conf),/assertion/);
  conf.testEnvironment=true;
  conf.writeRules=[{method:'POST',path:'/app/save'}];
  conf.jobs[0].cases[0].mutates=true;
  conf.jobs[0].cases[0].steps.push({op:'visible',selector:'output'});
  await assert.rejects(setup(t,conf,true),/fresh read/);
});
