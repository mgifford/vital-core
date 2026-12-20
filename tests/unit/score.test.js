import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreFor, trajectory } from '../../src/lib/score.js';
import { buildWeekComparison } from '../../src/lib/week-comparison.js';

const summary = (axe, extra = {}) => ({ axe, ...extra });

test('score requires positive axe completion and a valid median and finding count', () => {
  for (const axe of [
    undefined,
    { pagesScanned: 0, medianViolations: 0, pagesWithViolations: 0 },
    { pagesScanned: 3, medianViolations: null, pagesWithViolations: 0 },
    { pagesScanned: 3, medianViolations: -1, pagesWithViolations: 1 },
    { pagesScanned: 3, medianViolations: '0', pagesWithViolations: 0 },
    { pagesScanned: 3, medianViolations: 0, pagesWithViolations: 4 },
    { pagesScanned: 3, medianViolations: 0 },
  ]) {
    assert.equal(scoreFor(summary(axe, { pagesAudited: 10, alfa: { pagesScanned: 10 } })), null);
  }
  assert.equal(scoreFor(summary({ pagesScanned: 4, medianViolations: 0, pagesWithViolations: 0 })).score, 100);
});

test('clean share uses axe completions, including historical summaries without pagesAudited', () => {
  const axe = { pagesScanned: 4, medianViolations: 1, pagesWithViolations: 3 };
  assert.equal(scoreFor(summary(axe, { pagesAudited: 10, alfa: { pagesScanned: 8 } })).cleanShare, 25);
  assert.equal(scoreFor(summary(axe)).cleanShare, 25);
});

const rec = (url, violationCount, version = '4.12.1') => ({
  url, pageId: url, axe: { version, violationCount, violations: {} },
});
const before = { week: '2026-W48', axe: { pagesScanned: 2, medianViolations: 4, pagesWithViolations: 2 } };
const after = { week: '2026-W49', axe: { pagesScanned: 2, medianViolations: 1, pagesWithViolations: 2 } };
const comparison = (previousRecords, currentRecords) => buildWeekComparison({
  week: after.week, previousWeek: before.week, previousRecords, currentRecords,
  previousSummary: before, currentSummary: after,
});

test('trajectory compares only genuinely matched, same-version pages', () => {
  assert.equal(trajectory([before, after]), null);
  const c = comparison([rec('a', 2), rec('b', 8)], [rec('a', 2), rec('c', 0)]);
  assert.deepEqual(trajectory([before, { ...after, comparison: c }]), {
    direction: 'stable', delta: 0, fromWeek: before.week, matchedPages: 1,
  });
  const changed = comparison([rec('a', 4), rec('b', 8)], [rec('a', 1), rec('c', 0)]);
  assert.equal(trajectory([before, { ...after, comparison: changed }]).direction, 'improving');
  const versionChanged = comparison([rec('a', 4)], [rec('a', 1, '4.13.0')]);
  assert.equal(trajectory([before, { ...after, comparison: versionChanged }]), null);
  assert.equal(trajectory([before, { ...after, comparison: { ...changed, previous_week: '2026-W47' } }]), null);
});

test('malformed matched records are not clean results or engine completions', () => {
  const malformed = rec('a', 0);
  delete malformed.axe.violationCount;
  const c = comparison([rec('a', 4)], [malformed]);
  assert.equal(c.engines.axe.status, 'not_comparable');
  assert.equal(c.engines.axe.current_completed, 0);
  assert.equal(c.engines.axe.metrics, null);
  assert.equal(c.coverage.current.engine_completed.axe, 0);
  assert.equal(c.coverage.current.skip_reasons.axe.invalid_evidence, 1);
});
