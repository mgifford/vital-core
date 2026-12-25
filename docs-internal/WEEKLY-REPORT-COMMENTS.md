# Weekly report comments

Issue #394 replaces the append-only weekly issue comments (issue #118 had 328
comments on 2026-12-20) with one bot-owned comment per reporting week.

## Identity and update rule

`src/lib/weekly-comment.js` starts every report with:

```html
<!-- vital:weekly-report week=2026-W51 -->
```

`scripts/post-weekly-comment.js` paginates all comments on the configured
tracking issue and sends the report body to `planReportComment()` in
`src/lib/report-comment.js`. Only a comment whose author is a GitHub bot and
whose body contains that exact week marker is eligible. A human comment is
never edited, even if it copies the marker. The oldest matching bot comment is
canonical: identical content is a no-op, changed content is a PATCH, and no
match creates one comment. Duplicate bot markers (for example from a race
outside Actions) are reported and left untouched; the oldest is still updated.
Comments are never deleted.

The report workflow already has a repository-wide `report` concurrency group
with `cancel-in-progress: false`, so two normal report runs cannot race on
comment creation. `paginate()` requests every comment page (`per_page=100`)
instead of checking only the first 100 comments.

## Configuration

The fleet-level block in `config/targets.yml` is:

```yaml
weekly_report_comment:
  mode: update        # update | append | off
  issue: 118          # optional; otherwise find/create by issue_title
  issue_title: Weekly scan reports
```

`update` is the consolidated behavior. `append` preserves the old
create-a-comment-every-run behavior; an absent block defaults to `append` so
existing fleets are not silently changed. `off` makes no API request. With no
`issue`, the script finds an open non-PR issue with `issue_title` (across all
pages) and creates one if missing. No repository or country is hard-coded.

## What the report contains

The comment leads with **Significant changes** derived only from the canonical
`summary.comparison` created by `src/lib/week-comparison.js`:

- new/worsening and improved rule changes on comparable matched pages;
- coverage reductions (attempted/audited);
- engine-version changes and engine dropouts;
- carried-forward, blocked and partial coverage states.

Next come a compact **Coverage** table (site, actual scan week, comparison
week, tested pages, matched pages, status), **Engine versions**,
**Recommended manual verification** (top new/worsening rule matches with a
stored example URL; labelled unverified) and **Detailed evidence** links to the
HTML report, findings JSON, snapshot JSON and trends CSV. Anything missing is
rendered as unavailable/not comparable, not zero. The detailed per-site tables
remain in the linked HTML reports rather than being repeated in every comment.

## Dry run and verification

The workflow's manual `dry_run_comment` input, or
`node scripts/post-weekly-comment.js --dry-run`, reads the tracking issue and
its comments and reports whether it would create, update or no-op. It writes
nothing.

`tests/unit/report-comment.test.js` covers marker parsing, human-vs-bot
authorization, update/no-op/create decisions, duplicate handling, pagination,
chunked comment lists and configuration validation. `weekly-comment.test.js`
covers structure, matched-page evidence, coverage changes, dropouts, stale
weeks and unavailable comparisons.
