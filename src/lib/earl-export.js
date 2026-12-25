/**
 * Opt-in EARL 1.0 JSON-LD export.
 *
 * This module is pure: it does not scan, fetch, launch a browser or read the
 * clock. It turns the already-stored per-page records of ONE pinned week into
 * a portable EARL 1.0 graph plus a coverage manifest. Existing records,
 * finding IDs, fingerprints, summaries and APIs remain authoritative.
 *
 * EARL 1.0 is a W3C Working Group Note, not a Recommendation. One assertion
 * below means one engine explicitly reported one outcome for one native rule
 * on one page. It is not a WCAG conformance claim and an absent assertion is
 * never evidence of a pass.
 *
 * @module earl-export
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

import { actMappingProvenance, actRuleIdsFor } from './act.js';
import { redactUrl } from './api-redact.js';
import { patternIdFor, findingRef } from './bug-report.js';
import { computeA11yOccurrenceFingerprint, computeA11yPatternFingerprint } from './fingerprint-core.js';
import { observationId, occurrenceId } from './occurrence.js';
import { pageFingerprint } from './page-records.js';
import { rulePlainLabel } from './rule-label.js';
import { normalizeRate, shouldRun } from './sampling.js';
import { alfaRuleMetadata, wcagCriterion } from './wcag.js';

export const EARL_EXPORT_SCHEMA_VERSION = 'vital-core-earl/1';
export const EARL_COVERAGE_SCHEMA_VERSION = 'vital-core-earl-coverage/1';
export const EARL_CONTEXT_VERSION = 'vital-core-earl-context/1';
// v2: unresolved locators include their source occurrence in the identity so
// lossy ALFA serialized descriptions cannot collapse distinct nodes.
export const EARL_ASSERTION_ID_PROFILE = 'vital-core-earl-assertion/v2';
export const EARL_EXTENSION_NAMESPACE = 'https://mgifford.github.io/vital-core/ns/earl#';
export const DEFAULT_MAX_EARL_ASSERTIONS = 10000;

export const EARL_OUTCOME_IRI = Object.freeze({
  failed: 'earl:failed',
  passed: 'earl:passed',
  cantTell: 'earl:cantTell',
  inapplicable: 'earl:inapplicable',
  untested: 'earl:untested',
});
export const EARL_OUTCOME_NAMES = Object.freeze(Object.keys(EARL_OUTCOME_IRI));

export const EARL_JSONLD_CONTEXT = Object.freeze(
  JSON.parse(fs.readFileSync(new URL('../data/earl-context.json', import.meta.url), 'utf8'))
);

export class EarlExportError extends Error {
  constructor(message, code = 'invalid-source', details = {}) {
    super(message);
    this.name = 'EarlExportError';
    this.code = code;
    this.details = details;
  }
}

const A11Y_ENGINE_IDS = Object.freeze(['axe', 'alfa']);
const ENGINE_KEYS = Object.freeze({ axe: 'axe-core', alfa: 'alfa' });
const ENGINE_TOOL_NAMES = Object.freeze({ axe: 'axe-core', alfa: 'Siteimprove Alfa' });
const ENGINE_LABELS = Object.freeze({ axe: 'axe-core', alfa: 'Alfa' });
const ENGINE_RECORD_KEYS = Object.freeze({ axe: 'axe', alfa: 'alfa' });
const RULE_RESULT_KEYS = Object.freeze({ axe: 'violations', alfa: 'failed' });
const ENGINE_VERSION_SOURCE = Object.freeze({ axe: 'violationCount', alfa: 'failedCount' });

function digest(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return crypto.createHash('sha256').update(text).digest('hex');
}

function sha256(value) {
  return digest(value);
}

function unique(values) {
  return [...new Set(values.filter((value) => value !== null && value !== undefined && value !== ''))];
}

function finiteNumber(value) {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function clipString(value, max = 500) {
  if (value === null || value === undefined) return null;
  const text = String(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  return text.slice(0, max);
}

function pruneNullish(value) {
  if (Array.isArray(value)) {
    return value
      .map(pruneNullish)
      .filter((entry) => entry !== null && entry !== undefined);
  }
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === null || entry === undefined) continue;
    out[key] = pruneNullish(entry);
  }
  return out;
}

function countsByOutcome() {
  return { failed: 0, passed: 0, cantTell: 0, inapplicable: 0, untested: 0 };
}

function addCounts(target, source) {
  for (const outcome of EARL_OUTCOME_NAMES) target[outcome] += source[outcome] ?? 0;
  return target;
}

function normalizeOutcome(value) {
  const text = String(value ?? '').trim().toLowerCase().replace(/[-_\s]/g, '');
  if (text === 'failed' || text === 'failure') return 'failed';
  if (text === 'passed' || text === 'pass') return 'passed';
  if (text === 'canttell') return 'cantTell';
  if (text === 'inapplicable' || text === 'notapplicable') return 'inapplicable';
  if (text === 'untested' || text === 'nottested') return 'untested';
  return null;
}

function normalizeEngineId(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (text === 'axe' || text === 'axe-core' || text === 'axecore') return 'axe';
  if (text === 'alfa' || text === 'siteimprove alfa' || text === 'siteimprovealfa') return 'alfa';
  return null;
}

function engineKey(engineId) {
  return ENGINE_KEYS[engineId];
}

function engineResult(record, engineId) {
  return record?.[ENGINE_RECORD_KEYS[engineId]] ?? null;
}

function viewportLabel(viewport) {
  if (!viewport || typeof viewport !== 'object') return null;
  const width = finiteNumber(viewport.width);
  const height = finiteNumber(viewport.height);
  if (width === null || height === null) return null;
  return `${width}x${height}`;
}

function contextForRecord(record, runById) {
  const run = runById?.get(record?.runId) ?? null;
  const context =
    record?.axe?.context && typeof record.axe.context === 'object'
      ? record.axe.context
      : record?.alfa?.context && typeof record.alfa.context === 'object'
        ? record.alfa.context
        : null;
  const viewport = context?.viewport ?? run?.browser?.viewport ?? null;
  const userAgent = clipString(context?.user_agent ?? run?.browser?.userAgent ?? null, 500);
  const consentState = record?.consent?.state ?? null;
  const browser = context || run ? 'chromium' : null;
  const viewportText = viewportLabel(viewport);
  const colorScheme = context?.color_scheme ?? null;
  const forcedColors = context?.forced_colors ?? null;
  const reducedMotion = context?.reduced_motion ?? null;
  const locale = context?.locale ?? null;
  const contextKey = [
    browser ?? 'unknown-browser',
    viewportText ?? 'unknown-viewport',
    colorScheme ?? 'unknown-color-scheme',
    forcedColors ?? 'unknown-forced-colors',
    reducedMotion ?? 'unknown-reduced-motion',
    locale ?? 'unknown-locale',
    consentState ?? 'no-consent-state',
  ].join('|');
  return {
    browser,
    viewport: viewportText,
    viewportObject: viewport && typeof viewport === 'object' ? { width: finiteNumber(viewport.width), height: finiteNumber(viewport.height) } : null,
    colorScheme,
    forcedColors,
    reducedMotion,
    locale,
    userAgent,
    consentState,
    contextKey,
    deviceScaleFactor: finiteNumber(context?.device_scale_factor),
    finalUrl: context?.final_url ?? null,
  };
}

function mergeContext(base, entry) {
  if (!entry || typeof entry !== 'object') return base;
  const next = { ...base };
  if (entry.browser) next.browser = clipString(entry.browser, 80);
  if (entry.colorScheme ?? entry.color_scheme) next.colorScheme = entry.colorScheme ?? entry.color_scheme;
  if (entry.forcedColors ?? entry.forced_colors) next.forcedColors = entry.forcedColors ?? entry.forced_colors;
  if (entry.reducedMotion ?? entry.reduced_motion) next.reducedMotion = entry.reducedMotion ?? entry.reduced_motion;
  if (entry.locale) next.locale = clipString(entry.locale, 60);
  if (entry.userAgent) next.userAgent = clipString(entry.userAgent, 500);
  if (entry.consentState ?? entry.consent_state) next.consentState = entry.consentState ?? entry.consent_state;
  if (entry.finalUrl ?? entry.final_url) next.finalUrl = clipString(entry.finalUrl ?? entry.final_url, 2000);
  if (entry.viewport && typeof entry.viewport === 'object') {
    next.viewport = viewportLabel(entry.viewport);
    next.viewportObject = { width: finiteNumber(entry.viewport.width), height: finiteNumber(entry.viewport.height) };
  }
  next.contextKey = [
    next.browser ?? 'unknown-browser',
    next.viewport ?? 'unknown-viewport',
    next.colorScheme ?? 'unknown-color-scheme',
    next.forcedColors ?? 'unknown-forced-colors',
    next.reducedMotion ?? 'unknown-reduced-motion',
    next.locale ?? 'unknown-locale',
    next.consentState ?? 'no-consent-state',
  ].join('|');
  return next;
}

function pointerEscape(value) {
  return String(value).replace(/~/g, '~0').replace(/\//g, '~1');
}

function recordRefFor(record) {
  const id = record?.pageId ?? 'unknown-page';
  return `pages/${pointerEscape(id)}.json`;
}

function axeWcagScs(tags) {
  const out = [];
  for (const tag of Array.isArray(tags) ? tags : []) {
    const match = /^wcag(\d)(\d)(\d+)$/.exec(String(tag));
    if (match) out.push(`${match[1]}.${match[2]}.${match[3]}`);
  }
  return unique(out);
}

function wcagScsFor(engineId, ruleId, rule) {
  if (engineId === 'axe') return axeWcagScs(rule?.tags);
  return alfaRuleMetadata(ruleId).wcagScs;
}

function ruleLabel(engineId, ruleId, rule) {
  const title = rulePlainLabel(engineId === 'axe' ? 'axe-core' : 'alfa', ruleId, {
    help: rule?.help ?? null,
    wcag: null,
  });
  return clipString(title, 300) ?? ruleId;
}

function targetIdFor(record, locator, resolution) {
  if (resolution !== 'resolved' || !locator) return null;
  return `urn:vital-core:target:${sha256([
    EARL_ASSERTION_ID_PROFILE,
    record.pageId ?? record.url ?? null,
    record.runId ?? null,
    record.scannedAt ?? null,
    locator,
  ]).slice(0, 24)}`;
}

function axeLocatorInfo(example) {
  const locator = clipString(example?.target ?? example?.selector ?? null, 1000);
  const path = Array.isArray(example?.target_path) && example.target_path.length > 1;
  const element = example?.element;
  if (path || element?.reason === 'frame-or-shadow-path') {
    return {
      locator,
      locatorType: 'frame-or-shadow-path',
      locatorField: 'target',
      resolution: 'unsupported',
      resolutionMethod: 'none',
      resolutionConfidence: 'none',
      resolvedTargetId: null,
      targetCandidates: [],
      ambiguity: 'frame-or-shadow-path',
    };
  }
  if (!locator) {
    return {
      locator: null,
      locatorType: 'none',
      locatorField: null,
      resolution: 'unresolved',
      resolutionMethod: 'none',
      resolutionConfidence: 'none',
      resolvedTargetId: null,
      targetCandidates: [],
      ambiguity: 'missing-locator',
    };
  }
  if (element && element.available === true) {
    const matches = Number.isInteger(element.selector_matches) ? element.selector_matches : null;
    if (matches === 1) {
      return {
        locator,
        locatorType: 'css',
        locatorField: 'target',
        resolution: 'resolved',
        resolutionMethod: 'css',
        resolutionConfidence: 'high',
        resolvedTargetId: null,
        targetCandidates: [],
        ambiguity: null,
      };
    }
    if (matches !== null && matches > 1) {
      return {
        locator,
        locatorType: 'css',
        locatorField: 'target',
        resolution: 'ambiguous',
        resolutionMethod: 'css',
        resolutionConfidence: 'none',
        resolvedTargetId: null,
        targetCandidates: [],
        ambiguity: `selector-matched-${matches}-elements`,
      };
    }
    if (matches === 0) {
      return {
        locator,
        locatorType: 'css',
        locatorField: 'target',
        resolution: 'unresolved',
        resolutionMethod: 'css',
        resolutionConfidence: 'none',
        resolvedTargetId: null,
        targetCandidates: [],
        ambiguity: 'selector-matched-no-elements',
      };
    }
    return {
      locator,
      locatorType: 'css',
      locatorField: 'target',
      resolution: 'unverified',
      resolutionMethod: 'css',
      resolutionConfidence: 'none',
      resolvedTargetId: null,
      targetCandidates: [],
      ambiguity: 'selector-match-count-unavailable',
    };
  }
  if (element && element.available === false) {
    return {
      locator,
      locatorType: 'css',
      locatorField: 'target',
      resolution: 'unresolved',
      resolutionMethod: 'css',
      resolutionConfidence: 'none',
      resolvedTargetId: null,
      targetCandidates: [],
      ambiguity: element.reason ?? 'element-evidence-unavailable',
    };
  }
  return {
    locator,
    locatorType: 'css',
    locatorField: 'target',
    resolution: 'unverified',
    resolutionMethod: 'none',
    resolutionConfidence: 'none',
    resolvedTargetId: null,
    targetCandidates: [],
    ambiguity: 'no-stored-element-evidence',
  };
}

function alfaLocatorInfo(example) {
  const locator = clipString(example?.target ?? example?.selector ?? null, 1000);
  return {
    locator,
    locatorType: locator ? 'serialized-node-description' : 'none',
    locatorField: locator ? 'target' : null,
    resolution: 'unresolved',
    resolutionMethod: 'none',
    resolutionConfidence: 'none',
    resolvedTargetId: null,
    targetCandidates: [],
    ambiguity: locator ? 'serialized-node-description-not-a-selector' : 'missing-locator',
  };
}

function sourceKeyFor(descriptor) {
  const identity = [
    EARL_ASSERTION_ID_PROFILE,
    descriptor.runId ?? null,
    descriptor.pageId ?? null,
    descriptor.scannedAt ?? null,
    descriptor.engineId,
    descriptor.engineVersion ?? null,
    descriptor.ruleId,
    descriptor.outcome,
    descriptor.url ?? null,
    descriptor.locator ?? null,
    descriptor.htmlEvidence ?? null,
    descriptor.contextKey ?? null,
    descriptor.component ?? null,
  ];
  // A serialized-node description (ALFA) or other unresolved locator is not
  // a target identity: three retained `<p>` descriptions can be three
  // different nodes. Keep their source occurrence in the key so only a
  // resolved, unique element may be treated as an exact repeat.
  if (descriptor.resolution !== 'resolved') identity.push(descriptor.rawEvidenceRef ?? null);
  return sha256(JSON.stringify(identity));
}

function assertionIdFor(runId, sourceKey) {
  return `urn:vital-core:assertion:${sha256(JSON.stringify([
    EARL_ASSERTION_ID_PROFILE,
    runId ?? null,
    sourceKey,
  ]))}`;
}

function testIdFor(engineId, ruleId) {
  return `urn:vital-core:test:${engineId}:${encodeURIComponent(String(ruleId))}`;
}

function toolIdFor(engineId, version) {
  return `urn:vital-core:tool:${engineId}:${encodeURIComponent(String(version ?? 'unknown'))}`;
}

function encodeActRuleId(actRuleId) {
  return encodeURIComponent(String(actRuleId));
}

function resultIdFor(assertionId) {
  return `${assertionId}:result`;
}

function pointerIdFor(assertionId) {
  return `${assertionId}:pointer`;
}

function normalizeCap(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_MAX_EARL_ASSERTIONS;
  return Math.floor(parsed);
}

function existingFindingIdentity({ target, record, engineId, ruleId, locator, component, engineVersion }) {
  const engine = engineKey(engineId);
  const patternId = patternIdFor(engine, ruleId);
  const occurrence = occurrenceId(patternId, {
    url: record?.url ?? '',
    target: locator ?? '',
    component: component ?? null,
  });
  const observation = observationId(occurrence, {
    page_id: record?.pageId ?? null,
    run_id: record?.runId ?? null,
    scanned_at: record?.scannedAt ?? null,
    engine_key: engine,
    engine_version: engineVersion ?? null,
    consent_state: record?.consent?.state ?? null,
  });
  const pattern = computeA11yPatternFingerprint(target.domain, engine, ruleId, locator ?? '');
  const occurrenceFingerprint = computeA11yOccurrenceFingerprint(pattern.fingerprint, record?.url ?? target.domain);
  return {
    patternId,
    findingRef: findingRef(target, patternId),
    occurrenceId: occurrence,
    observationId: observation,
    a11yPatternFingerprint: pattern.fingerprint,
    a11yPatternDisplayId: pattern.displayId,
    a11yOccurrenceFingerprint: occurrenceFingerprint.fingerprint,
    a11yOccurrenceDisplayId: occurrenceFingerprint.displayId,
  };
}

function baseDescriptor({
  target,
  record,
  week,
  engineId,
  engineVersion,
  ruleId,
  ruleTitle,
  ruleUrl,
  outcome,
  message,
  messageSource,
  locatorInfo,
  context,
  component,
  impact,
  tags,
  wcagScs,
  actRuleIds,
  htmlEvidence,
  rawEvidenceRef,
  samplingRate,
  sourceType,
}) {
  const locator = locatorInfo.locator;
  const resolution = locatorInfo.resolution;
  const resolvedTargetId = locatorInfo.resolvedTargetId ?? targetIdFor(record, locator, resolution);
  const identity = existingFindingIdentity({
    target,
    record,
    engineId,
    ruleId,
    locator,
    component,
    engineVersion,
  });
  return {
    sourceType,
    scope: locator ? 'element' : 'page',
    target,
    week,
    record,
    engineId,
    engineKey: engineKey(engineId),
    engineVersion: engineVersion ?? null,
    ruleId,
    ruleTitle,
    ruleUrl: ruleUrl ?? null,
    outcome,
    message: clipString(message, 500),
    messageSource,
    url: record?.url ?? null,
    pageId: record?.pageId ?? null,
    runId: record?.runId ?? null,
    scannedAt: record?.scannedAt ?? null,
    locator,
    locatorType: locatorInfo.locatorType,
    locatorField: locatorInfo.locatorField,
    resolution,
    resolutionMethod: locatorInfo.resolutionMethod,
    resolutionConfidence: locatorInfo.resolutionConfidence,
    resolvedTargetId,
    targetCandidates: Array.isArray(locatorInfo.targetCandidates) ? locatorInfo.targetCandidates : [],
    ambiguity: locatorInfo.ambiguity ?? null,
    htmlEvidence: typeof htmlEvidence === 'string' ? htmlEvidence.slice(0, 4000) : null,
    component: component ?? null,
    impact: impact ?? null,
    tags: Array.isArray(tags) ? tags : [],
    wcagScs: Array.isArray(wcagScs) ? wcagScs : [],
    actRuleIds: Array.isArray(actRuleIds) ? actRuleIds : [],
    browser: context.browser,
    viewport: context.viewport,
    colorScheme: context.colorScheme,
    forcedColors: context.forcedColors,
    reducedMotion: context.reducedMotion,
    locale: context.locale,
    userAgent: context.userAgent,
    consentState: context.consentState,
    contextKey: context.contextKey,
    finalUrl: context.finalUrl,
    interactionState: record?.consent?.state ?? context.consentState ?? null,
    rawEvidenceRef,
    recordRef: recordRefFor(record),
    screenshotAvailable: record?.screenshot?.available === true,
    samplingRate,
    ...identity,
  };
}

function sortById(list) {
  return [...list].sort((left, right) => {
    const a = String(left?.url ?? left?.pageId ?? '');
    const b = String(right?.url ?? right?.pageId ?? '');
    if (a !== b) return a.localeCompare(b);
    return String(left?.pageId ?? '').localeCompare(String(right?.pageId ?? ''));
  });
}

function descriptorsFromExamples({ target, week, record, runById, samplingRates }) {
  const descriptors = [];
  for (const engineId of A11Y_ENGINE_IDS) {
    const result = engineResult(record, engineId);
    if (!result || result.skipped === true) continue;
    const rules = result[RULE_RESULT_KEYS[engineId]];
    if (!rules || typeof rules !== 'object') continue;
    const engineVersion = result.version ?? null;
    const context = contextForRecord(record, runById);
    const ruleIds = Object.keys(rules).sort();
    for (const ruleId of ruleIds) {
      const rule = rules[ruleId] ?? {};
      const examples = Array.isArray(rule.examples) ? rule.examples : [];
      for (let index = 0; index < examples.length; index++) {
        const example = examples[index];
        const locatorInfo = engineId === 'axe' ? axeLocatorInfo(example) : alfaLocatorInfo(example);
        const evidenceRef = engineId === 'axe'
          ? `${recordRefFor(record)}#/axe/violations/${pointerEscape(ruleId)}/examples/${index}`
          : `${recordRefFor(record)}#/alfa/failed/${pointerEscape(ruleId)}/examples/${index}`;
        descriptors.push(baseDescriptor({
          target,
          record,
          week,
          engineId,
          engineVersion,
          ruleId,
          ruleTitle: ruleLabel(engineId, ruleId, rule),
          ruleUrl: engineId === 'axe' ? rule.helpUrl ?? null : rule.ruleUrl ?? null,
          outcome: 'failed',
          message: engineId === 'axe' ? rule.help ?? null : null,
          messageSource: engineId === 'axe' ? 'engine-rule-help' : null,
          locatorInfo,
          context,
          component: example?.component ?? null,
          impact: engineId === 'axe' ? rule.impact ?? null : null,
          tags: engineId === 'axe' ? rule.tags ?? [] : [],
          wcagScs: wcagScsFor(engineId, ruleId, rule),
          actRuleIds: actRuleIdsFor(engineKey(engineId), ruleId),
          htmlEvidence: example?.html ?? null,
          rawEvidenceRef: evidenceRef,
          samplingRate: samplingRates[engineId] ?? null,
          sourceType: 'page-example',
        }));
      }
    }
  }
  return descriptors;
}

function explicitOutcomeEntries(record) {
  const entries = [];
  if (Array.isArray(record?.explicitOutcomes)) {
    for (let index = 0; index < record.explicitOutcomes.length; index++) {
      entries.push({
        entry: record.explicitOutcomes[index],
        rawEvidenceRef: `${recordRefFor(record)}#/explicitOutcomes/${index}`,
        defaultEngineId: null,
      });
    }
  }
  for (const engineId of A11Y_ENGINE_IDS) {
    const list = record?.[ENGINE_RECORD_KEYS[engineId]]?.explicitOutcomes;
    if (!Array.isArray(list)) continue;
    for (let index = 0; index < list.length; index++) {
      entries.push({
        entry: list[index],
        rawEvidenceRef: `${recordRefFor(record)}#/${ENGINE_RECORD_KEYS[engineId]}/explicitOutcomes/${index}`,
        defaultEngineId: engineId,
      });
    }
  }
  return entries;
}

function descriptorsFromExplicitOutcomes({ target, week, record, runById, samplingRates }) {
  const descriptors = [];
  const unusable = [];
  for (const { entry, rawEvidenceRef, defaultEngineId } of explicitOutcomeEntries(record)) {
    if (!entry || typeof entry !== 'object') {
      unusable.push({ reason: 'not-an-object', rawEvidenceRef });
      continue;
    }
    const engineId = normalizeEngineId(entry.engine ?? defaultEngineId);
    const ruleId = clipString(entry.ruleId ?? entry.rule ?? null, 200);
    const outcome = normalizeOutcome(entry.outcome);
    if (!engineId) {
      unusable.push({ reason: 'unsupported-engine', rawEvidenceRef });
      continue;
    }
    if (!ruleId) {
      unusable.push({ reason: 'missing-rule', rawEvidenceRef });
      continue;
    }
    if (!outcome) {
      unusable.push({ reason: 'unsupported-outcome', rawEvidenceRef });
      continue;
    }
    const result = engineResult(record, engineId);
    const engineVersion = entry.engineVersion ?? result?.version ?? null;
    const contextBase = contextForRecord(record, runById);
    const context = mergeContext(contextBase, entry);
    const locatorText = entry.locator ?? entry.target ?? entry.xpath ?? entry.selector ?? null;
    const locator = typeof locatorText === 'string' ? clipString(locatorText, 1000) : null;
    const locatorType = entry.locatorType ?? entry.locator_type ?? (locator ? 'none' : 'none');
    const resolution = entry.resolution ?? (locator ? 'unverified' : 'unresolved');
    const locatorInfo = {
      locator,
      locatorType,
      locatorField: entry.locatorField ?? entry.locator_field ?? (locator ? 'locator' : null),
      resolution,
      resolutionMethod: entry.resolutionMethod ?? entry.resolution_method ?? (resolution === 'resolved' || resolution === 'ambiguous' ? locatorType : 'none'),
      resolutionConfidence: entry.resolutionConfidence ?? entry.resolution_confidence ?? (resolution === 'resolved' ? 'high' : 'none'),
      resolvedTargetId: entry.resolvedTargetId ?? entry.resolved_target_id ?? null,
      targetCandidates: Array.isArray(entry.targetCandidates) ? entry.targetCandidates : Array.isArray(entry.target_candidates) ? entry.target_candidates : [],
      ambiguity: entry.ambiguity ?? (resolution === 'resolved' ? null : 'unresolved'),
    };
    descriptors.push(baseDescriptor({
      target,
      record,
      week,
      engineId,
      engineVersion,
      ruleId,
      ruleTitle: clipString(entry.ruleTitle ?? entry.rule_title ?? ruleId, 300),
      ruleUrl: entry.ruleUrl ?? entry.rule_url ?? null,
      outcome,
      message: entry.message ?? entry.originalMessage ?? null,
      messageSource: entry.message ? 'explicit-outcome' : null,
      locatorInfo,
      context,
      component: entry.component ?? null,
      impact: entry.severity ?? entry.impact ?? null,
      tags: entry.tags ?? [],
      wcagScs: entry.wcagScs ?? entry.wcag_scs ?? entry.standardsReferences ?? [],
      actRuleIds: entry.actRuleIds ?? entry.act_rule_ids ?? [],
      htmlEvidence: entry.htmlEvidence ?? entry.html ?? null,
      rawEvidenceRef,
      samplingRate: samplingRates[engineId] ?? null,
      sourceType: 'explicit-outcome',
    }));
  }
  return { descriptors, unusable };
}

function pageStateFor(record) {
  const status = Number.isInteger(record?.status) ? record.status : null;
  if (record?.blocked || [401, 403, 429, 202].includes(status)) return 'blocked';
  if (record?.nonHtml) return 'nonHtml';
  if (status !== null && status >= 400) return 'httpError';
  if (status !== null && status < 200) return 'httpError';
  return 'eligible';
}

function countEngineRecords({ records, engineId, week, samplingRate, runById }) {
  const stats = {
    executedPages: 0,
    zeroResultPages: 0,
    failedPages: 0,
    skippedPages: 0,
    skippedReasons: {},
    notSampledPages: 0,
    notApplicablePages: 0,
    notExecutedPages: 0,
    executedWithoutVersionPages: 0,
    versions: [],
    versionSet: new Set(),
    failed: null,
    cantTell: null,
    declaredFailed: null,
    passedRules: null,
    hasCounts: false,
  };
  for (const record of records) {
    const result = engineResult(record, engineId);
    if (result && result.skipped === true) {
      stats.skippedPages++;
      const reason = result.skippedReason ?? 'unspecified';
      stats.skippedReasons[reason] = (stats.skippedReasons[reason] ?? 0) + 1;
      continue;
    }
    if (result) {
      stats.executedPages++;
      const version = typeof result.version === 'string' && result.version.trim() ? result.version.trim() : null;
      if (version) stats.versionSet.add(version);
      else stats.executedWithoutVersionPages++;
      const countKey = ENGINE_VERSION_SOURCE[engineId];
      const failed = finiteNumber(result[countKey]);
      const rules = result[RULE_RESULT_KEYS[engineId]];
      let ruleCount = null;
      if (rules && typeof rules === 'object') {
        for (const rule of Object.values(rules)) {
          const n = finiteNumber(rule?.count);
          if (n !== null) ruleCount = (ruleCount ?? 0) + n;
        }
      }
      if (failed !== null) {
        stats.hasCounts = true;
        stats.failed = (stats.failed ?? 0) + failed;
      } else if (ruleCount !== null) {
        stats.hasCounts = true;
        stats.failed = (stats.failed ?? 0) + ruleCount;
      }
      if (ruleCount !== null) stats.declaredFailed = (stats.declaredFailed ?? 0) + ruleCount;
      const cantTell = finiteNumber(engineId === 'axe' ? result.incompleteCount : result.cantTellCount);
      if (cantTell !== null) {
        stats.hasCounts = true;
        stats.cantTell = (stats.cantTell ?? 0) + cantTell;
      }
      if (engineId === 'alfa') {
        const passedRules = finiteNumber(result.passedRules);
        if (passedRules !== null) stats.passedRules = (stats.passedRules ?? 0) + passedRules;
      }
      const failureCount = finiteNumber(failed ?? ruleCount ?? 0) ?? 0;
      if (failureCount > 0) stats.failedPages++;
      else stats.zeroResultPages++;
      continue;
    }
    const state = pageStateFor(record);
    if (state !== 'eligible') {
      stats.notApplicablePages++;
      continue;
    }
    if (samplingRate !== null && record?.pageId && shouldRun(engineId, record.pageId, week, samplingRate) === false) {
      stats.notSampledPages++;
    } else {
      stats.notExecutedPages++;
    }
  }
  stats.versions = [...stats.versionSet].sort();
  delete stats.versionSet;
  stats.executionStatus =
    stats.executedPages === 0
      ? 'not-executed'
      : stats.skippedPages + stats.notSampledPages + stats.notApplicablePages + stats.notExecutedPages > 0
        ? 'partial'
        : 'executed';
  return stats;
}

function summaryNativeCounts(summary, engineId) {
  if (engineId === 'axe') {
    return {
      failed: finiteNumber(summary?.axe?.violationTotal ?? summary?.axe?.violationCount),
      cantTell: null,
      passed: null,
      inapplicable: null,
      untested: null,
    };
  }
  return {
    failed: finiteNumber(summary?.alfa?.failedTotal ?? summary?.alfa?.failedCount),
    cantTell: null,
    passed: null,
    inapplicable: null,
    untested: null,
  };
}

function sourceLineageIdFor({ target, week, records }) {
  return `vcs-${sha256(JSON.stringify([
    EARL_EXPORT_SCHEMA_VERSION,
    target?.key ?? target?.domain ?? null,
    target?.domain ?? null,
    week ?? null,
    ...records
      .map((record) => [
        record.pageId ?? null,
        record.url ?? null,
        record.runId ?? null,
        record.scannedAt ?? null,
        record.status ?? null,
        record.unchanged === true,
        // Metadata alone cannot detect an edited count/rule/example that
        // keeps the same run id and scannedAt. pageFingerprint excludes only
        // volatile measurement times and retains the record's content.
        pageFingerprint(record),
      ])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  ])).slice(0, 32)}`;
}

/** Deterministic identifier for the exact page-record snapshot an export describes. */
export function earlSourceLineageId({ target, week, records }) {
  return sourceLineageIdFor({ target, week, records: Array.isArray(records) ? records : [] });
}

