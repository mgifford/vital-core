import { scanFreshness } from './week-comparison.js';
import { reportMarker } from './report-comment.js';

const ENGINE_LABELS = {
  axe: 'axe-core',
  alfa: 'Alfa',
  'plain-language': 'plain-language',
  'deprecated-html': 'deprecated HTML',
  resources: 'resources',
  standards: 'standards',
  security: 'security',
  lighthouse: 'Lighthouse',
  sustainability: 'sustainability',
  tech: 'technology',
};

const ENGINE_REASON_TEXT = {
  no_previous_week: 'first recorded week; no earlier week to compare',
  page_detail_unavailable: 'page detail is unavailable for one of the weeks',
  no_previous_results: 'no completed result in the previous week',
  no_current_results: 'no completed result this week (the engine did not complete or was skipped)',
  engine_version_unknown: 'the engine version is not recorded for both weeks',
  engine_version_changed: 'the engine version changed between the weeks',
  no_matched_pages: 'no URL has completed results in both weeks',
};

const FRESHNESS_REASON_TEXT = {
  access_blocked: 'the site was blocked',
  access_partial: 'part of the site was blocked or skipped',
  blocked_pages: 'individual pages were blocked',
  robots_skipped: 'URLs were skipped by robots.txt',
  connection_error: 'the scanner reported a connection error',
  failed_attempts: 'some attempted pages did not succeed',
  engine_skipped: 'an engine skipped at least one page',
};

const fmt = (value) => (Number.isFinite(value) ? Number(value).toLocaleString('en-US') : '—');

function signed(value) {
  if (!Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${fmt(value)}`;
}

function engineLabel(engine) {
  return ENGINE_LABELS[engine] ?? engine;
}

function versionsText(versions) {
  return versions?.length ? versions.join(', ') : 'not recorded';
}

function stateForSite(summary, week, reportingWeek) {
  const freshness = scanFreshness(summary, { week, reportingWeek });
  if (!summary.access && !summary.comparison?.coverage?.current) return 'unknown';
  if (freshness?.state === 'carried_forward') return 'carried forward';
  if (summary.access?.level === 'blocked') return 'blocked';
  if (freshness?.state === 'partial') return 'current, partial';
  return 'current';
}

function statusCell(summary, week, reportingWeek) {
  const state = stateForSite(summary, week, reportingWeek);
  const comparison = summary.comparison;
  if (!comparison) return `${state}; comparison unavailable`;
  const comparable = ['axe', 'alfa'].some((engine) => comparison.engines?.[engine]?.status === 'comparable');
  return comparable ? state : `${state}; not comparable`;
}

function matchedPagesCell(comparison) {
  if (!comparison?.engines) return 'not recorded';
  return ['axe', 'alfa'].map((engine) => {
    const result = comparison.engines[engine];
    if (result?.status === 'comparable') return `${engineLabel(engine)} ${fmt(result.matched_pages)}`;
    return `${engineLabel(engine)} not comparable`;
  }).join('; ');
}

function coverageTable(sites, reportingWeek) {
  const lines = [
    '| Site | Actual scan week | Comparison week | Tested pages | Matched pages | Status |',
    '|---|---|---|---:|---|---|',
  ];
  for (const site of sites) {
    const { target, week, summary, previousWeek } = site;
    const comparison = summary.comparison ?? null;
    const tested = summary.pagesAudited ?? summary.pagesScanned ?? null;
    lines.push(`| ${target.domain} | ${week} | ${comparison?.previous_week ?? previousWeek ?? '—'} | ${fmt(tested)} | ${matchedPagesCell(comparison)} | ${statusCell(summary, week, reportingWeek)} |`);
  }
  lines.push('');
  lines.push('Tested pages are unique pages with an axe and/or Alfa result. Matched pages require completed results from the same engine version in both weeks; “not comparable” is not zero. Status: **current** means page records exist for the reporting week; **current, partial** means a known coverage shortfall; **carried forward** means an older week is shown; **blocked** means access stopped collection. A current record does not mean scanning is complete.');
  return lines.join('\n');
}

function currentRulePageCount(summary, engine, ruleId) {
  const rule = summary[engine]?.rules?.[ruleId];
  return Number.isFinite(rule?.pages) ? rule.pages : null;
}

function collectRuleChanges(site) {
  const worse = [];
  const better = [];
  const comparison = site.summary.comparison;
  if (!comparison?.engines) return { worse, better };
  for (const engine of ['axe', 'alfa']) {
    const result = comparison.engines[engine];
    if (result?.status !== 'comparable' || !result.rule_changes) continue;
    for (const id of result.rule_changes.appeared ?? []) {
      worse.push({ engine, id, kind: 'appeared', pagesAfter: currentRulePageCount(site.summary, engine, id) });
    }
    for (const change of result.rule_changes.changed ?? []) {
      const item = { engine, id: change.id, kind: 'changed', pagesBefore: change.pagesBefore, pagesAfter: change.pagesAfter };
      if (change.pagesAfter > change.pagesBefore) worse.push(item);
      else if (change.pagesAfter < change.pagesBefore) better.push(item);
    }
    for (const id of result.rule_changes.resolved ?? []) {
      better.push({ engine, id, kind: 'resolved' });
    }
  }
  return { worse, better };
}

function describeRules(items) {
  const shown = items.slice(0, 4).map((item) => {
    const code = `\`${item.id}\``;
    if (item.kind === 'appeared') return `${code} appeared`;
    if (item.kind === 'resolved') return `${code} resolved`;
    return `${code} ${fmt(item.pagesBefore)} → ${fmt(item.pagesAfter)} matched pages`;
  }).join(', ');
  return items.length > 4 ? `${shown} (+${items.length - 4} more)` : shown;
}

