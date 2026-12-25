import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DIRS } from './config.js';
import { pageId, toCanonicalOrigin } from './urls.js';

/**
 * Per-domain crawl state. This is the ONLY mutable state in the system.
 * Everything under data/ is append-only; everything under docs/ is
 * derived. If state is lost, the crawler reseeds from the sitemap and
 * history in data/ is unaffected.
 *
 * Shape:
 * {
 *   domain: "example.gov",
 *   seededAt: "2026-06-12T...",
 *   pages: {
 *     "<pageId>": {
 *       url, discoveredAt, depth,
 *       lastScannedWeek, lastScannedAt, lastStatus, failCount
 *     }
 *   }
 * }
 */

function statePath(domainKey) {
  return path.join(DIRS.state, domainKey, 'crawl.json');
}

export function loadState(domainKey, domain) {
  const p = statePath(domainKey);
  if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  return { domain, seededAt: null, pages: {} };
}

export function saveState(domainKey, state) {
  const p = statePath(domainKey);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, p); // atomic-ish: never leave a half-written state file
}

export function addPage(state, id, url, depth, { priority = false } = {}) {
  if (state.pages[id]) {
    // A URL already in the frontier that is now also a configured priority
    // URL gets promoted (e.g. discovered by crawl, then added to the
    // top-tasks file). Promotion only, never demotion.
    if (priority && !state.pages[id].priority) {
      state.pages[id].priority = true;
      return true;
    }
    return false;
  }
  state.pages[id] = {
    url,
    discoveredAt: new Date().toISOString(),
    depth,
    priority,
    lastScannedWeek: null,
    lastScannedAt: null,
    lastStatus: null,
    failCount: 0,
  };
  return true;
}

/**
 * Rewrite frontier URLs to the site's canonical origin (canonical.js), so a
 * page queued as both http:// and https://, or apex and www., becomes one
 * entry. A merged entry keeps the most recent scan (so this week's coverage
 * isn't repeated), the priority flag, the lower depth and the lower failure
 * count. Returns how many entries moved and how many were merged away.
 */
export function canonicalizeState(state, canonicalOrigin) {
  let moved = 0;
  let merged = 0;
  for (const [id, p] of Object.entries(state.pages)) {
    let url;
    try {
      url = toCanonicalOrigin(p.url, canonicalOrigin);
    } catch {
      continue;
    }
    if (url === p.url) continue;
    const newId = pageId(url);
    delete state.pages[id];
    const other = state.pages[newId];
    if (!other) {
      state.pages[newId] = { ...p, url };
      moved++;
      continue;
    }
    const [recent, older] = (p.lastScannedAt ?? '') > (other.lastScannedAt ?? '') ? [p, other] : [other, p];
    state.pages[newId] = {
      ...recent,
      url,
      discoveredAt: [p.discoveredAt, other.discoveredAt].filter(Boolean).sort()[0] ?? recent.discoveredAt,
      depth: Math.min(p.depth ?? Infinity, other.depth ?? Infinity),
      priority: !!(p.priority || other.priority),
      failCount: Math.min(p.failCount ?? 0, other.failCount ?? 0),
      lastScannedWeek: recent.lastScannedWeek ?? older.lastScannedWeek,
    };
    merged++;
  }
  return { moved, merged };
}

// Entries from before lastFailedWeek existed get one more try, which also
// releases pages that failed out for good under the old rule.
function retryable(p, week) {
  return (p.failCount ?? 0) < 3 || p.lastFailedWeek !== week;
}

/**
 * importance (1-5, default 3) scales max_pages_per_week so low-value domains
 * (e.g. near-identical open-data sites) consume less budget than key sites.
 * importance 3 = the configured cap; 1 = 1/3; 5 = 5/3.
 */
export function weeklyCapFor(target) {
  const importance = Math.max(1, Math.min(5, target.importance ?? 3));
  return Math.max(1, Math.round((target.max_pages_per_week * importance) / 3));
}

/**
 * The ISO week of the next probe while a domain is in a blocked cooldown, or
 * null when it may be visited. In the probe week itself the domain must run:
 * that probe is how it leaves the cooldown.
 */
