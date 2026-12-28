/**
 * Module-resolution subsystem for the dev server.
 *
 * Owns everything between a bare import specifier and the URL the browser
 * loads: Node-style per-importer resolution (with a fallback for what a package
 * does not export), canonicalization of symlinked paths onto one served
 * URL, the dist→src source mapping, and per-page import-map generation with
 * an installed-package enumeration backing the /@resolve/ on-demand route.
 * Everything anchors on the served root a ModuleResolver is constructed with.
 */

import { readdir, readlink, realpath, stat } from 'fs/promises';
import { dirname, extname, join, resolve } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { type PackageFiles, resolveBareSpecifier } from './node-resolution.ts';
import { type FileVersions, TrackedFiles } from './tracked-files.ts';

const PACKAGE_EXPORT_CONDITIONS = ['browser', 'import', 'default', 'module', 'require'];

function toPosixPath(path: string): string {
  return path.replaceAll(/\\/g, '/');
}

export type PackageExportConditions = {
  [condition: string]: PackageExportValue;
};

export type PackageExportValue = PackageExportConditions | string | null;

export type PackageJson = {
  exports?: PackageExportConditions;
  main?: string;
  type?: string;
};

export function resolvePackageExportPath(
  exportValue: PackageExportValue | undefined,
  conditions = PACKAGE_EXPORT_CONDITIONS,
  fallbackToNestedValues = true,
): string | undefined {
  if (typeof exportValue === 'string') return exportValue;
  if (exportValue === null || exportValue === undefined) return undefined;

  for (const condition of conditions) {
    const resolvedPath = resolvePackageExportPath(exportValue[condition], conditions, fallbackToNestedValues);
    if (resolvedPath) return resolvedPath;
  }

  if (!fallbackToNestedValues) return undefined;

  for (const nestedExportValue of Object.values(exportValue)) {
    const resolvedPath = resolvePackageExportPath(nestedExportValue, conditions);
    if (resolvedPath) return resolvedPath;
  }

  return undefined;
}

// The sources a file under `dist/` can be served from, the preferred one first.
function sourceFilePathCandidates(filePath: string): string[] {
  if (!filePath.includes('/dist/')) return [];

  const sourceBaseFilePath = filePath.replace(/\/dist\/(?!.*\/dist\/)/, '/src/');
  const candidates = [sourceBaseFilePath];

  if (filePath.endsWith('.js')) {
    candidates.unshift(sourceBaseFilePath.replace(/\.js$/, '.ts'));
  }

  return candidates;
}

export async function getSourceFilePath(filePath: string): Promise<string | undefined> {
  for (const sourceFilePathCandidate of sourceFilePathCandidates(filePath)) {
    const sourceFileMetadata = await stat(sourceFilePathCandidate).catch(() => null);
    if (sourceFileMetadata?.isFile()) {
      return sourceFilePathCandidate;
    }
  }

  return undefined;
}

/**
 * Map a link target that left the served root back onto the path an earlier
 * kept link already mounts it at, or undefined when no mount contains it. The
 * longest matching mount wins, so a checkout mounted inside another one
 * resolves to the most specific served path.
 */
function servedPathWithinAdoptedMount(adoptedMounts: Array<{ targetPath: string; servedPath: string }>, targetPath: string): string | undefined {
  let bestMount: { targetPath: string; servedPath: string } | undefined;
  for (const mount of adoptedMounts) {
    if (targetPath !== mount.targetPath && !targetPath.startsWith(`${mount.targetPath}/`)) continue;
    if (bestMount === undefined || mount.targetPath.length > bestMount.targetPath.length) bestMount = mount;
  }
  return bestMount === undefined ? undefined : `${bestMount.servedPath}${targetPath.slice(bestMount.targetPath.length)}`;
}

/**
 * Resolve a bare specifier Node finds no file for: a subpath its package does not export, or an
 * export whose file is only there under another condition. Undefined when neither the file nor the
 * source it would be served from exists.
 */
