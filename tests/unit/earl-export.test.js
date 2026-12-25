import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import jsonld from 'jsonld';

import { patternIdFor } from '../../src/lib/bug-report.js';
import {
  DEFAULT_MAX_EARL_ASSERTIONS,
  EARL_ASSERTION_ID_PROFILE,
  EARL_CONTEXT_VERSION,
  EARL_EXPORT_SCHEMA_VERSION,
  EARL_EXTENSION_NAMESPACE,
  EARL_OUTCOME_IRI,
  EarlExportError,
  buildEarlExport,
  writeEarlArtifacts,
} from '../../src/lib/earl-export.js';

const FIXTURE_URL = new URL('../fixtures/earl-export/synthetic-run.json', import.meta.url);
const fixture = () => JSON.parse(fs.readFileSync(FIXTURE_URL, 'utf8'));

function makeInput(overrides = {}) {
  const f = fixture();
  return {
    target: f.target,
    week: f.week,
    requestedWeek: f.requestedWeek,
    summary: f.summary,
    records: f.records,
    runs: f.runs,
    sampling: f.sampling,
    generatedAt: f.generatedAt,
    profile: f.profile,
    synthetic: true,
    ...overrides,
  };
}

function build(overrides = {}) {
  return buildEarlExport(makeInput(overrides));
}

const OUTCOME = {
  failed: 'http://www.w3.org/ns/earl#failed',
  passed: 'http://www.w3.org/ns/earl#passed',
  cantTell: 'http://www.w3.org/ns/earl#cantTell',
  inapplicable: 'http://www.w3.org/ns/earl#inapplicable',
  untested: 'http://www.w3.org/ns/earl#untested',
};

function expandedAssertions(expanded) {
  return expanded.filter((node) => (node['@type'] ?? []).includes('http://www.w3.org/ns/earl#Assertion'));
}

function outcomeOf(assertion) {
  return assertion['http://www.w3.org/ns/earl#result']?.[0]?.['http://www.w3.org/ns/earl#outcome']?.[0]?.['@id'];
}

function valueOf(node, field) {
  const entry = node[field]?.[0];
  return entry?.['@value'] ?? entry?.['@id'] ?? null;
}

test('EARL export: synthetic fixture covers all explicit EARL outcomes without inventing more', async () => {
  const { earl, coverage } = build();
  assert.equal(coverage.schemaVersion, 'vital-core-earl-coverage/1');
  assert.equal(coverage.synthetic, true);
  assert.equal(coverage.exporter.exportSchemaVersion, EARL_EXPORT_SCHEMA_VERSION);
  assert.equal(coverage.exporter.jsonldContextVersion, EARL_CONTEXT_VERSION);
  assert.equal(coverage.exporter.extensionNamespace, EARL_EXTENSION_NAMESPACE);
  assert.deepEqual(coverage.counts.assertionsByOutcome, {
    failed: 6,
    passed: 1,
    cantTell: 1,
    inapplicable: 1,
    untested: 1,
  });
  assert.equal(coverage.counts.assertions, 10);
  assert.equal(coverage.status, 'partial');

  const expanded = await jsonld.expand(earl, {
    documentLoader: async (url) => {
      throw new Error(`no remote context fetch allowed: ${url}`);
    },
  });
  const assertions = expandedAssertions(expanded);
  assert.equal(assertions.length, 10);
  const seen = new Set(assertions.map(outcomeOf));
  assert.deepEqual(seen, new Set(Object.values(OUTCOME)));

  for (const assertion of assertions) {
    assert.ok(assertion['@id'].startsWith('urn:vital-core:assertion:'));
    assert.ok(assertion['http://www.w3.org/ns/earl#assertedBy'][0]['@id']);
    assert.ok(assertion['http://www.w3.org/ns/earl#subject'][0]['@id']);
    assert.ok(assertion['http://www.w3.org/ns/earl#test'][0]['@id']);
    assert.equal(assertion['http://www.w3.org/ns/earl#mode'][0]['@id'], 'http://www.w3.org/ns/earl#automatic');
    const result = assertion['http://www.w3.org/ns/earl#result'][0];
    assert.ok(Object.values(OUTCOME).includes(result['http://www.w3.org/ns/earl#outcome'][0]['@id']));
    assert.equal(result['http://www.w3.org/ns/earl#outcome'][0]['@id'].startsWith('http://www.w3.org/ns/earl#'), true);
    assert.ok(result['@type'].includes('http://www.w3.org/ns/earl#TestResult'));
  }
});