function groupedRuleLines(site, label, items, sourceResultByEngine) {
  const lines = [];
  for (const engine of ['axe', 'alfa']) {
    const engineItems = items.filter((item) => item.engine === engine);
    if (!engineItems.length) continue;
    engineItems.sort((a, b) => (b.pagesAfter ?? 0) - (a.pagesAfter ?? 0));
    const matched = sourceResultByEngine[engine]?.matched_pages;
    lines.push(`- **${site.target.domain} — ${label} (${engineLabel(engine)}${Number.isFinite(matched) ? `, ${fmt(matched)} matched` : ''}):** ${describeRules(engineItems)}.`);
  }
  return lines;
}

function coverageDecrease(site) {
  const coverage = site.summary.comparison?.coverage;
  if (!coverage?.previous || !coverage.current) return null;
  const parts = [];
  for (const [key, label] of [['pages_attempted', 'pages attempted'], ['pages_audited', 'pages audited']]) {
    const before = coverage.previous[key];
    const after = coverage.current[key];
    if (Number.isFinite(before) && Number.isFinite(after) && after < before) {
      parts.push(`${label} ${fmt(before)} → ${fmt(after)} (${signed(after - before)})`);
    }
  }
  return parts.length ? parts.join('; ') : null;
}

function coverageLimits(site) {
  const coverage = site.summary.comparison?.coverage;
  const current = coverage?.current;
  if (!current) return null;
  const parts = [];
  if (current.blocked_pages > 0) parts.push(`${fmt(current.blocked_pages)} blocked page(s)`);
  if (current.robots_skipped > 0) parts.push(`${fmt(current.robots_skipped)} robots.txt-skipped URL(s)`);
  for (const [engine, reasons] of Object.entries(current.skip_reasons ?? {})) {
    for (const [reason, count] of Object.entries(reasons)) {
      parts.push(`${engineLabel(engine)} skipped ${fmt(count)} (${reason})`);
    }
  }
  const errorStatuses = Object.entries(current.error_statuses ?? {}).filter(([, count]) => count > 0);
  if (errorStatuses.length) {
    parts.push(`HTTP status ${errorStatuses.map(([status, count]) => `${status}: ${fmt(count)}`).join(', ')}`);
  }
  if (current.connection_error) parts.push(`connection error: ${current.connection_error}`);
  if (coverage.missing_urls?.count > 0) {
    parts.push(`${fmt(coverage.missing_urls.count)} URL(s) with a previous-week page record absent this week`);
  }
  return parts.length ? `- **${site.target.domain}:** ${parts.join('; ')}.` : null;
}