function buildMappingsFor({ descriptor, mappingProvenance }) {
  const actMappings = [];
  const wcagMappings = [];
  for (const actRuleId of descriptor.actRuleIds) {
    actMappings.push({
      '@id': `urn:vital-core:act-rule:${encodeActRuleId(actRuleId)}`,
      '@type': 'vital:ActRuleMapping',
      'dct:title': `ACT rule ${actRuleId}`,
      'vital:actRuleId': actRuleId,
      'vital:actRuleUrl': `https://www.w3.org/WAI/standards-guidelines/act/rules/${encodeActRuleId(actRuleId)}/`,
      'vital:mappingSource': 'src/data/act-mapping.json',
      'vital:mappingGeneratedAt': mappingProvenance.generatedAt ?? null,
      'vital:mappingStatus': 'registry-listed',
      'vital:mappingVerification': 'source-derived-unverified',
      'vital:mappingObservedEngineVersion': descriptor.engineVersion,
      'vital:versionAlignment': 'unverified',
      'vital:versionAligned': null,
      'vital:equivalenceAsserted': false,
    });
  }
  for (const sc of descriptor.wcagScs) {
    const detail = wcagCriterion(sc);
    wcagMappings.push({
      '@id': `urn:vital-core:wcag:${detail?.wcag_version ?? 'unknown'}:${encodeActRuleId(sc)}`,
      '@type': 'vital:WcagCriterionMapping',
      'vital:wcagSc': sc,
      ...(detail
        ? {
            'dct:title': detail.name,
            'vital:level': detail.level,
            'vital:wcagVersion': detail.wcag_version,
          }
        : {}),
      'vital:mappingSource': descriptor.engineId === 'axe' ? 'axe-core rule tags' : 'src/data/alfa-wcag-rules.json',
      'vital:mappingStatus': descriptor.engineId === 'axe' ? 'reported-by-engine' : 'derived-metadata',
      'vital:mappingVerification': descriptor.engineId === 'axe' ? 'engine-reported-unverified' : 'registry-derived-unverified',
      'vital:mappingObservedEngineVersion': descriptor.engineVersion,
      'vital:versionAlignment': 'unverified',
      'vital:versionAligned': null,
      'vital:equivalenceAsserted': false,
    });
  }
  return { actMappings, wcagMappings };
}

