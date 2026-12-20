/**
 * Weekly Accessibility Conformance Report (ACR) generator.
 *
 * Produces three outputs from a week's summary data:
 *
 *   acr.yaml  — OpenACR 0.1.0 YAML, machine-readable and editable.
 *               Compatible with https://github.com/GSA/openacr tooling.
 *               Can be committed to source control and updated manually to
 *               add context automated tools cannot provide (AT testing,
 *               user research, exception tracking).
 *   acr.html  — Self-contained HTML view (inline CSS; no external deps).
 *               VPAT-style Level A + Level AA tables with adherence labels.
 *   acr.zip   — Bundle of the above two files for easy download.
 *
 * Automated findings are evidence, not product-level adherence outcomes.
 * All criteria are not-evaluated until a qualified reviewer completes the
 * artifact. Per-engine tested populations and affected-page counts are
 * reported in notes; complete URL lists establish a union, otherwise the
 * affected-page count is explicitly a lower bound.
 *
 * Only the web component has automated evidence. Electronic documents,
 * software, and authoring tools remain not evaluated.
 */

import { repoUrl } from './repo-links.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { evaluationCriteria, resolveWcag } from './wcag.js';
import { FAVICON_DATA_URI } from './brand.js';

// The OpenACR schema names a WCAG 2.2 A/AA catalog. WCAG-EM may select
// another configured A/AA target from the same canonical metadata.
const WCAG_CATALOG = evaluationCriteria();

function pageUrls(rule) {
  return new Set([
    ...(Array.isArray(rule.affectedPages) ? rule.affectedPages : []).map((entry) => entry?.url),
    ...(Array.isArray(rule.examplePages) ? rule.examplePages : []),
  ].filter((url) => typeof url === 'string' && url.length > 0));
}

function affectedCount(rules) {
  const known = new Set(rules.flatMap((rule) => [...rule.urls]));
  const pages = Math.max(known.size, ...rules.map((rule) => rule.pages));
  // One rule's recorded count is exact even when its URL list is capped.
  // Across multiple rules, the union is exact only with all complete lists.
  const exact = rules.length === 1
    ? known.size <= rules[0].pages
    : rules.every((rule) => rule.urls.size === rule.pages);
  return { pages, basis: exact ? 'exact' : 'lower_bound' };
}

function engineTested(summary, engine) {
  const tested = summary[engine]?.pagesScanned;
  return Number.isSafeInteger(tested) && tested >= 0 ? tested : null;
}

/**
 * Derive per-criterion automated evidence without conflating the tested
 * populations of independent engines or extrapolating to product adherence.
 */
export function buildAcrData(summary, conformance = {}) {
  const pagesScanned = summary.pagesScanned ?? null;
  const axePages = engineTested(summary, 'axe');
  const alfaPages = engineTested(summary, 'alfa');
  const scFailures = new Map();

  for (const [engine, label, tested] of [['axe', 'axe-core', axePages], ['alfa', 'Alfa', alfaPages]]) {
    for (const [ruleId, rule] of Object.entries(summary[engine]?.rules ?? {})) {
      const w = resolveWcag(engine === 'axe' ? 'axe-core' : 'alfa', { tags: rule.tags ?? [], ruleId });
      if (!w?.sc || !Number.isSafeInteger(rule.pages) || rule.pages <= 0) continue;
      const rules = scFailures.get(w.sc) ?? [];
      rules.push({ pages: rule.pages, urls: pageUrls(rule), engine: label, tested });
      scFailures.set(w.sc, rules);
    }
  }

  const scMap = new Map();
  const incomplete = [];
  for (const entry of evaluationCriteria(conformance)) {
    const rules = scFailures.get(entry.sc) ?? [];
    const result = rules.length ? affectedCount(rules) : { pages: 0, basis: 'no_recorded_finding' };
    const engines = [...new Set(rules.map((rule) => rule.engine))];
    const engineEvidence = engines.map((engine) => {
      const matched = rules.filter((rule) => rule.engine === engine);
      const count = affectedCount(matched);
      const tested = matched[0].tested;
      return {
        engine,
        pages_affected: count.pages,
        pages_affected_basis: count.basis,
        // Missing or inconsistent denominator cannot support a fraction.
        tested_pages: tested != null && tested >= count.pages ? tested : null,
      };
    });
    const examples = [...new Set(rules.flatMap((rule) => [...rule.urls]))].slice(0, 3);
    incomplete.push(entry.sc);
    scMap.set(entry.sc, {
      ...entry, adherence: 'not-evaluated',
      pagesAffected: result.pages, pagesAffectedBasis: result.basis,
      engines, engineEvidence, examples, automatedNoFailure: rules.length === 0,
    });
  }
  return { scMap, pagesScanned, axePages, alfaPages, incomplete };
}

