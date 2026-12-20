import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildWeekComparison, scanFreshness } from '../../src/lib/week-comparison.js';

function axeResult(count, ruleIds = [], version = '4.12.0') {
  return {
    engine: 'axe-core',
    version,
    violationCount: count,
    violations: Object.fromEntries(ruleIds.map((id) => [id, { count: 1 }])),
  };
}

function alfaResult(count, ruleIds = [], version = '0.84.0') {
  return {
    engine: 'alfa',
    version,
    failedCount: count,
    failed: Object.fromEntries(ruleIds.map((id) => [id, { count: 1 }])),
  };
}

function record(id, { axe, alfa } = {}) {
  const record = { pageId: id, url: `https://example.gov/${id}` };
  if (axe !== undefined) record.axe = axe;
  if (alfa !== undefined) record.alfa = alfa;
  return record;
}

function summary(week, overrides = {}) {
  return {
    week,
    pagesScanned: 10,
    pagesAudited: 10,
    pagesAttempted: 10,
    pagesSucceeded: 10,
    access: {
      level: 'ok',
      firewall: { pages: 0 },
      robots: { skipped: 0 },
      errorStatuses: {},
    },
    axe: { rules: {}, skippedPages: 0 },
    alfa: { rules: {}, skippedPages: 0 },
    ...overrides,
  };
}

test('matched comparison ignores pages that left the sample', () => {
  // The whole previous week's median is 0 (5, 0, 0) while the surviving
  // matched page is 5 in both weeks. The matched result is no change.
  const previousRecords = [
    record('a', { axe: axeResult(5, ['color-contrast']) }),
    record('b', { axe: axeResult(0) }),
    record('c', { axe: axeResult(0) }),
  ];
  const currentRecords = [record('a', { axe: axeResult(5, ['color-contrast']) })];
  const comparison = buildWeekComparison({
    week: '2026-W49',
    previousWeek: '2026-W48',
    previousRecords,
    currentRecords,
    previousSummary: summary('2026-W48', { pagesScanned: 3, pagesAudited: 3, pagesAttempted: 3, pagesSucceeded: 3 }),
    currentSummary: summary('2026-W49', { pagesScanned: 1, pagesAudited: 1, pagesAttempted: 1, pagesSucceeded: 1 }),
  });

  const axe = comparison.engines.axe;
  assert.equal(axe.status, 'comparable');
  assert.equal(axe.matched_pages, 1);
  assert.equal(axe.previous_completed, 3);
  assert.equal(axe.current_completed, 1);
  assert.deepEqual(axe.metrics.median_findings, { previous: 5, current: 5, delta: 0 });
  assert.deepEqual(axe.metrics.pages_with_findings, { previous: 1, current: 1, delta: 0 });

  assert.equal(comparison.coverage.previous.pages_attempted, 3);
  assert.equal(comparison.coverage.current.pages_attempted, 1);
  assert.equal(comparison.coverage.previous.engine_completed.axe, 3);
  assert.equal(comparison.coverage.current.engine_completed.axe, 1);
  assert.equal(comparison.coverage.missing_urls.count, 2);
  assert.deepEqual(comparison.coverage.missing_urls.sample, ['https://example.gov/b', 'https://example.gov/c']);
  assert.equal(comparison.coverage.new_urls, 0);
});

test('matched comparison reports a real regression on a matched page', () => {
  const previousRecords = [
    record('a', { axe: axeResult(1, ['color-contrast']) }),
    record('b', { axe: axeResult(1, ['color-contrast']) }),
  ];
  const currentRecords = [
    record('a', { axe: axeResult(2, ['color-contrast', 'image-alt']) }),
    record('b', { axe: axeResult(1, ['color-contrast']) }),
  ];
  const comparison = buildWeekComparison({
    week: '2026-W49',
    previousWeek: '2026-W48',
    previousRecords,
    currentRecords,
    previousSummary: summary('2026-W48'),
    currentSummary: summary('2026-W49'),
  });
  const axe = comparison.engines.axe;
  assert.equal(axe.status, 'comparable');
  assert.equal(axe.matched_pages, 2);
  assert.deepEqual(axe.metrics.median_findings, { previous: 1, current: 2, delta: 1 });
  assert.deepEqual(axe.rule_changes.appeared, ['image-alt']);
  assert.deepEqual(axe.rule_changes.resolved, []);
});

