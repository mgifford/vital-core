import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveLanguages, loadConfig, ciDataRepo, resolveTargetQuery, resolveEarlExport } from '../../src/lib/config.js';

test('config: defaults to [en]/en when nothing is set', () => {
  const r = resolveLanguages(undefined, undefined, 'x');
  assert.deepEqual(r.languages, ['en']);
  assert.equal(r.defaultLanguage, 'en');
});

test('config: a target inherits the global fallback when both keys are unset', () => {
  const global = { languages: ['en', 'fr'], defaultLanguage: 'fr' };
  const r = resolveLanguages(undefined, undefined, 'target', global);
  assert.deepEqual(r.languages, ['en', 'fr']);
  assert.equal(r.defaultLanguage, 'fr');
});

test('config: a target can override the language list', () => {
  const global = { languages: ['en'], defaultLanguage: 'en' };
  const r = resolveLanguages(['en', 'ja'], undefined, 'target', global);
  assert.deepEqual(r.languages, ['en', 'ja']);
  assert.equal(r.defaultLanguage, 'en'); // first listed when no explicit default
});

test('config: de-duplicates and defaults to the first language', () => {
  const r = resolveLanguages(['fr', 'fr', 'en'], undefined, 'x');
  assert.deepEqual(r.languages, ['fr', 'en']);
  assert.equal(r.defaultLanguage, 'fr');
});

test('config: rejects an unsupported language', () => {
  assert.throws(() => resolveLanguages(['en', 'zz'], undefined, 'x'), /Unsupported language "zz"/);
});

test('config: rejects a default_language not in the list', () => {
  assert.throws(() => resolveLanguages(['en', 'fr'], 'ja', 'x'), /not in its languages list/);
});

test('config: loadConfig exposes languages on every target', () => {
  const c = loadConfig();
  assert.ok(Array.isArray(c.languages) && c.languages.includes('en'));
  for (const t of c.targets) {
    assert.ok(Array.isArray(t.languages) && t.languages.length >= 1);
    assert.ok(t.languages.includes(t.defaultLanguage));
  }
});

test('config: normalizes supported design_system values', () => {
  const c = loadConfig(`
targets:
  - domain: example.gov
    design_system: CMS-DS
`);
  assert.equal(c.targets[0].design_system, 'cms-ds');
});

test('config: spelling_locale defaults to en-US, merges from defaults, and normalizes case', () => {
  const c = loadConfig(`
defaults:
  spelling_locale: en-gb
targets:
  - domain: www.example.gov.uk
  - domain: www.example.gc.ca
    spelling_locale: EN-CA
`);
  assert.deepEqual(c.targets.map((t) => t.spelling_locale), ['en-GB', 'en-CA']);
  assert.equal(loadConfig('targets:\n  - domain: example.gov\n').targets[0].spelling_locale, 'en-US');
});

test('config: government_domains adds a fleet\'s own namespaces, normalized, with a country', () => {
  const c = loadConfig(`
defaults:
  government_domains:
    - { suffix: GOB.MX, country: Mexico }
targets:
  - domain: www.sat.gob.mx
  - domain: www.cms.gov
    government_domains: []
`);
  assert.deepEqual(c.targets[0].governmentDomains, [{ suffix: '.gob.mx', country: 'Mexico' }]);
  assert.deepEqual(c.targets[1].governmentDomains, []);
  assert.deepEqual(loadConfig('targets:\n  - domain: example.gov\n').targets[0].governmentDomains, []);
  assert.throws(() => loadConfig('targets:\n  - domain: a.mx\n    government_domains: [{ suffix: .gob.mx }]\n'), /needs a suffix such as "\.gob\.mx" and a country/);
  assert.throws(() => loadConfig('targets:\n  - domain: a.mx\n    government_domains: .gob.mx\n'), /must be a list/);
});

test('config: an unsupported spelling_locale fails with the supported values', () => {
  assert.throws(
    () => loadConfig('targets:\n  - domain: example.gov.uk\n    spelling_locale: en-UK\n'),
    /Unsupported spelling_locale "en-UK" in target example\.gov\.uk\. Supported: en-US, en-GB, en-CA, en-AU\./,
  );
});

test('config: webmcpEnabled defaults to false when the flag is absent', () => {
  const c = loadConfig(`
targets:
  - domain: example.gov
`);
  assert.equal(c.targets[0].webmcpEnabled, false);
});

test('config: webmcpEnabled is true only for an explicit `webmcp: true`', () => {
  const c = loadConfig(`
targets:
  - domain: example.gov
    webmcp: true
`);
  assert.equal(c.targets[0].webmcpEnabled, true);
});

test('config: webmcpEnabled is false for an explicit `webmcp: false`', () => {
  const c = loadConfig(`
targets:
  - domain: example.gov
    webmcp: false
`);
  assert.equal(c.targets[0].webmcpEnabled, false);
});

