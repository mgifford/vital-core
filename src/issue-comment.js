#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, DIRS } from './lib/config.js';
import { compareWeeks, isoWeek } from './lib/week.js';
import { renderWeeklyComment } from './lib/weekly-comment.js';

/**
 * Emits the weekly Markdown summary posted as a GitHub issue comment,
 * matching the open-scans pattern: one comment per week, table per
 * domain, matched-page accessibility deltas against the previous stored
 * week, separate coverage tables, links to the Pages report.
 *
 * Reads the same data/ summaries the HTML reports use. One truth.
 *
 * Usage: node src/issue-comment.js [--pages-base https://USER.github.io/REPO]
 * Output: docs/comment.md (also printed to stdout)
 */

const args = Object.fromEntries(
  process.argv.slice(2).join(' ').split('--').filter(Boolean).map((s) => {
    const [k, ...v] = s.trim().split(' ');
    return [k, v.join(' ') || true];
  })
);
const pagesBase = (args['pages-base'] ?? process.env.PAGES_BASE_URL ?? '').replace(/\/$/, '');

const config = loadConfig();
const sites = [];

for (const target of config.targets) {
  if (target.unlisted) continue;
  const domainDir = path.join(DIRS.data, target.key);
  if (!fs.existsSync(domainDir)) continue;
  const weeks = fs
    .readdirSync(domainDir)
    .filter((w) => /^\d{4}-W\d{2}$/.test(w) && fs.existsSync(path.join(domainDir, w, 'summary.json')))
    .sort(compareWeeks);
  if (weeks.length === 0) continue;

  const week = weeks[weeks.length - 1];
  const previousWeek = weeks.length > 1 ? weeks[weeks.length - 2] : null;
  const summary = JSON.parse(fs.readFileSync(path.join(domainDir, week, 'summary.json'), 'utf8'));
  sites.push({ target, week, summary, previousWeek });
}

const out = renderWeeklyComment({
  sites,
  reportingWeek: isoWeek(),
  pagesBase,
  repository: process.env.GITHUB_REPOSITORY ?? 'mgifford/vital-core',
});

fs.mkdirSync(DIRS.docs, { recursive: true });
fs.writeFileSync(path.join(DIRS.docs, 'comment.md'), out);
console.log(out);
