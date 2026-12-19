import { spawn } from 'child_process';
import fastGlob from 'fast-glob';
import { copyFile, lstat, mkdir, readFile, rm, stat, symlink, unlink, writeFile } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

/**
 * Generate a simple 1:1 CSS source map
 * VLQ: 0='A', 1='C', -1='D'. For identity mapping:
 * - First line: AAAA (col 0, src 0, line 0, col 0)
 * - Next lines: AACA (col 0, src 0, line +1, col 0)
 */
const generateCSSSourceMap = (css: string, sourceFile: string, destFile: string): string => {
  let lineCount = 1;
  for (let i = 0; i < css.length; i++) if (css[i] === '\n') lineCount++;
  const mappings = lineCount === 0 ? '' : 'AAAA' + ';AACA'.repeat(lineCount - 1);

  return JSON.stringify({
    version: 3,
    file: path.basename(destFile),
    sources: [sourceFile],
    sourcesContent: [css],
    mappings,
  });
};

/**
 * Compile the package with the TypeScript compiler, through its tsconfig, and copy or symlink every other file
 * under the source directory beside the output. With `watch`, both keep running, and the promise settles only
 * when the compiler stops.
 */
export const build = async ({
  entryFiles,
  outputDirectory = 'dist',
  watch = false,
  ignore = ['**/node_modules/**'],
  declaration = true,
  copyAssets = false,
  sourceDirectory = 'src',
}: {
  entryFiles?: string[];
  outputDirectory?: string;
  watch?: boolean;
  ignore?: string[];
  declaration?: boolean;
  copyAssets?: boolean;
  sourceDirectory?: string;
} = {}): Promise<void> => {
  // A pattern naming a directory means everything under it, as in a tsconfig `include`.
  const resolvedEntryFiles = await Promise.all((entryFiles ?? [`${sourceDirectory}/**/*`]).map(async (pattern) => {
    if (fastGlob.isDynamicPattern(pattern)) return pattern;
    const isDirectory = await stat(pattern).then(stats => stats.isDirectory(), () => false);
    return isDirectory ? `${pattern.replace(/\/+$/, '')}/**/*` : pattern;
  }));
  // The compiler lays the output out as the source directory is, so assets follow that layout, and a file outside
  // it has no place there (`"include": ["src", "types"]` only feeds the type checker). Whatever the compiler
  // reads — TypeScript, and JavaScript under `allowJs` — is no asset.
  const assetPaths = (await fastGlob(resolvedEntryFiles, { ignore })).filter((filePath) => {
    return !path.relative(sourceDirectory, filePath).startsWith('..') && !/\.[cm]?[jt]sx?$/.test(filePath);
  });

  await Promise.all([
    (async () => {
      if (assetPaths.length === 0) return;

      if (watch) {
        const chokidar = await import('chokidar');
        chokidar
          .watch(assetPaths, {
            ignoreInitial: false,
            ignored: ignore,
          })
          .on('all', async (event, filePath) => {
            const relativePath = path.relative(sourceDirectory, filePath);
            const destinationPath = path.join(outputDirectory, relativePath);
            const isCSSFile = filePath.endsWith('.css');
            // The compiler emits a JSON file a module imports, and would write it through a symlink into the source.
            const copies = copyAssets || filePath.endsWith('.json');

            if (event === 'add') {
              await mkdir(path.dirname(destinationPath), { recursive: true });
            }

            // CSS files: copy with source map for devtools source linking
            if (isCSSFile && (event === 'add' || event === 'change')) {
              const css = await readFile(filePath, 'utf8');
              const sourceRelativePath = path.relative(path.dirname(destinationPath), filePath).replaceAll('\\', '/');
              const sourceMap = generateCSSSourceMap(css, sourceRelativePath, destinationPath);
              const mapFileName = `${path.basename(destinationPath)}.map`;

              await Promise.all([
                writeFile(destinationPath, `${css}\n/*# sourceMappingURL=${mapFileName} */`),
                writeFile(`${destinationPath}.map`, sourceMap),
              ]);
            }
            // Other assets: copy or symlink
            else if (!isCSSFile && copies && (event === 'add' || event === 'change')) {
              // Never through a symlink an earlier build left there.
              await rm(destinationPath, { force: true });
              await copyFile(filePath, destinationPath);
            }
            else if (!isCSSFile && !copies && event === 'add') {
              const absolutePath = path.join(process.cwd(), filePath);
              try {
                await unlink(destinationPath);
              }
              catch {}
              try {
                await symlink(absolutePath, destinationPath);
              }
              catch (error) {
                throw new Error(
                  `Symlink failed: if you are on Windows, you may need to enable Developer Mode in Windows settings.\n${error instanceof Error ? error.message : error}`,
                  { cause: error },
                );
              }
            }

            if (event === 'unlink') {
              try {
                await unlink(destinationPath);
              }
              catch {}
              if (isCSSFile) {
                try {
                  await unlink(`${destinationPath}.map`);
                }
                catch {}
              }
            }

            if (event === 'unlinkDir') {
              await rm(destinationPath, { recursive: true });
            }
          });
      }
      else {
        await Promise.all(assetPaths.map(async (filePath) => {
          const relativePath = path.relative(sourceDirectory, filePath);
          const destinationPath = path.join(outputDirectory, relativePath);
          const isCSSFile = filePath.endsWith('.css');
          const copies = copyAssets || filePath.endsWith('.json');

          // Skip files where destination is newer than source, unless a copy would replace a symlink
          try {
            const [srcStat, destStat] = await Promise.all([stat(filePath), lstat(destinationPath)]);
            if (destStat.mtimeMs >= srcStat.mtimeMs && !(copies && destStat.isSymbolicLink())) return;
          }
          catch {}

          await mkdir(path.dirname(destinationPath), { recursive: true });

          if (isCSSFile) {
            const css = await readFile(filePath, 'utf8');
            const sourceRelativePath = path.relative(path.dirname(destinationPath), filePath).replaceAll('\\', '/');
            const sourceMap = generateCSSSourceMap(css, sourceRelativePath, destinationPath);
            const mapFileName = `${path.basename(destinationPath)}.map`;
            console.log(`[assets] write: ${filePath} → ${destinationPath}`);
            await Promise.all([
              writeFile(destinationPath, `${css}\n/*# sourceMappingURL=${mapFileName} */`),
              writeFile(`${destinationPath}.map`, sourceMap),
            ]);
          }
          else if (copies) {
            console.log(`[assets] copy: ${filePath} → ${destinationPath}`);
            await rm(destinationPath, { force: true });
            await copyFile(filePath, destinationPath);
          }
          else {
            const absolutePath = path.join(process.cwd(), filePath);
            try {
              await unlink(destinationPath);
            }
            catch {}
            console.log(`[assets] symlink: ${filePath} → ${destinationPath}`);
            try {
              await symlink(absolutePath, destinationPath);
            }
            catch (error) {
              throw new Error(
                `Symlink failed: if you are on Windows, you may need to enable Developer Mode in Windows settings.\n${error instanceof Error ? error.message : error}`,
                { cause: error },
              );
            }
          }
        }));
      }
    })(),

    /**
     * Compile with TypeScript 7, installed as `@typescript/native` (see the TypeScript section of CONTRIBUTING.md)
     */

    (async () => {
      // Its exports map has no `./bin/tsc`, so find it beside package.json.
      const tscPath = fileURLToPath(new URL('bin/tsc', import.meta.resolve('@typescript/native/package.json')));
      // The build only emits: --noCheck skips type checking, so no checker error fails it — a type error, an
      // unresolved import, or a type imported without `import type` under verbatimModuleSyntax, which leaves the
      // emitted JavaScript importing a name that does not exist. Syntax and emit errors still fail it. Type-check
      // with `tsc --noEmit`. --incremental re-emits only what changed since the last build, from the build info it
      // keeps; it does not notice a deleted output, so delete the output directory to build afresh.
      // --rewriteRelativeImportExtensions turns `./x.ts` into `./x.js`, which Node can load from JavaScript.
      const child = spawn(
        process.execPath,
        [
          tscPath,
          '--project',
          'tsconfig.json',
          '--outDir',
          outputDirectory,
          '--rootDir',
          sourceDirectory,
          '--noCheck',
          '--incremental',
          '--rewriteRelativeImportExtensions',
          '--sourceMap',
          '--inlineSources',
          '--declaration',
          String(declaration),
          '--declarationMap',
          String(declaration),
          ...(watch ? ['--watch', '--preserveWatchOutput'] : []),
        ],
        { stdio: 'inherit' },
      );
      // A watching compiler outlives a builder stopped by a signal, so pass the signal on, then let it end the
      // builder as it would have without a listener.
      if (watch) {
        for (const signal of ['SIGINT', 'SIGTERM'] as const) {
          process.once(signal, () => {
            child.kill(signal);
            process.kill(process.pid, signal);
          });
        }
      }
      await new Promise<void>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`TypeScript emit failed (exit code ${code})`));
        });
      });
    })(),
  ]);
};
