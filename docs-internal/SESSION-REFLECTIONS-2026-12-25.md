# Session reflections — 2026-12-25/26

Project memory from the EARL export and technology-cohort work. This is a
reflection and handoff record, not a changelog of every commit.

## What landed

- **#401, optional EARL 1.0 JSON-LD export** — implemented in #403, refined in
  #405, and corrected after review in #407. The export is opt-in, stays off by
  default, and no target enables it. The issue was closed as completed by the
  maintainer on 2026-12-25.
- **#402, technology-linked cohort analysis** — the first pure, offline
  denominator slice landed in #409. Issue #402 remains open: capture/signal
  provenance, source hypotheses, report output and independent evaluation are
  later work.
- Local `main` was fast-forwarded and merged topic branches were removed. At
  that point there were no open PRs from this work.

The durable definitions are in [EARL-EXPORT.md](EARL-EXPORT.md),
[EARL-EXPORT-EVALUATION.md](EARL-EXPORT-EVALUATION.md) and
[TECHNOLOGY-COHORTS.md](TECHNOLOGY-COHORTS.md).

## What worked

- **Write the evidence boundary before the presentation.** The EARL export
  records what one engine explicitly reported, a coverage manifest, and
  limitations. It does not infer pass, applicability or conformance from
  absence. That framing made the later bug fixes and the closure discussion
  much clearer.
- **Put the rule in an exact fixture.** The #402 fixture makes the arithmetic
  inspectable: 10 Drupal sites with the rule assessed, 9 reported it; 20
  comparable sites without Drupal, 2 reported it. It also lists every excluded
  case and its reason. A test can now fail for a specific semantic reason, not
  just because a function changed shape.
- **Separate the questions.** Site-level and page-level prevalence are both
  reported; a site with many pages has one site vote. Unknown or unrun data is
  excluded from both denominators. Zero comparator prevalence is a defined
  state with no ratio, not an invitation to print infinity or “certainty”.
- **Small independent PRs after a design decision.** The original exporter,
  evaluation/timestamp correction, review fixes and cohort slice each had a
  single reason to exist. That made review and rollback tractable.
- **Write the awkward distinctions down.** “Reported finding on comparable
  scanned pages/sites; applicability not established” is longer than “failure
  rate”, but it is the claim the data can support. “No detection” and
  “unknown technology evidence” are different states and stay different.

## What the independent reviews changed

A green local suite did not catch the important defects; a fresh-context agent
review did. This was an independent agent review, not an external human
sign-off.

- **#401:** three identical serialized ALFA descriptions were being treated as
  repeat identities, collapsing distinct retained observations. Source
  occurrence now participates in identity unless a resolved unique element
  supports deduplication; the assertion profile moved to v2. A URL-redaction
  gap in `caps.sourceCapped.byRule[].url` was also found, and source lineage
  now includes record content.
- **#402:** the first review found that a blocked legacy page retaining an old
  audit could still enter a denominator. Page state must be checked *before*
  trusting an engine result (`not-applicable`, not an executed zero).
- **#402:** an `unchanged` page stub is not an engine run. Worse, the usual
  `resolvePageRecord()` path re-attributes the old content to the current week
  and loses the stub provenance. The slice now excludes raw unchanged stubs and
  says plainly that callers must pass raw page records (or carry provenance
  themselves) instead of pre-resolving stubs into a current-week cohort.
- Follow-up review points tightened duplicate-page collapse (context and engine
  versions are part of identity), kept other technology versions out of a
  version-specific without-tech comparator, validated thresholds and numeric
  versions, and made the exclusion ledger a mutual-exclusion partition rather
  than pretending the counts were independent.

## What I would do differently

- **Test the dirty legacy record, not only the clean fixture.** The blocked-page
  and unchanged-stub cases were exactly the real stored-data shapes that a
  clean fixture misses. Before saying “eligible”, ask what an old or partial
  record for this field looked like.
- **Ask where provenance is lost before wiring a consumer.** `resolvePageRecord`
  is correct for consumers that want current report attribution; it is not a
  lossless source for an analysis that must keep observation week/date
  separate. Carry the original observation metadata explicitly in the later
  capture/integration slice.
- **Do not let a module's name imply more coverage than it has.** #409 is a
  denominator core only. The missing Wappalyzer signal IDs, direct/implied
  distinction, signature-corpus revision and report surface are not present
  and must not be implied by calling this “technology analysis” finished.
- **Keep legacy and new eligibility rules visibly separate.** The existing
  `tech-findings` association path still has its own compatibility surface,
  including truthy skipped-Alfa checks and fallback denominators. This slice
  intentionally did not silently rewrite those legacy outputs; a separately
  tested correction is still needed.
- **Do not use “independent” loosely.** The review was a fresh-context agent,
  not a human reviewer. The docs say so. The maintainer's closure decision for
  #401 is distinct from an external human sign-off.

## Guardrails for the next slice

- Start with offline, additive capture; do not start schedules or production
  crawls for #402.
- Align signal provenance with Open Scans #527's
  `a11y-technology-observation/1` vocabulary rather than inventing another.
- Keep page/state/run/engine-version/context identity explicit. Never pool
  different versions, contexts or weeks silently; missing metadata is its own
  null stratum.
- A technology detection is context, not ownership or cause. A finding is a
  reported finding, not a pass/fail verdict about applicability or conformance.
- If output or a queue is added later, it needs both site and page denominators,
  numerator/denominator links to evidence, exclusion counts and dates.
- Re-run the independent evaluation before any fleet claim or production
  activation.