function pointerNodeFor(descriptor, assertionId) {
  if (!descriptor.locator) return null;
  if (descriptor.locatorType !== 'css' && descriptor.locatorType !== 'xpath') return null;
  return pruneNullish({
    '@id': pointerIdFor(assertionId),
    '@type': ['ptr:Pointer', descriptor.locatorType === 'xpath' ? 'ptr:XPathPointer' : 'ptr:CSSSelectorPointer'],
    'ptr:reference': { '@id': descriptor.url },
    'ptr:expression': descriptor.locator,
    'vital:locatorType': descriptor.locatorType,
    'vital:nativeLocatorField': descriptor.locatorField,
    'vital:resolution': descriptor.resolution,
    'vital:resolutionMethod': descriptor.resolutionMethod,
    'vital:resolutionConfidence': descriptor.resolutionConfidence,
    'vital:resolvedTargetId': descriptor.resolvedTargetId,
    'vital:targetCandidates': descriptor.targetCandidates.length ? descriptor.targetCandidates : undefined,
    'vital:ambiguity': descriptor.ambiguity,
  });
}

function assertionNodeFor(descriptor, context) {
  const assertionId = assertionIdFor(descriptor.runId, context.sourceKey ?? sourceKeyFor(descriptor));
  const pointer = pointerNodeFor(descriptor, assertionId);
  const result = pruneNullish({
    '@id': resultIdFor(assertionId),
    '@type': 'earl:TestResult',
    'earl:outcome': { '@id': EARL_OUTCOME_IRI[descriptor.outcome] },
    ...(descriptor.scannedAt
      ? { 'dct:date': { '@value': descriptor.scannedAt, '@type': 'xsd:dateTime' } }
      : {}),
    'earl:info': descriptor.message ?? undefined,
    ...(pointer ? { 'earl:pointer': pointer } : {}),
  });

  const extension = pruneNullish({
    'vital:sourceObservationKey': context.sourceKey,
    'vital:sourceType': descriptor.sourceType,
    'vital:scope': descriptor.scope,
    'vital:rawEvidenceRef': descriptor.rawEvidenceRef,
    'vital:pageId': descriptor.pageId,
    'vital:runId': descriptor.runId,
    'vital:week': descriptor.week,
    'vital:observationId': descriptor.observationId,
    'vital:occurrenceId': descriptor.occurrenceId,
    'vital:patternId': descriptor.patternId,
    'vital:findingRef': descriptor.findingRef,
    'vital:patternFingerprint': descriptor.a11yPatternFingerprint,
    'vital:patternDisplayId': descriptor.a11yPatternDisplayId,
    'vital:occurrenceFingerprint': descriptor.a11yOccurrenceFingerprint,
    'vital:occurrenceDisplayId': descriptor.a11yOccurrenceDisplayId,
    'vital:nativeRuleId': descriptor.ruleId,
    'vital:ruleTitle': descriptor.ruleTitle,
    'vital:documentationUrl': descriptor.ruleUrl,
    'vital:messageSource': descriptor.messageSource,
    'vital:locatorType': descriptor.locatorType,
    'vital:nativeLocatorField': descriptor.locatorField,
    'vital:resolution': descriptor.resolution,
    'vital:resolutionMethod': descriptor.resolutionMethod,
    'vital:resolutionConfidence': descriptor.resolutionConfidence,
    'vital:resolvedTargetId': descriptor.resolvedTargetId,
    'vital:targetCandidates': descriptor.targetCandidates.length ? descriptor.targetCandidates : undefined,
    'vital:ambiguity': descriptor.ambiguity,
    'vital:browser': descriptor.browser,
    'vital:viewport': descriptor.viewport,
    'vital:colorScheme': descriptor.colorScheme,
    'vital:forcedColors': descriptor.forcedColors,
    'vital:reducedMotion': descriptor.reducedMotion,
    'vital:locale': descriptor.locale,
    'vital:userAgent': descriptor.userAgent,
    'vital:consentState': descriptor.consentState,
    'vital:contextKey': descriptor.contextKey,
    'vital:finalUrl': descriptor.finalUrl,
    'vital:urlRedacted': descriptor.urlRedacted === true ? true : undefined,
    'vital:interactionState': descriptor.interactionState,
    'vital:reportedStandardsReferences': descriptor.tags.length ? descriptor.tags : undefined,
    'vital:nativeImpact': descriptor.impact,
    'vital:samplingRate': descriptor.samplingRate,
    'vital:samplingWeek': descriptor.week,
    'vital:findingStatus': descriptor.findingStatus,
    'vital:findingEvidenceStatus': descriptor.findingEvidenceStatus,
    'vital:confirmed': descriptor.findingStatus === 'confirmed',
    'vital:findingHandling': descriptor.findingHandling,
    'vital:correlationIds': descriptor.correlationIds?.length ? descriptor.correlationIds : undefined,
    'vital:component': descriptor.component,
    'vital:htmlEvidenceAvailable': descriptor.htmlEvidence != null ? true : undefined,
    'vital:screenshotAvailable': descriptor.screenshotAvailable === true ? true : undefined,
    'vital:carriedForward': descriptor.carriedForward === true ? true : undefined,
    'vital:originalWeek': descriptor.carriedForward === true ? descriptor.originalWeek : undefined,
  });

  return pruneNullish({
    '@id': assertionId,
    '@type': 'earl:Assertion',
    'earl:assertedBy': { '@id': context.toolId },
    'earl:subject': { '@id': descriptor.url },
    'earl:test': { '@id': context.testId },
    'earl:mode': { '@id': 'earl:automatic' },
    'earl:result': result,
    ...extension,
  });
}

