import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_COHORT_MIN_PAGES,
  DEFAULT_COHORT_MIN_SITES,
  TECHNOLOGY_COHORT_COMPARISON_SCHEMA,
  TECHNOLOGY_COHORT_DATASET_SCHEMA,
  buildCohortPageObservation,
  buildTechnologyCohortDataset,
  cohortContextKey,
  compareTechnologyCohort,
} from '../../src/lib/technology-cohorts.js';
import {
  SYNTHETIC_FLEET_GENERATED_AT,
  SYNTHETIC_FLEET_WEEK,
  makeExactDenominatorFleet,
  syntheticPageRecord,
} from '../fixtures/technology-cohorts/synthetic-fleet.mjs';

function buildFixtureDataset(overrides = {}) {
  const fleet = makeExactDenominatorFleet();
  return {
    fleet,
    dataset: buildTechnologyCohortDataset({
      sites: fleet.sites,
      reportingWeek: fleet.reportingWeek,
      generatedAt: fleet.generatedAt,
      ...overrides,
    }),
  };
}

test('technology cohorts: the exact 9/10 vs 2/20 denominator example is reproducible offline', () => {
  const fleet = makeExactDenominatorFleet();
  const before = JSON.stringify(fleet);
  const dataset = buildTechnologyCohortDataset(fleet);
  assert.equal(JSON.stringify(fleet), before, 'dataset building does not mutate stored records');
  const datasetBefore = JSON.stringify(dataset);
  assert.equal(dataset.schemaVersion, TECHNOLOGY_COHORT_DATASET_SCHEMA);
  assert.equal(dataset.reportingWeek, SYNTHETIC_FLEET_WEEK);
  assert.equal(dataset.generatedAt, SYNTHETIC_FLEET_GENERATED_AT);

  const comparison = compareTechnologyCohort(dataset, {
    technology: 'Drupal',
    finding: 'alfa:sia-r73',
  });
  assert.equal(comparison.schemaVersion, TECHNOLOGY_COHORT_COMPARISON_SCHEMA);
  assert.equal(comparison.status, 'comparable');
  assert.equal(comparison.applicabilityEstablished, false);
  assert.equal(comparison.conformanceClaim, false);
  assert.equal(comparison.strata.length, 1, 'one week/version/context stratum for this fixture');
  const [stratum] = comparison.strata;
  assert.equal(stratum.status, 'comparable');
  assert.equal(stratum.sufficient, true);
  assert.equal(stratum.eligiblePages, 30);
  assert.deepEqual(stratum.siteLevel.withTech, { numerator: 9, denominator: 10, prevalence: 0.9 });
  assert.deepEqual(stratum.siteLevel.withoutTech, { numerator: 2, denominator: 20, prevalence: 0.1 });
  assert.equal(stratum.siteLevel.ratio, 9);
  assert.equal(stratum.siteLevel.difference, 0.8);
  assert.equal(stratum.siteLevel.differencePercentagePoints, 80);
  assert.deepEqual(stratum.pageLevel.withTech, { numerator: 9, denominator: 10, prevalence: 0.9 });
  assert.deepEqual(stratum.pageLevel.withoutTech, { numerator: 2, denominator: 20, prevalence: 0.1 });
  assert.equal(stratum.pageLevel.ratio, 9);
  assert.equal(stratum.pageLevel.difference, 0.8);

  assert.equal(stratum.measure, 'reported finding on comparable scanned pages/sites; applicability not established');
  assert.equal(stratum.interval, null);
  assert.match(stratum.intervalNote, /not computed/);
  assert.deepEqual(stratum.timeframe, {
    week: SYNTHETIC_FLEET_WEEK,
    from: '2026-01-08T12:00:00.000Z',
    through: '2026-01-08T12:00:00.000Z',
  });
  assert.equal(dataset.scope.scannedAt.from, '2026-01-08T12:00:00.000Z');
  assert.equal(comparison.limitations.length > 0, true);
  assert.equal(comparison.technology.versionMatch, 'any');
  assert.equal(comparison.finding.key, 'alfa:sia-r73');
  assert.equal(JSON.stringify(dataset), datasetBefore, 'comparison does not mutate the dataset');
});

