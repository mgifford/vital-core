# Optional EARL 1.0 JSON-LD export

Status: Phase 1 implementation for [issue
#401](https://github.com/mgifford/vital-core/issues/401), merged in
#403/#405/#407 and closed as completed on 2026-12-25. This export is opt-in,
additive and does not change scans, reports, the v1 API, trends, history,
retention or finding IDs. It was written to coordinate with
[Open Scans #526](https://github.com/mgifford/open-scans/issues/526) and the
[open-scans EARL implementation PR](https://github.com/mgifford/open-scans/pull/529);
the shared vocabulary and fixture correspondence are documented below.
The first mechanical evaluation record (same-agent, not independent sign-off)
is in [EARL-EXPORT-EVALUATION.md](EARL-EXPORT-EVALUATION.md).

EARL 1.0 is a W3C Working Group Note, not a Recommendation. One assertion
means one engine explicitly reported one outcome for one native rule on one
page. It is **not** a WCAG conformance claim, proof that a rule proves a
success criterion, or permission to infer anything about pages that were not
scanned. Absence of an assertion is never a pass.

## Enable it

The feature is off unless a target opts in. In `config/targets.yml` (global
defaults or one target; see `defaults.earl_export`):

```yaml
earl_export: false                 # default
earl_export: true                  # export the latest week only
earl_export:                       # or pin one week and/or a cap
  enabled: true
  week: "2026-W23"
  max_assertions: 10000
```

Then run the normal aggregate:

```bash
node src/aggregate.js
```

`true` exports the latest retained week for that target, **not all history**.
Use `week` for a pinned historical week. Output is written beside the normal
report artifacts:

| Path (relative to the published report root) | Purpose |
|---|---|
| `reports/<target-key>/<week>/earl.jsonld` | EARL 1.0 JSON-LD graph with the pinned local context embedded |
| `reports/<target-key>/<week>/earl-coverage.json` | Versioned scope, execution, cap and reconciliation manifest |

When a valid export is generated (or already exists beside the report for the
same source lineage), the accessibility report adds a plain HTML download link
with descriptive text. It works with JavaScript disabled. The link is also
shown when an offline CLI export exists and matches the current data; a stale
coverage file for a different page-record snapshot is not linked and is
removed. The normal report succeeds or fails independently of the export. If
an enabled export build fails, the accessibility page shows an **EARL export
failed** notice, no link is shown, and stale files are removed.

### Offline historical export

The same module works without an aggregate report or a rescan:

```bash
npm run earl:export -- --domain www.cms.gov --week 2026-W23
# or
node scripts/export-earl.js --domain www.cms.gov --run-id <run-id> --out /tmp/earl
```

| Flag | Effect |
|---|---|
| `--domain <key-or-domain>` | required; must match a target in `config/targets.yml` |
| `--week <YYYY-Www>` | reporting week; default is the latest stored data week |
| `--run-id <id>` | restrict to page records from one scan run |
| `--max-assertions <n>` | override the count cap (default 10000) |
| `--out <dir>` | output directory; default `docs/reports/<key>/<week>` |
| `--include-carried-forward` | include older records when the requested week is missing |
| `--generated-at <ISO>` | pin the export timestamp for deterministic fixture builds |
| `--config <file>` / `--data-root <dir>` | alternate config or data root (read-only) |
| `--json` | print one machine-readable summary line |

The CLI reads stored `summary.json`, `pages/*.json` (resolving unchanged-page
stubs with the same `resolvePageRecord()` the report uses) and `runs/*.json`.
It never crawls, fetches a page or modifies the data repository.

If the requested week has no stored week directory, the latest earlier week is
selected and marked **carried forward**. Assertions from it are excluded by
default; `--include-carried-forward` (or `includeCarriedForward: true` via the
module) opts in and keeps each original observation date. Historical exports of
an existing week are not treated as carried forward.

## Engine result inventory

Only the two accessibility engines are in this Phase 1 export (`axe` and
`alfa`). Sustainability, standards, security, links, etc. remain outside the
EARL graph; their data is not turned into accessibility outcomes.

| Engine (record) | Version / native rule | Explicit outcomes available | Counts-only / caps | Execution, scope and provenance |
|---|---|---|---|---|
| axe-core (`record.axe`, `src/engines/axe.js`) | `record.axe.version`; rule id = key of `axe.violations`; rule doc URL is `helpUrl`; axe tags are reported separately from WCAG mappings | one **failed** observation per retained `violations[rule].examples[]` node (at most 3 per rule per page), with message = engine rule `help`, CSS selector pointer when the stored element evidence resolves it (unique match = resolved; multiple = ambiguous; no/failed evidence = unresolved/unverified) | `violationCount` is the total failing nodes; the difference from retained examples is `sourceCapOmitted.failed` (for example 3 retained of 10 reported → 3 assertions and 7 omitted). `incompleteCount` is a page total with no rule/target detail, so it becomes `aggregateOnly.cantTell`, never named cantTell assertions. No default pass/inapplicable/untested capture. | One run + week per page record, exact resolved `record.url`, `scannedAt`, `pageId`, `runId`, `consent.state`, and recorded viewport / colour-scheme / forced-colours / reduced-motion / locale / user-agent context. `examples_truncated` is kept. Old records with no element evidence remain `unverified`. |
| Siteimprove Alfa (`record.alfa`, `src/engines/alfa.js`) | `record.alfa.version`; rule id = key of `alfa.failed` (`sia-rN`); `ruleUrl` | one **failed** observation per retained `failed[rule].examples[]` serialized node description (at most 3 per rule per page) | `failedCount` is the total failing nodes; the difference from retained examples is `sourceCapOmitted.failed`. `cantTellCount` is aggregate-only (`aggregateOnly.cantTell`). `passedRules` is a count of **rules**, not nodes, so it is kept separately as `engines.perEngine.alfa.aggregateRuleCounts.passedRules`; it never becomes a passed assertion. | `skipped` + `skippedReason` (for example `page-too-large`) is an explicit engine skip, never clean. ALFA examples are serialized node descriptions, **not** CSS/XPath selectors: they stay `resolution: "unresolved"`, `locatorType: "serialized-node-description"` and never get an `earl:pointer`. `element_evidence` remains explicitly unavailable. |

Optional `record.explicitOutcomes` (or `record.axe.explicitOutcomes` /
`record.alfa.explicitOutcomes`) is the small, documented hook for an adapter
that genuinely returns explicit pass, cantTell, inapplicable or untested
results. Each entry provides `engine`, `ruleId`, `outcome`, and optionally
`message`, `locator`/`locatorType`, `resolution`, `resolvedTargetId`,
`targetCandidates`, context overrides, and `sourceEvidenceRef`. The synthetic
fixture exercises all five outcome values. **No default engine adapter currently
writes these non-failure outcomes**; the exporter does not invent them from
counts or silence, and this change did not re-enable an engine or change test
options.

Per-engine reconciliation (where the native count is known):

```
nativeCounts = assertions + exportCapOmitted + deduplicatedRepeats
             + sourceCapOmitted + aggregateOnly + carriedForwardExcluded
```

The manifest records the actual values and `reconciliation.countsReconcile`.
Counts that only exist as a total are kept in `aggregateOnly`; a missing engine
result, blocked page, timeout, non-HTML page or HTTP error never satisfies the
equation as a pass. Successful zero-result pages are counted separately as
`scope.pages.successfulZeroFindings`; they are not "accessible" and do not
create a clean-result claim.

## Assertion model

The embedded context is pinned at `src/data/earl-context.json` (schema context
version `vital-core-earl-context/1`). It uses the official
`http://www.w3.org/ns/earl#` namespace with IRI values and an explicit project
extension namespace,
`https://mgifford.github.io/vital-core/ns/earl#` (`vital:`). No remote context
is fetched during export or validation.

Every assertion has:

- `@id`: `urn:vital-core:assertion:<sha256>` using the versioned profile
  `vital-core-earl-assertion/v2`, the run ID and the source observation key.
  (v2 keeps unresolved source occurrences distinct from one another; v1 could
  collapse them through a lossy serialized description.)
  It is never derived from the export/publish date and never replaces the
  existing `pattern_id`, `instance_id`, `finding_ref`, occurrence/observation
  IDs or ACCESSIBILITY fingerprints (those are also carried as extension
  metadata).
- `earl:assertedBy`: an identifiable `urn:vital-core:tool:<engine>:<version>`
  node typed `earl:Software, earl:Assertor` with the real engine name and
  `dct:hasVersion`. An unknown version is `unknown` with `versionKnown: false`.
- `earl:subject`: the exact audited `record.url`; context/state (viewport,
  colour scheme, forced colours, reduced motion, locale, consent, user agent)
  is explicit in `vital:*` metadata, so differing states stay distinct.
- `earl:test`: a stable `urn:vital-core:test:<engine>:<native-rule>` node typed
  `earl:TestCriterion, earl:TestCase`; the native rule is primary. Rule labels,
  docs URL, tags and observed engine versions are extension metadata.
- `earl:mode`: `earl:automatic`.
- `earl:result`: an `earl:TestResult` node with an official outcome IRI
  (`earl:failed`, `earl:passed`, `earl:cantTell`, `earl:inapplicable`,
  `earl:untested`), `dct:date` from the original `scannedAt`, the engine
  `earl:info` message when one exists, and `earl:pointer`
  (`ptr:Pointer` + `ptr:CSSSelectorPointer` or `ptr:XPathPointer`) only when a
  real structured locator is available. The source HTML snippet is never
  copied into the graph. URLs pass through the same publication redaction as
  the JSON API (`src/lib/api-redact.js` plus any `api_redact_params`):
  fragments are stripped and sensitive query values become `[REDACTED]`;
  affected assertions carry `vital:urlRedacted: true`.

Extension metadata includes: source type, page ID, run ID, raw page-record
reference (logical, not an absolute path), existing pattern/occurrence/
observation IDs, finding ref and a11y fingerprints, locator dialect and
resolution (resolved/ambiguous/unresolved/unsupported/unverified), target
candidate/ambiguity state, assertion scope (`element` or `page`),
browser/context fields, standards references,
native impact, sampling rate, component, screenshot availability, and the
finding's reported vs confirmed status. All current automated findings report
`vital:findingStatus: "reported"` and `vital:confirmed: false` unless the source
actually supplies a confirmed status. Correlation IDs from the normal report
are added when the aggregate passes its finding output. The HTML snippet flag
only says evidence exists; the HTML itself stays in the source record.

Two engines reporting the same page/target remain two assertions. Two distinct
targets that happen to share selector text stay distinct when their stored
evidence differs. Only exact repeats anchored by a **resolved, unique**
element (same run, engine, rule, outcome, URL, locator, stored HTML/key,
context and component) are deduplicated. A serialized description such as
ALFA's `<p>` is not an element identity, so numerically identical descriptions
stay distinct retained observations keyed by their source occurrence; the
repeat count is reported. A default cap of 10000 assertions
(`max_assertions`, or `--max-assertions`) bounds output; omitted assertions
are counted by engine and outcome and make the export `partial`.

### ACT and WCAG mappings

Mappings are linked separately from the native-rule test and never replace it.

- `vital:actMappings` contains the generated ACT mapping entries (rule ID,
  URL, source `src/data/act-mapping.json`, `mappingGeneratedAt`, engine
  versions). The current table has no per-rule verification date or aligned
  engine version, so each entry says `mappingStatus: "registry-listed"`,
  `mappingVerification: "source-derived-unverified"` and
  `equivalenceAsserted: false`; an unknown alignment is not claimed.
- `vital:wcagMappings` contains the reported criterion metadata separately
  from `earl:test`: axe tags are `reported-by-engine`; Alfa criteria come from
  `src/data/alfa-wcag-rules.json` (`derived-metadata`). They also carry
  `mappingVerification`, level, WCAG version and
  `equivalenceAsserted: false`. A WCAG criterion is never called a tested rule
  or used to manufacture an assertion for another criterion.

## Coverage manifest (`earl-coverage.json`)

Schema version: `vital-core-earl-coverage/1`. The important sections are:

- `source`: target key/domain, week and requested week, summary generated time,
  artifact names, run IDs, page-detail availability, and
  `sourceLineageId` (a deterministic hash of the page-record snapshot,
  including each record's content fingerprint so an edited count or rule
  invalidates a previously linked export). `scope.runScoped` records whether
  the export was explicitly limited by `--run-id`; only those exports are
  validated against the record subset for their recorded `source.runId`. A
  single-run full week is still a full-week export and is invalidated when
  another run adds records.
- `scope`: target/fleet identity, carried-forward state, collection timestamps,
  run IDs, page-state counts, tested pages and engine list, and run errors
  with timeout/other counts. Page states distinguish `blocked`, `nonHtml`,
  `httpError`, `notAudited`/`deferred`, engine skips, timeout/error counts and
  successful zero-finding pages.
- `engines`: per-engine versions, sampling rates, configuration (sampling,
  run-log browser/user agent and viewport), execution status/pages,
  native counts, asserted counts, `sourceCapOmitted`, `exportCapOmitted`,
  `deduplicatedRepeats`, `aggregateOnly`, skipped reasons, and per-engine
  difference reasons. `aggregateRuleCounts.passedRules` is Alfa's rule-level
  count and is never treated as node passes.
- `counts`: assertion totals by engine/outcome and finding status; source
  observation accounting; deduplicated repeats; source-cap and export-cap
  omissions; aggregate-only total; locator resolution counts including
  `unresolvedLocators`; successful zero-result page count.
- `caps`: `maxAssertions`, candidate/exported/omitted counts, truncation,
  per-page/per-rule source cap (3) and `sourceCapped.byRule` rows with
  `pageId`, URL (same publication redaction as the graph), `reported`,
  `retained`, `omitted` and `truncated`.
- `outcomeVocabulary`, `reconciliation`, `limitations` and
  `independentEvaluationChecklist`.
- `status`: `complete` (no known coverage limit), `partial` (any reason is
  listed in `statusReasons` — caps, sampling, skips, errors, blocked/non-HTML
  pages, carried-forward, aggregate-only, etc.) or `unavailable` (page detail
  unavailable; summary counts are described but no assertions are emitted).
  A successful zero-result export is `complete` with zero assertions and
  `scope.pages.successfulZeroFindings > 0`. That field counts pages where every
  engine that actually ran found no failure; engines that were not sampled
  did not run, so it is **not** a page-wide or accessibility claim.
  `status` describes the export/coverage, not conformance.

A summary-only historical export (page detail pruned) generates a coverage
manifest with `pageDetailAvailable: false`, `status: "unavailable"`, and no
assertions; its aggregate totals are recorded as aggregate-only. It cannot
turn a prior observation into a current test. `carriedForward.excluded` is the
default for an older data week shown for a missing reporting week; including
it keeps original `dct:date` values and adds `vital:carriedForward: true` and
`vital:originalWeek`.

## Shared synthetic fixture and Open Scans correspondence

The shared contract is
[`tests/fixtures/earl-export/open-scans-shared-contract.json`](../tests/fixtures/earl-export/open-scans-shared-contract.json).
It lists the common outcome IRIs, required provenance and the concrete cases
(explicit failure/pass/cantTell/inapplicable/untested, counts-only, retained
3-of-10). The Vital Core fixture is
[`tests/fixtures/earl-export/synthetic-run.json`](../tests/fixtures/earl-export/synthetic-run.json)
and its generated, clearly labelled synthetic output is in
[`docs-internal/examples/earl-export/`](examples/earl-export/README.md).

Same conventions as Open Scans #526 / PR #529:

- the official `http://www.w3.org/ns/earl#` vocabulary with local pinned
  context and IRI-valued outcomes;
- deterministic assertion IDs scoped to run + underlying observation;
- engine-specific `earl:assertedBy` with real tool/version;
- exact URL subject, native-rule test, `earl:automatic` mode;
- a project extension namespace for provenance; no remote context fetch;
- ACT/WCAG mappings are separate, qualified metadata, never equivalence
  assertions;
- counts-only aggregate counts create zero named pass assertions; cap omits
  are counted; explicit outcomes are distinct; absent evidence is not a pass;
- carried-forward assertions keep their original observation date and are
  excluded by default.

Material differences to keep in mind when comparing the two projects'
artifacts:

- Vital Core exports a weekly retained page-record set that can contain more
  than one run; Open Scans exports one scan-issue artifact. Vital Core scopes
  by week plus optional `runId`.
- Vital Core's default adapters store per-target failure examples only. The
  exporter and synthetic fixture support all five outcomes through the
  documented `record.explicitOutcomes` hook, but there is no default non-failure
  outcome capture yet (Open Scans has in-memory symbol-keyed capture).
- Vital Core ALFA targets are serialized node descriptions and therefore stay
  unresolved without a pointer.
- Vital Core has no `earl-evidence.json` sidecar; its coverage manifest is the
  companion. Its assertion cap default is 10000 and its source example cap is
  three per rule per page.
- Vital Core's ACT registry has no per-rule verification date/version
  alignment, so mappings are explicitly source-derived and unverified rather
  than assigned a verification this repository cannot prove.
- Open Scans' ACT fixture reporting profile for controlled test cases is not
  used here. These are general website observations, not ACT implementation
  reports.

## Independent evaluation checklist

1. Decode `earl.jsonld` with an independent JSON-LD consumer using the
   embedded local context and a document loader that refuses remote fetches.
   Do not use an ALFA-specific decoder as the only validator.
2. Check every `earl:Assertion` has `earl:assertedBy`, `earl:subject`,
   `earl:test`, `earl:mode` and `earl:result`; check the result outcome is one
   of the five official EARL outcome IRIs.
3. Reconcile every assertion's `vital:rawEvidenceRef` / source key with the
   stored page record (or synthetic fixture). Check `earl-coverage.json` caps,
   `sourceCapOmitted`, `aggregateOnly`, `unresolvedLocators` and the
   per-engine equation.
4. Compare report/API JSON, IDs and counts with the export disabled: they must
   be unchanged. With it enabled, check the HTML download links and coverage
   without JavaScript.
5. Review ACT/WCAG mappings: they are separate, qualified metadata, not
   equivalence assertions.
6. Confirm blocked, skipped, timeout, non-HTML, HTTP-error, zero-result,
   source-capped, historical and carried-forward cases stay distinct and never
   become clean passes.
7. Ask for an independent evaluation of the generated exchange artifacts
   before merging or enabling this on weekly reports. Do not run a production
   scan as part of that evaluation.

The tests use the pinned independent `jsonld` dev dependency
(`jsonld.expand` with a throwing document loader) and cover all of the above.
Commands:

```bash
node --test tests/unit/earl-export.test.js tests/unit/earl-export-source.test.js \
  tests/unit/config.test.js tests/unit/report-html.test.js
node scripts/render-earl-fixture.js --check
npm run test:unit
npm run i18n:check
```

## Known gaps / next evaluation

- No node-level pass, cantTell, inapplicable or untested outcome is created
  from a count or silence. Current default axe/Alfa capture only provides
  explicit failure examples.
- Alfa serialized targets remain unresolved; no XPath or CSS pointer is
  invented. The page record does not store a DOM snapshot hash, so
  `resolvedTargetId` is scoped to the stored selector match count and run and
  is not a cross-document target identity.
- Source caps mean an export is usually `partial`: axe/Alfa retain at most
  three examples per rule per page, so the manifest records reported/retained/
  omitted totals. Larger sites can also hit the 10000-assertion cap.
- `scope.testedPages` and the coverage manifest grow with the number of stored
  pages; they contain no DOM, headers, cookies or HTML snippets. The graph is
  capped by `max_assertions`.
- The ACT mapping table is generated from upstream implementation reports but
  carries no per-rule verification/version alignment. The export labels it
  honestly rather than presenting it as a verified equivalence.
- This is not a lossless interchange claim. The first independent evaluation
  should check the exported graph against source records and this manifest.
- No production scan, schedule or default report was changed by this work.
