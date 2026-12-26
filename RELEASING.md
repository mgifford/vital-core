# Releasing VITAL Scans

VITAL Scans uses **Semantic Versioning** and publishes stable releases as
GitHub Releases with `vX.Y.Z` tags. Every release has a generated entry in
[CHANGELOG.md](CHANGELOG.md) and a matching set of release notes.

## Settling release gate

A calendar date is only a prompt to check whether a release is warranted.
[`.github/workflows/release.yml`](.github/workflows/release.yml) checks daily at
11:23 UTC and releases only when `main` has settled:

- there are commits since the latest stable release;
- the latest commit to `main` is at least **48 hours** old for a minor/major
  feature release, or **168 hours** (7 days) old for a patch release; and
- the `tests` workflow for that exact `main` commit completed successfully.

If development continues, the quiet-hours clock resets, so a busy start or end
of a month does not force a mid-stream tag. When work pauses, the next daily
check considers the accumulated changes as one release. If nothing has changed
since the previous release, the workflow exits without releasing.

Once the gate passes, the workflow collects the merged pull requests since the
last release, resolves the semantic-version bump, updates `package.json`,
`package-lock.json` and `CHANGELOG.md`, pushes a
`chore(release): vX.Y.Z` commit to `main`, and publishes the GitHub Release for
that commit.

The gate is a stability proxy, not a claim that a release is defect-free. The
test workflow is the regression check; manual accessibility review is still a
separate activity.

## Shipping without waiting for the quiet period

Run **Actions → release → Run workflow** and choose `bump: auto`, `minor`,
`patch` or `major`. Set `dry_run` to preview the release notes and version
without changing files or publishing. Set `force` when a deliberate release is
wanted after the tests for this commit pass but before the quiet period: it
skips only the quiet wait, never the test requirement.

The same plan can be previewed locally with a token that can read the
repository's releases and pull requests:

```bash
GH_TOKEN=... GITHUB_REPOSITORY=mgifford/vital-core \
  node scripts/release.js --bump auto --dry-run
```

## How the bump is chosen

With the default `auto` bump:

- **major** — a pull request has a `major` label, comes from a `breaking/…`
  branch, uses a conventional `type!:` title, or contains `BREAKING CHANGE` in
  its body;
- **minor** — a feature pull request uses a `feat/…` or `feature/…` branch, has
  an `enhancement` label, or has a conventional `feat:` title;
- **patch** — everything else (fixes, documentation, dependencies,
  maintenance).

The `enhancement`, `bug`, `documentation`, `dependencies`, and `maintenance`
labels are also used to group the generated notes. Branch names still work
when nobody has applied a label. `feat/…` feature branches are therefore the
simplest way to make sure the next release is a minor release.

The first tagged release, `v0.1.0`, was seeded on 2026-12-20. The release
script normally refuses to run if `package.json` does not match the latest
stable release. One interrupted state is recoverable automatically: when
`package.json` is exactly the next patch/minor/major version, the matching
`chore(release): vX.Y.Z` commit is on `main`, no GitHub Release exists for that
tag, and the committed `CHANGELOG.md` has that version's entry. Retrying the
same release workflow creates the missing Release from that commit using the
CHANGELOG text; it does not bump or commit again. Any other mismatch still
stops for investigation, and a draft or existing Release is not overwritten.