test('config: webmcpEnabled is false for a non-boolean truthy value (opt-in requires literal true)', () => {
  const c = loadConfig(`
targets:
  - domain: example.gov
    webmcp: "yes"
`);
  assert.equal(c.targets[0].webmcpEnabled, false);
});

test('config: webmcp has no global default — only per-target opt-in', () => {
  const c = loadConfig(`
webmcp: true
targets:
  - domain: example.gov
`);
  assert.equal(c.targets[0].webmcpEnabled, false);
});

test('config: webmcpEnabled resolves to a strict boolean for every real target', () => {
  // Which targets opt in is expected to change over time (it's live in
  // config/targets.yml now, not just documented) — this only guards the
  // resolution logic's type, not a specific enabled/disabled snapshot.
  const c = loadConfig();
  for (const t of c.targets) {
    assert.equal(typeof t.webmcpEnabled, 'boolean');
  }
});

test('config: a target is listed unless it says `unlisted: true`', () => {
  const c = loadConfig(`
targets:
  - domain: listed.example.gov
  - domain: quiet.example.gov
    unlisted: true
  - domain: relisted.example.gov
    unlisted: false
`);
  assert.deepEqual(c.targets.map((t) => t.unlisted), [false, true, false]);
});

test('config: a non-boolean `unlisted` is an error, not silently listed', () => {
  assert.throws(() => loadConfig(`
targets:
  - domain: example.gov
    unlisted: "yes"
`), /unlisted in target example\.gov must be true or false/);
});

test('config: unlisted resolves to a strict boolean for every real target', () => {
  for (const t of loadConfig().targets) assert.equal(typeof t.unlisted, 'boolean');
});

test('config: earl_export is off by default and accepts a boolean or week pin', () => {
  const off = resolveEarlExport(undefined);
  assert.deepEqual(off, { enabled: false, week: null, maxAssertions: 10000 });
  assert.equal(resolveEarlExport(false).enabled, false);
  assert.equal(resolveEarlExport(true).enabled, true);
  assert.deepEqual(resolveEarlExport({ enabled: true, week: '2026-W23', max_assertions: 500 }), {
    enabled: true,
    week: '2026-W23',
    maxAssertions: 500,
  });
  const c = loadConfig(`
defaults:
  earl_export: false
targets:
  - domain: example.gov
    earl_export: true
  - domain: other.gov
    earl_export: { enabled: true, week: 2026-W02, max_assertions: 25 }
`);
  assert.equal(c.targets[0].earlExport.enabled, true);
  assert.equal(c.targets[0].earlExport.week, null);
  assert.equal(c.targets[1].earlExport.week, '2026-W02');
  assert.equal(c.targets[1].earlExport.maxAssertions, 25);
  assert.equal(loadConfig('targets:\n  - domain: example.gov\n').targets[0].earlExport.enabled, false);
  for (const target of loadConfig().targets) assert.equal(target.earlExport.enabled, false);
});

test('config: invalid earl_export values fail before a report build', () => {
  assert.throws(() => resolveEarlExport('yes'), /earl_export in config must be true, false or an object/);
  assert.throws(() => resolveEarlExport({ enabled: 'yes' }), /earl_export.enabled in config must be true or false/);
  assert.throws(() => resolveEarlExport({ week: '2026-23' }), /earl_export.week in config must be an ISO week/);
  assert.throws(() => resolveEarlExport({ max_assertions: 0 }), /earl_export.max_assertions in config must be a positive integer/);
  assert.throws(() => resolveEarlExport({ quiet: true }), /Unknown earl_export key\(s\) quiet/);
});

test('config: loadConfig surfaces reportBaseUrl with no trailing slash', () => {
  const c = loadConfig();
  assert.equal(typeof c.reportBaseUrl, 'string');
  assert.ok(!c.reportBaseUrl.endsWith('/'), 'reportBaseUrl should have its trailing slash stripped');
});

test('config: findingPolicy is available on every target', () => {
  const c = loadConfig();
  for (const t of c.targets) {
    assert.ok(t.findingPolicy, `missing findingPolicy for ${t.domain}`);
    assert.ok(t.findingPolicy.defaults);
  }
});

test('config: rejects invalid finding policy entries', () => {
  assert.throws(
    () => loadConfig(`
defaults:
  finding_policy:
    rules:
      - match: { engine: alfa, rule_id: sia-r113 }
        obligation: invalid
        handling: report
targets:
  - domain: example.gov
`),
    /unknown obligation/
  );
});

test('config: data_repo defaults to mgifford/vital-core-data', () => {
  const c = loadConfig(`
targets:
  - domain: example.gov
`);
  assert.equal(c.dataRepo, 'mgifford/vital-core-data');
  assert.equal(c.targets[0].dataRepo, 'mgifford/vital-core-data');
  assert.equal(ciDataRepo(c), 'mgifford/vital-core-data');
});