test('EARL export: every assertion links to identifiable tool, subject, test and result nodes', async () => {
  const { earl } = build();
  const expanded = await jsonld.expand(earl, {
    documentLoader: async (url) => {
      throw new Error(`no remote context fetch allowed: ${url}`);
    },
  });
  const byId = new Map(expanded.map((node) => [node['@id'], node]));
  assert.equal(byId.size, expanded.length, 'expanded nodes have stable unique ids');

  for (const assertion of expandedAssertions(expanded)) {
    const tool = byId.get(assertion['http://www.w3.org/ns/earl#assertedBy'][0]['@id']);
    const testNode = byId.get(assertion['http://www.w3.org/ns/earl#test'][0]['@id']);
    const result = assertion['http://www.w3.org/ns/earl#result'][0];
    const subject = assertion['http://www.w3.org/ns/earl#subject'][0]['@id'];
    assert.ok(tool, 'assertor node is in the graph');
    assert.ok(testNode, 'test node is in the graph');
    assert.ok(result, 'result node is in the graph');
    assert.equal(result['@id'], assertion['@id'] + ':result');
    assert.ok(tool['@type'].includes('http://www.w3.org/ns/earl#Software'));
    assert.ok(tool['@type'].includes('http://www.w3.org/ns/earl#Assertor'));
    assert.ok(testNode['@type'].includes('http://www.w3.org/ns/earl#TestCriterion'));
    assert.ok(testNode['@type'].includes('http://www.w3.org/ns/earl#TestCase'));
    assert.match(subject, /^https:\/\/example\.invalid\//);
  }

  const axeTool = expanded.find((node) => node['@id'] === 'urn:vital-core:tool:axe:4.14.1');
  assert.equal(valueOf(axeTool, 'http://usefulinc.com/ns/doap#name'), 'axe-core');
  assert.equal(valueOf(axeTool, 'http://purl.org/dc/terms/hasVersion'), '4.14.1');
  assert.equal(valueOf(axeTool, 'https://mgifford.github.io/vital-core/ns/earl#versionKnown'), true);

  const alfaTool = expanded.find((node) => node['@id'] === 'urn:vital-core:tool:alfa:0.117.0');
  assert.equal(valueOf(alfaTool, 'http://usefulinc.com/ns/doap#name'), 'Siteimprove Alfa');
});

test('EARL export: ACT and WCAG mappings are separate, qualified and never equivalence assertions', async () => {
  const { earl } = build();
  const expanded = await jsonld.expand(earl, {
    documentLoader: async (url) => {
      throw new Error(`no remote context fetch allowed: ${url}`);
    },
  });
  const testNode = expanded.find((node) => node['@id'] === 'urn:vital-core:test:axe:button-name');
  const verification = 'https://mgifford.github.io/vital-core/ns/earl#mappingVerification';
  const equivalence = 'https://mgifford.github.io/vital-core/ns/earl#equivalenceAsserted';
  const actMappings = testNode['https://mgifford.github.io/vital-core/ns/earl#actMappings'];
  const wcagMappings = testNode['https://mgifford.github.io/vital-core/ns/earl#wcagMappings'];
  assert.ok(actMappings.length > 0, 'button-name has an ACT mapping');
  assert.ok(wcagMappings.length > 0, 'button-name has a reported WCAG criterion');
  for (const mapping of [...actMappings, ...wcagMappings]) {
    assert.ok(mapping[verification]?.[0]?.['@value'] || mapping[equivalence]?.[0]?.['@value'] === false);
    assert.equal(valueOf(mapping, equivalence), false);
    assert.ok(valueOf(mapping, 'https://mgifford.github.io/vital-core/ns/earl#mappingSource'));
  }
  const act = actMappings.find((entry) => valueOf(entry, 'https://mgifford.github.io/vital-core/ns/earl#actRuleId') === '97a4e1');
  assert.ok(act);
  assert.equal(valueOf(act, 'https://mgifford.github.io/vital-core/ns/earl#mappingStatus'), 'registry-listed');
  assert.equal(valueOf(act, 'https://mgifford.github.io/vital-core/ns/earl#mappingGeneratedAt'), '2026-06-01T13:32:19.648Z');
  // A mapping is not stated as a substitute for the native rule test.
  assert.equal(testNode['@id'], 'urn:vital-core:test:axe:button-name');
  for (const mapping of [...actMappings, ...wcagMappings]) {
    assert.ok(!(mapping['@type'] ?? []).includes('http://www.w3.org/ns/earl#TestCase'));
  }
});

test('EARL export: source caps keep retained 3-of-10 and record 7 omitted; counts-only creates no named outcomes', () => {
  const { earl, coverage } = build();
  const buttonCap = coverage.caps.sourceCapped.byRule.find(
    (row) => row.engine === 'axe-core' && row.ruleId === 'button-name' && row.pageId === 'fixture-form'
  );
  assert.deepEqual(
    { reported: buttonCap.reported, retained: buttonCap.retained, omitted: buttonCap.omitted, truncated: buttonCap.truncated },
    { reported: 10, retained: 3, omitted: 7, truncated: true }
  );
  assert.equal(coverage.counts.sourceCapOmitted.axe.failed, 7);
  assert.equal(coverage.engines.perEngine.axe.sourceCapOmitted.failed, 7);

  // The counts-only ALFA rule (5 reported, 0 retained examples) has no assertions.
  const graph = JSON.stringify(earl);
  assert.ok(!graph.includes('sia-r66'));
  const na = coverage.caps.sourceCapped.byRule.find((row) => row.ruleId === 'sia-r66');
  assert.deepEqual({ reported: na.reported, retained: na.retained, omitted: na.omitted }, { reported: 5, retained: 0, omitted: 5 });
  assert.equal(coverage.counts.sourceCapOmitted.alfa.failed, 5);

  // 3 retained axe button-name examples on the form page, not 10 fictitious nodes.
  const formButtons = earl['@graph'].filter((node) =>
    node['@type'] === 'earl:Assertion' &&
    node['earl:subject']?.['@id'] === 'https://example.invalid/form' &&
    node['vital:nativeRuleId'] === 'button-name'
  );
  assert.equal(formButtons.length, 3);

  // ALFA cantTellCount is aggregate-only: 3 counted, zero named cantTell assertions.
  assert.equal(coverage.counts.aggregateOnlyByEngine.alfa.cantTell, 3);
  assert.equal(coverage.engines.perEngine.alfa.aggregateRuleCounts.passedRules, 2);
  assert.equal(coverage.counts.assertionsByEngine.alfa.cantTell, 0);
  assert.equal(coverage.reconciliation.countsReconcile, true);
});

test('EARL export: ALFA serialized targets stay unresolved and never become a CSS/XPath pointer', () => {
  const { earl, coverage } = build();
  const alfaAssertion = earl['@graph'].find((node) =>
    node['@type'] === 'earl:Assertion' && String(node['earl:assertedBy']?.['@id']).includes(':alfa:')
  );
  assert.ok(alfaAssertion);
  assert.equal(alfaAssertion['vital:locatorType'], 'serialized-node-description');
  assert.equal(alfaAssertion['vital:resolution'], 'unresolved');
  assert.equal(alfaAssertion['vital:ambiguity'], 'serialized-node-description-not-a-selector');
  assert.equal(alfaAssertion['earl:result']['earl:pointer'], undefined);
  assert.ok(coverage.counts.locatorResolution.unresolved > 0);
  assert.equal(coverage.counts.unresolvedLocators, 6);
});

test('EARL export: same finding from two engines remains two assertions with separate assertors and tests', () => {
  const { earl } = build();
  const dialogAssertions = earl['@graph'].filter((node) =>
    node['@type'] === 'earl:Assertion' && node['earl:subject']?.['@id'] === 'https://example.invalid/dialog'
  );
  assert.equal(dialogAssertions.length, 2);
  assert.equal(new Set(dialogAssertions.map((node) => node['earl:assertedBy']['@id'])).size, 2);
  assert.equal(new Set(dialogAssertions.map((node) => node['earl:test']['@id'])).size, 2);
  assert.equal(new Set(dialogAssertions.map((node) => node['@id'])).size, 2);
  for (const assertion of dialogAssertions) {
    assert.equal(assertion['earl:result']['earl:outcome']['@id'], 'earl:failed');
  }
  assert.equal(new Set(earl['@graph'].filter((node) => node['@type'] === 'earl:Assertion').map((node) => node['@id'])).size, 10);
});

test('EARL export: repeated builds are deterministic and preserve original observation dates', () => {
  const first = build();
  const second = build();
  assert.deepEqual(first.earl, second.earl);
  assert.deepEqual(first.coverage, second.coverage);

  const later = build({ generatedAt: '2026-02-01T00:00:00.000Z' });
  assert.deepEqual(later.earl['@graph'].map((node) => node['@id']), first.earl['@graph'].map((node) => node['@id']));
  assert.equal(later.coverage.generatedAt, '2026-02-01T00:00:00.000Z');
  const firstDates = first.earl['@graph']
    .filter((node) => node['@type'] === 'earl:Assertion')
    .map((node) => node['earl:result']['dct:date']['@value']);
  assert.ok(firstDates.includes('2026-01-02T03:04:05.000Z'));
  assert.ok(firstDates.includes('2026-01-03T07:04:05.000Z'));
  assert.ok(!firstDates.includes('2026-01-09T12:00:00.000Z'), 'publish/export time is not an observation date');
  assert.ok(first.earl['@graph'].every((node) => node['@id'] !== `urn:vital-core:assertion:${EARL_ASSERTION_ID_PROFILE}`));
  assert.ok(first.earl['@graph'].some((node) => node['@id'].startsWith('urn:vital-core:assertion:')));
  assert.equal(first.coverage.source.summaryGeneratedAt, '2026-01-09T11:00:00.000Z');
});

test('EARL export: deduplication only removes exact repeats; same selector with different HTML stays distinct', () => {
  const base = {
    pageId: 'dedupe-page',
    url: 'https://example.invalid/dedupe',
    week: '2026-W02',
    runId: 'dedupe-run',
    scannedAt: '2026-01-02T03:04:05.000Z',
    status: 200,
    axe: {
      engine: 'axe-core',
      version: '4.14.1',
      violationCount: 3,
      incompleteCount: 0,
      violations: {
        'link-name': {
          count: 3,
          impact: 'serious',
          help: 'Links must have discernible text',
          helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/link-name',
          tags: ['wcag2a', 'wcag412'],
          examples_truncated: false,
          examples: [
            { target: '.same', html: '<a class="same" href="/one"></a>', element: { available: true, selector: '.same', selector_matches: 1 } },
            { target: '.same', html: '<a class="same" href="/one"></a>', element: { available: true, selector: '.same', selector_matches: 1 } },
            { target: '.same', html: '<a class="same" href="/two"></a>', element: { available: true, selector: '.same', selector_matches: 1 } },
          ],
        },
      },
    },
  };
  const { earl, coverage } = buildEarlExport({
    target: { key: 'example.invalid', domain: 'example.invalid' },
    week: '2026-W02',
    summary: null,
    records: [base],
    runs: [],
    sampling: { axe: 100, alfa: 0 },
    generatedAt: '2026-01-09T12:00:00.000Z',
    synthetic: true,
  });
  assert.equal(coverage.counts.sourceObservations, 3);
  assert.equal(coverage.counts.deduplicatedRepeats.axe.failed, 1);
  assert.equal(coverage.counts.assertions, 2, 'two distinct target observations survive; the exact repeat is removed');
  assert.equal(earl['@graph'].filter((node) => node['@type'] === 'earl:Assertion').length, 2);
  assert.equal(new Set(earl['@graph'].filter((node) => node['@type'] === 'earl:Assertion').map((node) => node['@id'])).size, 2);
});

test('EARL export: identical ALFA serialized descriptions stay distinct retained observations', () => {
  const page = {
    pageId: 'alfa-identical-page',
    url: 'https://example.invalid/paragraphs',
    week: '2026-W02',
    runId: 'alfa-identical-run',
    scannedAt: '2026-01-02T03:04:05.000Z',
    status: 200,
    alfa: {
      engine: 'alfa',
      version: '0.117.0',
      failedCount: 3,
      cantTellCount: 0,
      passedRules: 0,
      failed: {
        'sia-r73': {
          count: 3,
          ruleUrl: 'https://alfa.siteimprove.com/rules/sia-r73',
          examples: [{ target: '<p>' }, { target: '<p>' }, { target: '<p>' }],
        },
      },
    },
  };
  const { earl, coverage } = buildEarlExport({
    target: { key: 'example.invalid', domain: 'example.invalid' },
    week: '2026-W02',
    summary: null,
    records: [page],
    runs: [],
    sampling: { axe: 0, alfa: 100 },
    generatedAt: '2026-01-09T12:00:00.000Z',
    synthetic: true,
  });
  assert.equal(coverage.counts.sourceObservations, 3);
  assert.equal(coverage.counts.deduplicatedRepeats.alfa.failed, 0);
  assert.equal(coverage.counts.assertions, 3, 'three retained ALFA outcomes are three observations');
  const assertions = earl['@graph'].filter((node) => node['@type'] === 'earl:Assertion');
  assert.equal(assertions.length, 3);
  assert.equal(new Set(assertions.map((node) => node['@id'])).size, 3);
  assert.ok(assertions.every((node) => node['vital:resolution'] === 'unresolved'));
  assert.ok(assertions.every((node) => node['earl:result']['earl:pointer'] === undefined));
});

test('EARL export: the assertion cap is visible, counted and partial', () => {
  const { earl, coverage } = build({ maxAssertions: 2 });
  assert.equal(earl['@graph'].filter((node) => node['@type'] === 'earl:Assertion').length, 2);
  assert.equal(coverage.caps.maxAssertions, 2);
  assert.equal(coverage.caps.candidateAssertions, 10);
  assert.equal(coverage.caps.exportedAssertions, 2);
  assert.equal(coverage.caps.omittedAssertions, 8);
  assert.equal(coverage.caps.truncated, true);
  assert.equal(coverage.status, 'partial');
  assert.ok(coverage.statusReasons.some((reason) => /assertion cap \(2\) omitted 8/.test(reason)));
  assert.equal(coverage.reconciliation.countsReconcile, true);
});

test('EARL export: blocked, non-HTML, HTTP error, timeout, skipped, zero-result and successful cases stay distinct', () => {
  const { earl, coverage } = build();
  assert.equal(coverage.scope.pages.blocked, 1);
  assert.equal(coverage.scope.pages.nonHtml, 1);
  assert.equal(coverage.scope.pages.httpError, 1);
  assert.equal(coverage.scope.pages.successfulZeroFindings, 1);
  assert.equal(coverage.scope.pages.audited, 3);
  assert.equal(coverage.scope.pages.notAudited, 0);
  assert.equal(coverage.scope.runErrors.timeout, 1);
  assert.equal(coverage.scope.runErrors.other, 1);
  assert.equal(coverage.engines.perEngine.alfa.skippedPages, 1);
  assert.equal(coverage.engines.perEngine.alfa.skippedReasons['page-too-large'], 1);
  assert.equal(coverage.engines.perEngine.alfa.executedPages, 1);
  assert.equal(coverage.engines.perEngine.alfa.notApplicablePages, 3);
  assert.equal(coverage.engines.perEngine.alfa.notExecutedPages, 1);

  const assertionSubjects = new Set(
    earl['@graph'].filter((node) => node['@type'] === 'earl:Assertion').map((node) => node['earl:subject']['@id'])
  );
  for (const unvisited of ['blocked', 'file.pdf', 'missing', 'large']) {
    assert.ok(![...assertionSubjects].some((url) => url.endsWith(unvisited)), `${unvisited} never becomes an assertion`);
  }
  assert.ok(coverage.statusReasons.some((reason) => /blocked\/refused/.test(reason)));
  assert.ok(coverage.statusReasons.some((reason) => /non-HTML/.test(reason)));
  assert.ok(coverage.statusReasons.some((reason) => /HTTP error/.test(reason)));
  assert.ok(coverage.statusReasons.some((reason) => /timeout/.test(reason)));
  assert.ok(coverage.statusReasons.some((reason) => /skipped/.test(reason)));
  assert.ok(!coverage.statusReasons.some((reason) => /clean|pass/i.test(reason)));
});

test('EARL export: summary-only records emit no assertions and say page detail is unavailable', () => {
  const { earl, coverage } = build({ records: null });
  assert.equal(earl['@graph'].filter((node) => node['@type'] === 'earl:Assertion').length, 0);
  assert.equal(coverage.status, 'unavailable');
  assert.equal(coverage.source.pageDetailAvailable, false);
  assert.ok(coverage.statusReasons.some((reason) => /page-level detail is unavailable/.test(reason)));
  assert.equal(coverage.counts.assertions, 0);
  // Summary totals are described as aggregate-only, not as assertions.
  assert.equal(coverage.engines.perEngine.axe.aggregateOnly.failed, 12);
  assert.equal(coverage.engines.perEngine.alfa.aggregateOnly.failed, 6);
  assert.equal(coverage.reconciliation.countsReconcile, true);
});

test('EARL export: carried-forward assertions are excluded by default and retain original dates when requested', () => {
  const excluded = build({ requestedWeek: '2026-W03' });
  assert.equal(excluded.coverage.scope.carriedForward.excluded, true);
  assert.equal(excluded.coverage.scope.carriedForward.included, false);
  assert.equal(excluded.coverage.scope.carriedForward.dataWeek, '2026-W02');
  assert.equal(excluded.coverage.counts.assertions, 0);
  assert.ok(excluded.coverage.counts.carriedForwardAssertionsExcluded > 0);
  assert.ok(excluded.coverage.statusReasons.some((reason) => /carried-forward assertions were excluded/.test(reason)));
  assert.equal(excluded.coverage.reconciliation.countsReconcile, true);

  const included = build({ requestedWeek: '2026-W03', includeCarriedForward: true });
  assert.equal(included.coverage.scope.carriedForward.excluded, false);
  assert.equal(included.coverage.scope.carriedForward.included, true);
  assert.equal(included.coverage.counts.assertions, 10);
  const assertions = included.earl['@graph'].filter((node) => node['@type'] === 'earl:Assertion');
  assert.ok(assertions.every((node) => node['vital:carriedForward'] === true));
  assert.ok(assertions.every((node) => node['vital:originalWeek'] === '2026-W02'));
  assert.ok(assertions.some((node) => node['earl:result']['dct:date']['@value'] === '2026-01-02T03:04:05.000Z'));
  assert.equal(included.coverage.reconciliation.countsReconcile, true);
});

test('EARL export: output is bounded, does not copy raw HTML or arbitrary record fields, and is not mutated', () => {
  const input = makeInput();
  input.records[0].secret = 'COOKIE_SECRET_SENTINEL';
  input.records[0].axe.headers = { cookie: 'COOKIE_SECRET_SENTINEL' };
  input.records[0].axe.violations['button-name'].help = `Bad button ${'x'.repeat(5000)}`;
  const before = JSON.stringify(input);
  const { earl, coverage } = buildEarlExport(input);
  const text = JSON.stringify(earl);
  assert.ok(!text.includes('COOKIE_SECRET_SENTINEL'));
  assert.ok(!text.includes('aria-hidden'));
  assert.ok(!text.includes('<button'));
  assert.ok(!text.includes('src="https://example.invalid/hero.png"'));
  assert.ok(text.length < 500000, 'synthetic export is bounded');
  assert.equal(JSON.stringify(input), before, 'the builder does not mutate its input');
  assert.equal(coverage.synthetic, true);
  for (const node of earl['@graph']) {
    if (node['earl:result']?.['earl:info']) assert.ok(node['earl:result']['earl:info'].length <= 500);
  }
  assert.ok(!JSON.stringify(coverage).includes('/Users/'));
});

test('EARL export: sensitive URL query values are redacted in subjects, pointers and the coverage page list', () => {
  const input = makeInput();
  input.records[0].url = 'https://example.invalid/form?token=SECRET_TOKEN&lang=en#frag';
  input.records[0].axe.context.final_url = input.records[0].url;
  const { earl, coverage } = buildEarlExport(input);
  const text = JSON.stringify(earl);
  assert.ok(!text.includes('SECRET_TOKEN'));
  assert.ok(!text.includes('#frag'));
  assert.match(text, /token=\[REDACTED\]/);
  assert.ok(text.includes('&lang=en'));
  const assertion = earl['@graph'].find((node) =>
    node['@type'] === 'earl:Assertion' && node['earl:subject']?.['@id'].includes('form?token=')
  );
  assert.ok(assertion);
  assert.equal(assertion['vital:urlRedacted'], true);
  assert.ok(assertion['earl:result']['earl:pointer']['ptr:reference']['@id'].includes('token=[REDACTED]'));
  assert.ok(!JSON.stringify(coverage.scope.testedPages).includes('SECRET_TOKEN'));
  assert.ok(!JSON.stringify(coverage).includes('SECRET_TOKEN'), 'the whole published coverage manifest is redacted');
  assert.ok(!JSON.stringify(coverage).includes('#frag'));
  const capRow = coverage.caps.sourceCapped.byRule.find((row) => row.pageId === 'fixture-form');
  assert.ok(capRow.url.includes('token=[REDACTED]'));
  assert.equal(coverage.counts.redactedUrls > 0, true);
});

test('EARL export: malformed sources fail loudly with an actionable error', () => {
  assert.throws(() => buildEarlExport({}), (error) => error instanceof EarlExportError && error.code === 'unsupported-source');
  assert.throws(() => buildEarlExport({ target: { domain: 'x.test' }, week: '2026-W02', records: 'not-an-array' }), (error) => error instanceof EarlExportError);
  const noSummary = buildEarlExport({
    target: { key: 'x.test', domain: 'x.test' },
    week: '2026-W02',
    records: [],
  });
  assert.equal(noSummary.coverage.status, 'unavailable');
  assert.equal(noSummary.coverage.counts.assertions, 0);
});

test('EARL export: writeEarlArtifacts writes both files atomically and leaves no temp files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vital-earl-'));
  try {
    const { earl, coverage } = build();
    const written = writeEarlArtifacts(dir, { earl, coverage });
    assert.deepEqual(written.map((entry) => entry.name).sort(), ['earl-coverage.json', 'earl.jsonld']);
    assert.ok(fs.existsSync(path.join(dir, 'earl.jsonld')));
    assert.ok(fs.existsSync(path.join(dir, 'earl-coverage.json')));
    assert.deepEqual(fs.readdirSync(dir).sort(), ['earl-coverage.json', 'earl.jsonld']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'earl.jsonld'), 'utf8')), earl);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'earl-coverage.json'), 'utf8')), coverage);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('EARL export: test nodes carry the observed engine versions and source lineage is stable', () => {
  const first = build();
  const second = build({ generatedAt: '2026-02-01T00:00:00.000Z' });
  assert.equal(first.coverage.source.sourceLineageId, second.coverage.source.sourceLineageId);
  assert.equal(first.coverage.source.sourceLineageId.startsWith('vcs-'), true);
  assert.equal(first.coverage.source.runIds.length, 2);
  assert.equal(first.coverage.source.runId, null);
  assert.equal(first.coverage.scope.testedPages.length, 3);
  assert.equal(first.coverage.engines.versions.axe[0], '4.14.1');
  assert.deepEqual(first.coverage.engines.versions.alfa, ['0.117.0']);
  const testNode = first.earl['@graph'].find((node) => node['@id'] === 'urn:vital-core:test:axe:button-name');
  assert.deepEqual(testNode['vital:observedEngineVersions'], ['4.14.1']);
  assert.equal(DEFAULT_MAX_EARL_ASSERTIONS, 10000);
});

