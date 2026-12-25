import crypto from 'node:crypto';

const ISO_WEEK = /^\d{4}-W\d{2}$/;
const MARKER = /<!--\s*vital:weekly-report\s+week=(\d{4}-W\d{2})\s*-->/;
const MODES = new Set(['update', 'append', 'off']);

export function reportMarker(week) {
  if (!ISO_WEEK.test(String(week ?? ''))) throw new Error(`Invalid ISO week for report marker: ${week}`);
  return `<!-- vital:weekly-report week=${week} -->`;
}

export function reportWeekFromBody(body) {
  return MARKER.exec(String(body ?? ''))?.[1] ?? null;
}

export function reportDigest(body) {
  return crypto.createHash('sha256').update(normalizeBody(body)).digest('hex').slice(0, 16);
}

function normalizeBody(body) {
  return String(body ?? '').replace(/\r\n/g, '\n').trim();
}

export function isBotOwnedComment(comment) {
  return comment?.user?.type === 'Bot' || /\[bot\]$/.test(String(comment?.user?.login ?? ''));
}

/**
 * Decide whether the weekly report needs a new bot comment, an edit of its
 * existing bot comment, or no write at all. Human comments are never eligible
 * even when they contain a copied marker.
 */
export function planReportComment({ comments = [], week, body, mode = 'update' }) {
  if (!MODES.has(mode)) throw new Error(`Unknown weekly comment mode: ${mode}`);
  if (mode === 'off') return { action: 'skip', reason: 'disabled' };
  if (mode === 'append') return { action: 'create', reason: 'append-mode' };

  const matching = comments.filter((comment) => (
    isBotOwnedComment(comment) && reportWeekFromBody(comment.body) === week
  ));
  if (matching.length === 0) return { action: 'create', reason: 'no-existing-comment' };

  const ordered = [...matching].sort((a, b) => (
    Date.parse(a.created_at ?? a.createdAt ?? 0) - Date.parse(b.created_at ?? b.createdAt ?? 0)
    || Number(a.id ?? 0) - Number(b.id ?? 0)
  ));
  const canonical = ordered[0];
  const duplicates = ordered.slice(1).map((comment) => comment.id);
  if (normalizeBody(canonical.body) === normalizeBody(body)) {
    return { action: 'noop', commentId: canonical.id, commentUrl: canonical.html_url ?? canonical.url ?? null, duplicates };
  }
  return {
    action: 'update',
    commentId: canonical.id,
    commentUrl: canonical.html_url ?? canonical.url ?? null,
    duplicates,
  };
}

/** Collect every page of a REST list endpoint, not just the first 100. */
export async function paginate(fetchPage, { pageSize = 100 } = {}) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const batch = await fetchPage(page);
    if (!Array.isArray(batch)) throw new Error('A paginated GitHub response was not an array.');
    if (batch.length === 0) break;
    items.push(...batch);
    if (batch.length < pageSize) break;
  }
  return items;
}

export function findOpenIssue(issues, { number = null, title = 'Weekly scan reports' } = {}) {
  if (number != null) {
    return issues.find((issue) => issue.number === Number(number) && !issue.pull_request) ?? null;
  }
  return issues.find((issue) => !issue.pull_request && issue.title === title) ?? null;
}

/** Fleet-level setting; an absent block preserves the old append behaviour. */
export function resolveWeeklyReportCommentConfig(value, where = 'config') {
  const legacy = { mode: 'append', issue: null, issueTitle: 'Weekly scan reports' };
  if (value == null) return legacy;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`weekly_report_comment in ${where} must be a mapping.`);
  }
  const unknown = Object.keys(value).filter((key) => !['mode', 'issue', 'issue_title'].includes(key));
  if (unknown.length > 0) {
    throw new Error(`Unknown weekly_report_comment key(s) ${unknown.join(', ')} in ${where}. Known: mode, issue, issue_title.`);
  }
  const mode = value.mode ?? 'update';
  if (!MODES.has(mode)) {
    throw new Error(`weekly_report_comment.mode in ${where} must be update, append or off (got ${JSON.stringify(mode)}).`);
  }
  if (value.issue != null && (!Number.isSafeInteger(value.issue) || value.issue <= 0)) {
    throw new Error(`weekly_report_comment.issue in ${where} must be a positive integer.`);
  }
  if (value.issue_title != null && (typeof value.issue_title !== 'string' || !value.issue_title.trim())) {
    throw new Error(`weekly_report_comment.issue_title in ${where} must be a non-empty string.`);
  }
  return {
    mode,
    issue: value.issue ?? null,
    issueTitle: value.issue_title?.trim() ?? legacy.issueTitle,
  };
}
