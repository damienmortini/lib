import { strictEqual } from 'node:assert';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { type PackageFiles, resolveBareSpecifier } from './node-resolution.ts';

// The files there are, by path: a package.json by what it holds, the others empty.
type Files = { [path: string]: object | '' };

function packageFiles(files: Files): PackageFiles {
  return {
    read: async path => files[path] && JSON.stringify(files[path]),
    isDirectory: async path => Object.keys(files).some(file => file.startsWith(path)),
    isLoadable: async url => files[fileURLToPath(url)] === '',
  };
}

// What `specifier` names from /app/source/importer.js, as a path.
async function resolveFrom(files: Files, specifier: string): Promise<string | undefined> {
  const url = await resolveBareSpecifier(specifier, new URL('file:///app/source/importer.js'), packageFiles(files));
  return url && decodeURIComponent(url.pathname);
}

function describeCases(title: string, files: Files, expected: { [specifier: string]: string | undefined }): void {
  describe(title, () => {
    for (const [specifier, path] of Object.entries(expected)) {
      it(`${specifier} is ${path}`, async () => strictEqual(await resolveFrom(files, specifier), path));
    }
  });
}

describeCases('exports', {
  '/node_modules/package/package.json': {
    exports: {
      '.': { types: './index.d.ts', require: './index.cjs', import: { browser: './browser.js', default: './index.js' } },
      './array': ['not-relative.js', { require: './array.cjs' }, './array.js'],
      './*': './any/*.js',
      './features/*': './features/*.js',
      './features/*.css': './styles/*.css',
      './features/exact': './exact.js',
      './features/private/*': null,
      './required': { require: './required.cjs' },
    },
  },
}, {
  'package': '/node_modules/package/index.js',
  'package/array': '/node_modules/package/array.js',
  'package/other': '/node_modules/package/any/other.js',
  'package/features/one/two': '/node_modules/package/features/one/two.js',
  'package/features/one.css': '/node_modules/package/styles/one.css',
  'package/features/exact': '/node_modules/package/exact.js',
  'package/features/private/one': undefined,
  'package/required': undefined,
});

describeCases('a target outside its package', {
  '/node_modules/package/package.json': {
    exports: {
      './climbing': './../other/index.js',
      './encoded': './%2e%2e/other/index.js',
      './nested': './node_modules/other/index.js',
      './absolute': '/etc/index.js',
      './bare': 'other',
      './*': './files/*',
    },
  },
  '/node_modules/other/package.json': {},
  '/node_modules/other/index.js': '',
}, {
  'package/climbing': undefined,
  'package/encoded': undefined,
  'package/nested': undefined,
  'package/absolute': undefined,
  'package/bare': undefined,
  'package/../../other/index.js': undefined,
  'package/one/%2e%2e/%2e%2e/index.js': undefined,
  'package/node_modules/other/index.js': undefined,
});

describeCases('imports, and a package importing itself', {
  '/app/package.json': {
    name: 'application',
    exports: { './own': './own.js' },
    imports: { '#own': './own.js', '#files/*': './files/*.js', '#package': { import: 'package/sub' }, '#climbing': '../other.js', '#again': '#own' },
  },
  '/node_modules/application/package.json': { exports: './installed.js' },
  '/node_modules/package/package.json': { exports: { './sub': './sub.js' } },
}, {
  '#own': '/app/own.js',
  '#files/one/two': '/app/files/one/two.js',
  '#package': '/node_modules/package/sub.js',
  '#climbing': undefined,
  '#again': undefined,
  '#missing': undefined,
  'application/own': '/app/own.js',
  'application': undefined,
});

describeCases('a package without exports, the nearest first', {
  '/app/node_modules/near/package.json': { main: 'near.js' },
  '/app/node_modules/near/near.js': '',
  '/node_modules/near/package.json': { main: 'far.js' },
  '/node_modules/near/far.js': '',
  '/node_modules/extension/package.json': { main: './library/main' },
  '/node_modules/extension/library/main.js': '',
  '/node_modules/extension/index.js': '',
  '/node_modules/directory/package.json': { main: 'library' },
  '/node_modules/directory/library/index.js': '',
  '/node_modules/missing-main/package.json': { main: 'gone.js' },
  '/node_modules/missing-main/index.js': '',
  '/node_modules/@scope/bare/index.js': '',
}, {
  'near': '/app/node_modules/near/near.js',
  'extension': '/node_modules/extension/library/main.js',
  'extension/library/main.js': '/node_modules/extension/library/main.js',
  'directory': '/node_modules/directory/library/index.js',
  'missing-main': '/node_modules/missing-main/index.js',
  '@scope/bare': '/node_modules/@scope/bare/index.js',
  'not-installed': undefined,
  '@scope': undefined,
});

// An installed package belongs to itself, never to the application around node_modules.
it('looks for the package a module belongs to no further than node_modules', async () => {
  const files = packageFiles({ '/app/package.json': { name: 'application', exports: './own.js', imports: { '#own': './own.js' } } });
  const importerUrl = new URL('file:///app/node_modules/package/index.js');
  strictEqual(await resolveBareSpecifier('#own', importerUrl, files), undefined);
  strictEqual(await resolveBareSpecifier('application', importerUrl, files), undefined);
});