function engineVersionLine(site) {
  const engines = site.summary.comparison?.engines;
  if (!engines) return `- **${site.target.domain}:** not recorded for a comparison.`;
  const parts = ['axe', 'alfa'].map((engine) => {
    const result = engines[engine];
    const current = versionsText(result.current_versions);
    if (result.status === 'comparable') return `${engineLabel(engine)} ${current} (unchanged)`;
    if (result.reason === 'engine_version_changed') {
      return `${engineLabel(engine)} ${versionsText(result.previous_versions)} → ${current} (changed; not comparable)`;
    }
    if (result.reason === 'engine_version_unknown') return `${engineLabel(engine)} ${current} (version unknown; not comparable)`;
    return `${engineLabel(engine)} ${current} (${ENGINE_REASON_TEXT[result.reason] ?? result.reason ?? 'comparison unavailable'})`;
  });
  return `- **${site.target.domain}:** ${parts.join('; ')}.`;
}

function ruleExampleUrl(summary, engine, id) {
  const rule = summary[engine]?.rules?.[id];
  const example = rule?.examplePages?.find((url) => typeof url === 'string' && url);
  if (example) return example;
  const affected = rule?.affectedPages?.find((entry) => typeof entry?.url === 'string' && entry.url);
  return affected?.url ?? null;
}

function ruleHelp(summary, engine, id) {
  const help = summary[engine]?.rules?.[id]?.help;
  return typeof help === 'string' && help.trim() ? help.trim() : null;
}

function manualVerificationItems(sites, reportingWeek) {
  const items = [];
  for (const site of sites) {
    if (stateForSite(site.summary, site.week, reportingWeek) === 'carried forward') continue;
    const { worse } = collectRuleChanges(site);
    for (const item of worse) {
      if (item.kind === 'appeared' || item.kind === 'changed') items.push({ ...item, site });
    }
  }
  return items.sort((a, b) => (b.pagesAfter ?? 0) - (a.pagesAfter ?? 0));
}

function significantChanges(sites, reportingWeek) {
  const lines = [];
  for (const site of sites) {
    const state = stateForSite(site.summary, site.week, reportingWeek);
    if (state === 'carried forward') {
      lines.push(`- **${site.target.domain} — carried forward:** latest scan ${site.week}; reporting week ${reportingWeek}.`);
      continue;
    }
    if (state === 'blocked') {
      const access = site.summary.access ?? {};
      lines.push(`- **${site.target.domain} — blocked:** ${fmt(access.audited ?? 0)} of ${fmt(access.attempted ?? 0)} attempted page(s) audited.`);
      continue;
    }

    const comparison = site.summary.comparison;
    const changes = collectRuleChanges(site);
    lines.push(...groupedRuleLines(site, 'new or worsening on matched pages', changes.worse, comparison?.engines ?? {}));
    lines.push(...groupedRuleLines(site, 'improved on matched pages', changes.better, comparison?.engines ?? {}));

    const decrease = coverageDecrease(site);
    if (decrease) lines.push(`- **${site.target.domain} — coverage decreased:** ${decrease}.`);

    for (const engine of ['axe', 'alfa']) {
      const result = comparison?.engines?.[engine];
      if (!result) continue;
      if (result.version_status === 'changed' || result.version_status === 'mixed') {
        lines.push(`- **${site.target.domain} — ${engineLabel(engine)} version changed:** ${versionsText(result.previous_versions)} → ${versionsText(result.current_versions)}; comparison not comparable.`);
      } else if (result.reason === 'no_current_results' && result.previous_completed > 0) {
        lines.push(`- **${site.target.domain} — ${engineLabel(engine)} dropout:** ${fmt(result.previous_completed)} completed result(s) previously, 0 this week; comparison not comparable.`);
      }
    }
  }

  if (!lines.length) {
    if (!sites.some((site) => site.summary.comparison)) {
      lines.push('- No matched-page comparison was recorded for these sites. No change is inferred.');
    } else {
      lines.push('- No comparable new or worsening rule changes, improvements, coverage reductions, engine changes, or stale/blocked sites were recorded.');
    }
    lines.push('- Absence of an automated finding is not evidence of accessibility.');
  }
  return lines.join('\n');
}

