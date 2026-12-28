# Changelog

Notable VITAL Scans releases. New entries are generated from merged pull
requests by `scripts/release.js` when a release is published.

## [0.2.0] - 2026-12-28

## What's Changed

### Features

- Consolidate weekly report comments by reporting week (#394) ([#410](https://github.com/mgifford/vital-core/pull/410)) by @mgifford
- Add offline technology-cohort denominator core for #402 ([#409](https://github.com/mgifford/vital-core/pull/409)) by @mgifford
- Add opt-in EARL 1.0 JSON-LD export with coverage manifest ([#403](https://github.com/mgifford/vital-core/pull/403)) by @mgifford

### Bug fixes

- Recover a release interrupted between version commit and GitHub release (#408) ([#412](https://github.com/mgifford/vital-core/pull/412)) by @mgifford
- Fix EARL independent-review findings: ALFA identity, URL redaction, lineage ([#407](https://github.com/mgifford/vital-core/pull/407)) by @mgifford
- Decode HTML entities once, not twice ([#406](https://github.com/mgifford/vital-core/pull/406)) by @mgifford
- Align EARL summary lineage and record Phase 1 evaluation ([#405](https://github.com/mgifford/vital-core/pull/405)) by @mgifford
- Separate automated criterion evidence from conformance determinations ([#399](https://github.com/mgifford/vital-core/pull/399)) by @mgifford
- Require valid axe evidence and use matched-page score changes ([#398](https://github.com/mgifford/vital-core/pull/398)) by @mgifford

### Documentation

- Document EARL and technology-cohort session reflections ([#414](https://github.com/mgifford/vital-core/pull/414)) by @mgifford
- Document Phase 0 evidence and release reflections ([#413](https://github.com/mgifford/vital-core/pull/413)) by @mgifford

### Dependencies

- Bump the npm_and_yarn group across 1 directory with 2 updates ([#404](https://github.com/mgifford/vital-core/pull/404)) by @app/dependabot
- Bump hono from 4.13.18 to 4.13.28 in the npm_and_yarn group across 1 directory ([#400](https://github.com/mgifford/vital-core/pull/400)) by @app/dependabot
- Bump the npm_and_yarn group across 1 directory with 2 updates ([#392](https://github.com/mgifford/vital-core/pull/392)) by @app/dependabot

### Maintenance

- perf: skip scan jobs for domains in a blocked cooldown ([#411](https://github.com/mgifford/vital-core/pull/411)) by @mgifford
- Gate releases on a quiet main branch and green tests ([#393](https://github.com/mgifford/vital-core/pull/393)) by @mgifford

**Full Changelog**: https://github.com/mgifford/vital-core/compare/v0.1.0...v0.2.0

## [0.1.0] - 2026-12-20

First tagged release.

### Highlights

- Weekly ISO-week scanning of government websites with axe-core and
  Siteimprove Alfa, plus Lighthouse, readability, sustainability, standards,
  security, image, technology, third-party and broken-link checks.
- Accessible, static reports with historical trend pages, CSV/JSON exports
  and a versioned JSON API at `/api/v1/`.
- Evidence-backed findings: occurrence and observation IDs, bounded element
  evidence, the Findings explorer, manual-validation exports, reproduction
  plans and a local live highlight bookmarklet.
- Matched-page accessibility comparisons that keep coverage changes separate
  from accessibility trends.
- Configurable sampling, priority URLs, a stable performance cohort,
  blocked-site detection and circuit breakers, PDF audits and performance
  investigation candidates.
- Config-driven shared-component and consent handling, plus fleet profiles,
  report internationalization and the Spec Kitty agent workflow.

See the [README](README.md) for the full feature and evidence overview.
