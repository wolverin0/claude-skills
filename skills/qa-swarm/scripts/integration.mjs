import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { init, runJob, report } from './qa.mjs';

const root=await mkdtemp(join(tmpdir(),'qa-swarm-integration-'));
const server=createServer((req,res)=>{
  const path=new URL(req.url,'http://localhost').pathname;
  const respond=(status,body,type='text/html')=>{res.writeHead(status,{'content-type':type});res.end(body);};
  if(path==='/build')return respond(200,JSON.stringify({buildId:'integration-1'}),'application/json');
  const header='<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,">';
  if(path==='/')return respond(200,header+'<h1>Fixture</h1><a href="/orders">Orders</a><a href="/settings">Settings</a>');
  if(path==='/orders')return respond(200,header+'<h1>Orders</h1><button onclick="document.querySelector(\'#dialog\').showModal()">Details</button><dialog id="dialog"><p>Three orders</p></dialog>');
  if(path==='/settings')return respond(200,header+'<h1>Settings</h1><p id="status">Off</p>');
  return respond(404,header+'<h1>Missing</h1>');
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
try{
  const baseUrl='http://127.0.0.1:'+server.address().port;
  const conf={baseUrl,buildId:'integration-1',buildProbe:'/build',
    codeRoutes:[{path:'/orders',source:'integration.mjs:12'},{path:'/settings',source:'integration.mjs:13'}],
    jobs:[
      {id:'mobile',viewport:'mobile',cases:[{id:'orders-dialog',path:'/orders',
        steps:[{op:'click',selector:'button'},{op:'text',selector:'dialog',value:'Three orders'}]}]},
      {id:'desktop',viewport:'desktop',cases:[{id:'setting',path:'/settings',steps:[{op:'text',selector:'#status',value:'Off'}]}]}
    ]};
  const config=join(root,'config.json'), run=join(root,'run');
  await writeFile(config,JSON.stringify(conf));
  await init(config,run);
  await Promise.all(['mobile','desktop'].map(j=>runJob(run,j)));
  const healthy=await report(run);
  assert.equal(healthy.verdict,'verified-scoped',JSON.stringify(healthy.issues));
  assert.deepEqual(healthy.receipts.map(r=>r.pages.length),[3,3]);
  const faultyRun=join(root,'faulty');
  conf.jobs[1].cases[0].steps[0].value='On';
  await writeFile(config,JSON.stringify(conf));
  await init(config,faultyRun);
  await Promise.all(['mobile','desktop'].map(j=>runJob(faultyRun,j)));
  await runJob(faultyRun,'desktop','setting');
  const faulty=await report(faultyRun);
  assert.equal(faulty.verdict,'findings');
  assert.ok(faulty.issues.some(i=>i.item==='setting'&&i.replay==='failed'));
  await assert.rejects(runJob(run,'mobile'),{code:'EEXIST'});
  const png=join(run,'mobile','page-1.png');
  await writeFile(png,Buffer.concat([await readFile(png),Buffer.from('tampered')]));
  assert.equal((await report(run)).verdict,'incomplete');
  console.log('Browser integration passed: dynamic discovery, two parallel browser lanes, modal assertion, independent failing replay, duplicate-writer and run integrity checks.');
}finally{
  await new Promise(done=>server.close(done));
  await rm(root,{recursive:true,force:true});
}
