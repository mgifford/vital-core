#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, loadProfile, applyProfile, DIRS, DEFAULT_SPELLING_LOCALE } from './lib/config.js';
import { isoWeek, compareWeeks, weekToDateStamp } from './lib/week.js';
const filePfx = (domain, week) => `${domain}_${weekToDateStamp(week)}`;
import { renderDomainReport, renderIndex, writeAsset, setSustainabilityMetric, setInteractiveCharts, setLocale, setReportLanguages, renderLighthousePage, renderReadabilityPage, renderTechPage, renderArchivePage, renderAccessibilityPage, renderExplorerPage, renderStandardsPage, renderSecurityPage, renderErrorsPage, renderImagesPage, renderPdfsPage, renderTechFindingsPage, renderThirdPartyPage, renderUrlLookup, renderHistoryPage, renderArchiveEvidencePage, redirectStub, PAGE_REDIRECTS } from './report-html.js';
import { buildBugReports, bugReportsMarkdown } from './lib/bug-report.js';
import { summarizeEvidenceCoverage } from './lib/evidence-coverage.js';
import { buildWeekComparison, WEEK_COMPARISON_SCHEMA } from './lib/week-comparison.js';
import { loadPriorityUrls } from './lib/top-tasks.js';
import { loadFindings, saveFindings, updateFindings } from './lib/findings.js';
import { weekDeltas, severityBurndown, streaks, deltaSeries } from './lib/progress.js';
import { loadPdfLedger, pdfReportView } from './lib/pdf-audit.js';
import { writeCsvs, writeBugsCsv, writeErrorsCsv, writeResourceCsv, writeLighthouseCsv, writeLighthouseJson, writeReadabilityCsv, writeSpellingCsv, writeAcronymsCsv, writeTechCsv, writeImagesCsv, writePdfsCsv, writeThirdPartyCsv, writePriorityPages, writeComponentClusterCsvs, writeTrendsCsv, writeRegionCsv } from './lib/csv.js';
import { buildConsensus } from './lib/consensus.js';
import { buildPerformanceInvestigations } from './lib/performance-investigations.js';
import { loadInventory, saveInventory, updateInventory, inventorySummary } from './lib/inventory.js';
import { resolvePageRecord } from './lib/page-records.js';
import { scoreFor } from './lib/score.js';
import { loadResourceLedger, saveResourceLedger, updateResourceLedger } from './lib/resource-ledger.js';
import { loadLinkLedger, saveLinkLedger, updateLinkLedger } from './lib/link-ledger.js';
import { buildCooccurrence, rankAssociations } from './lib/tech-findings.js';
import { rollupThirdParty } from './lib/third-party-rollup.js';
import { loadThirdPartyLedger, saveThirdPartyLedger, updateThirdPartyLedger } from './lib/third-party-ledger.js';
import { buildAiFindings } from './lib/ai-findings.js';
import { applyFindingPolicy } from './lib/finding-policy.js';
import { buildIndexEntry, buildSnapshot, buildWeekFindings, writeApiFiles } from './lib/api-writer.js';
import { readArchiveIndex, withArchiveState, writeArchiveApi } from './lib/retention-archive-index.js';
import { syncObservationsFromRecords, observationSummary as summarizeObservations } from './lib/observations.js';
import { filterBugsByExclusion } from './report-html.js';
import { redactBugs } from './lib/api-redact.js';
import { condenseInstance, MAX_RULE_INSTANCES, pickBrowserContext } from './lib/element-evidence.js';
import { buildComponentGroups, buildRegionGroups, buildWidgetGroups, findingsFromRules } from './lib/region-groups.js';
import { buildUrlIndex, writeUrlIndex } from './lib/url-index.js';
import { assessAccess, withoutBlockedAudits } from './lib/access.js';
import { omitHeavyLists, trendSeries } from './lib/trend.js';
import { withCurrentGovernmentCheck } from './engines/security.js';
import { buildLlmsTxt } from './lib/llms-txt.js';
import { writeApiCatalog } from './lib/api-catalog.js';
import { LH_METRIC_AUDITS } from './engines/lighthouse.js';
import { summarizeDistribution } from './lib/distribution.js';
import { writeAcrYaml } from './lib/acr.js';
import { writeWcagEmReport } from './lib/wcag-em.js';
import { sanitizeBugEvidence } from './lib/finding-reporting.js';
import { computeTrainingPriorities } from './lib/training-priorities.js';
import { isAvailable as ollamaAvailable, chat as ollamaChat, detectModel as ollamaDetectModel } from './lib/ollama.js';
import { createClusterTracker } from './lib/component-clusters.js';
import { createSharedComponentTracker, actionIdsOutsideComponents } from './lib/shared-components.js';
import { createPageFamilyTracker } from './lib/page-families.js';
import { buildEarlExport, writeEarlArtifacts } from './lib/earl-export.js';
import { currentEarlLink, loadEarlExportInput, removeEarlArtifacts } from './lib/earl-export-source.js';
import { ratesFor } from './lib/sampling.js';

// Fixed tolerance band (in percentage points) for rate-based diff comparisons.
// Same value used by deriveTrend() in ai-findings.js so the two views agree.
const DIFF_TOLERANCE_PP = 0.02;

/**
 * Pure function of the data/ directory. Idempotent: run it as many
 * times as you like, the output is the same. No database, no cache,
 * no fallback path that can diverge.
 *
 * Produces:
 *   data/<domain>/<week>/summary.json   (committed; survives page-detail pruning)
 *   docs/index.html                     (dashboard)
 *   docs/reports/<domain>/<week>/index.html
 *   docs/data/<domain>/weekly.json      (trend series for anyone to reuse)
 */

const MAX_AFFECTED_PAGES = 5000; // full affected-page list cap per rule (for CSV)
const MAX_RESOURCE_EXAMPLE_PAGES = 5; // source pages kept per resource (issue #217)

// VITAL_PROFILE (optional) scopes the build to one deployment profile —
// a subset of targets + report branding (config/profiles/<name>.yml). Unset
// means the full site with default branding: the GitHub Pages behavior,
// unchanged. See config/profiles/README.md.
const profile = loadProfile(process.env.VITAL_PROFILE);
const config = applyProfile(loadConfig(), profile);
if (profile) console.log(`Building profile "${profile.name}" (${config.targets.length} targets).`);
setSustainabilityMetric(config.sustainabilityMetric);
setInteractiveCharts(config.interactiveCharts);
fs.mkdirSync(DIRS.docs, { recursive: true });

// Bugs fed into the static JSON API must honor the same render-time
// url_exclude_patterns baseline the HTML report applies (parity), and must have
// their URLs redacted before publication (fragments stripped, sensitive query
// values [REDACTED]) — issue #136. The scan-time url_exclude filter already
// dropped whole excluded pages before fetch; this is the second and third
// layers for the API surface.
function apiBugsFor(target, bugs) {
  const filtered = filterBugsByExclusion(bugs, target.url_exclude_patterns ?? []);
  return redactBugs(filtered, { denyParams: target.api_redact_params ?? [] })
    .map((bug) => sanitizeBugEvidence(bug, { denyParams: target.api_redact_params ?? [] }));
}

const dashboard = [];
// Configured targets with no page data yet, with their access status from
// run logs, so the dashboard can say why instead of leaving them out.
const unscanned = [];
const apiIndexEntries = [];
const apiSnapshots = [];
const apiWeekFindings = [];
const urlLookupDomains = [];
const archiveIndexes = [];

