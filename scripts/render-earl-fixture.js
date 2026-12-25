#!/usr/bin/env node
/**
 * Regenerate the checked-in synthetic EARL example from the versioned fixture.
 * These files are NOT a real evaluation: every URL uses example.invalid.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildEarlExport } from '../src/lib/earl-export.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'earl-export', 'synthetic-run.json');
const OUT = path.join(ROOT, 'docs-internal', 'examples', 'earl-export');

export function renderEarlExample() {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  const { earl, coverage } = buildEarlExport({
    target: fixture.target,
    week: fixture.week,
    requestedWeek: fixture.requestedWeek,
    summary: fixture.summary,
    records: fixture.records,
    runs: fixture.runs,
    sampling: fixture.sampling,
    generatedAt: fixture.generatedAt,
    synthetic: true,
    profile: fixture.profile,
  });
  return { earl, coverage };
}

const check = process.argv.includes('--check');
const { earl, coverage } = renderEarlExample();
fs.mkdirSync(OUT, { recursive: true });
const files = [
  ['earl.jsonld', `${JSON.stringify(earl, null, 2)}\n`],
  ['earl-coverage.json', `${JSON.stringify(coverage, null, 2)}\n`],
];
let changed = false;
for (const [name, text] of files) {
  const file = path.join(OUT, name);
  const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (previous !== text) {
    changed = true;
    if (!check) fs.writeFileSync(file, text);
  }
  console.log(`${check && previous !== text ? 'STALE' : changed ? 'wrote' : 'ok'}: ${path.relative(ROOT, file)}`);
}
if (check && changed) {
  console.error('Synthetic EARL example is stale. Run: node scripts/render-earl-fixture.js');
  process.exitCode = 1;
}
