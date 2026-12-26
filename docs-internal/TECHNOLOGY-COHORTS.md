# Technology-cohort analysis: offline denominator core

Status: first implementation slice for [issue
#402](https://github.com/mgifford/vital-core/issues/402), merged in #409. This
is a pure, offline module that reads already-stored page records. It does not
scan, fetch a URL, change the report/API, add a work queue or claim that a
technology causes an accessibility finding. The capture/schema and report
slices are still outstanding.

## What it answers

For one native engine rule, compare:

- **with tech** — pages or distinct sites where a technology was detected on
  at least one eligible page in the observed scope;
- **without tech** — comparable pages or sites with technology evidence
  collected and no match for that technology in the observed scope.

The measure is explicitly **“reported finding on comparable scanned
pages/sites; applicability not established”**. Per-rule applicability is not
stored, so this is not a failure rate among pages where the rule applies and
is not a WCAG conformance statement. A technology detection is page-level
context, not ownership or causal evidence.

## API

```js
import {
  buildTechnologyCohortDataset,
  compareTechnologyCohort,
} from './src/lib/technology-cohorts.js';

const dataset = buildTechnologyCohortDataset({
  sites: [{ key: 'example.gov', origin: 'https://example.gov', records: pageRecords }],
  reportingWeek: '2026-W23',
  generatedAt: null,                 // caller supplies a timestamp when needed
});

const result = compareTechnologyCohort(dataset, {
  technology: 'Drupal',              // any version
  // or: technology: { name: 'Drupal', version: '11' }
  // or: technology: { name: 'Drupal', version: null } // version-unknown only
  finding: 'alfa:sia-r73',           // or { engine: 'alfa', rule: 'sia-r73' }
  minSites: 5,
  minPages: 5,
});
```

`result.strata` is an array. Each stratum is one `(week, engine version,
render context)` group; known values from different strata are never silently
combined, and missing metadata remains its own `null` stratum. Each stratum
has separate `siteLevel` and `pageLevel` measures, the exclusion ledger and
its `status`. Its `timeframe` records the week and the minimum/maximum
`scannedAt` dates actually included in that stratum. The dataset's
`scope.scannedAt` records the same bounds for all included pages.

No clock is read: `generatedAt` is whatever the caller supplies (or null).
`buildCohortPageObservation(record, { siteKey, siteOrigin })` is exported for
callers that already have a per-page record; `siteKey` is required.
`cohortContextKey(record)` is the stable render-context key.

### Dataset shape (`vital-core-technology-cohort-dataset/1`)

`buildTechnologyCohortDataset({ sites, reportingWeek, generatedAt })` takes
groups of stored page records. Site keys are normalized to lowercase; a record
URL is only a fallback if no key/domain is supplied. The dataset contains:

- `pages[]` — one normalized observation per stored page record:
  - `siteKey`, `pageId`, `url`, `week`, `runId`, `scannedAt`, `status`,
    `pageState`, `contextKey`;
  - `technologies: { state: 'collected' | 'unknown', items: [{ name, version,
    category, confidence }] }`. A missing `record.tech` is `unknown`; an empty
    detection array is collected evidence of **no detection**, not unknown;
  - `engines.axe` and `engines.alfa`, each with `status`
    (`executed` | `skipped` | `not-run` | `not-applicable` | `counts-only`),
    engine `version`, `findings` (native rule ids), `cappedFindings` and where
    relevant a skip reason.
- `coverage` — input and included page counts, `excludedPages`
  (`carriedForward`, `weekMismatch`, `missingWeek`, `unchangedStub`,
  `duplicatePage`), page states, technology states (`collected`, `unknown`,
  `noDetections`), engine states and `pagesWithCappedRuleEvidence`.
- `scope` — `siteKeys` (sites with at least one included page),
  `inputSiteKeys` (all supplied sites, even if their records were excluded),
  weeks, page count and sites with pages.
- `limitations[]` — the language the views must carry.

`reportingWeek`, when supplied, keeps only records from that week. A record
from an earlier week is counted as `carriedForward`; a later or otherwise
mismatched week is `weekMismatch`; a record without a week is `missingWeek`.
These are excluded, never counted as a comparison negative.

Two raw input shapes are also excluded and disclosed: a raw unchanged-page
stub (`unchanged: true`) has no own technology/engine detail and is counted
as `unchangedStub`; a repeated record for the same `(siteKey, pageId, week,
render context, engine versions)` is collapsed to the latest `scannedAt` and
the other is counted as `duplicatePage`, so it cannot double the page
denominator. Records that differ by render context or engine version are not
collapsed because they belong to different strata. A page has one vote at
page level and its site has one vote at site level.

Pass raw page files to this slice. `resolvePageRecord()` intentionally
replaces an unchanged stub's `week`/`scannedAt` with the current run's
metadata; its output no longer carries the original observation week. Do not
pre-resolve stubs into a current-week cohort without carrying that provenance
yourself (or excluding them first).

### Engine statuses and exclusions

Only `executed` engine results with a detailed rule map participate in a
denominator. `skipped` (for example Alfa `page-too-large`), `not-run`,
`not-applicable` (blocked/non-HTML/HTTP-error page), and `counts-only` (legacy
counts without a rule map) are excluded and counted separately. A page with no
finding but an untested/missing rule is therefore not a negative; it is
excluded. Capped examples do not erase a rule that was explicitly reported —
the page remains eligible and the capped-evidence count is disclosed.

Each stratum's `exclusions` has mutually exclusive counts: an excluded page is
assigned to the first matching reason. These are a partition of omissions,
not independent flags:

`engineSkipped`, `engineNotRun`, `engineNotApplicable`, `engineCountsOnly`,
`otherWeek`, `otherContext`, `otherVersion`, `technologyUnknown`,
`technologyOtherVersion`.

`eligiblePages` plus the sum of those exclusions equals the dataset's page
count for the stratum. Unknown technology is excluded from *both* the with-tech
and without-tech denominators. When an exact-version or unknown-version
technology is requested, a page with the same technology name at a different
version is excluded as `technologyOtherVersion`; it is not a without-tech
comparator.

### Denominators and metrics

For each stratum:

- **Page level** — each eligible page is one unit. `withTech.denominator` is
  the count of eligible pages with the technology; `withoutTech.denominator`
  is comparable eligible pages without it. The numerator is the count whose
  detailed engine result contains the native rule.
- **Site level** — each distinct `siteKey` is one unit. A site is with-tech if
  any eligible page on it has the technology. The site numerator is 1 if any
  eligible page on the site reports the rule, regardless of which page that
  was. This is a site-level co-occurrence measure, not a claim that the
  technology is on the failing page — use the page-level measure for that.
  One site with 200 pages count once at site level and can still differ from
  the page-level denominator; both are shown separately.

Both cells report `{ numerator, denominator, prevalence }`. Prevalence is a
proportion rounded to 4 decimal places (`null` when denominator is 0). The
comparison reports `ratio` (with prevalence ÷ without prevalence, rounded),
`difference` (prevalence difference), `differencePercentagePoints`, and a
`ratioNote` when a ratio is not defined (for example a zero comparator
prevalence). No confidence interval is computed in this slice; `interval` is
`null` and `intervalNote` says so. There is no claim of infinite certainty or
statistical significance.

A stratum has `status`:

| status | meaning |
|---|---|
| `comparable` | both site and page denominators clear `minSites` / `minPages` |
| `sparse` | both sides exist but a denominator is below the thresholds; metrics stay descriptive |
| `no-comparator` | no eligible comparable page was observed without the technology |
| `no-technology-detected` | pages/evidence exist but the technology was never detected |
| `all-unknown` | engine ran, but no comparable page has collected technology evidence |
| `no-comparable-pages` | no eligible engine result exists for this step |

When several strata exist, the top-level `status` is `multiple-strata`; read
each stratum's status. Defaults are `minSites = 5` and `minPages = 5`, matching
the existing association guard. A result is never silently “ranked” when it
has no comparator, is sparse or is all-guesswork.

## Exact synthetic acceptance fixture

[`tests/fixtures/technology-cohorts/synthetic-fleet.mjs`](../tests/fixtures/technology-cohorts/synthetic-fleet.mjs)
is synthetic (all `.test` domains, invented outcomes) and is not evidence
about any site.

With `reportingWeek = 2026-W02`, the fixture has **38 input records**, of which
**37 are included** and one 2026-W01 record is `carriedForward`. For
`technology: 'Drupal'`, `finding: 'alfa:sia-r73'`:

- **10 Drupal sites / 10 pages** have the rule in scope: **9 report** it.
- **20 comparable non-Drupal sites / 20 pages**: **2 report** it.
- Excluded and disclosed: 3 Drupal Alfa-skipped pages, 2 unknown-stack pages,
  1 legacy Alfa counts-only page, 1 missing Alfa result, and 1 carried-forward
  page. None enters either denominator.
- The site-level and page-level result is `9/10 = 0.9` versus
  `2/20 = 0.1`, `ratio = 9`, `difference = 0.8` (`80` percentage points).
- One retained failure has capped examples; it is still counted as a reported
  finding and `pagesWithCappedRuleEvidence` is 1.

Tests cover that exact case, all-unknown evidence, no comparator and sparse
cohorts, separate site/page weighting, context and engine-version strata,
multiple engine observations, exact/unknown/any technology versions, zero
prevalence comparators, legacy blocked records that still retain audits, raw
unchanged stubs, duplicate page records, strict status handling and malformed
selectors. The fixture is intentionally small; it is an acceptance case, not
a benchmark or a claim that Drupal causes `sia-r73`.

Run:

```bash
node --test tests/unit/technology-cohorts.test.js
```

## Not in this slice / next work

- No scan-side technology observation capture yet: no Wappalyzer matched-signal
  IDs, direct-vs-implied flag, signature corpus revision or detection
  execution status. The next slice should align with Open Scans #527's
  `a11y-technology-observation/1` naming rather than invent a second schema.
- No component signatures/source hypotheses or candidate queue yet. The
  existing shared-component evidence must be reused, not replaced.
- No HTML/JSON/CSV report, API or aggregate wiring, and no default scan/report
  change. The module is deliberately offline and not yet called by the report.
- No cluster-robust interval, multiplicity correction or causal inference.
  This slice exposes exact counts and transparent exclusions only.
- An independent evaluation of attribution accuracy and denominator integrity
  is required before fleet claims or production activation (as the issue
  says).
