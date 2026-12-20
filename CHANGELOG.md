# Changelog

Notable VITAL Scans releases. New entries are generated from merged pull
requests by `scripts/release.js` when a release is published.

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
