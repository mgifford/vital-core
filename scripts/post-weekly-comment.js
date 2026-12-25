#!/usr/bin/env node
// Post the generated weekly report once per reporting week without creating a
// new comment for every publication. The report body's first line is the
// stable marker used to find a bot-owned comment to update.
//
// Usage: node scripts/post-weekly-comment.js [--dry-run] [--body docs/comment.md]
// Needs GITHUB_TOKEN and GITHUB_REPOSITORY (set by the report workflow).
import fs from 'node:fs';
import { loadConfig } from '../src/lib/config.js';
import {
  findOpenIssue,
  paginate,
  planReportComment,
  reportDigest,
  reportWeekFromBody,
} from '../src/lib/report-comment.js';

const args = process.argv.slice(2);

function argValue(flag) {
  const index = args.indexOf(flag);
  if (index === -1) return null;
  return args[index + 1] ?? null;
}

const dryRun = args.includes('--dry-run') || process.env.REPORT_COMMENT_DRY_RUN === 'true';
const bodyPath = argValue('--body') ?? 'docs/comment.md';
const body = fs.readFileSync(bodyPath, 'utf8');
const week = reportWeekFromBody(body);
if (!week) throw new Error(`${bodyPath} has no vital:weekly-report week marker; run src/issue-comment.js first.`);

const config = loadConfig();
const commentConfig = config.weeklyReportComment;
if (commentConfig.mode === 'off') {
  console.log(`Weekly report comment is disabled (weekly_report_comment.mode=off); week ${week} not posted.`);
  process.exit(0);
}

const token = process.env.GITHUB_TOKEN;
const repository = process.env.GITHUB_REPOSITORY;
if (!token) throw new Error('GITHUB_TOKEN is required to post the weekly report comment.');
if (!repository) throw new Error('GITHUB_REPOSITORY is required to post the weekly report comment.');
const apiBase = process.env.GITHUB_API_URL ?? 'https://api.github.com';

async function github(path, { method = 'GET', body: requestBody } = {}) {
  const response = await fetch(`${apiBase}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(requestBody ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(requestBody ? { body: JSON.stringify(requestBody) } : {}),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw new Error(`GitHub API ${method} ${path} failed: ${response.status} ${detail}`);
  }
  return response.status === 204 ? null : response.json();
}

async function resolveIssue() {
  if (commentConfig.issue != null) {
    const issue = await github(`/repos/${repository}/issues/${commentConfig.issue}`);
    if (issue.pull_request) throw new Error(`weekly_report_comment.issue ${commentConfig.issue} is a pull request, not an issue.`);
    if (issue.state !== 'open') throw new Error(`weekly_report_comment.issue ${commentConfig.issue} is not open.`);
    return issue;
  }

  const issues = await paginate(
    (page) => github(`/repos/${repository}/issues?state=open&per_page=100&page=${page}`),
  );
  let issue = findOpenIssue(issues, { title: commentConfig.issueTitle });
  if (issue) return issue;

  if (dryRun) {
    console.log(`Dry run: would create the tracking issue "${commentConfig.issueTitle}" and its first weekly report.`);
    return null;
  }
  issue = await github(`/repos/${repository}/issues`, {
    method: 'POST',
    body: {
      title: commentConfig.issueTitle,
      body: 'Automated weekly accessibility and sustainability summaries are posted as comments here.',
    },
  });
  return issue;
}

const issue = await resolveIssue();
if (!issue) process.exit(0);

const comments = await paginate(
  (page) => github(`/repos/${repository}/issues/${issue.number}/comments?per_page=100&page=${page}`),
);
const plan = planReportComment({ comments, week, body, mode: commentConfig.mode });

console.log(`Weekly report ${week}; issue #${issue.number}; mode=${commentConfig.mode}; digest=${reportDigest(body)}; action=${plan.action}.`);
if (plan.duplicates?.length) {
  console.warn(`Warning: ${plan.duplicates.length} additional bot-owned comment(s) carry the ${week} marker: ${plan.duplicates.join(', ')}. Left untouched; the oldest is updated.`);
}

if (dryRun) {
  if (plan.action === 'update') console.log(`Dry run: would update comment ${plan.commentId}.`);
  if (plan.action === 'create') console.log('Dry run: would create a new comment.');
  console.log('Dry run: no comment was written.');
  process.exit(0);
}

if (plan.action === 'noop') {
  console.log(`No change since comment ${plan.commentId}; no write.`);
} else if (plan.action === 'update') {
  const updated = await github(`/repos/${repository}/issues/comments/${plan.commentId}`, {
    method: 'PATCH',
    body: { body },
  });
  console.log(`Updated ${week} report comment: ${updated.html_url ?? plan.commentUrl ?? plan.commentId}`);
} else if (plan.action === 'create') {
  const created = await github(`/repos/${repository}/issues/${issue.number}/comments`, {
    method: 'POST',
    body: { body },
  });
  console.log(`Created ${week} report comment: ${created.html_url ?? created.id}`);
} else {
  console.log('Weekly report comment skipped (mode=off).');
}
