import { strictEqual } from 'node:assert';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { ModuleResolver } from './module-resolution.ts';

describe('packages reached through a symlinked node_modules', () => {
  let temporaryRoot: string;

  before(async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'module-resolution-test-'));
    // A repository linking its workspace package by a relative path, plus a
    // scratch directory that borrows that whole node_modules through a symlink.
    await mkdir(join(temporaryRoot, 'repository', 'packages', 'example', 'dist'), { recursive: true });
    await mkdir(join(temporaryRoot, 'repository', 'node_modules', '@test'), { recursive: true });
    await mkdir(join(temporaryRoot, 'scratch'), { recursive: true });
    await writeFile(join(temporaryRoot, 'repository', 'packages', 'example', 'package.json'), '{"name":"@test/example","exports":"./dist/index.js"}');
    await writeFile(join(temporaryRoot, 'repository', 'packages', 'example', 'dist', 'index.js'), 'export const value = 1;');
    await symlink('../../packages/example', join(temporaryRoot, 'repository', 'node_modules', '@test', 'example'));
    await symlink('../repository/node_modules', join(temporaryRoot, 'scratch', 'node_modules'));
  });

  after(async () => {
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  // No importer: resolved from the served root, like a page sitting at it.
  async function resolveExampleFrom(servedRootPath: string): Promise<string | undefined> {
    return await new ModuleResolver(servedRootPath).resolveSpecifierToServedPath('@test/example', undefined, '/');
  }

  it('keeps a package whose link target leaves the served root on its node_modules path', async () => {
    strictEqual(await resolveExampleFrom(join(temporaryRoot, 'scratch')), '/node_modules/@test/example/dist/index.js');
  });

  it('still collapses a link target that stays inside the served root', async () => {
    strictEqual(await resolveExampleFrom(join(temporaryRoot, 'repository')), '/packages/example/dist/index.js');
  });
});

describe('packages reached through a submodule mounted outside the served root', () => {
  // An application root whose `submodules/repository` links to a sibling
  // checkout: the same package is reachable directly and through a consumer's
  // own node_modules, and both must land on one URL or the module evaluates
  // twice and customElements.define() throws on the second run.
  let temporaryRoot: string;
  let resolver: ModuleResolver;
  let consumerImporterPath: string;

  before(async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'module-resolution-mount-test-'));
    const repositoryPath = join(temporaryRoot, 'repository');
    const servedRootPath = join(temporaryRoot, 'application');
    for (const packageName of ['example', 'consumer']) {
      await mkdir(join(repositoryPath, 'packages', packageName, 'dist'), { recursive: true });
      await writeFile(join(repositoryPath, 'packages', packageName, 'package.json'), `{"name":"@test/${packageName}","exports":"./dist/index.js"}`);
      await writeFile(join(repositoryPath, 'packages', packageName, 'dist', 'index.js'), 'export const value = 1;');
    }
    // pnpm links a workspace dependency into its consumer's own node_modules.
    await mkdir(join(repositoryPath, 'packages', 'consumer', 'node_modules', '@test'), { recursive: true });
    await symlink('../../../example', join(repositoryPath, 'packages', 'consumer', 'node_modules', '@test', 'example'));
    await mkdir(join(servedRootPath, 'submodules'), { recursive: true });
    await symlink('../../repository', join(servedRootPath, 'submodules', 'repository'));
    resolver = new ModuleResolver(servedRootPath);
    consumerImporterPath = join(servedRootPath, 'submodules', 'repository', 'packages', 'consumer', 'dist', 'index.js');
  });

  after(async () => {
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  it('serves a mounted checkout package under its submodule path', async () => {
    const servedPath = await resolver.resolveSpecifierToServedPath('@test/consumer', pathToFileURL(consumerImporterPath), '/');
    strictEqual(servedPath, '/submodules/repository/packages/consumer/dist/index.js');
  });

  it('collapses a dependency linked into a consumer onto that same mounted path', async () => {
    const servedPath = await resolver.resolveSpecifierToServedPath('@test/example', pathToFileURL(consumerImporterPath), '/');
    strictEqual(servedPath, '/submodules/repository/packages/example/dist/index.js');
  });
});

