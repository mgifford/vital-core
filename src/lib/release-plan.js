const BUMP_LEVELS = new Set(['patch', 'minor', 'major']);

const CATEGORY_TITLES = [
  ['features', 'Features'],
  ['fixes', 'Bug fixes'],
  ['documentation', 'Documentation'],
  ['dependencies', 'Dependencies'],
  ['maintenance', 'Maintenance'],
];

function labelNames(pullRequest) {
  return new Set((pullRequest.labels ?? []).map((label) => (
    typeof label === 'string' ? label : label?.name
  )).filter(Boolean).map((label) => label.toLowerCase()));
}

function titleIsConventionalFix(title) {
  return /^fix(?:\([^)]+\))?!?:/i.test(String(title ?? '').trim());
}

function titleIsConventionalFeature(title) {
  return /^feat(?:\([^)]+\))?!?:/i.test(String(title ?? '').trim());
}

export function coerceVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(value ?? '').trim());
  return match ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) } : null;
}

export function nextVersion(current, bump) {
  const version = coerceVersion(current);
  if (!version) throw new Error(`Expected a semantic version (for example 0.1.0), got ${JSON.stringify(current)}`);
  if (!BUMP_LEVELS.has(bump)) throw new Error(`Unknown bump level: ${bump}`);
  if (bump === 'major') return `${version.major + 1}.0.0`;
  if (bump === 'minor') return `${version.major}.${version.minor + 1}.0`;
  return `${version.major}.${version.minor}.${version.patch + 1}`;
}

