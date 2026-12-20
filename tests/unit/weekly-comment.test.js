import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildWeekComparison } from '../../src/lib/week-comparison.js';
import { renderWeeklyComment } from '../../src/lib/weekly-comment.js';

function axeResult(count, ruleIds = []) {
  return {
    engine: 'axe-core',
    version: '4.12.0',
    violationCount: count,
    violations: Object.fromEntries(ruleIds.map((id) => [id, { count: 1 }])),
  };
}

function site(comparison, { week = '2026-W49', previousWeek = '2026-W48', summaryOverrides = {}, target = 'example.gov' } = {}) {
  return {
    target: { key: target, domain: target },
    week,
    previousWeek,
    previous: null,
    summary: {
      week,
      pagesScanned: 1,
      pagesAudited: 1,
      pagesAttempted: 1,
      pagesSucceeded: 1,
      access: { level: 'ok', firewall: { pages: 0 }, robots: { skipped: 0 }, errorStatuses: {} },
      axe: {
        medianViolations: 5,
        pagesWithViolations: 1,
        rules: { 'color-contrast': { pages: 1 } },
      },
      alfa: { medianFailures: null, skippedPages: 0, rules: {} },
      comparison,
      ...summaryOverrides,
    },
  };
}

test('weekly comment labels weeks and computes only the matched-page delta', () => {
  const previousRecords = [
    { pageId: 'a', url: 'https://example.gov/a', axe: axeResult(5, ['color-contrast']) },
    { pageId: 'b', url: 'https://example.gov/b', axe: axeResult(0) },
    { pageId: 'c', url: 'https://example.gov/c', axe: axeResult(0) },
  ];
  const currentRecords = [{ pageId: 'a', url: 'https://example.gov/a', axe: axeResult(5, ['color-contrast']) }];
  const previousSummary = {
    ...site(null).summary,
    pagesScanned: 3,
    pagesAudited: 3,
    pagesAttempted: 3,
    pagesSucceeded: 3,
  };
  const currentSummary = site(null).summary;
  const comparison = buildWeekComparison({
    week: '2026-W49',
    previousWeek: '2026-W48',
    previousRecords,
    currentRecords,
    previousSummary,
    currentSummary,
  });
  const out = renderWeeklyComment({
    sites: [site(comparison, { summaryOverrides: { sustainability: { medianBytes: 2048 * 1024, meanCo2g: 0.5 } } })],
    reportingWeek: '2026-W49',
    pagesBase: 'https://example.test',
  });

  assert.match(out, /### example\.gov: 2026-W49 — \*\*current\*\*/);
  assert.match(out, /Scan week: \*\*2026-W49\*\* · Comparison week: \*\*2026-W48\*\*/);
  assert.match(out, /\| Pages attempted \| 3 \| 1 \| -2 \|/);
  assert.match(out, /\| Median axe violations \/ page \| 5 \| 5 \| 0 \|/);
  assert.match(out, /axe-core:\*\* comparable — 1 matched page\(s\); engine version 4\.12\.0 unchanged/);
  assert.match(out, /URLs with a page record in the previous week but none this week: 2/);
  assert.match(out, /https:\/\/example\.gov\/b/);
  assert.match(out, /Whole-week context \(not a matched comparison\): median page weight 2048 KB/);
  assert.match(out, /\[Full report\]\(https:\/\/example\.test\/reports\/example\.gov\/2026-W49\/\)/);
});

test('weekly comment says carried forward instead of presenting an old week as fresh', () => {
  const oldComparison = buildWeekComparison({
    week: '2026-W48',
    previousWeek: '2026-W47',
    previousRecords: [{ pageId: 'a', url: 'https://example.gov/a', axe: axeResult(1) }],
    currentRecords: [{ pageId: 'a', url: 'https://example.gov/a', axe: axeResult(1) }],
  });
  const out = renderWeeklyComment({
    sites: [site(oldComparison, { week: '2026-W48', previousWeek: '2026-W47' })],
    reportingWeek: '2026-W51',
  });
  assert.match(out, /### example\.gov: 2026-W48 — \*\*carried forward\*\*/);
  assert.match(out, /no page records for reporting week 2026-W51/);
  assert.match(out, /Comparison week: \*\*2026-W47\*\*/);
});

test('weekly comment shows not comparable for an engine dropout and exposes skip reasons', () => {
  const skippedAlfa = {
    engine: 'alfa',
    skipped: true,
    skippedReason: 'page-too-large',
    failedCount: 0,
    failed: {},
  };
  const previousRecords = [
    { pageId: 'a', url: 'https://example.gov/a', axe: axeResult(1), alfa: { engine: 'alfa', version: '0.84.0', failedCount: 2, failed: {} } },
  ];
  const currentRecords = [
    { pageId: 'a', url: 'https://example.gov/a', axe: axeResult(1), alfa: skippedAlfa },
  ];
  const comparison = buildWeekComparison({
    week: '2026-W49',
    previousWeek: '2026-W48',
    previousRecords,
    currentRecords,
    previousSummary: site(null).summary,
    currentSummary: site(null).summary,
  });
  const out = renderWeeklyComment({
    sites: [site(comparison, { summaryOverrides: { alfa: { medianFailures: null, skippedPages: 1, rules: {} } } })],
    reportingWeek: '2026-W49',
  });
  assert.match(out, /\*\*Alfa:\*\* \*\*not comparable\*\* — no completed result this week/);
  assert.match(out, /Alfa skipped \(page-too-large\): 0 → 1/);
  assert.doesNotMatch(out, /\| Median Alfa failures \/ page \|/);
});
