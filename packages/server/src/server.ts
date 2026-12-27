import { stripTypeScriptTypes } from 'node:module';

import { FSWatcher, watch as chokidarWatch } from 'chokidar';
import { createHash, createPrivateKey, randomBytes, X509Certificate } from 'crypto';
import { once } from 'events';
import { createReadStream } from 'fs';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'fs/promises';
import getPort, { portNumbers } from 'get-port';
import { type IncomingMessage, type OutgoingHttpHeaders, request as httpRequest, type ServerResponse } from 'http';
import { constants, createSecureServer, type Http2SecureServer, type Http2ServerRequest, type Http2ServerResponse, type IncomingHttpHeaders } from 'http2';
import { request as httpsRequest } from 'https';
import mimeTypes from 'mime-types';
import { type AddressInfo, connect as netConnect, isIP } from 'net';
import { homedir, hostname, networkInterfaces as getNetworkInterfaces } from 'os';
// `rootDirectory` is posix-normalized and a request path is always posix, so the disk path
// built from them is resolved with posix semantics rather than the platform's.
import { extname, join } from 'path';
import { basename as posixBasename, dirname as posixDirname, join as posixJoin } from 'path/posix';
import { generate as generateSelfSignedCertificate } from 'selfsigned';
import { pathToFileURL } from 'url';
import { v5 as uuidv5 } from 'uuid';
import { gzipSync } from 'zlib';

import {
  getSourceFilePath,
  type ImportMap,
  ModuleResolver,
  type PackageJson,
  resolvePackageExportPath,
  stripBasePrefix,
} from './module-resolution.ts';

// Headers about one connection rather than the message, `trailer` among them since the proxy
// forwards no trailers. Node throws on most of them where the answer cannot carry them.
const HOP_BY_HOP_HEADERS = new Set(['connection', 'upgrade', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'proxy-connection', 'http2-settings']);
const WS_PROXY_SKIP_HEADERS = new Set(['connection', 'upgrade', 'sec-websocket-key', 'sec-websocket-version', 'host']);
// Path (under the mount prefix) the injected client opens for live reload.
const LIVE_RELOAD_PATH = '/@livereload';

// Per-user data, shared by every install of the server.
function getCertificatesDirectory(): string {
  return join(homedir(), '.local/share/damienmortini-server/.certificates');
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, character => HTML_ESCAPES[character]);
}

// The name Windows generates beside a long one, `ABCDEF~1.TXT`: at most eight characters
// before the extension. A trailing dot, space or `:stream` still names the same file there.
const WINDOWS_SHORT_NAME_REGEX = /^(?![^. :]{9})[^. :]{1,6}~\d+(?:[. :]|$)/;

/**
 * A dot segment — `.env`, `.git/`, `.npmrc` — is not served: a served root is usually a
 * checkout, and those hold credentials and repository internals. `.well-known` is public by
 * convention, and `node_modules/.pnpm/` is the store pnpm's default layout resolves bare
 * imports into. A backslash splits too, as it does on Windows. A Windows short name is not
 * served on any platform, which may have mounted a Windows drive: a path gives names in full.
 */
function hasHiddenSegment(path: string): boolean {
  const segments = path.split(/[/\\]/);
  return segments.some((segment, index) => WINDOWS_SHORT_NAME_REGEX.test(segment)
    || (segment.startsWith('.')
      && segment !== '.well-known'
      && !(segment === '.pnpm' && segments[index - 1] === 'node_modules')));
}

/**
 * A browsable listing for a directory with no index.html.
 *
 * Without it such a request resolves to a missing index.html and fails, which
 * makes a directory of plain files (downloads, build output, media) unreachable
 * even though every file in it is served fine.
 *
 * Entries link with absolute hrefs under `servedDirectoryPath` rather than
 * relative ones, so the listing works whether or not the request carried a
 * trailing slash, and under a mount prefix.
 */