for (const target of config.targets) {
  const domainDir = path.join(DIRS.data, target.key);
  if (!fs.existsSync(domainDir)) {
    if (!target.unlisted) unscanned.push({ target, access: assessAccess() });
    continue;
  }
  const reporting = target.reporting ?? {};
  const earlConfig = target.earlExport ?? { enabled: false, week: null, maxAssertions: 10000 };
  const keyPages = reporting.include_key_page_issues ? loadPriorityUrls(target) : [];
  const archiveIndex = withArchiveState(readArchiveIndex(domainDir, target.key));
  const archiveByWeek = new Map(archiveIndex.archives.map((entry) => [entry.week, entry]));

  const weeks = fs.readdirSync(domainDir).filter((w) => /^\d{4}-W\d{2}$/.test(w)).sort(compareWeeks);
  const series = [];
  let previousCompared = null;

  for (const week of weeks) {
    const summaryPath = path.join(domainDir, week, 'summary.json');
    const pagesDir = path.join(domainDir, week, 'pages');
    const loadedRecords = fs.existsSync(pagesDir)
      ? fs.readdirSync(pagesDir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => resolvePageRecord(domainDir, JSON.parse(fs.readFileSync(path.join(pagesDir, f), 'utf8'))))
      : null;
    const summary = summarizeWeek(target, week, series[series.length - 1] ?? null, loadedRecords);
    if (summary) {
      const currentRecords = loadedRecords ? withoutBlockedAudits(loadedRecords) : null;
      if (currentRecords) {
        // When the previous week's page detail has been pruned, keep a
        // comparison computed while that detail still existed.
        let storedComparison = null;
        if (previousCompared && previousCompared.records == null && fs.existsSync(summaryPath)) {
          try {
            storedComparison = JSON.parse(fs.readFileSync(summaryPath, 'utf8')).comparison;
          } catch { /* an unreadable old summary is simply recomputed as not comparable */ }
        }
        summary.comparison = storedComparison?.schema_version === WEEK_COMPARISON_SCHEMA
          ? storedComparison
          : buildWeekComparison({
            week,
            previousWeek: previousCompared?.week ?? null,
            previousRecords: previousCompared?.records ?? null,
            previousSummary: previousCompared?.summary ?? null,
            currentRecords,
            currentSummary: summary,
          });
      }
      summary.evidenceCoverage = summarizeEvidenceCoverage(summary);
      series.push(summary);
      previousCompared = { week, summary, records: currentRecords };
      // The region CSV is written later, but its name is deterministic, so
      // record it here: summary.json is written below and a pruned week must
      // still link to the export it shipped with.
      if (summary.regions) summary.regions.csv = `${filePfx(target.domain, week)}_regions.csv`;
      // summarizeRecords() stamps a fresh generatedAt on every call, even
      // for weeks whose underlying page data hasn't changed since the last
      // run (aggregate.js recomputes ALL retained weeks every run, not just
      // the current one). Committing that unconditionally re-writes every
      // retained week's summary.json daily forever, even when nothing else
      // differs — compare content ignoring generatedAt and skip the write
      // (and the timestamp bump) when nothing real changed.
      const nextJson = JSON.stringify(summary, (k, v) => (k === 'generatedAt' ? undefined : omitHeavyLists(k, v)), 1);
      const prevJson = fs.existsSync(summaryPath)
        ? JSON.stringify(JSON.parse(fs.readFileSync(summaryPath, 'utf8')), (k, v) => (k === 'generatedAt' ? undefined : omitHeavyLists(k, v)), 1)
        : null;
      if (nextJson !== prevJson) {
        fs.writeFileSync(
          summaryPath,
          JSON.stringify(summary, omitHeavyLists, 1)
        );
      }
    }
  }
  if (series.length === 0) {
    const lastWeek = weeks[weeks.length - 1];
    if (!target.unlisted) unscanned.push({ target, access: assessAccess({ runs: lastWeek ? readRunLogs(path.join(domainDir, lastWeek, 'runs')) : [] }) });
    continue;
  }

  // Rolling site inventory: last-known status for every URL ever scanned.
  // Updated incrementally from each retained week's page records (older
  // weeks may already be pruned, but their results persist in inventory).
  const inventory = loadInventory(target.key, target.domain);
  const observationRecords = [];
  for (const week of weeks) {
    const pagesDir = path.join(domainDir, week, 'pages');
    if (!fs.existsSync(pagesDir)) continue;
    const records = fs.readdirSync(pagesDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => resolvePageRecord(domainDir, JSON.parse(fs.readFileSync(path.join(pagesDir, f), 'utf8'))));
    observationRecords.push(...records);
    updateInventory(inventory, week, withoutBlockedAudits(records));
  }
  saveInventory(target.key, inventory);
  const observationIndex = syncObservationsFromRecords(target.key, target.domain, observationRecords);
  const observationSummary = summarizeObservations(observationIndex, {
    now: new Date(),
    staleDays: Math.max(7, (target.retentionPolicy?.live?.weeks ?? 2) * 7),
  });
  const invSummary = inventorySummary(inventory, series[series.length - 1].week);

  // Week-over-week diffs between consecutive summaries.
  const diffs = {};
  for (let i = 1; i < series.length; i++) {
    diffs[series[i].week] = diffWeeks(series[i - 1], series[i]);
  }

  // Machine-readable trend series (JSON + a flat CSV counterpart for the
  // History & Trends page).
  const dataOut = path.join(DIRS.docs, 'data', target.key);
  fs.mkdirSync(dataOut, { recursive: true });
  const trend = trendSeries(series);
  fs.writeFileSync(path.join(dataOut, 'weekly.json'), JSON.stringify({ domain: target.domain, series: trend, diffs }, null, 1));
  writeTrendsCsv(dataOut, series);

  // Findings ledger: first/last-seen per unique finding (pattern_id),
  // accumulated across the domain's whole history. Rebuilt from scratch
  // each aggregate run (idempotent) by replaying weeks oldest-first.
  const ledger = loadFindings(target.key, target.domain);
  ledger.findings = {}; // recompute deterministically from retained weeks
  // Resource inventory ledger (PDFs, docs, iframes, media) — same pattern.
  const resLedger = loadResourceLedger(target.key, target.domain);
  resLedger.resources = {};
  // Broken-link ledger — accumulated across whole history.
  const linkLedger = loadLinkLedger(target.key, target.domain);
  linkLedger.links = {};
  // Third-party vendor ledger — first/last-seen per vendor across history.
  const tpLedger = loadThirdPartyLedger(target.key, target.domain);
  tpLedger.vendors = {}; // recompute deterministically from retained weeks

  // Human reports + structured bug reports (Markdown, JSON, and inline HTML).
  let latestBugs = []; // latest week's bugs, for the fleet-wide worst-offenders view
  let latestPolicySummary = null;
  for (let i = 0; i < series.length; i++) {
    const summary = series[i];
    const prev = i > 0 ? series[i - 1] : null;
    const rawBugs = buildBugReports(target, summary);
    const policyResult = applyFindingPolicy(target.findingPolicy, rawBugs);
    const bugs = policyResult.bugs;
    const reportBugs = policyResult.reportBugs;

    // Build the set of page URLs covered by any engine in the PREVIOUS week.
    // Used by updateFindings() to detect coverage-expansion false positives: a
    // finding that only appears on pages not present in the previous sample is
    // not genuinely new.  We use the union of all per-rule affectedPages arrays
    // (pages with ≥1 violation) plus the in-memory pagesWithAxe/AlfaList (only
    // available for non-pruned weeks).  This is a conservative subset of "all
    // pages checked" — pages the engine ran on but found clean won't be here —
    // so we only suppress "new" when we can positively confirm coverage expansion.
    let prevCoveredUrls = null;
    if (prev) {
      const urlSet = new Set();
      for (const rules of [prev.axe?.rules, prev.alfa?.rules]) {
        for (const rule of Object.values(rules ?? {})) {
          for (const p of rule.affectedPages ?? []) urlSet.add(p.url);
        }
      }
      for (const url of prev.pagesWithAxeList ?? []) urlSet.add(url);
      for (const url of prev.pagesWithAlfaList ?? []) urlSet.add(url);
      if (urlSet.size > 0) prevCoveredUrls = urlSet;
    }

    // Symmetric case (issue #222): the set of page URLs covered by any engine
    // THIS week. Used by updateFindings() to detect coverage-lost false
    // "fixed" signals — a finding that disappears only because its pages were
    // never re-checked this week is not a confirmed fix. Same conservative
    // subset logic as prevCoveredUrls above, just read from the current week.
    let thisWeekCoveredUrls = null;
    {
      const urlSet = new Set();
      for (const rules of [summary.axe?.rules, summary.alfa?.rules]) {
        for (const rule of Object.values(rules ?? {})) {
          for (const p of rule.affectedPages ?? []) urlSet.add(p.url);
        }
      }
      for (const url of summary.pagesWithAxeList ?? []) urlSet.add(url);
      for (const url of summary.pagesWithAlfaList ?? []) urlSet.add(url);
      if (urlSet.size > 0) thisWeekCoveredUrls = urlSet;
    }

    // Update the ledger for this week and annotate each bug with its
    // first/last-seen history.
    const history = updateFindings(ledger, summary.week, reportBugs, { prevCoveredUrls, thisWeekCoveredUrls, prevWeek: prev?.week ?? null });
    for (const b of reportBugs) {
      const h = history[b.pattern_id];
      if (h) {
        b.first_seen = h.firstSeen;
        b.last_seen = h.lastSeen;
        b.weeks_seen = h.weeksSeen;
      }
    }
    // Finding-level new/fixed/regressed for the Layer-1 landing page. Computed
    // after updateFindings so the ledger reflects state through this week.
    const progress = weekDeltas(ledger, summary.week, prev?.week ?? null);
    // Progress panel: open-finding burndown over the weeks known so far (the
    // ledger has no future weeks yet), and clean-week streaks from it.
    const weeksSoFar = series.slice(0, i + 1).map((s) => s.week);
    progress.burndown = severityBurndown(ledger, weeksSoFar);
    progress.streaks = streaks(progress.burndown);
    progress.deltaSeries = deltaSeries(ledger, weeksSoFar);
    if (reportBugs.length) {
      const apiBugs = apiBugsFor(target, reportBugs);
      if (apiBugs.length) {
        apiWeekFindings.push({ key: target.key, week: summary.week, data: buildWeekFindings(target, summary, apiBugs, ledger.findings) });
      }
    }

    const repDir = path.join(DIRS.docs, 'reports', target.key, summary.week);
    fs.mkdirSync(repDir, { recursive: true });

    // Opt-in EARL 1.0 JSON-LD export (issue #401). It reads the same pinned
    // page records as the report, never the summary counters alone, and is
    // generated for the configured week only (latest week when no week is
    // pinned). The normal report succeeds or fails independently of it.
    let earlLink = null;
    const earlForWeek = earlConfig.enabled &&
      (earlConfig.week ? earlConfig.week === summary.week : i === series.length - 1);
    if (earlForWeek) {
      try {
        const earlInput = loadEarlExportInput({ target, week: summary.week });
        const earl = buildEarlExport({
          target,
          week: summary.week,
          requestedWeek: summary.week,
          // Use the stored summary's generatedAt as lineage. This run's
          // in-memory generatedAt changes even when an unchanged summary.json
          // was intentionally not rewritten.
          summary: earlInput.summary ?? summary,
          records: earlInput.records,
          runs: earlInput.runs,
          sampling: ratesFor(config, target),
          generatedAt: new Date().toISOString(),
          maxAssertions: earlConfig.maxAssertions,
          bugs: reportBugs,
          profile: profile?.name ?? null,
          redactParams: target.api_redact_params ?? [],
        });
        writeEarlArtifacts(repDir, earl);
        earlLink = {
          jsonld: 'earl.jsonld',
          coverage: 'earl-coverage.json',
          status: earl.coverage.status,
          statusReasons: earl.coverage.statusReasons,
          assertionCount: earl.coverage.counts.assertions,
          synthetic: false,
        };
      } catch (error) {
        console.warn(`[earl-export] ${target.key} ${summary.week}: ${error?.message ?? error}`);
        removeEarlArtifacts(repDir);
        earlLink = { failed: true, error: String(error?.message ?? error).slice(0, 200) };
      }
    } else {
      // A standalone export may already sit beside the report. Link it only
      // when its lineage matches this data snapshot; remove a stale one.
      if (fs.existsSync(path.join(repDir, 'earl-coverage.json'))) {
        let existing = null;
        try {
          const existingInput = loadEarlExportInput({ target, week: summary.week });
          existing = currentEarlLink(repDir, {
            target,
            week: summary.week,
            records: existingInput.records ?? [],
          });
        } catch {
          existing = null;
        }
        if (existing) earlLink = existing;
        else removeEarlArtifacts(repDir);
      }
    }

    // Historical screenshots are captured into data/; copy only the files the
    // week's findings reference into the published report directory.
    const screenshotNames = new Set();
    for (const bug of reportBugs) {
      for (const example of bug.examples ?? []) {
        if (example.screenshot?.available && example.screenshot.file_name) screenshotNames.add(example.screenshot.file_name);
      }
    }
    if (screenshotNames.size) {
      const srcDir = path.join(DIRS.data, target.key, summary.week, 'screenshots');
      const dstDir = path.join(repDir, 'screenshots');
      fs.mkdirSync(dstDir, { recursive: true });
      for (const name of screenshotNames) {
        const src = path.join(srcDir, name);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dstDir, name));
      }
    }

    // CSVs of affected pages, then link each bug to its per-rule CSV.
    const csvLinks = writeCsvs(repDir, summary);
    const clusterCsvLinks = writeComponentClusterCsvs(repDir, summary);
    for (const b of reportBugs) {
      b.affected_pages_csv = csvLinks.byRule[`${b.engine_key}:${b.rule_id}`] ?? null;
    }

    // Flat bugs.csv: all findings in one spreadsheet-friendly file.
    // Written after affected_pages_csv is set on each bug so the links are included.
    csvLinks.bugsAll = writeBugsCsv(repDir, target.domain, summary.week,
      reportBugs.map((bug) => sanitizeBugEvidence(bug, { denyParams: target.api_redact_params ?? [] })));
    // Broken-link ledger: track first/last-seen and weeks-broken per URL,
    // then annotate summary entries so the errors page can show history.
    if (summary.linkCheck?.broken?.length) {
      const annotated = updateLinkLedger(linkLedger, summary.week, summary.linkCheck.broken);
      summary.linkCheck.broken = annotated;
    }
    // Third-party vendor ledger: annotate vendors with first/last-seen so the
    // report can flag ones new this week.
    if (summary.thirdParty?.vendors?.length) {
      summary.thirdParty.vendors = updateThirdPartyLedger(tpLedger, summary.week, summary.thirdParty.vendors);
    }

    // Broken links + error pages CSV.
    csvLinks.errorsAll = writeErrorsCsv(repDir, target.domain, summary.week, summary);

    // Resource inventory: update the ledger, mark which are new this week,
    // and write a resources CSV.
    const newResources = summary.resources
      ? updateResourceLedger(resLedger, summary.week, summary.resources.list)
      : [];
    if (summary.resources) {
      summary.resources.newThisWeek = newResources;
      summary.resources.csv = writeResourceCsv(repDir, target.domain, summary.week, summary.resources, resLedger);
    }

    // Evidence CSVs: Lighthouse per-page, readability per-page, spelling.
    const lhCsv = writeLighthouseCsv(repDir, target.domain, summary.week, summary.lighthouse);
    const lhJson = writeLighthouseJson(repDir, target.domain, summary.week, summary.generatedAt, summary.lighthouse);
    const readabilityCsv = writeReadabilityCsv(repDir, target.domain, summary.week, summary.plainLanguage?.pageRows);
    const spellingCsv = writeSpellingCsv(repDir, target.domain, summary.week, summary.plainLanguage?.topMisspellings);
    const acronymsCsv = writeAcronymsCsv(repDir, target.domain, summary.week, summary.plainLanguage?.topUnexplainedAcronyms);
    if (summary.lighthouse) {
      summary.lighthouse.csv = lhCsv;
      summary.lighthouse.json = lhJson;
    }

    // Priority pages: cross-engine view ranked by composite a11y+perf score.
    const priorityPages = writePriorityPages(
      repDir, target.domain, summary.week, summary.generatedAt,
      reportBugs, summary.lighthouse?.pageDetail ?? [], summary.pagesScanned
    );
    if (priorityPages.csv) summary.priorityPagesCsv = priorityPages.csv;
    if (priorityPages.json) summary.priorityPagesJson = priorityPages.json;
    if (summary.plainLanguage) {
      summary.plainLanguage.readabilityCsv = readabilityCsv;
      summary.plainLanguage.spellingCsv = spellingCsv;
      summary.plainLanguage.acronymsCsv = acronymsCsv;
      // JSON downloads for spelling + acronyms (word/acronym, pages, examples).
      const pl = summary.plainLanguage;
      const pfx = filePfx(target.domain, summary.week);
      if (pl.topMisspellings?.length) {
        const spellingJsonName = `${pfx}_spelling.json`;
        fs.writeFileSync(path.join(repDir, spellingJsonName),
          JSON.stringify({ domain: target.domain, week: summary.week, generatedAt: summary.generatedAt, misspellings: pl.topMisspellings }, null, 1));
        pl.spellingJson = spellingJsonName;
      }
      if (pl.topUnexplainedAcronyms?.length) {
        const acronymsJsonName = `${pfx}_acronyms.json`;
        fs.writeFileSync(path.join(repDir, acronymsJsonName),
          JSON.stringify({ domain: target.domain, week: summary.week, generatedAt: summary.generatedAt, acronyms: pl.topUnexplainedAcronyms }, null, 1));
        pl.acronymsJson = acronymsJsonName;
      }
    }

    // Every sub-page is written for every week, so the shared subnav is
    // identical on every domain and every week — no missing tabs, no 404s. A
    // criterion with no data this week renders a clear empty-state page. CSV/
    // JSON downloads are still only written when there's data to put in them.

    // Pre-compute prefixed filenames so HTML links are correct before the files are written.
    const pfx2 = filePfx(target.domain, summary.week);
    const bugsJsonName = `${pfx2}_bugs.json`;
    const aiJsonName = `${pfx2}_ai-findings.json`;

    // Evaluation artifact — OpenACR for procurement (US default), or a
    // WCAG-EM-aligned automated pre-assessment for website evaluations. Written
    // before the accessibility page so the download link is available.
    const ar = target.evaluationReport ?? 'openacr';
    const acrResult = ar === 'wcag-em' ? null : writeAcrYaml(repDir, target, summary, summary.week);
    const wcagEmResult = ar === 'openacr' ? null : writeWcagEmReport(repDir, target, summary, summary.week);

    // Training priorities: top WCAG SCs by pages affected, with optional Ollama advice.
    const trainingPriorities = computeTrainingPriorities(reportBugs);
    let trainingAdvice = null;
    if (trainingPriorities.length > 0 && await ollamaAvailable()) {
      const model = await ollamaDetectModel();
      const topList = trainingPriorities.map((p, i) =>
        `${i + 1}. ${p.label} (SC ${p.wcag_sc})${p.component_inconsistency ? ' — component inconsistency across multiple elements' : ''}`
      ).join('\n');
      trainingAdvice = await ollamaChat(
        `You are helping an accessibility trainer at a government agency. The top WCAG issues found on the site are:\n${topList}\n\nWrite a short (3–5 sentence) training recommendation for the web team, focusing on practical steps for the most impactful issue. Plain English, no jargon.`,
        model
      );
    }

    // Locale-independent artifacts (CSVs, side JSON) — computed once, then the
    // HTML pages below are rendered per configured language.
    const techCsv = summary.tech?.length ? writeTechCsv(repDir, target.domain, summary.week, summary.tech) : null;
    if (summary.tech?.length) {
      const techJsonName = `${pfx2}_tech.json`;
      fs.writeFileSync(path.join(repDir, techJsonName),
        JSON.stringify({ domain: target.domain, week: summary.week, generatedAt: summary.generatedAt, pagesScanned: summary.pagesScanned, technologies: summary.tech }, null, 1));
      summary.techJson = techJsonName;
    }
    const tpCsv = summary.thirdParty?.vendors?.length ? writeThirdPartyCsv(repDir, target.domain, summary.week, summary) : null;
    // Region grouping is sample-based; the CSV is the complete grouped export.
    if (summary.regions) {
      const regionCsv = writeRegionCsv(repDir, target.domain, summary.week, summary.regions);
      if (regionCsv) summary.regions.csv = regionCsv;
    }
    const imagesCsv = summary.images?.imageRows?.length ? writeImagesCsv(repDir, target.domain, summary.week, summary) : null;
    // Deduplicated image inventory as JSON (src, alt, bytes, occurrences,
    // alt-text verdict, example pages).
    if (summary.images?.uniqueImageList?.length) {
      const imagesJsonName = `${pfx2}_images.json`;
      fs.writeFileSync(
        path.join(repDir, imagesJsonName),
        JSON.stringify({ domain: target.domain, week: summary.week, generatedAt: summary.generatedAt, images: summary.images.uniqueImageList }, null, 1)
      );
      summary.imagesJson = imagesJsonName;
    }

    // inventory totals only make sense on the latest week's report.
    const isLatest = i === series.length - 1;
    let pdfView = null;
    let pdfCsv = null;
    if (isLatest) {
      latestBugs = reportBugs.map((b) => ({ ...b, _week: summary.week }));
      latestPolicySummary = policyResult.suppressionSummary;
      // PDF results describe each PDF as last checked, so only the latest
      // week shows them; resLedger already holds this week's inventory.
      pdfView = pdfReportView(resLedger.resources, loadPdfLedger(target.key, target.domain), target.domain, { enabled: target.pdfAudit?.enabled });
      pdfCsv = writePdfsCsv(repDir, target.domain, summary.week, pdfView);
    }

    // Render the configured languages. Sustainability (sustainable-web-output):
    // non-default languages are built only for the LATEST week — the most-viewed
    // one — so archived weeks aren't multiplied N× on disk and in the Pages
    // artifact for pages almost nobody revisits. Older weeks stay English at the
    // canonical paths; a non-English reader who navigates back simply sees
    // English there (graceful fallback, and — being single-language — those
    // pages emit no ?lang/hreflang runtime, so nothing redirects to a missing
    // sibling). The default language owns the unsuffixed paths; others are
    // <page>-<loc>.html.
    const weekLanguages = isLatest ? target.languages : [target.defaultLanguage];
    for (const locale of weekLanguages) {
      setLocale(locale);
      setReportLanguages(weekLanguages, target.defaultLanguage, target.showLanguageSwitcher);
      const sfx = locale === target.defaultLanguage ? '' : `-${locale}`;
      // Accessibility (always has content — shows "no findings" when clean).
      const actions = summary.componentClusters?.top_actions ?? [];
      for (const a of actions) {
        a.affected_pages_csv = clusterCsvLinks[a.id] ?? null;
      }
      // Filenames are outcome-aligned (accessible/fast/findable/third-parties);
      // a redirect stub is written at each old basename below so existing deep
      // links keep working.
      // Finding Explorer: static index always; filters/detail need JavaScript.
      fs.writeFileSync(path.join(repDir, `explore${sfx}.html`), renderExplorerPage(target, summary, reportBugs, { bugsJson: bugsJsonName }));
      fs.writeFileSync(path.join(repDir, `accessible${sfx}.html`), renderAccessibilityPage(target, summary, reportBugs, csvLinks, {
        ...reporting, keyPages,
        earlExport: earlLink,
        priorityPagesCsv: priorityPages.csv,
        priorityPagesJson: priorityPages.json,
        bugsJson: bugsJsonName,
        aiJson: aiJsonName,
        policySummary: policyResult.suppressionSummary,
        clusterCsvLinks,
        acrYaml: acrResult?.path ?? null,
        wcagEm: wcagEmResult?.path ?? null,
        trainingPriorities,
        trainingAdvice,
      }, target.url_exclude_patterns ?? []));
      fs.writeFileSync(path.join(repDir, `standards${sfx}.html`), renderStandardsPage(target, summary));
      fs.writeFileSync(path.join(repDir, `security${sfx}.html`), renderSecurityPage(target, summary));
      fs.writeFileSync(path.join(repDir, `errors${sfx}.html`), renderErrorsPage(target, summary, csvLinks.errorsAll ?? null));
      fs.writeFileSync(path.join(repDir, `fast${sfx}.html`), renderLighthousePage(target, summary, lhCsv, lhJson, series));
      fs.writeFileSync(path.join(repDir, `findable${sfx}.html`), renderReadabilityPage(target, summary, readabilityCsv));
      fs.writeFileSync(path.join(repDir, `tech${sfx}.html`), renderTechPage(target, summary, techCsv));
      fs.writeFileSync(path.join(repDir, `tech-findings${sfx}.html`), renderTechFindingsPage(target, summary, reportBugs, target.url_exclude_patterns ?? []));
      fs.writeFileSync(path.join(repDir, `third-parties${sfx}.html`), renderThirdPartyPage(target, summary, tpCsv));
      fs.writeFileSync(path.join(repDir, `images${sfx}.html`), renderImagesPage(target, summary, imagesCsv));
      fs.writeFileSync(path.join(repDir, `pdfs${sfx}.html`), renderPdfsPage(target, summary, pdfView, pdfCsv));
      // History & Trends page (issue #180). Written for every week so the
      // subnav link resolves from any week's report.
      fs.writeFileSync(path.join(repDir, `history${sfx}.html`), renderHistoryPage(target, series, summary.week));
      // Archive page (all weeks). Written in each week folder so the subnav
      // "Archive" link resolves from any week's report.
      const archiveHtml = renderArchivePage(target, series, series[series.length - 1].week, archiveIndex, observationSummary);
      if (archiveHtml) fs.writeFileSync(path.join(repDir, `archive${sfx}.html`), archiveHtml);
      fs.writeFileSync(path.join(repDir, `evidence${sfx}.html`),
        renderArchiveEvidencePage(target, summary, archiveByWeek.get(summary.week) ?? null, series[series.length - 1].week));
      fs.writeFileSync(path.join(repDir, `index${sfx}.html`),
        renderDomainReport(target, summary, prev, diffs[summary.week] ?? null, series, reportBugs, csvLinks, isLatest ? invSummary : null, progress));
      // Redirect stubs at the pre-rename basenames (hash-preserving), for this
      // locale's suffix, so old bookmarks/pinned-issue links resolve.
      for (const [oldName, newName] of Object.entries(PAGE_REDIRECTS)) {
        fs.writeFileSync(path.join(repDir, `${oldName}${sfx}.html`), redirectStub(`${newName}${sfx}`, locale));
      }
    }
    setLocale(target.defaultLanguage);
    fs.writeFileSync(path.join(repDir, 'bugs.md'), bugReportsMarkdown(target, summary, reportBugs));
    fs.writeFileSync(
      path.join(repDir, bugsJsonName),
      JSON.stringify({
        domain: target.domain,
        week: summary.week,
        generatedAt: summary.generatedAt,
        reports: reportBugs.map((bug) => sanitizeBugEvidence(bug, { denyParams: target.api_redact_params ?? [] })),
        policy: { suppression: policyResult.suppressionSummary },
      }, null, 1)
    );

    // AI-oriented findings summary: compact, problem-focused, LLM-ready.
    // Intentionally excludes healthy pages; uses representative examples rather
    // than exhaustive lists. The existing bugs.json and domain.json are the
    // archival sources of truth and are not replaced.
    const aiDoc = await buildAiFindings(target, summary, reportBugs, ledger, series, invSummary, repDir);
    if (aiDoc) {
      const aiJson = JSON.stringify(aiDoc, null, 1);
      fs.writeFileSync(path.join(repDir, aiJsonName), aiJson);
      // Warn in the build log if the file is large (context-limit concern for LLMs).
      const kbSize = Math.round(aiJson.length / 1024);
      if (kbSize > 500) console.warn(`  [ai-findings] ${target.key} ${summary.week}: ${kbSize}KB — may exceed LLM context limits`);
    }
  }

  if (earlConfig.enabled && earlConfig.week && !series.some((entry) => entry.week === earlConfig.week)) {
    console.warn(`[earl-export] ${target.key}: configured week ${earlConfig.week} is not retained; no export was written`);
  }

  saveFindings(target.key, ledger);
  saveResourceLedger(target.key, resLedger);
  saveLinkLedger(target.key, linkLedger);
  saveThirdPartyLedger(target.key, tpLedger);

  const latestSummary = series[series.length - 1];
  const latestBugsOnly = apiBugsFor(target, latestBugs.map(({ _week, ...b }) => b));
  // An unlisted site keeps its snapshot and findings files (its own report
  // pages link to them) but stays out of index.json, and so out of llms.txt
  // and the API catalog, which are built from the index.
  if (!target.unlisted) apiIndexEntries.push(buildIndexEntry(target, latestSummary, latestBugsOnly));
  apiSnapshots.push({ key: target.key, data: buildSnapshot(target, trend, diffs, ledger, invSummary, latestBugsOnly, latestPolicySummary) });

  const urlIdx = target.unlisted ? null : buildUrlIndex(domainDir, target.domain, latestSummary.week);
  if (urlIdx) {
    writeUrlIndex(path.join(DIRS.docs, 'api', 'v1'), target.key, urlIdx);
    urlLookupDomains.push({ key: target.key, domain: target.domain, week: latestSummary.week });
  }

  // Single downloadable snapshot of everything known about the domain:
  // every URL with known issues (repro evidence), current known findings
  // (with first/last-seen), the weekly trend series, and the latest score.
  const latest = series[series.length - 1];
  fs.writeFileSync(
    path.join(dataOut, 'domain.json'),
    JSON.stringify(
      {
        domain: target.domain,
        generatedAt: new Date().toISOString(),
        latestWeek: latest.week,
        latestScore: scoreFor(latest),
        inventorySummary: invSummary,
        // Last-known result for every URL with known issues (survives
        // pruning). Clean pages aren't listed individually — see
        // inventorySummary for aggregate counts, and `fixed` for pages
        // that recently had issues and no longer do.
        pages: Object.entries(inventory.pages).map(([url, p]) => ({ url, ...p })),
        fixed: Object.entries(inventory.fixed ?? {}).map(([url, f]) => ({ url, ...f })),
        // Every unique finding with first/last-seen history.
        findings: ledger.findings,
        // Latest week's tech↔finding associations (lift-ranked), for anyone
        // building cross-site analyses. The full model lives in weekly.series.
        techFindings: latest.techFindings?.associations ?? null,
        // Week-over-week trend series (what failed each week) + diffs.
        weekly: { series: trend, diffs },
      },
      null,
      1
    )
  );

  // Trailing-7-day rolling summary for the dashboard (and the latest
  // report's headline), so the headline isn't a partial ISO week measured
  // against full historic weeks. Falls back to the latest week if the
  // window is empty (e.g. old data only).
  const windowSummary = summarizeWindow(target, 7) ?? series[series.length - 1];

  if (!target.unlisted) dashboard.push({ target, series, diffs, inventory: invSummary, bugs: latestBugs, windowSummary });
  archiveIndexes.push({ ...archiveIndex, domain: target.key, unlisted: target.unlisted });
  console.log(`${target.key}: ${series.length} week(s) aggregated, ${Object.keys(ledger.findings).length} tracked findings`);
}

