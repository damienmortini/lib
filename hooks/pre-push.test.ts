// Push through the pre-push hook to a remote on disk, and read back what it had checked.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('checks the commits a rebased branch adds, and not those main already published', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pre-push-'));
  try {
    const log = path.join(directory, 'checked');
    // Stands in for the machine's checker: notes the commits it is handed, and refuses `leak`.
    const check = path.join(directory, 'check');
    await writeFile(check, `#!/bin/sh\ngit log --format=%s "$3" >> '${log}'\n! git log --format=%s "$3" | grep -q leak\n`);
    await chmod(check, 0o755);
    const work = path.join(directory, 'work');
    const git = (...commandArguments: string[]): string => execFileSync('git', ['-C', work, '-c', 'user.name=x', '-c', 'user.email=x@example.com', '-c', 'commit.gpgSign=false', ...commandArguments], { encoding: 'utf8', stdio: 'pipe' });
    const commit = (message: string): string => git('commit', '--allow-empty', '--no-verify', '--message', message);

    execFileSync('git', ['init', '--quiet', '--bare', path.join(directory, 'remote')]);
    execFileSync('git', ['init', '--quiet', '--initial-branch=main', work]);
    git('remote', 'add', 'origin', path.join(directory, 'remote'));
    commit('base');
    git('push', '--quiet', 'origin', 'main');
    git('config', 'core.hooksPath', import.meta.dirname);
    git('config', 'hooks.proseCheck', check);

    git('switch', '--quiet', '--create', 'change');
    commit('first');
    git('push', '--quiet', 'origin', 'change');
    git('switch', '--quiet', 'main');
    commit('published by somebody else');
    git('push', '--quiet', '--no-verify', 'origin', 'main');
    git('switch', '--quiet', 'change');
    git('rebase', '--quiet', '--empty=keep', 'main');
    commit('second');
    git('push', '--quiet', '--force', 'origin', 'change');
    assert.equal(await readFile(log, 'utf8'), 'first\nsecond\nfirst\n');

    commit('third');
    git('push', '--quiet', path.join(directory, 'remote'), 'change');
    assert.equal(await readFile(log, 'utf8'), 'first\nsecond\nfirst\nthird\n', 'a remote known by its URL alone');

    commit('leak');
    assert.throws(() => git('push', '--quiet', 'origin', 'change'));
    assert.throws(() => git('push', '--quiet', path.join(directory, 'remote'), 'change:new'), 'a new branch there, its whole history to check');

    // Still refused below a commit dated before it, which listing by date puts last.
    git('switch', '--quiet', '--create', 'topic');
    execFileSync('git', ['-C', work, '-c', 'user.name=x', '-c', 'user.email=x@example.com', '-c', 'commit.gpgSign=false', 'commit', '--quiet', '--allow-empty', '--no-verify', '--message', 'older'], { env: { ...process.env, GIT_COMMITTER_DATE: '2001-01-01T00:00:00Z' } });
    git('switch', '--quiet', 'change');
    git('merge', '--quiet', '--no-ff', '--no-verify', '--message', 'merge', 'topic');
    assert.throws(() => git('push', '--quiet', 'origin', 'change'));
  }
  finally {
    await rm(directory, { recursive: true, force: true });
  }
});