test('config: a target can override the global data_repo', () => {
  const c = loadConfig(`
data_repo: someone/global-data
targets:
  - domain: a.gov
  - domain: b.gov
    data_repo: someone/b-data
`);
  assert.equal(c.targets[0].dataRepo, 'someone/global-data');
  assert.equal(c.targets[1].dataRepo, 'someone/b-data');
});

test('config: rejects a malformed data_repo', () => {
  assert.throws(() => loadConfig(`
data_repo: not-a-repo
targets:
  - domain: a.gov
`), /owner\/name/);
});

test('config: rejects data_repo on an hf_only target', () => {
  assert.throws(() => loadConfig(`
targets:
  - domain: www.va.gov
    hf_only: true
    data_repo: someone/va-data
`), /hf_only/);
});

test('config: ciDataRepo refuses non-hf_only targets split across repos', () => {
  const c = loadConfig(`
targets:
  - domain: a.gov
  - domain: b.gov
    data_repo: someone/other
`);
  assert.throws(() => ciDataRepo(c), /one data_repo/);
});

test('config: the real targets.yml resolves to a single CI data repo', () => {
  assert.equal(ciDataRepo(loadConfig()), loadConfig().dataRepo);
});

test('component_signatures and page_families resolve per target, default from defaults, and reject bad input', () => {
  const c = loadConfig(`
defaults:
  component_signatures:
    - { id: shared-banner, class_prefixes: [site-banner] }
targets:
  - domain: a.example
  - domain: b.example
    component_signatures:
      - { id: consent, class_prefixes: [qc-cmp2], script_origins: [inmobi.com] }
    page_families:
      - { id: feedback, route: /feedback, state_params: [rating] }
`);
  assert.deepEqual(c.targets[0].componentSignatures.map((s) => s.id), ['shared-banner']);
  assert.deepEqual(c.targets[1].componentSignatures.map((s) => s.id), ['consent'], 'a target list replaces the default');
  assert.deepEqual(c.targets[0].pageFamilies, []);
  assert.equal(c.targets[1].pageFamilies[0].route, '/feedback');
  assert.throws(() => loadConfig('targets:\n  - domain: a.example\n    component_signatures: [{ id: x }]\n'), /target a\.example: component_signatures\[0\]: needs at least one of/);
  assert.throws(() => loadConfig('targets:\n  - domain: a.example\n    page_families: [{ id: x, route: nope }]\n'), /route must be a path/);
});

test('config: evaluation_report defaults to openacr in the US and wcag-em elsewhere', () => {
  const report = (yaml) => loadConfig(yaml).targets.map((t) => t.evaluationReport);
  assert.deepEqual(
    report('targets:\n  - domain: www.cms.gov\n  - domain: www.nsf.gov\n  - domain: www.mit.edu\n  - domain: army.mil\n  - domain: www.walsall.gov.uk\n  - domain: unimelb.edu.au\n  - domain: www.canada.ca\n  - domain: example.org\n'),
    ['openacr', 'openacr', 'openacr', 'openacr', 'wcag-em', 'wcag-em', 'wcag-em', 'wcag-em'],
    '.gov, .edu and .mil are American and get OpenACR; .gov.uk, .edu.au, other countries and unknown sites get WCAG-EM',
  );
  assert.deepEqual(
    report('targets:\n  - domain: www.example.us\n    government_domains: [{ suffix: .example.us, country: USA }]\n  - domain: www.example.gob.mx\n    government_domains: [{ suffix: .gob.mx, country: Mexico }]\n'),
    ['openacr', 'wcag-em'],
    "a fleet's own government_domains entry decides the country too",
  );
  const nonUs = loadConfig('targets:\n  - domain: example.org\n    evaluation_report: wcag-em\n').targets[0];
  assert.equal(nonUs.evaluationReport, 'wcag-em');
  assert.equal(loadConfig('targets:\n  - domain: www.walsall.gov.uk\n    evaluation_report: openacr\n').targets[0].evaluationReport, 'openacr', 'an explicit choice wins');
  assert.equal(loadConfig('defaults:\n  evaluation_report: openacr\ntargets:\n  - domain: www.walsall.gov.uk\n').targets[0].evaluationReport, 'openacr', 'a fleet-wide choice wins');
  const both = loadConfig('evaluation_report: both\ntargets:\n  - domain: example.org\n').targets[0];
  assert.equal(both.evaluationReport, 'both', 'global default is inherited');
  assert.throws(() => loadConfig('targets:\n  - domain: example.org\n    evaluation_report: vpat\n'), /evaluation_report must be openacr, wcag-em or both/);
});