/** Shared plain-text evidence explanation for all evaluation exports. */
export function criterionEvidenceNote(entry) {
  if (!entry.pagesAffected) {
    return 'No automated finding was recorded for this criterion. Criterion-level coverage is unknown; absence of a finding is not evidence of support. Manual evaluation required.';
  }
  const qualifier = entry.pagesAffectedBasis === 'lower_bound' ? 'at least ' : '';
  const counts = entry.engineEvidence.map((evidence) => {
    const prefix = evidence.pages_affected_basis === 'lower_bound' ? 'at least ' : '';
    const n = evidence.pages_affected;
    return evidence.tested_pages == null
      ? `${evidence.engine}: ${prefix}${n} affected page(s); engine-tested denominator unavailable.`
      : `${evidence.engine}: ${prefix}${n} of ${evidence.tested_pages} engine-tested page(s) affected.`;
  });
  return `Automated findings recorded on ${qualifier}${entry.pagesAffected} distinct page(s). ${counts.join(' ')} Automated findings require verification; engine-tested pages are not criterion-level coverage or a conformance determination.`;
}

/** YAML serialization — minimal hand-rolled YAML to avoid a dependency. */
function yamlStr(s) {
  if (!s) return '""';
  // Multi-line: use literal block scalar
  if (s.includes('\n')) return `|-\n${s.split('\n').map((l) => `    ${l}`).join('\n')}`;
  // Single-line: quote if needed
  if (/[:#\[\]{}&*!|>'"%@`]/.test(s) || /^\s|\s$/.test(s)) {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return s;
}

/**
 * Generate a valid OpenACR 0.1.0 YAML string from the ACR data.
 */
export function buildAcrYaml(target, summary, week, acrData) {
  const { scMap, pagesScanned, axePages, alfaPages } = acrData;
  const reportDate = summary.generatedAt ? String(summary.generatedAt).slice(0, 10) : new Date().toISOString().slice(0, 10);
  const weekLabel = week ?? summary.week;

  const incomplete = acrData.incomplete ?? [];
  const header = `title: ${yamlStr(`${target.domain}: draft automated accessibility evidence (not a conformance report)`)}
author:
  name: "VITAL Core automated scan (unreviewed draft — no accountable author assigned)"
  email: "vital-core@users.noreply.github.com"
product:
  name: ${yamlStr(target.domain)}
  version: ${yamlStr(weekLabel)}
  description: ${yamlStr(`DRAFT automated evidence for public web pages at ${target.domain}, week ${weekLabel}. Generated by vital-scans using axe-core and Siteimprove Alfa; no manual assistive-technology evaluation was performed.`)}
report_date: "${reportDate}"
last_modified_date: "${reportDate}"
version: 1
catalog: 2.5-edition-wcag-2.2-en
notes: ${yamlStr(
  `INCOMPLETE DRAFT — A/AA criteria without a manual outcome: ${incomplete.join(', ') || 'none'}. ` +
  `This is automated evidence only, not an Accessibility Conformance Report and not a conformance claim. ` +
  `It covers ${pagesScanned ?? "not recorded"} scanned pages; axe-core ran on ${axePages ?? "not recorded"} pages and Siteimprove Alfa on ${alfaPages ?? "not recorded"} pages. ` +
  `No accountable author or reviewer has signed this document. Manual AT testing, keyboard testing and user research have not been performed. ` +
  `A criterion marked not-evaluated may still have no automated failure; absence of a detected failure is not evidence of support.`
)}
evaluation_methods_used: ${yamlStr(
  `Automated weekly sample only: axe-core ${summary.axe?.version ?? ''} and Siteimprove Alfa in headless Chromium (Playwright), mapped to WCAG 2.2 success criteria. ` +
  `This is not a WCAG-EM evaluation and no manual AT testing was conducted. Add manual findings directly to this YAML file before relying on it.`
)}
legal_disclaimer: "DRAFT — automated evidence only; not a conformance claim. Manual testing is incomplete. A qualified human must review, complete and sign this document before publication."
license: CC-BY-4.0
feedback: ${repoUrl()}/issues
repository: ${repoUrl()}
`;

  // Separate A and AA criteria
  const levelA  = WCAG_CATALOG.filter((e) => e.level === 'A');
  const levelAA = WCAG_CATALOG.filter((e) => e.level === 'AA');

  const renderCriteria = (entries) =>
    entries.map((e) => {
      const d = scMap.get(e.sc);
      if (!d) return '';
      let notes = criterionEvidenceNote(d);
      if (d.examples.length > 0) notes += ` Example: ${d.examples[0]}`;
      return `      - num: "${e.sc}"
        components:
          - name: web
            adherence:
              level: ${d.adherence}
              notes: ${yamlStr(notes)}
          - name: electronic-docs
            adherence:
              level: not-evaluated
          - name: software
            adherence:
              level: not-evaluated
          - name: authoring-tool
            adherence:
              level: not-evaluated`;
    }).filter(Boolean).join('\n');

  return `${header}
chapters:
  success_criteria_level_a:
    notes: ${yamlStr(`Level A criteria. Automated coverage is partial. "not-evaluated" means no manual conformance outcome exists; it is not a pass.`)}
    criteria:
${renderCriteria(levelA)}
  success_criteria_level_aa:
    notes: ${yamlStr(`Level AA criteria. Same caveats as Level A.`)}
    criteria:
${renderCriteria(levelAA)}
  success_criteria_level_aaa:
    disabled: true
    notes: "AAA criteria not included in automated scan scope."
  functional_performance_criteria:
    disabled: true
    notes: "FPC not in scope for this automated web scan."
`;
}

function escHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function scUnderstandingSlug(name) {
  return name.toLowerCase().replace(/[(),.]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

const ADHERENCE_LABEL = {
  'does-not-support':   'Does Not Support',
  'partially-supports': 'Partially Supports',
  'supports':           'Supports',
  'not-evaluated':      'Not Evaluated',
};

/**
 * Generate a self-contained HTML Accessibility Conformance Report.
 * No external CSS, JS, or design system required.
 */
export function renderAcrHtml(target, summary, week, acrData) {
  const { scMap, pagesScanned, axePages, alfaPages, incomplete = [] } = acrData;
  const reportDate = summary.generatedAt ? String(summary.generatedAt).slice(0, 10) : new Date().toISOString().slice(0, 10);
  const weekLabel = week ?? summary.week;
  const domain = escHtml(target.domain);
  const renderRow = (e) => {
    const d = scMap.get(e.sc);
    if (!d) return '';
    const slug = scUnderstandingSlug(e.name);
    const scLink = `https://www.w3.org/WAI/WCAG22/Understanding/${slug}/`;
    const label = ADHERENCE_LABEL[d.adherence] ?? d.adherence;
    let notes = escHtml(criterionEvidenceNote(d));
    if (d.examples.length > 0) notes += ` Example: <a href="${escHtml(d.examples[0])}">${escHtml(d.examples[0])}</a>`;
    return `    <tr>
      <td class="sc-num"><a href="${escHtml(scLink)}">${escHtml(e.sc)}</a> ${escHtml(e.name)}</td>
      <td><span class="adherence ${escHtml(d.adherence)}">${escHtml(label)}</span></td>
      <td>${notes}</td>
    </tr>`;
  };

  const renderTable = (entries, heading) => {
    const rows = entries.map(renderRow).filter(Boolean).join('\n');
    return `<h2>${heading}</h2>
<table>
  <thead><tr><th>Criteria</th><th>Conformance Level</th><th>Remarks and Explanations</th></tr></thead>
  <tbody>
${rows}
  </tbody>
</table>`;
  };

  const levelA  = WCAG_CATALOG.filter((e) => e.level === 'A');
  const levelAA = WCAG_CATALOG.filter((e) => e.level === 'AA');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" href="${FAVICON_DATA_URI}" type="image/svg+xml">
  <title>${domain}: DRAFT automated accessibility evidence — ${escHtml(weekLabel)}</title>
  <style>
    body{font-family:system-ui,sans-serif;margin:2rem auto;max-width:1200px;color:#1b1b1b}
    h1{color:#005ea2}
    h2{border-bottom:2px solid #005ea2;padding-bottom:.25rem;margin-top:2rem}
    p.note{background:#f0f4f9;border-left:4px solid #005ea2;padding:.75rem 1rem}
    table{width:100%;border-collapse:collapse;margin-bottom:2rem}
    thead th{background:#005ea2;color:#fff;padding:.5rem;text-align:left}
    td{padding:.5rem;border:1px solid #ddd;vertical-align:top}
    tr:nth-child(even) td{background:#f6f8fb}
    .sc-num{white-space:nowrap}
    .adherence{font-weight:700}
    .does-not-support{color:#b50909}
    .partially-supports{color:#8a5c00}
    .supports{color:#1a7a3e}
    .not-evaluated{color:#555}
    .footer{font-size:.85em;color:#555;margin-top:3rem;border-top:1px solid #ddd;padding-top:1rem}
    .draft-banner{background:#fff3cd;border:2px solid #8a5c00;padding:1rem;margin:1rem 0}
    .draft-banner strong{display:block;font-size:1.15rem}
    a{color:#005ea2}
  </style>
</head>
<body>
<h1>${domain}: DRAFT automated accessibility evidence</h1>
<div class="draft-banner" role="note">
<strong>DRAFT — not an Accessibility Conformance Report.</strong>
Automated evidence only. No manual assistive-technology testing, keyboard testing or user research was performed. Do not use this document to claim conformance or award a contract.
</div>
<p>Week: <strong>${escHtml(weekLabel)}</strong> &nbsp;&middot;&nbsp; Report date: <strong>${escHtml(reportDate)}</strong></p>
<p>${escHtml(String(pagesScanned ?? "not recorded"))} pages scanned; axe-core ran on ${escHtml(String(axePages ?? "not recorded"))} pages, Siteimprove Alfa on ${escHtml(String(alfaPages ?? "not recorded"))} pages.</p>
<p class="note"><strong>INCOMPLETE DRAFT.</strong> ${escHtml(String(incomplete.length))} Level A/AA criteria have no manual conformance outcome and are marked <strong>Not Evaluated</strong>: ${escHtml(incomplete.join(', ') || 'none')}. Every conformance outcome requires human evaluation, including criteria with automated findings. Absence of a detected finding is not evidence of support. Complete a WCAG-EM or equivalent manual evaluation before publishing an ACR.</p>

${renderTable(levelA,  'Level A Success Criteria')}

${renderTable(levelAA, 'Level AA Success Criteria')}

<div class="footer">
  <p>Generated by <a href="${repoUrl()}">vital-core</a> using axe-core and Siteimprove Alfa.
  Catalog: WCAG 2.2 A+AA (2.5-edition-wcag-2.2-en).
  <a href="acr.yaml">Download acr.yaml</a>. This file is a draft automated baseline, not a signed ACR.</p>
</div>
</body>
</html>`;
}

/**
 * Write acr.yaml and acr.html to the report directory, then zip them.
 * Returns { path, acrData } where path is 'acr.zip' if zip succeeded, else 'acr.yaml'.
 */
export function writeAcrYaml(repDir, target, summary, week) {
  const acrData = buildAcrData(summary);

  const yaml = buildAcrYaml(target, summary, week, acrData);
  fs.writeFileSync(path.join(repDir, 'acr.yaml'), yaml, 'utf8');

  const html = renderAcrHtml(target, summary, week, acrData);
  fs.writeFileSync(path.join(repDir, 'acr.html'), html, 'utf8');

  let outputPath = 'acr.yaml';
  try {
    execFileSync('zip', ['-j', 'acr.zip', 'acr.yaml', 'acr.html'], { cwd: repDir, stdio: 'ignore' });
    outputPath = 'acr.zip';
  } catch {
    // zip not available — yaml and html still written individually
  }

  return { path: outputPath, acrData };
}
