import { compareWeeks } from './week.js';

export const WEEK_COMPARISON_SCHEMA = 'weekly-comparison/1';

const ACCESSIBILITY_ENGINES = {
  axe: { recordKey: 'axe', countKey: 'violationCount', rulesKey: 'violations' },
  alfa: { recordKey: 'alfa', countKey: 'failedCount', rulesKey: 'failed' },
};

const COVERAGE_ENGINE_KEYS = {
  axe: 'axe',
  alfa: 'alfa',
  'plain-language': 'plainLanguage',
  'deprecated-html': 'deprecatedHtml',
  resources: 'resources',
  standards: 'standards',
  security: 'security',
  lighthouse: 'lighthouse',
  sustainability: 'sustainability',
  tech: 'tech',
};

const DIFF_TOLERANCE = 0.02;

function pageKey(record) {
  return record.pageId ?? record.url ?? null;
}

function byPage(records) {
  const map = new Map();
  for (const record of records ?? []) {
    const key = pageKey(record);
    if (key != null) map.set(String(key), record);
  }
  return map;
}

function resultFor(record, engine) {
  const spec = ACCESSIBILITY_ENGINES[engine];
  const result = record?.[spec.recordKey];
  const count = result?.[spec.countKey];
  const rules = result?.[spec.rulesKey];
  return result && result.skipped !== true && Number.isSafeInteger(count) && count >= 0 &&
    rules && typeof rules === 'object' && !Array.isArray(rules) ? result : null;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function metric(before, after) {
  return { previous: before, current: after, delta: before == null || after == null ? null : after - before };
}

function versionsOf(results) {
  const versions = new Set();
  let hasUnknown = false;
  for (const result of results) {
    if (typeof result.version === 'string' && result.version.trim()) versions.add(result.version.trim());
    else hasUnknown = true;
  }
  return { versions: [...versions].sort(), hasUnknown };
}

function engineComparison(engine, previousRecords, currentRecords, { previousWeek, week }) {
  const spec = ACCESSIBILITY_ENGINES[engine];
  const previousByPage = byPage(previousRecords);
  const currentByPage = byPage(currentRecords);
  const previousCompleted = [...previousByPage.values()].map((record) => resultFor(record, engine)).filter(Boolean);
  const currentCompleted = [...currentByPage.values()].map((record) => resultFor(record, engine)).filter(Boolean);

  const matched = [];
  for (const [key, record] of currentByPage) {
    const previousRecord = previousByPage.get(key);
    if (!previousRecord) continue;
    const before = resultFor(previousRecord, engine);
    const after = resultFor(record, engine);
    if (before && after) matched.push({ before, after });
  }

  const previousVersionInfo = versionsOf(previousCompleted);
  const currentVersionInfo = versionsOf(currentCompleted);
  const previousVersions = previousVersionInfo.versions;
  const currentVersions = currentVersionInfo.versions;

  let versionStatus = 'unknown';
  if (!previousVersionInfo.hasUnknown && !currentVersionInfo.hasUnknown && previousCompleted.length && currentCompleted.length) {
    if (previousVersions.length === 1 && currentVersions.length === 1 && previousVersions[0] === currentVersions[0]) {
      versionStatus = 'same';
    } else if (previousVersions.join('\u0000') === currentVersions.join('\u0000')) {
      versionStatus = 'mixed';
    } else {
      versionStatus = 'changed';
    }
  }

  let reason = null;
  if (!previousWeek) reason = 'no_previous_week';
  else if (previousRecords == null || currentRecords == null) reason = 'page_detail_unavailable';
  else if (previousCompleted.length === 0) reason = 'no_previous_results';
  else if (currentCompleted.length === 0) reason = 'no_current_results';
  else if (versionStatus === 'unknown') reason = 'engine_version_unknown';
  else if (versionStatus === 'changed' || versionStatus === 'mixed') reason = 'engine_version_changed';
  else if (matched.length === 0) reason = 'no_matched_pages';

  const comparable = reason === null;
  let metrics = null;
  let ruleChanges = null;

  if (comparable) {
    const beforeCounts = matched.map(({ before }) => before[spec.countKey]);
    const afterCounts = matched.map(({ after }) => after[spec.countKey]);
    metrics = {
      median_findings: metric(median(beforeCounts), median(afterCounts)),
      pages_with_findings: metric(beforeCounts.filter((n) => n > 0).length, afterCounts.filter((n) => n > 0).length),
    };

    const beforeRules = new Map();
    const afterRules = new Map();
    for (const { before, after } of matched) {
      for (const id of Object.keys(before[spec.rulesKey] ?? {})) {
        beforeRules.set(id, (beforeRules.get(id) ?? 0) + 1);
      }
      for (const id of Object.keys(after[spec.rulesKey] ?? {})) {
        afterRules.set(id, (afterRules.get(id) ?? 0) + 1);
      }
    }

    const ids = new Set([...beforeRules.keys(), ...afterRules.keys()]);
    const appeared = [];
    const resolved = [];
    const changed = [];
    for (const id of ids) {
      const pagesBefore = beforeRules.get(id) ?? 0;
      const pagesAfter = afterRules.get(id) ?? 0;
      if (pagesBefore === 0 && pagesAfter > 0) appeared.push(id);
      else if (pagesBefore > 0 && pagesAfter === 0) resolved.push(id);
      else if (pagesBefore > 0 && pagesAfter > 0 && Math.abs(pagesAfter - pagesBefore) / matched.length > DIFF_TOLERANCE) {
        changed.push({ id, pagesBefore, pagesAfter });
      }
    }
    appeared.sort();
    resolved.sort();
    changed.sort((a, b) => Math.abs(b.pagesAfter - b.pagesBefore) - Math.abs(a.pagesAfter - a.pagesBefore) || a.id.localeCompare(b.id));
    ruleChanges = { appeared, resolved, changed };
  }

  return {
    status: comparable ? 'comparable' : 'not_comparable',
    reason,
    matched_pages: matched.length,
    previous_completed: previousCompleted.length,
    current_completed: currentCompleted.length,
    previous_versions: previousVersions,
    current_versions: currentVersions,
    version_status: versionStatus,
    metrics,
    rule_changes: ruleChanges,
  };
}

function coverageSnapshot(summary, records) {
  if (!summary) return null;
  const snapshot = {
    access_level: summary.access?.level ?? null,
    pages_attempted: summary.pagesAttempted ?? summary.access?.attempted ?? null,
    pages_succeeded: summary.pagesSucceeded ?? null,
    pages_scanned: summary.pagesScanned ?? null,
    pages_audited: summary.pagesAudited ?? summary.pagesScanned ?? null,
    blocked_pages: summary.access?.firewall?.pages ?? 0,
    robots_skipped: summary.access?.robots?.skipped ?? 0,
    engine_completed: {},
    engine_skipped: {},
    skip_reasons: {},
    error_statuses: summary.access?.errorStatuses ?? {},
    connection_error: summary.access?.connection?.error ?? null,
  };

  if (Array.isArray(records)) {
    for (const [engine, recordKey] of Object.entries(COVERAGE_ENGINE_KEYS)) {
      let completed = 0;
      let skipped = 0;
      for (const record of records) {
        const result = record?.[recordKey];
        if (!result) continue;
        const invalid = Object.hasOwn(ACCESSIBILITY_ENGINES, engine) && !resultFor(record, engine);
        if (result.skipped === true || invalid) {
          skipped++;
          const reason = result.skipped === true ? (result.skippedReason ?? 'unspecified') : 'invalid_evidence';
          snapshot.skip_reasons[engine] ??= {};
          snapshot.skip_reasons[engine][reason] = (snapshot.skip_reasons[engine][reason] ?? 0) + 1;
        } else {
          completed++;
        }
      }
      snapshot.engine_completed[engine] = completed;
      snapshot.engine_skipped[engine] = skipped;
    }
  } else if (summary.coverage) {
    for (const [engine, pages] of Object.entries(summary.coverage)) {
      if (!Number.isFinite(pages)) continue;
      const skipped = engine === 'alfa' ? summary.alfa?.skippedPages ?? 0 : 0;
      snapshot.engine_completed[engine] = Math.max(0, pages - skipped);
      snapshot.engine_skipped[engine] = skipped;
    }
  }
  return snapshot;
}

function coverageComparison(previousRecords, currentRecords, previousSummary, currentSummary) {
  const previous = coverageSnapshot(previousSummary, previousRecords);
  const current = coverageSnapshot(currentSummary, currentRecords);
  let missingUrls = null;
  let newUrlsCount = null;

  if (Array.isArray(previousRecords) && Array.isArray(currentRecords)) {
    const previousByPage = byPage(previousRecords);
    const currentByPage = byPage(currentRecords);
    const missingKeys = [...previousByPage.keys()].filter((key) => !currentByPage.has(key));
    missingUrls = {
      count: missingKeys.length,
      sample: missingKeys.slice(0, 10).map((key) => previousByPage.get(key).url ?? key),
    };
    newUrlsCount = [...currentByPage.keys()].filter((key) => !previousByPage.has(key)).length;
  }

  return { previous, current, missing_urls: missingUrls, new_urls: newUrlsCount };
}

/**
 * Compare consecutive weekly page records on the URLs that have a completed
 * result from the same engine and version in both weeks. Missing page detail
 * is an explicit "not comparable" result, never an empty comparison.
 */
export function buildWeekComparison({
  week = null,
  previousWeek = null,
  previousRecords = null,
  currentRecords = null,
  previousSummary = null,
  currentSummary = null,
} = {}) {
  return {
    schema_version: WEEK_COMPARISON_SCHEMA,
    week,
    previous_week: previousWeek,
    coverage: coverageComparison(previousRecords, currentRecords, previousSummary, currentSummary),
    engines: {
      axe: engineComparison('axe', previousRecords, currentRecords, { previousWeek, week }),
      alfa: engineComparison('alfa', previousRecords, currentRecords, { previousWeek, week }),
    },
  };
}

/**
 * State of a site snapshot relative to the reporting week. "current" only
 * means data exists for that week — it does not claim the week's scanning has
 * finished. Known coverage shortfalls make it "partial".
 */
export function scanFreshness(summary, { week, reportingWeek } = {}) {
  if (!summary) return null;
  if (week && reportingWeek && compareWeeks(week, reportingWeek) < 0) {
    return { state: 'carried_forward', reasons: [] };
  }
  const reasons = [];
  const access = summary.access ?? null;
  if (access?.level === 'blocked') reasons.push('access_blocked');
  else if (access?.level === 'partial') reasons.push('access_partial');
  if ((access?.firewall?.pages ?? 0) > 0) reasons.push('blocked_pages');
  if ((access?.robots?.skipped ?? 0) > 0) reasons.push('robots_skipped');
  if (access?.connection?.error) reasons.push('connection_error');

  const attempted = summary.pagesAttempted ?? access?.attempted ?? null;
  const succeeded = summary.pagesSucceeded ?? null;
  if (Number.isFinite(attempted) && Number.isFinite(succeeded) && succeeded < attempted) reasons.push('failed_attempts');
  if ((summary.alfa?.skippedPages ?? 0) > 0 ||
      Object.values(summary.comparison?.coverage?.current?.skip_reasons ?? {})
        .some((reasons) => reasons.invalid_evidence > 0)) reasons.push('engine_skipped');

  return { state: reasons.length ? 'partial' : 'current', reasons };
}
