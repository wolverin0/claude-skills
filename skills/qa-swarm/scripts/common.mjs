import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const encode = (o) => JSON.stringify(o, null, 2) + '\n';
const json = async (p) => JSON.parse(await readFile(p, 'utf8'));
const idRE = /^[a-z0-9][a-z0-9_-]{0,49}$/i;
const engines = { mobile: [390, 844], tablet: [768, 1024], desktop: [1366, 768] };
function id(v) {
  assert.ok(typeof v === 'string' && idRE.test(v), 'Invalid ID');
  return v;
}
function array(a, n, label) {
  assert.ok(Array.isArray(a) && a.length <= n, 'Invalid ' + label);
  return a;
}
function str(s, n = 400) {
  assert.ok(typeof s === 'string' && s.length > 0 && s.length <= n, 'Invalid string');
  return s;
}
function url(s) {
  const u = new URL(s);
  assert.ok(
    ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password,
    'Expected an HTTP(S) URL without credentials',
  );
  return u;
}
function prefix(p) {
  assert.ok(typeof p === 'string' && /^\/(?!\/)[^?#\\]*$/.test(p), 'Invalid path prefix');
  return p;
}
const covered = (p, ps) =>
  ps.some((x) => x === '/' || p === x || p.startsWith(x.endsWith('/') ? x : x + '/'));
function within(dir, path) {
  const rel = relative(dir, path);
  assert.ok(
    rel &&
      rel !== '..' &&
      !rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) &&
      !isAbsolute(rel),
    'File outside permitted directory',
  );
  return path;
}
export function scoped(raw, base, prefixes) {
  const u = url(new URL(raw, base).href);
  assert.equal(u.origin, new URL(base).origin, 'Cross-origin page');
  assert.ok(covered(u.pathname, prefixes), 'Page outside approved paths');
  return u;
}
async function saveNew(path, content) {
  const tmp = path + '.pending';
  await writeFile(tmp, content, { flag: 'wx' });
  try {
    await copyFile(tmp, path, constants.COPYFILE_EXCL);
  } finally {
    await rm(tmp, { force: true });
  }
}
async function loadPlan(dir) {
  const bytes = await readFile(join(dir, 'plan.json'));
  return { plan: JSON.parse(bytes), planSha: digest(bytes) };
}

export {
  digest,
  encode,
  json,
  engines,
  id,
  array,
  str,
  url,
  prefix,
  covered,
  within,
  saveNew,
  loadPlan,
};
