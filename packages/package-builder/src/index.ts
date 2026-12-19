import { execFile, spawn } from 'child_process';
import fastGlob from 'fast-glob';
import { copyFile, lstat, mkdir, readFile, rm, stat, symlink, unlink, writeFile } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';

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
 * Compile the package with the TypeScript compiler, through `tsconfig.json` in the working directory, and copy or
 * symlink every other file under the source directory beside the output. `entryFiles` and `ignore` select those
 * files; what the compiler reads is the tsconfig's to say. With `watch`, both keep running, and the promise settles
 * only when the compiler stops.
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
  // TypeScript 7, installed as `@typescript/native` (see the TypeScript section of CONTRIBUTING.md). Its exports
  // map has no `./bin/tsc`, so find it beside package.json.
  const tscPath = fileURLToPath(new URL('bin/tsc', import.meta.resolve('@typescript/native/package.json')));
  // The build only emits: --noCheck skips type checking, so no checker error fails it — a type error, an
  // unresolved import, or a type imported without `import type` under verbatimModuleSyntax, which leaves the
  // emitted JavaScript importing a name that does not exist. Syntax and emit errors still fail it. Type-check
  // with `tsc --noEmit`. --incremental re-emits only what changed since the last build, from the build info it
  // keeps in the output directory; it does not notice a deleted output file, so delete the output directory to
  // build afresh. --rewriteRelativeImportExtensions turns `./x.ts` into `./x.js`, which Node can load from
  // JavaScript. The rest override what a tsconfig may set that would emit no JavaScript, or another shape of it.
  const compilerArguments = [
    tscPath,
    '--project',
    'tsconfig.json',
    '--outDir',
    outputDirectory,
    '--rootDir',
    sourceDirectory,
    '--noCheck',
    '--incremental',
    '--tsBuildInfoFile',
    path.join(outputDirectory, 'tsconfig.tsbuildinfo'),
    '--rewriteRelativeImportExtensions',
    '--noEmit',
    'false',
    '--emitDeclarationOnly',
    'false',
    '--sourceMap',
    '--inlineSourceMap',
    'false',
    '--inlineSources',
    '--declaration',
    String(declaration),
    '--declarationMap',
    String(declaration),
  ];

  // What the compiler reads it emits itself — JavaScript under `allowJs`, an imported JSON file — so none of it is
  // an asset, nor a source map beside it, which the compiler writes too.
  const { stdout } = await promisify(execFile)(process.execPath, [...compilerArguments, '--listFilesOnly'], {
    maxBuffer: 64 * 1024 * 1024,
  }).catch((error: { stdout?: string }) => {
    throw new Error(`TypeScript could not read the project:\n${error.stdout ?? ''}`, { cause: error });
  });
  const compiledPaths = new Set(stdout.split(/\r?\n/).filter(Boolean).map(filePath => path.resolve(filePath)));
  const isCompiled = (filePath: string): boolean => compiledPaths.has(path.resolve(filePath));
  const isInSourceDirectory = (filePath: string): boolean => !path.relative(sourceDirectory, filePath).startsWith('..');

  // An earlier build may have symlinked a file the compiler now emits: it would write through that link into the
  // source.
  await Promise.all([...compiledPaths].filter(isInSourceDirectory).flatMap((filePath) => {
    const destinationPath = path.join(outputDirectory, path.relative(sourceDirectory, filePath));
    return [destinationPath, `${destinationPath}.map`];
  }).map(async (destinationPath) => {
    if ((await lstat(destinationPath).catch(() => undefined))?.isSymbolicLink()) await unlink(destinationPath);
  }));

  // A pattern naming a directory means everything under it, as in a tsconfig `include`.
  const resolvedEntryFiles = await Promise.all((entryFiles ?? [`${sourceDirectory}/**/*`]).map(async (pattern) => {
    if (fastGlob.isDynamicPattern(pattern)) return pattern;
    const isDirectory = await stat(pattern).then(stats => stats.isDirectory(), () => false);
    return isDirectory ? `${pattern.replace(/\/+$/, '')}/**/*` : pattern;
  }));
  // The compiler lays the output out as the source directory is, so assets follow that layout, and a file outside
  // it has no place there (`"include": ["src", "types"]` only feeds the type checker). TypeScript is never an asset.
  const assetPaths = (await fastGlob(resolvedEntryFiles, { ignore })).filter((filePath) => {
    return isInSourceDirectory(filePath)
      && !/\.[cm]?tsx?$/.test(filePath)
      && !isCompiled(filePath)
      && !(filePath.endsWith('.map') && isCompiled(filePath.slice(0, -'.map'.length)));
  });
  // A file the compiler may come to read — once a module imports it — is copied: the compiler would write through
  // a symlink into the source.
  const isCopied = (filePath: string): boolean => copyAssets || /\.(json|[cm]?jsx?)$/.test(filePath);

  if (assetPaths.length > 0) {
    await Promise.all(assetPaths.map(async (filePath) => {
      const relativePath = path.relative(sourceDirectory, filePath);
      const destinationPath = path.join(outputDirectory, relativePath);
      const isCSSFile = filePath.endsWith('.css');

      // Skip files where destination is newer than source, unless a copy replaces a symlink
      try {
        const [sourceStats, destinationStats] = await Promise.all([stat(filePath), stat(destinationPath)]);
        const replacesSymlink = isCopied(filePath) && (await lstat(destinationPath)).isSymbolicLink();
        if (destinationStats.mtimeMs >= sourceStats.mtimeMs && !replacesSymlink) return;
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
      else if (isCopied(filePath)) {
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
    if (watch) {
      const chokidar = await import('chokidar');
      chokidar
        .watch(assetPaths, {
          ignoreInitial: true,
          ignored: ignore,
        })
        .on('all', async (event, filePath) => {
          const relativePath = path.relative(sourceDirectory, filePath);
          const destinationPath = path.join(outputDirectory, relativePath);
          const isCSSFile = filePath.endsWith('.css');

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
          else if (!isCSSFile && isCopied(filePath) && (event === 'add' || event === 'change')) {
            await rm(destinationPath, { force: true });
            await copyFile(filePath, destinationPath);
          }
          else if (!isCSSFile && !isCopied(filePath) && event === 'add') {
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
  }

  const child = spawn(
    process.execPath,
    [...compilerArguments, ...(watch ? ['--watch', '--preserveWatchOutput'] : [])],
    { stdio: 'inherit' },
  );
  // A watching compiler would outlive the process that started it, a crash included.
  const stopCompiler = (): boolean => child.kill();
  process.on('exit', stopCompiler);
  await new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      process.off('exit', stopCompiler);
      if (code === 0) resolve();
      else reject(new Error(`TypeScript emit failed (exit code ${code})`));
    });
  });
};
