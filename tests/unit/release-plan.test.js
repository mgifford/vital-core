import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReleaseNotes,
  categorizePullRequest,
  coerceVersion,
  evaluateReleaseGate,
  isBreakingPullRequest,
  nextVersion,
  resolveBump,
  updateChangelog,
} from '../../src/lib/release-plan.js';

const pr = (overrides = {}) => {
  const record = {
    number: 123,
    title: 'Add a feature',
    headRefName: 'feat/something',
    labels: [],
    author: { login: 'mgifford' },
    ...overrides,
  };
  return {
    ...record,
    url: record.url ?? `https://github.com/mgifford/vital-core/pull/${record.number}`,
  };
};

test('nextVersion follows semantic version bumps', () => {
  assert.deepEqual(coerceVersion('v0.1.0'), { major: 0, minor: 1, patch: 0 });
  assert.equal(nextVersion('0.1.0', 'patch'), '0.1.1');
  assert.equal(nextVersion('0.1.0', 'minor'), '0.2.0');
  assert.equal(nextVersion('0.1.0', 'major'), '1.0.0');
  assert.equal(nextVersion('v1.2.9', 'minor'), '1.3.0');
  assert.throws(() => nextVersion('not-a-version', 'patch'));
  assert.throws(() => nextVersion('1.2.3', 'feature'));
});

test('pull requests are classified from labels and branch names', () => {
  assert.equal(categorizePullRequest(pr()), 'features');
  assert.equal(categorizePullRequest(pr({ headRefName: 'fix/timeout', title: 'Handle a timeout' })), 'fixes');
  assert.equal(categorizePullRequest(pr({ headRefName: 'dependabot/npm/yaml', labels: [{ name: 'dependencies' }] })), 'dependencies');
  assert.equal(categorizePullRequest(pr({ headRefName: 'docs/release-notes', title: 'Explain releases' })), 'documentation');
  assert.equal(categorizePullRequest(pr({ headRefName: 'chore/cleanup', title: 'Clean up files' })), 'maintenance');
  assert.equal(categorizePullRequest(pr({ headRefName: 'work', title: 'Improve reports', labels: ['enhancement'] })), 'features');
});

test('release bump is decided from conventional titles, branch names and labels', () => {
  const fix = pr({ headRefName: 'fix/timeout', title: 'Handle a timeout' });
  const feature = pr();
  assert.equal(resolveBump([fix], 'auto'), 'patch');
  assert.equal(resolveBump([fix, feature], 'auto'), 'minor');
  assert.equal(resolveBump([pr({ title: 'feat: add new report' })], 'auto'), 'minor');
  assert.equal(resolveBump([pr({ labels: [{ name: 'major' }] })], 'auto'), 'major');
  assert.equal(resolveBump([pr({ title: 'feat!: replace the API' })], 'auto'), 'major');
  assert.equal(resolveBump([fix], 'minor'), 'minor');
  assert.equal(resolveBump([], 'auto'), null);
  assert.ok(isBreakingPullRequest(pr({ body: 'This has a BREAKING CHANGE note.' })));
  assert.equal(isBreakingPullRequest(fix), false);
});