// The fleet dashboard and URL-lookup tool are site-wide, so they render in the
// global languages (default -> canonical path, others suffixed).
for (const locale of config.languages) {
  setLocale(locale);
  setReportLanguages(config.languages, config.defaultLanguage, config.showLanguageSwitcher);
  const sfx = locale === config.defaultLanguage ? '' : `-${locale}`;
  fs.writeFileSync(path.join(DIRS.docs, `index${sfx}.html`), renderIndex(dashboard, { branding: profile?.branding, unscanned }));
  if (urlLookupDomains.length) {
    fs.writeFileSync(path.join(DIRS.docs, `url-lookup${sfx}.html`), renderUrlLookup(urlLookupDomains));
  }
}
setLocale(config.defaultLanguage);
writeAsset(DIRS.docs);
writeApiFiles(DIRS.docs, apiIndexEntries, apiSnapshots, apiWeekFindings);
writeArchiveApi(DIRS.docs, archiveIndexes);
fs.writeFileSync(path.join(DIRS.docs, 'llms.txt'), buildLlmsTxt(config, apiIndexEntries));
writeApiCatalog(DIRS.docs, config, apiIndexEntries);
console.log('docs/ written');

// ---------------------------------------------------------------------

function currentSecurity(target, security) {
  return withCurrentGovernmentCheck(security, target.domain, target.governmentDomains);
}

