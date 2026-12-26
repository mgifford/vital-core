# Session reflections — 2026-12-26

A handoff and reflection record for the evidence-integrity, reporting and
release work around 2026-12-20 to 2026-12-26. This is project memory, not a
changelog of every commit.

## What shipped

| Change | Outcome |
|---|---|
| #390 / #389 | Weekly reports now separate coverage from accessibility, label scan/comparison weeks and freshness, and use a canonical matched-page comparison for accessibility changes. |
| #391, #393 | Release automation and a stability gate: the daily check only releases after a quiet period (48 h feature/major, 7 days patch) and green tests for the exact `main` commit. |
| #398 / #395 | Missing or malformed axe evidence makes the composite score unavailable instead of becoming zero. Clean share uses the axe-tested population; trajectories only use same-version matched pages. |
| #399 / #397 | Criterion metadata and evaluation exports stop treating automation as conformance. 4.1.3 is WCAG 2.1; 4.1.1 is retained for earlier WCAG versions and omitted in 2.2. OpenACR adherence is not-evaluated; WCAG-EM keeps engine-specific denominators and labels incomplete URL unions as lower bounds. |
| #410 / #394 | One bot-owned, week-keyed weekly report comment replaced the append-every-run behaviour. The report leads with significant changes and coverage, then versions, manual-verification candidates and evidence links. |
| #412 / #408 | A retry can recover a release that was interrupted after its `chore(release)` commit but before the GitHub Release existed. No second bump or commit is created. |

Only `v0.1.0` was the published stable release at the time of this note. The
quiet-period gate is active; a later scheduled check had not produced a new
release. Verify the first real report comment after #410 separately: as of
2026-12-26 16:45 UTC the last report run was still 2026-12-25 18:57 UTC (before
the merge). Do not call that verification complete.

## Evidence lessons that should survive

- **Missing is not zero.** The original score path could turn an Alfa-only
  sample or an absent median into 100/100. The fix is not a nicer zero: the
  value is now unavailable and the UI says so. Use `null`/unavailable/
  not-comparable states all the way to the consumer.
- **Counts need a named population.** Fetched, attempted, successfully
  retrieved HTML, audited and engine-tested pages are different denominators.
  Never use the axe count as an Alfa denominator or an audited count as a
  fetched-page count. A lower bound must say “lower bound”.
- **Comparable change means matched URLs and a compatible engine version.** Rate
  normalisation alone still compares different page populations. The canonical
  `summary.comparison` joins URLs completed in both weeks and refuses to compare
  engine-version changes or missing page detail. The dashboard and comment
  consume that result; they do not reimplement the algorithm.
- **Coverage reductions are not remediation.** The #396 investigation tied the
  abrupt drops for CMS, CDC, Medicaid, NIH and data.medicaid.gov to persisted
  blocking cooldown and explicit “no requests this run” log lines, not to
  accessibility improvement or regression. The additional 403 cause remains
  unknown; do not turn it into an operational diagnosis or bypass it.
- **An automated finding is not conformance.** Absence of an automated failure
  is not support. WCAG-EM outcomes and ACR remarks now use unverified automated
  finding / not evaluated language. The median score is a health snapshot, not
  a conformance grade. AAA coverage is explicitly incomplete when the configured
  table only enumerates A/AA.
- **Keep the evidence source singular.** The report, API, CSV and HTML views
  should use the same computed comparison. The weekly comment was changed to a
  pure renderer over `summary.comparison` and `scanFreshness`, not a second
  trend calculation.

## Release and reporting lessons

- Calendar cadence is not stability. A release on the first of the month can
  land mid-stream. A quiet window plus green tests for the exact commit is a
  proxy, not proof of quality: a busy period simply resets the quiet clock and
  a manual `force` release still requires green tests.
- Release is a multi-step side effect. Pushing the version commit before
  creating the GitHub Release left a state that blocked every subsequent run.
  Recovery is now limited to one visibly matching state (next semver, exact
  release commit, missing release, CHANGELOG entry). Any other mismatch must
  stop. The recovery test simulates `gh release create` failing and a retry; it
  asserts no second version commit.
