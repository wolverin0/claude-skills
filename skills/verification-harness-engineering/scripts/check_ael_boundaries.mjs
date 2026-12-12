#!/usr/bin/env node
/**
 * Deterministic architectural boundary checker (.ael/boundaries.json).
 * Zero external dependencies — scans TS/TSX imports & forbidden patterns cleanly.
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const contractPath = path.join(root, '.ael', 'boundaries.json');
const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

function walk(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === '.git') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, acc);
    else acc.push(path.relative(root, full).replace(/\\/g, '/'));
  }
  return acc;
}

function matchGlob(file, glob) {
  // Support simple {a,b} expansion and ** / *
  const expanded = glob.includes('{')
    ? (() => {
        const m = glob.match(/^(.*)\{([^}]+)\}(.*)$/);
        if (!m) return [glob];
        return m[2].split(',').flatMap((opt) => matchGlobList(`${m[1]}${opt}${m[3]}`));
      })()
    : [glob];
  return expanded.some((pat) => {
    const rx = new RegExp(
      '^' +
        pat
          .replace(/[.+^$()|[\]\\]/g, '\\$&')
          .replace(/\*\*\//g, '(.*/)?')
          .replace(/\*\*/g, '.*')
          .replace(/\*/g, '[^/]*') +
        '$',
    );
    return rx.test(file);
  });
}
function matchGlobList(g) {
  if (!g.includes('{')) return [g];
  const m = g.match(/^(.*)\{([^}]+)\}(.*)$/);
  if (!m) return [g];
  return m[2].split(',').flatMap((opt) => matchGlobList(`${m[1]}${opt}${m[3]}`));
}

const allFiles = walk(path.join(root, 'src'));
const violations = [];
const importRe = /(?:import\s+(?:[^'"]+\s+from\s+)?|require\s*\(\s*|import\s*\(\s*)['"]([^'"]+)['"]/g;

for (const b of contract.boundaries) {
  const matched = allFiles.filter((f) => matchGlob(f, b.scope_glob));
  for (const f of matched) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    if (b.forbidden_import_patterns) {
      for (const m of text.matchAll(importRe)) {
        const spec = m[1];
        for (const bad of b.forbidden_import_patterns) {
          if (spec.includes(bad)) {
            violations.push(`[${b.id}] ${f}: forbidden import "${spec}"`);
          }
        }
      }
    }
    if (b.forbidden_source_patterns) {
      for (const bad of b.forbidden_source_patterns) {
        if (text.includes(bad)) {
          violations.push(`[${b.id}] ${f}: forbidden token "${bad}"`);
        }
      }
    }
    if (b.forbidden_regex) {
      for (const rxStr of b.forbidden_regex) {
        const rx = new RegExp(rxStr);
        if (rx.test(text)) {
          violations.push(`[${b.id}] ${f}: matched forbidden pattern /${rxStr}/`);
        }
      }
    }
  }
}

if (violations.length > 0) {
  console.error(`AEL BOUNDARY VIOLATIONS (${violations.length}):`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}
console.log(`AEL boundaries OK (${contract.boundaries.length} rules checked across ${allFiles.length} src files)`);
