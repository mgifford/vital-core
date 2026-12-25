/**
 * Read-only selection of the stored data an EARL export describes.
 *
 * This module reads data/ but never scans, fetches, launches a browser or
 * writes to the data repository. The pure graph builder lives in
 * earl-export.js; this file only resolves the pinned week/page/run records.
 */
import fs from 'node:fs';
import path from 'node:path';

import { DIRS } from './config.js';
import {
  EARL_COVERAGE_SCHEMA_VERSION,
  EarlExportError,
  buildEarlExport,
  earlSourceLineageId,
} from './earl-export.js';
import { resolvePageRecord } from './page-records.js';
import { ratesFor } from './sampling.js';
import { compareWeeks } from './week.js';

const WEEK_RE = /^\d{4}-W\d{2}$/;

/** List data weeks for a target, oldest first. Non-week directories are ignored. */
export function listEarlWeeks(domainDir) {
  if (!fs.existsSync(domainDir)) return [];
  return fs
    .readdirSync(domainDir)
    .filter((name) => WEEK_RE.test(name))
    .sort(compareWeeks);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readPageRecords(domainDir, week) {
  const pagesDir = path.join(domainDir, week, 'pages');
  if (!fs.existsSync(pagesDir)) return null;
  return fs
    .readdirSync(pagesDir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const record = JSON.parse(fs.readFileSync(path.join(pagesDir, name), 'utf8'));
      return resolvePageRecord(domainDir, record);
    });
}

function readRunLogs(domainDir, week) {
  const runsDir = path.join(domainDir, week, 'runs');
  if (!fs.existsSync(runsDir)) return [];
  return fs
    .readdirSync(runsDir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => readJson(path.join(runsDir, name)))
    .filter(Boolean);
}

/**
 * Resolve one reporting week (or the latest week) to its stored data week.
 * If the requested week has no records, the latest earlier week is selected
 * and marked carried-forward; assertions from it remain excluded by default.
 */
export function resolveEarlWeek({ domainDir, requestedWeek = null, dataRoot = DIRS.data, targetKey = null } = {}) {
  const dir = domainDir ?? (targetKey ? path.join(dataRoot, targetKey) : null);
  if (!dir) throw new EarlExportError('A domain directory or target key is required.', 'unsupported-source');
  const weeks = listEarlWeeks(dir);
  if (weeks.length === 0) {
    throw new EarlExportError('No weekly data is available for this target.', 'no-data', { domainDir: dir });
  }
  const requested = requestedWeek ?? weeks[weeks.length - 1];
  let dataWeek = weeks.includes(requested)
    ? requested
    : [...weeks].reverse().find((week) => compareWeeks(week, requested) < 0) ?? null;
  if (!dataWeek) {
    throw new EarlExportError(`No stored week at or before ${requested}.`, 'no-data', { requestedWeek: requested });
  }
  return {
    requestedWeek: requested,
    dataWeek,
    carriedForward: dataWeek !== requested,
  };
}

/**
 * Load the pinned page record set for a target/week. Returns records=null
 * when page detail has been pruned; that is different from an empty array
 * and produces an explanatory coverage manifest rather than invented passes.
 */
export function loadEarlExportInput({
  target,
  week = null,
  requestedWeek = null,
  dataRoot = DIRS.data,
} = {}) {
  if (!target?.key || !target?.domain) {
    throw new EarlExportError('A resolved target with key and domain is required.', 'unsupported-source');
  }
  const domainDir = path.join(dataRoot, target.key);
  const resolved = resolveEarlWeek({
    domainDir,
    requestedWeek: requestedWeek ?? week,
    dataRoot,
    targetKey: target.key,
  });
  const summary = readJson(path.join(domainDir, resolved.dataWeek, 'summary.json'));
  const records = readPageRecords(domainDir, resolved.dataWeek);
  if (!summary && records === null) {
    throw new EarlExportError(`No summary or page records exist for ${target.key} ${resolved.dataWeek}.`, 'no-data');
  }
  return {
    domainDir,
    target,
    week: resolved.dataWeek,
    requestedWeek: resolved.requestedWeek,
    carriedForward: resolved.carriedForward,
    summary,
    records,
    pageDetailAvailable: Array.isArray(records),
    runs: readRunLogs(domainDir, resolved.dataWeek),
  };
}