describe('a shared package reachable through two mounted checkouts', () => {
  // One checkout carries its own link to a second one, so the same package is
  // reachable as `submodules/shared/...` and as `submodules/tools/submodules/shared/...`.
  // Each walk mounts what it meets, so the pairing has to outlive a single walk
  // or the package evaluates once per URL and customElements.define() throws.
  let temporaryRoot: string;
  let resolver: ModuleResolver;
  let applicationImporterPath: string;
  let toolsImporterPath: string;
  let servedRootPath: string;

  before(async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'module-resolution-shared-test-'));
    const sharedPath = join(temporaryRoot, 'shared');
    const toolsPath = join(temporaryRoot, 'tools');
    servedRootPath = join(temporaryRoot, 'application');

    await mkdir(join(sharedPath, 'packages', 'widget', 'dist'), { recursive: true });
    await writeFile(join(sharedPath, 'packages', 'widget', 'package.json'), '{"name":"@test/widget","exports":"./dist/index.js"}');
    await writeFile(join(sharedPath, 'packages', 'widget', 'dist', 'index.js'), 'export const widget = 1;');

    await mkdir(join(toolsPath, 'submodules'), { recursive: true });
    await symlink('../../shared', join(toolsPath, 'submodules', 'shared'));
    await mkdir(join(toolsPath, 'packages', 'consumer', 'dist'), { recursive: true });
    await writeFile(join(toolsPath, 'packages', 'consumer', 'package.json'), '{"name":"@test/consumer","exports":"./dist/index.js"}');
    await writeFile(join(toolsPath, 'packages', 'consumer', 'dist', 'index.js'), 'export const consumer = 1;');
    await mkdir(join(toolsPath, 'packages', 'consumer', 'node_modules', '@test'), { recursive: true });
    // The link a workspace install writes here points through the checkout's own
    // copy of the shared one, not through the application's.
    await symlink('../../../../submodules/shared/packages/widget', join(toolsPath, 'packages', 'consumer', 'node_modules', '@test', 'widget'));

    await mkdir(join(servedRootPath, 'submodules'), { recursive: true });
    await symlink('../../shared', join(servedRootPath, 'submodules', 'shared'));
    await symlink('../../tools', join(servedRootPath, 'submodules', 'tools'));
    await mkdir(join(servedRootPath, 'node_modules', '@test'), { recursive: true });
    await symlink('../../submodules/shared/packages/widget', join(servedRootPath, 'node_modules', '@test', 'widget'));
    await writeFile(join(servedRootPath, 'app.js'), 'export const app = 1;');

    resolver = new ModuleResolver(servedRootPath);
    applicationImporterPath = join(servedRootPath, 'app.js');
    toolsImporterPath = join(servedRootPath, 'submodules', 'tools', 'packages', 'consumer', 'dist', 'index.js');
  });

  after(async () => {
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  it('gives both importers the one URL', async () => {
    const fromApplication = await resolver.resolveSpecifierToServedPath('@test/widget', pathToFileURL(applicationImporterPath), '/');
    const fromTools = await resolver.resolveSpecifierToServedPath('@test/widget', pathToFileURL(toolsImporterPath), '/');
    strictEqual(fromApplication, '/submodules/shared/packages/widget/dist/index.js');
    strictEqual(fromTools, fromApplication);
  });

  // Which chain is walked first decides which path the package is adopted under,
  // so a fresh resolver meeting them the other way round must still settle on one.
  it('gives both importers the one URL whichever walk arrives first', async () => {
    const reversed = new ModuleResolver(servedRootPath);
    const fromTools = await reversed.resolveSpecifierToServedPath('@test/widget', pathToFileURL(toolsImporterPath), '/');
    const fromApplication = await reversed.resolveSpecifierToServedPath('@test/widget', pathToFileURL(applicationImporterPath), '/');
    strictEqual(fromApplication, fromTools);
  });

  // Crawl tasks run concurrently, so the two walks race for the adoption rather
  // than taking turns — a yield point between the registry lookup and its push
  // would let both adopt the target and hand back two URLs.
  it('gives both importers the one URL when the walks race', async () => {
    const concurrent = new ModuleResolver(servedRootPath);
    const [fromApplication, fromTools] = await Promise.all([
      concurrent.resolveSpecifierToServedPath('@test/widget', pathToFileURL(applicationImporterPath), '/'),
      concurrent.resolveSpecifierToServedPath('@test/widget', pathToFileURL(toolsImporterPath), '/'),
    ]);
    strictEqual(fromTools, fromApplication);
  });
});

