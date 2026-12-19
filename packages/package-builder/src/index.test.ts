import { match, ok, rejects, strictEqual } from 'node:assert';
import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { build } from './index.ts';

// Nothing in this repository consumes package-builder, so its only interesting code path —
// spawning the TypeScript compiler to emit declarations — is unexercised by every other
// package's build. It has broken silently before: the compiler is resolved by subpath, and
// a compatibility shim that renamed its binary left `import.meta.resolve` pointing at a file
// that did not exist. Building a real package here is the only way that shows up.

const temporaryRoots: string[] = [];

// Standalone tsconfig rather than one extending the repository's: the fixture sits outside
// the workspace, so anything it inherited would have to resolve from there too.
async function createFixture(source: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'package-builder-test-'));
  temporaryRoots.push(root);
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'package.json'), '{"name":"fixture","type":"module"}');
  await writeFile(join(root, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ESNext',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      types: [],
    },
    include: ['src'],
  }));
  await writeFile(join(root, 'src', 'index.ts'), source);
  return root;
}

describe('declaration emit', () => {
  let workingDirectory: string;

  before(() => {
    workingDirectory = process.cwd();
  });

  after(async () => {
    process.chdir(workingDirectory);
    await Promise.all(temporaryRoots.map(root => rm(root, { recursive: true, force: true })));
  });

  it('writes a .d.ts carrying the source signature', async () => {
    const root = await createFixture('export function add(first: number, second: number): number {\n  return first + second;\n}\n');
    process.chdir(root);

    await build();

    const declaration = await readFile(join(root, 'dist', 'index.d.ts'), 'utf8');
    match(declaration, /declare function add\(first: number, second: number\): number/);
    ok(await readFile(join(root, 'dist', 'index.js'), 'utf8'));
  });

  // Node runs the output, and it cannot load a `.ts` specifier from JavaScript.
  it('rewrites relative .ts specifiers in the emitted JavaScript', async () => {
    const root = await createFixture('export { value } from \'./value.ts\';\n');
    await writeFile(join(root, 'src', 'value.ts'), 'export const value = 1;\n');
    process.chdir(root);

    await build();

    match(await readFile(join(root, 'dist', 'index.js'), 'utf8'), /from ['"]\.\/value\.js['"]/);
  });

  // The compiler emits an imported JSON file too, reformatted: through a symlinked asset it would rewrite the source.
  it('leaves an imported JSON source as it was', async () => {
    const root = await createFixture('import data from \'./data.json\' with { type: \'json\' };\nexport default data;\n');
    const json = '{ "spaced":   1 }\n';
    await writeFile(join(root, 'src', 'data.json'), json);
    process.chdir(root);

    await build();

    strictEqual(await readFile(join(root, 'src', 'data.json'), 'utf8'), json);
    ok(await readFile(join(root, 'dist', 'data.json'), 'utf8'));
  });

  // An older build symlinked such a file into the output: neither the compiler nor a copy may write through it.
  for (const imported of [true, false]) {
    it(`replaces an older build's symlink to a JSON source ${imported ? 'the compiler emits' : 'kept as an asset'}`, async () => {
      const root = await createFixture(imported ? 'import data from \'./data.json\' with { type: \'json\' };\nexport default data;\n' : 'export const value = 1;\n');
      const json = '{ "spaced":   1 }\n';
      await writeFile(join(root, 'src', 'data.json'), json);
      await mkdir(join(root, 'dist'));
      await symlink(join(root, 'src', 'data.json'), join(root, 'dist', 'data.json'));
      process.chdir(root);

      await build();

      strictEqual(await readFile(join(root, 'src', 'data.json'), 'utf8'), json);
      strictEqual((await lstat(join(root, 'dist', 'data.json'))).isSymbolicLink(), false);
    });
  }

  it('builds from a directory-style include', async () => {
    const root = await createFixture('export const value = 1;\n');
    process.chdir(root);

    await build({ entryFiles: ['src'] });

    ok(await readFile(join(root, 'dist', 'index.js'), 'utf8'));
    match(await readFile(join(root, 'dist', 'index.d.ts'), 'utf8'), /declare const value = 1/);
  });

  it('keeps the output layout when a directory of declarations sits beside a glob', async () => {
    const root = await createFixture('export const value = 1;\n');
    await mkdir(join(root, 'types'));
    await writeFile(join(root, 'types', 'global.d.ts'), 'declare const injected: string;\n');
    process.chdir(root);

    await build({ entryFiles: ['src/**/*', 'types'] });

    ok(await readFile(join(root, 'dist', 'index.js'), 'utf8'));
    await rejects(readFile(join(root, 'dist', 'types', 'global.d.js'), 'utf8'));
  });

  it('keeps the output layout when a declaration sits above the only source folder', async () => {
    const root = await createFixture('');
    await rm(join(root, 'src', 'index.ts'));
    await writeFile(join(root, 'src', 'global.d.ts'), 'declare const injected: string;\n');
    await mkdir(join(root, 'src', 'components'));
    await writeFile(join(root, 'src', 'components', 'index.ts'), 'export const value = 1;\n');
    process.chdir(root);

    await build({ entryFiles: ['src'] });

    ok(await readFile(join(root, 'dist', 'components', 'index.js'), 'utf8'));
    ok(await readFile(join(root, 'dist', 'components', 'index.d.ts'), 'utf8'));
  });

  it('emits declarations despite a type error', async () => {
    const root = await createFixture('export const count: number = \'not a number\';\n');
    process.chdir(root);

    await build();

    match(await readFile(join(root, 'dist', 'index.d.ts'), 'utf8'), /declare const count: number/);
  });

  // In a child process rather than in-process, because the failure this guards is the build
  // never ending: a compiler child process left running would keep anything that asked for a
  // build from exiting. The child catches the rejection and lets
  // the event loop end the process on its own, so a surviving handle shows up as no exit at
  // all rather than as a failure; `process.exitCode` is what keeps that exit natural.
  it('fails the build and still lets the process exit', async () => {
    // A declaration-emit error (TS4094: an exported anonymous class with a private member), not a
    // type error: the build skips type checking, so only syntax and emit errors fail it.
    const root = await createFixture('export const Counter = class {\n  private count = 0;\n};\n');
    const entry = new URL('./index.ts', import.meta.url).href;
    const script = `const { build } = await import(${JSON.stringify(entry)});
let rejected = false;
try { await build(); }
catch { rejected = true; }
process.exitCode = rejected ? 7 : 0;`;

    const exitCode = await new Promise<number | null>((resolvePromise, rejectPromise) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '--eval', script],
        { cwd: root, stdio: 'ignore' },
      );
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        rejectPromise(new Error('build did not exit within 60s after a failed declaration emit'));
      }, 60_000);
      child.on('error', rejectPromise);
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolvePromise(code);
      });
    });

    strictEqual(exitCode, 7, `expected the build to reject and the process to exit, got ${exitCode}`);
  });
});