test('technology cohorts: excluded skipped, unknown, counts-only, untested and carried-forward pages stay out of both denominators', () => {
  const { dataset } = buildFixtureDataset();
  const comparison = compareTechnologyCohort(dataset, {
    technology: 'Drupal',
    finding: 'alfa:sia-r73',
  });
  const [stratum] = comparison.strata;

  assert.equal(dataset.coverage.pagesInput, 38);
  assert.equal(dataset.coverage.pagesIncluded, 37);
  assert.deepEqual(dataset.coverage.excludedPages, {
    carriedForward: 1,
    weekMismatch: 0,
    missingWeek: 0,
    unchangedStub: 0,
    duplicatePage: 0,
  });
  assert.equal(dataset.scope.pages, 37);
  assert.equal(dataset.scope.siteKeys.includes('drupal-old-week-1.test'), false, 'scope site keys describe included pages');
  assert.equal(dataset.scope.inputSiteKeys.includes('drupal-old-week-1.test'), true, 'input site metadata is retained');
  assert.equal(dataset.pages.some((page) => page.siteKey === 'drupal-old-week-1.test'), false);

  assert.deepEqual(dataset.coverage.engineStates.alfa, {
    executed: 32,
    skipped: 3,
    'counts-only': 1,
    'not-run': 1,
  });
  assert.deepEqual(dataset.coverage.technologyStates, { collected: 35, unknown: 2, noDetections: 21 });

  assert.deepEqual(stratum.exclusions, {
    engineSkipped: 3,
    engineNotRun: 1,
    engineNotApplicable: 0,
    engineCountsOnly: 1,
    otherWeek: 0,
    otherContext: 0,
    otherVersion: 0,
    technologyUnknown: 2,
    technologyOtherVersion: 0,
  });
  assert.equal(
    stratum.eligiblePages +
      Object.values(stratum.exclusions).reduce((total, count) => total + count, 0),
    dataset.pages.length,
    'every page is accounted for as included or excluded'
  );
  assert.equal(stratum.siteLevel.withTech.denominator, 10);
  assert.equal(stratum.siteLevel.withoutTech.denominator, 20);
  assert.equal(stratum.pageLevel.withoutTech.denominator, 20);
});

test('technology cohorts: all-unknown technology evidence never becomes a blind comparison negative', () => {
  const sites = [
    { key: 'unknown-1.test', records: [syntheticPageRecord('unknown-1.test', { tech: undefined, finding: true })] },
    { key: 'unknown-2.test', records: [syntheticPageRecord('unknown-2.test', { tech: undefined, finding: false })] },
  ];
  const dataset = buildTechnologyCohortDataset({ sites, reportingWeek: SYNTHETIC_FLEET_WEEK });
  const comparison = compareTechnologyCohort(dataset, { technology: 'Drupal', finding: 'alfa:sia-r73' });
  assert.equal(comparison.status, 'all-unknown');
  const [stratum] = comparison.strata;
  assert.equal(stratum.status, 'all-unknown');
  assert.equal(stratum.eligiblePages, 0);
  assert.equal(stratum.siteLevel.withTech.denominator, 0);
  assert.equal(stratum.siteLevel.withoutTech.denominator, 0);
  assert.equal(stratum.siteLevel.withTech.prevalence, null);
  assert.equal(stratum.exclusions.technologyUnknown, 2);
});

