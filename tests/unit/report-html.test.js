import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repoBlobBase } from '../../src/lib/repo-links.js';
import vm from 'node:vm';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setInteractiveCharts, renderAccessibilityPage, renderExplorerPage, renderDomainReport, renderStandardsPage, renderSecurityPage, renderHistoryPage, renderLighthousePage, renderReadabilityPage, renderTechFindingsPage, renderPdfsPage, renderIndex, statTile, redirectStub, PAGE_REDIRECTS, writeAsset } from '../../src/report-html.js';
import { buildCooccurrence } from '../../src/lib/tech-findings.js';

test('related-links: a domain page links the JSON API, API.md, and MCP.md in <head>', () => {
  const target = { key: 'd', domain: 'd' };
  const summary = {
    week: '2026-W24',
    standards: { pagesChecked: 10, checks: [{ id: 'title', label: 'Has a title', rate: 100, pass: 10, total: 10 }], social: [] },
  };
  const html = renderStandardsPage(target, summary);
  assert.match(html, /rel="icon" href="[^"]*favicon\.svg" type="image\/svg\+xml"/, 'pages advertise the SVG favicon');
  assert.match(html, /rel="icon" href="[^"]*favicon\.png" type="image\/png" sizes="64x64"/, 'pages provide a PNG fallback');
  assert.match(html, /class="brand-mark" src="[^"]*favicon\.svg" alt="" width="28" height="28"/, 'the header carries the brand mark with empty alt text');
  assert.match(
    html,
    /<link rel="alternate" type="application\/json" href="\.\.\/\.\.\/\.\.\/api\/v1\/d\/2026-W24\/findings\.json" title="This page's findings as JSON">/,
  );
  assert.ok(html.includes(`<link rel="help" href="${repoBlobBase()}/API.md"`));
  assert.ok(html.includes(`<link rel="help" href="${repoBlobBase()}/MCP.md"`));
});

test('related-links: help links appear on every domain sub-page (Standards, Security, Accessibility)', () => {
  const target = { key: 'd', domain: 'd' };
  const summary = {
    week: '2026-W24',
    standards: { pagesChecked: 10, checks: [{ id: 'title', label: 'Has a title', rate: 100, pass: 10, total: 10 }], social: [] },
    security: { passed: 1, total: 1, checks: [{ id: 'https', label: 'Serves HTTPS', pass: true }] },
  };
  for (const html of [renderStandardsPage(target, summary), renderSecurityPage(target, summary)]) {
    assert.ok(html.includes(`rel="help" href="${repoBlobBase()}/API.md"`));
    assert.ok(html.includes(`rel="help" href="${repoBlobBase()}/MCP.md"`));
  }
});