test('config: url_ignore_params is optional, trimmed and validated', () => {
  assert.deepEqual(loadConfig('targets:\n  - domain: example.gov\n').targets[0].urlIgnoreParams, []);
  const target = loadConfig('targets:\n  - domain: example.gov\n    url_ignore_params: [page, " sort "]\n').targets[0];
  assert.deepEqual(target.urlIgnoreParams, ['page', 'sort']);
  assert.throws(() => loadConfig('targets:\n  - domain: example.gov\n    url_ignore_params: page\n'), /url_ignore_params must be a list/);
  assert.throws(() => loadConfig('targets:\n  - domain: example.gov\n    url_ignore_params: [""]\n'), /url_ignore_params must be a list/);
});

test('config: retention policy preserves legacy weeks unless explicitly configured', () => {
  const legacy = loadConfig('defaults:\n  retention_weeks: 2\ntargets:\n  - domain: example.gov\n').targets[0];
  assert.equal(legacy.retentionSource, 'retention_weeks');
  assert.equal(legacy.retentionPolicy.live.mode, 'fixed');
  assert.equal(legacy.retentionPolicy.live.weeks, 2);

  const explicit = loadConfig(`
defaults:
  retention_weeks: 2
  retention:
    profile: research
    live: { mode: fixed, weeks: 8 }
targets:
  - domain: example.gov
`).targets[0];
  assert.equal(explicit.retentionSource, 'retention');
  assert.equal(explicit.retentionPolicy.profile, 'research');
  assert.equal(explicit.retentionPolicy.live.weeks, 8);
  assert.match(explicit.retentionWarnings.join(' '), /superseded/);

  const targetOverride = loadConfig(`
targets:
  - domain: example.gov
    retention:
      profile: preserve
      live: { mode: fixed, weeks: 12 }
`).targets[0];
  assert.equal(targetOverride.retentionPolicy.profile, 'preserve');
  assert.equal(targetOverride.retentionPolicy.live.weeks, 12);

  assert.throws(() => loadConfig('targets:\n  - domain: example.gov\n    retention:\n      profile: impossible\n'), /Unknown retention profile/);
  assert.throws(() => loadConfig('targets:\n  - domain: example.gov\n    retention:\n      live: { mode: adaptive, minimum_weeks: 18, maximum_weeks: 4 }\n'), /invalid adaptive retention week range/);
});

test('config: resolveTargetQuery accepts a unique parent domain and lists ambiguous ones', () => {
  const config = {
    targets: [
      { key: 'www.cms.gov', domain: 'www.cms.gov' },
      { key: 'data.cms.gov', domain: 'data.cms.gov' },
      { key: 'openpaymentsdata.cms.gov', domain: 'openpaymentsdata.cms.gov' },
      { key: 'www.medicaid.gov', domain: 'www.medicaid.gov' },
    ],
  };
  assert.equal(resolveTargetQuery(config, 'www.medicaid.gov').key, 'www.medicaid.gov');
  assert.equal(resolveTargetQuery(config, 'https://www.medicaid.gov/').key, 'www.medicaid.gov');
  assert.throws(() => resolveTargetQuery(config, 'cms.gov'), /ambiguous.*www\.cms\.gov.*data\.cms\.gov/s);
  assert.throws(() => resolveTargetQuery(config, 'missing.gov'), /Configured keys/);
  // A parent domain with one match resolves.
  assert.equal(resolveTargetQuery({ targets: [{ key: 'www.example.gov', domain: 'www.example.gov' }] }, 'example.gov').key, 'www.example.gov');
});

test('config: interactive_charts is off unless set to true, and must be a boolean', () => {
  assert.equal(loadConfig('targets:\n  - domain: example.gov\n').interactiveCharts, false);
  assert.equal(loadConfig('interactive_charts: true\ntargets:\n  - domain: example.gov\n').interactiveCharts, true);
  assert.throws(() => loadConfig('interactive_charts: "yes"\ntargets:\n  - domain: example.gov\n'), /interactive_charts must be true or false/);
});

test('config: weekly_report_comment is fleet-level and defaults to legacy append', () => {
  assert.equal(loadConfig('targets:\n  - domain: example.gov\n').weeklyReportComment.mode, 'append');
  const c = loadConfig(`
weekly_report_comment:
  mode: update
  issue: 118
  issue_title: Weekly scan reports
targets:
  - domain: example.gov
`);
  assert.deepEqual(c.weeklyReportComment, {
    mode: 'update', issue: 118, issueTitle: 'Weekly scan reports',
  });
  assert.throws(() => loadConfig('weekly_report_comment:\n  mode: nope\ntargets:\n  - domain: example.gov\n'), /weekly_report_comment\.mode/);
  assert.throws(() => loadConfig('weekly_report_comment:\n  issue: 0\ntargets:\n  - domain: example.gov\n'), /positive integer/);
});