function summarizeWeek(target, week, previousSummary = null, loadedRecords = null) {
  const domainDir = path.join(DIRS.data, target.key);
  const pagesDir = path.join(domainDir, week, 'pages');
  const summaryPath = path.join(domainDir, week, 'summary.json');

  // If page detail was pruned, reuse the committed summary verbatim.
  if (!fs.existsSync(pagesDir)) {
    if (!fs.existsSync(summaryPath)) return null;
    const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    if (summary.security) summary.security = currentSecurity(target, summary.security);
    return summary;
  }

  const records = withoutBlockedAudits(loadedRecords ?? fs.readdirSync(pagesDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => resolvePageRecord(domainDir, JSON.parse(fs.readFileSync(path.join(pagesDir, f), 'utf8')))));
  if (records.length === 0) return null;

  const runsDir = path.join(DIRS.data, target.key, week, 'runs');
  const broken = readBrokenLinks(runsDir);
  const tally = readTallyTotals(runsDir);
  const summary = summarizeRecords(target, week, records, broken);
  if (summary && tally) {
    summary.pagesAttempted = tally.attempted;
    summary.pagesSucceeded = tally.succeeded;
  }
  if (summary) summary.access = assessAccess({ records, runs: readRunLogs(runsDir) });
  if (summary) summary.performanceCohort = summarizePerformanceCohort(readRunLogs(runsDir), summary.pagesScanned);
  if (summary) summary.performanceInvestigations = buildPerformanceInvestigations(summary, { previous: previousSummary });
  return summary;
}

