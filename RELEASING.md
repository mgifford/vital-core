# Releasing VITAL Scans

VITAL Scans uses **Semantic Versioning** and publishes stable releases as
GitHub Releases with `vX.Y.Z` tags. Every release has a generated entry in
[CHANGELOG.md](CHANGELOG.md) and a matching set of release notes.

## Automatic monthly release

[`.github/workflows/release.yml`](.github/workflows/release.yml) runs at 15:23
UTC on the first day of each month. If `main` has commits since the latest
stable release, it:

1. Collects the merged pull requests since that release.
2. Resolves the semantic-version bump from the changed pull requests.
3. Updates `package.json`, `package-lock.json` and `CHANGELOG.md`.
4. Pushes a `chore(release): vX.Y.Z` commit to `main` and publishes the GitHub
   Release for that commit.

If there have been no changes since the previous release, the workflow exits
without creating a release.

## Shipping a feature without waiting

Run **Actions → release → Run workflow** and choose `bump: auto`, `minor`,
`patch` or `major`. Set `dry_run` to true to preview the release notes and
version without changing files or publishing.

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
simplest way to make sure the next monthly release is a minor release.

The first tagged release, `v0.1.0`, was seeded on 2026-12-20. The release
script refuses to run if `package.json` does not match the latest stable
release, so a half-applied release needs investigation before retrying.