function coverageLimitLines(sites) {
  return sites.map(coverageLimits).filter(Boolean).join('\n');
}

function recommendedVerification(sites, reportingWeek) {
  const items = manualVerificationItems(sites, reportingWeek);
  if (!items.length) {
    return '- No comparable new or worsening rule matches were recorded. This does not establish conformance; manual testing with assistive technology is still required.';
  }
  const lines = items.slice(0, 8).map((item) => {
    const { site, engine, id } = item;
    const help = ruleHelp(site.summary, engine, id);
    const url = ruleExampleUrl(site.summary, engine, id);
    const pageCount = Number.isFinite(item.pagesAfter) ? ` (${fmt(item.pagesAfter)} matched page(s) affected)` : '';
    const example = url ? ` Example: <${url}>.` : '';
    return `- **${site.target.domain} — ${engineLabel(engine)} \`${id}\`**${help ? ` (${help})` : ''}${pageCount}. Confirm the automated finding; it is unverified.${example}`;
  });
  if (items.length > 8) lines.push(`- ${items.length - 8} more new or worsening rule match(es) are listed in the linked reports.`);
  return lines.join('\n');
}

function detailedEvidence(sites, pagesBase) {
  const root = pagesBase || 'docs';
  return sites.map((site) => {
    const { target, week } = site;
    const report = `${root}/reports/${target.key}/${week}/index.html`;
    const findings = `${root}/api/v1/${target.key}/${week}/findings.json`;
    const snapshot = `${root}/api/v1/${target.key}/snapshot.json`;
    const trends = `${root}/data/${target.key}/trends.csv`;
    return `- **${target.domain}:** [HTML report](${report}) · [findings JSON](${findings}) · [snapshot JSON](${snapshot}) · [trend CSV](${trends})`;
  }).join('\n');
}

/**
 * Render the weekly issue comment from per-site summary objects. The report
 * puts comparable changes first and links to the complete evidence instead of
 * repeating the per-site report. The first line is the stable bot-comment key.
 */
export function renderWeeklyComment({ sites, reportingWeek, pagesBase = '', repository = 'mgifford/vital-core' }) {
  let out = `${reportMarker(reportingWeek)}\n\n## Weekly report: ${reportingWeek}\n\n`;
  out += `Reporting week **${reportingWeek}**. Status reflects the data available for that week: **current** means page records exist; **current, partial** means a known coverage shortfall; **carried forward** means no page records exist for the reporting week and an older scan is shown; **blocked** means access restrictions stopped collection. This is automated evidence, not a conformance determination.\n\n`;
  out += `### Significant changes\n\n${significantChanges(sites, reportingWeek)}\n\n`;
  out += `### Coverage\n\n${sites.length ? coverageTable(sites, reportingWeek) : 'No scan data found yet.'}\n`;
  const limits = coverageLimitLines(sites);
  if (limits) out += `\nKnown coverage limits:\n\n${limits}\n`;
  out += '\n### Engine versions\n\n';
  out += sites.length ? sites.map(engineVersionLine).join('\n') : 'No scan data found yet.';
  out += `\n\n### Recommended manual verification\n\n${recommendedVerification(sites, reportingWeek)}\n\n`;
  out += `### Detailed evidence\n\n${sites.length ? detailedEvidence(sites, pagesBase) : 'No scan data found yet.'}\n\n`;
  out += `---\n*Generated by [vital-scans](https://github.com/${repository}). This comment is updated in place when evidence for the same reporting week changes. Automated checks cover roughly a third of accessibility barriers; manual testing with assistive technology remains essential.*\n`;
  return out;
}
