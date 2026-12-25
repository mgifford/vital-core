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
        pagesScanned: 1,
        pagesWithViolations: 1,
        rules: { 'color-contrast': { pages: 1, examplePages: ['https://example.gov/a'], help: 'Contrast' } },
      },
      alfa: { medianFailures: null, skippedPages: 0, rules: {} },
      comparison,
      ...summaryOverrides,
    },
  };
}

function summaryFor(rules = {}) {
  const base = site(null).summary;
  return { ...base, axe: { ...base.axe, rules } };
}

test('weekly report is week-keyed and puts coverage changes before the linked evidence', () => {
  const previousRecords = [
    record('a', { axe: axeResult(5, ['color-contrast']) }),
    record('b', { axe: axeResult(0) }),
    record('c', { axe: axeResult(0) }),
  ];
  const currentRecords = [record('a', { axe: axeResult(5, ['color-contrast']) })];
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

  assert.ok(out.startsWith('<!-- vital:weekly-report week=2026-W49 -->\n\n## Weekly report: 2026-W49'), 'stable comment marker and report heading');
  assert.match(out, /### Significant changes/);
  assert.match(out, /coverage decreased:.*pages attempted 3 → 1.*pages audited 3 → 1/);
  assert.match(out, /\| example\.gov \| 2026-W49 \| 2026-W48 \| 1 \| axe-core 1; Alfa not comparable \| current \|/);
  assert.match(out, /Tested pages are unique pages/);
  assert.match(out, /axe-core 4\.12\.0 \(unchanged\)/);
  assert.match(out, /No comparable new or worsening rule matches were recorded\. This does not establish conformance/);
  assert.match(out, /\[HTML report\]\(https:\/\/example\.test\/reports\/example\.gov\/2026-W49\/index\.html\)/);
  assert.match(out, /\[findings JSON\]\(https:\/\/example\.test\/api\/v1\/example\.gov\/2026-W49\/findings\.json\)/);
  assert.doesNotMatch(out, /Median axe violations \/ page/, 'the old per-site detail is not repeated');
});

test('weekly report surfaces new, worsening, and improved rules and manual verification examples', () => {
  const previousRules = {
    'color-contrast': { pages: 1, examplePages: ['https://example.gov/a'], help: 'Contrast' },
    'button-name': { pages: 1, examplePages: ['https://example.gov/a'], help: 'Buttons need names' },
  };
  const currentRules = {
    'color-contrast': { pages: 1, examplePages: ['https://example.gov/a'], help: 'Contrast' },
    'image-alt': { pages: 1, examplePages: ['https://example.gov/a'], help: 'Images must have alternate text' },
  };
  const previousRecords = [record('a', { axe: axeResult(1, ['color-contrast', 'button-name']) })];
  const currentRecords = [record('a', { axe: axeResult(1, ['color-contrast', 'image-alt']) })];
  const previousSummary = { ...site(null).summary, axe: { ...site(null).summary.axe, rules: previousRules } };
  const currentSummary = { ...site(null).summary, axe: { ...site(null).summary.axe, rules: currentRules } };
  const comparison = buildWeekComparison({
    week: '2026-W49', previousWeek: '2026-W48', previousRecords, currentRecords, previousSummary, currentSummary,
  });
  const out = renderWeeklyComment({
    sites: [site(comparison, { summaryOverrides: { axe: currentSummary.axe } })],
    reportingWeek: '2026-W49',
  });
  assert.match(out, /new or worsening on matched pages \(axe-core, 1 matched\):.*`image-alt` appeared/);
  assert.match(out, /improved on matched pages \(axe-core, 1 matched\):.*`button-name` resolved/);
  assert.match(out, /Recommended manual verification[\s\S]*`image-alt`[\s\S]*Images must have alternate text[\s\S]*Example: <https:\/\/example\.gov\/a>/);
  assert.match(out, /Confirm the automated finding; it is unverified/);
});

test('weekly report exposes an engine dropout instead of a zero delta', () => {
  const skippedAlfa = {
    engine: 'alfa', version: null, skipped: true, skippedReason: 'page-too-large', failedCount: 0, failed: {},
  };
  const previousRecords = [
    record('a', { axe: axeResult(1), alfa: alfaResult(2) }),
  ];
  const currentRecords = [record('a', { axe: axeResult(1), alfa: skippedAlfa })];
  const comparison = buildWeekComparison({
    week: '2026-W49', previousWeek: '2026-W48', previousRecords, currentRecords,
    previousSummary: site(null).summary, currentSummary: site(null).summary,
  });
  const out = renderWeeklyComment({
    sites: [site(comparison, { summaryOverrides: { alfa: { medianFailures: null, skippedPages: 1, rules: {} } } })],
    reportingWeek: '2026-W49',
  });
  assert.match(out, /Alfa dropout:\*\* 1 completed result\(s\) previously, 0 this week; comparison not comparable/);
  assert.match(out, /Alfa not comparable/);
  assert.match(out, /Alfa skipped 1 \(page-too-large\)/);
  assert.match(out, /Alfa not recorded \(no completed result this week/);
  assert.doesNotMatch(out, /\| Median Alfa failures \/ page \|/);
});

test('weekly report carries an old scan week forward without presenting it as current', () => {
  const oldComparison = buildWeekComparison({
    week: '2026-W48', previousWeek: '2026-W47',
    previousRecords: [record('a', { axe: axeResult(1) })],
    currentRecords: [record('a', { axe: axeResult(1) })],
  });
  const out = renderWeeklyComment({
    sites: [site(oldComparison, { week: '2026-W48', previousWeek: '2026-W47' })],
    reportingWeek: '2026-W51',
  });
  assert.match(out, /example\.gov — carried forward:\*\*/);
  assert.match(out, /\| example\.gov \| 2026-W48 \| 2026-W47 \|/);
  assert.match(out, /carried forward \|/);
  assert.match(out, /latest scan 2026-W48; reporting week 2026-W51/);
});

test('weekly report says a missing comparison is unavailable rather than a change', () => {
  const out = renderWeeklyComment({
    sites: [site(null)],
    reportingWeek: '2026-W49',
  });
  assert.match(out, /No matched-page comparison was recorded for these sites\. No change is inferred\./);
  assert.match(out, /comparison unavailable/);
  assert.match(out, /not recorded for a comparison/);
});
