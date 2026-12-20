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