async function resolveUnexportedSpecifier(specifier: string, parentUrl: URL, files: PackageFiles): Promise<URL | undefined> {
  const segments = specifier.split('/');
  const packageName = specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
  const subPath = specifier.slice(packageName.length + 1);

  let packageJsonUrl: URL;
  let packageJsonContent: string | undefined;
  let directoryUrl = new URL('.', parentUrl);
  while (true) {
    packageJsonUrl = new URL(`node_modules/${packageName}/package.json`, directoryUrl);
    packageJsonContent = await files.read(fileURLToPath(packageJsonUrl));
    if (packageJsonContent !== undefined) break;
    const parentDirectoryUrl = new URL('..', directoryUrl);
    if (parentDirectoryUrl.href === directoryUrl.href) return undefined;
    directoryUrl = parentDirectoryUrl;
  }

  const packageJson = JSON.parse(packageJsonContent) as PackageJson;
  const rootExport = typeof packageJson.exports === 'string' ? packageJson.exports : packageJson.exports?.['.'];
  const relativePath = subPath
    ? resolvePackageExportPath(packageJson.exports?.[`./${subPath}`]) ?? subPath
    : resolvePackageExportPath(rootExport) ?? packageJson.main ?? 'index.js';

  const moduleUrl = new URL(relativePath, packageJsonUrl);
  return await files.isLoadable(moduleUrl) ? moduleUrl : undefined;
}

/** The files a build resolves its imports from: a module not built yet is served from its source. */
class ServedFiles extends TrackedFiles implements PackageFiles {
  async isLoadable(url: URL): Promise<boolean> {
    const path = toPosixPath(fileURLToPath(url));
    for (const candidate of [...sourceFilePathCandidates(path), path]) {
      if ((await this.track(candidate)).isFile) return true;
    }
    return false;
  }

  // Looked for in the directory that holds it first: where that is missing, as in most of the
  // directories above a module, every package looked for there shares the one look.
  async isDirectory(path: string): Promise<boolean> {
    return (await this.track(dirname(path))).isDirectory && (await this.track(path)).isDirectory;
  }
}

export type ImportMap = {
  imports: { [specifier: string]: string };
  scopes?: { [scopePrefix: string]: { [specifier: string]: string } };
};

export type ImportMapBuildResult = {
  importMap: ImportMap;
  /**
   * Every file that shaped the map, besides the page: the crawled module sources, the
   * node_modules directories enumerated for the installed-package fallback, and what the
   * imports were resolved from. Callers can cache the map while `areUpToDate` says they are unchanged,
   * instead of re-crawling the graph.
   */
  versions: FileVersions;
};