test('release notes are grouped, linked, and include the compare link', () => {
  const notes = buildReleaseNotes({
    pullRequests: [
      pr({ number: 10, title: 'Add matched-page trends' }),
      pr({ number: 11, title: 'Fix the timeout', headRefName: 'fix/timeout' }),
      pr({ number: 12, title: 'Bump yaml', headRefName: 'dependabot/npm/yaml', labels: ['dependencies'] }),
    ],
    repository: 'mgifford/vital-core',
    previousTag: 'v0.1.0',
    tag: 'v0.2.0',
  });
  assert.match(notes, /### Features\n\n- Add matched-page trends \(\[#10\]\(https:\/\/github\.com\/mgifford\/vital-core\/pull\/10\)\) by @mgifford/);
  assert.match(notes, /### Bug fixes\n\n- Fix the timeout/);
  assert.match(notes, /### Dependencies\n\n- Bump yaml/);
  assert.match(notes, /\*\*Full Changelog\*\*: https:\/\/github\.com\/mgifford\/vital-core\/compare\/v0\.1\.0\.\.\.v0\.2\.0/);
  assert.doesNotMatch(notes, /### Documentation/);
});

test('changelog entries are inserted below the heading and above older releases', () => {
  const existing = '# Changelog\n\nAll notable changes.\n\n## [0.1.0] - 2026-12-20\n\nFirst release.\n';
  const updated = updateChangelog(existing, { version: '0.2.0', date: '2027-01-01', notes: '## What\'s Changed\n\n- A change.' });
  assert.match(updated, /^# Changelog\n\nAll notable changes\.\n\n## \[0\.2\.0\] - 2027-01-01\n\n## What's Changed\n\n- A change\.\n\n## \[0\.1\.0\] - 2026-12-20/);
  assert.throws(() => updateChangelog(updated, { version: '0.2.0', date: '2027-01-01', notes: 'again' }), /already contains/);
  assert.match(updateChangelog('', { version: '0.1.0', date: '2026-12-20', notes: 'First.' }), /^# Changelog/);
});

test('release gate waits for a quiet main branch and green tests for the exact commit', () => {
  const now = new Date('2026-12-20T12:00:00Z');
  const testRun = {
    headSha: 'abc',
    status: 'completed',
    conclusion: 'success',
    url: 'https://github.com/mgifford/vital-core/actions/runs/1',
  };
  const base = { now, bump: 'minor', headSha: 'abc', testRun };

  const tooSoon = evaluateReleaseGate({ ...base, lastCommitAt: '2026-12-19T00:00:00Z' });
  assert.equal(tooSoon.ready, false);
  assert.equal(tooSoon.reason, 'soak');
  assert.equal(tooSoon.required_hours, 48);

  const ready = evaluateReleaseGate({ ...base, lastCommitAt: '2026-12-17T12:00:00Z' });
  assert.equal(ready.ready, true);

  const patchTooSoon = evaluateReleaseGate({ ...base, bump: 'patch', lastCommitAt: '2026-12-17T12:00:00Z' });
  assert.equal(patchTooSoon.ready, false);
  assert.equal(patchTooSoon.reason, 'soak');
  assert.equal(patchTooSoon.required_hours, 168);

  assert.equal(evaluateReleaseGate({ ...base, lastCommitAt: '2026-12-17T12:00:00Z', testRun: null }).reason, 'tests_missing');
  assert.equal(evaluateReleaseGate({
    ...base, lastCommitAt: '2026-12-17T12:00:00Z', testRun: { ...testRun, headSha: 'older' },
  }).reason, 'tests_stale');
  assert.equal(evaluateReleaseGate({
    ...base, lastCommitAt: '2026-12-17T12:00:00Z', testRun: { ...testRun, status: 'in_progress', conclusion: '' },
  }).reason, 'tests_pending');
  assert.equal(evaluateReleaseGate({
    ...base, lastCommitAt: '2026-12-17T12:00:00Z', testRun: { ...testRun, conclusion: 'failure' },
  }).reason, 'tests_failed');
});

test('force skips only the quiet wait, never a failed test run', () => {
  const now = new Date('2026-12-20T12:00:00Z');
  const passing = { headSha: 'abc', status: 'completed', conclusion: 'success' };
  const forced = evaluateReleaseGate({
    now,
    bump: 'minor',
    headSha: 'abc',
    lastCommitAt: '2026-12-20T11:59:00Z',
    testRun: passing,
    force: true,
  });
  assert.equal(forced.ready, true);
  assert.equal(evaluateReleaseGate({
    now,
    bump: 'minor',
    headSha: 'abc',
    lastCommitAt: '2026-12-20T11:59:00Z',
    testRun: { ...passing, conclusion: 'failure' },
    force: true,
  }).reason, 'tests_failed');
});
