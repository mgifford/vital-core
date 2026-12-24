import { repoUrl } from './repo-links.js';
import crypto from 'node:crypto';
import { resolveWcag, classifyFinding, severityFor } from './wcag.js';
import { impactFor, estimateExcluded, pct } from './fpc.js';
import { remediationTip } from './remediation.js';
import { techRemediationTip } from './remediation-prompts.js';
import { rulePlainLabel } from './rule-label.js';
import { computeA11yPatternFingerprint, computeA11yOccurrenceFingerprint } from './fingerprint-core.js';
import { attachFindingCorrelations } from './finding-correlation.js';
import { sanitizeBugEvidence } from './finding-reporting.js';
import { attachComponentScope } from './shared-components.js';
import { MAX_RULE_INSTANCES } from './element-evidence.js';
import { manualValidationFor } from './manual-validation.js';
import { arrmForWcag, ARRM_SOURCE } from './arrm.js';
import { occurrencesFor, occurrenceSummary, selectRepresentative } from './occurrence.js';

/**
 * Turn the weekly per-rule summary into structured accessibility bug
 * reports following ACCESSIBILITY_BUG_REPORTING_BEST_PRACTICES.
 *
 * Scope is one report per failing rule (the scanner aggregates weekly,
 * not per instance), carrying frequency counts and a few representative
 * example instances with real DOM context.
 *
 * Truthfulness: fields the engines observe (url, selector, snippet,
 * rule, WCAG SC, severity, frequency) are populated. Fields automated
 * scanning cannot observe (testing environment, affected disability
 * groups, manual steps to reproduce) are emitted with explicit
 * "requires manual testing" placeholders rather than invented values.
 */

const PREFIX = 'VS'; // vital-scans bug id prefix
const PLACEHOLDER = 'Not captured by automated scan — requires manual testing.';

function shortHash(...parts) {
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 8);
}

/** Frozen cross-domain pattern identity for one engine rule (see AGENTS.md). */
export function patternIdFor(engine, ruleId) {
  return `${PREFIX}-${shortHash(engine, ruleId)}`;
}

/**
 * Stable, content-independent reference for a rule finding within a domain.
 * Deliberately not derived from the first stored example, so adding/removing a
 * sample cannot move it. `VS-` instance anchors remain frozen for old links;
 * new durable links can use this reference.
 */
export function findingRef(target, patternId) {
  return `VFR-${shortHash(target?.key ?? target?.domain ?? '', patternId ?? '')}`;
}