describe('a resolver anchored somewhere other than the process working directory', () => {
  let temporaryRoot: string;
  let resolver: ModuleResolver;

  before(async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'module-resolution-root-test-'));
    await mkdir(join(temporaryRoot, 'node_modules', 'demo-package'), { recursive: true });
    await writeFile(join(temporaryRoot, 'node_modules', 'demo-package', 'package.json'), '{"name":"demo-package","main":"index.js"}');
    await writeFile(join(temporaryRoot, 'node_modules', 'demo-package', 'index.js'), 'export const demo = true;');
    await writeFile(join(temporaryRoot, 'node_modules', 'demo-package', '[id] (1).js'), 'export const demo = true;');
    await writeFile(join(temporaryRoot, 'module.js'), 'import { demo } from \'demo-package\';\n');
    await writeFile(join(temporaryRoot, 'resolving.js'), 'export const url = import.meta.resolve(\'demo-package\');\n');
    resolver = new ModuleResolver(temporaryRoot);
  });

  after(async () => {
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  // The crawl reaches the page's module, maps its bare import and enumerates the
  // installed packages — all of it against the fixture root rather than the cwd.
  it('crawls a page into an import map rooted there', async () => {
    const pageContent = '<html><head><script type="module" src="/module.js"></script></head></html>';
    const { importMap } = await resolver.buildImportMap(pageContent, '/index.html', '/');
    strictEqual(importMap.imports['demo-package'], '/node_modules/demo-package/index.js');
  });

  // The generated map is injected first, so an entry it holds beats the page's own.
  it('leaves to the page the names it maps itself and the crawl never reached', async () => {
    const pageMap = '<script type="importmap">{"imports":{"demo-package":"/vendor/demo.js"}}</script>';
    const computed = await resolver.buildImportMap(`${pageMap}<script type="module">import(name);</script>`, '/index.html', '/');
    strictEqual(computed.importMap.imports['demo-package'], undefined);
    strictEqual(computed.importMap.imports['demo-package/'], '/@resolve/demo-package/');
    const commented = await resolver.buildImportMap(`<!-- ${pageMap} --><script type="module">import(name);</script>`, '/index.html', '/');
    strictEqual(commented.importMap.imports['demo-package'], '/@resolve/demo-package');
    const reached = await resolver.buildImportMap(`${pageMap}<script type="module" src="/module.js"></script>`, '/index.html', '/');
    strictEqual(reached.importMap.imports['demo-package'], '/node_modules/demo-package/index.js', 'the module body is rewritten to this copy, so the page loads one');
  });

  // A literal `import.meta.resolve` names a module without importing it; the page
  // that reads the URL may hand it to a document with another import map (or none),
  // so the specifier is mapped and rewritten exactly like a static import.
  it('resolves a literal import.meta.resolve like an import', async () => {
    const pageContent = '<html><head><script type="module" src="/resolving.js"></script></head></html>';
    const { importMap } = await resolver.buildImportMap(pageContent, '/index.html', '/');
    strictEqual(importMap.imports['demo-package'], '/node_modules/demo-package/index.js');
    const { code: rewritten } = await resolver.rewriteModuleSpecifiers('export const url = import.meta.resolve(\'demo-package\');\n', join(temporaryRoot, 'resolving.js'), '/');
    strictEqual(rewritten, 'export const url = import.meta.resolve(\'/node_modules/demo-package/index.js\');\n');
  });

  // Each directory above a page is looked in, so a path made up in a header must not decide how many.
  it('resolves a page\'s imports from a directory that exists, inside the root', async () => {
    const madeUp = 'a/'.repeat(1000);
    for (const [pagePath, directory] of [['/', '/'], [`/${madeUp}`, '/'], [`../${madeUp}`, '/'], [`/node_modules/demo-package/${madeUp}page`, '/node_modules/demo-package/']]) {
      strictEqual((await resolver.pageDirectoryUrl(pagePath, '/')).href, pathToFileURL(join(temporaryRoot, directory)).href);
    }
  });

  // A minified bundle drops the space before a specifier's quote.
  it('rewrites minified imports, with no space before the specifier', async () => {
    const { code: rewritten } = await resolver.rewriteModuleSpecifiers('import{a as b}from"demo-package";import"demo-package";export*from"demo-package";\n', join(temporaryRoot, 'minified.js'), '/');
    strictEqual(rewritten, 'import{a as b}from"/node_modules/demo-package/index.js";import"/node_modules/demo-package/index.js";export*from"/node_modules/demo-package/index.js";\n');
  });

  it('takes no string naming a keyword for an import beside it', async () => {
    const { code: rewritten } = await resolver.rewriteModuleSpecifiers('const conditions=["import","require"];if(t==="export")import("demo-package");s="dynamic import";import{a}from"demo-package";\n', join(temporaryRoot, 'conditions.js'), '/');
    strictEqual(rewritten, 'const conditions=["import","require"];if(t==="export")import("/node_modules/demo-package/index.js");s="dynamic import";import{a}from"/node_modules/demo-package/index.js";\n');
  });

  it('reads a spaced specifier whole, brackets, parentheses and spaces included', async () => {
    const source = 'import "./(group)/[id] (1).js";import"demo-package";\n';
    strictEqual((await resolver.rewriteModuleSpecifiers(source, join(temporaryRoot, 'spaced.js'), '/')).code, 'import "./(group)/[id] (1).js";import"/node_modules/demo-package/index.js";\n');
  });

  it('reads an import.meta.resolve argument whole, spaced or not', async () => {
    const source = 'a=import.meta.resolve("demo-package/[id] (1).js");b=import.meta.resolve( "demo-package" );\n';
    strictEqual((await resolver.rewriteModuleSpecifiers(source, join(temporaryRoot, 'resolving.js'), '/')).code, 'a=import.meta.resolve("/node_modules/demo-package/%5Bid%5D%20(1).js");b=import.meta.resolve( "/node_modules/demo-package/index.js" );\n');
  });
});

