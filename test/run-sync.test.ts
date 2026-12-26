import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(__dirname, '../scripts/run-sync.sh');

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};
// stderr is piped so git's own warnings (e.g. "cloned an empty repository") stay out of test output.
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

// An installed layout like ~/.local/grocery-list: script, config, sync.mjs and
// a clone of a bare remote. The stub sync.mjs always writes the same list.
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'grocery-run-sync-'));
  dirs.push(root);
  const remote = join(root, 'remote.git');
  const repo = join(root, 'repo');
  git(root, 'init', '--quiet', '--bare', '--initial-branch=main', remote);
  git(root, 'clone', '--quiet', remote, repo);
  mkdirSync(join(repo, 'public'));
  writeFileSync(join(repo, 'public/list.json'), '{"week_start":"2026-10-19"}\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '--quiet', '-m', 'seed');
  git(repo, 'push', '--quiet', '-u', 'origin', 'HEAD:main');

  copyFileSync(SCRIPT, join(root, 'run-sync.sh'));
  writeFileSync(join(root, 'config'), `NODE_BIN=${process.execPath}\n`);
  writeFileSync(
    join(root, 'sync.mjs'),
    `import { writeFileSync } from 'node:fs';\nwriteFileSync('public/list.json', '{"week_start":"2026-10-26"}\\n');\n`,
  );

  const hook = join(remote, 'hooks/pre-receive');
  return {
    root,
    remote,
    run: () => spawnSync('sh', [join(root, 'run-sync.sh')], { env, encoding: 'utf8' }),
    rejectPushes() {
      writeFileSync(hook, '#!/bin/sh\nexit 1\n');
      chmodSync(hook, 0o755);
    },
    acceptPushes: () => rmSync(hook),
    published: () => git(remote, 'show', 'main:public/list.json'),
  };
}

describe('run-sync.sh', () => {
  it('publishes a changed list, and does not commit again when nothing changed', () => {
    const s = setup();
    expect(s.run().status).toBe(0);
    expect(s.published()).toContain('2026-10-26');
    expect(s.run().status).toBe(0);
    expect(git(s.remote, 'rev-list', '--count', 'main')).toBe('2');
  });

  it('pushes a commit left behind by an earlier failed push', () => {
    const s = setup();
    s.rejectPushes();
    expect(s.run().status).not.toBe(0);
    // Still failing: must keep reporting failure, not "nothing to commit".
    expect(s.run().status).not.toBe(0);
    s.acceptPushes();
    expect(s.run().status).toBe(0);
    expect(s.published()).toContain('2026-10-26');
  });

  it('recovers when the list was published another way after a failed push', () => {
    const s = setup();
    s.rejectPushes();
    expect(s.run().status).not.toBe(0);
    s.acceptPushes();
    const other = join(s.root, 'other');
    git(s.root, 'clone', '--quiet', s.remote, other);
    writeFileSync(join(other, 'public/list.json'), '{"week_start":"2026-10-26","by":"workflow"}\n');
    git(other, 'commit', '--quiet', '-am', 'workflow sync');
    git(other, 'push', '--quiet');

    const res = s.run();
    expect(res.status, res.stderr).toBe(0);
    expect(s.published()).toBe('{"week_start":"2026-10-26"}');
  });

  it('recovers when the remote moved on after a failed push', () => {
    const s = setup();
    s.rejectPushes();
    expect(s.run().status).not.toBe(0);
    s.acceptPushes();
    const other = join(s.root, 'other');
    git(s.root, 'clone', '--quiet', s.remote, other);
    writeFileSync(join(other, 'README.md'), 'unrelated\n');
    git(other, 'add', '.');
    git(other, 'commit', '--quiet', '-m', 'unrelated');
    git(other, 'push', '--quiet');

    const res = s.run();
    expect(res.status, res.stderr).toBe(0);
    expect(s.published()).toContain('2026-10-26');
    expect(git(s.remote, 'show', 'main:README.md')).toBe('unrelated');
  });
});