test('related-links: the fleet index has no domain-specific JSON alternate (no single domain+week)', () => {
  const html = renderIndex([]);
  assert.doesNotMatch(html, /\/api\/v1\/[^"\s]+\/\d{4}-W\d{2}\/findings\.json/);
  assert.match(html, /rel="alternate" type="application\/json" href="api\/catalog\.json"/);
  assert.doesNotMatch(html, /href="\.well-known\//, 'never links a dot-folder path GitHub Pages does not serve');
  // The help links (API.md/MCP.md) are unconditional, unlike the JSON alternate.
  assert.ok(html.includes(`rel="help" href="${repoBlobBase()}/API.md"`));
  assert.ok(html.includes(`rel="help" href="${repoBlobBase()}/MCP.md"`));
  assert.match(html, /We scan thousands of pages per site over each week, with pauses so we do not overload the site\./);
});

test('webmcp bridge: reaches every domain sub-page via layout(), not just Accessibility/index', () => {
  // Standards was one of 11 sub-pages that had no bridge before it moved into
  // layout() — a real regression test, not just re-testing webmcpBridgeScript
  // itself (already covered unit-by-unit in webmcp-bridge.test.js).
  const target = { key: 'd', domain: 'd', webmcpEnabled: true };
  const summary = {
    week: '2026-W24',
    standards: { pagesChecked: 10, checks: [{ id: 'title', label: 'Has a title', rate: 100, pass: 10, total: 10 }], social: [] },
  };
  const html = renderStandardsPage(target, summary);
  assert.match(html, /modelContext\.registerTool/);
  assert.match(html, /vital_get_project_context/);
});

test('webmcp bridge: absent when the domain has not opted in, even via layout()', () => {
  const target = { key: 'd', domain: 'd', webmcpEnabled: false };
  const summary = {
    week: '2026-W24',
    standards: { pagesChecked: 10, checks: [{ id: 'title', label: 'Has a title', rate: 100, pass: 10, total: 10 }], social: [] },
  };
  const html = renderStandardsPage(target, summary);
  assert.doesNotMatch(html, /registerTool/);
});

test('unlisted: every page of an unlisted site asks search engines not to index it', () => {
  const summary = {
    week: '2026-W24',
    standards: { pagesChecked: 10, checks: [{ id: 'title', label: 'Has a title', rate: 100, pass: 10, total: 10 }], social: [] },
    security: { passed: 1, total: 1, checks: [{ id: 'https', label: 'Serves HTTPS', pass: true }] },
  };
  const noindex = /<meta name="robots" content="noindex">/;
  const quiet = { key: 'd', domain: 'd', unlisted: true };
  for (const html of [renderStandardsPage(quiet, summary), renderSecurityPage(quiet, summary)]) assert.match(html, noindex);
  assert.doesNotMatch(renderStandardsPage({ key: 'd', domain: 'd', unlisted: false }, summary), noindex);
  assert.doesNotMatch(renderIndex([]), noindex);
});

test('webmcp bridge: absent from the fleet index (no single target to scope tools to)', () => {
  const html = renderIndex([]);
  assert.doesNotMatch(html, /registerTool/);
});

// Regression: the fleet-wide "Median axe violations per page, all domains"
// overlay chart was the one remaining hand-rolled SVG chart with no
// data-parachart manifest — every other trend chart had already been
// converted to mount an accessible <para-chart> (distinct color per series,
// interactive legend) via the same ParaCharts loader. Dash patterns alone
// don't distinguish many overlapping domains.
test('charts ship as static SVG + table only, with no ParaCharts manifest or loader, unless interactive_charts is on', () => {
  const wk = (week, medianViolations) => ({
    week, pagesScanned: 5, pagesAudited: 5,
    axe: { medianViolations, pagesWithViolations: 1, pagesScanned: 5 },
    alfa: { medianFailures: 0, pagesWithFailures: 0, pagesScanned: 5 },
  });
  const dashboard = [
    { target: { domain: 'alpha.gov', key: 'alpha.gov' }, series: [wk('2026-W24', 8), wk('2026-W25', 5)], diffs: {}, bugs: [], windowSummary: wk('2026-W25', 5) },
    { target: { domain: 'beta.gov', key: 'beta.gov' }, series: [wk('2026-W24', 3), wk('2026-W25', 2)], diffs: {}, bugs: [], windowSummary: wk('2026-W25', 2) },
  ];
  setInteractiveCharts(false);
  const html = renderIndex(dashboard);
  assert.match(html, /<figure class="chart">/, 'the chart is still drawn');
  assert.doesNotMatch(html, /data-parachart=/);
  assert.doesNotMatch(html, /paracharts\.js/, 'no loader, so the 2.8 MB runtime is never requested');
});

test('cross-domain axe chart emits a per-domain ParaCharts manifest, not just dash patterns', () => {
  setInteractiveCharts(true);
  try {
  const wk = (week, medianViolations) => ({
    week, pagesScanned: 5, pagesAudited: 5,
    axe: { medianViolations, pagesWithViolations: 1, pagesScanned: 5 },
    alfa: { medianFailures: 0, pagesWithFailures: 0, pagesScanned: 5 },
  });
  const dashboard = [
    {
      target: { domain: 'alpha.gov', key: 'alpha.gov' },
      series: [wk('2026-W24', 8), wk('2026-W25', 5)],
      diffs: {}, bugs: [], windowSummary: wk('2026-W25', 5),
    },
    {
      target: { domain: 'beta.gov', key: 'beta.gov' },
      series: [wk('2026-W24', 3), wk('2026-W25', 2)],
      diffs: {}, bugs: [], windowSummary: wk('2026-W25', 2),
    },
  ];
  const html = renderIndex(dashboard);

  const start = html.indexOf('Median axe violations per page, all domains');
  assert.ok(start > -1, 'fleet overlay chart caption present');
  const figStart = html.lastIndexOf('<figure', start);
  assert.ok(figStart > -1, 'chart is wrapped in a <figure>');

  const figTag = html.slice(figStart, html.indexOf('>', figStart) + 1);
  assert.match(figTag, /data-parachart="/, 'figure carries a ParaCharts manifest, mountable as an accessible <para-chart>');

  const manifestMatch = figTag.match(/data-parachart="([^"]*)"/);
  const manifest = JSON.parse(manifestMatch[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  const seriesKeys = manifest.datasets[0].series.map((s) => s.key);
  assert.deepEqual(seriesKeys.sort(), ['alpha.gov', 'beta.gov'], 'one manifest series per domain, so the runtime can color/legend each independently');

  // The SVG fallback must still carry chart-fallback so the loader hides it
  // once <para-chart> mounts (matching every other converted chart).
  const svgStart = html.indexOf('<svg', figStart);
  const svgTag = html.slice(svgStart, html.indexOf('>', svgStart) + 1);
  assert.match(svgTag, /class="linechart chart-fallback"/);
  } finally {
    setInteractiveCharts(false);
  }
});

test('related-links: a visible footer sentence links the JSON API and MCP server on a domain page', () => {
  const target = { key: 'd', domain: 'd' };
  const summary = {
    week: '2026-W24',
    standards: { pagesChecked: 10, checks: [{ id: 'title', label: 'Has a title', rate: 100, pass: 10, total: 10 }], social: [] },
  };
  const html = renderStandardsPage(target, summary);
  assert.match(html, /Machine-readable data for this page is available through the/);
  assert.match(html, /<a href="\.\.\/\.\.\/\.\.\/api\/v1\/d\/2026-W24\/findings\.json">Vital Core JSON API<\/a>/);
  assert.ok(html.includes(`<a href="${repoBlobBase()}/MCP.md">Vital MCP server</a>`));
});

test('related-links: the fleet index footer says "this site" and links the API index, not a per-domain file', () => {
  const html = renderIndex([]);
  assert.match(html, /Machine-readable data for this site is available through the/);
  assert.match(html, /<a href="api\/v1\/index\.json">Vital Core JSON API<\/a>/);
  assert.ok(html.includes(`<a href="${repoBlobBase()}/MCP.md">Vital MCP server</a>`));
});

test('renderDomainReport links to History & Trends instead of embedding trend charts', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const series = [
    {
      week: '2026-W24',
      pagesScanned: 10,
      pagesAudited: 10,
      generatedAt: '2026-06-08T00:00:00.000Z',
      axe: {
        medianViolations: 4,
        pagesScanned: 10,
        pagesWithViolations: 8,
        rules: {
          'color-contrast': { impact: 'serious', pages: 4 },
          'image-alt': { impact: 'critical', pages: 2 },
          'label': { impact: 'moderate', pages: 3 },
          'link-name': { impact: 'minor', pages: 1 },
        },
      },
      alfa: { medianFailures: 12, pagesScanned: 4, pagesWithFailures: 3 },
      sustainability: { medianBytes: 204800, medianRequests: 12 },
      plainLanguage: { medianReadingEase: 63 },
      lighthouse: {
        medianPerformance: 71,
        medianAccessibility: 76,
        medianBestPractices: 68,
        medianSeo: 74,
        metrics: {
          firstContentfulPaintMs: 1300,
          largestContentfulPaintMs: 2450,
          speedIndexMs: 3100,
          totalBlockingTimeMs: 160,
          cumulativeLayoutShift: 0.14,
        },
      },
      coverage: { axe: 10, alfa: 4, 'plain-language': 3, sustainability: 4, lighthouse: 2 },
    },
    {
      week: '2026-W25',
      pagesScanned: 11,
      pagesAudited: 11,
      generatedAt: '2026-06-15T00:00:00.000Z',
      axe: {
        medianViolations: 3,
        pagesScanned: 11,
        pagesWithViolations: 7,
        rules: {
          'color-contrast': { impact: 'serious', pages: 3 },
          'image-alt': { impact: 'critical', pages: 2 },
          'label': { impact: 'moderate', pages: 2 },
          'link-name': { impact: 'minor', pages: 1 },
        },
      },
      alfa: { medianFailures: 10, pagesScanned: 4, pagesWithFailures: 2 },
      sustainability: { medianBytes: 189440, medianRequests: 10 },
      plainLanguage: { medianReadingEase: 65 },
      lighthouse: {
        medianPerformance: 76,
        medianAccessibility: 79,
        medianBestPractices: 73,
        medianSeo: 78,
        metrics: {
          firstContentfulPaintMs: 1180,
          largestContentfulPaintMs: 2210,
          speedIndexMs: 2800,
          totalBlockingTimeMs: 120,
          cumulativeLayoutShift: 0.11,
        },
      },
      coverage: { axe: 11, alfa: 4, 'plain-language': 4, sustainability: 4, lighthouse: 2 },
    },
  ];

  const html = renderDomainReport(
    target,
    series[1],
    series[0],
    null,
    series,
    [],
    { byRule: {}, bugsAll: null },
    null
  );
  assert.match(html, /The typical axe-tested page has \d+ axe violation\(s\)\./, 'score card states the typical page count');
  assert.doesNotMatch(html, /Biggest lever/, 'no second, untiered "biggest" pick competing with Biggest available win');

  // WP2: the multi-week trend charts moved to the History & Trends page; the
  // overview links there rather than embedding them.
  assert.match(html, /History &amp; Trends →/);
  assert.match(html, /href="history\.html"/);
  assert.match(html, /How much was tested/, 'coverage summary is visible on the domain report');
  assert.match(html, /Coverage is not the same as conformance/, 'coverage does not imply conformance');
  assert.doesNotMatch(html, /Pages affected by axe severity over 2 weeks/);
  assert.doesNotMatch(html, /Lighthouse category scores over 2 weeks/);
  assert.doesNotMatch(html, /Score trends/);
  assert.doesNotMatch(html, /Accessibility score \(0-100\)/);
  assert.doesNotMatch(html, /Google Lighthouse score \(median\)/);
  assert.doesNotMatch(html, /Largest Contentful Paint \(median\)/);
  assert.doesNotMatch(html, /Median page weight \(KB\)/);
});

// Issue #177 (reopened scope): visitors look for the Lighthouse trend on the
// Lighthouse page itself (fast.html), not buried on the separate History &
// Trends page. renderLighthousePage should embed the same multi-category
// chart history.html already builds, when given multi-week series.
test('renderLighthousePage embeds the Lighthouse category trend chart when multi-week series is available', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const lh = {
    medianPerformance: 76, medianAccessibility: 79, medianBestPractices: 73, medianSeo: 78,
    metrics: { firstContentfulPaintMs: 1180, largestContentfulPaintMs: 2210, speedIndexMs: 2800, totalBlockingTimeMs: 120, cumulativeLayoutShift: 0.11 },
    pageDetail: [{
      url: 'https://www.example.gov/a',
      scores: { performance: 76, accessibility: 79, bestPractices: 73, seo: 78, agentic: null },
      metrics: { firstContentfulPaintMs: 1180, largestContentfulPaintMs: 2210, speedIndexMs: 2800, totalBlockingTimeMs: 120, cumulativeLayoutShift: 0.11 },
    }],
    recommendations: [{
      id: 'render-blocking-resources', category: 'performance', title: 'Eliminate render-blocking resources',
      pages: 3, savingsBytes: 90000, savingsMs: 3000,
      savingsBytesMedian: 30000, savingsBytesP75: 45000, savingsMsMedian: 1000, savingsMsP75: 1500,
    }],
  };
  const summary = { week: '2026-W25', lighthouse: lh };
  const series = [
    { week: '2026-W24', lighthouse: { medianPerformance: 71, medianAccessibility: 76, medianBestPractices: 68, medianSeo: 74 } },
    { week: '2026-W25', lighthouse: lh },
  ];

  setInteractiveCharts(true);
  const withHistory = renderLighthousePage(target, summary, null, null, series);
  setInteractiveCharts(false);
  assert.match(withHistory, /Lighthouse category scores over 2 weeks/, 'trend chart embedded with 2+ weeks of series data');
  assert.match(withHistory, /History &amp; Trends →/, 'still links to the full History \\& Trends page');
  assert.match(withHistory, /data-parachart="/, 'chart carries a ParaCharts manifest, same as every other trend chart');
  assert.match(withHistory, /Median per page/, 'shows a per-page median saving');
  assert.match(withHistory, /75th percentile/, 'shows a per-page 75th percentile');
  assert.match(withHistory, /Total transfer \(sampled pages\)/, 'labels the sample total as a total, not a visitor saving');

  // Single-week (or omitted) series: no trend section, no crash, no dangling heading.
  const singleWeek = renderLighthousePage(target, summary, null, null, [series[1]]);
  assert.doesNotMatch(singleWeek, /Lighthouse category scores over/, 'no trend chart with fewer than 2 weeks');

  const omitted = renderLighthousePage(target, summary, null, null);
  assert.doesNotMatch(omitted, /Lighthouse category scores over/, 'no trend chart when series is omitted entirely (back-compat default)');
});

test('renderDomainReport surfaces the viewer exclusion control under the inventory line (issue #209)', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const mkWeek = (week) => ({
    week, pagesScanned: 11, pagesAudited: 11, generatedAt: '2026-06-15T00:00:00.000Z',
    axe: { medianViolations: 3, pagesScanned: 11, pagesWithViolations: 7, rules: { 'image-alt': { impact: 'critical', pages: 2 } } },
    alfa: { medianFailures: 10, pagesScanned: 4, pagesWithFailures: 2 },
    sustainability: { medianBytes: 189440, medianRequests: 10 },
    plainLanguage: { medianReadingEase: 65 },
    lighthouse: { medianPerformance: 76, medianAccessibility: 79, medianBestPractices: 73, medianSeo: 78, metrics: {} },
    coverage: { axe: 11 },
  });
  const series = [mkWeek('2026-W24'), mkWeek('2026-W25')];
  const invSummary = { totalKnownPages: 100, pagesWithKnownIssues: 40, scannedThisWeek: 10 };
  const html = renderDomainReport(target, series[1], series[0], null, series, [], { byRule: {}, bugsAll: null }, invSummary);

  // The control renders on the landing page, keyed to the same per-domain store.
  assert.match(html, /<details class="exclude-box" id="exclude-box" hidden data-domain-key="www\.example\.gov">/);
  assert.match(html, /id="exclude-input"/);
  assert.match(html, /vital-exclude:/, 'shared client filter script present');

  // …positioned directly under the "unique pages scanned" inventory line.
  const invIdx = html.indexOf('unique pages have been scanned');
  const boxIdx = html.indexOf('id="exclude-box"');
  assert.ok(invIdx !== -1 && boxIdx !== -1 && boxIdx > invIdx, 'exclusion box comes after the inventory line');

  // C-02: a score-scope note exists (hidden; the script reveals it when a filter is active),
  // and the headline score is never recomputed server-side.
  assert.match(html, /id="score-scope-note" hidden/);
  assert.match(html, /the score still reflects all axe-tested pages in the sample/);
});

test('renderDomainReport Layer-1: three deltas, biggest-win callout, demoted detail', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const summary = {
    week: '2026-W24', pagesScanned: 10, pagesAudited: 10,
    generatedAt: '2026-06-08T00:00:00.000Z',
    axe: { medianViolations: 4, pagesScanned: 10, pagesWithViolations: 8, rules: {} },
    alfa: { medianFailures: 1, pagesScanned: 10, pagesWithFailures: 3, rules: {} },
    coverage: { axe: 10, alfa: 10 },
  };
  const bugs = [
    {
      instance_id: 'VS-abc12345', pattern_id: 'VS-pat1', tool: 'axe-core', rule_id: 'image-alt',
      summary: 'Images must have alternative text', severity: 'Critical', wcag_sc: '1.1.1',
      frequency: { pages_affected: 7, total_pages_scanned: 10, instances: 12 },
      remediation_tip: 'Add alt text to every informative image.',
      impact: { groups: [{ group: 'Blind', prevalence: 0.02 }] },
    },
    {
      instance_id: 'VS-def67890', pattern_id: 'VS-pat2', tool: 'axe-core', rule_id: 'label',
      summary: 'Form elements must have labels', severity: 'Serious', wcag_sc: '4.1.2',
      frequency: { pages_affected: 2, total_pages_scanned: 10, instances: 3 },
      impact: { groups: [] },
    },
  ];
  const progress = {
    new: [{ id: 'VS-pat1', severity: 'Critical' }],
    fixed: [{ id: 'VS-x', severity: 'Serious' }, { id: 'VS-y', severity: 'Minor' }],
    regressed: [],
    deltaSeries: [
      { week: '2026-W23', new: 0, fixed: 1, regressed: 0 },
      { week: '2026-W24', new: 1, fixed: 2, regressed: 0 },
    ],
  };

  const html = renderDomainReport(target, summary, null, null, [summary], bugs,
    { byRule: {}, bugsAll: null }, null, progress);

  // Three delta tiles with their counts (a momentum sparkline follows each).
  assert.match(html, /New this week<\/dt><dd>1[ <]/);
  assert.match(html, /Fixed this week<\/dt><dd>2[ <]/);
  assert.match(html, /Regressed this week<\/dt><dd>0[ <]/);
  // Momentum sparklines on the tiles (deltaSeries has >=2 points).
  assert.match(html, /Fixed this week<\/dt><dd>2 <svg class="spark"/);
  // Tone: fixed is a positive (better) tile when >0; regressed has no worse tone at 0.
  assert.match(html, /<div class="stat-better"><dt>Fixed this week/);
  assert.doesNotMatch(html, /stat-worse"><dt>Regressed/);

  // Biggest-win callout links to the top-ranked finding's canonical location.
  assert.match(html, /class="callout callout-win"/);
  assert.match(html, /Biggest available win/);
  assert.match(html, /0–100; higher is better/);
  assert.match(html, /<a href="accessible\.html#VS-abc12345"><strong>Images must have alternative text<\/strong><\/a>/);
  // The callout headlines the highest-priority finding (Critical, 7 pages), not the Serious one.
  const callout = html.match(/<aside class="callout callout-win"[\s\S]*?<\/aside>/)[0];
  assert.doesNotMatch(callout, /Form elements must have labels/);

  // Supporting detail is demoted into a collapsed drill-down (still in the DOM).
  assert.match(html, /<details class="drilldown">/);
  assert.match(html, /id="h-summary"/);
  assert.match(html, /This week at a glance/);
});

test('renderDomainReport: Fix these first lists required findings by tier; AAA and best practice are separate', () => {
  const target = {
    key: 'www.example.gov', domain: 'www.example.gov',
    findingPolicy: { conformance: { version: '2.2', level: 'AA', legal_baseline: { name: 'Section 508', version: '2.0', level: 'AA' } } },
  };
  const summary = {
    week: '2026-W43', pagesScanned: 50, pagesAudited: 50,
    generatedAt: '2026-10-25T00:00:00.000Z',
    axe: { medianViolations: 4, pagesScanned: 50, pagesWithViolations: 50, rules: {} },
    alfa: { medianFailures: 3, pagesScanned: 50, pagesWithFailures: 27, rules: {} },
    coverage: { axe: 50, alfa: 50 },
  };
  const finding = (id, summaryText, severity, pages, extra) => ({
    instance_id: id, pattern_id: `${id}-p`, summary: summaryText, severity,
    frequency: { pages_affected: pages, total_pages_scanned: 50, instances: pages },
    impact: { groups: [] }, ...extra,
  });
  const bugs = [
    // Most pages, but a best practice: must not lead the required list.
    finding('VS-region', 'All page content should be contained by landmarks (best practice, not a WCAG requirement)', 'Serious', 50,
      { rule_id: 'region', wcag_sc: null, wcag_category: 'Best Practice', obligation: 'advisory', conformance_tier: 'advisory' }),
    finding('VS-r66', 'Text has enhanced contrast (WCAG 1.4.6)', 'Serious', 27,
      { rule_id: 'sia-r66', wcag_sc: '1.4.6', wcag_level: 'AAA', wcag_version: '2.0', wcag_category: 'WCAG 2.x AAA', obligation: 'aspirational', conformance_tier: 'aspirational' }),
    // More pages than the legal finding, but WCAG 2.2: ranked after it.
    finding('VS-r113', 'Target size is at least 24×24 CSS pixels or has spacing (Minimum) (WCAG 2.5.8)', 'Moderate', 9,
      { rule_id: 'sia-r113', wcag_sc: '2.5.8', wcag_level: 'AA', wcag_version: '2.2', wcag_category: 'WCAG 2.2 AA', obligation: 'required', conformance_tier: 'target' }),
    finding('VS-list', 'Lists must only contain li elements (WCAG 1.3.1)', 'Serious', 2,
      { rule_id: 'list', wcag_sc: '1.3.1', wcag_level: 'A', wcag_version: '2.0', wcag_category: 'WCAG 2.0 A', obligation: 'required', conformance_tier: 'legal' }),
  ];

  const html = renderDomainReport(target, summary, null, null, [summary], bugs, { byRule: {}, bugsAll: null }, null);
  const section = html.match(/<section aria-labelledby="h-fixfirst">[\s\S]*?<\/section>\n<\/section>/)[0];
  const [requiredPart, beyondPart] = section.split('id="h-beyond"');

  assert.match(section, /legally required first \(Section 508: WCAG 2\.0 AA\), then the rest of the WCAG 2\.2 AA target/);
  assert.match(requiredPart, /Top 2 required issues/);
  assert.ok(requiredPart.indexOf('VS-list') < requiredPart.indexOf('VS-r113'), 'legally required outranks target even on fewer pages');
  assert.match(requiredPart, /<span class="sev-badge">Legally required<\/span> <span class="bug-meta">WCAG 1\.3\.1 \(2\.0, Level A\)<\/span>/);
  assert.match(requiredPart, /<span class="sev-badge">Target<\/span> <span class="bug-meta">WCAG 2\.5\.8 \(2\.2, Level AA\)<\/span>/);
  assert.doesNotMatch(requiredPart, /VS-region|VS-r66/, 'AAA and best practice never sit in the required list');

  assert.ok(beyondPart, 'a separate Beyond the requirements list is rendered');
  assert.match(beyondPart, /Beyond the requirements/);
  assert.match(beyondPart, /<span class="sev-badge">Aspirational \(AAA\)<\/span>/);
  assert.match(beyondPart, /<span class="sev-badge">Best practice<\/span> <span class="bug-meta">not a WCAG requirement<\/span>/);
  assert.ok(beyondPart.indexOf('VS-r66') < beyondPart.indexOf('VS-region'), 'AAA is listed before best practice');

  const callout = html.match(/<aside class="callout callout-win"[\s\S]*?<\/aside>/)[0];
  assert.match(callout, /Lists must only contain li elements/, 'the biggest win is the top required finding');
  assert.match(callout, /Legally required/);
});

test('renderDomainReport: Fix these first says so when nothing required was found', () => {
  const target = { key: 'd', domain: 'd', findingPolicy: { conformance: { version: '2.2', level: 'AA' } } };
  const summary = {
    week: '2026-W43', pagesScanned: 5, pagesAudited: 5, generatedAt: '2026-10-25T00:00:00.000Z',
    axe: { medianViolations: 1, pagesScanned: 5, pagesWithViolations: 5, rules: {} },
    alfa: { medianFailures: 0, pagesScanned: 5, pagesWithFailures: 0, rules: {} },
    coverage: { axe: 5, alfa: 5 },
  };
  const bugs = [{
    instance_id: 'VS-h1', pattern_id: 'VS-h1p', rule_id: 'sia-r61', summary: 'Page starts with a level 1 heading (best practice, not a WCAG requirement)',
    severity: 'Moderate', wcag_category: 'Best Practice', obligation: 'advisory', conformance_tier: 'advisory',
    frequency: { pages_affected: 5, total_pages_scanned: 5, instances: 5 }, impact: { groups: [] },
  }];
  const html = renderDomainReport(target, summary, null, null, [summary], bugs, { byRule: {}, bugsAll: null }, null);
  assert.match(html, /id="h-fixfirst"/);
  assert.match(html, /No findings against the required WCAG criteria this week/);
  assert.match(html, /Required findings only, against the WCAG 2\.2 AA conformance target/);
  assert.match(html, /id="h-beyond"[\s\S]*VS-h1/);
});

test('renderDomainReport progress panel: burndown, streaks, triage count, fixed list', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const mk = (week, mv) => ({
    week, pagesScanned: 10, pagesAudited: 10, generatedAt: '2026-06-08T00:00:00.000Z',
    axe: { medianViolations: mv, pagesScanned: 10, pagesWithViolations: 8, rules: {} },
    alfa: { medianFailures: 1, pagesScanned: 10, pagesWithFailures: 3, rules: {} },
    coverage: { axe: 10, alfa: 10 },
  });
  const series = [mk('2026-W23', 6), mk('2026-W24', 4)];
  const bugs = [{
    instance_id: 'VS-abc12345', pattern_id: 'VS-p1', tool: 'axe-core', rule_id: 'image-alt',
    summary: 'Images must have alternative text', severity: 'Critical', wcag_sc: '1.1.1',
    frequency: { pages_affected: 7, total_pages_scanned: 10, instances: 12 }, impact: { groups: [] },
  }];
  const progress = {
    new: [],
    fixed: [{ id: 'VS-f1', severity: 'Serious', summary: 'Document must have a title element', lastAffectedPages: ['https://www.example.gov/about'] }],
    regressed: [],
    fixedUnconfirmed: [{ id: 'VS-f2', severity: 'Moderate', summary: 'Link name is not descriptive', lastAffectedPages: [] }],
    burndown: [
      { week: '2026-W23', critical: 2, serious: 1, moderate: 0, minor: 0 },
      { week: '2026-W24', critical: 0, serious: 1, moderate: 0, minor: 0 },
    ],
    streaks: [{ severity: 'critical', weeks: 1 }, { severity: 'moderate', weeks: 2 }, { severity: 'minor', weeks: 2 }],
  };

  const html = renderDomainReport(target, series[1], series[0], null, series, bugs,
    { byRule: {}, bugsAll: null }, null, progress);

  // Progress section with heading.
  assert.match(html, /id="h-progress"/);
  // Streak badge.
  assert.match(html, /class="streak-badge">✓ 1 week\(s\) with no Critical findings/);
  // Client-side triage-completion placeholder carries the page's instance ids + template.
  assert.match(html, /class="triage-progress" hidden data-triage-ids="\[&quot;VS-abc12345&quot;\]"/);
  assert.match(html, /data-tmpl="@done of @total triaged"/);
  assert.match(html, /localStorage\.getItem\('vital-triage:'/);
  // Burndown chart (finding counts) with its own caption, distinct from the pages-affected trend.
  assert.match(html, /Open findings by severity over 2 weeks/);
  // Fixed-this-week list: pattern id + evidence link (issue #222 FR-004).
  assert.match(html, /Document must have a title element/);
  assert.match(html, /<a href="https:\/\/www\.example\.gov\/about"><span class="pattern-id">VS-f1<\/span> Document must have a title element<\/a>/);

  // Coverage-lost findings render in a visibly separate list, never merged into "Fixed this week".
  assert.match(html, /Dropped from this week's sample/);
  assert.match(html, /fixed-list-unconfirmed/);
  assert.match(html, /Link name is not descriptive/);
  // No lastAffectedPages recorded for this one — degrades to plain text, not a dead link.
  assert.doesNotMatch(html, /<a href=""[^>]*>[^<]*Link name is not descriptive/);
  const fixedSection = html.slice(html.indexOf('Fixed this week'), html.indexOf("Dropped from this week's sample"));
  assert.doesNotMatch(fixedSection, /Link name is not descriptive/, 'coverage-lost finding must not appear inside the confirmed-fixed list');
});

test('renderAccessibilityPage shows engine and rule id in bug summaries', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const summary = {
    week: '2026-W25',
    pagesScanned: 4,
    evidenceCoverage: {
      findings_total: 1, findings_with_detailed_evidence: 1, findings_without_detailed_evidence: 0,
      element_evidence: { captured: 1, not_captured: 0, not_applicable: 0, unsupported_dom_boundary: 0, no_stored_examples: 0 },
      usable_locator: { captured: 1, unavailable: 0 },
      semantic_region: { captured: 1, no_containing_landmark: 0, unavailable: 0 },
      widget: { captured: 0, no_widget: 1, unavailable: 0 },
      component: { attributed: 0, unattributed: 1 },
      screenshot: { available: 0, unavailable: 1 },
      reproduction: { eligible: 1, unavailable: 0 },
    },
    axe: { rules: { 'image-alt': { count: 2, pages: 2, help: 'Images must have alt text', helpUrl: 'https://example.gov/axe/image-alt', tags: ['wcag111'], examplePages: ['https://example.gov/a'], affectedPages: [{ url: 'https://example.gov/a', instances: 2 }], instances: [{ url: 'https://example.gov/a', target: 'img', html: '<img>' }], impact: 'serious' } } },
    alfa: { rules: { 'sia-r12': { count: 1, pages: 1, ruleUrl: 'https://example.gov/alfa/sia-r12', examplePages: ['https://example.gov/b'], affectedPages: [{ url: 'https://example.gov/b', instances: 1 }], instances: [{ url: 'https://example.gov/b', target: 'a', html: '<a>' }], impact: 'serious' } } },
    consensus: {
      uniqueIssues: 1, rawAxe: 2, rawAlfa: 1, consensus: 1, axeOnly: 0, alfaOnly: 0,
      byKey: { 'act:23a2a8': { actRuleId: '23a2a8', axeRules: ['image-alt'], alfaRules: ['sia-r2'], pages: 1, engines: 'both' } },
    },
  };
  const bugs = [
    {
      instance_id: 'VS-12345678',
      pattern_id: 'VS-12345678',
      url: 'https://example.gov/a',
      selector: 'img.hero',
      element: { available: true, tag: 'img', role: null, name: null, name_source: 'none', text_anchor: 'Images must have alternative text' },
      xpath: 'img',
      wcag_sc: '1.1.1',
      wcag_name: 'Non-text Content',
      wcag_level: 'A',
      wcag_version: '2.0',
      wcag_category: 'WCAG 2.0 A',
      rule_id: 'image-alt',
      rule_label: 'Images must have alternative text',
      engine_key: 'axe-core',
      tool: 'axe-core 4.11.0',
      rule_url: 'https://example.gov/axe/image-alt',
      severity: 'Critical',
      frequency: { instances: 2, pages_affected: 2, total_pages_scanned: 4 },
      summary: 'Images must have alternative text (WCAG 1.1.1)',
      description: 'Images must have alternative text. Detected by axe-core rule image-alt on 2 of 4 scanned pages (2 instances).',
      examples: [],
      example_pages: ['https://example.gov/a'],
      affected_pages: ['https://example.gov/a'],
      impact: { groups: [], summary: 'Affects vision users.' },
      testing_environment: 'Automated: axe-core 4.11.0, headless Chromium (Playwright). Manual AT verification: Not captured by automated scan — requires manual testing.',
      steps_to_reproduce: ['Open https://example.gov/a.', 'Locate the affected element.', 'Confirm the axe-core finding for rule image-alt against WCAG 1.1.1 Non-text Content.'],
      remediation_tip: null,
      suggested_fix: 'See remediation guidance: https://example.gov/axe/image-alt',
      arrm: { roles: ['Content Authoring', 'Front-End Development'], tasks: [{ id: 'IMG-001', task: 'Informative alternate text is provided.', main_role: 'Author', primary: ['Content Authoring'], starter: true }], source_revision: '70f9d027d7a87ab72058ded2037915a76795e46a' },
      default_visible: true,
      priority_tier: 0,
      cross_engine_correlations: [{
        status: 'related',
        peer_instance_id: 'VS-alfa1234',
        peer_pattern_id: 'VS-alfa-pattern',
        own_act_rules: [{ id: '97a4e1', status: 'Approved' }, { id: 'm6b1q3', status: 'Approved' }],
        peer_act_rules: [{ id: 'e086e5', status: 'Approved' }],
        evidence: { observation_pairs: [{ status: 'confirmed_duplicate' }] },
      }],
    },
  ];

  const html = renderAccessibilityPage(target, summary, bugs, { byRule: {}, bugsAll: null }, { keyPages: [] });

  assert.match(html, /<span class="engine-badge" data-engine="axe-core">axe<\/span>/);
  assert.match(html, /<span class="rule-badge">image-alt<\/span>/);
  assert.match(html, /Images must have alternative text/);
  assert.match(html, /Cross-engine ACT evidence/);
  assert.match(html, /Highlight on site/, 'finding links to a live highlight');
  assert.match(html, /Automated finding — unverified/, 'each finding is labelled unverified');
  assert.match(html, /false-positive-help/, 'false-positive guidance is linked from the report');
  assert.match(html, /#vital-inspect=/, 'the live link carries the finding payload');
  assert.match(html, /id="live-inspect-help"/, 'the bookmarklet install section has a stable anchor');
  assert.match(html, /data-inspect-version="2"/, 'the bookmarklet advertises its version');
  assert.match(html, /Updated November 2026/, 'the install guide tells earlier installers to replace it');
  assert.match(html, /Evidence coverage/, 'the evidence coverage section is rendered');
  assert.match(html, /no containing landmark/, 'missing landmark is separate from unavailable evidence');
  assert.match(html, /class="bookmarklet-link bookmarklet-button" href="javascript:/, 'the VITAL Inspect bookmarklet is offered');
  assert.match(html, /bookmarklet-visual/, 'the bookmarks-bar visual is present');
  assert.match(html, /Which inspection should I use\?/, 'inspection methods are distinguished');
  assert.match(html, /Copy bookmarklet/, 'the manual copy fallback is present');
  assert.match(html, /class="inspect-copy" data-inspect-code="/, 'a URL-free inspection code is offered');
  assert.match(html, /Copy inspection code/, 'the code fallback is labelled');
  assert.match(html, /Copy Playwright MCP prompt/, 'an optional Playwright MCP investigation prompt is offered');
  assert.match(html, /ARRM roles/, 'the finding shows ARRM role responsibilities');
  assert.match(html, /Content Authoring/, 'the mapped ARRM role is visible');
  assert.match(html, /not an ownership assignment/, 'ARRM mapping is not presented as assignment');
  assert.match(html, /More inspection options/, 'secondary inspection controls are collapsed');
  assert.match(html, /Opens the page first\. Then click the VITAL Inspect bookmark/, 'the two-step live highlight is explicit');
  assert.match(html, /Copy selector/, 'the representative selector can be copied');
  assert.match(html, /Copy page URL/, 'the page URL can be copied');
  assert.match(html, /class="bug-meta mcp-only"/, 'the MCP note is marked Chromium-only');
  assert.match(html, /data-mcp-prompt=/, 'the MCP prompt carries the finding locator');
  assert.match(html, /Highlight text on site/, 'a native text-fragment link is offered');
  assert.ok(html.indexOf('#:~:text=') < html.indexOf('class="inspect-open"'), 'the no-install text link is offered before the bookmarklet');
  assert.match(html, /inspect-launch-status|class="inspect-open"/, 'a fallback status is attached to the live-page action');
  assert.match(html, /#:~:text=/, 'the text link carries a text directive');
  assert.match(html, /strict script-src Content-Security-Policy/, 'the CSP limitation is documented');
  assert.match(html, /ACT rule\/page group\(s\) overlap between engines/);
  assert.match(html, /A matching ACT rule and page shows rule\/page overlap only/);
  assert.doesNotMatch(html, /same issue is often caught by both/);
  assert.match(html, /Cross-engine correlations/);
  assert.match(html, /Related<\/strong> — <code>VS-alfa1234<\/code>/);
  assert.match(html, /does not confirm the full aggregate is a duplicate/i);
  assert.match(html, /m6b1q3 \(Approved\)/);
  assert.match(html, /1 sampled observation pair\(s\) match the same element and ACT Rule/);
  assert.match(html, /Engine impact/);
  assert.match(html, /<dt>Engine impact<\/dt><dd>serious<\/dd>/);
  assert.match(html, /<summary id="VS-12345678">/);
  assert.match(html, /Reporting severity/);
  assert.match(html, /Remediation priority score/);
  assert.match(html, /1 engine finding\(s\), 1 remediation group\(s\)/);
  assert.match(html, /The number of fixes is unknown/);
  assert.match(html, /The URL list is incomplete/);
});

test('renderAccessibilityPage emits the viewer URL-exclusion control (issue #209)', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const summary = {
    week: '2026-W25', pagesScanned: 4,
    axe: { rules: {} }, alfa: { rules: {} }, deprecatedHtml: { rules: {} },
    componentClusters: null, consensus: null,
  };
  const mkBug = (id, url, pages) => ({
    instance_id: id, pattern_id: id, url, xpath: 'img', wcag_sc: '1.1.1', wcag_name: 'Non-text Content',
    wcag_level: 'A', wcag_version: '2.0', wcag_category: 'WCAG 2.0 A', rule_id: 'image-alt',
    rule_label: 'Images must have alternative text', engine_key: 'axe-core', tool: 'axe-core 4.11.0',
    rule_url: 'https://example.gov/axe/image-alt', severity: 'Critical',
    frequency: { instances: pages.length, pages_affected: pages.length, total_pages_scanned: 4 },
    summary: `Alt text (${id})`, description: 'd', examples: [], example_pages: pages, affected_pages: pages,
    impact: { groups: [], summary: 's' }, testing_environment: 'e',
    steps_to_reproduce: ['a'], remediation_tip: null, suggested_fix: 'f', default_visible: true, priority_tier: 0,
  });
  const bugs = [
    mkBug('VS-medic01', 'https://example.gov/medicare/x', ['https://example.gov/medicare/x', 'https://example.gov/medicare/y']),
    mkBug('VS-about002', 'https://example.gov/about', ['https://example.gov/about']),
  ];
  const html = renderAccessibilityPage(target, summary, bugs, { byRule: {}, bugsAll: null }, { keyPages: [] });

  // Control box, keyed to the domain, hidden by default (revealed by the PE script).
  assert.match(html, /<details class="exclude-box" id="exclude-box" hidden data-domain-key="www\.example\.gov"/);
  // Phase 2: the Accessibility page carries the bugs.json href for filtered downloads.
  assert.match(html, /data-bugs-json="bugs\.json"/);
  assert.match(html, /id="exclude-dl-csv"/, 'has the filtered-CSV download control');
  assert.match(html, /id="exclude-dl-json"/, 'has the filtered-JSON download control');
  assert.match(html, /id="exclude-input"/, 'has the pattern textarea');
  assert.match(html, /id="exclude-apply"/, 'has an Apply button');
  assert.match(html, /id="exclude-clear"/, 'has a Clear button');
  assert.match(html, /id="exclude-banner"/, 'has the dynamic banner slot');

  // Client filter script is present and reads the per-domain localStorage key.
  assert.match(html, /vital-exclude:/, 'script references the localStorage key');

  // Per-finding data the client filter relies on.
  assert.match(html, /data-example-url="https:\/\/example\.gov\/medicare\/x"/);
  assert.match(html, /class="affected" data-complete="1"/);
  assert.match(html, /data-excluded=""/, 'findings start un-excluded (server never pre-hides for the viewer)');

  // JS-off baseline: every finding is in the server HTML; nothing pre-hidden by the viewer layer.
  assert.equal((html.match(/class="bug sev-/g) || []).length, 2, 'both findings render server-side');
  assert.doesNotMatch(html, /data-excluded="1"/, 'no finding is excluded in the static HTML');

  // Severity taxonomy unchanged (C-07): internal keys stay lowercase.
  assert.match(html, /class="bug sev-critical/);

  // Portability controls (WP04): export / import / copy-share reuse the triage IO pattern.
  assert.match(html, /id="exclude-export"/);
  assert.match(html, /id="exclude-import"/);
  assert.match(html, /id="exclude-share"/);
  assert.match(html, /['"]vital-exclude['"]/, 'share payload carries the vital-exclude type');
});

test('renderAccessibilityPage honours the config url_exclude_patterns baseline (excludePatterns arg)', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const summary = {
    week: '2026-W25', pagesScanned: 4,
    axe: { rules: {} }, alfa: { rules: {} }, deprecatedHtml: { rules: {} },
    componentClusters: null, consensus: null,
  };
  const mkBug = (id, url, pages) => ({
    instance_id: id, pattern_id: id, url, xpath: 'img', wcag_sc: '1.1.1', wcag_name: 'Non-text Content',
    wcag_level: 'A', wcag_version: '2.0', wcag_category: 'WCAG 2.0 A', rule_id: 'image-alt',
    rule_label: 'Images must have alternative text', engine_key: 'axe-core', tool: 'axe-core 4.11.0',
    rule_url: 'https://example.gov/axe/image-alt', severity: 'Critical',
    frequency: { instances: pages.length, pages_affected: pages.length, total_pages_scanned: 4 },
    summary: `finding-${id}`, description: 'd', examples: [], example_pages: pages, affected_pages: pages,
    impact: { groups: [], summary: 's' }, testing_environment: 'e',
    steps_to_reproduce: ['a'], remediation_tip: null, suggested_fix: 'f', default_visible: true, priority_tier: 0,
  });
  const bugs = [
    mkBug('VS-legacy01', 'https://example.gov/legacy.aspx', ['https://example.gov/legacy.aspx?id=9']),
    mkBug('VS-keep0002', 'https://example.gov/about', ['https://example.gov/about']),
  ];
  // The 6th arg is the config baseline — must be threaded from aggregate.js.
  const html = renderAccessibilityPage(target, summary, bugs, { byRule: {}, bugsAll: null }, { keyPages: [] }, ['.aspx']);
  assert.doesNotMatch(html, /finding-VS-legacy01/, 'a finding only on .aspx pages is filtered out at build');
  assert.match(html, /finding-VS-keep0002/, 'other findings remain');
});

test('renderAccessibilityPage caps findings rendered in full at max_html_issues, summarising the rest', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const summary = {
    week: '2026-W25', pagesScanned: 100,
    axe: { rules: {} }, alfa: { rules: {} }, deprecatedHtml: { rules: {} },
    componentClusters: null, consensus: null,
  };
  const mkBug = (i) => ({
    instance_id: `VS-cap${i}`, pattern_id: `VS-cap${i}`, url: `https://example.gov/p${i}`, xpath: 'img',
    wcag_sc: '1.1.1', wcag_name: 'Non-text Content', wcag_level: 'A', wcag_version: '2.0', wcag_category: 'WCAG 2.0 A',
    rule_id: `rule-${i}`, rule_label: `Rule ${i}`, engine_key: 'axe-core', tool: 'axe-core', rule_url: `https://example.gov/r${i}`,
    severity: 'Critical', frequency: { instances: 5, pages_affected: 20, total_pages_scanned: 100 },
    summary: `cap-finding-${i}`, description: 'd', examples: [], example_pages: [], affected_pages: [`https://example.gov/p${i}`],
    impact: { groups: [], summary: 's' }, testing_environment: 'e', steps_to_reproduce: ['a'], remediation_tip: null,
    suggested_fix: 'f', default_visible: true, priority_tier: 0,
  });
  const bugs = Array.from({ length: 8 }, (_, i) => mkBug(i));

  const capped = renderAccessibilityPage(target, summary, bugs, { byRule: {}, bugsAll: null }, { max_html_issues: 3, keyPages: [] });
  assert.equal((capped.match(/class="bug sev-/g) || []).length, 3, 'only 3 findings render in full');
  assert.match(capped, /class="overflow-findings"/, 'overflow summary section present');
  assert.match(capped, /5 more lower-priority/, '5 findings summarised (8 − 3)');

  const uncapped = renderAccessibilityPage(target, summary, bugs, { byRule: {}, bugsAll: null }, { max_html_issues: 0, keyPages: [] });
  assert.equal((uncapped.match(/class="bug sev-/g) || []).length, 8, 'cap disabled renders all in full');
  assert.doesNotMatch(uncapped, /overflow-findings/, 'no overflow section when uncapped');
});

test('renderAccessibilityPage includes expanded next-actions copy payload attributes', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const summary = {
    week: '2026-W25',
    pagesScanned: 4,
    componentClusters: {
      design_system: 'cms-ds',
      design_system_theme: 'medicare',
      top_actions: [
        {
          id: 'cc-123',
          rule_id: 'color-contrast',
          engine_key: 'axe-core',
          severity: 'Serious',
          pages_affected: 2,
          instances: 3,
          selector_path: 'main .ds-c-alert a',
          representative_selector: 'main .ds-c-alert a',
          representative_snippet: '<a class="ds-c-alert__link">Read more</a>',
          design_components: ['ds-c-alert'],
          estimated_fix_impact: { statement: 'Observed 3 engine finding instance(s) on 2 page(s); number of fixes and ownership are not established.' },
          affected_pages: ['https://example.gov/a', 'https://example.gov/b'],
          affected_pages_csv: 'csv/cluster__cc-123.csv',
        },
      ],
      design_component_usage: [],
      drift_clusters: [],
    },
    axe: { rules: {} },
    alfa: { rules: {} },
    deprecatedHtml: { rules: {} },
  };
  const bugs = [
    {
      instance_id: 'VS-12345678',
      rule_id: 'color-contrast',
      rule_label: 'Elements must have sufficient color contrast',
      engine_key: 'axe-core',
      severity: 'Serious',
      wcag_sc: '1.4.3',
      wcag_name: 'Contrast (Minimum)',
      frequency: { instances: 3, pages_affected: 2, total_pages_scanned: 4 },
      impact: { groups: [{ group: 'Low vision users' }] },
      remediation_tip: 'Use a compliant foreground/background combination.',
      testing_environment: 'Automated: axe-core, headless Chromium (Playwright). Manual AT verification required.',
      steps_to_reproduce: ['Open page.', 'Inspect alert link.', 'Verify contrast ratio.'],
      example_pages: ['https://example.gov/a'],
      examples: [
        {
          url: 'https://example.gov/a',
          xpath: 'main .ds-c-alert a',
          html_snippet: '<a class="ds-c-alert__link">Read more</a>',
        },
      ],
    },
  ];

  const html = renderAccessibilityPage(target, summary, bugs, { byRule: {}, bugsAll: null }, { keyPages: [] });

  assert.match(html, /data-example-pages="\[/);
  assert.match(html, /data-affected-pages="\[/);
  assert.match(html, /data-examples="\[/);
  assert.match(html, /data-testing-environment="Automated: axe-core/);
  assert.match(html, /data-steps="\[/);

  // The "Copy as issue" / "Copy for JIRA" handlers run in the browser, so the
  // emitted inline scripts must not reference server-only symbols like the PAGES
  // map (a bare `PAGES.` there throws ReferenceError and the copy silently fails).
  // The accessibility page link must be baked in at render time instead.
  assert.doesNotMatch(html, /\bPAGES\./);
  assert.match(html, /Full scanner detail: accessible\.html/);
});

// Regression for issue #210: the Next 10 actions "Decision"/"Assigned to"/
// "Notes" fields and "Copy as issue"/"Copy for JIRA" buttons all silently did
// nothing. Root cause was `out.join('\n')` inside nextActionsScript()'s
// template literal — the outer JS engine collapsed `\n` to a real newline
// character *inside* the generated single-quoted string literal, which is a
// syntax error in a browser (only template literals allow raw newlines). The
// whole inline <script> failed to parse, so *no* listeners in it were ever
// attached — nothing was saved, and nothing was copied. Escaping to `\\n` in
// the source keeps the two characters `\` + `n` intact for the browser.
// A regex check for the literal string would not have caught this: it only
// surfaces by actually parsing the emitted script as JavaScript.
test('nextActionsSection emits a syntactically valid inline <script>', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const summary = {
    week: '2026-W25',
    pagesScanned: 4,
    componentClusters: {
      design_system: 'none',
      top_actions: [
        {
          id: 'cc-abc',
          rule_id: 'color-contrast',
          engine_key: 'axe-core',
          severity: 'Serious',
          pages_affected: 2,
          instances: 3,
          selector_path: 'main a',
          representative_selector: 'main a',
          representative_snippet: '<a>Read more</a>',
          design_components: [],
          estimated_fix_impact: { statement: 'Observed 3 engine finding instance(s) on 2 page(s); number of fixes and ownership are not established.' },
          affected_pages: ['https://example.gov/a'],
          affected_pages_csv: null,
        },
      ],
      design_component_usage: [],
      drift_clusters: [],
    },
    axe: { rules: {} },
    alfa: { rules: {} },
    deprecatedHtml: { rules: {} },
  };
  const html = renderAccessibilityPage(target, summary, [], { byRule: {}, bugsAll: null }, { keyPages: [] });

  const start = html.indexOf('<script>', html.indexOf('id="action-io"'));
  const end = html.indexOf('</script>', start);
  assert.ok(start > -1 && end > start, 'expected the next-actions <script> block');
  const body = html.slice(start + '<script>'.length, end).replace(/<\\\//g, '</');

  // A syntax error throws when the Script is constructed, before any code runs.
  assert.doesNotThrow(() => new vm.Script(body), 'next-actions inline script must be valid JavaScript');
});

test('statTile renders a ledger cell with localized label and preformatted value', () => {
  const html = statTile('Median page weight', '128 KB');
  assert.match(html, /^<div><dt>Median page weight<\/dt><dd>128 KB<\/dd><\/div>$/);
});

test('statTile shows a delta only when deltaN is provided', () => {
  const withDelta = statTile('Broken links', '3', { deltaN: 2 });
  assert.match(withDelta, /<span class="delta worse">\+2 /);
  const noDelta = statTile('Broken links', '3');
  assert.doesNotMatch(noDelta, /class="delta/);
});

test('statTile honours deltaOpts (goodWhenDown/unit)', () => {
  // Fewer requests is better: a negative delta should read as "better".
  const html = statTile('Median requests', '42', { deltaN: -5, deltaOpts: { unit: ' req' } });
  assert.match(html, /<span class="delta better">-5 req /);
});

test('statTile emits a sparkline for two or more points, none for fewer', () => {
  const withSpark = statTile('Median axe violations', '4', { spark: [6, 5, 4] });
  assert.match(withSpark, /<svg class="spark"/);
  assert.doesNotMatch(statTile('Median axe violations', '4', { spark: [4] }), /<svg class="spark"/);
  assert.doesNotMatch(statTile('Median axe violations', '4'), /<svg class="spark"/);
});

test('statTile output nests inside a dl.ledger without extra wrappers', () => {
  const dl = `<dl class="ledger">${statTile('A', '1')}${statTile('B', '2')}</dl>`;
  assert.match(dl, /^<dl class="ledger"><div><dt>A<\/dt><dd>1<\/dd><\/div><div><dt>B<\/dt><dd>2<\/dd><\/div><\/dl>$/);
});

test('redirectStub redirects to the new page and preserves the URL fragment', () => {
  const html = redirectStub('accessible', 'en');
  assert.match(html, /<link rel="canonical" href="accessible\.html">/);
  assert.match(html, /<meta http-equiv="refresh" content="0;url=accessible\.html">/);
  // Hash-preserving: a pinned deep link keeps its #fragment through the redirect.
  assert.match(html, /location\.replace\("accessible\.html" \+ location\.hash\)/);
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.match(html, /<html lang="en">/);
});

test('PAGE_REDIRECTS maps every renamed page old→new', () => {
  assert.deepEqual(PAGE_REDIRECTS, {
    accessibility: 'accessible', lighthouse: 'fast', readability: 'findable', 'third-party': 'third-parties',
  });
});

test('subnav is grouped by outcome question and links to the renamed pages', () => {
  const target = { key: 'd', domain: 'd' };
  const summary = {
    week: '2026-W24', pagesScanned: 1, pagesAudited: 1, generatedAt: '2026-06-08T00:00:00.000Z',
    axe: { medianViolations: 0, pagesScanned: 1, pagesWithViolations: 0, rules: {} },
    alfa: { medianFailures: 0, pagesScanned: 1, pagesWithFailures: 0, rules: {} }, coverage: { axe: 1 },
  };
  const html = renderDomainReport(target, summary, null, null, [summary], [], { byRule: {}, bugsAll: null }, null);
  // Outcome group headings present.
  for (const q of ['Accessible?', 'Fast?', 'Findable?', 'Trustworthy?', 'Sustainable?']) {
    assert.match(html, new RegExp(`subnav-heading[^>]*>${q.replace('?', '\\?')}<`));
  }
  // Nav links use the outcome-aligned filenames.
  assert.match(html, /href="accessible\.html">Accessibility</);
  assert.match(html, /href="fast\.html">Lighthouse</);
  assert.match(html, /href="findable\.html">Readability</);
  assert.match(html, /href="third-parties\.html">Third parties</);
  // standards is now under Findable?, security under Trustworthy?.
  assert.match(html, /href="standards\.html">Standards</);
  assert.match(html, /href="security\.html">Security</);
});

test('standards page (Findable) and security page (Trustworthy) split cleanly', () => {
  const target = { key: 'd', domain: 'd' };
  const summary = {
    week: '2026-W24',
    standards: {
      pagesChecked: 10,
      checks: [
        { id: 'title', label: 'Has a title', rate: 100, pass: 10, total: 10 },
      ],
      social: [{ platform: 'mastodon', href: 'https://example.social/@x' }],
    },
    resilience: {
      pagesChecked: 10,
      checks: [
        { id: 'pwa-service-worker', label: 'Service worker registered', rate: 0, pass: 0, total: 10, why: 'Enables offline access.' },
      ],
      offline: null,
    },
    security: { passed: 3, total: 5, checks: [{ id: 'https', label: 'Serves HTTPS', pass: true }, { id: 'gov-tld', label: 'Uses a .gov domain', pass: false }] },
    publicInterest: { a11yStatement: { result: 'fail' }, carbonTxt: { result: 'unknown' }, greenWebFoundation: { result: 'pass' }, sitemaps: { xml: { found: true, url: 'https://d/sitemap.xml' }, human: { found: false } } },
  };
  const std = renderStandardsPage(target, summary);
  const sec = renderSecurityPage(target, summary);

  // Standards page: web-standards content, NOT security/public-interest.
  assert.match(std, /id="h-standards"/);
  assert.match(std, /Web standards &amp; metadata|Web standards/);
  assert.match(std, /Progressive Web Resilience/);
  assert.doesNotMatch(std, /id="h-security"/);
  assert.doesNotMatch(std, /Security & domain hygiene/);

  // Security page: security + public interest, NOT the standards table.
  assert.match(sec, /id="h-security"/);
  assert.match(sec, /Security & domain hygiene/);
  assert.match(sec, /Public interest/);
  assert.doesNotMatch(sec, /id="h-standards"/);
  // Each links to itself as the current nav item.
  assert.match(std, /<li aria-current="page">Standards<\/li>/);
  assert.match(sec, /<li aria-current="page">Security<\/li>/);
});
test('renderHistoryPage (WP1): scaffold with subnav, self-current nav, and multi-week summary', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const series = [
    { week: '2026-W24', axe: { medianViolations: 4 } },
    { week: '2026-W25', axe: { medianViolations: 3 } },
  ];
  const html = renderHistoryPage(target, series, '2026-W25');

  // It's a real page in the subnav, marked current, linking back to the overview.
  // The ampersand in the label is HTML-escaped in the H1 and nav.
  assert.match(html, /<h1>www\.example\.gov: History &amp; Trends<\/h1>/);
  assert.match(html, /class="subnav"/);
  assert.match(html, /<li aria-current="page">History &amp; Trends<\/li>/);
  assert.match(html, /href="index\.html"/);
  // Longitudinal framing + the relocated trend-section headings.
  assert.match(html, /<strong>2<\/strong> weeks recorded/);
  assert.match(html, /Accessible\? — severity over time/);
  assert.match(html, /Fast\? — Lighthouse over time/);
  // Machine-readable trend download.
  assert.match(html, /href="\.\.\/\.\.\/\.\.\/data\/www\.example\.gov\/weekly\.json"/);
});

test('renderHistoryPage (WP2): renders the relocated severity and Lighthouse trend charts', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const wk = (week, crit, perf) => ({
    week,
    axe: { medianViolations: 3, rules: { 'image-alt': { impact: 'critical', pages: crit } } },
    lighthouse: { medianPerformance: perf, medianBestPractices: 70, medianSeo: 75 },
  });
  const html = renderHistoryPage(target, [wk('2026-W24', 5, 71), wk('2026-W25', 3, 76)], '2026-W25');
  assert.match(html, /Pages affected by axe severity over 2 weeks/);
  assert.match(html, /Lighthouse category scores over 2 weeks/);
  assert.match(html, /class="linechart/);
});

test('renderHistoryPage (WP3): renders sustainability, readability and standards metric charts', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const wk = (week, bytes, ease) => ({
    week,
    axe: { medianViolations: 3, rules: {} },
    sustainability: { medianBytes: bytes, medianRequests: 12, meanCo2g: 0.4 },
    plainLanguage: { medianReadingEase: ease, medianGrade: 11, medianWordsPerPage: 800 },
    tech: [{ name: 'Drupal' }, { name: 'jQuery' }],
    standards: { checks: [{ id: 'title', pass: 9, total: 10 }, { id: 'canonical', pass: 8, total: 10 }] },
    security: { passed: 6, total: 8 },
  });
  const html = renderHistoryPage(target, [wk('2026-W24', 300000, 55), wk('2026-W25', 250000, 60)], '2026-W25');
  assert.match(html, /Median page weight \(KB\) over 2 weeks/);
  assert.match(html, /Mean CO₂ per page \(g\) over 2 weeks/);
  assert.match(html, /Reading ease \(Flesch\) over 2 weeks/);
  assert.match(html, /Words per page \(median\) over 2 weeks/);
  assert.match(html, /Standards checks passing \(%\) over 2 weeks/);
  assert.match(html, /Security checks passing \(%\) over 2 weeks/);
  assert.match(html, /id="h-history-sustainable"/);
  assert.match(html, /id="h-history-findable"/);
  assert.match(html, /id="h-history-trustworthy"/);
});

test('renderHistoryPage (WP4): comparison table with look-back windows and CSV/JSON links', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  // Six weeks so the 4-week look-back window is reachable (needs length > 4).
  const series = Array.from({ length: 6 }, (_, i) => ({
    week: `2026-W${20 + i}`,
    pagesScanned: 10, pagesAudited: 10,
    axe: { medianViolations: 6 - i, pagesScanned: 10, pagesWithViolations: 5, rules: { 'image-alt': { impact: 'critical', pages: 6 - i } } },
    alfa: { medianFailures: 2, pagesScanned: 10, pagesWithFailures: 3, rules: {} },
    sustainability: { medianBytes: 300000 - i * 10000, medianRequests: 12, meanCo2g: 0.4 },
    plainLanguage: { medianReadingEase: 50 + i, medianGrade: 11, medianWordsPerPage: 800 },
    standards: { checks: [{ id: 'title', pass: 8 + (i % 2), total: 10 }] },
    coverage: { axe: 10, alfa: 10 },
  }));
  const html = renderHistoryPage(target, series, '2026-W25');

  // Look-back comparison section with the reachable window.
  assert.match(html, /id="h-history-compare"/);
  assert.match(html, /How the latest week compares/);
  assert.match(html, /vs 4 wk ago/);
  assert.doesNotMatch(html, /vs 52 wk ago/); // history isn't a year long yet
  assert.match(html, /Median page weight \(KB\)/);
  // Both machine-readable downloads.
  assert.match(html, /href="\.\.\/\.\.\/\.\.\/data\/www\.example\.gov\/trends\.csv"/);
  assert.match(html, /href="\.\.\/\.\.\/\.\.\/data\/www\.example\.gov\/weekly\.json"/);
});

test('renderHistoryPage (WP4): no comparison table until a look-back window is reachable', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const series = [
    { week: '2026-W24', axe: { medianViolations: 4, rules: {} } },
    { week: '2026-W25', axe: { medianViolations: 3, rules: {} } },
  ];
  const html = renderHistoryPage(target, series, '2026-W25');
  assert.doesNotMatch(html, /id="h-history-compare"/);
});

test('renderHistoryPage (WP3): omits metric groups when a domain has no such data', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const wk = (week) => ({ week, axe: { medianViolations: 3, rules: {} } });
  const html = renderHistoryPage(target, [wk('2026-W24'), wk('2026-W25')], '2026-W25');
  assert.doesNotMatch(html, /id="h-history-sustainable"/);
  assert.doesNotMatch(html, /id="h-history-trustworthy"/);
});

test('renderHistoryPage (WP1): single week shows an empty state, not a broken chart', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const html = renderHistoryPage(target, [{ week: '2026-W24', axe: { medianViolations: 4 } }], '2026-W24');
  assert.match(html, /Only one week has been scanned so far/);
  assert.doesNotMatch(html, /weeks recorded/);
});

test('policy lanes: required, review, aspirational, and advisory findings render in distinct labeled lanes', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const summary = {
    week: '2026-W25',
    pagesScanned: 4,
    axe: { rules: { 'label': {}, 'color-contrast': {}, 'target-size': {}, 'heading-order': {} } },
    alfa: { rules: {} },
    consensus: null,
  };
  const base = {
    url: 'https://example.gov/a', xpath: 'input',
    engine_key: 'axe-core', tool: 'axe-core 4.11.0', rule_url: 'https://example.gov/axe/rule',
    severity: 'Serious',
    frequency: { instances: 1, pages_affected: 1, total_pages_scanned: 4 },
    examples: [], example_pages: ['https://example.gov/a'], affected_pages: ['https://example.gov/a'],
    impact: { groups: [], summary: '' },
    testing_environment: 'Automated: axe-core 4.11.0.',
    steps_to_reproduce: ['Open https://example.gov/a.'],
    remediation_tip: null,
    suggested_fix: 'See remediation guidance.',
    default_visible: true,
    priority_tier: 0,
  };
  const bugs = [
    { ...base, instance_id: 'VS-req1', pattern_id: 'VS-preq1', rule_id: 'label', rule_label: 'Form field labels', summary: 'Required finding', description: 'Required finding.', wcag_sc: '4.1.2', wcag_name: 'Name, Role, Value', wcag_level: 'A', wcag_version: '2.0', wcag_category: 'WCAG 2.0 A', obligation: 'required', handling: 'report' },
    { ...base, instance_id: 'VS-rev1', pattern_id: 'VS-prev1', rule_id: 'color-contrast', rule_label: 'Contrast', summary: 'Needs review finding', description: 'Needs review finding.', wcag_sc: '1.4.3', wcag_name: 'Contrast (Minimum)', wcag_level: 'AA', wcag_version: '2.0', wcag_category: 'WCAG 2.0 AA', obligation: 'required', handling: 'review' },
    { ...base, instance_id: 'VS-asp1', pattern_id: 'VS-pasp1', rule_id: 'target-size', rule_label: 'Target size', summary: 'Aspirational finding', description: 'Aspirational finding.', wcag_sc: '2.5.5', wcag_name: 'Target Size (Enhanced)', wcag_level: 'AAA', wcag_version: '2.1', wcag_category: 'WCAG 2.x AAA', obligation: 'aspirational', handling: 'report' },
    { ...base, instance_id: 'VS-adv1', pattern_id: 'VS-padv1', rule_id: 'heading-order', rule_label: 'Heading order', summary: 'Advisory finding', description: 'Advisory finding.', wcag_sc: null, wcag_category: 'Best Practice', obligation: 'advisory', handling: 'report' },
  ];

  const html = renderAccessibilityPage(target, summary, bugs, { byRule: {}, bugsAll: null }, { keyPages: [] });

  // Each lane has its own labeled, machine-readable section, in priority order.
  assert.match(html, /data-lane="required-report"/);
  assert.match(html, /data-lane="verification"/);
  assert.match(html, /data-lane="aspirational"/);
  assert.match(html, /data-lane="advisory"/);
  assert.match(html, /<h3>Findings needing review<\/h3>/);
  assert.match(html, /<h3>Aspirational improvements<\/h3>/);
  assert.match(html, /<h3>Advisory best practices<\/h3>/);

  // Each finding renders under its own lane's data-obligation/data-handling, not a shared catch-all.
  assert.match(html, /data-bug-id="VS-req1"[^>]*data-obligation="required"[^>]*data-handling="report"/);
  assert.match(html, /data-bug-id="VS-asp1"[^>]*data-obligation="aspirational"[^>]*data-handling="report"/);
  assert.match(html, /data-bug-id="VS-adv1"[^>]*data-obligation="advisory"[^>]*data-handling="report"/);
});

test('policy lanes: approved suppressions render as their own labeled, non-deleting lane', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const summary = {
    week: '2026-W24',
    pagesScanned: 4,
    axe: { rules: { 'label': {} } },
    alfa: { rules: {} },
    consensus: null,
  };
  const bug = {
    instance_id: 'VS-req1', pattern_id: 'VS-preq1', url: 'https://example.gov/a', xpath: 'input',
    engine_key: 'axe-core', tool: 'axe-core 4.11.0', rule_url: 'https://example.gov/axe/label', rule_id: 'label', rule_label: 'Form field labels',
    summary: 'Required finding', description: 'Required finding.', severity: 'Serious',
    wcag_sc: '4.1.2', wcag_name: 'Name, Role, Value', wcag_level: 'A', wcag_version: '2.0', wcag_category: 'WCAG 2.0 A',
    obligation: 'required', handling: 'report',
    frequency: { instances: 1, pages_affected: 1, total_pages_scanned: 4 },
    examples: [], example_pages: ['https://example.gov/a'], affected_pages: ['https://example.gov/a'],
    impact: { groups: [], summary: '' },
    testing_environment: 'Automated: axe-core 4.11.0.',
    steps_to_reproduce: ['Open https://example.gov/a.'],
    remediation_tip: null,
    suggested_fix: 'See remediation guidance.',
    default_visible: true,
    priority_tier: 0,
  };
  const reporting = {
    keyPages: [],
    policySummary: {
      patterns: 1,
      pages: 4,
      occurrences: 7,
      entries: [
        {
          pattern_id: 'VS-psup1',
          rule_id: 'sia-r113',
          engine_key: 'alfa',
          reason: 'Known non-reproducible subtree pending vendor fix',
          evidence: ['https://example.gov/tickets/VEND-42'],
          owner: 'checkout-team',
          expires: '2026-09-01',
          pages_affected: 4,
          occurrences: 7,
        },
      ],
    },
  };

  const html = renderAccessibilityPage(target, summary, [bug], { byRule: {}, bugsAll: null }, reporting);

  assert.match(html, /data-lane="suppressed"/);
  assert.match(html, /Approved suppressions/);
  assert.match(html, /Suppression is not resolution/);
  assert.match(html, /checkout-team/);
  assert.match(html, /2026-09-01/);
});

test('readability page: the misspellings note names the English variant as text', () => {
  const target = { domain: 'www.example.gov.uk', key: 'www.example.gov.uk', languages: ['en'], defaultLanguage: 'en' };
  const summary = (locales) => ({
    week: '2026-W44',
    plainLanguage: {
      pageRows: [{ url: 'https://www.example.gov.uk/about', wordCount: 300, fleschReadingEase: 60, fleschKincaidGrade: 8, scored: true }],
      topMisspellings: [{ word: 'accesibility', pages: 2, examplePages: [] }],
      ...(locales ? { spellingLocales: locales } : {}),
    },
  });
  assert.match(renderReadabilityPage(target, summary(['en-GB']), 'r.csv'), /Checked against the British English dictionary\./);
  assert.match(renderReadabilityPage(target, summary(), 'r.csv'), /Checked against the US English dictionary\./, 'older summaries were US English');
  assert.match(renderReadabilityPage(target, summary(['en-CA', 'en-US']), 'r.csv'), /Checked against the Canadian English, US English dictionaries\./);
});

const deepLinkBug = (id, extra = {}) => ({
  url: 'https://example.gov/a', xpath: 'img', engine_key: 'axe-core', tool: 'axe-core 4.11.0', rule_url: null,
  severity: 'Serious', frequency: { instances: 1, pages_affected: 1, total_pages_scanned: 4 },
  examples: [], example_pages: ['https://example.gov/a'], affected_pages: ['https://example.gov/a'],
  impact: { groups: [], summary: '' }, testing_environment: '', steps_to_reproduce: [], remediation_tip: null, suggested_fix: '',
  instance_id: id, pattern_id: `P-${id}`, rule_id: id.toLowerCase(), rule_label: id, summary: `Finding ${id}`, description: '',
  wcag_sc: '1.1.1', wcag_name: 'Non-text Content', wcag_level: 'A', wcag_version: '2.0', wcag_category: 'WCAG 2.0 A', obligation: 'required', handling: 'report',
  ...extra,
});

test('tech-findings page: each finding links to its full report, with both rates in words', () => {
  const pages = [];
  for (let i = 0; i < 8; i++) pages.push({ techs: ['WordPress', 'Google Ads'], findings: ['axe:image-alt'] });
  for (let i = 0; i < 6; i++) pages.push({ techs: ['Google Ads'], findings: [] });
  pages.push({ techs: [], findings: [] });
  const summary = { week: '2026-W44', techFindings: { model: buildCooccurrence(pages), associations: [{ tech: 'WordPress', finding: 'axe:image-alt', lift: 1.88 }] } };
  const html = renderTechFindingsPage({ key: 'd', domain: 'd' }, summary, [deepLinkBug('VS-alt', { rule_id: 'image-alt' })]);
  assert.match(html, /<th scope="row"><a href="accessible\.html#VS-alt">[^<]+\(axe\)<\/a><\/th>/);
  assert.match(html, /<td class="num" data-sort="1">8 of 8 \(100%\)<\/td>\n  <td class="num" data-sort="0">0 of 7 \(0%\)<\/td>/);
  assert.match(html, /only with it/);
  assert.match(html, /<h3>WordPress <span class="bug-meta">8 pages<\/span><\/h3>/);
  assert.match(html, /Not compared, because they run on nearly every page and leave fewer than 5 pages without them: Google Ads\./);
  assert.doesNotMatch(html, /Lift/, 'the stored lift is not what the page shows');

  const noBug = renderTechFindingsPage({ key: 'd', domain: 'd' }, summary, []);
  assert.match(noBug, /<th scope="row">[^<]+\(axe\)<\/th>/, 'no link when the Accessibility page has no report for it');
  const none = renderTechFindingsPage({ key: 'd', domain: 'd' }, { week: '2026-W44', techFindings: { model: buildCooccurrence(pages.slice(0, 11)) } });
  assert.match(none, /No finding was at least 1\.5 times as common/);
  assert.match(none, /Not compared, because they run on nearly every page and leave fewer than 5 pages without them: Google Ads, WordPress\./, 'the empty page still says why');
});

test('accessibility page: a deep link opens a finding outside the default view, or a summary-only row', () => {
  const summary = { week: '2026-W25', pagesScanned: 4, axe: { rules: {} }, alfa: { rules: {} }, consensus: null };
  const bugs = [deepLinkBug('VS-top'), deepLinkBug('VS-bp', { wcag_sc: null, wcag_category: 'Best Practice', obligation: 'advisory', severity: 'Minor' }), deepLinkBug('VS-tail', { severity: 'Minor' })];
  const html = renderAccessibilityPage({ key: 'd', domain: 'd' }, summary, bugs, { byRule: {}, bugsAll: null }, { max_html_issues: 2, keyPages: [] });
  assert.match(html, /<tr id="VS-tail" tabindex="-1">/, 'a summary-only finding has an anchor');

  const start = html.indexOf('function goToTarget');
  const script = html.slice(html.lastIndexOf('<script>', start) + 8, html.indexOf('</script>', start));
  const el = (tagName, details) => ({ tagName, classList: { add() { this.on = true; }, remove() {} }, closest: () => details, scrollIntoView() {}, focus() { this.focused = true; } });
  const run = (hash, target) => {
    const all = { checked: false };
    const ctx = { applied: 0 };
    const document = {
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: (id) => (id === 'filter-all' ? all : id === hash ? target : null),
    };
    const window = { location: { hash: `#${hash}` }, addEventListener() {}, __vitalApplyFilter: () => { ctx.applied++; } };
    vm.runInNewContext(script, { document, window, setTimeout });
    return { all, ctx };
  };

  const hidden = { hidden: true, open: false, getAttribute: () => '0' };
  const summaryEl = el('SUMMARY', hidden);
  const r = run('VS-bp', summaryEl);
  assert.equal(r.all.checked, true, '"Show everything" is switched on');
  assert.equal(r.ctx.applied, 1);
  assert.equal(hidden.open, true);
  assert.equal(summaryEl.focused, true);

  const overflow = { hidden: false, open: false, getAttribute: () => null };
  const row = el('TR', overflow);
  const r2 = run('VS-tail', row);
  assert.equal(overflow.open, true, 'the summary-only list opens');
  assert.equal(row.focused, true);
  assert.equal(r2.all.checked, false, 'the filter is left alone for a summary-only row');
});

test('PDFs page: empty states say why and what to do', () => {
  const target = { key: 'www.luton.gov.uk', domain: 'www.luton.gov.uk', pdfAudit: { perRun: 25 } };
  const summary = { week: '2026-W44' };
  assert.match(renderPdfsPage(target, summary, null), /PDF check results are on the latest week&#39;s PDFs page|PDF check results are on the latest week's PDFs page/);
  const base = { enabled: false, found: 0, checked: [], errors: [], waiting: 0, otherHosts: [{ host: 'www.gov.uk', count: 3 }], otherCount: 3, counts: { checked: 0, accessible: 0, issues: 0, errors: 0 }, checker: null };
  const none = renderPdfsPage(target, summary, base);
  assert.match(none, /No PDF on this site.{1,6}s own domain has been found/);
  assert.match(none, /3 linked PDF\(s\) are on other organisations.{1,6} sites and are not checked: www\.gov\.uk \(3\)\./);
  const waiting = renderPdfsPage(target, summary, { ...base, found: 40, waiting: 40 });
  assert.match(waiting, /40 PDF\(s\) on the site.{1,6}s own domain are waiting\./);
  assert.match(waiting, /run <strong>Actions → pdf-audit<\/strong> with this domain/);
  assert.match(renderPdfsPage(target, summary, { ...base, enabled: true, found: 40, waiting: 40 }), /Up to 25 PDF\(s\) are checked each day, newest first\./);
});

test('scope of analysis renders three labelled views without JavaScript and keeps every finding', async () => {
  const { createSharedComponentTracker, resolveComponentSignatures, attachComponentScope } = await import('../../src/lib/shared-components.js');
  const { createPageFamilyTracker, resolvePageFamilies } = await import('../../src/lib/page-families.js');
  const signatures = resolveComponentSignatures([{ id: 'consent-dialog', label: 'Consent dialog', class_prefixes: ['qc-cmp2'], script_origins: ['inmobi.com'] }]);
  const tracker = createSharedComponentTracker(signatures);
  const toggle = { target: '.qc-cmp2-box > .qc-cmp2-toggle', html: '<button class="qc-cmp2-toggle">' };
  const form = { target: '.js-form-type-textfield', html: '<div class="js-form-type-textfield">' };
  tracker.observe('axe-core', 'button-name', 'https://example.gov/a', [toggle], 3);
  tracker.observe('axe-core', 'aria-prohibited-attr', 'https://example.gov/a', [form], 1);
  const families = createPageFamilyTracker(resolvePageFamilies([{ id: 'feedback', label: 'Feedback form', route: '/feedback', state_params: ['rating'] }]));
  for (const url of ['https://example.gov/feedback?rating=Good', 'https://example.gov/feedback?rating=Poor', 'https://example.gov/a']) families.observe(url);
  const mk = (rule, id) => ({
    instance_id: `VS-${id}`, pattern_id: `VS-p${id}`, url: 'https://example.gov/a', xpath: 'x', engine_key: 'axe-core', tool: 'axe-core 4.11.0',
    rule_url: null, rule_id: rule, rule_label: rule, summary: rule, description: rule, severity: 'Serious',
    wcag_sc: '4.1.2', wcag_name: 'Name, Role, Value', wcag_level: 'A', wcag_version: '2.0', wcag_category: 'WCAG 2.0 A',
    obligation: 'required', handling: 'report', frequency: { instances: 3, pages_affected: 1, total_pages_scanned: 3 },
    examples: [], example_pages: [], affected_pages: ['https://example.gov/a'], impact: { groups: [], summary: '' },
    testing_environment: 'Automated.', steps_to_reproduce: ['Open.'], remediation_tip: null, suggested_fix: 'See.', default_visible: true, priority_tier: 0,
  });
  const bugs = [mk('button-name', 'a'), mk('aria-prohibited-attr', 'b')];
  const summary = {
    week: '2026-W45', pagesScanned: 3, pagesAudited: 3, axe: { rules: {} }, alfa: { rules: {} }, consensus: null,
    sharedComponents: tracker.finalize({ thirdParty: { vendors: [{ origin: 'inmobi.com', pages: 2 }] }, pagesAudited: 3 }),
    pageFamilies: families.finalize(),
  };
  attachComponentScope(bugs, summary.sharedComponents);
  const html = renderAccessibilityPage({ key: 'd', domain: 'd' }, summary, bugs, { byRule: {}, bugsAll: null }, { keyPages: [] });

  assert.match(html, /id="h-scope">Scope of analysis/);
  assert.match(html, /id="h-scope-full">Full-page findings/);
  assert.match(html, /id="h-scope-page">Page-specific findings \(diagnostic view\)/);
  assert.match(html, /id="h-scope-shared">Shared-component findings/);
  assert.match(html, /not a complete WCAG assessment/);
  assert.match(html, /3 distinct URLs were scanned and 3 audited/);
  assert.match(html, /Feedback form: 2 URLs, 1 declared implementation/);
  assert.match(html, /rating: Good 1, Poor 1/);
  assert.match(html, /1 in verified shared components/);
  const scopeSection = html.slice(html.indexOf('id="scope-page"'), html.indexOf('id="scope-shared"'));
  assert.match(scopeSection, /aria-prohibited-attr/);
  assert.doesNotMatch(scopeSection, /button-name/, 'verified shared finding leaves the page-specific list');
  assert.match(html, /data-bug-id="VS-a"[^>]*data-page-specific="0" data-shared-component="1"/);
  assert.match(html, /data-bug-id="VS-b"[^>]*data-page-specific="1" data-shared-component="0"/);
  assert.match(html, /<option value="shared-component">Shared-component findings/);
  assert.match(html, /grouping never merges different rules/);
  assert.match(html, /data-bug-id="VS-a"/);
  assert.match(html, /data-bug-id="VS-b"/);
});

test('without configured signatures or families the accessibility page is unchanged', () => {
  const summary = { week: '2026-W45', pagesScanned: 1, axe: { rules: {} }, alfa: { rules: {} }, consensus: null };
  const bug = { instance_id: 'VS-x', pattern_id: 'VS-px', url: 'https://example.gov/a', xpath: 'x', engine_key: 'axe-core', tool: 'axe-core', rule_url: null, rule_id: 'list', rule_label: 'list', summary: 'list', description: 'list', severity: 'Minor', wcag_category: 'Best Practice', obligation: 'advisory', handling: 'report', frequency: { instances: 1, pages_affected: 1, total_pages_scanned: 1 }, examples: [], example_pages: [], affected_pages: [], impact: { groups: [], summary: '' }, testing_environment: 'a', steps_to_reproduce: ['o'], remediation_tip: null, suggested_fix: 's', default_visible: true, priority_tier: 0 };
  const html = renderAccessibilityPage({ key: 'd', domain: 'd' }, summary, [bug], { byRule: {}, bugsAll: null }, { keyPages: [] });
  assert.doesNotMatch(html, /id="h-scope"|<select id="filter-scope"|data-page-specific="/);
});

test('scope of analysis shows the best-effort component observation with its caveat, and omits it when absent', async () => {
  const { createSharedComponentTracker, resolveComponentSignatures } = await import('../../src/lib/shared-components.js');
  const signatures = resolveComponentSignatures([{ id: 'consent-dialog', label: 'Consent dialog', class_prefixes: ['qc-cmp2'] }]);
  const tracker = createSharedComponentTracker(signatures);
  tracker.observeState({ components: [{ id: 'consent-dialog', present: true, visible_count: 4, dialog: true, button_labels: ['AGREE', 'DISAGREE'] }] });
  tracker.observeState({ components: [{ id: 'consent-dialog', present: false, visible_count: 0, dialog: false, button_labels: [] }] });
  const bug = { instance_id: 'VS-x', pattern_id: 'VS-px', url: 'https://example.gov/a', xpath: 'x', engine_key: 'axe-core', tool: 'axe-core', rule_url: null, rule_id: 'list', rule_label: 'list', summary: 'list', description: 'list', severity: 'Minor', wcag_category: 'Best Practice', obligation: 'advisory', handling: 'report', frequency: { instances: 1, pages_affected: 1, total_pages_scanned: 2 }, examples: [], example_pages: [], affected_pages: [], impact: { groups: [], summary: '' }, testing_environment: 'a', steps_to_reproduce: ['o'], remediation_tip: null, suggested_fix: 's', default_visible: true, priority_tier: 0 };
  const summary = { week: '2026-W45', pagesScanned: 2, pagesAudited: 2, axe: { rules: {} }, alfa: { rules: {} }, consensus: null, sharedComponents: tracker.finalize({ pagesAudited: 2 }) };
  const html = renderAccessibilityPage({ key: 'd', domain: 'd' }, summary, [bug], { byRule: {}, bugsAll: null }, { keyPages: [] });
  assert.match(html, /Consent dialog, as seen when pages were audited \(best effort\): present on 1 of 2 pages, visible on 1, shown as a dialog on 1\./);
  assert.match(html, /Button labels seen: AGREE, DISAGREE\./);
  assert.match(html, /can vary by visitor, location and earlier choices/);
  const bare = { ...summary, sharedComponents: createSharedComponentTracker(signatures).finalize({ pagesAudited: 2 }) };
  assert.doesNotMatch(renderAccessibilityPage({ key: 'd', domain: 'd' }, bare, [bug], { byRule: {}, bugsAll: null }, { keyPages: [] }), /as seen when pages were audited/);
});

test('next actions and training priorities name verified shared components and offer an outside-components list', async () => {
  const mkAction = (id, rule, pages) => ({
    id, engine_key: 'axe-core', rule_id: rule, severity: 'Critical', rule_pages_affected: pages, pages_affected: pages, instances: pages,
    selector_path: '.x', snippet_shape: 'p:', representative_selector: '.x', representative_snippet: '<p>', design_components: [], drift: false, drift_tokens: [],
    likely_source: 'template', distinct_components_for_rule: 1, action_score: 10, affected_pages: [],
    estimated_fix_impact: { findings: pages, pages, counting_basis: 'engine_observations_not_tasks', remediation_task_count: null, ownership: 'not_established', statement: `Observed ${pages} instance(s).` },
  });
  const mkBug = (rule, id, scope) => ({
    instance_id: `VS-${id}`, pattern_id: `VS-p${id}`, url: 'https://example.gov/a', xpath: 'x', engine_key: 'axe-core', tool: 'axe-core', rule_url: null, rule_id: rule, rule_label: rule,
    summary: rule, description: rule, severity: 'Critical', wcag_sc: '4.1.2', wcag_name: 'Name, Role, Value', wcag_level: 'A', wcag_version: '2.0', wcag_category: 'WCAG 2.0 A',
    obligation: 'required', handling: 'report', frequency: { instances: 5, pages_affected: 5, total_pages_scanned: 5 }, examples: [], example_pages: [], affected_pages: [],
    impact: { groups: [], summary: '' }, testing_environment: 'a', steps_to_reproduce: ['o'], remediation_tip: 'Fix it.', suggested_fix: 's', default_visible: true, priority_tier: 0,
    ...(scope ? { component_scope: scope } : {}),
  });
  const shared = { classification: 'shared_component', component_id: 'consent', component_label: 'Consent dialog', confidence: 'high', verified: true, examples_in_component: 3, examples_total: 3, examples_outside_component: 0, examples_undetermined: 0 };
  const bugs = [mkBug('button-name', 'a', shared), mkBug('image-alt', 'b', null)];
  const clusters = [mkAction('cc-a', 'button-name', 5), mkAction('cc-b', 'image-alt', 4)];
  const summary = {
    week: '2026-W45', pagesScanned: 5, pagesAudited: 5, axe: { rules: {} }, alfa: { rules: {} }, consensus: null,
    componentClusters: { top_actions: clusters, clusters, top_action_ids_outside_components: ['cc-b'] },
    sharedComponents: { schema: 1, counts: { engine_findings: 2, shared_component: 1, mixed: 0, candidate_shared_component: 0, not_attributed: 1, undetermined: 0 }, components: [{ id: 'consent', label: 'Consent dialog', verified: true, confidence: 'high', signals_observed: ['class'], script_origins: [], observation: null }], rules: {} },
    pageFamilies: { schema: 1, urls_total: 5, urls_in_families: 2, urls_outside_families: 3, known_implementation_count: 1, families: [] },
  };
  const html = renderAccessibilityPage({ key: 'd', domain: 'd' }, summary, bugs, { byRule: {}, bugsAll: null }, {
    keyPages: [], trainingPriorities: [{ wcag_sc: '4.1.2', label: 'Name, Role, Value (ARIA)', total_pages: 9, rule_count: 2, component_inconsistency: false, shared_component_rule_count: 1 }],
  });
  assert.match(html, /Shared component: Consent dialog \(verified\)/);
  assert.match(html, /1 of these 10 actions are findings in a shared component/);
  assert.match(html, /id="h-next-actions-page-specific">Top actions outside verified shared components \(diagnostic\)/);
  const outside = html.slice(html.indexOf('id="h-next-actions-page-specific"'));
  assert.match(outside.slice(0, outside.indexOf('</table>')), /image-alt/);
  assert.doesNotMatch(outside.slice(0, outside.indexOf('</table>')), /button-name/);
  assert.match(html, /1 of 2 rule\(s\) are verified shared-component findings\./);
  assert.match(html, /class="note scope-summary">5 distinct URLs scanned \(5 audited\)\. 2 of them belong to 1 declared page familie\(s\)/);
  assert.match(html, /1 of 2 engine findings are verified shared-component findings \(Consent dialog\); every observation is still counted\./);
  assert.doesNotMatch(html, /\d+ot not attributed|\d+ot /);
});

test('a finding seen only on a declared page family says so, and a partial overlap is stated honestly', () => {
  const bug = (urls) => ({
    instance_id: 'VS-f', pattern_id: 'VS-pf', url: urls[0], xpath: 'x', engine_key: 'axe-core', tool: 'axe-core', rule_url: null, rule_id: 'aria-prohibited-attr', rule_label: 'aria-prohibited-attr',
    summary: 's', description: 'd', severity: 'Serious', wcag_sc: '4.1.2', wcag_name: 'Name, Role, Value', wcag_level: 'A', wcag_version: '2.0', wcag_category: 'WCAG 2.0 A',
    obligation: 'required', handling: 'report', frequency: { instances: urls.length, pages_affected: urls.length, total_pages_scanned: 9 }, examples: [], example_pages: [], affected_pages: urls,
    impact: { groups: [], summary: '' }, testing_environment: 'a', steps_to_reproduce: ['o'], remediation_tip: null, suggested_fix: 's', default_visible: true, priority_tier: 0,
  });
  const run = (urls) => renderAccessibilityPage({ key: 'd', domain: 'd' }, {
    week: '2026-W45', pagesScanned: 9, pagesAudited: 9, consensus: null, alfa: { rules: {} },
    axe: { rules: { 'aria-prohibited-attr': { count: urls.length, pages: urls.length, impact: 'serious', affectedPages: urls.map((url) => ({ url, instances: 1 })) } } },
    pageFamilies: { schema: 1, urls_total: 9, urls_in_families: 3, urls_outside_families: 6, known_implementation_count: 1, families: [{ id: 'feedback', label: 'Feedback form', route: '/feedback', url_count: 3, implementation_count: 1 }] },
  }, [bug(urls)], { byRule: {}, bugsAll: null }, { keyPages: [] });
  const only = ['https://example.gov/feedback?rating=Good', 'https://example.gov/feedback?rating=Poor'];
  assert.match(run(only), /All 2 of these URLs belong to the declared page family "Feedback form", counted as 1 declared implementation\./);
  assert.match(run([...only, 'https://example.gov/other']), /2 of the 3 observed URLs belong to the declared page family "Feedback form" \(1 declared implementation\)\./);
  assert.doesNotMatch(run(['https://example.gov/other']), /declared page family "Feedback form"/);
});

test('scope of analysis explains consent handling: dialog audited on the first page of a run, not every page', async () => {
  const { createSharedComponentTracker, resolveComponentSignatures } = await import('../../src/lib/shared-components.js');
  const tracker = createSharedComponentTracker(resolveComponentSignatures([{ id: 'consent-dialog', label: 'Consent dialog', class_prefixes: ['qc-cmp2'] }]));
  for (const state of ['dialog_open_then_clicked', 'after_decision', 'after_decision', 'no_dialog']) tracker.observeConsent({ state, choice: 'reject' });
  const bug = { instance_id: 'VS-x', pattern_id: 'VS-px', url: 'https://example.gov/a', xpath: 'x', engine_key: 'axe-core', tool: 'axe-core', rule_url: null, rule_id: 'list', rule_label: 'list', summary: 'list', description: 'list', severity: 'Minor', wcag_category: 'Best Practice', obligation: 'advisory', handling: 'report', frequency: { instances: 1, pages_affected: 1, total_pages_scanned: 4 }, examples: [], example_pages: [], affected_pages: [], impact: { groups: [], summary: '' }, testing_environment: 'a', steps_to_reproduce: ['o'], remediation_tip: null, suggested_fix: 's', default_visible: true, priority_tier: 0 };
  const summary = { week: '2026-W45', pagesScanned: 4, pagesAudited: 4, axe: { rules: {} }, alfa: { rules: {} }, consensus: null, sharedComponents: tracker.finalize({ pagesAudited: 4 }) };
  const html = renderAccessibilityPage({ key: 'd', domain: 'd' }, summary, [bug], { byRule: {}, bugsAll: null }, { keyPages: [] });
  assert.match(html, /Consent dialog handling \(the scanner chose "reject" once per run\): audited with the dialog open on 1 pages, after the dialog had been dismissed on 2 pages, with no dialog seen on 1 pages\./);
  assert.match(html, /recorded on the first page of each run, not on every page/);
});

test('renderAccessibilityPage groups findings by page region, sample-based and accessible', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const summary = {
    week: '2026-W25', pagesScanned: 4, pagesAudited: 4,
    axe: { rules: {} }, alfa: { rules: {} }, deprecatedHtml: { rules: {} },
    componentClusters: null, consensus: null,
    regions: {
      basis: 'stored_examples',
      findings_total: 3,
      findings_with_region: 3,
      findings_unclassified: 1,
      findings_without_evidence: 1,
      regions: [
        { key: 'main|', role: 'main', name: null, label: 'main (unnamed)', unclassified: false, findings: 2, pages_affected_sum: 5, instances_total: 8, components: [{ id: 'cmp-consent', findings: 1 }], representative: [] },
        { key: 'unclassified', role: null, name: null, label: 'unclassified (no landmark)', unclassified: true, findings: 1, pages_affected_sum: 1, instances_total: 1, components: [], representative: [] },
      ],
      csv: 'www.example.gov_16JUN2026_regions.csv',
    },
  };
  const bug = {
    instance_id: 'VS-region01', pattern_id: 'VS-region-p', url: 'https://example.gov/a', xpath: 'main',
    wcag_sc: '1.3.1', wcag_name: 'Info and Relationships', wcag_level: 'A', wcag_version: '2.0',
    wcag_category: 'WCAG 2.0 A', rule_id: 'region', rule_label: 'Landmark', engine_key: 'axe-core',
    tool: 'axe-core', rule_url: null, severity: 'Moderate',
    frequency: { instances: 2, pages_affected: 2, total_pages_scanned: 4 },
    summary: 'Landmark', description: 'd', examples: [], example_pages: [], affected_pages: [],
    impact: { groups: [], summary: '' }, testing_environment: 'e', steps_to_reproduce: [],
    remediation_tip: null, suggested_fix: 'f', default_visible: true, priority_tier: 0,
    obligation: 'required', handling: 'report',
    manual_validation: { status: 'not_reviewed', prompts: ['Test with a keyboard only.'], environment_note: 'Use the conditions that apply.', limitations: ['Automated tools find a subset.'] },
  };
  const html = renderAccessibilityPage(target, summary, [bug], { byRule: {}, bugsAll: null }, { keyPages: [] });
  assert.match(html, /id="h-scope-regions">Findings by page region/);
  assert.match(html, /<th scope="row">main \(unnamed\)<\/th>/);
  assert.match(html, /<th scope="row">unclassified \(no landmark\)<\/th>/);
  assert.match(html, /cmp-consent/);
  assert.match(html, /<caption class="visually-hidden">Findings grouped by the landmark region/);
  assert.match(html, /Download region CSV/);
  // Sample-based wording, not a claim about every instance.
  assert.match(html, /sample-based counts/);
  assert.match(html, /1 finding\(s\) had no landmark; 1 could not be located/);
  assert.match(html, /<dt>Manual validation<\/dt><dd>Not reviewed\./);
  assert.match(html, /Test with a keyboard only\./);
});

test('renderExplorerPage has a no-JS static index, filters and a detail panel', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const summary = {
    week: '2026-W25', pagesScanned: 4,
    regions: { basis: 'stored_examples', findings_total: 1, regions: [{ key: 'main|', role: 'main', name: null, label: 'main (unnamed)', findings: 1, pages_affected_sum: 2 }] },
    componentGroups: { basis: 'stored_examples', groups: [{ key: 'component:cmp', label: 'Consent dialog', attribution: 'configured', implementation: 'cmp', findings: 1, verified_findings: 1, pages_affected_sum: 2 }] },
    widgetGroups: { basis: 'stored_examples', groups: [{ key: 'widget:dialog', widget: 'dialog', label: 'dialog', attribution: 'widget-type', implementation: null, findings: 1, pages_affected_sum: 2, components: [{ id: 'cmp', findings: 1 }] }] },
  };
  const bug = {
    instance_id: 'VS-explore1', pattern_id: 'VS-p', rule_id: 'button-name',
    rule_label: 'Buttons must have discernible text', summary: 'Button name', url: 'https://example.gov/a',
    engine_key: 'axe-core', severity: 'Serious', wcag_sc: '4.1.2', wcag_name: 'Name, Role, Value', wcag_level: 'A',
    frequency: { instances: 2, pages_affected: 2, total_pages_scanned: 4 },
    semantic_context: { nearest_region: { role: 'main', name: null, unnamed: true }, region_ancestry: [{ role: 'main', name: null }], widget: null, path: [{ role: 'main', name: null }], unclassified: false },
    component_scope: { component_id: 'cmp', component_label: 'Consent dialog', implementation: 'cmp' },
    element: { available: true, tag: 'button', role: null, name: 'Opt-Outs', selector_matches: 1, visible: true, shadow: false, iframe: false },
    evidence: { element_identity: 'captured', examples_captured: 1, example_limit: 5, examples_truncated: true },
    browser_context: { viewport: { width: 1280, height: 900 }, color_scheme: 'light', forced_colors: 'none', reduced_motion: 'no-preference', locale: 'en' },
    examples: [{ url: 'https://example.gov/a', selector: 'button', html_snippet: '<button></button>' }],
    steps_to_reproduce: ['Open the page.'], impact: { summary: 'Affects screen reader users.' },
  };
  const html = renderExplorerPage(target, summary, [bug], { bugsJson: 'example_bugs.json' });
  assert.match(html, /id="explorer-static"/, 'static index present');
  assert.match(html, /href="accessible\.html#VS-explore1"/, 'static row links to the canonical finding');
  assert.match(html, /<tr id="VS-explore1">/, 'static row is a no-JS deep-link target');
  assert.match(html, /<label for="explorer-region">/, 'filters have visible labels');
  assert.match(html, /id="explorer-status"[^>]*aria-live="polite"/, 'status is a live region');
  assert.match(html, /example_bugs\.json/, 'client fetches the published bugs JSON');
  assert.match(html, /main \(unnamed\)/, 'region column/count present');
  assert.match(html, /Consent dialog/, 'component table present');
  assert.match(html, /<label for="explorer-widget">Widget type<\/label>/, 'widget filter is labelled');
  assert.match(html, /<label for="explorer-impact">Estimated impact group<\/label>/, 'impact group filter is labelled');
  assert.match(html, /id="explorer-impact"/, 'impact group filter is present');
  assert.match(html, /id="h-explorer-widgets">By widget type/, 'widget table present');
  assert.match(html, /<th scope="col">Widget type<\/th>/, 'static index has a widget column');
  assert.match(html, /<caption class="visually-hidden">/, 'tables have captions');
  assert.match(html, /manual-reviewer/, 'manual review captures the reviewer');
  assert.match(html, /manual-review-status/, 'manual review captures the review status');
  assert.match(html, /Reviewer name/, 'review fields have visible labels');
  assert.match(html, /Automated finding\./, 'detail starts with a concise automated-finding lead');
  assert.match(html, /false-positive-help/, 'the report carries false-positive/false-assurance guidance');
  assert.match(html, /detail-actions/, 'primary actions are grouped before technical evidence');
  assert.match(html, /copyMcpPrompt|Copy Playwright MCP prompt/, 'the Explorer offers the MCP prompt');
  assert.match(html, /explorer-manual/, 'manual validation is a direct anchor');
  assert.match(html, /automated evidence, not a confirmed failure/i, 'manual prompts distinguish automated evidence');
  // Empty state is honest rather than an empty table.
  const empty = renderExplorerPage(target, { week: '2026-W25', pagesScanned: 1 }, []);
  assert.match(empty, /No accessibility findings this week\./);
});


test('writeAsset emits the SVG favicon alongside the stylesheet', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vital-favicon-'));
  try {
    writeAsset(dir);
    const svg = fs.readFileSync(path.join(dir, 'favicon.svg'), 'utf8');
    assert.match(svg, /^<svg /, 'valid SVG document');
    assert.match(svg, /<title id="vital-mark-title">vital-scans<\/title>/, 'mark has an accessible title');
    assert.match(svg, /#083b3d/, 'deep-teal field');
    assert.match(svg, /#e0a526/, 'amber ledger rule');
    const png = fs.readFileSync(path.join(dir, 'favicon.png'));
    assert.equal(png.subarray(1, 4).toString(), 'PNG', 'PNG fallback copied');
    assert.ok(fs.existsSync(path.join(dir, 'style.css')), 'stylesheet still written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('accessibility page offers a WCAG-EM report when configured', () => {
  const target = { key: 'example.org', domain: 'example.org' };
  const summary = {
    week: '2026-W46', pagesScanned: 2, pagesAudited: 2,
    axe: { version: '4.14.0', pagesScanned: 2, rules: {} },
    alfa: { version: '0.117.0', pagesScanned: 1, rules: {} },
  };
  const withReport = renderAccessibilityPage(target, summary, [], {}, { wcagEm: 'wcag-em.html' });
  assert.match(withReport, /Draft automated WCAG-EM-aligned evaluation/);
  assert.match(withReport, /href="wcag-em\.html"/);
  assert.match(withReport, /not a WCAG-EM representative sample/);
  const without = renderAccessibilityPage(target, summary, [], {}, {});
  assert.doesNotMatch(without, /WCAG-EM-aligned evaluation/);
});

test('the ACR download is presented as draft data, not a completed report', () => {
  const target = { key: 'example.gov', domain: 'example.gov' };
  const summary = {
    week: '2026-W46', pagesScanned: 10, pagesAudited: 10,
    axe: { version: '4.14.0', pagesScanned: 10, rules: {} },
    alfa: { version: '0.117.0', pagesScanned: 5, rules: {} },
  };
  const html = renderAccessibilityPage(target, summary, [], {}, { acrYaml: 'acr.yaml' });
  assert.match(html, /Download OpenACR-formatted data \(draft\)/);
  assert.match(html, /not a completed ACR/);
  assert.doesNotMatch(html, />Download ACR</);
});

test('the report discloses pages where Alfa was skipped as too large', () => {
  const target = { key: 'example.gov', domain: 'example.gov' };
  const summary = {
    week: '2026-W46', pagesScanned: 10, pagesAudited: 10,
    axe: { version: '4.14.0', pagesScanned: 10, rules: {} },
    alfa: { version: '0.117.0', pagesScanned: 9, skippedPages: 1, rules: {} },
  };
  const html = renderAccessibilityPage(target, summary, [], {}, {});
  assert.match(html, /Alfa skipped 1 page\(s\) that were too large/);
  assert.match(html, /engine limitation, not a clean result/);
});

test('recurring patterns: required patterns in the main table, AAA and best practice only under Beyond the requirements', () => {
  const wk = { week: '2026-W25', pagesScanned: 5, pagesAudited: 5, axe: { medianViolations: 1, pagesWithViolations: 1, pagesScanned: 5 }, alfa: { medianFailures: 0, pagesWithFailures: 0, pagesScanned: 5 } };
  const bug = (pattern_id, rule_label, tier, wcag_sc, wcag_level) => ({
    pattern_id, rule_label, severity: 'moderate', likely_source: 'template', frequency: { pages_affected: 40 },
    conformance_tier: tier, wcag_sc, wcag_version: '2.0', wcag_level, _week: '2026-W25',
  });
  const bugs = [bug('p-contrast', 'Text has minimum contrast', 'legal', '1.4.3', 'AA'), bug('p-enhanced', 'Text has enhanced contrast', 'aspirational', '1.4.6', 'AAA')];
  const site = (domain) => ({ target: { domain, key: domain }, series: [wk], diffs: {}, bugs, windowSummary: wk });
  const html = renderIndex([site('a.gov.uk'), site('b.gov.uk')]);
  const section = html.slice(html.indexOf('id="h-patterns"'), html.indexOf('</section>', html.indexOf('id="h-patterns"')));
  const [main, beyond] = section.split('<details>');
  assert.match(main, /Text has minimum contrast/);
  assert.match(main, /Legally required/, 'the requirement is shown as text');
  assert.doesNotMatch(main, /Text has enhanced contrast/, 'AAA is never listed with requirements');
  assert.match(beyond, /<summary>Beyond the requirements: 1 AAA and best-practice patterns on two or more sites<\/summary>/);
  assert.match(beyond, /Text has enhanced contrast[\s\S]*Aspirational \(AAA\)/);
});

test('Lighthouse recommendations: metrics stay out (even from older summaries) and backticked code renders as code', () => {
  const recommendations = [
    { id: 'unused-javascript', category: 'performance', title: 'Reduce unused JavaScript', pages: 9, savingsBytes: 1000, savingsMs: 300 },
    { id: 'largest-contentful-paint', category: 'performance', title: 'Largest Contentful Paint', pages: 9 },
    { id: 'cumulative-layout-shift', category: 'agentic-browsing', title: 'Cumulative Layout Shift', pages: 5 },
    { id: 'ard-schema', category: 'agentic-browsing', title: '`ai-catalog.json` schema is valid', pages: 9 },
  ];
  const wk = { week: '2026-W25', pagesScanned: 9, pagesAudited: 9, axe: { medianViolations: 1, pagesWithViolations: 1, pagesScanned: 9 }, alfa: { medianFailures: 0, pagesWithFailures: 0, pagesScanned: 9 }, lighthouse: { recommendations } };
  const site = (domain) => ({ target: { domain, key: domain }, series: [wk], diffs: {}, bugs: [], windowSummary: wk });
  const html = renderIndex([site('a.gov.uk'), site('b.gov.uk')]);
  const section = html.slice(html.indexOf('id="h-lhfleet"'), html.indexOf('</section>', html.indexOf('id="h-lhfleet"')));
  assert.match(section, /Reduce unused JavaScript/);
  assert.doesNotMatch(section, /Largest Contentful Paint|Cumulative Layout Shift/, 'metrics are not recommendations');
  assert.match(section, /<code>ai-catalog\.json<\/code> schema is valid/);
  assert.doesNotMatch(section, /`/, 'no raw Markdown backticks');
});

test('renderDomainReport shows matched-page deltas and marks a non-comparable engine', () => {
  const target = { key: 'www.example.gov', domain: 'www.example.gov' };
  const prev = {
    week: '2026-W24',
    pagesScanned: 20,
    pagesAudited: 20,
    generatedAt: '2026-06-08T00:00:00.000Z',
    axe: { medianViolations: 3, pagesScanned: 20, pagesWithViolations: 7, rules: { 'image-alt': { pages: 2 } } },
    alfa: { medianFailures: 10, pagesScanned: 9, pagesWithFailures: 2, rules: {} },
  };
  const summary = {
    ...prev,
    week: '2026-W25',
    generatedAt: '2026-06-15T00:00:00.000Z',
    axe: { medianViolations: 4, pagesScanned: 21, pagesWithViolations: 8, rules: { 'image-alt': { pages: 3 }, 'link-name': { pages: 1 } } },
    comparison: {
      schema_version: 'weekly-comparison/1',
      week: '2026-W25',
      previous_week: '2026-W24',
      coverage: {
        previous: {
          pages_attempted: 20, pages_succeeded: 20, pages_scanned: 20, pages_audited: 20,
          engine_completed: { axe: 20, alfa: 9 }, engine_skipped: {}, skip_reasons: {},
          blocked_pages: 0, robots_skipped: 0, error_statuses: {},
        },
        current: {
          pages_attempted: 21, pages_succeeded: 21, pages_scanned: 21, pages_audited: 21,
          engine_completed: { axe: 21, alfa: 0 }, engine_skipped: { alfa: 9 },
          skip_reasons: { alfa: { 'page-too-large': 9 } },
          blocked_pages: 0, robots_skipped: 0, error_statuses: {},
        },
        missing_urls: { count: 2, sample: ['https://www.example.gov/old'] },
        new_urls: 3,
      },
      engines: {
        axe: {
          status: 'comparable', reason: null, matched_pages: 11, previous_completed: 20, current_completed: 21,
          previous_versions: ['4.12.0'], current_versions: ['4.12.0'], version_status: 'same',
          metrics: {
            median_findings: { previous: 3, current: 4, delta: 1 },
            pages_with_findings: { previous: 7, current: 8, delta: 1 },
          },
          rule_changes: { appeared: ['link-name'], resolved: [], changed: [{ id: 'image-alt', pagesBefore: 2, pagesAfter: 3 }] },
        },
        alfa: {
          status: 'not_comparable', reason: 'no_current_results', matched_pages: 0,
          previous_completed: 9, current_completed: 0,
          previous_versions: ['0.84.0'], current_versions: [], version_status: 'unknown',
          metrics: null, rule_changes: null,
        },
      },
    },
  };
  const series = [prev, summary];
  const html = renderDomainReport(target, summary, prev, null, series, [], { byRule: {}, bugsAll: null });

  assert.match(html, /Comparable accessibility change/);
  assert.match(html, /11 matched page\(s\); engine version 4\.12\.0 unchanged/);
  assert.match(html, /Alfa — not comparable/);
  assert.match(html, /no completed result this week/);
  assert.match(html, /Matched-page accessibility results, 2026-W24 to 2026-W25/);
  assert.match(html, /Median axe violations \/ page[\s\S]*?\+1 worse/);
  assert.match(html, /Changes since 2026-W24/);
  assert.match(html, /link-name<\/code> appeared on a matched page/);
  assert.doesNotMatch(html, /appeared this week/, 'the old whole-cohort rule change wording is gone');

  const withoutComparison = renderDomainReport(target, { ...prev, week: '2026-W25' }, prev, null, [prev, { ...prev, week: '2026-W25' }], [], { byRule: {}, bugsAll: null });
  assert.match(withoutComparison, /Not comparable: no matched-page comparison was recorded for this week/);
});

test('accessibility page links the opt-in EARL 1.0 export without requiring JavaScript', () => {
  const target = { key: 'example.org', domain: 'example.org' };
  const summary = {
    week: '2026-W02', pagesScanned: 2, pagesAudited: 2,
    axe: { version: '4.14.0', pagesScanned: 2, rules: {} },
    alfa: { version: '0.117.0', pagesScanned: 1, rules: {} },
  };
  const html = renderAccessibilityPage(target, summary, [], { byRule: {}, bugsAll: null }, {
    keyPages: [],
    earlExport: { jsonld: 'earl.jsonld', coverage: 'earl-coverage.json', status: 'partial', assertionCount: 10 },
  });
  assert.match(html, /href="earl\.jsonld" download>Download EARL 1\.0 JSON-LD</);
  assert.match(html, /href="earl-coverage\.json" download>Download the coverage manifest</);
  assert.match(html, /not a conformance claim/);
  assert.match(html, /10 explicit observation assertion/);
  assert.match(html, /Coverage status: partial/);
  assert.match(html, /an absent result is not a pass/);

  const without = renderAccessibilityPage(target, summary, [], { byRule: {}, bugsAll: null }, { keyPages: [] });
  assert.doesNotMatch(without, /Download EARL 1\.0 JSON-LD/);
  assert.doesNotMatch(without, /coverage manifest/);

  const failed = renderAccessibilityPage(target, summary, [], { byRule: {}, bugsAll: null }, {
    keyPages: [], earlExport: { failed: true },
  });
  assert.match(failed, /EARL export failed for this week/);
  assert.match(failed, /normal report is unaffected/);
  assert.doesNotMatch(failed, /href="earl\.jsonld"/);
});
