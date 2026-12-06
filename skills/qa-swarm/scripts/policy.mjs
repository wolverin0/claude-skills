import assert from 'node:assert/strict';
import { url, covered, scoped, prefix, str } from './common.mjs';

export function fields(object, names) {
  assert.ok(object && typeof object === 'object' && !Array.isArray(object), 'Expected an object');
  for (const key of Object.keys(object)) assert.ok(names.includes(key), 'Unknown plan field: ' + key);
}

export function originRule(value) {
  str(value);
  if (/^https:\/\/\*\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(value)) return value;
  const origin = url(value).origin;
  assert.equal(value.replace(/\/$/, ''), origin, 'Use an exact origin');
  return origin;
}

export function matchesOrigin(actual, rule) {
  if (!rule.startsWith('https://*.')) return actual === rule;
  const suffix = rule.slice('https://*'.length);
  const host = new URL(actual);
  return host.protocol === 'https:' && !host.port && host.hostname.endsWith(suffix);
}

export function writeRule(rule, plan) {
  fields(rule, ['method', 'origin', 'path', 'pathPrefix', 'pathPattern', 'query']);
  assert.ok(['POST', 'PATCH', 'PUT', 'DELETE'].includes(rule.method), 'Unsupported write verb');
  const origin = originRule('origin' in rule ? rule.origin : url(plan.baseUrl).origin);
  const kinds = ['path', 'pathPrefix', 'pathPattern'].filter((key) => key in rule);
  assert.equal(kinds.length, 1, 'Choose one write path matcher');
  const kind = kinds[0];
  const path = prefix(rule[kind]);
  assert.ok(path !== '/' && !path.includes('..') && !path.includes('%'), 'Invalid write path');
  if (origin === url(plan.baseUrl).origin)
    assert.ok(covered(path, plan.prefixes), 'Write outside approved paths');
  const query = 'query' in rule ? rule.query : {};
  assert.ok(query && typeof query === 'object' && !Array.isArray(query), 'Invalid query');
  for (const [key, value] of Object.entries(query)) {
    str(key);
    str(value);
  }
  return { method: rule.method, origin, [kind]: path, query };
}

function matchesWrite(rule, target, method) {
  if (rule.method !== method || !matchesOrigin(target.origin, rule.origin)) return false;
  const query = Object.entries(rule.query);
  if (
    target.searchParams.size !== query.length ||
    !query.every(([k, v]) => target.searchParams.get(k) === v)
  )
    return false;
  if (rule.path) return target.pathname === rule.path;
  if (rule.pathPrefix) return covered(target.pathname, [rule.pathPrefix]);
  const parts = target.pathname.split('/');
  const pattern = rule.pathPattern.split('/');
  return (
    parts.length === pattern.length &&
    pattern.every((part, index) =>
      /^:[a-zA-Z]\w*$/.test(part) ? /^[a-z0-9_-]+$/i.test(parts[index]) : part === parts[index],
    )
  );
}

export function permits(request, plan, useWrites, document) {
  const target = url(request.url);
  const same = target.origin === url(plan.baseUrl).origin;
  if (document && !same) return false;
  if (same && !covered(target.pathname, plan.prefixes)) return false;
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method))
    return same || plan.readOrigins.includes(target.origin);
  return useWrites && plan.writeRules.some((rule) => matchesWrite(rule, target, request.method));
}

const dangerous =
  'logout log-out signout sign-out unsubscribe cerrar-sesion salir delete eliminar borrar remove destroy cancel cancelar pay pagar checkout charge billing confirm-payment'.split(
    ' ',
  );
export function actionableRoute(raw, plan) {
  try {
    const target = scoped(raw, plan.baseUrl, plan.prefixes);
    if (target.search || (target.hash && !target.hash.startsWith('#/'))) return null;
    const tokens = decodeURIComponent(target.pathname + target.hash)
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .join('-');
    if (
      [...dangerous, ...plan.blockedRouteTerms].some((term) =>
        ('-' + tokens + '-').includes('-' + term.toLowerCase().replace(/_/g, '-') + '-'),
      )
    )
      return null;
    return target.href;
  } catch {
    return null;
  }
}

export function redirectMethod(status, method) {
  return (status === 303 && method !== 'HEAD') || ([301, 302].includes(status) && method === 'POST')
    ? 'GET'
    : method;
}
