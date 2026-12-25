import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildEarlExportForTarget,
  currentEarlLink,
  listEarlWeeks,
  loadEarlExportInput,
  readEarlArtifactCoverage,
  removeEarlArtifacts,
  resolveEarlWeek,
} from '../../src/lib/earl-export-source.js';
import { buildEarlExport, writeEarlArtifacts } from '../../src/lib/earl-export.js';
import { parseArgs } from '../../scripts/export-earl.js';

const FIXTURE_URL = new URL('../fixtures/earl-export/synthetic-run.json', import.meta.url);
const fixture = () => JSON.parse(fs.readFileSync(FIXTURE_URL, 'utf8'));

function writeFixtureData(root) {
  const f = fixture();
  const weekDir = path.join(root, 'data', f.target.key, f.week);
  fs.mkdirSync(path.join(weekDir, 'pages'), { recursive: true });
  fs.mkdirSync(path.join(weekDir, 'runs'), { recursive: true });
  fs.writeFileSync(path.join(weekDir, 'summary.json'), JSON.stringify(f.summary));
  for (const record of f.records) {
    fs.writeFileSync(path.join(weekDir, 'pages', `${record.pageId}.json`), JSON.stringify(record));
  }
  for (const run of f.runs) {
    fs.writeFileSync(path.join(weekDir, 'runs', `${run.runId}.json`), JSON.stringify(run));
  }
  return f;
}