test('technology cohorts: full/zero comparators are labelled rather than ranked as infinite certainty', () => {
  const fleet = makeExactDenominatorFleet();
  const onlyDrupal = fleet.sites.filter((entry) =>
    entry.key.startsWith('drupal-finding-') || entry.key === 'drupal-no-finding-1.test'
  );
  const dataset = buildTechnologyCohortDataset({ sites: onlyDrupal, reportingWeek: fleet.reportingWeek });
  const noComparator = compareTechnologyCohort(dataset, { technology: 'Drupal', finding: 'alfa:sia-r73' });
  assert.equal(noComparator.status, 'no-comparator');
  const [noComparatorStratum] = noComparator.strata;
  assert.equal(noComparatorStratum.siteLevel.withTech.denominator, 10);
  assert.equal(noComparatorStratum.siteLevel.withoutTech.denominator, 0);
  assert.equal(noComparatorStratum.siteLevel.ratio, null);
  assert.match(noComparatorStratum.statusReasons.join(' '), /no comparable page was observed without the technology/);

  const oneDrupal = fleet.sites.filter((entry) =>
    entry.key === 'drupal-finding-1.test' ||
    entry.key.startsWith('non-drupal-')
  );
  const smallDataset = buildTechnologyCohortDataset({ sites: oneDrupal, reportingWeek: fleet.reportingWeek });
  const rare = compareTechnologyCohort(smallDataset, { technology: 'Drupal', finding: 'alfa:sia-r73' });
  assert.equal(rare.status, 'sparse');
  assert.equal(rare.strata[0].sufficient, false);
  assert.match(rare.strata[0].statusReasons.join(' '), /below the minimum support/);
  assert.equal(rare.strata[0].siteLevel.withTech.denominator, 1);
  assert.equal(rare.strata[0].siteLevel.withoutTech.denominator, 20);

  // A real zero comparator prevalence has a denominator and must not become
  // an infinite/undefined ratio; the difference is still reported.
  const zeroComparatorSites = fleet.sites.filter((entry) =>
    entry.key.startsWith('drupal-finding-') ||
    entry.key === 'drupal-no-finding-1.test' ||
    entry.key.startsWith('non-drupal-no-finding-')
  );
  const zeroDataset = buildTechnologyCohortDataset({
    sites: zeroComparatorSites,
    reportingWeek: fleet.reportingWeek,
  });
  const zeroComparator = compareTechnologyCohort(zeroDataset, {
    technology: 'Drupal',
    finding: 'alfa:sia-r73',
  });
  const [zeroStratum] = zeroComparator.strata;
  assert.equal(zeroStratum.status, 'comparable');
  assert.deepEqual(zeroStratum.siteLevel.withTech, { numerator: 9, denominator: 10, prevalence: 0.9 });
  assert.deepEqual(zeroStratum.siteLevel.withoutTech, { numerator: 0, denominator: 18, prevalence: 0 });
  assert.equal(zeroStratum.siteLevel.ratio, null);
  assert.equal(zeroStratum.pageLevel.ratio, null);
  assert.match(zeroStratum.siteLevel.ratioNote, /comparator prevalence is zero/);
  assert.equal(zeroStratum.siteLevel.difference, 0.9);
});

test('technology cohorts: site weighting and page weighting are separate, so one large site cannot dominate the site measure', () => {
  const bigRecords = Array.from({ length: 10 }, (_, index) => syntheticPageRecord('big.test', {
    pageId: `big-${index}`,
    url: `https://big.test/page-${index}`,
    finding: true,
  }));
  const sites = [
    { key: 'big.test', origin: 'https://big.test', records: bigRecords },
    { key: 'small.test', records: [syntheticPageRecord('small.test', { finding: false })] },
  ];
  for (let i = 1; i <= 5; i++) {
    const key = `plain-${i}.test`;
    sites.push({ key, records: [syntheticPageRecord(key, { tech: null, finding: false })] });
  }
  const dataset = buildTechnologyCohortDataset({ sites, reportingWeek: SYNTHETIC_FLEET_WEEK });
  const comparison = compareTechnologyCohort(dataset, {
    technology: 'Drupal',
    finding: 'alfa:sia-r73',
    minSites: 1,
    minPages: 1,
  });
  const [stratum] = comparison.strata;
  assert.deepEqual(stratum.siteLevel.withTech, { numerator: 1, denominator: 2, prevalence: 0.5 });
  assert.deepEqual(stratum.pageLevel.withTech, { numerator: 10, denominator: 11, prevalence: 0.9091 });
  assert.notEqual(stratum.siteLevel.withTech.prevalence, stratum.pageLevel.withTech.prevalence);
  assert.equal(stratum.siteLevel.withoutTech.denominator, 5);
  assert.equal(stratum.pageLevel.withoutTech.denominator, 5);
});