/**
 * Trailing-window summary: aggregate all page records across retained
 * weeks whose scannedAt falls within the last `days` days. This is the
 * default "last 7 days" view, so the headline numbers aren't a partial
 * ISO week compared against full historic weeks.
 */
function summarizeWindow(target, days = 7) {
  const domainDir = path.join(DIRS.data, target.key);
  if (!fs.existsSync(domainDir)) return null;
  const cutoff = Date.now() - days * 86400000;
  const records = [];
  const runDirs = [];
  for (const week of fs.readdirSync(domainDir).filter((w) => /^\d{4}-W\d{2}$/.test(w))) {
    const pagesDir = path.join(domainDir, week, 'pages');
    if (!fs.existsSync(pagesDir)) continue;
    for (const f of fs.readdirSync(pagesDir).filter((x) => x.endsWith('.json'))) {
      const rec = JSON.parse(fs.readFileSync(path.join(pagesDir, f), 'utf8'));
      if (rec.scannedAt && Date.parse(rec.scannedAt) >= cutoff) records.push(resolvePageRecord(domainDir, rec));
    }
    runDirs.push(path.join(domainDir, week, 'runs'));
  }
  if (records.length === 0) return null;
  const broken = readBrokenLinks(runDirs, cutoff);
  const tally = readTallyTotals(runDirs, cutoff);
  const s = summarizeRecords(target, 'last-7-days', withoutBlockedAudits(records), broken);
  if (s) {
    s.windowDays = days;
    if (tally) { s.pagesAttempted = tally.attempted; s.pagesSucceeded = tally.succeeded; }
  }
  return s;
}

/**
 * Sum tally fields across all run logs in one or more runs directories.
 * Returns { attempted, succeeded } where attempted = ok+blocked+timeout+error
 * and succeeded = ok (status < 400, non-redirect HTML responses).
 * Returns null when no run logs with a tally are found.
 */
function readTallyTotals(runsDirOrDirs, sinceMs = null) {
  const dirs = Array.isArray(runsDirOrDirs) ? runsDirOrDirs : [runsDirOrDirs];
  let attempted = 0, succeeded = 0, found = false;
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const rf of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      const run = JSON.parse(fs.readFileSync(path.join(dir, rf), 'utf8'));
      if (sinceMs && run.finishedAt && Date.parse(run.finishedAt) < sinceMs) continue;
      if (!run.tally) continue;
      found = true;
      const t = run.tally;
      attempted += (t.ok ?? 0) + (t.blocked ?? 0) + (t.timeout ?? 0) + (t.error ?? 0);
      succeeded += (t.ok ?? 0);
    }
  }
  return found ? { attempted, succeeded } : null;
}

/** Stable/rotating cohort counts from run logs; URLs are deduplicated across runs. */
function summarizePerformanceCohort(runs, pagesScanned = 0) {
  const stable = new Map();
  for (const run of runs) {
    for (const entry of run.performanceCohort?.stable ?? []) stable.set(entry.url, entry.reason ?? 'unknown');
  }
  if (stable.size === 0) return null;
  return {
    stable_pages: stable.size,
    stable_urls: [...stable.keys()].slice(0, 50),
    rotating_pages: Math.max(0, (pagesScanned ?? 0) - stable.size),
    pages_scanned: pagesScanned ?? null,
    reasons: [...stable.values()].reduce((out, reason) => {
      out[reason] = (out[reason] ?? 0) + 1;
      return out;
    }, {}),
    note: 'Stable pages are prioritised for matched-page trends; rotating pages are this week’s hash sample.',
  };
}

/** Every run log in a runs directory, parsed; [] when there is none. */
function readRunLogs(runsDir) {
  if (!fs.existsSync(runsDir)) return [];
  return fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8')));
}

/** Fold broken links from one or more runs dirs (optionally since cutoff ms). */
function readBrokenLinks(runsDirOrDirs, sinceMs = null) {
  const dirs = Array.isArray(runsDirOrDirs) ? runsDirOrDirs : [runsDirOrDirs];
  const brokenLinks = new Map();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const rf of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      const run = JSON.parse(fs.readFileSync(path.join(dir, rf), 'utf8'));
      if (sinceMs && run.finishedAt && Date.parse(run.finishedAt) < sinceMs) continue;
      for (const b of run.linkCheck?.broken ?? []) {
        const existing = brokenLinks.get(b.url);
        if (!existing) brokenLinks.set(b.url, { ...b, foundOn: new Set(b.foundOn ?? []) });
        else for (const s of b.foundOn ?? []) existing.foundOn.add(s);
      }
    }
  }
  return brokenLinks;
}

