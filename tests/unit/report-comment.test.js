import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isBotOwnedComment,
  paginate,
  planReportComment,
  reportDigest,
  reportMarker,
  reportWeekFromBody,
  resolveWeeklyReportCommentConfig,
} from '../../src/lib/report-comment.js';

const bot = { login: 'github-actions[bot]', type: 'Bot' };
const human = { login: 'maintainer', type: 'User' };
const comment = (overrides = {}) => ({
  id: 1,
  user: bot,
  created_at: '2026-12-20T10:00:00Z',
  html_url: 'https://github.com/mgifford/vital-core/issues/118#issuecomment-1',
  body: `${reportMarker('2026-W51')}\n\n## Weekly report: 2026-W51\n`,
  ...overrides,
});

test('the weekly report marker is stable, parseable and rejects malformed weeks', () => {
  assert.equal(reportMarker('2026-W51'), '<!-- vital:weekly-report week=2026-W51 -->');
  assert.equal(reportWeekFromBody(`intro\n${reportMarker('2026-W51')}\nbody`), '2026-W51');
  assert.equal(reportWeekFromBody('no marker'), null);
  assert.throws(() => reportMarker('2026-W1'), /Invalid ISO week/);
});

test('an existing bot comment is updated only for the same week and never a human comment', () => {
  const body = `${reportMarker('2026-W51')}\n\nnew body\n`;
  const oldBot = comment({ id: 8, body: `${reportMarker('2026-W51')}\n\nold body\n` });
  const humanMatch = comment({ id: 9, user: human, body: `${reportMarker('2026-W51')}\n\nhuman copied marker\n` });
  const otherWeek = comment({ id: 10, body: `${reportMarker('2026-W50')}\n\nold\n` });

  assert.deepEqual(planReportComment({
    comments: [humanMatch, otherWeek, oldBot], week: '2026-W51', body,
  }), { action: 'update', commentId: 8, commentUrl: oldBot.html_url, duplicates: [] });
  assert.equal(isBotOwnedComment(humanMatch), false);
  assert.equal(planReportComment({ comments: [humanMatch, otherWeek], week: '2026-W51', body }).action, 'create');
});

test('same content is a no-op even when newlines or trailing space differ', () => {
  const current = `${reportMarker('2026-W51')}\n\nbody\n`;
  const existing = comment({ body: current.replace(/\n/g, '\r\n') + '   ' });
  const plan = planReportComment({ comments: [existing], week: '2026-W51', body: current });
  assert.equal(plan.action, 'noop');
  assert.equal(plan.commentId, 1);
  assert.notEqual(reportDigest(current), reportDigest(`${reportMarker('2026-W51')}\n\ndifferent\n`));
});

test('duplicate bot comments choose the oldest canonical comment and report the rest', () => {
  const body = `${reportMarker('2026-W51')}\n\nnew\n`;
  const oldest = comment({ id: 3, created_at: '2026-12-20T10:00:00Z' });
  const newer = comment({ id: 4, created_at: '2026-12-20T11:00:00Z' });
  const plan = planReportComment({ comments: [newer, oldest], week: '2026-W51', body });
  assert.equal(plan.action, 'update');
  assert.equal(plan.commentId, 3);
  assert.deepEqual(plan.duplicates, [4]);
});

test('append and off modes preserve the old behaviour and the disable switch', () => {
  const body = `${reportMarker('2026-W51')}\n\nbody\n`;
  assert.deepEqual(planReportComment({ comments: [comment()], week: '2026-W51', body, mode: 'append' }), {
    action: 'create', reason: 'append-mode',
  });
  assert.deepEqual(planReportComment({ comments: [comment()], week: '2026-W51', body, mode: 'off' }), {
    action: 'skip', reason: 'disabled',
  });
  assert.throws(() => planReportComment({ comments: [], week: '2026-W51', body, mode: 'weird' }), /Unknown weekly comment mode/);
});

test('pagination reads every page of comments, including a full last page followed by an empty page', async () => {
  const pages = [[1, 2], [3, 4], [5, 6], []];
  const seen = [];
  const result = await paginate(async (page) => {
    seen.push(page);
    return pages[page - 1] ?? [];
  }, { pageSize: 2 });
  assert.deepEqual(result, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(seen, [1, 2, 3, 4]);
});

test('weekly comment config defaults to legacy append and validates update settings', () => {
  assert.deepEqual(resolveWeeklyReportCommentConfig(undefined), {
    mode: 'append', issue: null, issueTitle: 'Weekly scan reports',
  });
  assert.deepEqual(resolveWeeklyReportCommentConfig({ mode: 'update', issue: 118, issue_title: 'Weekly scan reports' }), {
    mode: 'update', issue: 118, issueTitle: 'Weekly scan reports',
  });
  assert.throws(() => resolveWeeklyReportCommentConfig({ mode: 'nope' }), /mode/);
  assert.throws(() => resolveWeeklyReportCommentConfig({ issue: 0 }), /positive integer/);
  assert.throws(() => resolveWeeklyReportCommentConfig({ mode: 'off', surprise: true }), /Unknown/);
});