test('technology cohorts: different render contexts and engine versions form separate strata', () => {
  const sites = [];
  for (const context of ['light', 'dark']) {
    const withKey = `${context}-with.test`;
    const withoutKey = `${context}-without.test`;
    sites.push({ key: withKey, records: [syntheticPageRecord(withKey, { finding: true, context })] });
    sites.push({ key: withoutKey, records: [syntheticPageRecord(withoutKey, { tech: null, context })] });
  }
  const dataset = buildTechnologyCohortDataset({ sites, reportingWeek: SYNTHETIC_FLEET_WEEK });
  const comparison = compareTechnologyCohort(dataset, {
    technology: 'Drupal',
    finding: 'alfa:sia-r73',
    minSites: 1,
    minPages: 1,
  });
  assert.equal(comparison.strata.length, 2);
  assert.deepEqual(
    comparison.strata.map((stratum) => JSON.parse(stratum.contextKey).color_scheme).sort(),
    ['dark', 'light']
  );
  for (const stratum of comparison.strata) {
    assert.equal(stratum.siteLevel.withTech.denominator, 1);
    assert.equal(stratum.siteLevel.withoutTech.denominator, 1);
  }
  assert.equal(comparison.status, 'multiple-strata');

  // Same pages, second engine version: they must not be pooled into v0.117.0.
  const v2 = sites.map((entry) => ({
    ...entry,
    records: entry.records.map((record) => ({
      ...record,
      alfa: record.alfa && { ...record.alfa, version: '0.118.0' },
    })),
  }));
  const versionedDataset = buildTechnologyCohortDataset({ sites: v2, reportingWeek: SYNTHETIC_FLEET_WEEK });
  const versioned = compareTechnologyCohort(versionedDataset, {
    technology: 'Drupal',
    finding: 'alfa:sia-r73',
    minSites: 1,
    minPages: 1,
  });
  assert.deepEqual([...new Set(versioned.strata.map((stratum) => stratum.engineVersion))], ['0.118.0']);
});

test('technology cohorts: multiple engine observations remain separate findings, and capped evidence still counts', () => {
  const sites = [
    { key: 'multi-with.test', records: [syntheticPageRecord('multi-with.test', { finding: true, axeRule: 'button-name' })] },
    { key: 'multi-without.test', records: [syntheticPageRecord('multi-without.test', { tech: null })] },
  ];
  const dataset = buildTechnologyCohortDataset({ sites, reportingWeek: SYNTHETIC_FLEET_WEEK });
  const alfa = compareTechnologyCohort(dataset, { technology: 'Drupal', finding: 'alfa:sia-r73', minSites: 1, minPages: 1 });
  const axe = compareTechnologyCohort(dataset, { technology: 'Drupal', finding: 'axe:button-name', minSites: 1, minPages: 1 });
  assert.equal(alfa.strata[0].siteLevel.withTech.numerator, 1);
  assert.equal(axe.strata[0].siteLevel.withTech.numerator, 1);
  assert.equal(alfa.strata[0].eligiblePages, 2);
  assert.equal(axe.strata[0].eligiblePages, 2);
  assert.equal(alfa.strata[0].siteLevel.withoutTech.denominator, 1);

  const capped = buildFixtureDataset();
  assert.equal(capped.dataset.coverage.pagesWithCappedRuleEvidence, 1);
  const [cappedStratum] = compareTechnologyCohort(capped.dataset, {
    technology: 'Drupal',
    finding: 'alfa:sia-r73',
  }).strata;
  assert.equal(cappedStratum.evidence.pagesWithCappedRuleEvidence, 1);
  assert.equal(cappedStratum.siteLevel.withTech.numerator, 9, 'a capped example still proves the finding is reported');
  assert.equal(cappedStratum.siteLevel.withTech.denominator, 10);
});

