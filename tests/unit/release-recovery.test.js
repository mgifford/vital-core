import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const releaseScript = fileURLToPath(new URL('../../scripts/release.js', import.meta.url));

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

test('release recovers after gh release create fails following the version commit', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vital-release-recovery-'));
  try {
    const state = path.join(root, '.fake-gh');
    const bin = path.join(root, '.fake-bin');
    fs.mkdirSync(state);
    fs.mkdirSync(bin);

    const releases = [{
      tag_name: 'v0.1.0', draft: false, prerelease: false,
      created_at: '2026-12-20T00:00:00Z', published_at: '2026-12-20T00:00:00Z',
    }];
    fs.writeFileSync(path.join(state, 'releases.json'), JSON.stringify(releases));
    fs.writeFileSync(path.join(state, 'calls.log'), '');

    const gh = path.join(bin, 'gh');
    fs.writeFileSync(gh, `#!/bin/sh
STATE="${state}"
echo "$@" >> "$STATE/calls.log"
if [ "$1" = "api" ]; then
  cat "$STATE/releases.json"
  exit 0
fi
if [ "$1" = "release" ] && [ "$2" = "create" ]; then
  if [ ! -f "$STATE/allow-release" ]; then
    echo "simulated network failure" >&2
    exit 1
  fi
  echo "https://example.test/releases/$3"
  exit 0
fi
echo "unexpected gh invocation: $*" >&2
exit 1
`);
    fs.chmodSync(gh, 0o755);

    fs.writeFileSync(path.join(root, 'package.json'), '{\n  "name": "vital-test",\n  "version": "0.1.0"\n}\n');
    fs.writeFileSync(path.join(root, 'CHANGELOG.md'), '# Changelog\n\n## [0.1.0] - 2026-12-20\n\nFirst release.\n');
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['config', 'user.name', 'Test User']);
    git(root, ['config', 'user.email', 'test@example.test']);
    git(root, ['add', 'package.json', 'CHANGELOG.md']);
    git(root, ['commit', '-q', '-m', 'initial']);
    git(root, ['tag', 'v0.1.0']);

    fs.writeFileSync(path.join(root, 'package.json'), '{\n  "name": "vital-test",\n  "version": "0.1.1"\n}\n');
    fs.writeFileSync(path.join(root, 'CHANGELOG.md'),
      '# Changelog\n\n## [0.1.1] - 2026-12-27\n\n## What\'s Changed\n\n- Fix the timeout.\n\n## [0.1.0] - 2026-12-20\n\nFirst release.\n');
    git(root, ['add', 'package.json', 'CHANGELOG.md']);
    git(root, ['commit', '-q', '-m', 'chore(release): v0.1.1']);
    const commitCount = git(root, ['rev-list', '--count', 'HEAD']);

    const env = {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      GITHUB_REPOSITORY: 'example/repo',
      GH_TOKEN: 'test-token',
    };
    const run = () => spawnSync(process.execPath, [releaseScript, '--bump', 'auto'], {
      cwd: root, env, encoding: 'utf8',
    });

    const failed = run();
    assert.equal(failed.status, 1, 'first run fails when gh release create fails');
    assert.match(failed.stderr, /simulated network failure/);
    assert.equal(fs.existsSync(path.join(state, 'allow-release')), false);

    // The repair is the same command a second time: the recovery path must not
    // bump the version again or add another version commit.
    fs.writeFileSync(path.join(state, 'allow-release'), '');
    const retried = run();
    assert.equal(retried.status, 0, retried.stderr);
    assert.match(retried.stdout, /Recovering interrupted v0\.1\.1/);
    assert.match(retried.stdout, /Recovered release v0\.1\.1: https:\/\/example\.test\/releases\/v0\.1\.1/);
    assert.equal(git(root, ['rev-list', '--count', 'HEAD']), commitCount, 'retry does not create another commit');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