/** Derive a short human label from scanner metadata, with rule-id fallback. */
function componentLabel(engineKey, ruleId, help, wcag) {
  const label = rulePlainLabel(engineKey, ruleId, { help, wcag });
  if (!label) return ruleId;
  return label.replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** "navigation \"Primary\"" / "main (unnamed)" for a semantic-context entry. */
function regionLabel(entry) {
  if (!entry?.role) return null;
  return entry.name ? `${entry.role} "${entry.name}"` : `${entry.role} (unnamed)`;
}

/**
 * Build the list of bug-report objects for a domain/week.
 * Returns [] when there are no findings.
 */
export function buildBugReports(target, summary) {
  const reports = [];
  const total = summary.pagesScanned;

  const fromRule = (engine, toolName, ruleId, rule) => {
    const wcag = resolveWcag(engine, { tags: rule.tags, ruleId });
    const wcag_category = classifyFinding(engine, { tags: rule.tags, ruleId }, wcag);
    const severity = severityFor(rule.impact ?? null, rule.pages, total);
    const patternId = patternIdFor(engine, ruleId);
    const stableRef = findingRef(target, patternId);
    // `instance_id` is the historical report anchor and keeps its frozen
    // formula over the first captured instance. Displayed evidence comes from
    // ONE representative occurrence selected as a whole — never a URL from one
    // instance and element evidence from another.
    const first = rule.instances?.[0];
    const engineVersion = engine === 'axe-core'
      ? summary.axe?.version ?? null
      : engine === 'alfa' ? summary.alfa?.version ?? null : null;
    const occurrences = occurrencesFor(rule, { patternId, engineKey: engine, engineVersion });
    const representative = selectRepresentative(occurrences);
    // Frozen legacy anchor: derived from the first captured example, so it can
    // move when the week's sample changes. Do not change its formula; expose
    // `finding_ref` for durable references and `observation_id` for one scan.
    const instanceId = `${PREFIX}-${shortHash(patternId, first?.url ?? '', first?.target ?? '')}`;
    const scLabel = wcag
      ? `WCAG ${wcag.sc}`
      : wcag_category === 'Best Practice' ? 'best practice, not a WCAG requirement' : 'WCAG criterion undetermined';
    const component = componentLabel(engine, ruleId, rule.help, wcag);

    // Dual-write: the versioned, cross-project a11y/pattern/v1 /
    // a11y/occurrence/v1 fingerprints alongside pattern_id/instance_id
    // above. Unlike pattern_id, these are scoped to this scanned domain
    // (site-origin) — see fingerprint-core.js for why that is deliberately
    // NOT a replacement for pattern_id's cross-domain identity, which
    // mergeFleetPatterns() (src/lib/priority.js) still relies on.
    const a11yPattern = computeA11yPatternFingerprint(target.domain, engine, ruleId, first?.target ?? '');
    const a11yOccurrence = computeA11yOccurrenceFingerprint(a11yPattern.fingerprint, first?.url ?? summary.domain);

    // Human impact: disability groups affected (via WCAG SC -> Section 508
    // FPC) with US prevalence. If the target supplies page_loads_per_week,
    // also estimate excluded users, scaled by the share of pages affected.
    const fpc = wcag ? impactFor(wcag.sc) : null;
    const loads = target.page_loads_per_week;
    const affectedShare = total > 0 ? rule.pages / total : 0;
    const impact = fpc
      ? {
          groups: fpc.groups.map((g) => {
            const excluded =
              loads ? estimateExcluded(g.prevalence, loads * affectedShare) : null;
            return { code: g.code, group: g.group, prevalence: g.prevalence, percent: pct(g.prevalence), estimatedExcluded: excluded };
          }),
          summary:
            'Affects ' +
            fpc.groups.map((g) => `${g.group} (${pct(g.prevalence)})`).join(', ') +
            '.',
        }
      : { groups: [], summary: PLACEHOLDER };

    const techTip = techRemediationTip(summary.tech, ruleId);

    return {
      instance_id: instanceId,
      finding_ref: stableRef,
      pattern_id: patternId,
      // Dual-write only — see the comment above where these are computed.
      // Never read by mergeFleetPatterns()/rankFleetPatterns(); those
      // continue to group by pattern_id, unchanged.
      a11y_pattern_fingerprint: a11yPattern.fingerprint,
      a11y_pattern_display_id: a11yPattern.displayId,
      a11y_occurrence_fingerprint: a11yOccurrence.fingerprint,
      a11y_occurrence_display_id: a11yOccurrence.displayId,
      occurrence_id: representative?.occurrence_id ?? null,
      observation_id: representative?.observation_id ?? null,
      observation: representative?.observation ?? null,
      occurrence_selection: representative?.completeness ?? 'none',
      url: representative?.url ?? summary.domain,
      // `xpath` is retained for backward compatibility; for axe it has always
      // held the CSS selector, not an XPath. `selector` names it correctly.
      xpath: representative?.selector ?? null,
      selector: representative?.selector ?? null,
      html_snippet: representative?.html_snippet ?? null,
      // Bounded structured evidence from the representative occurrence.
      element: representative?.element ?? null,
      semantic_context: representative?.semantic_context ?? null,
      browser_context: representative?.browser_context ?? null,
      screenshot: representative?.screenshot ?? null,
      evidence: {
        ...occurrenceSummary(occurrences, representative),
        instances_total: rule.count,
        examples_captured: occurrences.length,
        example_limit: MAX_RULE_INSTANCES,
        // Truncated means the engine observed more instances than the examples
        // kept here, not merely that the cap was reached exactly.
        examples_truncated: rule.count > occurrences.length,
        element_identity: representative?.element?.available ? 'captured' : engine === 'alfa' ? 'unavailable' : 'not-captured',
        semantic_context: representative?.semantic_context ? 'captured' : 'unavailable',
      },
      evidence_reference: {
        finding_ref: stableRef,
        occurrence_id: representative?.occurrence_id ?? null,
        observation_id: representative?.observation_id ?? null,
        url: representative?.url ?? null,
        selector: representative?.selector ?? null,
        scanned_at: representative?.observation?.scanned_at ?? null,
        engine: engine,
        engine_version: representative?.observation?.engine_version ?? engineVersion,
        page_detail_retention_weeks: target.retention_weeks ?? null,
        note: 'Weekly finding summaries and representative evidence are retained. Screenshots and page-level detail follow the retention policy and may be unavailable.',
      },
      wcag_sc: wcag?.sc ?? null,
      wcag_name: wcag?.name ?? null,
      wcag_level: wcag?.level ?? null,
      wcag_version: wcag?.wcag_version ?? null,
      wcag_category,
      // Every finding this function produces comes straight from an
      // automated scan with no human review step yet -- see
      // ACCESSIBILITY.md's ACCESSIBILITY_FINDING_TRACKING.md, "Policy
      // Classification". finding-policy.js's default policy routes
      // evidence_status "automated-indicator" findings to handling:
      // "review" rather than "report", regardless of WCAG level, unless a
      // project's finding_policy.rules explicitly marks a specific
      // engine/rule as reproduced/confirmed.
      evidence_status: 'automated-indicator',
      rule_id: ruleId,
      rule_label: component,
      engine_key: engine, // 'axe-core' | 'alfa' | 'deprecated-html' (stable; for CSV lookup)
      tool: toolName,
      rule_url: rule.helpUrl ?? rule.ruleUrl ?? null,
      severity,
      engine_severity: rule.impact ?? null,
      frequency: {
        instances: rule.count,
        pages_affected: rule.pages,
        total_pages_scanned: total,
      },
      likely_source: rule.pages >= (target.reporting?.template_page_threshold ?? 10)
        ? 'template'
        : rule.pages <= 2 ? 'content' : 'unknown',
      summary: `${component} (${scLabel})`,
      description: `${component}. Detected by ${toolName} rule ${ruleId} on ${rule.pages} of ${total} scanned pages (${rule.count} instances).`,
      // Capped representative instances with real DOM context.
      examples: occurrences.map((occurrence) => ({
        occurrence_id: occurrence.occurrence_id,
        observation_id: occurrence.observation_id,
        url: occurrence.url,
        xpath: occurrence.selector,
        selector: occurrence.selector,
        html_snippet: occurrence.html_snippet,
        element: occurrence.element,
        semantic_context: occurrence.semantic_context,
        component: occurrence.component,
        browser_context: occurrence.browser_context,
        screenshot: occurrence.screenshot,
        observation: occurrence.observation,
      })),
      example_pages: rule.examplePages ?? [],
      // Up to 25 affected-page URLs for inline listing in the report; the
      // CSV (set later) holds the complete set when there are more.
      affected_pages: (rule.affectedPages ?? []).slice(0, 25).map((p) => p.url),
      // Human impact derived from the WCAG SC (Section 508 FPC + US
      // prevalence). Empty groups => undetermined SC; falls back to the
      // manual-testing note. Severity/exact reproduction still need a human.
      impact,
      // Finding-relevant manual guidance; never a completion claim.
      manual_validation: manualValidationFor({ wcag_sc: wcag?.sc ?? null, rule_id: ruleId }),
      arrm: (() => {
        const mapping = arrmForWcag(wcag?.sc ?? null);
        return {
          source_revision: ARRM_SOURCE.revision,
          roles: mapping.roles,
          tasks: mapping.tasks.map((task) => ({
            id: task.id,
            task: task.task,
            main_role: task.main_role,
            primary: task.primary,
            starter: task.starter,
          })),
          note: 'Mapped by WCAG SC to typical ARRM roles; this is not an ownership assignment for this finding.',
        };
      })(),
      testing_environment: `Automated: ${toolName}, headless Chromium (Playwright). Manual AT verification: ${PLACEHOLDER}`,
      steps_to_reproduce: [
        `Open ${representative?.url ?? 'an affected page (see example pages)'}.`,
        representative?.selector ? `Locate the element: ${representative.selector}` : 'Locate the affected element.',
        ...(representative?.semantic_context?.nearest_region
          ? [`It is inside the ${regionLabel(representative.semantic_context.nearest_region)} region.`]
          : []),
        `Confirm the ${toolName} finding for rule ${ruleId}${wcag ? ` against ${scLabel} ${wcag.name}` : ''}.`,
      ],
      remediation_tip: remediationTip(engine, ruleId),
      tech_name: techTip?.tech ?? null,
      tech_remediation_tip: techTip?.tip ?? null,
      suggested_fix: rule.helpUrl ?? rule.ruleUrl
        ? `See remediation guidance: ${rule.helpUrl ?? rule.ruleUrl}`
        : PLACEHOLDER,
    };
  };

  for (const [id, rule] of Object.entries(summary.axe?.rules ?? {})) {
    reports.push(fromRule('axe-core', `axe-core${summary.axe?.version ? ' ' + summary.axe.version : ''}`, id, rule));
  }
  for (const [id, rule] of Object.entries(summary.alfa?.rules ?? {})) {
    reports.push(fromRule('alfa', 'Siteimprove Alfa', id, rule));
  }
  for (const [id, rule] of Object.entries(summary.deprecatedHtml?.rules ?? {})) {
    reports.push(fromRule('deprecated-html', 'deprecated-html', id, rule));
  }

  // Sort order for engineers: WCAG 2.2 AA requirements first (the primary
  // compliance target), then 2.1 additions, then 2.0 baseline, then AAA,
  // then Best Practice (not a WCAG requirement), then undetermined.
  // Within each category: by WCAG SC number so axe + alfa for the same
  // criterion are adjacent, then severity, then pages affected.
  const catRank = {
    'WCAG 2.2 A': 0, 'WCAG 2.2 AA': 1,
    'WCAG 2.1 A': 2, 'WCAG 2.1 AA': 3,
    'WCAG 2.0 A': 4, 'WCAG 2.0 AA': 5,
    'WCAG 2.x AAA': 6,
    'Best Practice': 7,
    'Undetermined': 8,
  };
  const sevRank = { Critical: 0, Serious: 1, Moderate: 2, Minor: 3 };
  reports.sort(
    (a, b) =>
      (catRank[a.wcag_category ?? 'Undetermined'] ?? 8) - (catRank[b.wcag_category ?? 'Undetermined'] ?? 8) ||
      (a.wcag_sc ?? 'zzz').localeCompare(b.wcag_sc ?? 'zzz') ||
      sevRank[a.severity] - sevRank[b.severity] ||
      b.frequency.pages_affected - a.frequency.pages_affected
  );

  attachFindingCorrelations(reports);
  attachComponentScope(reports, summary.sharedComponents);

  return reports;
}

/** Render a single bug report as Markdown matching the guide's template. */
export function bugReportToMarkdown(r) {
  r = sanitizeBugEvidence(r);
  const lines = [];
  lines.push(`## ${r.summary}`);
  lines.push('');
  lines.push(`**Bug ID:** \`${r.instance_id}\`  `);
  lines.push(`**Pattern ID:** \`${r.pattern_id}\`  `);
  lines.push(`**URL:** ${r.url}  `);
  lines.push(`**XPath / selector:** ${r.xpath ? `\`${r.xpath}\`` : '_n/a_'}  `);
  if (r.element?.available) {
    lines.push(`**Element:** \`<${r.element.tag}>\`${r.element.selector_matches != null ? ` — ${r.element.selector_matches} match(es) when captured` : ''}  `);
  }
  if (r.semantic_context?.nearest_region) {
    lines.push(`**Semantic region:** ${regionLabel(r.semantic_context.nearest_region)}  `);
  }
  lines.push(
    `**WCAG SC:** ${r.wcag_sc ? `${r.wcag_sc} — ${r.wcag_name} (Level ${r.wcag_level})` : '_undetermined_'}  `
  );
  lines.push(`**Rule:** ${r.tool} — \`${r.rule_id}\`${r.rule_url ? ` ([reference](${r.rule_url}))` : ''}  `);
  lines.push(`**Severity:** ${r.severity}  `);
  lines.push(
    `**Frequency:** ${r.frequency.instances} instances; ${r.frequency.pages_affected} of ${r.frequency.total_pages_scanned} pages affected`
  );
  if (r.first_seen) {
    lines.push(
      `  \n**History:** first seen ${r.first_seen}, last seen ${r.last_seen} (${r.weeks_seen} week${r.weeks_seen === 1 ? '' : 's'})`
    );
  }
  lines.push('');
  if (r.html_snippet) {
    lines.push('### HTML snippet');
    lines.push('```html');
    lines.push(r.html_snippet);
    lines.push('```');
    lines.push('');
  }
  lines.push('### Description');
  lines.push(r.description);
  lines.push('');
  lines.push('### Steps to reproduce');
  r.steps_to_reproduce.forEach((s, i) => lines.push(`${i + 1}. ${s}`));
  lines.push('');
  lines.push('### Impact');
  lines.push(r.impact.summary);
  for (const g of r.impact.groups ?? []) {
    const excl = g.estimatedExcluded != null ? ` — ~${g.estimatedExcluded.toLocaleString()} people/week potentially excluded` : '';
    lines.push(`- **${g.group}** (${g.percent} of population)${excl}`);
  }
  lines.push('');
  lines.push('### Manual validation');
  lines.push('**Status:** not reviewed. These prompts are specific to this finding; recording an answer does not establish conformance.');
  for (const prompt of r.manual_validation?.prompts ?? []) lines.push(`- ${prompt}`);
  if (r.manual_validation?.environment_note) lines.push('', r.manual_validation.environment_note);
  lines.push('');
  lines.push('### Affected pages');
  // <=25 affected pages: list the URLs inline (more useful than a CSV link
  // for a handful). >25: list the first 25, then link the full CSV.
  const total = r.frequency.pages_affected;
  const urls = r.affected_pages ?? [];
  if (total <= 25 && urls.length >= total) {
    urls.forEach((u) => lines.push(`- ${u}`));
  } else {
    urls.slice(0, 25).forEach((u) => lines.push(`- ${u}`));
    lines.push('', r.affected_pages_csv
      ? `…and more — ${total} pages total ([download CSV](${r.affected_pages_csv})).`
      : `…and more — ${total} pages total.`);
  }
  lines.push('');
  lines.push('### Testing environment');
  lines.push(r.testing_environment);
  lines.push('');
  lines.push('### Suggested fix');
  if (r.remediation_tip) lines.push(`**How to fix:** ${r.remediation_tip}`, '');
  lines.push(r.suggested_fix);
  if (r.example_pages.length > 1) {
    lines.push('');
    lines.push('### Example pages');
    r.example_pages.forEach((u) => lines.push(`- ${u}`));
  }
  return lines.join('\n');
}

/** Full Markdown document for a domain/week. */
export function bugReportsMarkdown(target, summary, reports) {
  const head = [
    `# Accessibility bug reports — ${target.domain}, week ${summary.week}`,
    '',
    `${reports.length} issue type(s) from ${summary.pagesScanned} pages scanned. ` +
      `Generated ${summary.generatedAt.slice(0, 10)} by ` +
      `[vital-scans](${repoUrl()}), following ` +
      `[accessibility bug-reporting best practices](https://mgifford.github.io/ACCESSIBILITY.md/examples/ACCESSIBILITY_BUG_REPORTING_BEST_PRACTICES.html).`,
    '',
    '> Automated checks find roughly a third of accessibility barriers. ' +
      'Fields marked "requires manual testing" cannot be observed by an ' +
      'automated scan and need a human with assistive technology.',
    '',
    '---',
    '',
  ];
  if (reports.length === 0) {
    return head.join('\n') + '\nNo accessibility findings this week.\n';
  }
  return head.join('\n') + reports.map(bugReportToMarkdown).join('\n\n---\n\n') + '\n';
}