test('earl source: lists only ISO-week directories oldest first', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vital-earl-source-'));
  try {
    const dir = path.join(root, 'data', 'x.test');
    for (const name of ['2026-W03', '2026-W01', 'not-a-week', 'archives']) fs.mkdirSync(path.join(dir, name), { recursive: true });
    assert.deepEqual(listEarlWeeks(dir), ['2026-W01', '2026-W03']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('earl source: resolving a missing reporting week selects the previous week as carried forward', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vital-earl-source-'));
  try {
    const dir = path.join(root, 'data', 'x.test');
    fs.mkdirSync(path.join(dir, '2026-W01'), { recursive: true });
    fs.mkdirSync(path.join(dir, '2026-W02'), { recursive: true });
    assert.deepEqual(resolveEarlWeek({ domainDir: dir, requestedWeek: '2026-W02' }), {
      requestedWeek: '2026-W02',
      dataWeek: '2026-W02',
      carriedForward: false,
    });
    assert.deepEqual(resolveEarlWeek({ domainDir: dir, requestedWeek: '2026-W05' }), {
      requestedWeek: '2026-W05',
      dataWeek: '2026-W02',
      carriedForward: true,
    });
    assert.throws(() => resolveEarlWeek({ domainDir: dir, requestedWeek: '2025-W01' }), /No stored week at or before/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('earl source: loads stored pages, resolves unchanged stubs, and falls back to summary-only detail', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vital-earl-source-'));
  try {
    const f = writeFixtureData(root);
    const target = { key: f.target.key, domain: f.target.domain };
    const loaded = loadEarlExportInput({ target, week: f.week, dataRoot: path.join(root, 'data') });
    assert.equal(loaded.week, f.week);
    assert.equal(loaded.carriedForward, false);
    assert.equal(loaded.pageDetailAvailable, true);
    assert.equal(loaded.records.length, f.records.length);
    assert.equal(loaded.runs.length, f.runs.length);
    assert.equal(loaded.summary.pagesScanned, f.summary.pagesScanned);

    // An unchanged stub resolves to the previous week's content with this run's metadata.
    const oldWeek = path.join(root, 'data', f.target.key, '2026-W01');
    fs.mkdirSync(path.join(oldWeek, 'pages'), { recursive: true });
    fs.writeFileSync(path.join(oldWeek, 'pages', 'stub-page.json'), JSON.stringify({
      pageId: 'stub-page', url: 'https://example.invalid/stub', week: '2026-W01', runId: 'old-run',
      scannedAt: '2025-12-30T01:02:03.000Z', status: 200,
      axe: { engine: 'axe-core', version: '4.14.1', violationCount: 1, incompleteCount: 0, violations: { 'link-name': { count: 1, examples: [{ target: 'a' }] } } },
    }));
    fs.writeFileSync(path.join(root, 'data', f.target.key, f.week, 'pages', 'stub-page.json'), JSON.stringify({
      pageId: 'stub-page', url: 'https://example.invalid/stub', week: f.week, runId: 'new-run',
      scannedAt: '2026-01-05T01:02:03.000Z', status: 200, unchanged: true, since: '2026-W01',
    }));
    const withStub = loadEarlExportInput({ target, week: f.week, dataRoot: path.join(root, 'data') });
    const stub = withStub.records.find((record) => record.pageId === 'stub-page');
    assert.equal(stub.week, f.week);
    assert.equal(stub.runId, 'new-run');
    assert.equal(stub.axe.version, '4.14.1');
    assert.equal(stub.unchanged, undefined);

    // No pages directory at all: records is null, never an empty array.
    fs.rmSync(path.join(root, 'data', f.target.key, f.week, 'pages'), { recursive: true, force: true });
    const summaryOnly = loadEarlExportInput({ target, week: f.week, dataRoot: path.join(root, 'data') });
    assert.equal(summaryOnly.records, null);
    assert.equal(summaryOnly.pageDetailAvailable, false);
    assert.ok(summaryOnly.summary);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('earl source: buildEarlExportForTarget uses stored data and config sampling without changing it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vital-earl-source-'));
  try {
    const f = writeFixtureData(root);
    const target = { ...f.target, sampling: f.sampling, earlExport: { enabled: true, week: null, maxAssertions: 10000 } };
    const result = buildEarlExportForTarget({
      config: { sampling: { axe: 100, alfa: 50 } },
      target,
      dataRoot: path.join(root, 'data'),
      generatedAt: f.generatedAt,
      synthetic: true,
    });
    assert.equal(result.coverage.counts.assertions, 10);
    assert.equal(result.coverage.source.week, f.week);
    assert.equal(result.loaded.records.length, f.records.length);
    assert.equal(result.coverage.synthetic, true);

    const singleRun = buildEarlExportForTarget({
      config: { sampling: { axe: 100, alfa: 50 } },
      target,
      dataRoot: path.join(root, 'data'),
      generatedAt: f.generatedAt,
      synthetic: true,
      runId: 'synthetic-run-a',
    });
    assert.equal(singleRun.coverage.source.runIds.join(','), 'synthetic-run-a');
    assert.equal(singleRun.coverage.counts.assertions, 8);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('earl source: currentEarlLink validates lineage and removeEarlArtifacts clears stale files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vital-earl-link-'));
  try {
    const f = writeFixtureData(root);
    const target = { key: f.target.key, domain: f.target.domain };
    const input = {
      config: { sampling: f.sampling },
      target,
      dataRoot: path.join(root, 'data'),
      generatedAt: f.generatedAt,
      synthetic: true,
    };
    const reportDir = path.join(root, 'docs', 'reports', target.key, f.week);
    const artifacts = buildEarlExportForTarget(input);
    writeEarlArtifacts(reportDir, artifacts);
    const loaded = loadEarlExportInput({ target, week: f.week, dataRoot: path.join(root, 'data') });
    const link = currentEarlLink(reportDir, { target, week: f.week, records: loaded.records });
    assert.ok(link);
    assert.equal(link.jsonld, 'earl.jsonld');
    assert.equal(link.coverage, 'earl-coverage.json');
    assert.equal(link.status, 'partial');
    assert.equal(link.assertionCount, 10);
    assert.equal(link.synthetic, true);

    // A changed page record makes the prior coverage stale: no link is shown.
    const changed = loaded.records.map((record) => ({ ...record }));
    changed[0] = { ...changed[0], scannedAt: '2026-01-10T00:00:00.000Z' };
    assert.equal(currentEarlLink(reportDir, { target, week: f.week, records: changed }), null);

    // Content changes with identical metadata also invalidate the lineage.
    const edited = structuredClone(loaded.records);
    const editedPage = edited.find((record) => record.pageId === 'fixture-form');
    editedPage.axe.violationCount += 1;
    assert.equal(currentEarlLink(reportDir, { target, week: f.week, records: edited }), null);

    // A run-scoped export remains linkable when the report is rebuilt from
    // the full week's records: lineage is checked against that run's subset.
    const runDir = path.join(root, 'run-scoped-report');
    const runScoped = buildEarlExportForTarget({ ...input, runId: 'synthetic-run-a' });
    assert.equal(runScoped.coverage.counts.assertions, 8);
    writeEarlArtifacts(runDir, runScoped);
    const runLink = currentEarlLink(runDir, { target, week: f.week, records: loaded.records });
    assert.ok(runLink);
    assert.equal(runLink.assertionCount, 8);

    // A full-week export that happened when the week had only one run is NOT
    // run-scoped. When another run adds records, it must become stale.
    const singleRunDir = path.join(root, 'single-run-full-week');
    const runARecords = f.records.filter((record) => record.runId === 'synthetic-run-a');
    const singleRunWeek = buildEarlExport({
      target,
      week: f.week,
      requestedWeek: f.week,
      summary: f.summary,
      records: runARecords,
      runs: f.runs,
      sampling: f.sampling,
      generatedAt: f.generatedAt,
      synthetic: true,
    });
    assert.equal(singleRunWeek.coverage.scope.runScoped, false);
    assert.equal(singleRunWeek.coverage.source.runId, 'synthetic-run-a');
    writeEarlArtifacts(singleRunDir, singleRunWeek);
    assert.ok(currentEarlLink(singleRunDir, { target, week: f.week, records: runARecords }));
    assert.equal(currentEarlLink(singleRunDir, { target, week: f.week, records: loaded.records }), null);

    assert.ok(readEarlArtifactCoverage(reportDir));
    assert.equal(removeEarlArtifacts(reportDir), 2);
    assert.equal(fs.existsSync(path.join(reportDir, 'earl.jsonld')), false);
    assert.equal(removeEarlArtifacts(reportDir), 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('earl CLI: argument parsing understands the documented flags', () => {
  assert.deepEqual(parseArgs(['--domain', 'www.cms.gov', '--week', '2026-W23', '--include-carried-forward', '--max-assertions', '20']), {
    domain: 'www.cms.gov',
    week: '2026-W23',
    'include-carried-forward': true,
    'max-assertions': '20',
  });
  assert.deepEqual(parseArgs(['--help']), { help: true });
});
