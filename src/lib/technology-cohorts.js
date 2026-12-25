/**
 * Pure, offline technology-cohort analysis for issue #402.
 *
 * This module reads already-stored page records and compares the reported
 * prevalence of one native engine rule on pages/sites where a technology was
 * detected against the comparable pages/sites where it was not. It never
 * scans, fetches a page, launches a browser, or writes to the data tree.
 *
 * The measures are "reported finding on comparable scanned pages/sites". A
 * technology detection is page-level context, not evidence that the technology
 * owns or caused a finding. Per-rule applicability is generally unknown, so
 * these numbers must not be presented as a failure rate among applicable
 * components or as a WCAG conformance claim.
 *
 * `buildTechnologyCohortDataset()` normalises one pinned set of page records.
 * `compareTechnologyCohort()` turns that dataset into explicit site-level and
 * page-level denominators, with eligibility exclusions and no implied interval.
 */
import { compareWeeks } from './week.js';

export const TECHNOLOGY_COHORT_DATASET_SCHEMA = 'vital-core-technology-cohort-dataset/1';
export const TECHNOLOGY_COHORT_COMPARISON_SCHEMA = 'vital-core-technology-cohort-comparison/1';
export const DEFAULT_COHORT_MIN_SITES = 5;
export const DEFAULT_COHORT_MIN_PAGES = 5;

const ENGINES = Object.freeze({
  axe: { resultKey: 'axe', rulesKey: 'violations', totalKey: 'violationCount' },
  alfa: { resultKey: 'alfa', rulesKey: 'failed', totalKey: 'failedCount' },
});
const ENGINE_IDS = Object.keys(ENGINES);

const EXCLUSION_KEYS = Object.freeze([
  'engineSkipped',
  'engineNotRun',
  'engineNotApplicable',
  'engineCountsOnly',
  'otherWeek',
  'otherContext',
  'otherVersion',
  'technologyUnknown',
  'technologyOtherVersion',
]);

function emptyExclusions() {
  return Object.fromEntries(EXCLUSION_KEYS.map((key) => [key, 0]));
}