/** Aggregate a set of page records into a summary (shared by week + window). */
function summarizeRecords(target, week, records, brokenLinks) {
  const files = records; // loop below iterates parsed records directly
  const axeRules = {}; // ruleId -> { count, pages, impact, help, helpUrl, examples }
  const alfaRules = {};
  const deprecatedRules = {}; // ruleId -> { count, pages, help, examplePages, instances }
  // Render/evidence context is identical for every page in a run, so it is
  // kept once on the summary rather than copied per rule.
  let axeContext = null;
  let axeEvidenceFailures = 0;
  let alfaEvidence = null;
  const enginePageCounts = {}; // engine -> unique pages it ran on (coverage)
  const resourceMap = new Map(); // resource url -> { url, type, foundOn:Set }
  const perfResourceMap = new Map(); // resource key -> bounded page-level evidence
  // Standards (per-page): checkId -> { label, pass, total } pass counts.
  const standardsChecks = {};
  let standardsPages = 0;
  const socialSeen = new Map(); // platform -> example href
  // Progressive Web Resilience (per-page): checkId -> { label, pass, total, why, evidenceExamples }.
  const resilienceChecks = {};
  let resiliencePages = 0;
  // Per-origin results (security, public interest, offline resilience): keep
  // the most recently scanned. Records are read in file-name order, which
  // says nothing about when each was scanned.
  let securityLatest = null;
  let publicInterestLatest = null;
  let offlineResilienceLatest = null;
  const scannedAtOf = {};
  const newest = (engine, rec) => {
    const at = rec.scannedAt ?? '';
    if (scannedAtOf[engine] != null && at < scannedAtOf[engine]) return false;
    scannedAtOf[engine] = at;
    return true;
  };
  let pagesScanned = 0;
  let pagesWithAxeViolations = 0;
  let pagesWithAlfaFailures = 0;
  let axeViolationTotal = 0;
  let alfaFailedTotal = 0;
  // Per-page failure counts (one entry per page the engine ran on, zeros
  // included) for medians, and unique-page counts per engine. Each page
  // record is one unique URL (file keyed by pageId), so counting records
  // is inherently deduplicated.
  const axeCountsPerPage = [];
  const alfaCountsPerPage = [];
  const alfaSkipped = [];
  const auditedPageIds = new Set(); // pages scanned by axe and/or alfa
  const pagesWithAxe = []; // URLs with >=1 axe violation (for the CSV behind "37 of 598")
  const pagesWithAlfa = []; // URLs with >=1 alfa failure
  const bytesList = [];
  const requestsList = [];
  let co2Total = 0;
  let energyTotal = 0;
  let pagesWithAudit = 0;
  const errorPages = [];
  const blockedStatuses = {}; // status code -> count, for the blocked callout
  const techDetections = new Map(); // name -> detection (merged across pages)
  // Plain-language: collect scored pages' readability for medians.
  const freList = [];
  const gradeList = [];
  let plPagesScored = 0;
  // Object.create(null): keys come from arbitrary page prose (acronyms/misspellings),
  // so a scraped word like "constructor" must not resolve through Object.prototype.
  const acronymCounts = Object.create(null); // acronym -> { pages, examplePages[] }
  const misspellingCounts = Object.create(null); // word -> { pages, examplePages[] }
  const spellingLocales = new Set();
  const plRows = []; // per-page readability rows (for CSV)
  let plPagesChecked = 0; // pages plain-language ran on (for words/page)
  const wordCounts = []; // per-page main-content word counts
  // Lighthouse: collect sampled scores + Core Web Vitals metrics for
  // medians, and keep per-sampled-page detail for the Lighthouse page.
  const lhScores = { performance: [], accessibility: [], bestPractices: [], seo: [], agentic: [] };
  const lhMetrics = { firstContentfulPaintMs: [], largestContentfulPaintMs: [], speedIndexMs: [], totalBlockingTimeMs: [], cumulativeLayoutShift: [] };
  const lhPages = []; // { url, scores, metrics }
  // Lighthouse recommendations (non-a11y audits) rolled up across sampled pages.
  const lhReco = {}; // auditId -> { id, category, title, pages, examplePages[], savingsBytes, savingsMs }
  // Images: per-page flat list for CSV + aggregate alt-text metrics.
  const imageRows = []; // { pageUrl, src, alt, hasAlt, isDecorative, isMissingAlt, width, height, loading, bytes }
  let imagePagesScanned = 0;
  let imagesTotalCount = 0;
  let imagesMissingAlt = 0;
  let imagesDecorative = 0;
  // Deduplicated by src: the same image reused across pages collapses to one
  // entry with an occurrence count, so the page table isn't full of repeats.
  const imageBySrc = new Map(); // src -> { src, alt, bytes, occurrences, pages:Set, altVerdict, altReason, alts:Set }
  const altVerdictCounts = {}; // verdict -> unique-image count (for the quality summary)
  // Tech↔finding join: one row per page where the tech engine ran, listing
  // the technologies on it and the accessibility findings on it. Only pages
  // with tech detection contribute, so the co-occurrence denominator is the
  // set of pages we actually have technology data for.
  const techFindingPages = []; // { techs: string[], findings: string[] }
  // Third-party rollup: one row per page the third-party engine ran on.
  const thirdPartyPages = []; // { pageUrl, hasFindings, origins[] }
  const clusterTracker = createClusterTracker(target);
  const componentTracker = createSharedComponentTracker(target.componentSignatures);
  const familyTracker = createPageFamilyTracker(target.pageFamilies);

  // brokenLinks is supplied by the caller (folded from run logs).

  for (const rec of files) {
    pagesScanned++;
    familyTracker.observe(rec.url, Boolean(rec.axe || rec.alfa));
    componentTracker.observeState(rec.componentObservation);
    componentTracker.observeConsent(rec.consent);
    if (rec.axe || rec.alfa || rec.sustainability || rec.plainLanguage || rec.lighthouse) pagesWithAudit++;
    if (typeof rec.status === 'number' && rec.status >= 400) {
      errorPages.push({ url: rec.url, status: rec.status });
      blockedStatuses[rec.status] = (blockedStatuses[rec.status] ?? 0) + 1;
    }

    if (rec.axe) {
      auditedPageIds.add(rec.pageId ?? rec.url);
      axeCountsPerPage.push(rec.axe.violationCount);
      if (rec.axe.violationCount > 0) { pagesWithAxeViolations++; pagesWithAxe.push(rec.url); }
      axeViolationTotal += rec.axe.violationCount;
      axeContext ??= rec.axe.context ?? null;
      if (rec.axe.element_evidence) axeEvidenceFailures++;
      for (const [id, v] of Object.entries(rec.axe.violations)) {
        const r = (axeRules[id] ??= { count: 0, pages: 0, impact: v.impact, help: v.help, helpUrl: v.helpUrl, tags: v.tags ?? [], examplePages: [], affectedPages: [], instances: [] });
        r.count += v.count;
        r.pages++;
        if (r.examplePages.length < 3) r.examplePages.push(rec.url);
        if (r.affectedPages.length < MAX_AFFECTED_PAGES) r.affectedPages.push({ url: rec.url, instances: v.count });
        addInstances(r, rec, v.examples, rec.axe.version);
        clusterTracker.observe('axe-core', id, v.impact ?? null, rec.url, v.examples);
        componentTracker.observe('axe-core', id, rec.url, v.examples, v.count);
      }
    }
    if (rec.alfa) {
      if (rec.alfa.skipped) {
        alfaSkipped.push({
          url: rec.url,
          reason: rec.alfa.skippedReason ?? 'unknown',
          elements: rec.alfa.pageSize?.elements ?? null,
          text_length: rec.alfa.pageSize?.textLength ?? null,
        });
      } else {
        auditedPageIds.add(rec.pageId ?? rec.url);
        alfaCountsPerPage.push(rec.alfa.failedCount);
        if (rec.alfa.failedCount > 0) { pagesWithAlfaFailures++; pagesWithAlfa.push(rec.url); }
        alfaFailedTotal += rec.alfa.failedCount;
        alfaEvidence ??= rec.alfa.element_evidence ?? null;
        for (const [id, v] of Object.entries(rec.alfa.failed)) {
          const r = (alfaRules[id] ??= { count: 0, pages: 0, ruleUrl: v.ruleUrl, examplePages: [], affectedPages: [], instances: [] });
          r.count += v.count;
          r.pages++;
          if (r.examplePages.length < 3) r.examplePages.push(rec.url);
          if (r.affectedPages.length < MAX_AFFECTED_PAGES) r.affectedPages.push({ url: rec.url, instances: v.count });
          addInstances(r, rec, v.examples, rec.alfa.version);
          clusterTracker.observe('alfa', id, null, rec.url, v.examples);
          componentTracker.observe('alfa', id, rec.url, v.examples, v.count);
        }
      }
    }
    if (rec.deprecatedHtml) {
      for (const [id, v] of Object.entries(rec.deprecatedHtml.findings)) {
        const r = (deprecatedRules[id] ??= { count: 0, pages: 0, help: v.help, examplePages: [], affectedPages: [], instances: [] });
        r.count += v.count;
        r.pages++;
        if (r.examplePages.length < 3) r.examplePages.push(rec.url);
        if (r.affectedPages.length < MAX_AFFECTED_PAGES) r.affectedPages.push({ url: rec.url, instances: v.count });
        addInstances(r, rec, v.examples, null);
        clusterTracker.observe('deprecated-html', id, null, rec.url, v.examples);
        componentTracker.observe('deprecated-html', id, rec.url, v.examples, v.count);
      }
    }
    if (rec.resources) {
      for (const res of rec.resources.resources ?? []) {
        const entry = resourceMap.get(res.url) ?? { url: res.url, type: res.type, foundOn: new Set() };
        entry.foundOn.add(rec.url);
        resourceMap.set(res.url, entry);
      }
    }
    if (rec.standards) {
      standardsPages++;
      for (const c of rec.standards.checks ?? []) {
        const s = (standardsChecks[c.id] ??= { label: c.label, pass: 0, total: 0 });
        s.total++;
        if (c.pass) s.pass++;
        s.label = c.label; // keep latest label (counts may be embedded)
      }
      for (const soc of rec.standards.social ?? []) {
        if (!socialSeen.has(soc.platform)) socialSeen.set(soc.platform, soc.href);
      }
      if (rec.standards.resilience) {
        resiliencePages++;
        for (const c of rec.standards.resilience.checks ?? []) {
          const s = (resilienceChecks[c.id] ??= { label: c.label, pass: 0, total: 0, why: c.why, evidenceExamples: [] });
          s.total++;
          if (c.status === 'pass') s.pass++;
          if (c.evidence && s.evidenceExamples.length < 3) s.evidenceExamples.push({ evidence: c.evidence, url: c.exampleUrl ?? rec.url });
          s.label = c.label;
          s.why = c.why;
        }
      }
    }
    if (rec.security && newest('security', rec)) securityLatest = rec.security;
    if (rec.offlineResilience && newest('offlineResilience', rec)) offlineResilienceLatest = rec.offlineResilience;
    if (rec.publicInterest && newest('publicInterest', rec)) publicInterestLatest = rec.publicInterest;
    if (rec.tech) {
      for (const d of rec.tech) {
        const existing = techDetections.get(d.name);
        // Merge: keep highest-confidence detection; track how many pages
        // confirmed it and a few example pages where it was found.
        // confidence is 0–100 (Wappalyzer's scale), higher is better.
        if (!existing) {
          techDetections.set(d.name, { ...d, pagesConfirmed: 1, examplePages: [rec.url] });
        } else {
          existing.pagesConfirmed++;
          if (existing.examplePages.length < 10) existing.examplePages.push(rec.url);
          if (d.confidence > existing.confidence) {
            // Adopt the higher-confidence detection's fields but keep the
            // accumulated count + example pages.
            Object.assign(existing, d, { pagesConfirmed: existing.pagesConfirmed, examplePages: existing.examplePages });
          }
        }
      }
      // Tech↔finding row for this page: the technologies on it paired with the
      // accessibility findings on it. Keyed engine:ruleId. Only built for pages
      // with tech data and an accessibility audit, naming the engines that ran
      // so each finding is compared across the pages its engine checked.
      const engines = [rec.axe && 'axe', rec.alfa && 'alfa'].filter(Boolean);
      if (engines.length) {
        const findings = [
          ...Object.keys(rec.axe?.violations ?? {}).map((id) => `axe:${id}`),
          ...Object.keys(rec.alfa?.failed ?? {}).map((id) => `alfa:${id}`),
        ];
        techFindingPages.push({ techs: rec.tech.map((d) => d.name), findings, engines });
      }
    }
    if (rec.thirdParty) {
      // hasFindings: did this page have any accessibility finding? Used to
      // correlate third-party presence with findings (association only).
      const hasFindings = !!(rec.axe?.violationCount || rec.alfa?.failedCount);
      thirdPartyPages.push({ pageUrl: rec.url, hasFindings, origins: rec.thirdParty.origins ?? [] });
    }
    if (rec.images) {
      imagePagesScanned++;
      imagesTotalCount += rec.images.count;
      for (const img of rec.images.images ?? []) {
        if (img.isMissingAlt) imagesMissingAlt++;
        if (img.isDecorative) imagesDecorative++;
        imageRows.push({ pageUrl: rec.url, ...img });
        // Deduplicate by src and alt for the page view.
        const key = `${img.src}|${img.alt ?? ''}`;
        let e = imageBySrc.get(key);
        if (!e) {
          e = {
            src: img.src,
            alt: img.alt,
            bytes: img.bytes ?? null,
            occurrences: 0,
            pages: new Set(),
            loadings: new Set(),
            altVerdict: img.altVerdict,
            altReason: img.altReason
          };
          imageBySrc.set(key, e);
        }
        e.occurrences++;
        e.pages.add(rec.url);
        if (img.loading) e.loadings.add(img.loading);
        if (e.bytes == null && img.bytes != null) e.bytes = img.bytes;
      }
    }
    // Do not let blocked/error/login-challenge responses contaminate shared
    // resource rankings. Redirected requests are recorded under their landing
    // URL, which is the URL this evidence actually describes.
    if (rec.performanceResources && rec.status >= 200 && rec.status < 400 && !rec.blocked) {
      for (const item of rec.performanceResources.resources ?? []) {
        let entry = perfResourceMap.get(item.key);
        if (!entry) {
          entry = { key: item.key, type: item.type, third_party: item.third_party, origin: item.origin, pages: new Set(), examples: [], transfer_bytes: 0, decoded_body_bytes: 0, zero_transfer: 0, render_blocking_pages: new Set() };
          perfResourceMap.set(item.key, entry);
        }
        entry.pages.add(rec.url);
        if (entry.examples.length < 5) entry.examples.push(rec.url);
        entry.transfer_bytes += item.transfer_bytes ?? 0;
        entry.decoded_body_bytes += item.decoded_body_bytes ?? 0;
        if (item.zero_transfer > 0) entry.zero_transfer++;
        if (item.render_blocking) entry.render_blocking_pages.add(rec.url);
      }
    }
    if (rec.sustainability) {
      bytesList.push(rec.sustainability.bytes);
      requestsList.push(rec.sustainability.requests);
      co2Total += rec.sustainability.co2g;
      energyTotal += rec.sustainability.energyWh ?? 0;
    }

    // Per-engine coverage: which engines actually ran on this page.
    for (const e of ['axe', 'alfa', 'plain-language', 'deprecated-html', 'resources', 'standards', 'security', 'lighthouse', 'sustainability', 'tech']) {
      const key = { 'plain-language': 'plainLanguage', 'deprecated-html': 'deprecatedHtml' }[e] ?? e;
      if (rec[key] && rec[key].skipped !== true) enginePageCounts[e] = (enginePageCounts[e] ?? 0) + 1;
    }
    if (rec.plainLanguage) {
      plPagesChecked++;
      // Records from before spelling_locale existed were all checked in US English.
      spellingLocales.add(rec.plainLanguage.spellingLocale ?? DEFAULT_SPELLING_LOCALE);
      if (typeof rec.plainLanguage.wordCount === 'number') wordCounts.push(rec.plainLanguage.wordCount);
      // Per-page readability row (for the readability CSV).
      plRows.push({
        url: rec.url,
        wordCount: rec.plainLanguage.wordCount ?? 0,
        fleschReadingEase: rec.plainLanguage.fleschReadingEase ?? '',
        fleschKincaidGrade: rec.plainLanguage.fleschKincaidGrade ?? '',
        scored: rec.plainLanguage.scored ?? false,
        scoreSkipReason: rec.plainLanguage.scoreSkipReason ?? null,
      });
      if (rec.plainLanguage.scored) {
        plPagesScored++;
        if (rec.plainLanguage.fleschReadingEase != null) freList.push(rec.plainLanguage.fleschReadingEase);
        if (rec.plainLanguage.fleschKincaidGrade != null) gradeList.push(rec.plainLanguage.fleschKincaidGrade);
      }
      for (const a of rec.plainLanguage.unexplainedAcronyms ?? []) {
        const e = (acronymCounts[a] ??= { pages: 0, examplePages: [] });
        e.pages++;
        if (e.examplePages.length < 5) e.examplePages.push(rec.url);
      }
      for (const w of rec.plainLanguage.misspelled ?? []) {
        const m = (misspellingCounts[w] ??= { pages: 0, examplePages: [] });
        m.pages++;
        if (m.examplePages.length < 5) m.examplePages.push(rec.url);
      }
    }
    if (rec.lighthouse?.scores) {
      for (const k of Object.keys(lhScores)) {
        const v = rec.lighthouse.scores[k];
        if (typeof v === 'number') lhScores[k].push(v);
      }
      for (const k of Object.keys(lhMetrics)) {
        const v = rec.lighthouse.metrics?.[k];
        if (typeof v === 'number') lhMetrics[k].push(v);
      }
      lhPages.push({ url: rec.url, scores: rec.lighthouse.scores, metrics: rec.lighthouse.metrics ?? {}, version: rec.lighthouse.version ?? null });
      // Roll up failing audits into recommendations (like axe rules): one
      // entry per audit id, counting pages affected and summing savings.
      for (const a of rec.lighthouse.audits ?? []) {
        // Page records scanned before metrics were excluded still carry them.
        if (LH_METRIC_AUDITS.has(a.id)) continue;
        const r = (lhReco[a.id] ??= { id: a.id, category: a.category, title: a.title, pages: 0, examplePages: [], savingsBytes: 0, savingsMs: 0, byteValues: [], msValues: [] });
        r.pages++;
        if (r.examplePages.length < 10) r.examplePages.push(rec.url);
        r.savingsBytes += a.savingsBytes ?? 0;
        r.savingsMs += a.savingsMs ?? 0;
        r.byteValues.push(a.savingsBytes ?? 0);
        r.msValues.push(a.savingsMs ?? 0);
      }
    }
  }

  // A target is "blocked" when it returned only error responses (e.g. a
  // WAF answering 403 to the scanner) and produced no audit data at all.
  // The dominant error status is surfaced in the dashboard callout.
  const dominantStatus = Object.entries(blockedStatuses).sort((a, b) => b[1] - a[1])[0]?.[0];
  const blocked =
    pagesScanned > 0 && pagesWithAudit === 0 && dominantStatus
      ? { status: Number(dominantStatus) }
      : null;

  // Where the findings sit, from the stored examples PR 1 records: by landmark
  // region and by configured component / candidate widget. Computed once here
  // so reports, the CSV and the API all read the same grouping.
  const regionFindings = findingsFromRules({ axe: axeRules, alfa: alfaRules, deprecatedHtml: deprecatedRules });
  const regions = regionFindings.length ? buildRegionGroups(regionFindings) : null;
  const widgetGroups = regionFindings.length ? buildWidgetGroups(regionFindings) : null;

  return {
    domain: target.domain,
    week,
    generatedAt: new Date().toISOString(),
    pagesScanned,
    // Full lists of pages with any axe/alfa finding — used to write the
    // CSVs behind the "N of M" report numbers. Omitted from the committed
    // summary.json (see the JSON replacer at write time); kept in memory.
    pagesWithAxeList: pagesWithAxe,
    pagesWithAlfaList: pagesWithAlfa,
    // Unique pages scanned by axe and/or alfa this week (deduped by page).
    pagesAudited: auditedPageIds.size,
    // Per-engine coverage: unique pages each engine ran on, vs pages
    // scanned. Reflects the configured weekly sampling rates.
    coverage: enginePageCounts,
    performanceResources: perfResourceMap.size ? {
      schema_version: 'performance-resource-inventory/1',
      pages_with_evidence: new Set([...perfResourceMap.values()].flatMap((entry) => [...entry.pages])).size,
      total_resources: perfResourceMap.size,
      third_party_resources: [...perfResourceMap.values()].filter((entry) => entry.third_party).length,
      resources: [...perfResourceMap.values()]
        .sort((a, b) => b.pages.size - a.pages.size || b.transfer_bytes - a.transfer_bytes)
        .slice(0, 50)
        .map((entry) => ({
          key: entry.key, type: entry.type, third_party: entry.third_party, origin: entry.origin,
          pages: entry.pages.size, examples: entry.examples, transfer_bytes: entry.transfer_bytes,
          decoded_body_bytes: entry.decoded_body_bytes, zero_transfer_pages: entry.zero_transfer,
          render_blocking_pages: entry.render_blocking_pages.size,
        })),
      note: 'Resource identity strips query strings; page counts are a denominator of pages with this Resource Timing evidence, not site-wide prevalence. Presence is not a defect or ownership claim.',
    } : null,
    blocked,
    axe: {
      violationTotal: axeViolationTotal,
      pagesWithViolations: pagesWithAxeViolations,
      pagesScanned: axeCountsPerPage.length,
      medianViolations: axeCountsPerPage.length ? median(axeCountsPerPage) : null,
      context: axeContext,
      element_evidence: axeEvidenceFailures > 0 ? { status: 'unavailable', pages_failed: axeEvidenceFailures } : null,
      rules: axeRules,
    },
    alfa: {
      failedTotal: alfaFailedTotal,
      pagesWithFailures: pagesWithAlfaFailures,
      pagesScanned: alfaCountsPerPage.length,
      skippedPages: alfaSkipped.length,
      skipped: alfaSkipped.slice(0, 20),
      medianFailures: alfaCountsPerPage.length ? median(alfaCountsPerPage) : null,
      element_evidence: alfaEvidence,
      rules: alfaRules,
    },
    // ACT-rule/page grouping for mapping overlap. Same-element duplicate
    // judgments are attached later to bug reports using observation evidence.
    consensus: buildConsensus(axeRules, alfaRules),
    // Sample-based grouping of findings by page region and by component/widget.
    // Null when there are no findings, so an empty week stays empty.
    regions,
    widgetGroups: widgetGroups?.groups?.length ? widgetGroups : null,
    sustainability: bytesList.length
      ? {
          pages: bytesList.length,
          medianBytes: median(bytesList),
          meanBytes: Math.round(bytesList.reduce((a, b) => a + b, 0) / bytesList.length),
          medianRequests: median(requestsList),
          totalCo2g: Math.round(co2Total * 100) / 100,
          meanCo2g: Math.round((co2Total / bytesList.length) * 10000) / 10000,
          totalEnergyWh: Math.round(energyTotal * 100) / 100,
          meanEnergyWh: Math.round((energyTotal / bytesList.length) * 10000) / 10000,
          // Per-page byte sizes for the performance-impact estimate
          // (omitted from committed summary.json — see the JSON replacer).
          bytesList,
        }
      : null,
    deprecatedHtml: Object.keys(deprecatedRules).length
      ? {
          findingTotal: Object.values(deprecatedRules).reduce((s, r) => s + r.count, 0),
          rules: deprecatedRules,
        }
      : null,
    resources: resourceMap.size
      ? {
          total: resourceMap.size,
          byType: countBy([...resourceMap.values()], (r) => r.type),
          // Full list (url, type, count of pages it appears on, and a
          // sample of the source pages it was found on — issue #217:
          // without this, a site owner can see "5979 PDFs" but not which
          // HTML page to edit to remove or fix one) for the ledger,
          // inventory, and CSV. foundOn Set -> count + capped sample.
          list: [...resourceMap.values()].map((r) => ({
            url: r.url,
            type: r.type,
            pages: r.foundOn.size,
            examplePages: [...r.foundOn].slice(0, MAX_RESOURCE_EXAMPLE_PAGES),
          })),
        }
      : null,
    standards: standardsPages
      ? {
          pagesChecked: standardsPages,
          // Per-check pass rate across the checked pages.
          checks: Object.entries(standardsChecks).map(([id, s]) => ({
            id, label: s.label, pass: s.pass, total: s.total,
            rate: Math.round((s.pass / s.total) * 100),
          })).sort((a, b) => a.rate - b.rate),
          social: [...socialSeen.entries()].map(([platform, href]) => ({ platform, href })),
        }
      : null,
    // Progressive Web Resilience (issue #145): per-page checks (manifest,
    // service worker, installability) roll up like `standards` above;
    // offline/network checks are per-origin, "latest wins" like security.
    resilience: resiliencePages
      ? {
          pagesChecked: resiliencePages,
          checks: Object.entries(resilienceChecks).map(([id, s]) => ({
            id, label: s.label, pass: s.pass, total: s.total,
            rate: Math.round((s.pass / s.total) * 100),
            why: s.why,
            evidenceExamples: s.evidenceExamples,
          })).sort((a, b) => a.rate - b.rate),
          offline: offlineResilienceLatest,
        }
      : null,
    security: securityLatest
      ? currentSecurity(target, { checks: securityLatest.checks, passed: securityLatest.passed, total: securityLatest.total })
      : null,
    publicInterest: publicInterestLatest ?? null,
    plainLanguage: plPagesChecked
      ? {
          pagesChecked: plPagesChecked,
          pagesScored: plPagesScored,
          medianWordsPerPage: wordCounts.length ? median(wordCounts) : null,
          // Readability only over pages with enough prose to score.
          medianReadingEase: freList.length ? median(freList) : null,
          medianGrade: gradeList.length ? median(gradeList) : null,
          // Most common unexplained acronyms, by pages affected.
          topUnexplainedAcronyms: Object.entries(acronymCounts)
            .sort((a, b) => b[1].pages - a[1].pages)
            .slice(0, 15)
            .map(([acronym, e]) => ({ acronym, pages: e.pages, examplePages: e.examplePages })),
          spellingLocales: [...spellingLocales].sort(),
          // Most common misspellings, by pages affected (with examples).
          topMisspellings: Object.entries(misspellingCounts)
            .sort((a, b) => b[1].pages - a[1].pages)
            .slice(0, 25)
            .map(([word, m]) => ({ word, pages: m.pages, examplePages: m.examplePages })),
          // Per-page rows for the readability CSV (omitted from committed summary.json).
          pageRows: plRows,
        }
      : null,
    lighthouse: lhScores.performance.length
      ? {
          pagesSampled: lhScores.performance.length,
          medianPerformance: median(lhScores.performance),
          medianAccessibility: lhScores.accessibility.length ? median(lhScores.accessibility) : null,
          medianBestPractices: lhScores.bestPractices.length ? median(lhScores.bestPractices) : null,
          medianSeo: lhScores.seo.length ? median(lhScores.seo) : null,
          medianPwa: null,
          medianAgentic: lhScores.agentic.length ? median(lhScores.agentic) : null,
          // Distribution bands help downstream analyses track variance, not just medians.
          distributions: {
            performance: summarizeDistribution(lhScores.performance),
            accessibility: summarizeDistribution(lhScores.accessibility),
            bestPractices: summarizeDistribution(lhScores.bestPractices),
            seo: summarizeDistribution(lhScores.seo),
            agentic: summarizeDistribution(lhScores.agentic),
          },
          metrics: {
            firstContentfulPaintMs: lhMetrics.firstContentfulPaintMs.length ? median(lhMetrics.firstContentfulPaintMs) : null,
            largestContentfulPaintMs: lhMetrics.largestContentfulPaintMs.length ? median(lhMetrics.largestContentfulPaintMs) : null,
            speedIndexMs: lhMetrics.speedIndexMs.length ? median(lhMetrics.speedIndexMs) : null,
            totalBlockingTimeMs: lhMetrics.totalBlockingTimeMs.length ? median(lhMetrics.totalBlockingTimeMs) : null,
            cumulativeLayoutShift: lhMetrics.cumulativeLayoutShift.length ? median(lhMetrics.cumulativeLayoutShift) : null,
          },
          pwaSignals: [],
          pageDetail: lhPages, // per-sampled-page detail for the Lighthouse page (omitted from committed summary.json)
          // Aggregated non-accessibility recommendations, ranked by reach then
          // impact. Stored in the committed summary (compact, like axe rules).
          recommendations: Object.values(lhReco).map(({ byteValues, msValues, ...r }) => ({
            ...r,
            savingsBytesMedian: byteValues.length ? median(byteValues) : null,
            savingsBytesP75: percentile(byteValues, 0.75),
            savingsMsMedian: msValues.length ? median(msValues) : null,
            savingsMsP75: percentile(msValues, 0.75),
          })).sort(
            (a, b) => b.pages - a.pages || (b.savingsBytesMedian ?? 0) - (a.savingsBytesMedian ?? 0)
          ),
        }
      : null,
    linkCheck: brokenLinks.size
      ? {
          brokenCount: brokenLinks.size,
          broken: [...brokenLinks.values()].slice(0, 50).map((b) => ({
            url: b.url,
            status: b.status,
            reason: b.reason,
            foundOn: [...(b.foundOn ?? [])], // pages that link to this broken URL
          })),
        }
      : null,
    errorPages: errorPages.slice(0, 25),
    tech: techDetections.size
      ? [...techDetections.values()].sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name))
      : null,
    images: imagePagesScanned
      ? (() => {
          const srcAltCounts = {};
          for (const e of imageBySrc.values()) {
            srcAltCounts[e.src] = (srcAltCounts[e.src] ?? 0) + 1;
          }
          // Deduplicated, occurrence-counted unique images for the page table,
          // plus the alt-text quality verdict tally (counted per unique image).
          const uniqueImages = [...imageBySrc.values()]
            .map((e) => ({
              src: e.src,
              alt: e.alt,
              bytes: e.bytes,
              occurrences: e.occurrences,
              pages: e.pages.size,
              loading: e.loadings.size > 0 ? [...e.loadings].sort().join(', ') : null,
              altCount: srcAltCounts[e.src], // >1 means inconsistent alt across uses
              altVerdict: e.altVerdict,
              altReason: e.altReason,
              examplePages: [...e.pages].slice(0, 10),
            }))
            .sort((a, b) => b.occurrences - a.occurrences || (b.bytes ?? 0) - (a.bytes ?? 0));
          for (const u of uniqueImages) altVerdictCounts[u.altVerdict] = (altVerdictCounts[u.altVerdict] ?? 0) + 1;
          return {
            pagesScanned: imagePagesScanned,
            totalImages: imagesTotalCount,
            uniqueImages: uniqueImages.length,
            missingAlt: imagesMissingAlt,
            decorative: imagesDecorative,
            withAlt: imagesTotalCount - imagesMissingAlt - imagesDecorative,
            // Alt-text quality verdict counts over unique images.
            altVerdicts: altVerdictCounts,
            // Deduplicated unique-image list (committed; bounded by site image variety).
            uniqueImageList: uniqueImages,
            // Per-occurrence rows for the CSV (omitted from committed summary.json).
            imageRows,
          };
        })()
      : null,
    // Tech↔finding association: the compact co-occurrence model (for the
    // fleet merge on the dashboard) plus this week's ranked associations.
    // Null when no page had both tech detection and the join is meaningless.
    techFindings: techFindingPages.length
      ? (() => {
          const model = buildCooccurrence(techFindingPages);
          return { model, associations: rankAssociations(model, { minPages: 5, limit: 50 }) };
        })()
      : null,
    // Third-party resource/JS cost rolled up per vendor across the pages the
    // third-party engine ran on. Page-resolved (3rd-party JS varies per page).
    thirdParty: thirdPartyPages.length ? rollupThirdParty(thirdPartyPages) : null,
    ...(() => {
      const sharedComponents = componentTracker.finalize({
        thirdParty: thirdPartyPages.length ? rollupThirdParty(thirdPartyPages) : null,
        pagesAudited: auditedPageIds.size,
      });
      const componentClusters = clusterTracker.finalize(pagesScanned, target.reporting?.template_page_threshold ?? 10);
      const outside = actionIdsOutsideComponents(componentClusters.clusters, sharedComponents);
      if (outside) componentClusters.top_action_ids_outside_components = outside;
      // Component grouping needs the shared-component model for verification
      // provenance, so it is built here rather than with the region pass.
      const componentGroups = regionFindings.length
        ? buildComponentGroups(regionFindings, {
            signatures: target.componentSignatures ?? [],
            scopes: sharedComponents?.rules ?? null,
          })
        : null;
      return {
        componentClusters,
        sharedComponents,
        componentGroups: componentGroups?.groups?.length ? componentGroups : null,
      };
    })(),
    pageFamilies: familyTracker.finalize(),
  };
}