/**
 * Load, build and return the EARL artifacts for one target/week without
 * writing anything. `bugs` may carry finding-level correlation metadata from
 * the normal reporting pass; the exporter never invents correlations.
 */
export function buildEarlExportForTarget({
  config = null,
  target,
  week = null,
  requestedWeek = null,
  runId = null,
  dataRoot = DIRS.data,
  generatedAt = null,
  maxAssertions = null,
  includeCarriedForward = false,
  synthetic = false,
  bugs = null,
  profile = null,
  redactParams = null,
} = {}) {
  const loaded = loadEarlExportInput({ target, week, requestedWeek, dataRoot });
  const sampling = ratesFor(config ?? {}, target);
  const effectiveMax = maxAssertions ?? target?.earlExport?.maxAssertions ?? undefined;
  const artifacts = buildEarlExport({
    target,
    week: loaded.week,
    requestedWeek: loaded.requestedWeek,
    summary: loaded.summary,
    records: loaded.records,
    runs: loaded.runs,
    sampling,
    generatedAt,
    ...(effectiveMax != null ? { maxAssertions: effectiveMax } : {}),
    runId,
    includeCarriedForward,
    synthetic,
    bugs,
    profile,
    redactParams: redactParams ?? target?.api_redact_params ?? [],
  });
  return {
    ...artifacts,
    loaded,
  };
}

/** Read a published export's coverage manifest and the lineage it describes. */
export function readEarlArtifactCoverage(reportDir) {
  const coveragePath = path.join(reportDir, 'earl-coverage.json');
  const jsonldPath = path.join(reportDir, 'earl.jsonld');
  if (!fs.existsSync(coveragePath) || !fs.existsSync(jsonldPath)) return null;
  const coverage = readJson(coveragePath);
  if (!coverage || typeof coverage !== 'object') return null;
  return coverage;
}

/**
 * The report links to an export only when its lineage matches the current
 * page-record snapshot. A coverage file from another data snapshot is stale
 * and is not presented as current.
 */
export function currentEarlLink(reportDir, { target, week, records }) {
  const coverage = readEarlArtifactCoverage(reportDir);
  if (!coverage) return null;
  if (coverage.schemaVersion !== EARL_COVERAGE_SCHEMA_VERSION) return null;
  if (coverage.source?.week !== week || coverage.source?.targetKey !== (target.key ?? target.domain)) return null;
  if (Array.isArray(records)) {
    const scopedRunId = coverage.scope?.runScoped === true ? coverage.source?.runId ?? null : null;
    const scopedRecords = scopedRunId
      ? records.filter((record) => record?.runId === scopedRunId)
      : records;
    const expected = earlSourceLineageId({ target, week, records: scopedRecords });
    if (coverage.source?.sourceLineageId !== expected) return null;
  }
  return {
    jsonld: 'earl.jsonld',
    coverage: 'earl-coverage.json',
    status: coverage.status ?? null,
    assertionCount: coverage.counts?.assertions ?? null,
    synthetic: coverage.synthetic === true,
    statusReasons: Array.isArray(coverage.statusReasons) ? coverage.statusReasons : [],
    sourceLineageId: coverage.source?.sourceLineageId ?? null,
  };
}

/** Remove export artifacts for a week so a failed/disabled export cannot be served as current. */
export function removeEarlArtifacts(reportDir) {
  let removed = 0;
  for (const name of ['earl.jsonld', 'earl-coverage.json']) {
    const file = path.join(reportDir, name);
    try {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
        removed++;
      }
    } catch {
      /* removal is best-effort; the link is still omitted */
    }
  }
  return removed;
}
