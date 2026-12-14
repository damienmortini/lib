// Run the commit-msg hook on a message file, as git does, and read back what it left.

import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const hook = path.join(import.meta.dirname, 'commit-msg');
// A UTF-8 locale is where grep takes a message holding invalid UTF-8 for binary.
const environment = { ...process.env, LC_ALL: 'C.UTF-8' };
// Without that locale grep falls back to C, where the Latin-1 test would pass whatever the hook does.
const hasUtf8Locale = spawnSync('locale', ['charmap'], { encoding: 'utf8', env: environment }).stdout?.trim() === 'UTF-8';

async function runHook(message: Buffer): Promise<{ result: SpawnSyncReturns<string>; message: Buffer }> {
  const directory = await mkdtemp(path.join(tmpdir(), 'commit-msg-'));
  try {
    const file = path.join(directory, 'COMMIT_EDITMSG');
    await writeFile(file, message);
    const result = spawnSync('sh', [hook, file], { encoding: 'utf8', env: environment });
    return { result, message: await readFile(file) };
  }
  finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('strips attribution trailers and names them on stderr', async () => {
  const { result, message } = await runHook(Buffer.from('Subject\n\nBody\nAssisted-By: x\nco-authored-by: y\n'));
  assert.equal(result.status, 0);
  assert.equal(message.toString(), 'Subject\n\nBody\n');
  assert.match(result.stderr, /removed attribution trailer: Assisted-By: x/);
  assert.match(result.stderr, /removed attribution trailer: co-authored-by: y/);
});

test('keeps every line of a message holding a Latin-1 byte', { skip: !hasUtf8Locale && 'no C.UTF-8 locale' }, async () => {
  const { result, message } = await runHook(Buffer.from('Subject caf\xe9\n\nBody\nAssisted-By: caf\xe9\n', 'latin1'));
  assert.equal(result.status, 0);
  assert.deepEqual(message, Buffer.from('Subject caf\xe9\n\nBody\n', 'latin1'));
  assert.match(result.stderr, /removed attribution trailer: Assisted-By: caf/);
});

test('empties a message of trailers alone, so git aborts the commit', async () => {
  const { result, message } = await runHook(Buffer.from('Assisted-By: x\n'));
  assert.equal(result.status, 0);
  assert.equal(message.length, 0);
});