function diffWeeks(prev, curr) {
  const diffEngine = (prevRules, currRules, prevScanned, currScanned) => {
    const useRates = prevScanned > 0 && currScanned > 0;

    // A rule "appeared" if it's in curr but not in prev.  With rate awareness,
    // we only report it as a genuine new rule when it would have shown up in
    // the previous-sized sample — i.e., its rate × prevScanned ≥ 1 page.
    // Rules that only appear because entirely new pages were added to the
    // sample are suppressed (rate × prevScanned < 1 means prev sample was
    // too small to catch even one occurrence).
    const appeared = Object.keys(currRules).filter((id) => {
      if (id in prevRules) return false;
      if (useRates) {
        const expectedInPrevSample = (currRules[id].pages / currScanned) * prevScanned;
        return expectedInPrevSample >= 1;
      }
      return true;
    });

    const resolved = Object.keys(prevRules).filter((id) => !(id in currRules));

    // A rule "changed" only when its rate of occurrence shifted by more than
    // the tolerance band.  Raw-count changes that merely reflect a larger
    // sample (same rate, more pages) are treated as stable.
    const changed = Object.keys(currRules)
      .filter((id) => {
        if (!(id in prevRules)) return false;
        if (useRates) {
          const currRate = currRules[id].pages / currScanned;
          const prevRate = prevRules[id].pages / prevScanned;
          return Math.abs(currRate - prevRate) > DIFF_TOLERANCE_PP;
        }
        return currRules[id].pages !== prevRules[id].pages;
      })
      .map((id) => ({
        id,
        pagesBefore: prevRules[id].pages,
        pagesAfter: currRules[id].pages,
        prevScanned: useRates ? prevScanned : undefined,
        currScanned: useRates ? currScanned : undefined,
      }));

    return { appeared, resolved, changed };
  };

  return {
    prevWeek: prev.week,
    pagesDelta: curr.pagesScanned - prev.pagesScanned,
    axe: {
      violationDelta: curr.axe.violationTotal - prev.axe.violationTotal,
      ...diffEngine(prev.axe.rules, curr.axe.rules, prev.axe.pagesScanned, curr.axe.pagesScanned),
    },
    alfa: {
      failedDelta: curr.alfa.failedTotal - prev.alfa.failedTotal,
      ...diffEngine(prev.alfa.rules, curr.alfa.rules, prev.alfa.pagesScanned, curr.alfa.pagesScanned),
    },
    sustainability:
      prev.sustainability && curr.sustainability
        ? {
            medianBytesDelta: curr.sustainability.medianBytes - prev.sustainability.medianBytes,
            meanCo2gDelta: Math.round((curr.sustainability.meanCo2g - prev.sustainability.meanCo2g) * 10000) / 10000,
          }
        : null,
  };
}