test('technology cohorts: version selection keeps unknown-version distinct, and context key is deterministic', () => {
  const sites = [];
  for (const [key, techVersion] of [['v11.test', '11'], ['v12.test', '12'], ['vunknown.test', null]]) {
    sites.push({ key, records: [syntheticPageRecord(key, { techVersion, finding: true })] });
  }
  for (let i = 1; i <= 5; i++) {
    const key = `version-comparator-${i}.test`;
    sites.push({ key, records: [syntheticPageRecord(key, { tech: null })] });
  }
  const dataset = buildTechnologyCohortDataset({ sites, reportingWeek: SYNTHETIC_FLEET_WEEK });
  const v11 = compareTechnologyCohort(dataset, {
    technology: { name: 'Drupal', version: '11' },
    finding: 'alfa:sia-r73',
    minSites: 1,
    minPages: 1,
  });
  assert.equal(v11.strata[0].siteLevel.withTech.numerator, 1);
  assert.equal(v11.strata[0].siteLevel.withTech.denominator, 1);
  assert.equal(v11.strata[0].siteLevel.withoutTech.denominator, 5, 'other Drupal versions are not a without-Drupal comparator');
  assert.equal(v11.strata[0].exclusions.technologyOtherVersion, 2);

  const numericVersion = compareTechnologyCohort(dataset, {
    technology: { name: 'Drupal', version: 11 },
    finding: 'alfa:sia-r73',
    minSites: 1,
    minPages: 1,
  });
  assert.equal(numericVersion.technology.versionMatch, 'exact-version');
  assert.equal(numericVersion.strata[0].siteLevel.withTech.denominator, 1);

  const omittedVersion = compareTechnologyCohort(dataset, {
    technology: { name: 'Drupal', version: undefined },
    finding: 'alfa:sia-r73',
    minSites: 1,
    minPages: 1,
  });
  assert.equal(omittedVersion.technology.versionMatch, 'any');

  const unknown = compareTechnologyCohort(dataset, {
    technology: { name: 'Drupal', version: null },
    finding: 'alfa:sia-r73',
    minSites: 1,
    minPages: 1,
  });
  assert.equal(unknown.technology.versionMatch, 'unknown-version');
  assert.equal(unknown.strata[0].siteLevel.withTech.numerator, 1);
  assert.equal(unknown.strata[0].siteLevel.withTech.denominator, 1);
  assert.equal(unknown.strata[0].siteLevel.withoutTech.denominator, 5);
  assert.equal(unknown.strata[0].exclusions.technologyOtherVersion, 2);

  const record = syntheticPageRecord('context.test');
  assert.equal(cohortContextKey(record), cohortContextKey(JSON.parse(JSON.stringify(record))));
  assert.equal(buildCohortPageObservation(record, { siteKey: 'context.test' }).technologies.state, 'collected');
  assert.equal(buildCohortPageObservation({ ...record, tech: undefined }, { siteKey: 'context.test' }).technologies.state, 'unknown');
});

test('technology cohorts: the API rejects malformed selectors instead of silently producing a comparison', () => {
  const { dataset } = buildFixtureDataset();
  assert.throws(() => compareTechnologyCohort(dataset, { technology: 'Drupal', finding: 'not-a-finding' }), /engine:rule/);
  assert.throws(() => compareTechnologyCohort(dataset, { technology: 'Drupal', finding: 'noengine:x' }), /finding needs engine/);
  assert.throws(() => compareTechnologyCohort(dataset, { technology: '', finding: 'alfa:sia-r73' }), /technology name is required/);
  assert.throws(() => compareTechnologyCohort({}, { technology: 'Drupal', finding: 'alfa:sia-r73' }), /dataset must be/);
  assert.throws(() => compareTechnologyCohort(dataset, { technology: 'Drupal', finding: 'alfa:sia-r73', minSites: NaN }), /minSites/);
  assert.throws(() => compareTechnologyCohort(dataset, { technology: 'Drupal', finding: 'alfa:sia-r73', minPages: -1 }), /minPages/);
  assert.throws(() => buildCohortPageObservation({}), /siteKey is required/);
  assert.equal(DEFAULT_COHORT_MIN_SITES, 5);
  assert.equal(DEFAULT_COHORT_MIN_PAGES, 5);
  assert.equal(dataset.scope.weeks.length, 1);
  assert.equal(dataset.scope.weeks[0], SYNTHETIC_FLEET_WEEK);
});

test('technology cohorts: blocked/non-HTML pages are not-applicable, not engine negatives, and an empty scope is explicit', () => {
  const blocked = syntheticPageRecord('blocked.test', { finding: true });
  blocked.status = 403;
  blocked.blocked = { kind: 'refusal', status: 403, by: ['synthetic-waf'] };
  assert.equal(blocked.axe.version, '4.14.0', 'legacy record retains audit results after a block');
  const dataset = buildTechnologyCohortDataset({
    sites: [{ key: 'blocked.test', records: [blocked] }],
    reportingWeek: SYNTHETIC_FLEET_WEEK,
  });
  assert.equal(dataset.coverage.pageStates.blocked, 1);
  assert.equal(dataset.pages[0].engines.axe.status, 'not-applicable');
  assert.equal(dataset.pages[0].engines.alfa.status, 'not-applicable');
  assert.equal(dataset.coverage.engineStates.axe['not-applicable'], 1);
  const blockedComparison = compareTechnologyCohort(dataset, { technology: 'Drupal', finding: 'alfa:sia-r73' });
  assert.equal(blockedComparison.status, 'no-comparable-pages');
  assert.equal(blockedComparison.strata.length, 0);

  const empty = buildTechnologyCohortDataset({ sites: [], reportingWeek: SYNTHETIC_FLEET_WEEK });
  assert.equal(empty.coverage.pagesIncluded, 0);
  assert.equal(empty.scope.sitesWithPages, 0);
  assert.equal(compareTechnologyCohort(empty, { technology: 'Drupal', finding: 'alfa:sia-r73' }).status, 'no-comparable-pages');
});

