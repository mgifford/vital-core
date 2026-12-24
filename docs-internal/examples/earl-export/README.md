# Synthetic EARL 1.0 JSON-LD example

**This is a synthetic fixture, not an accessibility evaluation.** Every URL
uses `example.invalid`; no real site, page, user or test result is represented.
It exists to exercise the opt-in export for issue
[#401](https://github.com/mgifford/vital-core/issues/401) and the shared
outcome vocabulary in Open Scans
[#526](https://github.com/mgifford/open-scans/issues/526).

Files are generated from
[`tests/fixtures/earl-export/synthetic-run.json`](../../../tests/fixtures/earl-export/synthetic-run.json)
by:

```bash
node scripts/render-earl-fixture.js
node scripts/render-earl-fixture.js --check   # fails if the checked-in example is stale
```

| File | Purpose |
|---|---|
| `earl.jsonld` | EARL 1.0 JSON-LD graph with the pinned local context embedded |
| `earl-coverage.json` | Scope, execution, cap/source-cap omissions, aggregate-only counts and reconciliation |

The fixture covers explicit failed, passed, cantTell, inapplicable and
untested outcomes; a 3-of-10 retained example cap; a counts-only rule with no
examples; an ALFA serialized-node target that remains unresolved; the same
page reported by two engines; light and dark contexts; a skipped large page;
blocked, non-HTML and HTTP-error pages; a successful zero-result page; and two
run errors (one timeout). None of these outcomes should be reused as evidence.

The graph is validated in unit tests with the independent `jsonld` package and
a document loader that refuses remote context fetches. See
[`docs-internal/EARL-EXPORT.md`](../../EARL-EXPORT.md) for the
engine inventory, scope limits and independent evaluation checklist.
