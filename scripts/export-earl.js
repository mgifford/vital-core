#!/usr/bin/env node
/**
 * Build a pinned week's EARL 1.0 JSON-LD export from stored Vital Core data.
 * No crawl, browser, network request or data change is involved.
 *
 * Usage:
 *   npm run earl:export -- --domain www.cms.gov --week 2026-W23
 *   node scripts/export-earl.js --domain www.cms.gov --out /tmp/earl
 *
 * Without --week the latest stored week is used. A requested week without
 * stored records falls back to the latest earlier week, marked carried
 * forward; its assertions are excluded unless --include-carried-forward is
 * passed, and original observation dates are always kept.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { DIRS, loadConfig } from '../src/lib/config.js';
import { loadEarlExportInput } from '../src/lib/earl-export-source.js';
import { buildEarlExport, writeEarlArtifacts } from '../src/lib/earl-export.js';
import { buildBugReports } from '../src/lib/bug-report.js';
import { applyFindingPolicy } from '../src/lib/finding-policy.js';
import { ratesFor } from '../src/lib/sampling.js';

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    if (['include-carried-forward', 'help', 'json'].includes(key)) {
      out[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

function usage() {
  return [
    'Usage: node scripts/export-earl.js --domain <target-key-or-domain> [options]',
    '',
    'Options:',
    '  --week <YYYY-Www>             reporting week (default: latest stored week)',
    '  --run-id <id>                 export only page records from one scan run',
    '  --out <dir>                   output directory (default: docs/reports/<key>/<week>)',
    '  --max-assertions <n>          assertion cap (default: 10000)',
    '  --include-carried-forward     include older records for a missing reporting week',
    '  --generated-at <ISO date>     pin the export timestamp (deterministic fixture builds)',
    '  --config <file>               alternate targets.yml (default: config/targets.yml)',
    '  --data-root <dir>             read data/ under another root',
    '  --json                        print one JSON summary line',
    '  --help                        show this help',
  ].join('\n');
}

function positiveInt(value, name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`);
  return n;
}

function resolveTarget(config, domain) {
  if (!domain || typeof domain !== 'string') {
    throw new Error('--domain <target-key-or-domain> is required');
  }
  const needle = domain.trim().toLowerCase();
  const target = config.targets.find((entry) =>
    entry.key.toLowerCase() === needle || entry.domain.toLowerCase() === needle
  );
  if (!target) {
    throw new Error(`No configured target matches "${domain}". Use a target key or domain from config/targets.yml.`);
  }
  return target;
}

function findingBugsFor(target, summary) {
  if (!summary) return null;
  try {
    const raw = buildBugReports(target, summary);
    return target.findingPolicy ? applyFindingPolicy(target.findingPolicy, raw).bugs : raw;
  } catch {
    return null;
  }
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(usage());
    return 0;
  }
  const rawConfig = args.config ? fs.readFileSync(path.resolve(args.config), 'utf8') : undefined;
  const config = loadConfig(rawConfig);
  const target = resolveTarget(config, args.domain);
  const dataRoot = args['data-root'] ? path.resolve(args['data-root']) : DIRS.data;
  const requestedWeek = args.week && args.week !== true ? String(args.week) : null;
  const loaded = loadEarlExportInput({ target, week: requestedWeek, dataRoot });
  const maxAssertions = args['max-assertions'] != null
    ? positiveInt(args['max-assertions'], '--max-assertions')
    : target.earlExport?.maxAssertions ?? undefined;
  const artifacts = buildEarlExport({
    target,
    week: loaded.week,
    requestedWeek: loaded.requestedWeek,
    summary: loaded.summary,
    records: loaded.records,
    runs: loaded.runs,
    sampling: ratesFor(config, target),
    generatedAt: args['generated-at'] ?? new Date().toISOString(),
    ...(maxAssertions != null ? { maxAssertions } : {}),
    runId: args['run-id'] ?? null,
    includeCarriedForward: args['include-carried-forward'] === true,
    bugs: findingBugsFor(target, loaded.summary),
    redactParams: target.api_redact_params ?? [],
  });
  const outDir = args.out
    ? path.resolve(String(args.out))
    : path.join(DIRS.docs, 'reports', target.key, loaded.week);
  const written = writeEarlArtifacts(outDir, artifacts);
  const summary = {
    target: target.key,
    requestedWeek: loaded.requestedWeek,
    dataWeek: loaded.week,
    carriedForward: loaded.carriedForward,
    outDir,
    status: artifacts.coverage.status,
    assertions: artifacts.coverage.counts.assertions,
    files: written.map((entry) => ({ name: entry.name, bytes: entry.bytes })),
  };
  if (args.json) console.log(JSON.stringify(summary));
  else {
    console.log(`EARL export: ${target.key} ${loaded.week} (${artifacts.coverage.status})`);
    console.log(`  assertions: ${artifacts.coverage.counts.assertions}`);
    for (const entry of written) console.log(`  ${entry.path} (${entry.bytes} bytes)`);
    if (loaded.week !== loaded.requestedWeek) {
      console.log(`  carried forward from ${loaded.week}; assertions ${args['include-carried-forward'] ? 'included with original dates' : 'excluded'}`);
    }
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => {
    if (code) process.exitCode = code;
  }).catch((error) => {
    console.error(`EARL export failed: ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
