#!/usr/bin/env node

import { readFile } from 'fs/promises';
import path from 'path';
import { parseArgs } from 'util';

import { build } from '../index.js';

type TsConfigJson = {
  include?: string[];
  exclude?: string[];
  compilerOptions?: {
    outDir?: string;
    rootDir?: string;
    declaration?: boolean;
  };
};

// Find and parse tsconfig.json (JSONC) walking up from cwd — only walks up on file-not-found
const findTsConfig = async (dir: string): Promise<TsConfigJson | undefined> => {
  try {
    const text = await readFile(path.join(dir, 'tsconfig.json'), 'utf8');
    return JSON.parse(text.replace(/^\s*\/\/.*$/gm, '')) as TsConfigJson;
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    return findTsConfig(parent);
  }
};

const tsConfig = await findTsConfig(process.cwd());

const sourceDirectory = tsConfig?.compilerOptions?.rootDir?.replace(/\/$/, '') ?? 'src';

// Strict: an option this builder no longer has (`--bundle`, `--format`…) fails rather than doing nothing.
const { values } = parseArgs({
  allowNegative: true,
  options: {
    'help': { type: 'boolean', short: 'h' },
    'output': { type: 'string', short: 'o', default: tsConfig?.compilerOptions?.outDir ?? 'dist' },
    'watch': { type: 'boolean', short: 'w', default: false },
    'ignore': { type: 'string', default: (tsConfig?.exclude ?? ['**/node_modules/**']).join(',') },
    'declaration': { type: 'boolean', default: tsConfig?.compilerOptions?.declaration ?? true },
    'copy-assets': { type: 'boolean', default: false },
  },
});

if (values.help) {
  console.log(`
      Usage: package-builder [options]

      Compiles through ./tsconfig.json with TypeScript, and copies or symlinks every other file under ${sourceDirectory}.

      Options:
        --help, -h        Show this help message
        --output, -o      Output directory (default: ${values.output})
        --watch, -w       Watch for changes
        --ignore          Array of glob patterns separated by comma, for assets (default: ${values.ignore})
        --declaration     Generate declaration files (default: ${values.declaration})
        --no-declaration  Skip declaration file generation
        --copy-assets     Copy assets instead of symlinking
    `);
  process.exit(0);
}

await build({
  entryFiles: tsConfig?.include,
  outputDirectory: values.output,
  watch: values.watch,
  ignore: values.ignore.split(','),
  declaration: values.declaration,
  copyAssets: values['copy-assets'],
  sourceDirectory,
});