function toolNodeFor(engineId, version) {
  return pruneNullish({
    '@id': toolIdFor(engineId, version),
    '@type': ['earl:Software', 'earl:Assertor'],
    'dct:title': ENGINE_LABELS[engineId] ?? engineId,
    'doap:name': ENGINE_TOOL_NAMES[engineId] ?? engineId,
    ...(version ? { 'dct:hasVersion': version } : {}),
    'vital:engineId': engineId,
    'vital:versionKnown': Boolean(version),
    'vital:collectedBy': 'Vital Core',
  });
}

function testNodeFor(testId, descriptor, mappingProvenance) {
  const mappings = buildMappingsFor({ descriptor, mappingProvenance });
  return pruneNullish({
    '@id': testId,
    '@type': ['earl:TestCriterion', 'earl:TestCase'],
    'dct:title': `${descriptor.engineId}: ${descriptor.ruleId}`,
    'dct:description': descriptor.ruleTitle,
    'vital:engineId': descriptor.engineId,
    'vital:nativeRuleId': descriptor.ruleId,
    'vital:documentationUrl': descriptor.ruleUrl,
    'vital:reportedStandardsReferences': descriptor.tags.length ? descriptor.tags : undefined,
    'vital:wcagSuccessCriteria': descriptor.wcagScs.length ? descriptor.wcagScs : undefined,
    'vital:actRuleIds': descriptor.actRuleIds.length ? descriptor.actRuleIds : undefined,
    'vital:actMappings': mappings.actMappings.length ? mappings.actMappings : undefined,
    'vital:wcagMappings': mappings.wcagMappings.length ? mappings.wcagMappings : undefined,
  });
}