export function cooldownUntil(state, week) {
  const nextProbeWeek = state.blockedCooldown?.nextProbeWeek;
  return nextProbeWeek && week < nextProbeWeek ? nextProbeWeek : null;
}

/**
 * Whether a domain has anything left to do this week: budget remaining
 * under its weekly cap, AND at least one scannable page in the frontier
 * (not already scanned this week, not past the fail threshold). Used by
 * the nightly matrix job to skip spawning a scan job that would just exit
 * immediately — see pickBatch for the same two conditions applied per-run.
 *
 * A state with no pages at all is unseeded (a new target, or a lost
 * scan-state asset), not exhausted: scan.js seeds it from the sitemap, so
 * it must stay runnable or the schedule would never start it.
 */
export function budgetStatus(state, week, target) {
  const cap = weeklyCapFor(target);
  const entries = Object.entries(state.pages);
  const scannedThisWeek = entries.filter(([, p]) => p.lastScannedWeek === week).length;
  const remaining = Math.max(0, cap - scannedThisWeek);
  const frontierEmpty = entries.length > 0
    && !entries.some(([, p]) => p.lastScannedWeek !== week && retryable(p, week));
  return { cap, scannedThisWeek, remaining, frontierEmpty };
}

/**
 * Pick the next batch to scan this week.
 *
 * Pages with a completed outcome are not rescanned in the same ISO week:
 * pages with lastScannedWeek === week are excluded, so coverage accumulates
 * across the week's runs without repeats.
 *
 * Timeout/error pages are intentionally left unmarked for the week and can
 * be retried in-week (up to the fail threshold) to recover from transient
 * failures. Within that constraint, ordering is:
 *
 *   1. Priority pages (configured top tasks) first, so they are always
 *      covered early in the week before the budget runs out.
 *   2. Then the rest in a stable per-week random order — a different
 *      random spread of a large site each week, deterministic for replay.
 *
 * Pages with failCount >= 3 are excluded for the rest of the week they
 * last failed in, then tried once more the next week, so a site that was
 * down or blocked comes back on its own.
 */
export function pickBatch(state, week, budget, scannedThisWeekCap) {
  const entries = Object.entries(state.pages);
  const scannedThisWeek = entries.filter(([, p]) => p.lastScannedWeek === week).length;
  const remainingWeekly = Math.max(0, scannedThisWeekCap - scannedThisWeek);
  const n = Math.min(budget, remainingWeekly);
  if (n === 0) return { batch: [], scannedThisWeek };

  const candidates = entries
    .filter(([, p]) => p.lastScannedWeek !== week && retryable(p, week))
    .map(([id, p]) => ({ id, p, rank: weeklyRank(id, week) }))
    .sort((a, b) => {
      // Priority first, then the persistent performance cohort.
      const ap = a.p.priority ? 0 : (a.p.performanceCohort?.stable ? 1 : 2);
      const bp = b.p.priority ? 0 : (b.p.performanceCohort?.stable ? 1 : 2);
      if (ap !== bp) return ap - bp;
      // Then never-scanned before previously-scanned (freshness for trends).
      const an = a.p.lastScannedWeek === null ? 0 : 1;
      const bn = b.p.lastScannedWeek === null ? 0 : 1;
      if (an !== bn) return an - bn;
      // Then a stable per-week random order, so large sites get a
      // different random sample each week rather than the same shallow set.
      return a.rank - b.rank;
    })
    .slice(0, n)
    .map(({ id, p }) => ({
      id,
      url: p.url,
      depth: p.depth,
      priority: !!p.priority,
      stableCohort: p.performanceCohort?.stable ? { ...p.performanceCohort } : null,
    }));

  return { batch: candidates, scannedThisWeek };
}

/** Stable per-week uniform rank in [0,1) for shuffling the frontier. */
function weeklyRank(pageId, week) {
  const hex = crypto.createHash('sha256').update(`${pageId}|${week}`).digest('hex').slice(0, 13);
  return parseInt(hex, 16) / 2 ** 52;
}
