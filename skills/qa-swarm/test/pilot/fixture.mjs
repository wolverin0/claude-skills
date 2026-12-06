import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';

const revision = createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex');
const actors = new Set(['writer', 'reviewer']);

const html = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>QA Pilot Booking</title><link rel="icon" href="data:,">
<style>body{font:18px system-ui;margin:1rem}main{max-width:36rem;margin:auto}
button{font:inherit;min-height:44px;padding:.5rem}output{display:block;margin:1rem 0}</style>
<main><h1>Book a seat</h1><p id="actor"></p><button id="reserve">Reserve</button>
<output id="status" role="status">Ready</output><p id="inventory"></p></main>
<script>
const actor=new URLSearchParams(location.search).get('actor');
const status=document.getElementById('status');
const reserve=document.getElementById('reserve');
document.getElementById('actor').textContent='Signed in as '+actor;
async function refresh(){
  const r=await fetch('/api/seats?actor='+encodeURIComponent(actor));
  if(!r.ok) throw new Error('Seats unavailable');
  const data=await r.json();
  document.getElementById('inventory').textContent='Seats booked: '+data.booked;
}
reserve.onclick=async()=>{
  reserve.disabled=true;
  try{
    const r=await fetch('/api/reserve',{method:'POST',headers:{'x-fixture-actor':actor}});
    status.textContent=r.status===201?'Reserved':r.status===409?'Sold out':'Could not reserve';
    await refresh();
  } finally { reserve.disabled=false; }
};
refresh();
</script></html>`;

export async function startFixture(variant, afterClaim = () => new Promise(done => setImmediate(done))) {
  if (!['healthy', 'faulty'].includes(variant)) throw new Error('Invalid fixture variant');
  const buildId = revision + ':' + variant;
  const fixtureId = randomUUID();
  let booked = 0;
  let reserving = false;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const actor = req.headers['x-fixture-actor'] ?? url.searchParams.get('actor');
    const send = (status, body) => {
      res.writeHead(status, {'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/health') return send(200, {buildId, fixtureId});
    if (!actors.has(actor)) return send(403, {error:'Fixture actor required'});
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, {'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
      return res.end(html);
    }
    if (req.method === 'GET' && url.pathname === '/api/seats') return send(200, {actor, booked});
    if (req.method === 'POST' && url.pathname === '/api/reserve') {
      if (booked >= 1 || reserving) return send(409, {actor});
      reserving = true;
      await afterClaim();
      if (variant === 'healthy') booked += 1;
      reserving = false;
      return send(201, {actor});
    }
    return send(404, {error:'Not found'});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { buildId, fixtureId, url: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise((ok, fail) => server.close(err => err ? fail(err) : ok())) };
}
