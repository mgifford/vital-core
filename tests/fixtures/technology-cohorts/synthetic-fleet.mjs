/**
 * SYNTHETIC offline fleet fixture for the #402 technology-cohort analysis.
 *
 * Every site uses the reserved .test TLD and every value is invented. It is
 * not an accessibility evaluation and must not be reused as evidence about
 * any real site, framework or product.
 */

export const SYNTHETIC_FLEET_WEEK = '2026-W02';
export const SYNTHETIC_FLEET_GENERATED_AT = '2026-01-09T12:00:00.000Z';

const LIGHT_CONTEXT = {
  viewport: { width: 1280, height: 800 },
  device_scale_factor: 1,
  color_scheme: 'light',
  forced_colors: 'none',
  reduced_motion: 'no-preference',
  locale: 'en',
};
const DARK_CONTEXT = { ...LIGHT_CONTEXT, color_scheme: 'dark' };

function contextFor(kind) {
  return kind === 'dark' ? DARK_CONTEXT : LIGHT_CONTEXT;
}

/**
 * Build one synthetic page record. Deliberately mirrors the stored page-record
 * shape (`tech`, `axe`, `alfa`, `context`) rather than a private analysis shape.
 */
export function syntheticPageRecord(siteKey, options = {}) {
  const {
    pageId = `${siteKey}-page-1`,
    url = `https://${siteKey}/`,
    week = SYNTHETIC_FLEET_WEEK,
    scannedAt = '2026-01-08T12:00:00.000Z',
    techVersion = '11',
    context = 'light',
    finding = false,
    capped = false,
    alfa = 'executed',
    rule = 'sia-r73',
    axeRule = null,
    status = 200,
  } = options;
  // An explicit `tech: undefined` (or any value) must mean "leave the field
  // out", not fall back to the Drupal default. Use options for that case.
  const tech = Object.prototype.hasOwnProperty.call(options, 'tech') ? options.tech : 'Drupal';
  const record = {
    pageId,
    url,
    week,
    runId: `${siteKey}-run-1`,
    scannedAt,
    status,
    axe: {
      engine: 'axe-core',
      version: '4.14.0',
      violationCount: axeRule ? 1 : 0,
      incompleteCount: 0,
      violations: axeRule ? { [axeRule]: { count: 1, examples: [{ target: 'button' }] } } : {},
      context: contextFor(context),
    },
  };
  if (tech !== undefined) {
    record.tech = tech === null ? [] : [{
      name: tech,
      category: 'CMS',
      categories: ['CMS'],
      confidence: 100,
      version: techVersion,
      website: null,
      cpe: null,
    }];
  }
  if (alfa === 'executed') {
    record.alfa = {
      engine: 'alfa',
      version: '0.117.0',
      failedCount: finding ? (capped ? 4 : 1) : 0,
      failed: finding
        ? {
            [rule]: {
              count: capped ? 4 : 1,
              ruleUrl: `https://alfa.siteimprove.com/rules/${rule}`,
              examples: [{ target: '<p>' }],
              ...(capped ? { examples_truncated: true } : {}),
            },
          }
        : {},
      cantTellCount: 0,
      passedRules: 0,
      element_evidence: { status: 'unavailable', reason: 'synthetic-fixture' },
    };
  } else if (alfa === 'skipped') {
    record.alfa = {
      engine: 'alfa',
      version: '0.117.0',
      skipped: true,
      skippedReason: 'page-too-large',
      failedCount: 0,
      failed: {},
      cantTellCount: 0,
      passedRules: 0,
    };
  } else if (alfa === 'counts-only') {
    record.alfa = { engine: 'alfa', version: '0.117.0', failedCount: 2 };
  }
  // alfa === 'not-run' leaves the engine result absent.
  return record;
}

function site(key, record) {
  return { key, origin: `https://${key}`, records: [record] };
}

/**
 * The acceptance example from #402:
 * 10 sites detected as Drupal with the rule assessed (9 reported the rule),
 * 20 comparable sites without Drupal (2 reported it), plus excluded cases
 * that must stay out of both denominators.
 */
export function makeExactDenominatorFleet() {
  const sites = [];

  for (let i = 1; i <= 9; i++) {
    const key = `drupal-finding-${i}.test`;
    sites.push(site(key, syntheticPageRecord(key, { finding: true, capped: i === 1 })));
  }
  {
    const key = 'drupal-no-finding-1.test';
    sites.push(site(key, syntheticPageRecord(key, { finding: false })));
  }

  for (let i = 1; i <= 2; i++) {
    const key = `non-drupal-finding-${i}.test`;
    sites.push(site(key, syntheticPageRecord(key, { tech: null, finding: true })));
  }
  for (let i = 1; i <= 18; i++) {
    const key = `non-drupal-no-finding-${i}.test`;
    sites.push(site(key, syntheticPageRecord(key, { tech: null, finding: false })));
  }

  for (let i = 1; i <= 3; i++) {
    const key = `drupal-skipped-${i}.test`;
    sites.push(site(key, syntheticPageRecord(key, { alfa: 'skipped', finding: true })));
  }
  for (let i = 1; i <= 2; i++) {
    const key = `unknown-stack-${i}.test`;
    sites.push(site(key, syntheticPageRecord(key, { tech: undefined, finding: i === 1 })));
  }

  {
    const key = 'drupal-counts-only-1.test';
    sites.push(site(key, syntheticPageRecord(key, { alfa: 'counts-only' })));
  }
  {
    const key = 'drupal-old-week-1.test';
    sites.push(site(key, syntheticPageRecord(key, {
      finding: true,
      week: '2026-W01',
      scannedAt: '2026-01-01T12:00:00.000Z',
    })));
  }
  {
    const key = 'comparator-untested-1.test';
    sites.push(site(key, syntheticPageRecord(key, { tech: null, alfa: 'not-run' })));
  }

  return {
    reportingWeek: SYNTHETIC_FLEET_WEEK,
    generatedAt: SYNTHETIC_FLEET_GENERATED_AT,
    sites,
  };
}