async function renderDirectoryListing(directoryPath: string, servedDirectoryPath: string): Promise<string> {
  // The directory itself already passed the rule, so only its entries are checked, with its
  // name on disk standing in only as `node_modules`: the served path carries a mount prefix
  // the client announces, which could otherwise make any directory look like one.
  const parentName = posixBasename(directoryPath) === 'node_modules' ? 'node_modules' : '';
  const entries = (await readdir(directoryPath, { withFileTypes: true }))
    .filter(entry => !hasHiddenSegment(`${parentName}/${entry.name}`));
  entries.sort((first, second) => Number(second.isDirectory()) - Number(first.isDirectory()) || first.name.localeCompare(second.name));
  const base = servedDirectoryPath.endsWith('/') ? servedDirectoryPath : `${servedDirectoryPath}/`;
  // `base` is a decoded on-disk path: every segment needs encoding, not just the
  // entry's own name, or a directory called `50%20done` links to `50 done`.
  const linkBase = base.split('/').map(encodeURIComponent).join('/');
  const items = entries.map((entry) => {
    const name = entry.isDirectory() ? `${entry.name}/` : entry.name;
    return `<li><a href="${linkBase}${encodeURIComponent(entry.name)}${entry.isDirectory() ? '/' : ''}">${escapeHtml(name)}</a></li>`;
  });
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(base)}</title>
<style>body{font:16px/1.6 system-ui,sans-serif;margin:2rem auto;max-width:40rem;padding:0 1rem}li{margin:.25rem 0}</style>
<h1>${escapeHtml(base)}</h1>
<ul>${items.join('')}</ul>
`;
}

// ── Response caching / compression ──────────────────────────────────────────
// Every response keeps `cache-control: no-cache` (the browser must revalidate,
// so an edited source is never shadowed), but carries an ETag validator so that
// revalidation can answer 304 Not Modified instead of resending the full body,
// and bodies are gzip-compressed for clients that accept it.

// Bodies below this size gain nothing from compression (the frame overhead
// outweighs the saving).
const GZIP_MIN_BYTES = 1024;
// Static files served whole (not transpiled/rewritten) are only read into
// memory for compression up to this size; larger ones stream uncompressed.
const MAX_COMPRESSED_FILE_BYTES = 8 * 1024 * 1024;
// Text-like static payloads worth compressing; binary media (images, video,
// woff2) is already compressed and is left alone.
const COMPRESSIBLE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.css', '.html', '.htm', '.json', '.svg',
  '.map', '.txt', '.md', '.xml', '.webmanifest', '.wasm',
]);
// Generated responses (transpiled TypeScript, rewritten modules, compressed
// statics) cached by source path, invalidated by mtime+size; bounded so a big
// tree can't grow the cache without limit (insertion order doubles as LRU).
const CACHE_MAX_ENTRIES = 500;

// One handler answers both protocols. `writeHead` is declared again because TypeScript cannot
// call it on the union, whose two members overload it differently.
type Response = (ServerResponse | Http2ServerResponse) & {
  writeHead(status: number, headers?: OutgoingHttpHeaders): unknown;
};

type ResponseEntity = {
  body: string | Buffer;
  etag: string;
  gzip?: Buffer;
};

type CachedResponse = ResponseEntity & {
  mtimeMs: number;
  size: number;
};

function contentEtag(body: string | Buffer): string {
  return `"${createHash('sha1').update(body).digest('base64url')}"`;
}

function acceptsGzip(requestHeaders: IncomingHttpHeaders): boolean {
  return String(requestHeaders['accept-encoding'] ?? '').includes('gzip');
}

function respondNotModified(response: Response, etag: string): void {
  response.writeHead(constants.HTTP_STATUS_NOT_MODIFIED, { 'etag': etag, 'cache-control': 'no-cache' });
  response.end();
}

// Answer 304 when the client already holds this exact entity, otherwise send
// the body — gzipped (compressed once, memoized on the entity) when accepted.
function sendCachedBody(
  response: Response,
  requestHeaders: IncomingHttpHeaders,
  responseHeaders: OutgoingHttpHeaders,
  entity: ResponseEntity,
): void {
  if (requestHeaders['if-none-match'] === entity.etag) {
    respondNotModified(response, entity.etag);
    return;
  }
  const headersWithValidator: OutgoingHttpHeaders = { ...responseHeaders, etag: entity.etag, vary: 'accept-encoding' };
  const bodyLength = typeof entity.body === 'string' ? Buffer.byteLength(entity.body) : entity.body.length;
  if (bodyLength >= GZIP_MIN_BYTES && acceptsGzip(requestHeaders)) {
    entity.gzip ??= gzipSync(entity.body);
    response.writeHead(constants.HTTP_STATUS_OK, { ...headersWithValidator, 'content-encoding': 'gzip' });
    response.end(entity.gzip);
    return;
  }
  response.writeHead(constants.HTTP_STATUS_OK, headersWithValidator);
  response.end(entity.body);
}

type ProxyConfig = {
  [path: string]: string;
};

type ServerOptions = {
  path?: string;
  watch?: boolean;
  rootPath?: string;
  /**
   * Resolve bare specifiers for the browser: an import map in each page, and rewritten
   * imports in each module. On by default; `false` leaves their specifiers as written.
   */
  resolveModules?: boolean;
  watchIgnore?: Array<string | RegExp>;
  watchPaths?: Array<string>;
  verbose?: boolean;
  port?: number;
  /**
   * Address to listen on. Defaults to loopback, so nothing else on the network
   * can reach the server; `0.0.0.0` exposes it on every interface, for testing
   * from another device.
   */
  host?: string;
  useExternalCertificate?: boolean;
  proxy?: ProxyConfig;
  auth?: string;
  /**
   * Mount the server under a URL sub-path (e.g. `app` → served at `/app/`).
   * Incoming paths are stripped of the prefix before file lookup and proxy
   * matching, so `proxy` keys must be written WITHOUT the base (use `/api`, not
   * `/app/api`). Defaults to root.
   *
   * A reverse proxy that removes a prefix of its own before forwarding announces
   * it per request with the `X-Forwarded-Prefix` header. The path is then taken
   * as it arrives, and the header only goes in front of the addresses written into
   * the response (and of this option, when both are set) — so the same server
   * works unprefixed on localhost and prefixed behind the proxy at the same time.
   * A proxy that forwards its prefix without removing it needs this option
   * instead, and must not send the header. The header is honored from any
   * connection, so a proxy exposed to untrusted networks must strip
   * client-supplied values before forwarding.
   */
  base?: string;
  /**
   * Serve a browsable listing for a directory that has no index.html, instead
   * of 404. Off by default: a listing exposes every file name under the served
   * root, so it is opt-in per server rather than something a root gains by
   * accident.
   */
  directoryListing?: boolean;
  /**
   * Say in a 500's body which file failed and why. Off by default: the message is
   * whatever the failure was (a transform error, a filesystem error naming a path), so
   * it is opt-in per server rather than shown to every client a server is reachable by.
   * A failure is logged either way.
   */
  errorDetails?: boolean;
};

// A mount prefix normalized to `/prefix` shape — from the `base` option or from
// a reverse proxy's per-request `X-Forwarded-Prefix` header. Null when the value
// is absent, empty, or not a plain path (guards emitted URLs and cache keys
// against garbage header values).
function normalizeBasePrefix(value: string | string[] | undefined): string | null {
  const singleValue = Array.isArray(value) ? value[0] : value;
  const normalized = singleValue?.replace(/^\/+|\/+$/g, '');
  if (!normalized || !/^[\w\-./]{1,200}$/.test(normalized)) return null;
  if (normalized.split('/').some(segment => segment === '.' || segment === '..')) return null;
  return `/${normalized}`;
}

function checkBasicAuth(authorizationHeader: string | string[] | undefined, expectedHeader: string): boolean {
  const header = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
  return header === expectedHeader;
}

/**
 * A cached certificate and its key, or nothing: both files present and readable, the key the
 * certificate's own, and the certificate unexpired. Servers starting at once on an empty cache
 * each create a pair and write both files, so the cache can end up holding one server's
 * certificate beside another's key — that pair is regenerated, not served.
 */
async function readCertificatePair(name: string): Promise<{ cert: string; key: string; certificate: X509Certificate } | undefined> {
  const certificatesDirectory = getCertificatesDirectory();
  try {
    const [cert, key] = await Promise.all([
      readFile(`${certificatesDirectory}/${name}.crt`, { encoding: 'utf-8' }),
      readFile(`${certificatesDirectory}/${name}.key`, { encoding: 'utf-8' }),
    ]);
    // For a chain, the first certificate: the one the key belongs to.
    const certificate = new X509Certificate(cert);
    if (!certificate.checkPrivateKey(createPrivateKey(key)) || new Date(certificate.validTo) < new Date()) return undefined;
    return { cert, key, certificate };
  }
  catch {
    return undefined;
  }
}

/**
 * Each file is written beside its final name and renamed over it, so a server reading the cache
 * never sees one half-written.
 */
async function writeCertificatePair(name: string, { cert, key }: { cert: string; key: string }): Promise<void> {
  await Promise.all(Object.entries({ crt: cert, key }).map(async ([extension, content]) => {
    const path = `${getCertificatesDirectory()}/${name}.${extension}`;
    const temporaryPath = `${path}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(temporaryPath, content, { mode: 0o600 });
    await rename(temporaryPath, path);
  }));
}