test('EARL export: shared Open Scans outcome contract and checked-in synthetic example stay aligned', () => {
  const contract = JSON.parse(fs.readFileSync(
    new URL('../fixtures/earl-export/open-scans-shared-contract.json', import.meta.url),
    'utf8'
  ));
  assert.equal(contract.synthetic, true);
  assert.equal(contract.earlNamespace, 'http://www.w3.org/ns/earl#');
  for (const outcome of ['failed', 'passed', 'cantTell', 'inapplicable', 'untested']) {
    assert.equal(contract.outcomes[outcome], `${contract.earlNamespace}${outcome}`);
    assert.equal(EARL_OUTCOME_IRI[outcome], `earl:${outcome}`);
  }
  for (const entry of contract.cases) {
    assert.ok(entry.outcome in contract.outcomes, entry.outcome);
  }
  assert.ok(contract.cases.some((entry) =>
    entry.case === 'retained-3-of-10' && entry.reported === 10 && entry.retained === 3 &&
    entry.expect.assertions === 3 && entry.expect.sourceCapOmitted === 7
  ));
  assert.ok(contract.cases.some((entry) =>
    entry.case === 'counts-only' && entry.expect.assertions === 0 && entry.expect.sourceCapOmitted === 5
  ));

  const { earl, coverage } = build();
  const checkedEarl = JSON.parse(fs.readFileSync(
    new URL('../../docs-internal/examples/earl-export/earl.jsonld', import.meta.url),
    'utf8'
  ));
  const checkedCoverage = JSON.parse(fs.readFileSync(
    new URL('../../docs-internal/examples/earl-export/earl-coverage.json', import.meta.url),
    'utf8'
  ));
  assert.deepEqual(checkedEarl, earl);
  assert.deepEqual(checkedCoverage, coverage);
  assert.equal(checkedCoverage.synthetic, true);
  assert.equal(checkedCoverage.source.pageDetailAvailable, true);
});

