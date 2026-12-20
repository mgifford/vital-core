import { scanFreshness } from './week-comparison.js';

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

function change(before, after) {
  if (!Number.isFinite(before) || !Number.isFinite(after)) return '—';
  return signed(after - before);
}

function list(values) {
  if (!values?.length) return '';
  const shown = values.slice(0, 5).map((value) => `\`${value}\``).join(', ');
  return values.length > 5 ? `${shown} (+${values.length - 5} more)` : shown;
}

function engineLabel(engine) {
  return ENGINE_LABELS[engine] ?? engine;
}

function versionsText(versions) {
  return versions?.length ? versions.join(', ') : 'not recorded';
}

function engineStatusLine(engine, result) {
  const label = engineLabel(engine);
  if (result.status === 'comparable') {
    const version = result.current_versions?.[0] ?? 'not recorded';
    return `- **${label}:** comparable — ${fmt(result.matched_pages)} matched page(s); engine version ${version} unchanged.`;
  }
  let detail = ENGINE_REASON_TEXT[result.reason] ?? result.reason ?? 'comparison unavailable';
  if (result.reason === 'engine_version_changed') {
    detail = `${detail} (${versionsText(result.previous_versions)} to ${versionsText(result.current_versions)})`;
  }
  return `- **${label}:** **not comparable** — ${detail}; ${fmt(result.matched_pages)} matched page(s) (${fmt(result.previous_completed)} completed in the previous week, ${fmt(result.current_completed)} this week).`;
}

function engineRows(engine, result) {
  if (result.status !== 'comparable' || !result.metrics) return [];
  const label = engine === 'axe' ? 'axe' : 'Alfa';
  const findings = engine === 'axe' ? 'violations' : 'failures';
  const median = result.metrics.median_findings;
  const pages = result.metrics.pages_with_findings;
  return [
    [engineLabel(engine), `Median ${label} ${findings} / page`, median.previous, median.current, signed(median.delta)],
    [engineLabel(engine), `Pages with ${label} ${findings}`, pages.previous, pages.current, signed(pages.delta)],
  ];
}

function coverageMarkdown(comparison, { previousWeek, week }) {
  const cov = comparison?.coverage;
  if (!cov?.current) return '**Coverage:** not recorded this week.\n';
  const previous = cov.previous;
  const current = cov.current;
  const lines = [];
  lines.push('**Coverage (kept separate from accessibility):**');
  lines.push('');
  lines.push(`| Coverage | ${previousWeek ?? 'previous week'} | ${week} | Change |`);
  lines.push('|---|---:|---:|---:|');
  const coverageRows = [
    ['Pages attempted', previous?.pages_attempted, current.pages_attempted],
    ['Pages succeeded', previous?.pages_succeeded, current.pages_succeeded],
    ['Unique pages audited', previous?.pages_audited, current.pages_audited],
  ];
  for (const [label, before, after] of coverageRows) {
    if ((before == null && after == null)) continue;
    lines.push(`| ${label} | ${fmt(before)} | ${fmt(after)} | ${change(before, after)} |`);
  }
  lines.push('');

  const completed = [];
  for (const engine of Object.keys(ENGINE_LABELS)) {
    const before = previous?.engine_completed?.[engine];
    const after = current.engine_completed?.[engine];
    if (before == null && after == null) continue;
    completed.push(`${engineLabel(engine)} ${fmt(before)} → ${fmt(after)}`);
  }
  if (completed.length) lines.push(`Engine completion (successful evaluations, previous → current): ${completed.join('; ')}.`);

  const limits = [];
  limits.push(`Blocked pages: ${fmt(previous?.blocked_pages)} → ${fmt(current.blocked_pages)}.`);
  limits.push(`robots.txt-skipped URLs: ${fmt(previous?.robots_skipped)} → ${fmt(current.robots_skipped)}.`);
  const skipReasons = new Set([
    ...Object.keys(previous?.skip_reasons ?? {}),
    ...Object.keys(current.skip_reasons ?? {}),
  ]);
  for (const engine of skipReasons) {
    const reasons = new Set([
      ...Object.keys(previous?.skip_reasons?.[engine] ?? {}),
      ...Object.keys(current.skip_reasons?.[engine] ?? {}),
    ]);
    for (const reason of reasons) {
      limits.push(`${engineLabel(engine)} skipped (${reason}): ${fmt(previous?.skip_reasons?.[engine]?.[reason] ?? 0)} → ${fmt(current.skip_reasons?.[engine]?.[reason] ?? 0)}.`);
    }
  }
  const statuses = new Set([
    ...Object.keys(previous?.error_statuses ?? {}),
    ...Object.keys(current.error_statuses ?? {}),
  ]);
  for (const status of statuses) {
    limits.push(`HTTP ${status} responses: ${fmt(previous?.error_statuses?.[status] ?? 0)} → ${fmt(current.error_statuses?.[status] ?? 0)}.`);
  }
  if (current.connection_error || previous?.connection_error) {
    limits.push(`Connection error: ${current.connection_error ?? previous?.connection_error}.`);
  }
  lines.push(limits.join(' '));

  if (cov.missing_urls) {
    const missing = cov.missing_urls;
    const sample = missing.sample?.length ? ` Example: ${missing.sample.map((url) => `<${url}>`).join(', ')}.` : '';
    lines.push(`URLs with a page record in the previous week but none this week: ${fmt(missing.count)}.${sample}`);
  } else {
    lines.push('URLs with a page record in the previous week but none this week: not available (page detail unavailable).');
  }
  if (cov.new_urls != null) lines.push(`New URLs this week: ${fmt(cov.new_urls)}.`);
  return `${lines.join('\n')}\n`;
}