function finiteNumber(value) {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function trimString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function metricCell(numerator, denominator) {
  return {
    numerator,
    denominator,
    prevalence: denominator > 0 ? round4(numerator / denominator) : null,
  };
}

function comparisonValues(withTech, withoutTech) {
  const withPrevalence = withTech.prevalence;
  const withoutPrevalence = withoutTech.prevalence;
  if (withPrevalence === null || withoutPrevalence === null) {
    return {
      ratio: null,
      difference: null,
      differencePercentagePoints: null,
      ratioNote: 'prevalence is unavailable for at least one cohort',
    };
  }
  const difference = round4(withPrevalence - withoutPrevalence);
  if (withoutPrevalence === 0) {
    return {
      ratio: null,
      difference,
      differencePercentagePoints: round4(difference * 100),
      ratioNote: 'comparator prevalence is zero; a ratio is not defined',
    };
  }
  return {
    ratio: round4(withPrevalence / withoutPrevalence),
    difference,
    differencePercentagePoints: round4(difference * 100),
    ratioNote: null,
  };
}

function pageStateFor(record) {
  const status = Number.isInteger(record?.status) ? record.status : null;
  if (record?.blocked || [401, 403, 429, 202].includes(status)) return 'blocked';
  if (record?.nonHtml) return 'nonHtml';
  if (status !== null && (status < 200 || status >= 400)) return 'httpError';
  return 'eligible';
}

/**
 * A stable state key for a page's recorded render context. Different colour
 * schemes, viewport sizes, forced-colours/reduced-motion preferences, locales
 * or consent states become separate comparison strata rather than being
 * silently mixed. A record without stored context has a null key.
 */
export function cohortContextKey(record) {
  if (typeof record?.contextKey === 'string' && record.contextKey.trim()) return record.contextKey.trim();
  const context = record?.axe?.context ?? record?.alfa?.context ?? null;
  if (!context || typeof context !== 'object') return null;
  return JSON.stringify({
    viewport: context.viewport ?? null,
    device_scale_factor: context.device_scale_factor ?? null,
    color_scheme: context.color_scheme ?? null,
    forced_colors: context.forced_colors ?? null,
    reduced_motion: context.reduced_motion ?? null,
    locale: context.locale ?? null,
    consent_state: record?.consent?.state ?? null,
  });
}

function normalizeTechnologies(record) {
  if (!Array.isArray(record?.tech)) return { state: 'unknown', items: [] };
  const seen = new Set();
  const items = [];
  for (const detection of record.tech) {
    const name = trimString(detection?.name);
    if (!name) continue;
    const version = trimString(detection?.version);
    const key = `${name.toLowerCase()}\u0000${version ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      name,
      version: version ?? null,
      category: trimString(detection?.category),
      confidence: finiteNumber(detection?.confidence),
    });
  }
  items.sort((a, b) => a.name.localeCompare(b.name) || String(a.version ?? '').localeCompare(String(b.version ?? '')));
  return { state: 'collected', items };
}

function normalizeEngine(record, engineId, pageState) {
  // Some legacy records still retain audits after a block was detected.
  // withoutBlockedAudits() strips them for other consumers; here the whole
  // page is not-applicable before any retained engine result is trusted.
  if (pageState !== 'eligible') {
    return { status: 'not-applicable', version: null, findings: [], cappedFindings: [], reason: pageState };
  }
  const spec = ENGINES[engineId];
  const result = record?.[spec.resultKey];
  if (!result || typeof result !== 'object') {
    return { status: 'not-run', version: null, findings: [], cappedFindings: [], reason: 'engine-result-not-recorded' };
  }
  const version = trimString(result.version);
  if (result.skipped === true) {
    return {
      status: 'skipped',
      version,
      findings: [],
      cappedFindings: [],
      skippedReason: trimString(result.skippedReason) ?? 'unspecified',
    };
  }
  const ruleMap = result[spec.rulesKey];
  if (!ruleMap || typeof ruleMap !== 'object' || Array.isArray(ruleMap)) {
    return {
      status: 'counts-only',
      version,
      findings: [],
      cappedFindings: [],
      reportedTotal: finiteNumber(result[spec.totalKey]),
    };
  }
  const findings = Object.keys(ruleMap).sort();
  const cappedFindings = findings.filter((ruleId) => {
    const rule = ruleMap[ruleId];
    const examples = Array.isArray(rule?.examples) ? rule.examples.length : 0;
    return rule?.examples_truncated === true || (finiteNumber(rule?.count) ?? 0) > examples;
  });
  return { status: 'executed', version, findings, cappedFindings };
}

/** Normalize one stored page record into a compact, evidence-safe observation. */
export function buildCohortPageObservation(record, { siteKey, siteOrigin = null } = {}) {
  const normalizedSiteKey = trimString(siteKey);
  if (!normalizedSiteKey) {
    throw new TypeError('technology cohort page observation: siteKey is required');
  }
  const pageState = pageStateFor(record);
  return {
    siteKey: normalizedSiteKey,
    siteOrigin: siteOrigin ?? null,
    pageId: record?.pageId ?? null,
    pageKey: record?.pageId ?? record?.url ?? null,
    url: record?.url ?? null,
    week: trimString(record?.week),
    runId: record?.runId ?? null,
    scannedAt: record?.scannedAt ?? null,
    status: Number.isInteger(record?.status) ? record.status : null,
    pageState,
    contextKey: cohortContextKey(record),
    technologies: normalizeTechnologies(record),
    engines: Object.fromEntries(
      ENGINE_IDS.map((engineId) => [engineId, normalizeEngine(record, engineId, pageState)])
    ),
  };
}

function siteIdentity(site, records) {
  let key = trimString(site?.key) ?? trimString(site?.domain);
  if (!key) {
    const firstUrl = records.find((record) => trimString(record?.url))?.url;
    if (firstUrl) {
      try {
        key = new URL(firstUrl).hostname.toLowerCase();
      } catch {
        key = null;
      }
    }
  }
  if (!key) return null;
  let origin = trimString(site?.origin);
  if (!origin) {
    const firstUrl = records.find((record) => trimString(record?.url))?.url;
    if (firstUrl) {
      try {
        origin = new URL(firstUrl).origin;
      } catch {
        origin = null;
      }
    }
  }
  return { key: key.toLowerCase(), origin };
}

/**
 * Build a normalized, offline dataset from site groups of stored page records.
 *
 * @param {object} input
 * @param {Array<{key?: string, domain?: string, origin?: string, records?: object[]}>} input.sites
 * @param {string|null} [input.reportingWeek] exclude pages from other weeks
 * @param {string|null} [input.generatedAt] caller-supplied timestamp (never read from a clock)
 * @returns {object} versioned dataset with page observations and coverage/exclusion counts
 */
export function buildTechnologyCohortDataset({
  sites = [],
  reportingWeek = null,
  generatedAt = null,
} = {}) {
  if (!Array.isArray(sites)) throw new TypeError('technology cohort dataset: sites must be an array');
  const candidates = [];
  const excluded = {
    carriedForward: 0,
    weekMismatch: 0,
    missingWeek: 0,
    unchangedStub: 0,
    duplicatePage: 0,
  };
  let pagesInput = 0;
  let sitesInput = 0;
  const inputSiteKeys = new Set();

  for (const site of sites) {
    if (!site || typeof site !== 'object' || !Array.isArray(site.records)) continue;
    sitesInput++;
    const identity = siteIdentity(site, site.records);
    if (!identity) {
      throw new Error('technology cohort dataset: every site needs a key or at least one record URL');
    }
    inputSiteKeys.add(identity.key);
    for (const record of site.records) {
      pagesInput++;
      // A raw unchanged-page stub carries no tech/engine detail and its
      // content belongs to an earlier observation. Do not turn it into a
      // run of unknown/not-run negatives; exclude and disclose it.
      if (record?.unchanged === true) {
        excluded.unchangedStub++;
        continue;
      }
      const week = trimString(record?.week);
      if (reportingWeek) {
        if (!week) {
          excluded.missingWeek++;
          continue;
        }
        if (week !== reportingWeek) {
          if (compareWeeks(week, reportingWeek) < 0) excluded.carriedForward++;
          else excluded.weekMismatch++;
          continue;
        }
      }
      candidates.push({ identity, record, week });
    }
  }

  // One page can appear more than once in an input extract. Keep one
  // observation per (site, page, week, render context, engine versions) — the
  // latest scannedAt wins — and disclose the rest as duplicatePage omissions
  // rather than double-counting the page-level denominator. Context and
  // versions are part of the key because they are otherwise separate strata.
  const byPage = new Map();
  for (const candidate of candidates) {
    const versions = `${candidate.record.axe?.version ?? ''}\u0000${candidate.record.alfa?.version ?? ''}`;
    const pageKey = [
      candidate.identity.key,
      candidate.record.pageId ?? candidate.record.url ?? '',
      candidate.week ?? '',
      cohortContextKey(candidate.record) ?? '',
      versions,
    ].join('\u0000');
    const existing = byPage.get(pageKey);
    if (!existing) {
      byPage.set(pageKey, candidate);
      continue;
    }
    excluded.duplicatePage++;
    if (String(candidate.record.scannedAt ?? '') > String(existing.record.scannedAt ?? '')) {
      byPage.set(pageKey, candidate);
    }
  }
  const pages = [...byPage.values()].map(({ identity, record }) => buildCohortPageObservation(record, {
    siteKey: identity.key,
    siteOrigin: identity.origin,
  }));

  const pageStates = {};
  const technologyStates = { collected: 0, unknown: 0, noDetections: 0 };
  const engineStates = Object.fromEntries(ENGINE_IDS.map((engineId) => [engineId, {}]));
  let pagesWithCappedRuleEvidence = 0;
  const weeks = new Set();
  const scannedTimes = [];
  for (const page of pages) {
    pageStates[page.pageState] = (pageStates[page.pageState] ?? 0) + 1;
    if (page.week) weeks.add(page.week);
    if (page.scannedAt) scannedTimes.push(page.scannedAt);
    technologyStates[page.technologies.state]++;
    if (page.technologies.state === 'collected' && page.technologies.items.length === 0) technologyStates.noDetections++;
    let capped = false;
    for (const engineId of ENGINE_IDS) {
      const status = page.engines[engineId].status;
      engineStates[engineId][status] = (engineStates[engineId][status] ?? 0) + 1;
      if (page.engines[engineId].cappedFindings.length > 0) capped = true;
    }
    if (capped) pagesWithCappedRuleEvidence++;
  }
  scannedTimes.sort();

  return {
    schemaVersion: TECHNOLOGY_COHORT_DATASET_SCHEMA,
    generatedAt,
    reportingWeek,
    scope: {
      siteKeys: [...new Set(pages.map((page) => page.siteKey))].sort(),
      inputSiteKeys: [...inputSiteKeys].sort(),
      weeks: [...weeks].sort(),
      pages: pages.length,
      sitesWithPages: new Set(pages.map((page) => page.siteKey)).size,
      scannedAt: {
        from: scannedTimes[0] ?? null,
        through: scannedTimes.at(-1) ?? null,
      },
    },
    pages,
    coverage: {
      sitesInput,
      pagesInput,
      pagesIncluded: pages.length,
      excludedPages: excluded,
      pageStates,
      technologyStates: {
        collected: technologyStates.collected,
        unknown: technologyStates.unknown,
        noDetections: technologyStates.noDetections,
      },
      engineStates,
      pagesWithCappedRuleEvidence,
    },
    limitations: [
      'A technology detection is page-level context, not evidence of ownership or a cause.',
      'Per-rule applicability is not established; these are reported findings on comparable scanned pages/sites, not a failure rate among applicable components or a conformance result.',
      'A page whose technology evidence or engine result is missing/unknown is excluded, not counted as a comparison negative.',
      'Known engine versions, render contexts and weeks are separate strata; missing metadata stays in its own null stratum and is never folded into a known-value stratum.',
      'No confidence interval is computed in this slice; clustered pages and small samples are not modelled.',
    ],
  };
}

function parseTechnologySpec(technology) {
  if (typeof technology === 'string') {
    const name = trimString(technology);
    if (!name) throw new TypeError('technology cohort: technology name is required');
    return { name, version: undefined, versionMatch: 'any' };
  }
  if (!technology || typeof technology !== 'object') throw new TypeError('technology cohort: technology is required');
  const name = trimString(technology.name);
  if (!name) throw new TypeError('technology cohort: technology.name is required');
  if (Object.prototype.hasOwnProperty.call(technology, 'version') && technology.version !== undefined) {
    const rawVersion = technology.version;
    if (rawVersion != null && typeof rawVersion !== 'string' && typeof rawVersion !== 'number') {
      throw new TypeError('technology cohort: technology.version must be a string, number or null');
    }
    const version = rawVersion == null ? null : trimString(String(rawVersion));
    return {
      name,
      version,
      versionMatch: version === null ? 'unknown-version' : 'exact-version',
    };
  }
  return { name, version: undefined, versionMatch: 'any' };
}

function parseFindingSpec(finding) {
  let engine = null;
  let rule = null;
  if (typeof finding === 'string') {
    const separator = finding.indexOf(':');
    if (separator === -1) throw new TypeError('technology cohort: finding must look like engine:rule');
    engine = finding.slice(0, separator);
    rule = finding.slice(separator + 1);
  } else if (finding && typeof finding === 'object') {
    engine = finding.engine;
    rule = finding.rule;
  }
  engine = trimString(engine);
  rule = trimString(rule);
  if (!ENGINE_IDS.includes(engine) || !rule) {
    throw new TypeError('technology cohort: finding needs engine (axe|alfa) and rule');
  }
  return { engine, rule, key: `${engine}:${rule}` };
}

function validateThreshold(name, value) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`technology cohort: ${name} must be a non-negative integer`);
  }
}

function pageHasTechnology(page, spec) {
  if (page.technologies.state !== 'collected') return false;
  const wanted = spec.name.toLowerCase();
  return page.technologies.items.some((item) => {
    if (item.name.toLowerCase() !== wanted) return false;
    if (spec.versionMatch === 'any') return true;
    return (item.version ?? null) === spec.version;
  });
}

function pageHasSameTechnologyOtherVersion(page, spec) {
  if (spec.versionMatch === 'any' || page.technologies.state !== 'collected') return false;
  const wanted = spec.name.toLowerCase();
  return page.technologies.items.some((item) =>
    item.name.toLowerCase() === wanted && (item.version ?? null) !== spec.version
  );
}

function pageHasFinding(page, finding) {
  return page.engines[finding.engine]?.findings.includes(finding.rule) === true;
}

function summarizeCohorts(entries) {
  const withEntries = entries.filter((entry) => entry.withTech);
  const withoutEntries = entries.filter((entry) => !entry.withTech);
  const withTech = metricCell(withEntries.filter((entry) => entry.hasFinding).length, withEntries.length);
  const withoutTech = metricCell(withoutEntries.filter((entry) => entry.hasFinding).length, withoutEntries.length);
  return { withTech, withoutTech, ...comparisonValues(withTech, withoutTech) };
}

function buildStratum({ allPages, pages, technology, finding, minSites, minPages, week, engineVersion, contextKey }) {
  const engine = finding.engine;
  const exclusions = emptyExclusions();
  let eligiblePages = 0;
  const included = [];
  for (const page of allPages) {
    const result = page.engines[engine];
    if (result.status !== 'executed') {
      if (result.status === 'skipped') exclusions.engineSkipped++;
      else if (result.status === 'not-run') exclusions.engineNotRun++;
      else if (result.status === 'not-applicable') exclusions.engineNotApplicable++;
      else if (result.status === 'counts-only') exclusions.engineCountsOnly++;
      continue;
    }
    if ((page.week ?? null) !== (week ?? null)) { exclusions.otherWeek++; continue; }
    if ((page.contextKey ?? null) !== (contextKey ?? null)) { exclusions.otherContext++; continue; }
    if ((result.version ?? null) !== (engineVersion ?? null)) { exclusions.otherVersion++; continue; }
    if (page.technologies.state !== 'collected') { exclusions.technologyUnknown++; continue; }
    if (!pageHasTechnology(page, technology) && pageHasSameTechnologyOtherVersion(page, technology)) {
      exclusions.technologyOtherVersion++;
      continue;
    }
    eligiblePages++;
    included.push(page);
  }

  const withTechPages = included.filter((page) => pageHasTechnology(page, technology));
  const withoutTechPages = included.filter((page) => !pageHasTechnology(page, technology));

  const siteMap = new Map();
  for (const page of included) {
    if (!page.siteKey) continue;
    const site = siteMap.get(page.siteKey) ?? { withTech: false, hasFinding: false };
    if (pageHasTechnology(page, technology)) site.withTech = true;
    if (pageHasFinding(page, finding)) site.hasFinding = true;
    siteMap.set(page.siteKey, site);
  }
  const sites = [...siteMap.values()];
  const siteLevel = summarizeCohorts(sites);
  const pageLevel = summarizeCohorts(included.map((page) => ({
    withTech: pageHasTechnology(page, technology),
    hasFinding: pageHasFinding(page, finding),
  })));
  const scannedTimes = included.map((page) => page.scannedAt).filter(Boolean).sort();

  const statusReasons = [];
  let status = 'comparable';
  if (eligiblePages === 0) {
    if (!pages.some((page) => page.technologies.state === 'collected')) {
      status = 'all-unknown';
      statusReasons.push('no page in this stratum has collected technology evidence');
    } else if (exclusions.technologyOtherVersion > 0) {
      status = 'no-comparable-pages';
      statusReasons.push('no comparable page matches the requested technology version cohort');
    } else {
      status = 'no-comparable-pages';
      statusReasons.push('no eligible page has both a collected technology observation and an executed engine result');
    }
  } else if (withTechPages.length === 0) {
    status = 'no-technology-detected';
    statusReasons.push(`no comparable page in scope detected ${technology.name}${technology.versionMatch === 'exact-version' ? ` ${technology.version}` : ''}`);
  } else if (withoutTechPages.length === 0) {
    status = 'no-comparator';
    statusReasons.push('no comparable page was observed without the technology');
  } else if (
    siteLevel.withTech.denominator < minSites ||
    siteLevel.withoutTech.denominator < minSites ||
    pageLevel.withTech.denominator < minPages ||
    pageLevel.withoutTech.denominator < minPages
  ) {
    status = 'sparse';
    statusReasons.push(`cohort is below the minimum support (minSites=${minSites}, minPages=${minPages})`);
  }

  return {
    schemaVersion: TECHNOLOGY_COHORT_COMPARISON_SCHEMA,
    week,
    engineVersion,
    contextKey,
    timeframe: {
      week,
      from: scannedTimes[0] ?? null,
      through: scannedTimes.at(-1) ?? null,
    },
    status,
    statusReasons,
    sufficient: status === 'comparable',
    measure: 'reported finding on comparable scanned pages/sites; applicability not established',
    interval: null,
    intervalNote: 'not computed: clustered-page uncertainty and small-sample intervals are not modelled in this slice',
    siteLevel,
    pageLevel,
    exclusions,
    eligiblePages,
    pagesWithFinding: included.filter((page) => pageHasFinding(page, finding)).length,
    evidence: {
      pagesWithCappedRuleEvidence: included.filter((page) => page.engines[engine].cappedFindings.length > 0).length,
    },
  };
}

/**
 * Compare reported rule outcomes for pages/sites with and without a detected
 * technology. Results are produced per `(week, engine version, render context)`
 * stratum; nothing is pooled silently.
 *
 * @param {object} dataset result of buildTechnologyCohortDataset()
 * @param {object} options
 * @param {string|{name: string, version?: string|null}} options.technology
 *   a family name, or `{name, version}` for an exact version; `version: null`
 *   means the version-unknown cohort only
 * @param {string|{engine: 'axe'|'alfa', rule: string}} options.finding
 * @param {number} [options.minSites]
 * @param {number} [options.minPages]
 */
export function compareTechnologyCohort(dataset, {
  technology,
  finding,
  minSites = DEFAULT_COHORT_MIN_SITES,
  minPages = DEFAULT_COHORT_MIN_PAGES,
} = {}) {
  if (!dataset || dataset.schemaVersion !== TECHNOLOGY_COHORT_DATASET_SCHEMA || !Array.isArray(dataset.pages)) {
    throw new TypeError(`technology cohort: dataset must be a ${TECHNOLOGY_COHORT_DATASET_SCHEMA} object`);
  }
  validateThreshold('minSites', minSites);
  validateThreshold('minPages', minPages);
  const technologySpec = parseTechnologySpec(technology);
  const findingSpec = parseFindingSpec(finding);

  const groups = new Map();
  for (const page of dataset.pages) {
    const result = page.engines[findingSpec.engine];
    if (result?.status !== 'executed') continue;
    const key = JSON.stringify([page.week ?? null, result.version ?? null, page.contextKey ?? null]);
    const group = groups.get(key) ?? {
      week: page.week ?? null,
      engineVersion: result.version ?? null,
      contextKey: page.contextKey ?? null,
      pages: [],
    };
    group.pages.push(page);
    groups.set(key, group);
  }

  const strata = [...groups.values()]
    .map((group) => buildStratum({
      allPages: dataset.pages,
      pages: group.pages,
      technology: technologySpec,
      finding: findingSpec,
      minSites,
      minPages,
      week: group.week,
      engineVersion: group.engineVersion,
      contextKey: group.contextKey,
    }))
    .sort((a, b) =>
      String(a.week ?? '').localeCompare(String(b.week ?? '')) ||
      String(a.engineVersion ?? '').localeCompare(String(b.engineVersion ?? '')) ||
      String(a.contextKey ?? '').localeCompare(String(b.contextKey ?? ''))
    );

  return {
    schemaVersion: TECHNOLOGY_COHORT_COMPARISON_SCHEMA,
    technology: technologySpec,
    finding: findingSpec,
    measure: 'reported finding on comparable scanned pages/sites; applicability not established',
    applicabilityEstablished: false,
    conformanceClaim: false,
    thresholds: { minSites, minPages },
    status: strata.length === 0 ? 'no-comparable-pages' : strata.length === 1 ? strata[0].status : 'multiple-strata',
    strata,
    limitations: dataset.limitations ?? [],
  };
}