describe('a dependency hoisted above the served root', () => {
  // A server started from a workspace package: the dependency sits in the
  // workspace's node_modules, above the root, so it has no served URL at all.
  let temporaryRoot: string;
  let servedRootPath: string;

  before(async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'module-resolution-hoisted-test-'));
    servedRootPath = join(temporaryRoot, 'packages', 'application');
    await mkdir(join(temporaryRoot, 'node_modules', 'hoisted-package'), { recursive: true });
    await writeFile(join(temporaryRoot, 'node_modules', 'hoisted-package', 'package.json'), '{"name":"hoisted-package","main":"index.js"}');
    await writeFile(join(temporaryRoot, 'node_modules', 'hoisted-package', 'index.js'), 'export const hoisted = true;');
    await mkdir(servedRootPath, { recursive: true });
    await writeFile(join(servedRootPath, 'module.js'), 'import { hoisted } from \'hoisted-package\';\n');
  });

  after(async () => {
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  it('leaves the bare specifier rather than emitting a file:// URL', async () => {
    const resolver = new ModuleResolver(servedRootPath);
    const importerPath = join(servedRootPath, 'module.js');
    strictEqual(await resolver.resolveSpecifierToServedPath('hoisted-package', pathToFileURL(importerPath), '/'), undefined);
    const { code: rewritten } = await resolver.rewriteModuleSpecifiers('import { hoisted } from \'hoisted-package\';\n', importerPath, '/');
    strictEqual(rewritten, 'import { hoisted } from \'hoisted-package\';\n');
    const { importMap } = await resolver.buildImportMap('<script type="module" src="/module.js"></script>', '/index.html', '/');
    strictEqual(importMap.imports['hoisted-package'], undefined);
  });
});