test('technology cohorts: raw unchanged stubs are disclosed exclusions, not current engine negatives', () => {
  const stub = {
    pageId: 'stub-page',
    url: 'https://stub.test/',
    week: SYNTHETIC_FLEET_WEEK,
    runId: 'stub-run-1',
    scannedAt: '2026-01-08T12:00:00.000Z',
    status: 200,
    unchanged: true,
    since: '2026-W01',
  };
  const normal = syntheticPageRecord('normal.test', { finding: true });
  const dataset = buildTechnologyCohortDataset({
    sites: [
      { key: 'stub.test', records: [stub] },
      { key: 'normal.test', records: [normal] },
    ],
    reportingWeek: SYNTHETIC_FLEET_WEEK,
  });
  assert.equal(dataset.coverage.pagesInput, 2);
  assert.equal(dataset.coverage.pagesIncluded, 1);
  assert.equal(dataset.coverage.excludedPages.unchangedStub, 1);
  assert.equal(dataset.pages.some((page) => page.siteKey === 'stub.test'), false);
  assert.equal(dataset.coverage.engineStates.alfa.executed, 1);
  assert.equal(dataset.scope.siteKeys.includes('stub.test'), false);
  assert.equal(dataset.scope.inputSiteKeys.includes('stub.test'), true);
});

test('technology cohorts: duplicate page records collapse to the latest scan and do not double the page denominator', () => {
  const earlier = syntheticPageRecord('dup.test', { finding: false, scannedAt: '2026-01-08T12:00:00.000Z' });
  const later = syntheticPageRecord('dup.test', { finding: true, scannedAt: '2026-01-09T12:00:00.000Z' });
  const comparator = syntheticPageRecord('dup-comparator.test', { tech: null });
  const dataset = buildTechnologyCohortDataset({
    sites: [
      { key: 'dup.test', records: [earlier, later] },
      { key: 'dup-comparator.test', records: [comparator] },
    ],
    reportingWeek: SYNTHETIC_FLEET_WEEK,
  });
  assert.equal(dataset.coverage.pagesInput, 3);
  assert.equal(dataset.coverage.pagesIncluded, 2);
  assert.equal(dataset.coverage.excludedPages.duplicatePage, 1);
  assert.equal(dataset.pages.find((page) => page.siteKey === 'dup.test').scannedAt, '2026-01-09T12:00:00.000Z');
  const [stratum] = compareTechnologyCohort(dataset, {
    technology: 'Drupal',
    finding: 'alfa:sia-r73',
    minSites: 1,
    minPages: 1,
  }).strata;
  assert.deepEqual(stratum.pageLevel.withTech, { numerator: 1, denominator: 1, prevalence: 1 });
  assert.deepEqual(stratum.pageLevel.withoutTech, { numerator: 0, denominator: 1, prevalence: 0 });
  assert.deepEqual(stratum.siteLevel.withTech, { numerator: 1, denominator: 1, prevalence: 1 });
});

test('technology cohorts: duplicate-page collapse keeps different render contexts as separate observations', () => {
  const light = syntheticPageRecord('dup-context.test', { context: 'light', finding: true });
  const dark = syntheticPageRecord('dup-context.test', { context: 'dark', finding: true });
  const dataset = buildTechnologyCohortDataset({
    sites: [{ key: 'dup-context.test', records: [light, dark] }],
    reportingWeek: SYNTHETIC_FLEET_WEEK,
  });
  assert.equal(dataset.coverage.pagesInput, 2);
  assert.equal(dataset.coverage.pagesIncluded, 2);
  assert.equal(dataset.coverage.excludedPages.duplicatePage, 0);
  const comparison = compareTechnologyCohort(dataset, { technology: 'Drupal', finding: 'alfa:sia-r73' });
  assert.equal(comparison.strata.length, 2);
});