test('engine dropout and skipped pages are not counted as completed results', () => {
  const skippedAlfa = {
    engine: 'alfa',
    version: null,
    skipped: true,
    skippedReason: 'page-too-large',
    failedCount: 0,
    failed: {},
  };
  const previousRecords = [
    record('a', { axe: axeResult(1), alfa: alfaResult(2) }),
    record('b', { axe: axeResult(1), alfa: alfaResult(2) }),
  ];
  const currentRecords = [
    record('a', { axe: axeResult(1), alfa: skippedAlfa }),
    record('b', { axe: axeResult(1), alfa: skippedAlfa }),
  ];
  const comparison = buildWeekComparison({
    week: '2026-W49',
    previousWeek: '2026-W48',
    previousRecords,
    currentRecords,
    previousSummary: summary('2026-W48'),
    currentSummary: summary('2026-W49'),
  });

  assert.equal(comparison.engines.axe.status, 'comparable');
  assert.equal(comparison.engines.alfa.status, 'not_comparable');
  assert.equal(comparison.engines.alfa.reason, 'no_current_results');
  assert.equal(comparison.engines.alfa.previous_completed, 2);
  assert.equal(comparison.engines.alfa.current_completed, 0);
  assert.equal(comparison.engines.alfa.metrics, null);
  assert.equal(comparison.coverage.current.engine_completed.alfa, 0);
  assert.equal(comparison.coverage.current.engine_skipped.alfa, 2);
  assert.equal(comparison.coverage.current.skip_reasons.alfa['page-too-large'], 2);
});

test('an engine version change makes the matched comparison not comparable', () => {
  const previousRecords = [record('a', { axe: axeResult(1, [], '4.11.0') })];
  const currentRecords = [record('a', { axe: axeResult(1, [], '4.12.0') })];
  const comparison = buildWeekComparison({
    week: '2026-W49',
    previousWeek: '2026-W48',
    previousRecords,
    currentRecords,
    previousSummary: summary('2026-W48'),
    currentSummary: summary('2026-W49'),
  });
  const axe = comparison.engines.axe;
  assert.equal(axe.status, 'not_comparable');
  assert.equal(axe.reason, 'engine_version_changed');
  assert.equal(axe.matched_pages, 1);
  assert.deepEqual(axe.previous_versions, ['4.11.0']);
  assert.deepEqual(axe.current_versions, ['4.12.0']);
  assert.equal(axe.metrics, null);
});

test('missing page detail is explicitly not comparable', () => {
  const comparison = buildWeekComparison({
    week: '2026-W49',
    previousWeek: '2026-W48',
    previousRecords: null,
    currentRecords: [record('a', { axe: axeResult(1) })],
  });
  assert.equal(comparison.engines.axe.status, 'not_comparable');
  assert.equal(comparison.engines.axe.reason, 'page_detail_unavailable');
  assert.equal(comparison.coverage.previous, null);
  assert.equal(comparison.coverage.missing_urls, null);
});

test('freshness distinguishes current, partial and carried-forward snapshots', () => {
  const current = summary('2026-W51');
  assert.equal(scanFreshness(current, { week: '2026-W51', reportingWeek: '2026-W51' }).state, 'current');

  const stale = scanFreshness(current, { week: '2026-W48', reportingWeek: '2026-W51' });
  assert.equal(stale.state, 'carried_forward');

  const partial = scanFreshness(
    summary('2026-W51', { access: { level: 'partial', firewall: { pages: 2 }, robots: { skipped: 0 } } }),
    { week: '2026-W51', reportingWeek: '2026-W51' }
  );
  assert.equal(partial.state, 'partial');
  assert.ok(partial.reasons.includes('access_partial'));

  const skipped = scanFreshness(
    summary('2026-W51', { alfa: { skippedPages: 2 } }),
    { week: '2026-W51', reportingWeek: '2026-W51' }
  );
  assert.equal(skipped.state, 'partial');
  assert.ok(skipped.reasons.includes('engine_skipped'));
});