// Keep a small, capped set of representative failing instances per rule
// (page URL, element selector/snippet, and the bounded element + semantic
// evidence collected at scan time) so bug reports carry real DOM context.
// Caps total per rule to keep summary.json small.
function addInstances(rule, rec, examples, engineVersion) {
  if (!Array.isArray(examples)) return;
  // The render context belongs to the page observation, not to a later page:
  // each occurrence keeps its own copy so reports cannot borrow another run's.
  const browserContext = pickBrowserContext(rec.axe?.context ?? rec.alfa?.context ?? null);
  for (const ex of examples) {
    if (rule.instances.length >= MAX_RULE_INSTANCES) break;
    rule.instances.push(condenseInstance({
      ...ex,
      url: rec.url,
      page_id: rec.pageId ?? null,
      run_id: rec.runId ?? null,
      scanned_at: rec.scannedAt ?? null,
      engine_version: engineVersion ?? null,
      consent_state: rec.consent?.state ?? null,
      browser_context: browserContext,
      screenshot: rec.screenshot ?? null,
    }));
  }
}

function countBy(items, keyFn) {
  const out = {};
  for (const it of items) {
    const k = keyFn(it);
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

function median(list) {
  const s = [...list].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

function percentile(list, p) {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  const index = Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1));
  return s[index];
}