function accessibilityMarkdown(summary, comparison, { previousWeek, week }) {
  const engines = comparison?.engines;
  if (!engines) {
    return '**Accessibility comparison: not comparable** — no matched-page comparison was recorded for this week.\n';
  }
  const lines = ['**Accessibility on matched pages only**', ''];
  for (const engine of ['axe', 'alfa']) lines.push(engineStatusLine(engine, engines[engine]));
  lines.push('');

  const rows = [...engineRows('axe', engines.axe), ...engineRows('alfa', engines.alfa)];
  if (rows.length) {
    lines.push(`| Matched-page metric | ${previousWeek ?? 'previous week'} | ${week} | Change |`);
    lines.push('|---|---:|---:|---:|');
    for (const [, label, before, after, delta] of rows) {
      lines.push(`| ${label} | ${fmt(before)} | ${fmt(after)} | ${delta} |`);
    }
    lines.push('');
  }

  const comparable = ['axe', 'alfa'].filter((engine) => engines[engine].status === 'comparable');
  if (comparable.length === 0) {
    lines.push(`**Current-week snapshot only (not a comparable trend):** ${fmt(summary.pagesAudited ?? summary.pagesScanned)} unique pages audited; median axe violations/page ${fmt(summary.axe?.medianViolations)}; median Alfa failures/page ${fmt(summary.alfa?.medianFailures)}.`);
    lines.push('');
  }

  const changes = [];
  for (const engine of comparable) {
    const rc = engines[engine].rule_changes;
    if (!rc) continue;
    const bits = [`${rc.appeared.length} appeared`, `${rc.resolved.length} resolved`, `${rc.changed.length} changed`];
    let text = `${engineLabel(engine)}: ${bits.join(', ')}`;
    if (rc.changed.length) {
      text += ` (largest: ${rc.changed.slice(0, 3).map((c) => `\`${c.id}\` ${c.pagesBefore} → ${c.pagesAfter}`).join(', ')})`;
    }
    const appeared = list(rc.appeared);
    const resolved = list(rc.resolved);
    if (appeared) text += `; appeared ${appeared}`;
    if (resolved) text += `; resolved ${resolved}`;
    changes.push(text);
  }
  if (changes.length) lines.push(`Matched-page rule changes: ${changes.join(' · ')}.`);

  return lines.join('\n');
}

function freshnessStatus(summary, { week, reportingWeek }) {
  const freshness = scanFreshness(summary, { week, reportingWeek });
  if (!freshness) return 'status unavailable';
  if (freshness.state === 'carried_forward') {
    return `**carried forward** — no page records for reporting week ${reportingWeek}; the latest scan is ${week}`;
  }
  if (freshness.state === 'partial') {
    const reasons = freshness.reasons.map((reason) => FRESHNESS_REASON_TEXT[reason] ?? reason);
    return `**partial** — ${[...new Set(reasons)].join('; ')}`;
  }
  return '**current** — page records exist for the reporting week';
}

/**
 * Render the weekly issue comment from per-site summary objects. The comment
 * is plain Markdown so it works without scripts, in GitHub's mobile view, and
 * in the generated docs/comment.md artifact.
 */
export function renderWeeklyComment({ sites, reportingWeek, pagesBase = '', repository = 'mgifford/vital-core' }) {
  let out = `## Weekly scan summary — ${reportingWeek}\n\n`;
  out += `Reporting week **${reportingWeek}**. Each site shows its scan week, comparison week, and status. **current** means page records exist for the reporting week; **partial** means those records show a known coverage shortfall; **carried forward** means no page records exist for the reporting week and an older scan is shown. A current record does not mean the week's scanning has finished.\n\n`;

  for (const site of sites) {
    const { target, week, summary, previousWeek } = site;
    const comparison = summary.comparison ?? null;
    const comparisonWeek = comparison?.previous_week ?? previousWeek;
    const status = freshnessStatus(summary, { week, reportingWeek });
    out += `### ${target.domain}: ${week} — ${status}\n\n`;
    out += `Scan week: **${week}** · Comparison week: **${comparisonWeek ?? 'none (first recorded week)'}**\n\n`;

    out += coverageMarkdown(comparison, { previousWeek: comparisonWeek, week });
    out += '\n';
    out += accessibilityMarkdown(summary, comparison, { previousWeek: comparisonWeek, week });
    out += '\n';

    if (summary.sustainability?.medianBytes != null) {
      const weight = Math.round(summary.sustainability.medianBytes / 1024);
      const co2 = summary.sustainability.meanCo2g != null ? `; est. ${summary.sustainability.meanCo2g} g CO₂/page (SWD v4)` : '';
      out += `Whole-week context (not a matched comparison): median page weight ${weight} KB${co2}.\n\n`;
    }

    const topAxe = Object.entries(summary.axe?.rules ?? {})
      .sort(([, a], [, b]) => b.pages - a.pages)
      .slice(0, 5);
    if (topAxe.length) {
      out += `Top axe rules by pages affected (whole week, not a comparison): ${topAxe.map(([id, rule]) => `\`${id}\` (${rule.pages})`).join(', ')}.\n\n`;
    }

    const reportLink = pagesBase ? `${pagesBase}/reports/${target.key}/${week}/` : `docs/reports/${target.key}/${week}/`;
    out += `[Full report](${reportLink})\n\n`;
  }

  if (!sites.length) out += 'No scan data found yet.\n\n';
  out += `---\n*Generated by [vital-scans](https://github.com/${repository}). Automated checks cover roughly a third of accessibility barriers; manual testing with assistive technology remains essential.*\n`;
  return out;
}
