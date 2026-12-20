#!/usr/bin/env node
// Cuts a stable GitHub release from merged pull requests since the last one.
// Scheduled monthly by release.yml, and runnable on demand:
//
//   node scripts/release.js --bump auto
//   node scripts/release.js --bump minor --dry-run
//
// Needs the gh CLI with a token that can read pull requests and write
// releases, plus git credentials that can push the version commit to main.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildReleaseNotes, nextVersion, resolveBump, updateChangelog } from '../src/lib/release-plan.js';

const args = process.argv.slice(2);

function argValue(flag) {
  const index = args.indexOf(flag);
  if (index === -1) return null;
  return args[index + 1] ?? null;
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    encoding: 'utf8',
    maxBuffer: 1 << 30,
    ...options,
  });
  if (result.status !== 0) {
    const details = (result.stderr || result.stdout || String(result.error ?? '')).trim();
    throw new Error(`${command} ${commandArgs.join(' ')} failed: ${details}`);
  }
  return (result.stdout ?? '').trim();
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function git(argsList) {
  return run('git', argsList);
}

function latestStableRelease(repo) {
  const releases = JSON.parse(run('gh', ['api', `repos/${repo}/releases?per_page=100`]));
  return releases
    .filter((release) => !release.draft && !release.prerelease && /^v\d+\.\d+\.\d+$/.test(release.tag_name))
    .sort((a, b) => Date.parse(b.published_at ?? b.created_at) - Date.parse(a.published_at ?? a.created_at))[0] ?? null;
}

function mergedPullRequests(repo, sinceIso) {
  const sinceDate = sinceIso.slice(0, 10);
  const raw = run('gh', [
    'pr', 'list',
    '--repo', repo,
    '--state', 'merged',
    '--base', 'main',
    '--search', `merged:>=${sinceDate}`,
    '--limit', '500',
    '--json', 'number,title,url,author,labels,headRefName,mergedAt,body',
  ]);
  return JSON.parse(raw).filter((pullRequest) => Date.parse(pullRequest.mergedAt) > Date.parse(sinceIso));
}

function commitsSince(tag) {
  try {
    return Number(git(['rev-list', '--count', `${tag}..HEAD`]));
  } catch {
    git(['fetch', '--tags', '--force']);
    return Number(git(['rev-list', '--count', `${tag}..HEAD`]));
  }
}

function main() {
  const dryRun = args.includes('--dry-run') || process.env.RELEASE_DRY_RUN === 'true';
  const requested = argValue('--bump') ?? process.env.RELEASE_BUMP ?? 'auto';
  const repo = process.env.GITHUB_REPOSITORY
    ?? run('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']);
  const branch = process.env.RELEASE_BRANCH ?? 'main';

  const latest = latestStableRelease(repo);
  if (!latest) {
    throw new Error('No stable vX.Y.Z GitHub Release exists yet; publish the initial release before using this workflow.');
  }
  const currentVersion = latest.tag_name.replace(/^v/, '');
  const packageJson = readJson('package.json');
  if (packageJson.version !== currentVersion) {
    throw new Error(`package.json (${packageJson.version}) does not match the latest stable release (${latest.tag_name}). Resolve that before releasing.`);
  }

  const since = latest.published_at ?? latest.created_at;
  const pullRequests = mergedPullRequests(repo, since);
  const pendingCommits = commitsSince(latest.tag_name);
  const bump = requested === 'auto'
    ? (resolveBump(pullRequests, requested) ?? (pendingCommits > 0 ? 'patch' : null))
    : requested;

  if (!bump) {
    console.log(`No changes since ${latest.tag_name}; nothing to release.`);
    return;
  }
  if (pendingCommits === 0 && pullRequests.length === 0) {
    console.log(`No commits or merged pull requests since ${latest.tag_name}; nothing to release.`);
    return;
  }

  const version = nextVersion(currentVersion, bump);
  const tag = `v${version}`;
  const notes = buildReleaseNotes({
    pullRequests,
    repository: repo,
    previousTag: latest.tag_name,
    tag,
  });

  console.log(`Release plan: ${latest.tag_name} → ${tag} (${bump}); ${pullRequests.length} merged PR(s), ${pendingCommits} commit(s) since ${latest.tag_name}.`);
  console.log(notes);
  if (dryRun) {
    console.log('Dry run: no files changed, no commit, no release created.');
    return;
  }

  packageJson.version = version;
  writeJson('package.json', packageJson);
  const lockPath = 'package-lock.json';
  if (fs.existsSync(lockPath)) {
    const lock = readJson(lockPath);
    lock.version = version;
    if (lock.packages?.['']) lock.packages[''].version = version;
    writeJson(lockPath, lock);
  }
  const changelog = fs.existsSync('CHANGELOG.md') ? fs.readFileSync('CHANGELOG.md', 'utf8') : '';
  fs.writeFileSync('CHANGELOG.md', updateChangelog(changelog, {
    version,
    date: new Date().toISOString().slice(0, 10),
    notes,
  }));

  git(['config', 'user.name', 'github-actions[bot]']);
  git(['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com']);
  git(['add', 'package.json', 'package-lock.json', 'CHANGELOG.md']);
  git(['commit', '-m', `chore(release): ${tag}`]);
  const commit = git(['rev-parse', 'HEAD']);
  git(['push', 'origin', `HEAD:${branch}`]);

  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vital-release-'));
  const notesFile = path.join(notesDir, `${tag}.md`);
  fs.writeFileSync(notesFile, `${notes}\n`);
  try {
    const url = run('gh', [
      'release', 'create', tag,
      '--repo', repo,
      '--target', commit,
      '--title', tag,
      '--notes-file', notesFile,
      '--latest',
    ]);
    console.log(`Created release ${tag}: ${url}`);
  } finally {
    fs.rmSync(notesDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(`::error::${error.message}`);
  process.exit(1);
}