async function loadOrCreateCertificate(certificateAddresses: string[]): Promise<{ cert: string; key: string }> {
  const addressesString = certificateAddresses.join('_');

  const certificatesDirectory = getCertificatesDirectory();
  await mkdir(certificatesDirectory, { recursive: true, mode: 0o700 });

  const certificateAuthority = await readCertificatePair('certificate-authority');
  let certificateAuthorityCertificate = certificateAuthority?.cert;
  let certificateAuthorityKey = certificateAuthority?.key;

  if (!certificateAuthorityCertificate || !certificateAuthorityKey) {
    console.log('Creating certificate authority');

    const certificateAuthorityExpirationDate = new Date();
    certificateAuthorityExpirationDate.setFullYear(certificateAuthorityExpirationDate.getFullYear() + 10);

    const certificateAuthorityPems = await generateSelfSignedCertificate([{ name: 'commonName', value: `Dev server CA (${hostname()})` }],
      {
        keySize: 2048,
        algorithm: 'sha256',
        notAfterDate: certificateAuthorityExpirationDate,
        extensions: [
          { name: 'basicConstraints', cA: true, critical: true },
          { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
        ],
      },
    );

    certificateAuthorityCertificate = certificateAuthorityPems.cert;
    certificateAuthorityKey = certificateAuthorityPems.private;

    await writeCertificatePair('certificate-authority', { cert: certificateAuthorityCertificate, key: certificateAuthorityKey });

    console.log(`Trust ${certificatesDirectory}/certificate-authority.crt on your devices to browse without certificate warnings`);
  }

  const leaf = await readCertificatePair(addressesString);
  let cert: string | undefined;
  let key: string | undefined;

  // Cached leaves can predate the certificate authority or chain to a rotated
  // one — regenerate instead of resurrecting them.
  if (leaf?.certificate.verify(new X509Certificate(certificateAuthorityCertificate).publicKey)) {
    ({ cert, key } = leaf);
  }

  if (!cert || !key) {
    console.log('Creating certificate for', certificateAddresses);

    const pems = await generateSelfSignedCertificate([{ name: 'commonName', value: 'localhost' }],
      {
        keySize: 2048,
        algorithm: 'sha256',
        ca: { key: certificateAuthorityKey, cert: certificateAuthorityCertificate },
        extensions: [
          { name: 'extKeyUsage', serverAuth: true },
          {
            name: 'subjectAltName',
            altNames: certificateAddresses.map(address => (isIP(address) ? { type: 7, ip: address } : { type: 2, value: address })),
          },
        ],
      },
    );

    // Serve the full chain so clients that trust the certificate authority can verify the leaf.
    cert = `${pems.cert.trimEnd()}\n${certificateAuthorityCertificate}`;
    key = pems.private;

    await writeCertificatePair(addressesString, { cert, key });
  }

  return { cert, key };
}

export class Server {
  http2SecureServer: Http2SecureServer;
  ready: Promise<void>;
  // The page URL on localhost, then on each external IPv4 interface `host`
  // exposes, set once `ready` resolves. Printing them is the caller's business,
  // so in-process users (tests, tools) start the server silently.
  urls: string[] = [];

  #liveReloadResponses = new Set<Response>();
  // Identity of this server process plus how many refreshes it has broadcast:
  // together they form the state token announced to every live-reload client on
  // connect. A client that merely lost its connection (a suspended tab, a flaky
  // network) reads back the same token and knows it missed nothing; a restarted
  // server or a refresh sent while it was away changes it.
  #liveReloadInstance = randomBytes(8).toString('hex');
  #refreshCount = 0;
  #watcher?: FSWatcher;
  #watchedPaths = new Set<string>();

  constructor(serverOptions: ServerOptions = {}) {
    this.ready = this.#setup(serverOptions);
  }

  async #setup({
    path = '',
    watch = false,
    rootPath = '.',
    resolveModules = true,
    watchIgnore,
    watchPaths = [],
    verbose = false,
    port = 3000,
    host = '127.0.0.1',
    useExternalCertificate = false,
    proxy = {},
    auth,
    base = '',
    directoryListing = false,
    errorDetails = false,
  }: ServerOptions = {}): Promise<void> {
    // File serving and the module-resolution subsystem (import map crawl,
    // /@resolve/) share one absolute root, so they always agree on which tree is
    // being served, wherever the process itself happens to be running from.
    const moduleResolver = new ModuleResolver(rootPath);
    const { rootDirectory } = moduleResolver;

    const expectedAuthHeader = auth ? `Basic ${Buffer.from(auth).toString('base64')}` : null;

    // When set, the server is mounted under a sub-path (e.g. `app`): incoming
    // request paths are stripped of the `/app` prefix before file lookup, and
    // resolved bare-specifier imports are emitted as `/app/...` so the browser
    // requests them back under the same prefix instead of the origin root.
    const configuredBasePrefix = normalizeBasePrefix(base) ?? '';
    if (base && !configuredBasePrefix) {
      console.warn(`base "${base}" is not a plain path — serving from the origin root instead`);
    }

    // Pre-parse proxy URLs once; used by the HTTP proxy and both WebSocket proxy paths.
    const proxyEntries = Object.entries(proxy).map(([proxyPath, target]) => ({
      path: proxyPath,
      url: new URL(target),
    }));

    // Generated responses memoized by source path, invalidated by mtime+size —
    // so a request for an unchanged file skips the read/transpile/rewrite work.
    // Known limit: a rewritten module's specifier targets also depend on the
    // node_modules layout, which mtime of the source does not track; after an
    // install that changes resolution without touching sources, a server
    // restart (or touching the file) refreshes the entry.
    const responseCache = new Map<string, CachedResponse>();

    // Return the cached entry for an unchanged file, or produce, cache and
    // return a fresh one. Re-insertion keeps insertion order tracking recency,
    // so the eviction drops the least recently used entry.
    async function cachedResponse(
      cacheKey: string,
      fileStats: { mtimeMs: number; size: number },
      produceBody: () => Promise<{ body: string | Buffer; isCacheable: boolean }>,
      etag?: string,
    ): Promise<CachedResponse> {
      let entry = responseCache.get(cacheKey);
      if (!entry || entry.mtimeMs !== fileStats.mtimeMs || entry.size !== fileStats.size) {
        const { body, isCacheable } = await produceBody();
        entry = { mtimeMs: fileStats.mtimeMs, size: fileStats.size, body, etag: etag ?? contentEtag(body) };
        if (!isCacheable) return entry;
      }
      responseCache.delete(cacheKey);
      responseCache.set(cacheKey, entry);
      if (responseCache.size > CACHE_MAX_ENTRIES) {
        responseCache.delete(responseCache.keys().next().value!);
      }
      return entry;
    }

    // A module with an unresolved import is not cached: the package it lacks can be
    // installed or built without the module itself changing.
    async function rewriteModule(content: string, sourceFilePath: string, servedRoot: string): Promise<{ body: string; isCacheable: boolean }> {
      const { code, isResolved } = await moduleResolver.rewriteModuleSpecifiers(content, sourceFilePath, servedRoot);
      return { body: code, isCacheable: isResolved };
    }

    // Import maps memoized per page. A map is only rebuilt when one of the
    // files that shaped it (crawled module sources, the page itself, the
    // enumerated node_modules directories) changes on disk — stat'ing those is
    // orders of magnitude cheaper than re-crawling the module graph.
    const importMapCache = new Map<string, { importMap: ImportMap; dependencyVersions: Map<string, number> }>();

    async function fileVersion(dependencyPath: string): Promise<number> {
      const stats = await stat(dependencyPath).catch(() => null);
      return stats ? stats.mtimeMs : -1;
    }

    async function getImportMap(htmlContent: string, pageServedPath: string, pageFilePath: string, servedRoot: string): Promise<ImportMap> {
      // The address alone does not say which part of it is the prefix: `/app/page.html`
      // is `/page.html` behind a proxy at `/app`, or a file in `app/` without one.
      const cacheKey = `${servedRoot}\0${pageServedPath}`;
      const cached = importMapCache.get(cacheKey);
      if (cached) {
        const versionChecks = await Promise.all(
          [...cached.dependencyVersions].map(async ([dependencyPath, version]) => await fileVersion(dependencyPath) === version),
        );
        if (versionChecks.every(Boolean)) {
          // Re-insertion keeps insertion order tracking recency, like the
          // response cache.
          importMapCache.delete(cacheKey);
          importMapCache.set(cacheKey, cached);
          return cached.importMap;
        }
      }
      const { importMap, dependencyPaths } = await moduleResolver.buildImportMap(htmlContent, pageServedPath, servedRoot);
      // The page file itself is always a dependency: editing its module scripts
      // must invalidate the map even when no crawled module changed.
      const dependencyVersions = new Map(await Promise.all(
        [...new Set([pageFilePath, ...dependencyPaths])].map(async (dependencyPath): Promise<[string, number]> =>
          [dependencyPath, await fileVersion(dependencyPath)]),
      ));
      importMapCache.set(cacheKey, { importMap, dependencyVersions });
      // Same cap as the response cache: the key embeds the per-request prefix,
      // so unique header values must not grow the cache without bound.
      if (importMapCache.size > CACHE_MAX_ENTRIES) {
        importMapCache.delete(importMapCache.keys().next().value!);
      }
      return importMap;
    }

    /**
     * Get port
     */
    // Port 0 is left to the system, which picks a free one at the bind itself: no other process
    // can take it in between, as one can a port getPort found free.
    const requestedPort = port === 0 ? 0 : await getPort({ port: portNumbers(port, Math.min(port + 100, 65535)) });

    /**
     * Get addresses
     */
    const addresses = ['localhost'];
    const networkInterfaces = getNetworkInterfaces();
    Object.values(networkInterfaces)
      .flatMap(networkInterface => networkInterface ?? [])
      .forEach((networkInterface) => {
        if (networkInterface.family === 'IPv4' && !networkInterface.internal
          && (host === '0.0.0.0' || host === '::' || host === networkInterface.address)) {
          addresses.push(networkInterface.address);
        }
      });
    // Bound to one external interface, the server does not answer on localhost.
    if (addresses.includes(host)) addresses.shift();

    /**
     * Create certificate for addresses
     */
    const certificateAddresses = useExternalCertificate ? addresses : ['localhost'];
    const { cert, key } = await loadOrCreateCertificate(certificateAddresses);

    /**
     * Create HTTP2 Server
     */
    this.http2SecureServer = createSecureServer({
      cert,
      key,
      allowHTTP1: true,
      // HTTP/1.1 too: Chrome opens a WebSocket over it whenever it holds no HTTP/2 connection
      // to the server, as when a page reconnects after a restart.
      ALPNProtocols: ['h2', 'http/1.1'],
      settings: {
        enableConnectProtocol: true,
      },
    });

    this.http2SecureServer.on('error', (error) => {
      console.error(error);
    });

    this.http2SecureServer.on('listening', () => {
      if (watch) {
        this.#watcher = chokidarWatch(watchPaths, {
          ignored: watchIgnore,
          ignoreInitial: true,
          // Poll by path rather than inode: editors save atomically (write temp +
          // rename), which swaps the inode and makes an inotify watch on the old
          // one go stale. Polling also sidesteps unreliable inotify on mounted
          // volumes. The cost is periodic stats of the handful of served files.
          usePolling: true,
          interval: 200,
        })
          .on('change', (changedPath) => {
            if (verbose) {
              console.log(`${changedPath} just changed, refresh.`);
            }
            this.refresh();
          });
      }
    });

    // What every request goes through first, whichever event it arrives by.
    function readRequest({ url, headers: { 'x-forwarded-prefix': announcedPrefix, ...headers } }: { url?: string; headers: IncomingHttpHeaders }): { headers: IncomingHttpHeaders; basePrefix: string; servedPath: string; authorized: boolean } {
      // What precedes a served path in the browser's address: what the reverse
      // proxy in front announced having removed, then the configured base.
      // Everything the response embeds (import map, live-reload path, rewritten
      // specifiers) derives from it.
      const basePrefix = `${normalizeBasePrefix(announcedPrefix) ?? ''}${configuredBasePrefix}`;
      return {
        // A `proxy` target gets the path without the base too, so it is told of both.
        headers: basePrefix ? { ...headers, 'x-forwarded-prefix': basePrefix } : headers,
        basePrefix,
        // Only the configured base (e.g. `/app`) is still in the path. Strip it so
        // file serving and proxy matching work off the origin root. `/app` and
        // `/app/` both collapse to `/` → the directory index.
        servedPath: stripBasePrefix(url ?? '/', configuredBasePrefix),
        authorized: !expectedAuthHeader || checkBasicAuth(headers['authorization'], expectedAuthHeader),
      };
    }

    // `request` rather than `stream`, which HTTP/1.1 never raises: a client speaking it
    // would be accepted and then left without an answer.
    this.http2SecureServer.on('request', async (request: IncomingMessage | Http2ServerRequest, response: Response) => {
      const { method: requestMethod } = request;
      const { headers, basePrefix, servedPath, authorized } = readRequest(request);
      const requestRange = headers['range'];
      const fetchDest = headers['sec-fetch-dest'];
      const servedRoot = basePrefix ? `${basePrefix}/` : '/';

      if (!authorized) {
        response.writeHead(401, { 'www-authenticate': 'Basic realm="Dev Server"' });
        response.end();
        return;
      }

      // Live-reload event stream (Server-Sent Events): a plain HTTP response on
      // the page's own origin, so it rides the same connection with no WebSocket
      // machinery, and EventSource reconnects on its own after a server restart.
      if (watch && requestMethod === 'GET' && servedPath === LIVE_RELOAD_PATH) {
        response.writeHead(constants.HTTP_STATUS_OK, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        // EventSource waits a few seconds before reconnecting by default; match
        // the snappier 1s cadence the previous WebSocket client used.
        response.write('retry: 1000\n\n');
        // Named event, so the client's plain `message` handler (the refresh
        // broadcast) never sees it.
        response.write(`event: state\ndata: ${this.#liveReloadInstance}-${this.#refreshCount}\n\n`);
        if (verbose) console.log('live-reload client connected');
        this.#liveReloadResponses.add(response);
        response.on('close', () => this.#liveReloadResponses.delete(response));
        return;
      }

      /**
       * Handle Chrome DevTools Automatic Workspace Folders request
       * https://developer.chrome.com/docs/devtools/workspaces/
       */
      if (servedPath === '/.well-known/appspecific/com.chrome.devtools.json') {
        const workspaceConfig = {
          workspace: {
            root: rootDirectory,
            uuid: uuidv5(rootDirectory, uuidv5.URL),
          },
        };

        response.writeHead(constants.HTTP_STATUS_OK, {
          'content-type': 'application/json',
          'cache-control': 'no-cache',
        });
        response.end(JSON.stringify(workspaceConfig, null, 2));
        return;
      }

      /**
       * Handle proxy requests
       */
      for (const { path: proxyPath, url } of proxyEntries) {
        if (servedPath.startsWith(proxyPath)) {
          // Joined rather than resolved: a path starting with `//` would name its own host.
          const targetUrl = new URL(url.origin + servedPath);
          const isHttps = targetUrl.protocol === 'https:';
          const requester = isHttps ? httpsRequest : httpRequest;
          // Left to itself, Node sends the body of a DELETE or a GET bare when nothing gives its
          // length, and the target reads it as the next request on the connection.
          const hasBodyOfUnknownLength = !headers['content-length']
            && ('stream' in request ? !request.stream.endAfterHeaders : 'transfer-encoding' in headers);

          const proxyRequest = requester({
            hostname: targetUrl.hostname,
            port: Number(targetUrl.port) || (isHttps ? 443 : 80),
            path: targetUrl.pathname + targetUrl.search,
            method: requestMethod,
            headers: {
              ...Object.fromEntries(
                Object.entries(headers).filter(([key]) => key[0] !== ':' && !HOP_BY_HOP_HEADERS.has(key)),
              ),
              'host': targetUrl.host,
              ...(hasBodyOfUnknownLength ? { 'transfer-encoding': 'chunked' } : {}),
              'x-forwarded-proto': (headers[':scheme'] as string) || 'https',
              'x-forwarded-host': (headers[':authority'] as string) || headers.host || '',
            },
          }, (proxyResponse) => {
            const responseHeaders: OutgoingHttpHeaders = {};

            for (const [key, value] of Object.entries(proxyResponse.headers)) {
              if (HOP_BY_HOP_HEADERS.has(key)) continue;
              if (value !== undefined) responseHeaders[key] = value;
            }

            response.writeHead(proxyResponse.statusCode || 502, responseHeaders);
            // HTTP/1.1 holds the headers for the first of the body, which an event stream may be
            // long in sending. Node's types leave the method out of an HTTP/2 response.
            if ('flushHeaders' in response) response.flushHeaders();

            proxyResponse.on('error', (error) => {
              console.error('Proxy response error:', error);
              response.destroy(error);
            });

            proxyResponse.pipe(response);
          });

          proxyRequest.on('error', (error) => {
            // The target may answer in full, then drop the rest of the upload.
            if (response.writableEnded) return;
            console.error('Proxy request error:', error);
            // A clean end would pass a truncated body off as a whole one.
            if (response.headersSent) {
              response.destroy(error);
              return;
            }
            response.writeHead(constants.HTTP_STATUS_BAD_GATEWAY);
            response.end();
          });

          // Not the request, which over HTTP/1.1 closes once its body is read, before the answer
          // to it. Over HTTP/2 the stream, as the response to a HEAD closes only once ended.
          ('stream' in request ? request.stream : response).on('close', () => {
            proxyRequest.destroy();
          });

          // Stream request body directly to target (no buffering)
          request.pipe(proxyRequest);
          // What the target left unread is still ahead of the next request on the connection.
          proxyRequest.on('close', () => request.resume());
          return;
        }
      }

      // Only serve files for GET requests
      if (requestMethod !== 'GET') {
        response.writeHead(constants.HTTP_STATUS_METHOD_NOT_ALLOWED);
        response.end();
        return;
      }

      try {
        /**
         * Resolve a bare specifier on demand. The import map lists every
         * installed package name; names the page's crawl did not reach point
         * here, so a dynamic import() of a computed name is resolved
         * server-side at import time and answered with a re-export shim
         * pointing at the canonical served module URL.
         */
        // Decoded once here, so every branch below (stat, source lookup, readFile)
        // sees the real on-disk name: a file whose name needs percent-encoding
        // used to fail the directory stat and 404 before the late decodes that
        // only the plain-static branches performed. A malformed escape is not
        // decodable, so it falls back to the raw path and 404s as a missing file.
        const rawRequestFilePath = servedPath.split('?')[0];
        let requestFilePath: string;
        try {
          requestFilePath = decodeURIComponent(rawRequestFilePath);
        }
        catch {
          requestFilePath = rawRequestFilePath;
        }
        const resolverMatch = requestFilePath.match(/^\/@resolve\/(?<specifier>.+)$/);
        if (resolveModules && resolverMatch) {
          // Already decoded with the rest of the request path above.
          const specifier = resolverMatch.groups!.specifier;
          const refererUrl = URL.parse(String(headers['referer'] ?? ''));
          // No referer means no page to resolve from; the resolver falls back
          // to the served root.
          const parentUrl = refererUrl
            ? pathToFileURL(await moduleResolver.servedPathToSourcePath(refererUrl.pathname, servedRoot))
            : undefined;
          const servedModulePath = await moduleResolver.resolveSpecifierToServedPath(specifier, parentUrl, servedRoot);
          // A URL path, so it is decoded to the names on disk the rule reads.
          if (!servedModulePath || hasHiddenSegment(decodeURIComponent(stripBasePrefix(servedModulePath, servedRoot.slice(0, -1))))) {
            moduleResolver.logUnresolvable(specifier, refererUrl?.pathname ?? servedRoot);
            response.writeHead(constants.HTTP_STATUS_NOT_FOUND);
            response.end();
            return;
          }
          // `export * from` does not forward a default export; add it only
          // when the target module declares one.
          const shimTarget = JSON.stringify(servedModulePath);
          let shim = `export * from ${shimTarget};\n`;
          const targetSource = await readFile(await moduleResolver.servedPathToSourcePath(servedModulePath, servedRoot), { encoding: 'utf-8' }).catch(() => '');
          if (/\bexport\s+default\b|\bexport\s*\{[^}]*\bdefault\b/.test(targetSource)) {
            shim += `export { default } from ${shimTarget};\n`;
          }
          response.writeHead(constants.HTTP_STATUS_OK, {
            'content-type': 'application/javascript',
            'cache-control': 'no-cache',
          });
          response.end(shim);
          return;
        }

        /**
         * `..` segments are resolved before the path reaches the disk. The request path is
         * decoded above, so `%2e%2e%2f` arrives here as a real `../` and plain concatenation
         * would read outside the served root. `join` also drops the trailing slash a directory
         * request needs, so it is put back.
         */
        const rootPrefix = rootDirectory.endsWith('/') ? rootDirectory : `${rootDirectory}/`;
        let filePath = posixJoin(rootDirectory, requestFilePath);
        if (filePath !== rootDirectory && !filePath.startsWith(rootPrefix)) {
          response.writeHead(constants.HTTP_STATUS_NOT_FOUND);
          response.end();
          return;
        }
        if (requestFilePath.endsWith('/') && !filePath.endsWith('/')) filePath = `${filePath}/`;

        // Before anything reads the disk, so a hidden file answers exactly like a missing one.
        if (hasHiddenSegment(filePath.slice(rootDirectory.length))) {
          response.writeHead(constants.HTTP_STATUS_NOT_FOUND);
          response.end();
          return;
        }

        /**
         * Synthesize a package.json for subpath exports that don't have a real file on disk.
         * e.g. `node_modules/foo/bar/package.json` → main resolved from foo's `exports['./bar']`.
         * Still required by pages that bypass the import map and resolve manually by
         * fetching `<package>/<subpath>/package.json` and importing its `main` — an application's
         * index.html lazy-loads subpath entries like `@app/example-element/demo` this way.
         */
        // Matched on the request path: it always starts at the served root,
        // whereas the disk path is prefixed with the root's own directory names.
        const virtualPackageJsonMatch = requestFilePath
          .match(/^\/node_modules\/(?<packageName>@[^/]+\/[^/]+|[^/]+)\/(?<subPath>.+)\/package\.json$/);
        if (virtualPackageJsonMatch) {
          const { packageName, subPath } = virtualPackageJsonMatch.groups!;
          const physicalStats = await stat(filePath).catch(() => null);
          const physicalExists = physicalStats !== null && !physicalStats.isDirectory();

          if (!physicalExists) {
            try {
              const mainPackageJsonPath = join(rootDirectory, 'node_modules', packageName, 'package.json');
              const mainPackageJson = JSON.parse(await readFile(mainPackageJsonPath, 'utf-8')) as PackageJson;
              const exportValue = mainPackageJson.exports?.[`./${subPath}`];
              const exportPath = resolvePackageExportPath(exportValue);
              if (exportPath) {
                const depth = subPath.split('/').filter(Boolean).length;
                const resolvePackageJsonPath = (packageJsonPath: string): string => {
                  return '../'.repeat(depth) + packageJsonPath.replace(/^\.\//, '');
                };
                const typesPath = resolvePackageExportPath(exportValue, ['types'], false);
                const packageJson = {
                  main: resolvePackageJsonPath(exportPath),
                  ...(mainPackageJson.type ? { type: mainPackageJson.type } : {}),
                  ...(typesPath ? { types: resolvePackageJsonPath(typesPath) } : {}),
                };
                response.writeHead(constants.HTTP_STATUS_OK, {
                  'content-type': 'application/json',
                });
                response.end(JSON.stringify(packageJson, null, 2));
                return;
              }
            }
            catch (error) {
              console.log(`Virtual package.json resolution failed for ${filePath}:`, error);
            }
          }
        }

        /**
         * A path with no extension that is not there is a client-side route: it is answered
         * with the page whose router owns it, which is the nearest index.html above it rather
         * than the one at the root. A deck at `/slides/` that puts `/slides/slide-3` in the
         * address bar reloads onto itself; falling back to the root served whatever lives
         * there — a different page, under a URL that says otherwise.
         */
        if (!/\.[^/]*$/.test(filePath) && !(await stat(filePath).catch(() => null))) {
          let directory = posixDirname(filePath);
          // Terminates on the root itself: `dirname('/')` is `/`, so a root without an
          // index.html anywhere above it would otherwise spin here forever.
          while (directory !== rootDirectory && directory.startsWith(rootPrefix) && !(await stat(`${directory}/index.html`).catch(() => null))) {
            directory = posixDirname(directory);
          }
          filePath = directory.endsWith('/') ? directory : `${directory}/`;
        }

        const sourceFilePath = await getSourceFilePath(filePath);

        /**
         * A directory serves its index.html — or a listing when it has none and
         * `directoryListing` is on. Off by default: a directory without an
         * index.html stays a 404, so turning the option on is the only way to
         * make a tree's file names readable to whoever can reach the server.
         */
        if (!sourceFilePath && (await stat(filePath)).isDirectory()) {
          const directoryPath = filePath.replace(/\/$/, '');
          const indexPath = `${directoryPath}/index.html`;
          if (!directoryListing || await stat(indexPath).catch(() => null)) {
            filePath = indexPath;
          }
          else {
            const listing = await renderDirectoryListing(
              directoryPath,
              `${servedRoot.slice(0, -1)}${directoryPath.slice(rootDirectory.length)}`,
            );
            sendCachedBody(response, headers, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }, {
              body: listing,
              etag: contentEtag(listing),
            });
            return;
          }
        }

        const fileExtension = extname(filePath);
        const responseHeaders = {
          // Text types carry `charset=utf-8`: the parser only looks for a page's own
          // <meta charset> in its first 1024 bytes, which an injected import map can push it past.
          'content-type': String(mimeTypes.contentType(fileExtension)),
          // Transpiled TypeScript and rewritten modules are generated from source on
          // every request, so the browser must revalidate rather than reuse a cached
          // copy — otherwise an edited source file is shadowed by a stale module.
          'cache-control': 'no-cache',
          ...(fetchDest === 'script'
            ? {
                'Cross-Origin-Opener-Policy': 'same-origin',
                'Cross-Origin-Embedder-Policy': 'require-corp',
              }
            : {}),
        };

        const responseFilePath = sourceFilePath ?? filePath;

        // chokidar's add() re-stats the path and rebuilds its ignore matcher
        // even when the path is already watched, so gate repeat requests.
        if (this.#watcher && !this.#watchedPaths.has(responseFilePath)) {
          this.#watchedPaths.add(responseFilePath);
          this.#watcher.add(responseFilePath);
        }

        /**
         * HTML pages get the generated import map (resolveModules) and the
         * live-reload client (watch) — two independent scripts, inserted together
         * at the top of the <head>: a page's own
         * <meta http-equiv="Content-Security-Policy"> does not apply to what
         * precedes it, so both run even where it refuses inline scripts.
         */
        if ((watch || resolveModules) && fileExtension === '.html') {
          const fileContent = await readFile(responseFilePath, {
            encoding: 'utf-8',
          });
          // The scripts go after the <head> tag, one named in a comment aside, and
          // a leading <meta charset>. Without the tag they go first, though after a
          // leading doctype, which anything ahead of it would turn off.
          const headStart = fileContent
            .matchAll(/<!--(?:-?>|[\s\S]*?-->)|<head(?:\s[^>]*)?>(?:\s*<meta\s+charset[^>]*>)?/gi)
            .find(([match]) => !match.startsWith('<!--'));
          const scriptsIndex = headStart
            ? headStart.index + headStart[0].length
            : fileContent.match(/^\s*<!doctype[^>]*>/i)?.[0].length ?? 0;
          const scripts: string[] = [];
          if (resolveModules) {
            const pageServedPath = `${servedRoot.slice(0, -1)}${filePath.slice(rootDirectory.length)}`;
            const importMap = await getImportMap(fileContent, pageServedPath, responseFilePath, servedRoot);
            // The map must precede every module script.
            if (Object.keys(importMap.imports).length) {
              scripts.push(`<script type="importmap">${JSON.stringify(importMap)}</script>`);
            }
          }
          if (watch && headStart) {
            scripts.push(`<script>
(function () {
  let forceReload = false;
  let serverState = null;
  window.navigation?.addEventListener('navigate', (event) => {
    if (forceReload) event.stopImmediatePropagation();
  });
  function reload() {
    forceReload = true;
    location.reload();
  }
  // Cancelable so a page can take over the reload (event.preventDefault()) and
  // handle the update itself — e.g. surface a manual refresh control instead.
  // A canceled event also skips reload()'s forceReload side effect, so the
  // navigation suppression above only ever arms for an actual reload.
  function announce(reason) {
    const event = new CustomEvent("server:livereload", { cancelable: true, detail: { reason } });
    if (window.dispatchEvent(event)) reload();
  }
  const eventSource = new EventSource("${basePrefix}${LIVE_RELOAD_PATH}");
  eventSource.addEventListener("message", () => announce("change"));
  // EventSource reconnects on its own, and a dropped connection is not by
  // itself an update: a backgrounded tab or a sleeping device reconnects to the
  // very same server with nothing missed. The server states an opaque token on
  // every connect, so only a restart or a refresh broadcast while we were
  // disconnected — either of which changes the token — is a missed update.
  eventSource.addEventListener("state", function (event) {
    if (serverState !== null && serverState !== event.data) announce("reconnect");
    serverState = event.data;
  });
})();
</script>`);
          }
          const pageContent = [fileContent.slice(0, scriptsIndex), ...scripts].join('\n') + fileContent.slice(scriptsIndex);
          // The transformed page is small and cheap to assemble (the import map
          // is cached above), so it is hashed per request rather than memoized.
          sendCachedBody(response, headers, responseHeaders, { body: pageContent, etag: contentEtag(pageContent) });
        }
        else if (sourceFilePath?.endsWith('.ts')) {
          // Rewritten bodies embed servedRoot, so the cache key carries it too —
          // otherwise a prefixed and an unprefixed request for the same file
          // would serve each other's variant.
          const entry = await cachedResponse(`${servedRoot}\0${sourceFilePath}`, await stat(sourceFilePath), async () => {
            const fileContent = await readFile(sourceFilePath, {
              encoding: 'utf-8',
            });
            const javaScript = stripTypeScriptTypes(fileContent);
            // Rewrite bare imports to resolved URLs so module workers, which never
            // receive the page's import map, can still resolve their dependencies.
            return resolveModules ? await rewriteModule(javaScript, sourceFilePath, servedRoot) : { body: javaScript, isCacheable: true };
          });
          sendCachedBody(response, headers, responseHeaders, entry);
        }
        // Plain JS modules (no TypeScript source) carry the same bare imports a
        // worker cannot resolve via the import map; rewrite them the same way.
        // Range requests fall through to respondWithFile — rewriting a partial
        // body would corrupt it, and module scripts are never range-requested.
        else if (resolveModules && !requestRange && (fileExtension === '.js' || fileExtension === '.mjs')) {
          const modulePath = responseFilePath;
          const entry = await cachedResponse(`${servedRoot}\0${modulePath}`, await stat(modulePath), async () => {
            const fileContent = await readFile(modulePath, { encoding: 'utf-8' });
            return rewriteModule(fileContent, modulePath, servedRoot);
          });
          sendCachedBody(response, headers, responseHeaders, entry);
        }
        else {
          const staticFilePath = responseFilePath;
          const fileStats = await stat(staticFilePath);
          // Static bodies come straight off disk, so mtime+size is a sufficient
          // validator — no need to hash the content.
          const etag = `"${fileStats.mtimeMs}-${fileStats.size}"`;
          if (headers['if-none-match'] === etag) {
            respondNotModified(response, etag);
          }
          else if (
            !requestRange
            && fileStats.size <= MAX_COMPRESSED_FILE_BYTES
            && COMPRESSIBLE_EXTENSIONS.has(fileExtension)
            && acceptsGzip(headers)
          ) {
            const entry = await cachedResponse(staticFilePath, fileStats, async () => ({ body: await readFile(staticFilePath), isCacheable: true }), etag);
            sendCachedBody(response, headers, responseHeaders, entry);
          }
          else {
            // Not `respondWithFile`: that pipes the file natively, and Node brings the
            // whole process down when the client cancels that pipe mid-file — which a
            // <video> does on every seek and unload. A JS stream is torn down like any
            // other. Ranges are honoured while at it: a video element asks for them, and
            // Safari will not play one from a server that answers with the whole file.
            // One `bytes=start-end` only. A multi-range request matches nothing and falls
            // through to the whole file at 200, which RFC 7233 allows a server that does
            // not support them to do. `bytes=-` names no range at all and is ignored too.
            const parsedRange = requestRange ? /^bytes=(\d*)-(\d*)$/.exec(String(requestRange)) : null;
            const range = parsedRange && (parsedRange[1] || parsedRange[2]) ? parsedRange : null;
            const size = fileStats.size;
            const start = range ? (range[1] ? Number(range[1]) : Math.max(size - Number(range[2]), 0)) : 0;
            const end = range && range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
            if (range && start > end) {
              // Accept-Ranges on a 416 too, so a client that asked for a bad range does not
              // conclude the server has no range support at all.
              response.writeHead(constants.HTTP_STATUS_RANGE_NOT_SATISFIABLE, { 'accept-ranges': 'bytes', 'content-range': `bytes */${size}` });
              response.end();
              return;
            }
            // A client gone while the file was looked up has already raised the `close` that
            // stops the read below, so the file would stay open.
            if (request.socket.destroyed) return;
            response.writeHead(range ? constants.HTTP_STATUS_PARTIAL_CONTENT : constants.HTTP_STATUS_OK, {
              ...responseHeaders,
              etag,
              'accept-ranges': 'bytes',
              'content-length': end - start + 1,
              ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
            });
            // `pipe` rather than `pipeline`: a client going away mid-file is routine, not an
            // error to raise on the stream and log. The read is stopped by hand instead.
            if (size === 0) {
              response.end();
              return;
            }
            // Exactly the length just declared, since a file being written may have changed size:
            // over HTTP/1.1 a byte more or less would shift every later answer on the connection.
            const file = createReadStream(staticFilePath, { start, end });
            file.on('end', () => {
              if (file.bytesRead <= end - start) response.destroy(new Error(`${staticFilePath} shrank while it was served`));
            });
            // The file was stat-ed a few lines up, so an error here means it changed under
            // us — logged like every other failure in this handler rather than swallowed.
            file.on('error', (readError) => {
              console.log(readError);
              response.destroy(readError);
            });
            response.on('close', () => file.destroy());
            file.pipe(response);
          }
        }
      }
      catch (error) {
        console.log(error);

        // Headers already sent: responding again throws, and a clean end would pass a
        // truncated body off as a whole one.
        if (response.headersSent) {
          response.destroy(error);
          return;
        }

        // With `errorDetails`, a 500 says why in its body: an empty one shows up in the
        // browser as a bare status, and the reason is then only in a log on another
        // machine. The served root is cut out of the message, best effort (posix paths):
        // a filesystem error under it names served paths, while one about a file reached
        // through a symlink out of the root can still name where that file sits.
        const notFound = error?.code === 'ENOENT';
        const details = !notFound && errorDetails;
        response.writeHead(
          notFound ? constants.HTTP_STATUS_NOT_FOUND : constants.HTTP_STATUS_INTERNAL_SERVER_ERROR,
          details ? { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } : {},
        );
        response.end(details ? `${servedPath.split('?')[0]}: ${(error instanceof Error ? error.message : String(error)).replaceAll(`${rootDirectory}/`, '/')}\n` : undefined);
      }
    });

    /**
     * Handle HTTP/2 WebSocket proxy upgrades (RFC 8441)
     */
    this.http2SecureServer.on('connect', (request: Http2ServerRequest, response: Http2ServerResponse) => {
      // An HTTP/1.1 CONNECT, which asks for a tunnel to another host, raises this event too,
      // with its socket in place of the response.
      if (request.httpVersionMajor < 2) {
        response.destroy();
        return;
      }

      const { stream } = request;
      const { headers, servedPath, authorized } = readRequest(request);

      if (!authorized) {
        response.writeHead(401, { 'www-authenticate': 'Basic realm="Dev Server"' });
        response.end();
        return;
      }

      if (headers[':protocol'] !== 'websocket') {
        response.writeHead(constants.HTTP_STATUS_METHOD_NOT_ALLOWED);
        response.end();
        return;
      }

      for (const { path: proxyPath, url: targetUrl } of proxyEntries) {
        if (!servedPath.startsWith(proxyPath)) continue;

        const targetSocket = netConnect({
          host: targetUrl.hostname,
          port: Number(targetUrl.port) || 80,
          noDelay: true,
        });

        let cleaned = false;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          targetSocket.destroy();
          stream.destroy();
        };

        targetSocket.on('connect', () => {
          const secWebSocketKey = randomBytes(16).toString('base64');
          let headerString = `GET ${servedPath} HTTP/1.1\r\n`
            + `Host: ${targetUrl.host}\r\n`
            + `Upgrade: websocket\r\n`
            + `Connection: Upgrade\r\n`
            + `Sec-WebSocket-Key: ${secWebSocketKey}\r\n`
            + `Sec-WebSocket-Version: 13\r\n`;
          for (const [key, value] of Object.entries(headers)) {
            if (key[0] === ':' || WS_PROXY_SKIP_HEADERS.has(key)) continue;
            headerString += `${key}: ${Array.isArray(value) ? value.join(', ') : value}\r\n`;
          }
          headerString += '\r\n';
          targetSocket.write(headerString);
        });

        let buffer = Buffer.alloc(0);
        const onTargetData = (chunk: Buffer) => {
          buffer = Buffer.concat([buffer, chunk]);
          const headerEnd = buffer.indexOf('\r\n\r\n');
          if (headerEnd === -1) return;

          const responseString = buffer.slice(0, headerEnd).toString();
          const remainingData = buffer.slice(headerEnd + 4);
          targetSocket.off('data', onTargetData);

          if (!responseString.startsWith('HTTP/1.1 101')) {
            console.error('WebSocket proxy HTTP/1.1 handshake failed:', responseString);
            if (!stream.headersSent) {
              stream.respond({ ':status': 502 });
            }
            stream.end();
            cleanup();
            return;
          }

          // Relay the negotiated extension and subprotocol back to the client.
          // The client's offer (e.g. permessage-deflate) was forwarded to the
          // target, so the target may send compressed frames (RSV1 set); a
          // client that was never told the negotiation succeeded treats those
          // frames as a protocol violation and drops the connection.
          const responseHeaders: Record<string, string | number> = { ':status': 200 };
          for (const line of responseString.split('\r\n').slice(1)) {
            const separatorIndex = line.indexOf(':');
            if (separatorIndex === -1) continue;
            const name = line.slice(0, separatorIndex).trim().toLowerCase();
            if (name !== 'sec-websocket-extensions' && name !== 'sec-websocket-protocol') continue;
            responseHeaders[name] = line.slice(separatorIndex + 1).trim();
          }
          if (!stream.headersSent) {
            stream.respond(responseHeaders);
          }
          if (remainingData.length > 0) stream.write(remainingData);
          targetSocket.pipe(stream);
          stream.pipe(targetSocket);
        };

        targetSocket.on('data', onTargetData);
        targetSocket.on('error', (error) => {
          console.error('WebSocket HTTP/2 proxy target error:', error.message);
          cleanup();
        });
        targetSocket.on('close', cleanup);
        stream.on('error', cleanup);
        stream.on('close', cleanup);
        return;
      }

      stream.respond({ ':status': 404 });
      stream.end();
    });

    /**
     * Handle HTTP/1.1 WebSocket proxy upgrades
     */
    this.http2SecureServer.on('upgrade', (request, socket, head) => {
      // Before any answer: a client that resets the connection would otherwise end the process.
      socket.on('error', () => socket.destroy());

      const { headers, servedPath, authorized } = readRequest(request);

      if (!authorized) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="Dev Server"\r\n\r\n');
        return;
      }

      for (const { path: proxyPath, url: targetUrl } of proxyEntries) {
        if (servedPath.startsWith(proxyPath)) {
          // Disable Nagle's algorithm on client socket for lower latency
          request.socket.setNoDelay(true);

          const targetSocket = netConnect({
            host: targetUrl.hostname,
            port: Number(targetUrl.port) || 80,
            noDelay: true,
          });

          let cleaned = false;
          const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            targetSocket.destroy();
            socket.destroy();
          };

          targetSocket.on('connect', () => {
            // Forward the original upgrade request with all headers to target
            let headerString = `GET ${servedPath} HTTP/1.1\r\n`;
            for (const [key, value] of Object.entries(headers)) {
              if (key === 'host') {
                headerString += `Host: ${targetUrl.host}\r\n`;
              }
              else if (value !== undefined) {
                headerString += `${key}: ${Array.isArray(value) ? value.join(', ') : value}\r\n`;
              }
            }
            headerString += '\r\n';

            targetSocket.write(headerString);

            if (head.length > 0) {
              targetSocket.write(head);
            }

            // Pipe bidirectionally
            targetSocket.pipe(socket);
            socket.pipe(targetSocket);
          });

          targetSocket.on('error', (error) => {
            console.error('WebSocket proxy target error:', error.message);
            cleanup();
          });
          targetSocket.on('close', cleanup);
          socket.on('error', cleanup);
          socket.on('close', cleanup);

          return;
        }
      }

      // No proxy match - reject the upgrade request
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    });

    // Wait for the bind so `ready` and `urls` never vouch for a port another
    // process took after getPort checked it — that rejects `ready` instead.
    this.http2SecureServer.listen(requestedPort, host);
    await once(this.http2SecureServer, 'listening');

    const { port: serverPort } = this.http2SecureServer.address() as AddressInfo;
    this.urls = addresses.map(address => `https://${address}:${serverPort}${configuredBasePrefix}/${path}`);
  }

  refresh(): void {
    this.#refreshCount++;
    for (const response of this.#liveReloadResponses) {
      response.write('data: refresh\n\n');
    }
  }

  // Stop everything that keeps the process alive: the polling watcher, the
  // held-open live-reload streams, and the listening socket. It waits out a
  // setup still in progress, which would otherwise bind after the close. A
  // server whose `ready` rejected has no socket, or one that never bound:
  // closing it is a no-op rather than an error, so cleanup that runs either
  // way can call it.
  async close(): Promise<void> {
    await this.ready.catch(() => {});
    await this.#watcher?.close();
    for (const response of this.#liveReloadResponses) {
      response.destroy();
    }
    if (!this.http2SecureServer?.listening) return;
    await new Promise<void>((resolvePromise, rejectPromise) => {
      this.http2SecureServer.close(error => (error ? rejectPromise(error) : resolvePromise()));
    });
  }
}