function aggregateSourceCaps({ records, redactParams = [] }) {
  const rows = [];
  for (const record of records) {
    for (const engineId of A11Y_ENGINE_IDS) {
      const result = engineResult(record, engineId);
      if (!result || result.skipped === true) continue;
      const rules = result[RULE_RESULT_KEYS[engineId]];
      if (!rules || typeof rules !== 'object') continue;
      for (const [ruleId, rule] of Object.entries(rules)) {
        const reported = finiteNumber(rule?.count) ?? 0;
        const retained = Array.isArray(rule?.examples) ? rule.examples.length : 0;
        const omitted = Math.max(0, reported - retained);
        if (omitted === 0 && rule?.examples_truncated !== true) continue;
        rows.push({
          engine: engineKey(engineId),
          engineId,
          ruleId,
          pageId: record.pageId ?? null,
          url: redactUrl(record.url ?? null, { denyParams: redactParams }),
          reported,
          retained,
          omitted,
          truncated: rule?.examples_truncated === true,
        });
      }
    }
  }
  rows.sort((a, b) =>
    a.engine.localeCompare(b.engine) ||
    a.ruleId.localeCompare(b.ruleId) ||
    String(a.url ?? '').localeCompare(String(b.url ?? ''))
  );
  const totals = addCounts(countsByOutcome(), { failed: rows.reduce((sum, row) => sum + row.omitted, 0) });
  return { perPageRuleCap: 3, byRule: rows, totals: { failed: totals.failed } };
}

function findingMetaFor(bugs) {
  const map = new Map();
  for (const bug of Array.isArray(bugs) ? bugs : []) {
    if (!bug?.pattern_id) continue;
    const meta = map.get(bug.pattern_id) ?? {
      evidenceStatus: null,
      handling: null,
      correlationIds: new Set(),
    };
    if (bug.evidence_status) meta.evidenceStatus = bug.evidence_status;
    if (bug.handling) meta.handling = bug.handling;
    for (const correlation of bug.cross_engine_correlations ?? []) {
      if (correlation?.correlation_id) meta.correlationIds.add(correlation.correlation_id);
    }
    map.set(bug.pattern_id, meta);
  }
  return map;
}

function confirmedFromEvidenceStatus(value) {
  if (!value) return false;
  return /confirmed|human-verified|manually-verified/i.test(String(value));
}

function applyFindingMeta(descriptor, findingMeta) {
  const meta = findingMeta.get(descriptor.patternId);
  const evidenceStatus = meta?.evidenceStatus ?? 'automated-indicator';
  const confirmed = confirmedFromEvidenceStatus(evidenceStatus);
  descriptor.findingEvidenceStatus = evidenceStatus;
  descriptor.findingStatus = confirmed ? 'confirmed' : 'reported';
  descriptor.findingHandling = meta?.handling ?? null;
  descriptor.correlationIds = meta?.correlationIds ? [...meta.correlationIds].sort() : [];
}

function recordsByRun(runs) {
  return new Map((Array.isArray(runs) ? runs : []).map((run) => [run?.runId, run]).filter(([id]) => id));
}

function addReason(reasons, text) {
  if (text && !reasons.includes(text)) reasons.push(text);
}

function sortedCounts(source) {
  const out = {};
  for (const key of Object.keys(source).sort()) out[key] = source[key];
  return out;
}

/**
 * Build the EARL graph and coverage manifest from one pinned week/run/page
 * record set.
 *
 * @param {object} input
 * @param {{key?: string, domain: string}} input.target
 * @param {string} input.week
 * @param {string} [input.requestedWeek]
 * @param {object|null} [input.summary]
 * @param {object[]|null} [input.records] resolved per-page records; null when page detail is unavailable
 * @param {object[]} [input.runs] run logs for this week
 * @param {Record<string, number|string>} [input.sampling]
 * @param {string|null} [input.generatedAt]
 * @param {number} [input.maxAssertions]
 * @param {string|null} [input.runId]
 * @param {boolean} [input.includeCarriedForward]
 * @param {boolean} [input.synthetic]
 * @param {object[]} [input.bugs] finding-level policy/correlation output for extension metadata
 * @param {string|null} [input.profile]
 * @returns {{earl: object, coverage: object, stats: object}}
 */
