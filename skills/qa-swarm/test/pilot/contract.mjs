import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const lanes = ['inventory', 'explorer', 'verifier'];
const identity = ['buildId', 'fixtureId', 'mode'];
export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const writeNew = (root, file, value) => writeFile(join(root,file),
  JSON.stringify(value,null,2)+'\n', {flag:'wx'});

export async function recordLane(root, run, lane, evidence) {
  assert.ok(lanes.includes(lane), 'Unexpected lane');
  const payload = {...run, lane, evidence};
  const name = `${lane}.json`;
  await writeNew(root, name, payload);
  return name;
}

async function readLocal(root, file) {
  const path = join(root, file); // file name is supplied by the contract, not a worker
  assert.ok((await lstat(path)).isFile(), 'Not a regular artifact: '+file);
  const raw = await readFile(path);
  return {value:JSON.parse(raw), hash:sha(raw)};
}

export async function certify(root, run) {
  const byLane = {};
  const hashes = {};
  for (const lane of lanes) {
    const {value, hash} = await readLocal(root, lane+'.json');
    assert.equal(value.lane, lane, 'Incorrect lane identity');
    for (const key of identity) assert.equal(value[key], run[key], 'Wrong '+key);
    byLane[lane] = value.evidence;
    hashes[lane] = hash;
  }
  const inventory = byLane.inventory, x = byLane.explorer, v = byLane.verifier;
  assert.equal(inventory.caseId, 'last-seat'); 
  assert.equal(inventory.initialBooked, 0);
  assert.equal(inventory.expectedBooked, 1);
  assert.equal(x.caseId, inventory.caseId);
  assert.equal(v.caseId, inventory.caseId);
  assert.equal(x.actor, 'writer');
  assert.equal(v.actor, 'reviewer');
  assert.equal(x.status, 201, 'Reservation did not reach the intended success path');
  assert.equal(v.status, 200, 'Independent read did not complete');
  assert.ok([0,1].includes(v.booked), 'No valid durable-state observation');
  if (run.mode === 'browser') {
    assert.equal(x.uiStatus, 'Reserved');
    assert.equal(v.uiStatus, 'Seats booked: '+v.booked);
    for (const [lane, e] of [['explorer', x], ['verifier', v]]) {
      assert.deepEqual(e.errors, []);
      assert.equal(e.overflow, false);
      const path = join(root,lane+'.png');
      assert.ok((await lstat(path)).isFile(), 'Screenshot is not a file');
      const bytes = await readFile(path);
      assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a','Expected PNG');
      assert.equal(sha(bytes),e.screenshotSha,'Screenshot altered');
    }
  }
  return {status: v.booked === inventory.expectedBooked ? 'passed' : 'failed',
    expectedBooked: inventory.expectedBooked, observedBooked:v.booked, receiptHashes:hashes};
}
