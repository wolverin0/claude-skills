import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile, rm, lstat, realpath } from 'node:fs/promises';
import { join, resolve, dirname, relative, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

const digest = value => createHash('sha256').update(value).digest('hex');
const encode = o => JSON.stringify(o, null, 2)+'\n';
const json = async p => JSON.parse(await readFile(p,'utf8'));
const idRE = /^[a-z0-9][a-z0-9_-]{0,49}$/i;
const engines = {mobile:[390,844],tablet:[768,1024],desktop:[1366,768]};
const readMethods = new Set(['GET','HEAD','OPTIONS']);
function id(v){assert.ok(typeof v==='string' && idRE.test(v),'Invalid ID');return v;}
function array(a,n,label){assert.ok(Array.isArray(a) && a.length<=n,'Invalid '+label);return a;}
function str(s,n=400){assert.ok(typeof s==='string' && s.length>0 && s.length<=n,'Invalid string');return s;}
function url(s){
  const u=new URL(s);
  assert.ok(['http:','https:'].includes(u.protocol) && !u.username && !u.password,'Expected an HTTP(S) URL without credentials');
  return u;
}
function prefix(p){assert.ok(typeof p==='string' && /^\/(?!\/)[^?#\\]*$/.test(p),'Invalid path prefix');return p;}
const covered=(p,ps)=>ps.some(x=>x==='/'||p===x||p.startsWith(x.endsWith('/')?x:x+'/'));
function within(dir,path) {
  const rel=relative(dir,path);
  assert.ok(rel && rel!=='..' && !rel.startsWith('..'+(process.platform==='win32'?'\\':'/')) && !isAbsolute(rel),'File outside permitted directory');
  return path;
}
export function scoped(raw,base,prefixes){
  const u=url(new URL(raw,base).href);
  assert.equal(u.origin,new URL(base).origin,'Cross-origin page');
  assert.ok(covered(u.pathname,prefixes),'Page outside approved paths');
  return u;
}
function actionableRoute(candidate,plan) {
  try {
    const u=scoped(candidate,plan.baseUrl,plan.prefixes);
    if(u.search || (u.hash && !u.hash.startsWith('#/')) ||
      /\b(logout|log-out|signout|sign-out|unsubscribe|delete|remove|destroy|confirm-payment)\b/i.test(u.pathname+u.hash))return null;
    return u.href;
  } catch {return null;}
}
function normalizePlan(raw,allowWrites) {
  const start=url(str(raw.baseUrl));
  assert.ok(!start.search && !start.hash,'Use a clean base URL; supply paths separately');
  const prefixes=[...new Set(array(raw.prefixes??['/'],20,'prefixes').map(prefix))];
  assert.ok(prefixes.length);
  const entry=raw.entry??start.pathname;
  const plan={baseUrl:start.href,prefixes,entry:scoped(entry,start,prefixes).href,
    sourceSha:raw.sourceSha?str(raw.sourceSha,100):null,buildId:raw.buildId?str(raw.buildId,150):null,
    buildProbe:raw.buildProbe?scoped(str(raw.buildProbe),start,prefixes).href:null,
    readySelector:raw.readySelector?str(raw.readySelector):null,
    readOrigins:[...new Set(array(raw.readOrigins??[],12,'read origins').map(x=>url(x).origin))],
    testEnvironment:raw.testEnvironment===true,writeRules:[],codeRoutes:[],notes:[]};
  if(plan.buildProbe) assert.ok(plan.buildId,'buildProbe requires buildId');
  assert.ok(!allowWrites || plan.testEnvironment,'Writes require an explicitly approved test environment');
  if(!allowWrites) assert.ok(!raw.writeRules?.length,'Write rules require --allow-writes');
  plan.writeRules=array(raw.writeRules??[],25,'writeRules').map(r=>{
    assert.ok(['POST','PATCH','PUT','DELETE'].includes(r.method),'Unsupported write verb');
    const p=prefix(r.path);
    assert.ok(p!=='/'&&covered(p,prefixes),'Mutation needs an exact approved path');
    return {method:r.method,path:p};
  });
  plan.jobs=array(raw.jobs,36,'jobs').map(j=>{
    assert.ok(Object.hasOwn(engines,j.viewport),'Unknown viewport');
    const maxPages=j.maxPages??12;
    assert.ok(Number.isInteger(maxPages)&&maxPages>=1&&maxPages<=40,'Invalid maxPages');
    return {id:id(j.id),role:id(j.role??'guest'),viewport:j.viewport,maxPages,
      storageState:j.storageState?str(j.storageState,200):null,
      identitySelector:j.identitySelector?str(j.identitySelector):null,
      seeds:[...new Set(array(j.seeds??[plan.entry],40,'seeds').map(x=>scoped(str(x),start,prefixes).href))],
      cases:array(j.cases??[],25,'cases').map(c=>{
        const path=scoped(str(c.path),start,prefixes).href;
        const steps=array(c.steps,16,'steps').map(s=>{
          assert.ok(['click','fill','visible','text','absent'].includes(s.op),'Unknown step');
          return {op:s.op,selector:str(s.selector),
            ...(['fill','text'].includes(s.op)?{value:str(s.value,1500)}:{})};
        });
        assert.ok(steps.length && ['visible','text','absent'].includes(steps.at(-1).op),'Case must end in an assertion');
        if(c.mutates) {
          assert.ok(allowWrites&&plan.writeRules.length,'Mutation not authorized');
          assert.ok(c.verify?.fresh===true,'Write case needs independent fresh read');
        }
        const verify=c.verify?{path:scoped(str(c.verify.path),start,prefixes).href,
          selector:str(c.verify.selector),value:str(c.verify.value),fresh:c.verify.fresh===true,
          peerJob:c.verify.peerJob?id(c.verify.peerJob):null}:null;
        return {id:id(c.id),path,steps,mutates:c.mutates===true,verify};
      })
    };
  });
  assert.ok(plan.jobs.length,'No browser lanes');
  assert.equal(new Set(plan.jobs.map(j=>j.id)).size,plan.jobs.length,'Duplicate jobs');
  for(const j of plan.jobs) {
    assert.equal(new Set(j.cases.map(c=>c.id)).size,j.cases.length,'Duplicate cases');
    if(j.storageState)assert.ok(j.identitySelector,'Authorized role requires a positive identity selector');
    for (const c of j.cases) if(c.verify?.peerJob){
      const peer=plan.jobs.find(x=>x.id===c.verify.peerJob);
      assert.ok(c.verify.fresh&&peer&&peer.id!==j.id&&peer.storageState&&j.storageState&&
        peer.storageState!==j.storageState&&peer.identitySelector!==j.identitySelector,'Peer verifier needs distinct test identities and a fresh context');
    }
  }
  const writingJobs=plan.jobs.filter(j=>j.cases.some(c=>c.mutates));
  assert.ok(writingJobs.length<=1,'Use one write lane per run; reset or isolate fixture before another run');
  plan.codeRoutes=array(raw.codeRoutes??[],800,'codeRoutes').map(x=>({path:str(x.path),source:str(x.source,240)}));
  plan.notes=array(raw.notes??[],100,'notes').map(x=>str(x,1000));
  return plan;
}
async function saveNew(path,content){
  const tmp=path+'.pending';
  await writeFile(tmp,content,{flag:'wx'});
  try{await copyFile(tmp,path,constants.COPYFILE_EXCL);}
  finally{await rm(tmp,{force:true});}
}
export async function init(configPath,dir,allowWrites=false){
  const p=normalizePlan(await json(configPath),allowWrites);
  p.configDir=await realpath(dirname(resolve(configPath)));
  await mkdir(dir,{recursive:false});
  await saveNew(join(dir,'plan.json'),encode(p));
  return p;
}
export function permits(request,{baseUrl,prefixes,readOrigins,writeRules},useWrites,mainNavigate) {
  const u=url(request.url), same=u.origin===url(baseUrl).origin;
  const read=readMethods.has(request.method);
  if(mainNavigate) return same && covered(u.pathname,prefixes) && read;
  if(!same)return read&&readOrigins.includes(u.origin);
  if(read)return true;
  return useWrites&&!u.search&&!u.hash&&writeRules.some(r=>r.method===request.method&&r.path===u.pathname);
}
function slimURL(raw){try{const u=url(raw);return u.origin+u.pathname;}catch{return 'non-http';}}
function addLimited(list,v){if(list.length<80)list.push(v);}
const tidy = s=>String(s??'').replace(/\s+/g,' ').trim().slice(0,140);
async function snapshot(page){
  return page.evaluate(()=>{
    const visible=e=>Boolean(e.getClientRects().length) && getComputedStyle(e).visibility!=='hidden';
    const clip=s=>(s??'').replace(/\s+/g,' ').trim().slice(0,120);
    return {title:document.title.slice(0,100),overflow:document.documentElement.scrollWidth>innerWidth+2,
      links:[...document.querySelectorAll('a[href]')].filter(visible).slice(0,301).map(a=>a.href),
      elements:[...document.querySelectorAll('button,[role="button"],input,textarea,select,dialog,[role="dialog"],[role="tab"],[role="checkbox"],details')]
      .filter(visible).slice(0,301).map(e=>({kind:e.getAttribute('role')||e.tagName.toLowerCase(),
        label:clip(e.getAttribute('aria-label')||e.labels?.[0]?.textContent||
          (e.matches('button,[role="button"],[role="tab"]')?e.textContent:'')||e.getAttribute('placeholder')),
        disabled:e.matches(':disabled,[aria-disabled=true]')}))};
  });
}
async function browserContext(browser,job,plan,issues,allowMutation){
  const [width,height]=engines[job.viewport];
  let storageState;
  if(job.storageState){
    const p=within(plan.configDir,await realpath(resolve(plan.configDir,job.storageState)));
    assert.ok((await lstat(p)).isFile(),'Invalid storage state');
    storageState=p;
  }
  const context=await browser.newContext({viewport:{width,height},
    isMobile:job.viewport==='mobile',hasTouch:job.viewport!=='desktop',serviceWorkers:'block',
    acceptDownloads:false,...(storageState?{storageState}:{} )});
  try {
    await context.routeWebSocket('**/*',ws=>{
      addLimited(issues.blocked,{method:'WS',url:slimURL(ws.url()),type:'websocket'});
      return ws.close({code:1008,reason:'QA scope'});
    });
    await context.route('**/*',async route=>{
      const req=route.request();
      let allowed=false;
      try{allowed=permits({url:req.url(),method:req.method()},plan,allowMutation,
        req.isNavigationRequest() && req.frame().parentFrame()===null);}catch{}
      if(allowed) {
        let response;
        try {
          // Route interception is not guaranteed on later redirects. Never follow a redirect here.
          response=await route.fetch({maxRedirects:0,maxRetries:0,timeout:12000});
          if(response.status()<300||response.status()>=400)
            return await route.fulfill({response});
        } catch { /* report and stop; don't retry an ambiguous request */ }
        finally {await response?.dispose();}
      }
      addLimited(issues.blocked,{method:req.method(),url:slimURL(req.url()),type:req.resourceType()});
      return route.abort('blockedbyclient');
    });
    return context;
  }catch(e){await context.close();throw e;}
}
async function pageFor(ctx,issues){
  const p=await ctx.newPage();
  p.setDefaultTimeout(4500);
  p.setDefaultNavigationTimeout(12000);
  p.on('pageerror',()=>addLimited(issues.errors,'uncaught-page-error'));
  p.on('console',m=>{if(m.type()==='error')addLimited(issues.errors,'console-error');});
  p.on('response',res=>{if(res.status()>=400)addLimited(issues.http,{url:slimURL(res.url()),status:res.status()});});
  p.on('requestfailed',req=>{if(req.failure()?.errorText!=='net::ERR_ABORTED')
    addLimited(issues.network,{url:slimURL(req.url()),type:req.resourceType()});});
  return p;
}
async function navigate(p,path,job,plan){
  scoped(path,plan.baseUrl,plan.prefixes);
  const reply=await p.goto(path,{waitUntil:'domcontentloaded'});
  const actual=scoped(p.url(),plan.baseUrl,plan.prefixes);
  const expected=url(path);
  const normalize=x=>x.replace(/\/$/,'')||'/';
  assert.ok(normalize(actual.pathname)===normalize(expected.pathname) && (!expected.hash||actual.hash===expected.hash),'Unexpected page redirect');
  assert.ok(reply && reply.status()<400,'Page request failed');
  if(job.identitySelector)await p.locator(job.identitySelector).waitFor({state:'visible'});
  if(plan.readySelector)await p.locator(plan.readySelector).waitFor({state:'visible'});
  await p.locator('body').waitFor({state:'visible'});
  assert.ok(tidy(await p.locator('body').innerText()),'Blank page');
}
const issues=()=>({errors:[],http:[],network:[],blocked:[]});
const problematic=i=>i.errors.length || i.http.length || i.network.length || i.blocked.length;
async function verifyBuild(ctx,plan){
  if(!plan.buildProbe)return null;
  const r=await ctx.request.get(plan.buildProbe,{maxRedirects:0,timeout:5000});
  assert.ok(r.ok(),'Build probe failed');
  const body=await r.json();
  assert.equal(body.buildId,plan.buildId,'Build changed');
  return body.buildId;
}
async function walk(browser,job,plan,leaf){
  const errors=issues();
  const ctx=await browserContext(browser,job,plan,errors,false);
  const pages=[], visited=new Set(), todo=[...job.seeds];
  let observedBuild;
  try{
    observedBuild=await verifyBuild(ctx,plan);
    while(todo.length&&pages.length<job.maxPages){
      const next=todo.shift();
      if(visited.has(next))continue;
      visited.add(next);
      const mark=Object.fromEntries(Object.keys(errors).map(k=>[k,errors[k].length]));
      const p=await pageFor(ctx,errors);
      const row={url:next,status:'failed'};
      try{
        await navigate(p,next,job,plan);
        const s=await snapshot(p);
        row.title=tidy(s.title);
        row.overflow=s.overflow;
        row.elements=s.elements.slice(0,300);
        row.links=s.links.map(x=>actionableRoute(x,plan)).filter(Boolean);
        row.truncated=s.links.length>300||s.elements.length>300;
        for(const link of row.links)if(!visited.has(link)&&!todo.includes(link)&&todo.length<500)todo.push(link);
        if(todo.length===500)row.truncated=true;
        delete row.links;
        const name='page-'+(pages.length+1)+'.png';
        await p.screenshot({path:join(leaf,name),timeout:7000,animations:'disabled'});
        row.screenshot=name;
        row.screenshotSha=digest(await readFile(join(leaf,name)));
        row.status=row.overflow?'failed':'observed';
      }catch{row.problem='navigation-or-capture-failed';}
      finally{await p.close();}
      row.signals=Object.fromEntries(Object.keys(errors).map(k=>[k,errors[k].slice(mark[k])]));
      if(problematic(row.signals) && row.status==='observed')row.status='needs-review';
      pages.push(row);
    }
    await verifyBuild(ctx,plan);
  }finally{await ctx.close();}
  return {pages,remaining:todo.filter(x=>!visited.has(x)),observedBuild};
}
const waitForText=async (locator,value)=>{
  await locator.filter({hasText:value}).waitFor({state:'visible'});
};
async function checkCase(browser,job,plan,c,leaf,suffix) {
  const i=issues();
  const ctx=await browserContext(browser,job,plan,i,c.mutates);
  let status='failed', completedSteps=0, screenshot=null, screenshotSha=null, problem=null;
  let p;
  try{
    await verifyBuild(ctx,plan);
    p=await pageFor(ctx,i);
    await navigate(p,c.path,job,plan);
    for(const s of c.steps){
      const l=p.locator(s.selector);
      if(s.op==='click')await l.click();
      if(s.op==='fill')await l.fill(s.value);
      if(s.op==='visible')await l.waitFor({state:'visible'});
      if(s.op==='absent')await l.waitFor({state:'hidden'});
      if(s.op==='text')await waitForText(l,s.value);
      completedSteps++;
    }
    if(c.verify){
      const otherJob=plan.jobs.find(j=>j.id===c.verify.peerJob)??job;
      const other=c.verify.fresh?await browserContext(browser,otherJob,plan,i,false):ctx;
      try{
        const view=await pageFor(other,i);
        try{
          await navigate(view,c.verify.path,otherJob,plan);
          await waitForText(view.locator(c.verify.selector),c.verify.value);
        }finally{await view.close();}
      }finally{if(other!==ctx)await other.close();}
    }
    await verifyBuild(ctx,plan);
    status=problematic(i)?'needs-review':'passed';
  }catch{problem='step-or-verification-failed';}
  finally{
    if(p)try{screenshot='case-'+c.id+suffix+'.png';await p.screenshot({path:join(leaf,screenshot),timeout:4000});
      screenshotSha=digest(await readFile(join(leaf,screenshot)));
    }catch{screenshot=null;if(status==='passed')status='needs-review';}
    await ctx.close();
  }
  return {id:c.id,status,completedSteps,steps:c.steps.length,problem,signals:i,screenshot,screenshotSha};
}
async function loadPlan(dir){
  const bytes=await readFile(join(dir,'plan.json'));
  return {plan:JSON.parse(bytes),planSha:digest(bytes)};
}
export async function runJob(dir,jobId,replayCase=null){
  id(jobId);
  if(replayCase)id(replayCase);
  const {plan,planSha}=await loadPlan(dir);
  const job=plan.jobs.find(j=>j.id===jobId);assert.ok(job,'Unknown job');
  const selected=replayCase&&job.cases.find(c=>c.id===replayCase);
  if(replayCase)assert.ok(selected&&!selected.mutates,'Replay only non-mutating cases; use fresh approved fixture and new run for writes');
  const leaf=join(dir,replayCase?'replay-'+job.id+'-'+replayCase:job.id);
  await mkdir(leaf);  // refuse a second writer; an interrupted job is not silently resumed
  let browser;
  try{
    const {chromium}=await import('playwright-core');
    browser=await chromium.launch({headless:true,...(process.env.QA_CHROMIUM_PATH?
      {executablePath:process.env.QA_CHROMIUM_PATH}:{})});
    const result={jobId:job.id,role:job.role,viewport:job.viewport,planSha,replay:replayCase,terminal:true};
    if(replayCase)result.cases=[await checkCase(browser,job,plan,selected,leaf,'')];
    else{
      Object.assign(result,await walk(browser,job,plan,leaf));
      result.cases=[];
      let writeUncertain=false;
      for(const c of job.cases){
        if(c.mutates&&writeUncertain){result.cases.push({id:c.id,status:'blocked',problem:'prior-write-needs-reconciliation'});continue;}
        const row=await checkCase(browser,job,plan,c,leaf,'');
        result.cases.push(row);
        if(c.mutates&&row.status!=='passed')writeUncertain=true;
      }
    }
    await saveNew(join(leaf,'receipt.json'),encode(result));
    return result;
  }finally{await browser?.close();}
}
async function validateImage(leaf,row){
  if(!row.screenshot)return false;
  if(!/^(?:page-[1-9][0-9]*|case-[a-z0-9_-]+)\.png$/i.test(row.screenshot))return false;
  const p=join(leaf,row.screenshot);
  if(!(await lstat(p)).isFile())return false;
  const bytes=await readFile(p);
  return bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a' && digest(bytes)===row.screenshotSha;
}
export async function report(dir) {
  const {plan,planSha}=await loadPlan(dir);
  const receipts=[], missing=[], issuesFound=[], open=[];
  for(const job of plan.jobs){
    const leaf=join(dir,job.id);
    try{
      const rec=await json(join(leaf,'receipt.json'));
      assert.ok(rec.terminal===true && rec.planSha===planSha && rec.jobId===job.id &&
        rec.role===job.role && rec.viewport===job.viewport && rec.replay===null,'Unbound receipt');
      assert.deepEqual(rec.cases.map(x=>x.id),job.cases.map(c=>c.id),'Case coverage differs');
      assert.ok(rec.pages.length && rec.pages.length<=job.maxPages,'Missing page evidence');
      if(plan.buildProbe)assert.equal(rec.observedBuild,plan.buildId);
      for(const row of [...rec.pages,...rec.cases]){
        if(row.screenshot)assert.ok(await validateImage(leaf,row),'Screenshot evidence mismatch');
        else assert.ok(!['passed','observed'].includes(row.status),'Missing expected screenshot');
        if(!['passed','observed'].includes(row.status))issuesFound.push({lane:job.id,item:row.url??row.id,status:row.status});
      }
      for(const row of rec.cases.filter(c=>c.status==='failed')){
        const fixture=job.cases.find(c=>c.id===row.id);
        if(fixture.mutates){open.push(job.id+'/'+row.id+': independent repeat needs fixture reset');continue;}
        try{
          const replayDir=join(dir,'replay-'+job.id+'-'+row.id);
          const rp=await json(join(replayDir,'receipt.json'));
          assert.ok(rp.terminal===true&&rp.planSha===planSha&&rp.jobId===job.id&&rp.role===job.role&&
            rp.viewport===job.viewport&&rp.replay===row.id&&rp.cases.length===1&&rp.cases[0].id===row.id,'Invalid replay');
          assert.ok(await validateImage(replayDir,rp.cases[0]),'Invalid replay image');
          const t=issuesFound.find(x=>x.lane===job.id&&x.item===row.id);
          if(t)t.replay=rp.cases[0].status;
        }catch{open.push(job.id+'/'+row.id+': independent replay unavailable');}
      }
      if(rec.remaining.length||rec.pages.some(p=>p.truncated))open.push(job.id+': browser frontier incomplete');
      receipts.push(rec);
    }catch{missing.push(job.id);}
  }
  const observedPaths=new Set(receipts.flatMap(r=>r.pages.filter(p=>p.status==='observed').map(p=>url(p.url).pathname)));
  const missingCodeRoutes=plan.codeRoutes.filter(r=>!observedPaths.has(r.path));
  if(missingCodeRoutes.length)open.push('Code-declared routes not observed; computed patterns require concrete seed URLs.');
  if(!plan.codeRoutes.length)open.push('Code inventory not supplied; browser-only coverage.');
  if(!plan.buildProbe)open.push('No independently checked deployment build identity.');
  if(!plan.jobs.some(j=>j.cases.length))open.push('No executable feature assertions; discovery only.');
  open.push(...plan.notes);
  const verdict=missing.length?'incomplete':issuesFound.some(x=>x.status==='failed')?'findings':
    issuesFound.length||open.length?'limited':'verified-scoped';
  return {verdict,scope:'planned jobs only; never certifies full product, agent dispatch, or release',
    planSha,declaredSourceSha:plan.sourceSha,missing,missingCodeRoutes,open,issues:issuesFound,receipts};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{
    const [cmd,a,b,c]=process.argv.slice(2);
    if(cmd==='init'&&a&&b&&(c===undefined||c==='--allow-writes')){await init(a,b,c==='--allow-writes');console.log(b);}
    else if(cmd==='run'&&a&&b&&!c){await runJob(a,b);console.log('Terminal receipt: '+b);}
    else if(cmd==='replay'&&a&&b&&c){await runJob(a,b,c);console.log('Replay receipt: '+b+'/'+c);}
    else if(cmd==='report'&&a&&!c){const r=await report(a);if(b)await saveNew(b,encode(r));else console.log(encode(r));if(r.verdict==='incomplete')process.exitCode=2;else if(r.verdict==='findings')process.exitCode=1;}
    else throw Error('Usage: qa.mjs init config.json RUN [--allow-writes] | run RUN JOB | replay RUN JOB CASE | report RUN [OUTPUT]');
  }catch(e){console.error('QA stopped:',e.message);process.exitCode=2;}
}