export function buildEarlExport(input = {}) {
  const {
    target,
    week,
    requestedWeek = week,
    summary = null,
    records = null,
    runs = [],
    sampling = {},
    generatedAt = null,
    maxAssertions = DEFAULT_MAX_EARL_ASSERTIONS,
    runId = null,
    includeCarriedForward = false,
    synthetic = false,
    bugs = null,
    profile = null,
    redactParams = [],
  } = input ?? {};

  if (!target || typeof target !== 'object' || !target.domain) {
    throw new EarlExportError('A target with a domain is required for EARL export.', 'unsupported-source');
  }
  if (!week || typeof week !== 'string') {
    throw new EarlExportError('A week is required for EARL export.', 'unsupported-source');
  }
  if (records !== null && !Array.isArray(records)) {
    throw new EarlExportError('records must be an array or null when page detail is unavailable.', 'unsupported-source');
  }
  const pageDetailAvailable = Array.isArray(records);
  const targetKey = target.key ?? target.domain;
  const targetForIdentity = { ...target, key: targetKey };
  const limit = normalizeCap(maxAssertions);
  const effectiveGeneratedAt = generatedAt ?? summary?.generatedAt ?? null;
  const runById = recordsByRun(runs);
  const samplingRates = {};
  for (const engineId of A11Y_ENGINE_IDS) {
    const key = engineId === 'axe' ? 'axe' : 'alfa';
    if (sampling && Object.prototype.hasOwnProperty.call(sampling, key)) samplingRates[engineId] = normalizeRate(sampling[key]);
    else if (sampling && Object.prototype.hasOwnProperty.call(sampling, engineKey(engineId))) samplingRates[engineId] = normalizeRate(sampling[engineKey(engineId)]);
    else samplingRates[engineId] = null;
  }
  const filteredRecords = sortById(
    (pageDetailAvailable ? records : []).filter((record) => !runId || record?.runId === runId)
  );
  const runIds = unique(filteredRecords.map((record) => record?.runId)).sort();
  const carriedForward = Boolean(requestedWeek && week && requestedWeek !== week);
  const carriedForwardExcluded = carriedForward && !includeCarriedForward;
  const findingMeta = findingMetaFor(bugs);
  const mappingProvenance = actMappingProvenance();

  const rawDescriptors = [];
  const explicitUnusable = [];
  for (const record of filteredRecords) {
    rawDescriptors.push(...descriptorsFromExamples({
      target: targetForIdentity,
      week,
      record,
      runById,
      samplingRates,
    }));
    const explicit = descriptorsFromExplicitOutcomes({
      target: targetForIdentity,
      week,
      record,
      runById,
      samplingRates,
    });
    rawDescriptors.push(...explicit.descriptors);
    for (const entry of explicit.unusable) {
      explicitUnusable.push({ ...entry, pageId: record?.pageId ?? null, url: record?.url ?? null });
    }
  }
  for (const descriptor of rawDescriptors) {
    const originalUrl = descriptor.url;
    descriptor.url = redactUrl(descriptor.url, { denyParams: redactParams });
    if (descriptor.finalUrl) descriptor.finalUrl = redactUrl(descriptor.finalUrl, { denyParams: redactParams });
    descriptor.urlRedacted = typeof descriptor.url === 'string' && descriptor.url !== originalUrl;
    applyFindingMeta(descriptor, findingMeta);
    descriptor.carriedForward = carriedForward;
    descriptor.originalWeek = carriedForward ? week : null;
  }

  const rawCounts = { axe: countsByOutcome(), alfa: countsByOutcome() };
  for (const descriptor of rawDescriptors) rawCounts[descriptor.engineId][descriptor.outcome]++;

  const dedupeSeen = new Set();
  const dedupeCounts = { axe: countsByOutcome(), alfa: countsByOutcome() };
  const dedupedDescriptors = [];
  for (const descriptor of rawDescriptors) {
    const key = sourceKeyFor(descriptor);
    if (dedupeSeen.has(key)) {
      dedupeCounts[descriptor.engineId][descriptor.outcome]++;
      continue;
    }
    dedupeSeen.add(key);
    dedupedDescriptors.push(descriptor);
  }

  const eligibleDescriptors = carriedForwardExcluded ? [] : dedupedDescriptors;
  const selectedDescriptors = eligibleDescriptors.slice(0, limit);
  const exportCapOmittedDescriptors = eligibleDescriptors.slice(limit);
  const exportCapOmittedCounts = { axe: countsByOutcome(), alfa: countsByOutcome() };
  for (const descriptor of exportCapOmittedDescriptors) exportCapOmittedCounts[descriptor.engineId][descriptor.outcome]++;
  const carriedForwardExcludedCounts = { axe: countsByOutcome(), alfa: countsByOutcome() };
  if (carriedForwardExcluded) {
    for (const descriptor of dedupedDescriptors) carriedForwardExcludedCounts[descriptor.engineId][descriptor.outcome]++;
  }

  const engineStats = {};
  for (const engineId of A11Y_ENGINE_IDS) {
    engineStats[engineId] = countEngineRecords({
      records: filteredRecords,
      engineId,
      week,
      samplingRate: samplingRates[engineId],
      runById,
    });
  }

  const sourceCaps = aggregateSourceCaps({ records: filteredRecords, redactParams });
  const sourceCapOmittedByEngine = { axe: countsByOutcome(), alfa: countsByOutcome() };
  for (const row of sourceCaps.byRule) sourceCapOmittedByEngine[row.engineId].failed += row.omitted;

  for (const engineId of A11Y_ENGINE_IDS) {
    const stats = engineStats[engineId];
    if (!stats.hasCounts && rawCounts[engineId].failed > 0) {
      stats.failed = rawCounts[engineId].failed;
      stats.hasCounts = true;
    }
    for (const outcome of EARL_OUTCOME_NAMES) {
      if (outcome === 'failed' || outcome === 'cantTell') continue;
      if ((stats[outcome] === undefined || stats[outcome] === null) && rawCounts[engineId][outcome] > 0) {
        stats[outcome] = rawCounts[engineId][outcome];
      }
    }
  }

  if (!pageDetailAvailable && summary) {
    for (const engineId of A11Y_ENGINE_IDS) {
      const native = summaryNativeCounts(summary, engineId);
      const stats = engineStats[engineId];
      stats.failed = native.failed;
      stats.cantTell = native.cantTell;
      stats.hasCounts = native.failed !== null;
      stats.versions = [];
      if (typeof summary?.[ENGINE_RECORD_KEYS[engineId]]?.version === 'string') {
        stats.versions = [summary[ENGINE_RECORD_KEYS[engineId]].version];
      }
    }
  }

  const nativeCounts = {};
  const assertedCounts = {};
  const aggregateOnly = {};
  const aggregateOnlyTotal = countsByOutcome();
  const sourceCapOmitted = {};
  const exportCapOmitted = {};
  const dedupeCountsByEngine = {};
  const perEngine = {};
  const statusReasons = [];

  for (const engineId of A11Y_ENGINE_IDS) {
    const stats = engineStats[engineId];
    const native = {
      failed: stats.failed ?? null,
      cantTell: stats.cantTell ?? null,
      passed: stats.passed ?? null,
      inapplicable: stats.inapplicable ?? null,
      untested: stats.untested ?? null,
    };
    for (const outcome of EARL_OUTCOME_NAMES) {
      if (native[outcome] === null && rawCounts[engineId][outcome] > 0) native[outcome] = rawCounts[engineId][outcome];
    }
    const asserted = countsByOutcome();
    for (const descriptor of selectedDescriptors) {
      if (descriptor.engineId === engineId) asserted[descriptor.outcome]++;
    }
    const exportOmitted = exportCapOmittedCounts[engineId];
    const dedupe = dedupeCounts[engineId];
    const sourceCap = sourceCapOmittedByEngine[engineId];
    const excluded = carriedForwardExcludedCounts[engineId];
    const agg = countsByOutcome();
    for (const outcome of EARL_OUTCOME_NAMES) {
      if (native[outcome] === null) continue;
      const remaining = native[outcome] - asserted[outcome] - exportOmitted[outcome] - dedupe[outcome] - sourceCap[outcome] - excluded[outcome];
      if (remaining > 0) agg[outcome] = remaining;
    }
    nativeCounts[engineId] = native;
    assertedCounts[engineId] = asserted;
    aggregateOnly[engineId] = agg;
    addCounts(aggregateOnlyTotal, agg);
    sourceCapOmitted[engineId] = sourceCap;
    exportCapOmitted[engineId] = exportOmitted;
    dedupeCountsByEngine[engineId] = dedupe;
    const differenceReasons = [];
    for (const outcome of EARL_OUTCOME_NAMES) {
      if (native[outcome] !== null && agg[outcome] > 0) {
        differenceReasons.push(`${outcome}: ${agg[outcome]} native count(s) have no named explicit source observation (aggregate-only)`);
      }
      if (native[outcome] !== null && native[outcome] < asserted[outcome] + exportOmitted[outcome] + dedupe[outcome] + sourceCap[outcome] + excluded[outcome]) {
        differenceReasons.push(`${outcome}: named assertions exceed the reported aggregate count; the aggregate is not comparable`);
      }
    }
    if (stats.skippedPages > 0) {
      differenceReasons.push(`${stats.skippedPages} page(s) were skipped by this engine: ${JSON.stringify(stats.skippedReasons)}`);
    }
    perEngine[engineId] = {
      engineKey: engineKey(engineId),
      executionStatus: stats.executionStatus,
      executedPages: stats.executedPages,
      zeroResultPages: stats.zeroResultPages,
      failedPages: stats.failedPages,
      skippedPages: stats.skippedPages,
      skippedReasons: stats.skippedReasons,
      notSampledPages: stats.notSampledPages,
      notApplicablePages: stats.notApplicablePages,
      notExecutedPages: stats.notExecutedPages,
      versions: stats.versions,
      executedWithoutVersionPages: stats.executedWithoutVersionPages,
      samplingRate: samplingRates[engineId],
      nativeCounts: native,
      assertedCounts: asserted,
      sourceCapOmitted: sourceCap,
      exportCapOmitted: exportOmitted,
      deduplicatedRepeats: dedupe,
      carriedForwardExcluded: excluded,
      aggregateOnly: agg,
      ...(engineId === 'alfa' ? { aggregateRuleCounts: { passedRules: stats.passedRules ?? null } } : {}),
      differenceReasons,
    };

    if (stats.skippedPages > 0) {
      addReason(statusReasons, `${engineId}: ${stats.skippedPages} page(s) skipped (${Object.keys(stats.skippedReasons).join(', ')})`);
    }
    if (stats.notSampledPages > 0) {
      addReason(statusReasons, `${engineId}: ${stats.notSampledPages} page(s) were outside the weekly sample`);
    }
    if (stats.notExecutedPages > 0) {
      addReason(statusReasons, `${engineId}: ${stats.notExecutedPages} eligible page(s) have no engine result`);
    }
    if (stats.executedPages === 0 && filteredRecords.length > 0) {
      addReason(statusReasons, `${engineId}: no page has an explicit engine result`);
    }
  }

  for (const outcome of EARL_OUTCOME_NAMES) {
    const total = sourceCapOmitted.axe[outcome] + sourceCapOmitted.alfa[outcome];
    if (total > 0) addReason(statusReasons, `source example cap omitted ${total} ${outcome} observation(s); see counts.sourceCapOmitted`);
  }
  const totalExportOmitted = exportCapOmittedDescriptors.length;
  if (totalExportOmitted > 0) addReason(statusReasons, `assertion cap (${limit}) omitted ${totalExportOmitted} explicit result(s); see caps`);
  if (aggregateOnlyTotal.failed + aggregateOnlyTotal.cantTell + aggregateOnlyTotal.passed + aggregateOnlyTotal.inapplicable + aggregateOnlyTotal.untested > 0) {
    addReason(statusReasons, 'some native counts are aggregate-only and cannot be emitted as named assertions');
  }
  if (explicitUnusable.length > 0) {
    addReason(statusReasons, `${explicitUnusable.length} explicit outcome record(s) lacked a supported engine, rule or outcome`);
  }

  const pageStates = {
    records: filteredRecords.length,
    eligible: 0,
    audited: 0,
    successfulZeroFindings: 0,
    blocked: 0,
    nonHtml: 0,
    httpError: 0,
    notAudited: 0,
    byEngine: {
      axe: {
        executed: perEngine.axe.executedPages,
        skipped: perEngine.axe.skippedPages,
        notSampled: perEngine.axe.notSampledPages,
        notApplicable: perEngine.axe.notApplicablePages,
        notExecuted: perEngine.axe.notExecutedPages,
      },
      alfa: {
        executed: perEngine.alfa.executedPages,
        skipped: perEngine.alfa.skippedPages,
        notSampled: perEngine.alfa.notSampledPages,
        notApplicable: perEngine.alfa.notApplicablePages,
        notExecuted: perEngine.alfa.notExecutedPages,
      },
    },
  };
  const testedPages = [];
  for (const record of filteredRecords) {
    const state = pageStateFor(record);
    if (state === 'blocked') {
      pageStates.blocked++;
      continue;
    }
    if (state === 'nonHtml') {
      pageStates.nonHtml++;
      continue;
    }
    if (state === 'httpError') {
      pageStates.httpError++;
      continue;
    }
    pageStates.eligible++;
    const engines = A11Y_ENGINE_IDS.filter((engineId) => {
      const result = engineResult(record, engineId);
      return result && result.skipped !== true;
    });
    if (engines.length === 0) {
      pageStates.notAudited++;
      continue;
    }
    pageStates.audited++;
    const hasFindings = engines.some((engineId) => {
      const result = engineResult(record, engineId);
      const count = engineId === 'axe' ? result.violationCount : result.failedCount;
      return (finiteNumber(count) ?? Object.keys(result[RULE_RESULT_KEYS[engineId]] ?? {}).length) > 0;
    });
    if (!hasFindings) pageStates.successfulZeroFindings++;
    testedPages.push({
      pageId: record.pageId ?? null,
      url: redactUrl(record.url ?? null, { denyParams: redactParams }),
      runId: record.runId ?? null,
      scannedAt: record.scannedAt ?? null,
      engines: engines.map((engineId) => engineKey(engineId)),
    });
  }
  pageStates.deferred = pageStates.notAudited;
  pageStates.engineSkipped = perEngine.axe.skippedPages + perEngine.alfa.skippedPages;
  const runErrors = [];
  for (const run of Array.isArray(runs) ? runs : []) {
    if (runId && run?.runId !== runId) continue;
    for (const error of run?.errors ?? []) {
      const text = String(error?.error ?? '');
      const kind = /timeout|timed out/i.test(text) ? 'timeout' : 'error';
      runErrors.push({ pageId: error?.pageId ?? null, url: redactUrl(error?.url ?? null, { denyParams: redactParams }), kind });
    }
  }
  pageStates.timeouts = runErrors.filter((entry) => entry.kind === 'timeout').length;
  pageStates.errors = runErrors.filter((entry) => entry.kind === 'error').length;
  if (runErrors.length > 0) {
    addReason(statusReasons, `${runErrors.length} run error(s): ${runErrors.filter((entry) => entry.kind === 'timeout').length} timeout, ${runErrors.filter((entry) => entry.kind === 'error').length} other`);
  }
  if (pageStates.blocked > 0) addReason(statusReasons, `${pageStates.blocked} page(s) were blocked/refused and not audited`);
  if (pageStates.nonHtml > 0) addReason(statusReasons, `${pageStates.nonHtml} page(s) were non-HTML and not audited`);
  if (pageStates.httpError > 0) addReason(statusReasons, `${pageStates.httpError} page(s) returned an HTTP error and were not audited`);
  if (!pageDetailAvailable) {
    addReason(statusReasons, 'page-level detail is unavailable; the export has summary counts only and emits no assertions');
  }
  if (carriedForwardExcluded) {
    addReason(statusReasons, `records are from ${week}, not requested reporting week ${requestedWeek}; carried-forward assertions were excluded by default`);
  } else if (carriedForward) {
    addReason(statusReasons, `carried-forward records from ${week} were included for requested reporting week ${requestedWeek}; original observation dates are preserved`);
  }
  if (!pageDetailAvailable && !summary) {
    addReason(statusReasons, 'no page records or summary were available for this week');
  }

  let status = 'complete';
  if (!pageDetailAvailable || filteredRecords.length === 0) status = 'unavailable';
  else if (statusReasons.length > 0) status = 'partial';

  const locatorResolution = { resolved: 0, ambiguous: 0, unresolved: 0, unsupported: 0, unverified: 0 };
  for (const descriptor of selectedDescriptors) {
    if (descriptor.resolution in locatorResolution) locatorResolution[descriptor.resolution]++;
    else locatorResolution.unverified++;
  }
  const unresolvedLocatorCount =
    locatorResolution.ambiguous + locatorResolution.unresolved + locatorResolution.unsupported + locatorResolution.unverified;

  const assertions = [];
  const tools = new Map();
  const tests = new Map();
  const testVersions = new Map();
  for (const descriptor of selectedDescriptors) {
    if (!descriptor.url) continue;
    const sourceKey = sourceKeyFor(descriptor);
    const toolId = toolIdFor(descriptor.engineId, descriptor.engineVersion);
    const testId = testIdFor(descriptor.engineId, descriptor.ruleId);
    if (!tools.has(toolId)) tools.set(toolId, toolNodeFor(descriptor.engineId, descriptor.engineVersion));
    if (!tests.has(testId)) {
      const testNode = testNodeFor(testId, descriptor, mappingProvenance);
      tests.set(testId, testNode);
    }
    if (descriptor.engineVersion) {
      const versions = testVersions.get(testId) ?? new Set();
      versions.add(descriptor.engineVersion);
      testVersions.set(testId, versions);
    }
    const context = {
      sourceKey,
      toolId,
      testId,
    };
    assertions.push(assertionNodeFor(descriptor, context));
  }
  for (const [testId, versions] of testVersions) {
    const node = tests.get(testId);
    if (node) node['vital:observedEngineVersions'] = [...versions].sort();
  }

  const byEngine = { axe: countsByOutcome(), alfa: countsByOutcome() };
  const byOutcome = countsByOutcome();
  const byFindingStatus = { reported: 0, confirmed: 0 };
  let unresolvedSelected = 0;
  for (const descriptor of selectedDescriptors) {
    byEngine[descriptor.engineId][descriptor.outcome]++;
    byOutcome[descriptor.outcome]++;
    byFindingStatus[descriptor.findingStatus === 'confirmed' ? 'confirmed' : 'reported']++;
    if (descriptor.resolution !== 'resolved') unresolvedSelected++;
  }

  const exportedAssertionCount = assertions.length;
  const countsReconcile = A11Y_ENGINE_IDS.every((engineId) => {
    const native = nativeCounts[engineId];
    const asserted = assertedCounts[engineId];
    const emitted = exportCapOmitted[engineId];
    const dedupe = dedupeCountsByEngine[engineId];
    const sourceCap = sourceCapOmitted[engineId];
    const agg = aggregateOnly[engineId];
    const excluded = perEngine[engineId].carriedForwardExcluded;
    return EARL_OUTCOME_NAMES.every((outcome) => {
      if (native[outcome] === null) return true;
      const total = asserted[outcome] + emitted[outcome] + dedupe[outcome] + sourceCap[outcome] + agg[outcome] + excluded[outcome];
      return total === native[outcome];
    });
  });
  const totalDedupeCounts =
    Object.values(dedupeCountsByEngine.axe).reduce((sum, n) => sum + n, 0) +
    Object.values(dedupeCountsByEngine.alfa).reduce((sum, n) => sum + n, 0);
  const totalCarriedForwardExcluded = carriedForwardExcluded ? dedupedDescriptors.length : 0;
  const runBrowser = (Array.isArray(runs) ? runs : [])
    .find((run) => run?.browser && (!runId || run.runId === runId))?.browser ?? null;
  const lineageId = sourceLineageIdFor({ target: targetForIdentity, week, records: filteredRecords });

  const source = {
    targetKey,
    domain: target.domain,
    week,
    requestedWeek,
    summaryArtifact: `data/${targetKey}/${week}/summary.json`,
    pageRecordsArtifact: `data/${targetKey}/${week}/pages/`,
    runLogsArtifact: `data/${targetKey}/${week}/runs/`,
    reportArtifact: `reports/${targetKey}/${week}/index.html`,
    snapshotArtifact: `api/v1/${targetKey}/snapshot.json`,
    summaryGeneratedAt: summary?.generatedAt ?? null,
    pageDetailAvailable,
    pageRecordCount: filteredRecords.length,
    runIds,
    runId: runIds.length === 1 ? runIds[0] : runId ?? null,
    sourceLineageId: lineageId,
    lineage: {
      type: 'vital-core-weekly-page-records',
      sourceLineageId: lineageId,
      summaryWeek: week,
      summaryGeneratedAt: summary?.generatedAt ?? null,
      recordCount: filteredRecords.length,
      runIds,
    },
  };

  const scanContext = {
    generatedAt: effectiveGeneratedAt,
    collectedAt: pageDetailAvailable
      ? filteredRecords.map((record) => record.scannedAt).filter(Boolean).sort().at(-1) ?? null
      : null,
    firstScannedAt: pageDetailAvailable
      ? filteredRecords.map((record) => record.scannedAt).filter(Boolean).sort()[0] ?? null
      : null,
  };

  const coverage = {
    schemaVersion: EARL_COVERAGE_SCHEMA_VERSION,
    generatedAt: effectiveGeneratedAt,
    synthetic: synthetic === true,
    exporter: {
      name: 'vital-core',
      module: 'src/lib/earl-export.js',
      exportSchemaVersion: EARL_EXPORT_SCHEMA_VERSION,
      coverageSchemaVersion: EARL_COVERAGE_SCHEMA_VERSION,
      jsonldContextVersion: EARL_CONTEXT_VERSION,
      extensionNamespace: EARL_EXTENSION_NAMESPACE,
      assertionIdProfile: EARL_ASSERTION_ID_PROFILE,
    },
    status,
    statusReasons: unique(statusReasons),
    source,
    scope: {
      target: { key: targetKey, domain: target.domain },
      fleet: { name: 'vital-core', profile: profile ?? null },
      week,
      requestedWeek,
      carriedForward: {
        isCarriedForward: carriedForward,
        included: carriedForward && includeCarriedForward,
        excluded: carriedForwardExcluded,
        requestedWeek,
        dataWeek: week,
        candidateAssertionsExcluded: carriedForwardExcluded ? dedupedDescriptors.length : 0,
      },
      collection: scanContext,
      runIds,
      runId: source.runId,
      runScoped: runId != null,
      requestedRunId: runId ?? null,
      pages: pageStates,
      testedPages,
      runErrors: {
        total: runErrors.length,
        timeout: runErrors.filter((entry) => entry.kind === 'timeout').length,
        other: runErrors.filter((entry) => entry.kind === 'error').length,
        items: runErrors.slice(0, 100),
      },
    },
    engines: {
      requested: A11Y_ENGINE_IDS.map((engineId) => engineKey(engineId)),
      engineIds: A11Y_ENGINE_IDS,
      versions: {
        axe: perEngine.axe.versions,
        alfa: perEngine.alfa.versions,
      },
      sampling: { axe: samplingRates.axe, alfa: samplingRates.alfa },
      configuration: {
        sampling: { axe: samplingRates.axe, alfa: samplingRates.alfa },
        browser: runBrowser
          ? { userAgent: runBrowser.userAgent ?? null, viewport: runBrowser.viewport ?? null }
          : null,
      },
      execution: {
        axe: {
          status: perEngine.axe.executionStatus,
          executedPages: perEngine.axe.executedPages,
          skippedPages: perEngine.axe.skippedPages,
          notSampledPages: perEngine.axe.notSampledPages,
          notApplicablePages: perEngine.axe.notApplicablePages,
          notExecutedPages: perEngine.axe.notExecutedPages,
        },
        alfa: {
          status: perEngine.alfa.executionStatus,
          executedPages: perEngine.alfa.executedPages,
          skippedPages: perEngine.alfa.skippedPages,
          notSampledPages: perEngine.alfa.notSampledPages,
          notApplicablePages: perEngine.alfa.notApplicablePages,
          notExecutedPages: perEngine.alfa.notExecutedPages,
        },
      },
      perEngine,
    },
    counts: {
      assertions: exportedAssertionCount,
      assertionsByOutcome: byOutcome,
      assertionsByEngine: {
        axe: byEngine.axe,
        alfa: byEngine.alfa,
      },
      assertionsByFindingStatus: byFindingStatus,
      assertionsByScope: {
        element: selectedDescriptors.filter((descriptor) => descriptor.scope === 'element').length,
        page: selectedDescriptors.filter((descriptor) => descriptor.scope === 'page').length,
      },
      sourceObservations: rawDescriptors.length,
      sourceObservationsAfterDedupe: dedupedDescriptors.length,
      sourceObservationsExported: selectedDescriptors.length,
      sourceObservationsNotExported: rawDescriptors.length - selectedDescriptors.length,
      explicitOutcomeRecords: rawDescriptors.filter((descriptor) => descriptor.sourceType === 'explicit-outcome').length,
      explicitOutcomeRecordsUnusable: explicitUnusable.length,
      redactedUrls: rawDescriptors.filter((descriptor) => descriptor.urlRedacted === true).length,
      deduplicatedRepeats: {
        axe: dedupeCountsByEngine.axe,
        alfa: dedupeCountsByEngine.alfa,
      },
      sourceCapOmitted: sourceCapOmitted,
      exportCapOmitted: exportCapOmitted,
      aggregateOnlyByEngine: aggregateOnly,
      aggregateOnlyTotal,
      aggregateOnlyRecords: Object.values(aggregateOnlyTotal).reduce((sum, n) => sum + n, 0),
      carriedForwardAssertionsExcluded: carriedForwardExcluded ? dedupedDescriptors.length : 0,
      unreconciledCounts: countsReconcile ? 0 : 1,
      locatorResolution,
      unresolvedLocators: unresolvedLocatorCount,
      unresolvedSelectedAssertions: unresolvedSelected,
      pagesWithFindings: pageStates.audited - pageStates.successfulZeroFindings,
      successfulZeroResultPages: pageStates.successfulZeroFindings,
    },
    caps: {
      maxAssertions: limit,
      candidateAssertions: eligibleDescriptors.length,
      exportedAssertions: exportedAssertionCount,
      omittedAssertions: totalExportOmitted,
      truncated: totalExportOmitted > 0,
      sourceExampleCapPerPageRule: sourceCaps.perPageRuleCap,
      sourceCapped: sourceCaps,
    },
    outcomeVocabulary: {
      failed: EARL_OUTCOME_IRI.failed,
      passed: EARL_OUTCOME_IRI.passed,
      cantTell: EARL_OUTCOME_IRI.cantTell,
      inapplicable: EARL_OUTCOME_IRI.inapplicable,
      untested: EARL_OUTCOME_IRI.untested,
      note: 'Absent evidence is not a pass. Only explicit engine outcomes are asserted; aggregate counts never become named assertions.',
    },
    reconciliation: {
      countsReconcile,
      policy: 'nativeCounts = assertions + exportCapOmitted + deduplicatedRepeats + sourceCapOmitted + aggregateOnly + carriedForwardExcluded (where the native count is known)',
      everyAssertionHasSource: assertions.every((assertion) => Boolean(assertion['vital:sourceObservationKey'])),
      everyAssertionHasOutcome: assertions.every((assertion) =>
        Boolean(assertion['earl:result']?.['earl:outcome']?.['@id'] &&
          Object.values(EARL_OUTCOME_IRI).includes(assertion['earl:result']['earl:outcome']['@id']))
      ),
      everyAssertionHasToolSubjectTest: assertions.every((assertion) =>
        Boolean(assertion['earl:assertedBy']?.['@id'] && assertion['earl:subject']?.['@id'] && assertion['earl:test']?.['@id'])
      ),
      sourceDescriptorsAccountedFor:
        selectedDescriptors.length + exportCapOmittedDescriptors.length + totalDedupeCounts + totalCarriedForwardExcluded ===
        rawDescriptors.length,
      aggregateOnlyCountsAreNotAssertions: true,
    },
    limitations: [
      'EARL 1.0 is a W3C Working Group Note, not a Recommendation.',
      'An assertion is one engine explicitly reporting one native-rule outcome for one page. It is not a WCAG conformance claim.',
      'An engine absence, aggregate count, skipped page, blocked page or run error is not a pass. No node-level pass is created from a count.',
      'Current axe and ALFA adapters store at most three failure examples per rule per page. Counts beyond retained examples are reported as sourceCapOmitted, never as fictitious targets.',
      'ALFA examples are serialized node descriptions, not selectors; their locators stay unresolved and no pointer is fabricated.',
      'Per-engine sampling is weekly and deterministic; pages outside an engine sample are not tested by that engine.',
      'ACT mappings are source-derived and not version-verified; WCAG mappings are engine-reported or metadata-derived. Both are linked separately and never used as earl:test equivalence assertions.',
      'A historical or carried-forward export keeps the original observation dates. Carried-forward assertions are excluded by default.',
      ...(synthetic ? ['These records are a synthetic fixture, not a real accessibility evaluation.'] : []),
    ],
    independentEvaluationChecklist: [
      'Decode earl.jsonld with an independent JSON-LD consumer using the embedded local context (no remote context fetch).',
      'Check every earl:Assertion has assertedBy, subject, test, mode and result; check result.outcome is one of the EARL outcome IRIs.',
      'Match every assertion source ref/key to the stored page record (or synthetic fixture) and reconcile counts/caps in earl-coverage.json.',
      'Compare reports, API data, IDs and counts with the export off: they must not change.',
      'Review ACT and WCAG mappings: they are separate, qualified and not equivalence assertions.',
      'Confirm blocked, skipped, timeout, non-HTML, zero-result, historical and carried-forward cases remain distinct and never become clean passes.',
    ],
  };

  const exportNode = pruneNullish({
    '@id': `urn:vital-core:earl-export:${sha256([
      EARL_EXPORT_SCHEMA_VERSION,
      targetKey,
      week,
      requestedWeek,
      runIds.join(','),
      source.sourceLineageId,
      synthetic === true,
    ])}`,
    '@type': 'vital:EarlExport',
    'vital:schemaVersion': EARL_EXPORT_SCHEMA_VERSION,
    'vital:coverageSchemaVersion': EARL_COVERAGE_SCHEMA_VERSION,
    'vital:jsonldContextVersion': EARL_CONTEXT_VERSION,
    'vital:assertionIdProfile': EARL_ASSERTION_ID_PROFILE,
    'vital:generatedAt': effectiveGeneratedAt,
    'vital:scannedAt': scanContext.collectedAt,
    'vital:targetKey': targetKey,
    'vital:domain': target.domain,
    'vital:week': week,
    'vital:runId': source.runId,
    'vital:runIds': runIds,
    'vital:synthetic': synthetic === true,
    'vital:assertionCount': exportedAssertionCount,
    'vital:sourceLineageId': source.sourceLineageId,
    'vital:coverage': { '@id': 'urn:vital-core:artifact:earl-coverage' },
    'vital:coverageArtifact': 'earl-coverage.json',
    'vital:status': status,
  });

  const earl = {
    '@context': EARL_JSONLD_CONTEXT,
    '@graph': [exportNode, ...assertions, ...tools.values(), ...tests.values()],
  };

  return {
    earl,
    coverage,
    stats: {
      assertionCount: exportedAssertionCount,
      status,
    },
  };
}

/**
 * Write the optional export artifacts beside the immutable report. Files are
 * written to temporary siblings and renamed so a failure cannot leave a
 * half-written artifact that looks current.
 */
export function writeEarlArtifacts(outputDir, artifacts) {
  if (!artifacts?.earl || !artifacts?.coverage) {
    throw new EarlExportError('earl and coverage artifacts are required', 'invalid-artifacts');
  }
  fs.mkdirSync(outputDir, { recursive: true });
  const files = [
    ['earl.jsonld', artifacts.earl],
    ['earl-coverage.json', artifacts.coverage],
  ];
  const written = [];
  for (const [name, value] of files) {
    const finalPath = `${outputDir}/${name}`;
    const temporaryPath = `${finalPath}.tmp-${process.pid}`;
    const text = `${JSON.stringify(value, null, 2)}\n`;
    fs.writeFileSync(temporaryPath, text, 'utf8');
    fs.renameSync(temporaryPath, finalPath);
    written.push({ name, path: finalPath, bytes: Buffer.byteLength(text, 'utf8') });
  }
  return written;
}
