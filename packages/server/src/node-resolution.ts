/**
 * Resolves a bare specifier to the URL Node would load for it, from the packages as they are
 * now: Node, and the libraries that follow it, read each package.json once per process, and so
 * keep the addresses of files that have moved since.
 *
 * https://nodejs.org/api/esm.html#resolution-algorithm-specification
 */

import { isBuiltin } from 'module';
import { fileURLToPath } from 'url';

const CONDITIONS = new Set(['module', 'import', 'default']);
// `package` or `@scope/package`, then the subpath.
const BARE_SPECIFIER_REGEX = /^((?:@[^/\\%]+\/)?[^./\\%][^/\\%]*)(\/.*)?$/;
// A target must stay in its package.
const INVALID_SEGMENT_REGEX = /(?:^|[\\/])(?:\.\.?|node_modules)(?:[\\/]|$)/i;

type Target = string | null | Target[] | { [condition: string]: Target };
type TargetsByKey = { [key: string]: Target };
type Package = { url: URL; name?: string; main?: string; exports?: Target; imports?: TargetsByKey };

/** How the packages are read. */
export interface PackageFiles {
  /** The content of a file, undefined when it is not there. */
  read(path: string): Promise<string | undefined>;
  isDirectory(path: string): Promise<boolean>;
  /** Whether a module can be loaded from a URL, its file there or not. */
  isLoadable(url: URL): Promise<boolean>;
}

async function readPackage(directoryUrl: URL, files: PackageFiles): Promise<Package | undefined> {
  const url = new URL('package.json', directoryUrl);
  const content = await files.read(fileURLToPath(url));
  return content === undefined ? undefined : { ...JSON.parse(content) as Omit<Package, 'url'>, url };
}

function parentDirectory(directoryUrl: URL): URL | undefined {
  const parentUrl = new URL('..', directoryUrl);
  return parentUrl.href === directoryUrl.href ? undefined : parentUrl;
}

// The package a module belongs to.
async function findPackageScope(moduleUrl: URL, files: PackageFiles): Promise<Package | undefined> {
  let directoryUrl: URL | undefined = new URL('.', moduleUrl);
  while (directoryUrl && !directoryUrl.pathname.endsWith('/node_modules/')) {
    const scope = await readPackage(directoryUrl, files);
    if (scope) return scope;
    directoryUrl = parentDirectory(directoryUrl);
  }
  return undefined;
}

// The entry of an `exports` or `imports` a key matches, and what its `*` stands for: the key
// itself first, then the pattern with the longest start, then the longest one.
function matchTarget(targets: TargetsByKey, key: string): { target: Target; wildcard?: string } | undefined {
  if (Object.hasOwn(targets, key) && !key.includes('*')) return { target: targets[key] };
  const [best] = Object.keys(targets)
    .map(pattern => ({ pattern, parts: pattern.split('*') }))
    .filter(({ pattern, parts: [start, end] }) => pattern.split('*').length === 2 && key.length >= pattern.length && key.startsWith(start) && key.endsWith(end))
    .sort((first, second) => second.parts[0].length - first.parts[0].length || second.pattern.length - first.pattern.length);
  return best && { target: targets[best.pattern], wildcard: key.slice(best.parts[0].length, key.length - best.parts[1].length) };
}

// Undefined where no condition applies, so that the next one is tried; null where the package says no.
async function resolveTarget(target: Target, wildcard: string | undefined, packageUrl: URL, isImport: boolean, files: PackageFiles): Promise<URL | null | undefined> {
  if (target === null) return null;
  if (typeof target === 'string') {
    const path = wildcard === undefined ? target : target.replaceAll('*', () => wildcard);
    if (path.startsWith('./')) {
      return INVALID_SEGMENT_REGEX.test(decodeURIComponent(path.slice(2))) ? undefined : new URL(path, packageUrl);
    }
    // Only an import can name another package.
    return isImport && !path.startsWith('#') ? await resolvePackageSpecifier(path, packageUrl, files) : undefined;
  }
  if (Array.isArray(target)) {
    for (const candidate of target) {
      const url = await resolveTarget(candidate, wildcard, packageUrl, isImport, files);
      if (url) return url;
    }
    return null;
  }
  for (const [condition, candidate] of Object.entries(target)) {
    if (!CONDITIONS.has(condition)) continue;
    const url = await resolveTarget(candidate, wildcard, packageUrl, isImport, files);
    if (url !== undefined) return url;
  }
  return undefined;
}

async function resolveExport({ exports, url }: Package, subpath: string, files: PackageFiles): Promise<URL | null | undefined> {
  const isMainOnly = typeof exports === 'string' || Array.isArray(exports) || !Object.keys(exports!).some(key => key.startsWith('.'));
  const match = matchTarget(isMainOnly ? { '.': exports! } : exports as TargetsByKey, subpath);
  return match && await resolveTarget(match.target, match.wildcard, url, false, files);
}

async function resolveMain({ main, url }: Package, files: PackageFiles): Promise<URL | undefined> {
  const candidates = [...main ? ['', '.js', '.json', '.node', '/index.js', '/index.json', '/index.node'].map(ending => `./${main}${ending}`) : [], './index.js', './index.json', './index.node'];
  for (const candidate of candidates) {
    const candidateUrl = new URL(candidate, url);
    if (await files.isLoadable(candidateUrl)) return candidateUrl;
  }
  return undefined;
}

async function resolvePackageSpecifier(specifier: string, parentUrl: URL, files: PackageFiles): Promise<URL | null | undefined> {
  if (isBuiltin(specifier)) return new URL(specifier.startsWith('node:') ? specifier : `node:${specifier}`);
  const [, name, rest = ''] = specifier.match(BARE_SPECIFIER_REGEX) ?? [];
  if (!name) return undefined;
  const subpath = `.${rest}`;

  // A package may import itself by name, through what it exports.
  // A package.json that cannot be read, as while it is saved, only rules that out.
  const scope = await findPackageScope(parentUrl, files).catch(() => undefined);
  if (scope?.name === name && scope.exports != null) return await resolveExport(scope, subpath, files);

  let directoryUrl: URL | undefined = new URL('.', parentUrl);
  while (directoryUrl) {
    const packageDirectoryUrl = new URL(`node_modules/${name}/`, directoryUrl);
    if (await files.isDirectory(fileURLToPath(packageDirectoryUrl))) {
      const installed = await readPackage(packageDirectoryUrl, files) ?? { url: packageDirectoryUrl };
      if (installed.exports != null) return await resolveExport(installed, subpath, files);
      return subpath === '.' ? await resolveMain(installed, files) : new URL(subpath, installed.url);
    }
    directoryUrl = parentDirectory(directoryUrl);
  }
  return undefined;
}

/** The URL a bare specifier names from a module, there or not, undefined when it names none. */
export async function resolveBareSpecifier(specifier: string, parentUrl: URL, files: PackageFiles): Promise<URL | undefined> {
  let url: URL | null | undefined;
  if (specifier.startsWith('#')) {
    const scope = await findPackageScope(parentUrl, files);
    const match = scope?.imports && matchTarget(scope.imports, specifier);
    url = match && await resolveTarget(match.target, match.wildcard, scope.url, true, files);
  }
  else {
    url = await resolvePackageSpecifier(specifier, parentUrl, files);
  }
  return url ?? undefined;
}