// Static imports, re-exports, literal dynamic imports and `import.meta.resolve('…')`
// with a literal: the last names a module a page hands to another document (an
// injected script, a worker), so it needs a map entry and a rewrite like an import.
// A specifier after a space or `(`, or in `import.meta.resolve(…)`, is read whole, as
// written; one a minifier set right against its keyword holds nothing a statement would
// (no space, `;`, `,`, parenthesis or brace), and the keyword is no string's:
// `"import";import"x"` names `x` once, never `;import`. A string something is added to
// (`import('package/' + name)`, or `.concat(name)`) is the start of a specifier, not one.
const IMPORT_KEYWORD = String.raw`(?<!['"\`\w$.])(?:\bimport\b|\bexport\b)(?:[{\s\w,*$}]*?from)?`;
const IMPORT_STATEMENT_REGEX = new RegExp(String.raw`(?:\bimport\.meta\.resolve\s*\(\s*|${IMPORT_KEYWORD}[\s(]+)(['"])((?:(?!\1).)*?)\1(?!\s*[+.])|${IMPORT_KEYWORD}(['"])([^'"\s;,(){}]*)\3`, 'dg');
// Which of the regex's two forms named the specifier: its capture group.
function specifierGroup(match: RegExpMatchArray): number {
  return match[2] === undefined ? 4 : 2;
}
const MODULE_SCRIPT_REGEX = /(<script\b[^>]*\btype\s*=\s*(?:["']module["']|module(?=[\s>]))[^>]*>)([\s\S]*?)<\/script>/gi;
// Comments and scripts, whichever opens first, so neither is looked for inside the other.
const COMMENT_OR_SCRIPT_REGEX = /<!--(?:-?>|[\s\S]*?-->)|<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const IMPORT_MAP_TYPE_REGEX = /\btype\s*=\s*(?:["']importmap["']|importmap(?=\s|$))/i;

// The specifiers a page's own import maps give an address to. A map that does not
// parse gives none, in the browser as here.
function pageMappedSpecifiers(htmlContent: string): Set<string> {
  return new Set(Array.from(htmlContent.matchAll(COMMENT_OR_SCRIPT_REGEX)).flatMap(([, attributes, content]) => {
    if (!attributes || !IMPORT_MAP_TYPE_REGEX.test(attributes)) return [];
    try {
      return Object.keys((JSON.parse(content) as Partial<ImportMap>).imports ?? {});
    }
    catch {
      return [];
    }
  }));
}

const CRAWLABLE_EXTENSIONS = new Set(['.js', '.mjs', '.ts']);
// Shared specifier classification — the import-map crawl and the module-body
// rewrite must agree on what counts as a bare specifier.
const RELATIVE_SPECIFIER_REGEX = /^[./]/;
// A full URL (node:, data:, https:, …), or a `package/` prefix: neither names a module to resolve.
const UNRESOLVED_SPECIFIER_REGEX = /^[a-z][a-z0-9+.-]*:|\/$/i;

// Dummy origin for resolving relative specifiers against served paths.
const SERVED_PATH_BASE = 'http://internal';

// Strip a mount prefix (e.g. `/app`) from a request path, preserving any query
// string, so file serving and proxy rules work off the origin root. Returns the
// path unchanged when it doesn't fall under the prefix (or no base is set).
export function stripBasePrefix(path: string, basePrefix: string): string {
  if (!basePrefix) return path;
  const queryIndex = path.indexOf('?');
  const pathOnly = queryIndex === -1 ? path : path.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : path.slice(queryIndex);
  if (pathOnly === basePrefix || pathOnly.startsWith(`${basePrefix}/`)) {
    return (pathOnly.slice(basePrefix.length) || '/') + query;
  }
  return path;
}

/**
 * Resolves modules against one served root.
 *
 * Every method anchors on the directory handed to the constructor, so a server
 * started with a `rootPath` elsewhere resolves against the tree it actually
 * serves. The per-call `servedRoot` argument is a different thing: the URL
 * prefix that same tree is mounted under (`/` or `/mounted/app/`).
 */
export class ModuleResolver {
  /** The served root as an absolute posix path, without a trailing slash. */
  readonly rootDirectory: string;
  // The same root shaped for prefix tests and slices: as a path with a
  // trailing slash, and as the directory URL every module URL inside it shares.
  readonly #rootPrefix: string;
  readonly #rootUrl: URL;
  // Mounts survive the walk that discovered them: a target is reached through a
  // different link chain on every walk, so adopting it afresh each time gives one
  // package several served URLs. See #canonicalizeModuleUrl.
  // Known limitation: unlike responseCache, this is never invalidated, so a link
  // repointed while the server runs keeps its first served path until a restart.
  readonly #adoptedMounts: Array<{ targetPath: string; servedPath: string }> = [];

  constructor(rootPath: string) {
    this.rootDirectory = toPosixPath(resolve(rootPath));
    this.#rootPrefix = `${this.rootDirectory}/`;
    this.#rootUrl = pathToFileURL(this.#rootPrefix);
  }

  /**
   * Collapse a resolved module URL onto one canonical served URL.
   *
   * Browsers deduplicate ES modules by URL, so the same package reached through
   * different node_modules symlinks (pnpm links dependencies per consuming
   * package) would evaluate once per URL, and side effects like
   * customElements.define() would throw on the second evaluation. Resolve
   * symlinks component by component, like Node's --preserve-symlinks traversal,
   * keeping a link as-is when its target leaves the served root (e.g. a
   * submodule symlink to a sibling checkout) — a plain realpath would escape
   * the root there.
   */
  async #canonicalizeModuleUrl(moduleUrl: URL): Promise<URL> {
    if (!moduleUrl.href.startsWith(this.#rootUrl.href)) return moduleUrl;

    const modulePath = toPosixPath(fileURLToPath(moduleUrl));
    let remainingComponents = modulePath.slice(this.#rootPrefix.length).split('/');
    let currentPath = this.rootDirectory;
    // The path a kept link sits at becomes the served location of everything
    // under its target: `submodules/<name>` mounts a whole sibling checkout.
    // Recording that pairing lets a deeper link into the same checkout — pnpm
    // links every workspace dependency into its consumer's own node_modules, so
    // one package is reachable through several such chains — collapse back onto
    // the mounted path instead of staying a distinct URL and evaluating a second
    // time. Without it only the outermost link is kept and nothing below it
    // collapses, because every target down there leaves the root as well.
    // The registry is kept on the instance rather than per walk: a checkout that
    // carries its own copy of a shared package mounts that package under itself,
    // and a walk that started elsewhere would otherwise mount the same target a
    // second time under a different served path.
    // Bounds total symlink follows so link cycles cannot loop forever.
    let symlinkHopBudget = 40;
    while (remainingComponents.length > 0) {
      const pathComponent = remainingComponents.shift()!;
      const candidatePath = `${currentPath}/${pathComponent}`;
      const symlinkTarget = symlinkHopBudget > 0 ? await readlink(candidatePath).catch(() => null) : null;
      if (symlinkTarget === null) {
        currentPath = candidatePath;
        continue;
      }
      symlinkHopBudget--;
      // Resolve the target against the directory that physically holds the link,
      // not the walked-to path: an ancestor component may itself be a symlink
      // leaving the served root (a scratch directory whose node_modules links
      // into a repository), and a relative target rebased on that path would
      // land back inside the root on a file that does not exist.
      const realCurrentPath = await realpath(currentPath).catch(() => currentPath);
      const resolvedTargetPath = toPosixPath(resolve(realCurrentPath, symlinkTarget));
      let servedTargetPath = resolvedTargetPath;
      if (!`${resolvedTargetPath}/`.startsWith(this.#rootPrefix)) {
        // Walks run concurrently, so this lookup and its push must stay one
        // synchronous span: an await between them lets two walks both find the
        // registry empty and adopt the same target under two served paths.
        const mountedPath = servedPathWithinAdoptedMount(this.#adoptedMounts, resolvedTargetPath);
        if (mountedPath === undefined) this.#adoptedMounts.push({ targetPath: resolvedTargetPath, servedPath: candidatePath });
        // No mount covers the target, or this link is the mount itself — the walk
        // has nowhere in-root to collapse onto, so keep the link as the URL.
        if (mountedPath === undefined || mountedPath === candidatePath) {
          currentPath = candidatePath;
          continue;
        }
        servedTargetPath = mountedPath;
      }
      // Re-walk the in-root target from the served root so symlinks inside the
      // adopted portion collapse too (e.g. a package reached through a nested
      // submodule chain must land on the same URL as the direct submodule path).
      remainingComponents = [...servedTargetPath.slice(this.#rootPrefix.length).split('/'), ...remainingComponents];
      currentPath = this.rootDirectory;
    }
    return pathToFileURL(currentPath);
  }

  // Map a browser-visible path to the file that would be served for it (a
  // `dist/*` request is answered from `src/*` when that source exists).
  async servedPathToSourcePath(servedPath: string, servedRoot: string): Promise<string> {
    const diskPath = join(this.rootDirectory, stripBasePrefix(servedPath, servedRoot.slice(0, -1)));
    return await getSourceFilePath(diskPath) ?? diskPath;
  }

  async #resolveAsNode(specifier: string, importerUrl: URL, files: ServedFiles): Promise<URL | undefined> {
    // The /@resolve/ route passes on a relative one too.
    const url = RELATIVE_SPECIFIER_REGEX.test(specifier)
      ? new URL(specifier, importerUrl)
      : await resolveBareSpecifier(specifier, importerUrl, files);
    // A builtin is no file, and no other package stands in for it.
    return url && (url.protocol === 'node:' || await files.isLoadable(url)) ? url : undefined;
  }

  // Resolve a bare specifier from a parent module to its canonical served path,
  // or undefined when it cannot be resolved. A specifier with no page of its own
  // to resolve from (the /@resolve/ route reached without a referer) passes no
  // parent and is resolved from the served root. One build passes its files, to
  // track what the result depends on, and a memo, which collapses repeat
  // canonicalizations of the same resolved URL.
  async resolveSpecifierToServedPath(
    specifier: string,
    parentUrl: URL | undefined,
    servedRoot: string,
    files = new ServedFiles(),
    canonicalServedPaths?: Map<string, Promise<string>>,
  ): Promise<string | undefined> {
    const importerUrl = parentUrl ?? this.#rootUrl;
    let moduleUrl: URL | undefined;
    try {
      moduleUrl = await this.#resolveAsNode(specifier, importerUrl, files) ?? await resolveUnexportedSpecifier(specifier, importerUrl, files);
    }
    catch {
      // Nothing resolves through a package.json that cannot be read, half-written by an
      // install, or to a path no file can have (an encoded slash).
    }
    // A module outside the root (a dependency hoisted above it) has no served
    // URL; its file:// href would only fail in the browser as an opaque
    // "Failed to fetch dynamically imported module".
    if (!moduleUrl?.href.startsWith(this.#rootUrl.href)) return undefined;

    let servedPathPromise = canonicalServedPaths?.get(moduleUrl.href);
    if (!servedPathPromise) {
      // Arrow replacer so `$`-sequences in servedRoot are treated literally, not
      // as String.replace special patterns ($&, $', …).
      servedPathPromise = this.#canonicalizeModuleUrl(moduleUrl)
        .then(async (canonicalUrl) => {
          // Tracks the file itself as well: moved behind a link, it keeps its version there.
          await files.isLoadable(canonicalUrl);
          return canonicalUrl.href.replace(this.#rootUrl.href, () => servedRoot);
        });
      canonicalServedPaths?.set(moduleUrl.href, servedPathPromise);
    }
    return servedPathPromise;
  }

  /**
   * The directory a page's imports resolve from, by the path it was requested at: the nearest
   * there is, since a client-side route names none, and a made-up path could be any length.
   */
  async pageDirectoryUrl(pageServedPath: string, servedRoot: string): Promise<URL> {
    const pagePath = toPosixPath(await this.servedPathToSourcePath(pageServedPath, servedRoot));
    if (!pagePath.startsWith(this.#rootPrefix)) return this.#rootUrl;
    let directory = this.rootDirectory;
    // From the root down: a made-up path costs one look past what is there, whatever its length.
    for (const name of pagePath.slice(this.#rootPrefix.length).split('/').slice(0, -1)) {
      if (!(await stat(`${directory}/${name}`).catch(() => null))?.isDirectory()) break;
      directory += `/${name}`;
    }
    return pathToFileURL(`${directory}/`);
  }

  // Quoted by JSON.stringify: the /@resolve/ route passes on what a request asked for.
  logUnresolvable(specifier: string, importer: string): void {
    console.log(`Unresolvable specifier ${JSON.stringify(specifier)} imported from ${importer} within the served root ${this.rootDirectory}`);
  }

  /**
   * Rewrite the bare import specifiers in a served ES module to the canonical
   * served URLs they resolve to, so module resolution no longer depends on the
   * page's import map.
   *
   * Import maps are never applied to Web Workers, so a module worker's bare
   * imports (e.g. `import { Signal } from '@damienmortini/signal'`) are
   * unresolvable through the map the way a main-thread module's are. Resolving
   * them in the module body — from the importer's own location, exactly like the
   * import-map crawl does — makes the same module load in a worker too. Relative
   * specifiers and full URLs (node:, data:, https:, …) are left untouched, and an
   * unresolvable bare specifier is left as-is so the browser error still names it, and
   * `isResolved` is then false: installing the package changes the result, not the content.
   * So does moving one: `versions` holds the files the others were resolved from.
   */
  async rewriteModuleSpecifiers(
    content: string,
    importerSourceFilePath: string,
    servedRoot: string,
  ): Promise<{ code: string; isResolved: boolean; versions: FileVersions }> {
    let isResolved = true;
    const files = new ServedFiles();
    const parentUrl = pathToFileURL(importerSourceFilePath);
    const canonicalServedPaths = new Map<string, Promise<string>>();
    const replacements = await Promise.all(
      Array.from(content.matchAll(IMPORT_STATEMENT_REGEX), async (match) => {
        const group = specifierGroup(match);
        const specifier = match[group]!;
        if (RELATIVE_SPECIFIER_REGEX.test(specifier) || UNRESOLVED_SPECIFIER_REGEX.test(specifier)) return undefined;
        const servedModulePath = await this.resolveSpecifierToServedPath(specifier, parentUrl, servedRoot, files, canonicalServedPaths);
        if (!servedModulePath) {
          this.logUnresolvable(specifier, importerSourceFilePath);
          isResolved = false;
          return undefined;
        }
        // Splice only the specifier span, leaving the surrounding syntax intact.
        const [start, end] = match.indices![group]!;
        // A URL leaves an apostrophe as it is, and it would end the string.
        return { start, end, text: servedModulePath.replaceAll('\'', '\\\'') };
      }),
    );
    // matchAll yields matches in source order, so the splices are already sorted.
    const splices = replacements.filter(replacement => replacement !== undefined);
    if (!splices.length) return { code: content, isResolved, versions: files.versions };
    let result = '';
    let cursor = 0;
    for (const { start, end, text } of splices) {
      result += content.slice(cursor, start) + text;
      cursor = end;
    }
    return { code: result + content.slice(cursor), isResolved, versions: files.versions };
  }

  /**
   * Build an import map for an HTML page by crawling its module graph.
   *
   * The injected map is what resolves bare specifiers in inline module scripts
   * and computed dynamic imports (via /@resolve/); static specifiers in served
   * module bodies are rewritten server-side by rewriteModuleSpecifiers instead,
   * which is the only mechanism that reaches workers — they never receive the
   * page's map. Each module's bare imports are
   * resolved from that module's own location like Node does — pnpm does not
   * hoist transitive dependencies of linked packages into the served root's
   * node_modules — and canonicalized so every package maps to exactly one URL
   * (browsers deduplicate modules by URL). If the same specifier resolves to a
   * different target from some importer, that resolution is scoped to the
   * importer's directory.
   */
  async buildImportMap(htmlContent: string, pageServedPath: string, servedRoot: string): Promise<ImportMapBuildResult> {
    const importMap: ImportMap = { imports: {} };
    const scopes: { [scopePrefix: string]: { [specifier: string]: string } } = {};
    const visitedModulePaths = new Set<string>();
    const visitedSourceDirectories = new Set<string>();
    const files = new ServedFiles();
    const pageSourceFilePath = await this.servedPathToSourcePath(pageServedPath, servedRoot);
    // Many modules import the same package; canonicalize each resolved URL once.
    const canonicalServedPaths = new Map<string, Promise<string>>();
    const mappedSpecifiers = pageMappedSpecifiers(htmlContent);

    // Each module crawls its imports concurrently and settles once they have, so
    // total crawl time tracks the longest import chain rather than the module
    // count, and awaiting the page's own scripts awaits the whole graph. A module
    // already visited is awaited by whoever reached it first.
    const crawl = async (specifier: string, importerBaseUrl: URL): Promise<void> => {
      const servedModulePath = URL.parse(specifier, importerBaseUrl)?.pathname;
      if (!servedModulePath || !CRAWLABLE_EXTENSIONS.has(extname(servedModulePath))) return;
      if (visitedModulePaths.has(servedModulePath)) return;
      visitedModulePaths.add(servedModulePath);
      await crawlModule(servedModulePath);
    };

    const crawlModule = async (servedModulePath: string): Promise<void> => {
      const sourceFilePath = await this.servedPathToSourcePath(servedModulePath, servedRoot);
      await files.track(sourceFilePath);
      visitedSourceDirectories.add(toPosixPath(dirname(sourceFilePath)));
      const content = await files.read(sourceFilePath).catch(() => undefined);
      if (content === undefined) return;
      await collectImports(content, sourceFilePath, servedModulePath);
    };

    const collectImports = async (content: string, importerSourceFilePath: string, importerServedPath: string): Promise<void> => {
      const importerBaseUrl = new URL(importerServedPath, SERVED_PATH_BASE);
      const parentUrl = pathToFileURL(importerSourceFilePath);
      await Promise.all(Array.from(content.matchAll(IMPORT_STATEMENT_REGEX), async (match) => {
        const specifier = match[specifierGroup(match)]!;
        if (UNRESOLVED_SPECIFIER_REGEX.test(specifier)) return;
        if (RELATIVE_SPECIFIER_REGEX.test(specifier)) {
          await crawl(specifier, importerBaseUrl);
          return;
        }
        const servedModulePath = await this.resolveSpecifierToServedPath(specifier, parentUrl, servedRoot, files, canonicalServedPaths);
        // Leave an unresolvable specifier out of the map so the browser error
        // names the real specifier. A module's own are logged when it is served
        // (rewriteModuleSpecifiers); an inline script's are only ever seen here.
        if (!servedModulePath) {
          const isMappedByPage = [...mappedSpecifiers].some(mapped => specifier === mapped || (mapped.endsWith('/') && specifier.startsWith(mapped)));
          if (importerServedPath === pageServedPath && !isMappedByPage) this.logUnresolvable(specifier, importerServedPath);
          return;
        }
        const mappedPath = importMap.imports[specifier];
        if (mappedPath === undefined) {
          importMap.imports[specifier] = servedModulePath;
        }
        else if (mappedPath !== servedModulePath) {
          // Each importer records its own resolution, so whichever target wins
          // the top-level entry, the others stay correct through their scope.
          const scopePrefix = new URL('.', importerBaseUrl).pathname;
          (scopes[scopePrefix] ??= {})[specifier] = servedModulePath;
        }
        await crawl(servedModulePath, importerBaseUrl);
      }));
    };

    const pageBaseUrl = new URL(pageServedPath, SERVED_PATH_BASE);
    const scriptCrawls: Promise<void>[] = [];
    for (const scriptMatch of htmlContent.matchAll(MODULE_SCRIPT_REGEX)) {
      const sourceAttribute = scriptMatch[1].match(/(?<![\w.-])src\s*=\s*(?:["']([^"']+)["']|([^\s"'>]+))/i);
      if (sourceAttribute) {
        scriptCrawls.push(crawl(sourceAttribute[1] ?? sourceAttribute[2], pageBaseUrl));
      }
      else {
        scriptCrawls.push(collectImports(scriptMatch[2], pageSourceFilePath, pageServedPath));
      }
    }
    if (!scriptCrawls.length) return { importMap, versions: files.versions };

    await Promise.all(scriptCrawls);

    // Import maps have no fallback for unmapped bare specifiers — a dynamic
    // import() of a computed name throws before any network request unless the
    // name is a map key. So every package name installed along the crawled
    // modules' node_modules chains gets an entry; names the crawl did not
    // already map point at the /@resolve/ route, which resolves them
    // server-side at import time. Intentional boundary: a module reached only
    // through /@resolve/ was never crawled, so names visible solely from its
    // own non-hoisted node_modules are not enumerated. A name the page maps
    // itself needs no fallback, and this map, injected first, would win over it.
    visitedSourceDirectories.add(toPosixPath(dirname(pageSourceFilePath)));
    const nodeModulesDirectories = new Set<string>();
    for (const sourceDirectory of visitedSourceDirectories) {
      let currentDirectory = sourceDirectory;
      while (`${currentDirectory}/`.startsWith(this.#rootPrefix)) {
        nodeModulesDirectories.add(`${currentDirectory}/node_modules`);
        currentDirectory = dirname(currentDirectory);
      }
    }
    const installedPackageNames = new Set<string>();
    await Promise.all(Array.from(nodeModulesDirectories, async (nodeModulesDirectory) => {
      await files.track(nodeModulesDirectory);
      const entryNames = await readdir(nodeModulesDirectory).catch((): string[] => []);
      await Promise.all(entryNames.map(async (entryName) => {
        if (entryName.startsWith('.')) return;
        if (entryName.startsWith('@')) {
          const scopeDirectory = `${nodeModulesDirectory}/${entryName}`;
          await files.track(scopeDirectory);
          for (const scopedName of await readdir(scopeDirectory).catch((): string[] => [])) {
            if (!scopedName.startsWith('.')) installedPackageNames.add(`${entryName}/${scopedName}`);
          }
        }
        else {
          installedPackageNames.add(entryName);
        }
      }));
    }));
    for (const packageName of installedPackageNames) {
      // Subpath imports (`package/sub`) route through the resolver too.
      for (const name of [packageName, `${packageName}/`]) {
        if (!mappedSpecifiers.has(name)) importMap.imports[name] ??= `${servedRoot}@resolve/${name}`;
      }
    }

    if (Object.keys(scopes).length) importMap.scopes = scopes;
    return { importMap, versions: files.versions };
  }
}