- Idempotent comments need an owned identity, not just a title. The marker is
  `<!-- vital:weekly-report week=YYYY-Www -->`; only a Bot-authored comment can
  be edited. Human comments, even copied markers, are ignored. Paginated reads,
  duplicate reporting and “never delete history” are part of the contract.
- Add dry-run before writes. `scripts/post-weekly-comment.js --dry-run` and the
  `dry_run_comment` workflow input report the create/update/no-op plan without
  calling a write endpoint.
- Preserve fleet context. `weekly_report_comment` is fleet-level config
  (`update` / append-legacy / off), with optional pinned issue; it must not
  hard-code a US repository or country assumption. An absent block defaults to
  legacy append so downstream deployments do not change silently.
- Closing keywords must match acceptance. #399 legitimately delivered the
  evidence fixes but still deferred explicit fleet/site report-selection
  configuration; its `Closes #397` auto-closed the issue. #397 was reopened for
  that remaining criterion. Review the acceptance list, not only the diff.

## Validation and its limits

- The passing test counts evolved with each branch: #398 907, #399 910,
  combined 915, #410 968, #412 972 (Node 26.15.1; full unit suites).
- Full e2e passed for #398, #399, the combined tree and #410. The combination
  had no merge conflict; the first e2e run collided on the fixed fixture port
  because I ran three copies concurrently — rerun sequentially, not a product
  failure.
- The exact Playwright Chromium build requested locally was unavailable; full
  browser e2e used installed Chromium 161.0.8219.4 via a temporary
  `PLAYWRIGHT_BROWSERS_PATH` alias, and CI passed with the pinned setup. Record
  this as a verification limitation rather than claiming the exact browser
  build.
- OpenACR YAML was validated beyond a YAML parser: Ajv against GSA's schema and
  the official `@openacr/openacr@0.3.8` CLI with the WCAG 2.2 catalog said
  Valid. The official catalog still had 4.1.1 (56 A/AA criteria) while the
  WCAG-2.2-correct export omits it (55) — document the discrepancy rather than
  re-adding an obsolete criterion.
- Unit/e2e passing does not validate the production workflow side effects.
  The first normal report after #410, and a subsequent no-change publication,
  remain to be observed.

## Open work / next sessions

- **#396** — the #390 freshness labels were confirmed in the 2026-W52 comment;
  finish the post-#410 one-comment check when the next report runs. The 403
  cause and the `access.level: ok` vs active cooldown wording remain open.
- **#397** — explicit fleet/site evaluation-report and legal-baseline
  selection, replacing US-domain inference with a documented migration; also
  record the OpenACR catalog discrepancy and add assertions for the new
  `verification_status`/`criteria_scope` fields.
- **#402** — technology-linked accessibility mechanism research; the offline
  technology-cohort core is started, but it needs evidence provenance, report
  surface and independent review before it expands scanning.
- **#131** — versioned design-system profiles should build on
  `component_signatures`, separating declared/detected systems, component
  identification, conformity and accessibility findings.
- **#259** — keep Section 508 as an optional reporting adapter; the FY2026
  evidence crosswalk is posted and no survey answer should be inferred.
- **#144, #130** — later opt-in third-party interaction probes and operational
  retention/restore checks. No destructive retention action without approval.
- **#118** — ongoing weekly tracking issue; #394’s comment consolidation PR is
  #410.

## What I would do differently next time

- Run the exact browser/Node setup first and record the gap immediately; do not
  spend review effort discovering the environment mid-check.
- Treat an issue’s acceptance list as the merge gate. Fix deceptive closing
  keywords before merge, as comments do not override GitHub’s auto-close.
- Avoid emulating a production write path without already having a dry-run and
  an idempotency marker in place. The marker, bot check, pagination and no-op
  comparison should be tested before the workflow is enabled.
- Prefer one small PR per issue, merge it, and start the next branch from the
  updated `main`. Branches were cleaned; avoid stacking dependent work.
- Do not let a green test count imply an effect was observed. The scheduled
  workflow’s first real run is part of the evidence.