test('EARL export: existing fingerprints and finding-level correlation metadata stay linked and reported/unconfirmed', () => {
  const patternId = patternIdFor('axe-core', 'button-name');
  const { earl, coverage } = build({
    bugs: [{
      pattern_id: patternId,
      evidence_status: 'automated-indicator',
      handling: 'review',
      cross_engine_correlations: [{ correlation_id: 'XC-synthetic-1' }],
    }],
  });
  const assertions = earl['@graph'].filter((node) =>
    node['@type'] === 'earl:Assertion' && node['vital:nativeRuleId'] === 'button-name'
  );
  assert.ok(assertions.length > 0);
  for (const assertion of assertions) {
    assert.equal(assertion['vital:patternId'], patternId);
    assert.match(assertion['vital:patternFingerprint'], /^[0-9a-f]{64}$/);
    assert.match(assertion['vital:occurrenceFingerprint'], /^[0-9a-f]{64}$/);
    assert.deepEqual(assertion['vital:correlationIds'], ['XC-synthetic-1']);
    assert.equal(assertion['vital:findingHandling'], 'review');
    assert.equal(assertion['vital:findingStatus'], 'reported');
    assert.equal(assertion['vital:findingEvidenceStatus'], 'automated-indicator');
    assert.equal(assertion['vital:confirmed'], false);
  }
  assert.equal(coverage.counts.assertionsByFindingStatus.reported, 10);
  assert.equal(coverage.counts.assertionsByFindingStatus.confirmed, 0);
});