export function categorizePullRequest(pullRequest) {
  const labels = labelNames(pullRequest);
  const branch = String(pullRequest.headRefName ?? '').toLowerCase();
  const title = String(pullRequest.title ?? '');
  if (labels.has('dependencies') || branch.startsWith('dependabot/')) return 'dependencies';
  if (labels.has('enhancement') || labels.has('feature')
    || /^(feat|feature)\//.test(branch) || titleIsConventionalFeature(title)) return 'features';
  if (labels.has('bug') || labels.has('fix')
    || /^(fix|bug)\//.test(branch) || titleIsConventionalFix(title)) return 'fixes';
  if (labels.has('documentation') || /^docs?\//.test(branch)) return 'documentation';
  return 'maintenance';
}

export function isBreakingPullRequest(pullRequest) {
  const labels = labelNames(pullRequest);
  if (labels.has('major') || labels.has('breaking-change') || labels.has('breaking')) return true;
  if (/^breaking\//i.test(String(pullRequest.headRefName ?? ''))) return true;
  if (/^[a-z]+(?:\([^)]+\))?!:/i.test(String(pullRequest.title ?? '').trim())) return true;
  return /\bBREAKING[ -]CHANGE\b/.test(String(pullRequest.body ?? ''));
}

export function resolveBump(pullRequests, requested = 'auto') {
  if (!['auto', ...BUMP_LEVELS].includes(requested)) {
    throw new Error(`Unknown bump level: ${requested}`);
  }
  if (requested !== 'auto') return requested;
  if (!pullRequests?.length) return null;
  if (pullRequests.some(isBreakingPullRequest)) return 'major';
  if (pullRequests.some((pullRequest) => categorizePullRequest(pullRequest) === 'features')) return 'minor';
  return 'patch';
}

export const FEATURE_SOAK_HOURS = 48;
export const PATCH_SOAK_HOURS = 168;

/**
 * Releases wait for a quiet main branch and a successful test run for its
 * exact HEAD. Feature/major releases need two quiet days; patch releases
 * wait a week. `force` skips only the quiet period — it never bypasses tests.
 */
export function evaluateReleaseGate({
  now = new Date(),
  lastCommitAt,
  bump = 'patch',
  headSha = null,
  testRun = null,
  force = false,
  featureSoakHours = FEATURE_SOAK_HOURS,
  patchSoakHours = PATCH_SOAK_HOURS,
} = {}) {
  const lastCommitMs = Date.parse(lastCommitAt);
  const quietHours = Number.isFinite(lastCommitMs)
    ? Math.max(0, (now.getTime() - lastCommitMs) / 3600000)
    : null;
  const requiredHours = bump === 'patch' ? patchSoakHours : featureSoakHours;

  if (!force && (quietHours == null || quietHours < requiredHours)) {
    return { ready: false, reason: 'soak', quiet_hours: quietHours, required_hours: requiredHours };
  }
  if (!testRun) return { ready: false, reason: 'tests_missing' };
  if (headSha && testRun.headSha && testRun.headSha !== headSha) {
    return { ready: false, reason: 'tests_stale', expected_sha: headSha, test_sha: testRun.headSha };
  }
  if (testRun.status !== 'completed') {
    return { ready: false, reason: 'tests_pending', test_url: testRun.url ?? null };
  }
  if (testRun.conclusion !== 'success') {
    return { ready: false, reason: 'tests_failed', test_url: testRun.url ?? null };
  }
  return { ready: true, reason: null, quiet_hours: quietHours, required_hours: requiredHours };
}

export function buildReleaseNotes({ pullRequests, repository, previousTag, tag }) {
  const lines = ['## What\'s Changed', ''];
  for (const [category, title] of CATEGORY_TITLES) {
    const changes = pullRequests.filter((pullRequest) => categorizePullRequest(pullRequest) === category);
    if (!changes.length) continue;
    lines.push(`### ${title}`, '');
    for (const pullRequest of changes) {
      const number = pullRequest.number != null ? `#${pullRequest.number}` : '';
      const url = pullRequest.url ?? (repository && pullRequest.number != null
        ? `https://github.com/${repository}/pull/${pullRequest.number}`
        : '');
      const titleText = String(pullRequest.title ?? '').replace(/\s+/g, ' ').trim();
      const author = pullRequest.author?.login ? ` by @${pullRequest.author.login}` : '';
      const reference = number && url ? `([${number}](${url}))` : number ? `(${number})` : '';
      lines.push(`- ${titleText}${reference ? ` ${reference}` : ''}${author}`);
    }
    lines.push('');
  }
  if (!pullRequests.length) {
    lines.push('No merged pull requests were linked to this release.', '');
  }
  if (repository && previousTag) {
    lines.push(`**Full Changelog**: https://github.com/${repository}/compare/${previousTag}...${tag}`, '');
  }
  return lines.join('\n').trimEnd();
}

export function updateChangelog(existing, { version, date, notes }) {
  const section = `## [${version}] - ${date}\n\n${String(notes).trim()}\n\n`;
  const current = String(existing ?? '').replace(/\r\n/g, '\n');
  if (current.includes(`## [${version}] - `)) throw new Error(`CHANGELOG.md already contains ${version}`);
  if (!current.trim()) return `# Changelog\n\n${section}`;
  const firstEntry = current.indexOf('\n## ');
  if (firstEntry === -1) return `${current.trimEnd()}\n\n${section}`;
  return `${current.slice(0, firstEntry + 1)}${section}${current.slice(firstEntry + 1)}`;
}

export function changelogEntry(changelog, version) {
  const lines = String(changelog ?? '').replace(/\r\n/g, '\n').split('\n');
  const heading = `## [${version}] - `;
  const start = lines.findIndex((line) => line.startsWith(heading));
  if (start === -1) return null;
  const next = lines.findIndex((line, index) => index > start && /^## \[[^\]]+\] - /.test(line));
  const end = next === -1 ? lines.length : next;
  const entry = lines.slice(start + 1, end).join('\n').trim();
  return entry || null;
}

/**
 * Recognise the one interrupted state that can be resumed safely: package.json
 * was bumped to the next release version, the matching release commit exists
 * but its GitHub Release was never created. Anything else stays a hard error.
 */
export function planInterruptedRelease({
  latestTag,
  packageVersion,
  releaseTags = [],
  commits = [],
  changelog = '',
}) {
  const latest = String(latestTag ?? '').replace(/^v/, '');
  if (!latest || !packageVersion) return { recoverable: false, reason: 'missing_version' };
  if (packageVersion === latest) return { recoverable: false, reason: 'version_matches' };
  if (!['patch', 'minor', 'major'].some((bump) => nextVersion(latest, bump) === packageVersion)) {
    return { recoverable: false, reason: 'not_next_version' };
  }

  const tag = `v${packageVersion}`;
  if (releaseTags.includes(tag)) return { recoverable: false, reason: 'release_exists' };
  const subject = `chore(release): ${tag}`;
  const commit = commits.find((entry) => entry.subject === subject);
  if (!commit) return { recoverable: false, reason: 'release_commit_missing' };
  const notes = changelogEntry(changelog, packageVersion);
  if (!notes) return { recoverable: false, reason: 'changelog_entry_missing' };
  return { recoverable: true, tag, commitSha: commit.sha, notes };
}
