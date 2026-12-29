import { ok, rejects, strictEqual } from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { connect } from 'node:http2';
import { request as httpsRequest } from 'node:https';
import { type AddressInfo, connect as connectTcp } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import { after, before, describe, it, mock } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { connect as connectTls } from 'node:tls';

import { Server } from './server.ts';

const commandLinePath = join(import.meta.dirname, 'bin/index.ts');

// The servers started here, and the command lines they spawn, keep their certificates under a
// home of their own: the user's certificate authority may be trusted on this machine.
const homePath = await mkdtemp(join(tmpdir(), 'server-home-'));
process.env.HOME = homePath;
process.env.USERPROFILE = homePath;
after(() => rm(homePath, { recursive: true, force: true }));

// Read the state token the live-reload stream sends on connect, then hang up —
// the stream itself stays open forever, so it can never be read to its end.
async function fetchLiveReloadState(port: number): Promise<string> {
  const session = connect(`https://localhost:${port}`, { rejectUnauthorized: false });
  try {
    return await new Promise<string>((resolvePromise, rejectPromise) => {
      session.on('error', rejectPromise);
      const stream = session.request({ ':path': '/@livereload' });
      let body = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        body += chunk;
        const match = body.match(/event: state\ndata: (.*)\n/);
        if (match) resolvePromise(match[1]);
      });
      stream.on('error', rejectPromise);
    });
  }
  finally {
    session.close();
  }
}

async function fetchStatus(port: number, path: string): Promise<number> {
  const session = connect(`https://localhost:${port}`, { rejectUnauthorized: false });
  try {
    return await new Promise<number>((resolvePromise, rejectPromise) => {
      session.on('error', rejectPromise);
      const stream = session.request({ ':path': path });
      let status = 0;
      stream.on('response', (responseHeaders) => {
        status = Number(responseHeaders[':status']);
      });
      stream.on('data', () => {});
      stream.on('end', () => resolvePromise(status));
      stream.on('error', rejectPromise);
    });
  }
  finally {
    session.close();
  }
}

async function fetchResponse(port: number, path: string, requestHeaders: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  const session = connect(`https://localhost:${port}`, { rejectUnauthorized: false });
  try {
    return await new Promise((resolvePromise, rejectPromise) => {
      session.on('error', rejectPromise);
      const stream = session.request({ ':path': path, ...requestHeaders });
      let status = 0;
      let headers: Record<string, string> = {};
      let body = '';
      stream.setEncoding('utf8');
      stream.on('response', (responseHeaders) => {
        status = Number(responseHeaders[':status']);
        headers = responseHeaders as Record<string, string>;
      });
      stream.on('data', (chunk: string) => {
        body += chunk;
      });
      stream.on('end', () => resolvePromise({ status, headers, body }));
      stream.on('error', rejectPromise);
    });
  }
  finally {
    session.close();
  }
}

async function fetchBody(port: number, path: string, requestHeaders: Record<string, string> = {}): Promise<string> {
  return (await fetchResponse(port, path, requestHeaders)).body;
}

function boundPort(server: Server): number {
  const address = server.http2SecureServer.address();
  if (address === null || typeof address === 'string') throw new Error('server has no bound port');
  return address.port;
}

// Run the injected live-reload client against stubbed globals so the tests
// exercise its actual cancel contract, not just its source text. Node's native
// EventTarget/CustomEvent implement cancelable dispatch per spec, so no DOM
// library is needed.
function runInjectedClient(pageBody: string): { window: EventTarget; eventSource: EventTarget; reloadCount: () => number } {
  const scriptMatch = pageBody.match(/<script>([\s\S]*?)<\/script>/);
  ok(scriptMatch, 'expected an injected script in the served page');
  const windowStub = new EventTarget();
  let reloads = 0;
  const locationStub = { reload: () => reloads++ };
  const instances: EventTarget[] = [];
  class EventSourceStub extends EventTarget {
    constructor() {
      super();
      instances.push(this);
    }
  }
  new Function('window', 'location', 'EventSource', scriptMatch[1])(windowStub, locationStub, EventSourceStub);
  strictEqual(instances.length, 1, 'expected the client to open one EventSource');
  return { window: windowStub, eventSource: instances[0], reloadCount: () => reloads };
}

describe('live-reload client script', () => {
  let rootPath: string;
  let watchingServer: Server;
  let plainServer: Server;
  let watchingPage: string;

  before(async () => {
    rootPath = await mkdtemp(join(tmpdir(), 'server-test-'));
    await writeFile(join(rootPath, 'index.html'), '<html><head><title>test</title></head><body></body></html>');
    watchingServer = new Server({ rootPath, watch: true, port: 0 });
    plainServer = new Server({ rootPath, watch: false, port: 0 });
    await Promise.all([watchingServer.ready, plainServer.ready]);
    watchingPage = await fetchBody(boundPort(watchingServer), '/index.html');
  });

  after(async () => {
    await Promise.all([watchingServer.close(), plainServer.close()]);
    await rm(rootPath, { recursive: true, force: true });
  });

  it('reloads on a change message when nothing cancels the announcement', () => {
    const client = runInjectedClient(watchingPage);
    client.eventSource.dispatchEvent(new Event('message'));
    strictEqual(client.reloadCount(), 1);
  });

  it('skips the reload when a server:livereload listener prevents it', () => {
    const client = runInjectedClient(watchingPage);
    const reasons: unknown[] = [];
    client.window.addEventListener('server:livereload', (event) => {
      event.preventDefault();
      reasons.push((event as CustomEvent).detail.reason);
    });
    client.eventSource.dispatchEvent(new Event('message'));
    strictEqual(client.reloadCount(), 0, 'a prevented announcement must not reload');
    strictEqual(reasons[0], 'change');
  });

  it('stays quiet when a reconnect reaches the same server with nothing missed', () => {
    const client = runInjectedClient(watchingPage);
    const reasons: unknown[] = [];
    client.window.addEventListener('server:livereload', (event) => {
      event.preventDefault();
      reasons.push((event as CustomEvent).detail.reason);
    });
    client.eventSource.dispatchEvent(new MessageEvent('state', { data: 'server-1-0' }));
    client.eventSource.dispatchEvent(new MessageEvent('state', { data: 'server-1-0' }));
    strictEqual(reasons.length, 0, 'a dropped connection alone is not an update');
    strictEqual(client.reloadCount(), 0);
  });

  it('announces a reconnect when the state token moved on while it was away', () => {
    const client = runInjectedClient(watchingPage);
    const reasons: unknown[] = [];
    client.window.addEventListener('server:livereload', (event) => {
      event.preventDefault();
      reasons.push((event as CustomEvent).detail.reason);
    });
    client.eventSource.dispatchEvent(new MessageEvent('state', { data: 'server-1-0' }));
    strictEqual(reasons.length, 0, 'the first connection is not a reconnect');
    client.eventSource.dispatchEvent(new MessageEvent('state', { data: 'server-2-0' }));
    strictEqual(reasons[0], 'reconnect');
    strictEqual(client.reloadCount(), 0);
  });

  it('changes its state token when it refreshes, but not between connections', async () => {
    const state = await fetchLiveReloadState(boundPort(watchingServer));
    strictEqual(await fetchLiveReloadState(boundPort(watchingServer)), state, 'reconnecting alone must not move the token');
    watchingServer.refresh();
    ok(await fetchLiveReloadState(boundPort(watchingServer)) !== state, 'a refresh must move the token');
  });

  // Stylesheets used to be skipped here, on the assumption that a page swaps them
  // in without a reload. Nothing does that for CSS imported as a module script into
  // `adoptedStyleSheets`: the sheet is cached in the module map and carries no href,
  // so the edit is simply invisible. A page that can swap its own stylesheets cancels
  // the announcement instead — that hatch is tested above.
  it('refreshes when a served stylesheet changes', async () => {
    const stylesheet = join(rootPath, 'style.css');
    await writeFile(stylesheet, 'body { color: red; }');
    // Only files that have been served are watched, so the fetch is what arms this.
    await fetchBody(boundPort(watchingServer), '/style.css');
    const state = await fetchLiveReloadState(boundPort(watchingServer));
    await writeFile(stylesheet, 'body { color: blue; }');
    // The watcher polls, so the refresh lands a moment after the write.
    const deadline = Date.now() + 10_000;
    while (await fetchLiveReloadState(boundPort(watchingServer)) === state) {
      ok(Date.now() < deadline, 'a stylesheet change must move the state token');
    }
  });

  it('injects nothing when watch is off', async () => {
    const body = await fetchBody(boundPort(plainServer), '/index.html');
    ok(!body.includes('EventSource'), 'expected no live-reload client without watch');
    ok(!body.includes('server:livereload'), 'expected no livereload event wiring without watch');
  });
});

describe('forwarded prefix', () => {
  let fixturePath: string;
  let server: Server;
  let basedServer: Server;

  before(async () => {
    fixturePath = await mkdtemp(join(tmpdir(), 'server-test-fixture-'));
    await mkdir(join(fixturePath, 'node_modules', 'demo-package'), { recursive: true });
    await writeFile(join(fixturePath, 'node_modules', 'demo-package', 'package.json'), '{"name":"demo-package","main":"index.js"}');
    await writeFile(join(fixturePath, 'node_modules', 'demo-package', 'index.js'), 'export const demo = true;');
    // A package whose `./sub` entry has no directory on disk, so requesting its
    // package.json exercises the synthesized one.
    await mkdir(join(fixturePath, 'node_modules', 'subpath-package'), { recursive: true });
    await writeFile(
      join(fixturePath, 'node_modules', 'subpath-package', 'package.json'),
      '{"name":"subpath-package","type":"module","exports":{"./sub":"./dist/sub.js"}}',
    );
    await writeFile(join(fixturePath, 'module.js'), 'import { demo } from \'demo-package\';\nconsole.log(demo);');
    // A folder named like a prefix a proxy announces.
    await mkdir(join(fixturePath, '3000'));
    await writeFile(join(fixturePath, '3000', 'module.js'), 'import { demo } from \'demo-package\';\nconsole.log(demo, \'in the folder\');');
    for (const page of ['page.html', '3000/page.html']) {
      await writeFile(join(fixturePath, page), '<html><head></head><script type="module">import \'demo-package\';</script></html>');
    }
    await writeFile(join(fixturePath, 'unresolved.js'), 'import \'missing-from-module\'; import \'demo-package/missing-subpath\';');
    await mkdir(join(fixturePath, 'node_modules', 'broken-package'), { recursive: true });
    await writeFile(join(fixturePath, 'node_modules', 'broken-package', 'package.json'), '{"name":');
    await writeFile(join(fixturePath, 'broken-1.js'), 'import \'broken-package\'; import(\'//\' + location.host + \'/x.js\');');
    await writeFile(join(fixturePath, 'broken-2.js'), 'import \'broken-package\'; import \'demo-package/a%2Fb.js\';');
    await writeFile(join(fixturePath, 'broken.html'), '<head></head><script type="module" src="/broken-1.js"></script><script type="module" src="/broken-2.js"></script>');
    await writeFile(join(fixturePath, 'computed.js'), 'import(\'demo-package/\' + name + \'.js\'); import(\'demo-package/\'.concat(name)); import.meta.resolve(\'demo-package/\');');
    await writeFile(join(fixturePath, 'late.js'), 'import \'late-package\';');
    // Attributes without quotes, which HTML allows.
    await writeFile(join(fixturePath, 'unresolved.html'), '<head></head><script type=module src=/unresolved.js></script><script type=module>import \'missing-inline\';</script>');
    await writeFile(join(fixturePath, 'index.html'), '<html><head><title>test</title></head><body></body></html>');
    await writeFile(
      join(fixturePath, 'charset.html'),
      '<html><head>\n  <meta charset="UTF-8">\n  <script type="module" src="/module.js"></script>\n</head><body>Café — 東京</body></html>',
    );
    await writeFile(
      join(fixturePath, 'policy.html'),
      '<!doctype html><!-- <head> --><html class="[&>p]:block"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="script-src \'self\'"><script type="module" src="/module.js"></script></head></html>',
    );
    server = new Server({ rootPath: fixturePath, watch: true, port: 0 });
    basedServer = new Server({ rootPath: fixturePath, watch: true, base: 'mounted', port: 0 });
    await Promise.all([server.ready, basedServer.ready]);
  });

  after(async () => {
    await Promise.all([server.close(), basedServer.close()]);
    await rm(fixturePath, { recursive: true, force: true });
  });

  it('emits the announced prefix in the live-reload path', async () => {
    const body = await fetchBody(boundPort(server), '/index.html', { 'x-forwarded-prefix': '/mounted/app' });
    ok(body.includes('<title>test</title>'), 'expected the page behind the prefix to be served');
    ok(body.includes('new EventSource("/mounted/app/@livereload")'), 'expected the live-reload path under the prefix');
  });

  it('takes the path as it arrives, in a folder named like the announced prefix too', async () => {
    const inFolder = await fetchBody(boundPort(server), '/3000/module.js', { 'x-forwarded-prefix': '/3000' });
    ok(inFolder.includes('in the folder'), `expected 3000/module.js, got: ${inFolder}`);
    ok(inFolder.includes('\'/3000/node_modules/demo-package/index.js\''), `expected a rewritten specifier under the prefix, got: ${inFolder}`);
    const atRoot = await fetchBody(boundPort(server), '/module.js', { 'x-forwarded-prefix': '/3000' });
    ok(!atRoot.includes('in the folder'), `expected the root's module.js, got: ${atRoot}`);
  });

  it('keeps apart the import maps of two pages that share an address, one direct and one behind a prefix', async () => {
    const direct = await fetchBody(boundPort(server), '/3000/page.html');
    ok(direct.includes('"/node_modules/demo-package/index.js"'), `expected an unprefixed import map, got: ${direct}`);
    const prefixed = await fetchBody(boundPort(server), '/page.html', { 'x-forwarded-prefix': '/3000' });
    ok(prefixed.includes('"/3000/node_modules/demo-package/index.js"'), `expected an import map under the prefix, got: ${prefixed}`);
  });

  it('puts the announced prefix in front of the configured base, and strips only the base', async () => {
    const page = await fetchBody(boundPort(basedServer), '/mounted/index.html', { 'x-forwarded-prefix': '/app' });
    ok(page.includes('new EventSource("/app/mounted/@livereload")'), 'expected the live-reload path under both');
    const module = await fetchBody(boundPort(basedServer), '/mounted/module.js', { 'x-forwarded-prefix': '/app' });
    ok(module.includes('\'/app/mounted/node_modules/demo-package/index.js\''), `expected a rewritten specifier under both, got: ${module}`);
  });

  it('serves unprefixed requests untouched when no prefix is announced', async () => {
    const body = await fetchBody(boundPort(server), '/index.html');
    ok(body.includes('new EventSource("/@livereload")'), 'expected the live-reload path at the origin root');
  });

  it('falls back to the configured base when the announced prefix is not a plain path', async () => {
    for (const malformedPrefix of ['../../etc', '/mounted/../app', '/spaced value', `/${'a'.repeat(300)}`]) {
      const body = await fetchBody(boundPort(server), '/index.html', { 'x-forwarded-prefix': malformedPrefix });
      ok(body.includes('new EventSource("/@livereload")'), `expected the fallback to the origin root for ${JSON.stringify(malformedPrefix)}`);
    }
    const basedBody = await fetchBody(boundPort(basedServer), '/mounted/index.html', { 'x-forwarded-prefix': '../../etc' });
    ok(basedBody.includes('new EventSource("/mounted/@livereload")'), 'expected the fallback to land on the configured base prefix, not the origin root');
  });

  it('rewrites module specifiers under the announced prefix without poisoning the unprefixed variant', async () => {
    // The paths are rooted at the served root, not at the working directory the
    // test process happens to run from.
    const unprefixed = await fetchBody(boundPort(server), '/module.js');
    ok(unprefixed.includes('\'/node_modules/demo-package/index.js\''), `expected an unprefixed rewritten specifier, got: ${unprefixed}`);
    const prefixed = await fetchBody(boundPort(server), '/module.js', { 'x-forwarded-prefix': '/mounted/app' });
    ok(prefixed.includes('\'/mounted/app/node_modules/demo-package/index.js\''), `expected a rewritten specifier under the prefix, got: ${prefixed}`);
    const unprefixedAgain = await fetchBody(boundPort(server), '/module.js');
    strictEqual(unprefixedAgain, unprefixed, 'expected the prefixed variant to be cached separately');
  });

  it('says which bare import it could not resolve, in a module, an inline script or a computed import', async () => {
    const log = mock.method(console, 'log', () => {});
    try {
      await fetchBody(boundPort(server), '/unresolved.js');
      await fetchBody(boundPort(server), '/unresolved.html');
      await fetchResponse(boundPort(server), '/@resolve/missing-computed');
      const lines = log.mock.calls.map(call => String(call.arguments[0]));
      for (const specifier of ['missing-from-module', 'demo-package/missing-subpath', 'missing-inline', 'missing-computed']) {
        strictEqual(lines.filter(line => line.includes(`"${specifier}"`)).length, 1, `expected one line for ${specifier}, got: ${lines.join('\n')}`);
      }
    }
    finally {
      log.mock.restore();
    }
  });

  it('serves a page whose modules import a package an install left half-written', async () => {
    // Two modules, so that a crawl failing twice is not an unhandled rejection either.
    const { status, body } = await fetchResponse(boundPort(server), '/broken.html');
    strictEqual(status, 200);
    ok(body.includes('/@resolve/demo-package'), `expected the import map, got: ${body}`);
  });

  it('resolves an import once its package is installed, the importing module unchanged', async () => {
    ok((await fetchBody(boundPort(server), '/late.js')).includes('\'late-package\''));
    await mkdir(join(fixturePath, 'node_modules', 'late-package'));
    await writeFile(join(fixturePath, 'node_modules', 'late-package', 'package.json'), '{"name":"late-package","main":"index.js"}');
    await writeFile(join(fixturePath, 'node_modules', 'late-package', 'index.js'), '');
    ok((await fetchBody(boundPort(server), '/late.js')).includes('\'/node_modules/late-package/index.js\''));
  });

  // Each package names its file its own way, and `main.cjs` is there to be taken by mistake.
  for (const [form, describeEntry] of Object.entries({
    'a string': entry => ({ exports: `./${entry}/index.js` }),
    'conditions': entry => ({ main: './main.cjs', exports: { browser: './main.cjs', import: `./${entry}/index.js` } }),
    'a pattern': entry => ({ exports: { './*': `./${entry}/*.js` } }),
    'main': entry => ({ main: `${entry}/index.js` }),
  } satisfies { [form: string]: (entry: string) => object })) {
    it(`follows an import whose file moved, named by ${form}, the importing module unchanged`, async () => {
      const name = `moved-${form.replaceAll(' ', '-')}`;
      const specifier = form === 'a pattern' ? `${name}/index` : name;
      const packagePath = join(fixturePath, 'node_modules', name);
      const writePackage = (entry: string): Promise<void> => writeFile(join(packagePath, 'package.json'), JSON.stringify({ name, ...describeEntry(entry) }));
      await mkdir(join(packagePath, 'before'), { recursive: true });
      await writePackage('before');
      for (const file of ['before/index.js', 'index.js', 'main.cjs']) await writeFile(join(packagePath, file), '');
      // One module served as written, one transpiled.
      await mkdir(join(fixturePath, 'src'), { recursive: true });
      await writeFile(join(fixturePath, `${name}.js`), `import '${specifier}';`);
      await writeFile(join(fixturePath, 'src', `${name}.ts`), `import '${specifier}';`);
      await writeFile(join(fixturePath, `${name}.html`), `<head></head><script type="module" src="/${name}.js"></script>`);
      const expectEntry = async (entry: string): Promise<void> => {
        const address = `/node_modules/${name}/${entry}/index.js`;
        for (const path of [`/${name}.js`, `/dist/${name}.js`]) strictEqual(await fetchBody(boundPort(server), path), `import '${address}';`);
        const page = await fetchBody(boundPort(server), `/${name}.html`);
        ok(page.includes(`"${specifier}":"${address}"`), `expected ${address} in the import map, got: ${page}`);
      };
      await expectEntry('before');
      await rename(join(packagePath, 'before'), join(packagePath, 'after'));
      await writePackage('after');
      await expectEntry('after');
    });
  }

  it('moves a page\'s import map along with its modules when a scoped package is linked elsewhere', async () => {
    const linkPath = join(fixturePath, 'node_modules', '@scoped', 'linked');
    for (const version of ['1', '2']) {
      await mkdir(join(fixturePath, 'versions', version), { recursive: true });
      await writeFile(join(fixturePath, 'versions', version, 'package.json'), '{"name":"@scoped/linked","main":"index.js"}');
      await writeFile(join(fixturePath, 'versions', version, 'index.js'), '');
    }
    await mkdir(join(fixturePath, 'node_modules', '@scoped'));
    await writeFile(join(fixturePath, 'linked.js'), 'import \'@scoped/linked\';');
    await writeFile(join(fixturePath, 'linked.html'), '<head></head><script type="module">import \'@scoped/linked\'; import \'./linked.js\';</script>');
    for (const version of ['1', '2']) {
      await rm(linkPath, { force: true });
      await symlink(join(fixturePath, 'versions', version), linkPath);
      const page = await fetchBody(boundPort(server), '/linked.html');
      ok(page.includes(`"@scoped/linked":"/versions/${version}/index.js"`), `expected version ${version} in the import map, got: ${page}`);
      strictEqual(await fetchBody(boundPort(server), '/linked.js'), `import '/versions/${version}/index.js';`);
    }
  });

  it('leaves the start of a computed specifier as written', async () => {
    const source = await fetchBody(boundPort(server), '/computed.js');
    strictEqual(source, await readFile(join(fixturePath, 'computed.js'), 'utf8'));
  });

  it('leaves specifiers as written with resolveModules off', async () => {
    const untouchedServer = new Server({ rootPath: fixturePath, resolveModules: false, port: 0 });
    try {
      await untouchedServer.ready;
      for (const file of ['module.js', 'charset.html']) {
        strictEqual(await fetchBody(boundPort(untouchedServer), `/${file}`), await readFile(join(fixturePath, file), 'utf8'));
      }
    }
    finally {
      await untouchedServer.close();
    }
  });

  it('serves pages as UTF-8 and keeps a leading <meta charset> ahead of the import map', async () => {
    const response = await fetchResponse(boundPort(server), '/charset.html');
    strictEqual(response.headers['content-type'], 'text/html; charset=utf-8');
    ok(response.body.includes('Café — 東京'), 'expected the non-ASCII text intact');
    const importMapIndex = response.body.indexOf('<script type="importmap">');
    ok(importMapIndex !== -1, 'expected an injected import map');
    const charsetIndex = response.body.indexOf('<meta charset="UTF-8">');
    ok(charsetIndex !== -1 && charsetIndex < importMapIndex, 'expected the charset declaration before the import map');
  });

  it('inserts its scripts ahead of a Content-Security-Policy the page declares, which would refuse them', async () => {
    const body = await fetchBody(boundPort(server), '/policy.html');
    const importMapIndex = body.indexOf('<script type="importmap">');
    const liveReloadIndex = body.indexOf('new EventSource(');
    const policyIndex = body.indexOf('<meta http-equiv="Content-Security-Policy"');
    ok(importMapIndex !== -1 && importMapIndex < liveReloadIndex, 'expected the live-reload client after the import map');
    ok(liveReloadIndex < policyIndex, 'expected the live-reload client before the policy');
    ok(body.startsWith('<!doctype html><!-- <head> --><html class="[&>p]:block"><head><meta charset="UTF-8">'), 'expected the scripts in the <head>, not in a comment naming it');
  });

  it('synthesizes a package.json for a subpath export under a root outside the working directory', async () => {
    const body = await fetchBody(boundPort(server), '/node_modules/subpath-package/sub/package.json');
    strictEqual(JSON.parse(body).main, '../dist/sub.js');
  });
});

describe('directory listing', () => {
  let rootPath: string;
  let server: Server;

  before(async () => {
    rootPath = await mkdtemp(join(tmpdir(), 'server-listing-'));
    await writeFile(join(rootPath, 'video & clip.mp4'), 'binary');
    await mkdir(join(rootPath, '50% done'));
    await writeFile(join(rootPath, '50% done', 'report.txt'), 'report');
    await mkdir(join(rootPath, 'nested'));
    await writeFile(join(rootPath, 'nested', 'index.html'), '<html><body>nested index</body></html>');
    await writeFile(join(rootPath, '.env'), 'SECRET=value');
    server = new Server({ rootPath, watch: false, port: 0, directoryListing: true });
    await server.ready;
  });

  after(async () => {
    await server.close();
    await rm(rootPath, { recursive: true, force: true });
  });

  it('404s a directory with no index.html when listing is not enabled', async () => {
    const plainServer = new Server({ rootPath, watch: false, port: 0 });
    await plainServer.ready;
    try {
      strictEqual(await fetchStatus(boundPort(plainServer), '/'), 404);
    }
    finally {
      await plainServer.close();
    }
  });

  it('lists a directory that has no index.html instead of failing on the missing file', async () => {
    const body = await fetchBody(boundPort(server), '/');
    ok(body.includes('href="/video%20%26%20clip.mp4"'), `expected an encoded entry link, got: ${body}`);
    ok(body.includes('video &amp; clip.mp4'), 'expected the entry name escaped for HTML');
    ok(body.includes('href="/nested/"'), 'expected subdirectories to link with a trailing slash');
    ok(!body.includes('.env'), `expected dot entries left out of the listing, got: ${body}`);
  });

  it('encodes every path segment of an entry link, not just the entry name', async () => {
    const body = await fetchBody(boundPort(server), '/50%25%20done/');
    ok(body.includes('href="/50%25%20done/report.txt"'), `expected the ancestor directory name encoded too, got: ${body}`);
  });

  it('still serves index.html when the directory has one', async () => {
    const body = await fetchBody(boundPort(server), '/nested/');
    ok(body.includes('nested index'), `expected the directory's own index.html, got: ${body}`);
  });

  it('links entries under the announced prefix', async () => {
    const body = await fetchBody(boundPort(server), '/', { 'x-forwarded-prefix': '/mounted/app' });
    ok(body.includes('href="/mounted/app/video%20%26%20clip.mp4"'), `expected prefixed entry links, got: ${body}`);
  });

  it('answers a sub-app client-side route with that sub-app index.html', async () => {
    // `/nested/slide-3` is a route owned by the router in `/nested/`, not by whatever
    // page happens to sit at the served root.
    const body = await fetchBody(boundPort(server), '/nested/slide-3');
    ok(body.includes('nested index'), `expected the nested index.html, got: ${body}`);
  });

  it('refuses a percent-encoded path that climbs out of the served root', async () => {
    // Decoded before it is joined, so `%2e%2e%2f` is a real `../` by the time it hits the disk.
    strictEqual(await fetchStatus(boundPort(server), '/%2e%2e%2f%2e%2e%2fetc/hosts'), 404);
    strictEqual(await fetchStatus(boundPort(server), '/nested/../../../etc/hosts'), 404);
  });

  it('keeps serving after a 404 for a missing file', async () => {
    const missing = await fetchStatus(boundPort(server), '/gone.mp4');
    strictEqual(missing, 404);
    const stillUp = await fetchStatus(boundPort(server), '/video%20%26%20clip.mp4');
    strictEqual(stillUp, 200, 'expected the server to keep serving after a 404');
  });
});

describe('dot segments', () => {
  let rootPath: string;
  let server: Server;

  before(async () => {
    rootPath = await mkdtemp(join(tmpdir(), 'server-dot-'));
    await writeFile(join(rootPath, 'index.html'), '<html><body>index</body></html>');
    await writeFile(join(rootPath, '.env'), 'SECRET=value');
    await mkdir(join(rootPath, '.git'));
    await writeFile(join(rootPath, '.git', 'HEAD'), 'ref: refs/heads/main');
    await mkdir(join(rootPath, 'sub', '.git'), { recursive: true });
    await writeFile(join(rootPath, 'sub', '.git', 'HEAD'), 'ref: refs/heads/main');
    await mkdir(join(rootPath, 'node_modules', '.pnpm', 'package@1.0.0'), { recursive: true });
    await writeFile(join(rootPath, 'node_modules', '.pnpm', 'package@1.0.0', 'index.js'), 'export {};');
    await writeFile(join(rootPath, 'node_modules', '.pnpm', 'package@1.0.0', '.env'), 'SECRET=value');
    await writeFile(join(rootPath, 'node_modules', '.env'), 'SECRET=value');
    await mkdir(join(rootPath, '.well-known'));
    await writeFile(join(rootPath, '.well-known', 'security.txt'), 'Contact: mailto:security@example.com');
    await mkdir(join(rootPath, 'sub', 'ABC~1'));
    for (const name of ['ABCDEF~1.TXT', 'abcdef~1.txt', 'abcdef~1.js', 'sub/listed.txt', 'sub/ABC~1/file.txt', 'AB12CD~1', 'ABC~12.', 'ABC~1::$DATA', 'holiday~1.txt', 'main~12345678.js', 'photo~1-large.txt', 'notes.txt~', 'notes.~1~']) {
      await writeFile(join(rootPath, name), 'text');
    }
    server = new Server({ rootPath, watch: false, port: 0, directoryListing: true });
    await server.ready;
  });

  after(async () => {
    await server.close();
    await rm(rootPath, { recursive: true, force: true });
  });

  it('answers a path with a dot segment like a missing file', async () => {
    for (const path of ['/.env', '/.git/HEAD', '/sub/.git/HEAD', '/%2eenv', '/node_modules/.env', '/node_modules/.pnpm/package@1.0.0/.env']) {
      strictEqual(await fetchStatus(boundPort(server), path), 404, path);
    }
    strictEqual(await fetchStatus(boundPort(server), '/index.html'), 200);
  });

  it('answers a Windows short name like a missing file, and leaves it out of listings', async () => {
    for (const path of ['/ABCDEF~1.TXT', '/abcdef~1.txt', '/sub/ABC~1/file.txt', '/AB12CD~1', '/ABC~12.', '/ABC~1::$DATA', '/@resolve/./abcdef~1.js']) {
      strictEqual(await fetchStatus(boundPort(server), path), 404, path);
    }
    const body = await fetchBody(boundPort(server), '/sub/');
    ok(body.includes('listed.txt') && !body.includes('ABC~1'), `expected short names left out of the listing, got: ${body}`);
  });

  it('still serves a longer name that holds a tilde', async () => {
    for (const path of ['/holiday~1.txt', '/main~12345678.js', '/@resolve/./main~12345678.js', '/photo~1-large.txt', '/notes.txt~', '/notes.~1~']) {
      strictEqual(await fetchStatus(boundPort(server), path), 200, path);
    }
  });

  it('still serves .well-known and the package store bare imports resolve into', async () => {
    strictEqual(await fetchStatus(boundPort(server), '/.well-known/security.txt'), 200);
    strictEqual(await fetchStatus(boundPort(server), '/node_modules/.pnpm/package@1.0.0/index.js'), 200);
  });

  it('lists the package store, whose own name starts with a dot', async () => {
    const body = await fetchBody(boundPort(server), '/node_modules/.pnpm/');
    ok(body.includes('package@1.0.0'), `expected the store's entries listed, got: ${body}`);
  });
});

describe('server errors', () => {
  let rootPath: string;
  let server: Server;
  let detailedServer: Server;

  before(async () => {
    rootPath = await mkdtemp(join(tmpdir(), 'server-errors-'));
    await mkdir(join(rootPath, 'src'));
    // Type stripping cannot erase an enum, so building `dist/broken.js` from it throws.
    await writeFile(join(rootPath, 'src', 'broken.ts'), 'export enum Broken { A }\n');
    await writeFile(join(rootPath, 'file.txt'), 'not a directory');
    server = new Server({ rootPath, watch: false, port: 0 });
    detailedServer = new Server({ rootPath, watch: false, port: 0, errorDetails: true });
    await Promise.all([server.ready, detailedServer.ready]);
  });

  after(async () => {
    await Promise.all([server.close(), detailedServer.close()]);
    await rm(rootPath, { recursive: true, force: true });
  });

  it('keeps a 500 bodyless by default', async () => {
    const response = await fetchResponse(boundPort(server), '/dist/broken.js');
    strictEqual(response.status, 500);
    strictEqual(response.body, '');
  });

  it('says in the body of a 500 which file failed and why with errorDetails', async () => {
    const response = await fetchResponse(boundPort(detailedServer), '/dist/broken.js');
    strictEqual(response.status, 500);
    ok(response.body.startsWith('/dist/broken.js: '), `expected the path first, got: ${response.body}`);
    ok(/enum/i.test(response.body), `expected the error message, got: ${response.body}`);
    strictEqual(response.headers['x-content-type-options'], 'nosniff');
  });

  it('cuts the served root out of a filesystem error with errorDetails', async () => {
    // A path through a file fails its stat with ENOTDIR, whose message names the full path.
    const response = await fetchResponse(boundPort(detailedServer), '/file.txt/inner.js');
    strictEqual(response.status, 500);
    ok(response.body.includes('\'/file.txt/inner.js\''), `expected the served path in the message, got: ${response.body}`);
    ok(!response.body.includes(rootPath), `expected the served root cut out, got: ${response.body}`);
  });

  it('keeps a 404 bodyless with errorDetails', async () => {
    const response = await fetchResponse(boundPort(detailedServer), '/dist/missing.js');
    strictEqual(response.status, 404);
    strictEqual(response.body, '');
  });
});

// A <video> asks for ranges, and Safari will not play a file from a server that
// answers one with the whole thing.
describe('range requests', () => {
  const content = '0123456789';
  let rootPath: string;
  let server: Server;

  before(async () => {
    rootPath = await mkdtemp(join(tmpdir(), 'server-range-'));
    await writeFile(join(rootPath, 'clip.mp4'), content);
    // Big enough that the read stream is still mid-pipe when the client hangs up.
    await writeFile(join(rootPath, 'long.mp4'), 'x'.repeat(4 * 1024 * 1024));
    server = new Server({ rootPath, watch: false, port: 0 });
    await server.ready;
  });

  after(async () => {
    await server.close();
    await rm(rootPath, { recursive: true, force: true });
  });

  it('answers a whole-file request with the file and advertises ranges', async () => {
    const { status, headers, body } = await fetchResponse(boundPort(server), '/clip.mp4');
    strictEqual(status, 200);
    strictEqual(body, content);
    strictEqual(headers['accept-ranges'], 'bytes');
  });

  it('answers a range with that range, not the whole file', async () => {
    const { status, headers, body } = await fetchResponse(boundPort(server), '/clip.mp4', { range: 'bytes=2-5' });
    strictEqual(status, 206);
    strictEqual(body, '2345');
    strictEqual(headers['content-range'], `bytes 2-5/${content.length}`);
    strictEqual(Number(headers['content-length']), 4);
  });

  it('reads an open range to the end, and a suffix range back from it', async () => {
    const open = await fetchResponse(boundPort(server), '/clip.mp4', { range: 'bytes=7-' });
    strictEqual(open.status, 206);
    strictEqual(open.body, '789');
    strictEqual(open.headers['content-range'], `bytes 7-9/${content.length}`);

    const suffix = await fetchResponse(boundPort(server), '/clip.mp4', { range: 'bytes=-3' });
    strictEqual(suffix.status, 206);
    strictEqual(suffix.body, '789');
  });

  it('refuses a range that starts past the end', async () => {
    const { status, headers } = await fetchResponse(boundPort(server), '/clip.mp4', { range: 'bytes=99-' });
    strictEqual(status, 416);
    strictEqual(headers['content-range'], `bytes */${content.length}`);
  });

  it('survives a client cancelling mid-file', async () => {
    // A guard rather than a reproduction: the respondWithFile crash this streaming
    // replaced does not fire on current Node, so this holds the new path to the same
    // contract instead — a client hanging up mid-file leaves the server serving.
    const session = connect(`https://localhost:${boundPort(server)}`, { rejectUnauthorized: false });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      session.on('error', rejectPromise);
      const stream = session.request({ ':path': '/long.mp4' });
      stream.on('data', () => stream.destroy());
      stream.on('close', () => resolvePromise());
    });
    session.close();

    const { status } = await fetchResponse(boundPort(server), '/clip.mp4');
    strictEqual(status, 200, 'expected the server to keep serving after a cancelled stream');
  });
});

describe('protocols', { timeout: 30_000 }, () => {
  const authorization = `Basic ${Buffer.from('user:password').toString('base64')}`;
  const proxiedUrls: string[] = [];
  const announcedPrefixes: unknown[] = [];
  const target = createServer(async (request, response) => {
    proxiedUrls.push(request.url ?? '');
    announcedPrefixes.push(request.headers['x-forwarded-prefix']);
    response.end(`${request.method} ${request.headers['x-forwarded-host']} ${await text(request)}`);
  }).on('upgrade', (request, socket) => {
    announcedPrefixes.push(request.headers['x-forwarded-prefix']);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Protocol: echo\r\n\r\n');
    socket.pipe(socket);
  });
  let rootPath: string;
  let server: Server;

  before(async () => {
    await once(target.listen(0, '127.0.0.1'), 'listening');
    rootPath = await mkdtemp(join(tmpdir(), 'server-protocols-'));
    await writeFile(join(rootPath, 'clip.mp4'), '0123456789');
    const targetUrl = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
    server = new Server({
      rootPath,
      port: 0,
      auth: 'user:password',
      proxy: { '/api': targetUrl, '//': targetUrl, '/unreachable': 'http://127.0.0.1:1' },
    });
    await server.ready;
  });

  after(async () => {
    await server.close();
    target.closeAllConnections();
    target.close();
    await rm(rootPath, { recursive: true, force: true });
  });

  // `https` speaks HTTP/1.1 only.
  function requestHttp1(path: string, { method, headers }: { method?: string; headers?: Record<string, string> } = {}) {
    return httpsRequest({ host: 'localhost', port: boundPort(server), path, method, headers: { authorization, ...headers }, rejectUnauthorized: false });
  }

  async function fetchHttp1(path: string, options?: Parameters<typeof requestHttp1>[1], body?: string): Promise<IncomingMessage> {
    const [response] = await once(requestHttp1(path, options).end(body), 'response');
    return response;
  }

  it('answers an HTTP/1.1 request for a file, and a range of it', async () => {
    const whole = await fetchHttp1('/clip.mp4');
    strictEqual(whole.httpVersion, '1.1');
    strictEqual(whole.statusCode, 200);
    strictEqual(await text(whole), '0123456789');

    const range = await fetchHttp1('/clip.mp4', { headers: { range: 'bytes=2-5' } });
    strictEqual(range.statusCode, 206);
    strictEqual(await text(range), '2345');
  });

  it('answers every HTTP/1.1 request sent ahead on one connection, past a body its target left unread', async () => {
    const socket = connectTls({ host: 'localhost', port: boundPort(server), rejectUnauthorized: false });
    const file = `GET /clip.mp4 HTTP/1.1\r\nHost: localhost\r\nAuthorization: ${authorization}\r\n`;
    const body = 'x'.repeat(1024 * 1024);
    socket.write(`${file}\r\nPOST /unreachable HTTP/1.1\r\nHost: localhost\r\nAuthorization: ${authorization}\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    socket.write(`${file}\r\n${file}Connection: close\r\n\r\n`);
    strictEqual((await text(socket)).match(/(?<=HTTP\/1\.1 )\d+/g)?.join(), '200,502,200,200');
  });

  it('hangs up over HTTP/1.1 when a file shrinks while it is served, rather than answer the next request inside it', async () => {
    const path = join(rootPath, 'shrinking.mp4');
    await writeFile(path, 'x'.repeat(32 * 1024 * 1024));
    const socket = connectTls({ host: 'localhost', port: boundPort(server), rejectUnauthorized: false });
    socket.on('error', () => {});
    const request = (name: string) => `GET /${name} HTTP/1.1\r\nHost: localhost\r\nAuthorization: ${authorization}\r\n\r\n`;
    socket.write(request('shrinking.mp4') + request('clip.mp4'));
    // Left unread past its first bytes, the answer is still being sent when the file is cut.
    await once(socket, 'readable');
    await truncate(path, 1024 * 1024);
    let received = '';
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1');
    });
    await once(socket, 'close');
    strictEqual(received.match(/HTTP\/1\.1 200/g)?.length, 1);
  });

  it('survives clients that reset a refused WebSocket upgrade', async () => {
    // Watched rather than awaited: in this process the test runner catches what would end a server's.
    const onUncaught = mock.fn();
    process.on('uncaughtExceptionMonitor', onUncaught);
    // Which reset lands while the refusal is being written is up to timing, so there are several.
    for (let attempt = 0; attempt < 30; attempt++) {
      const connection = connectTcp(boundPort(server), 'localhost');
      // Node crashes when TLS wraps a socket that then moves on to the next address of its host.
      await once(connection, 'connect');
      const socket = connectTls({ socket: connection, rejectUnauthorized: false });
      socket.on('error', () => {});
      await once(socket, 'secureConnect');
      socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nContent-Length: 1\r\n\r\n');
      await setTimeout(attempt % 5 * 2);
      connection.resetAndDestroy();
    }
    const response = await fetchHttp1('/clip.mp4');
    strictEqual(await text(response), '0123456789');
    process.off('uncaughtExceptionMonitor', onUncaught);
    strictEqual(onUncaught.mock.callCount(), 0);
  });

  it('proxies to its target alone, whatever host the path starts with', async () => {
    const response = await fetchHttp1('//other-host.invalid/file');
    strictEqual(response.statusCode, 200);
    response.resume();
    strictEqual(proxiedUrls.at(-1), '//other-host.invalid/file');
  });

  it('proxies only what is under the proxy path, over HTTP and WebSocket', async () => {
    const statusOf = async (path: string, headers: Record<string, string> = {}): Promise<number | undefined> => {
      const response = await fetchHttp1(path, { headers });
      response.resume();
      return response.statusCode;
    };
    const session = connect(`https://localhost:${boundPort(server)}`, { rejectUnauthorized: false });
    await once(session, 'remoteSettings');
    proxiedUrls.length = 0;
    announcedPrefixes.length = 0;
    for (const path of ['/api/../admin.txt', '/api/%2e%2E/admin.txt', '/api/..\\admin.txt', '/api/..%2Fadmin.txt', '/api/%2e%2e%5cadmin.txt', '/api/..;/admin.txt', '/api/..%3Bx%2Fadmin.txt', '/apixyz.txt']) {
      strictEqual(await statusOf(path), 404, path);
      strictEqual(await statusOf(path, { connection: 'Upgrade', upgrade: 'websocket' }), 404, path);
      const stream = session.request({ ':method': 'CONNECT', ':protocol': 'websocket', ':path': path, authorization });
      strictEqual((await once(stream, 'response'))[0][':status'], 404, path);
      stream.destroy();
    }
    session.close();
    strictEqual(announcedPrefixes.length, 0, 'the target was reached');

    for (const path of ['/api', '/api?query=../x', '/api/file', '/api/a%2Fb', '/api/file;a=b', '/other/../api/file']) strictEqual(await statusOf(path), 200, path);
    strictEqual(proxiedUrls.join(), '/api,/api?query=../x,/api/file,/api/a%2Fb,/api/file;a=b,/api/file');
  });

  it('refuses an HTTP/1.1 request without the credentials', async () => {
    const response = await fetchHttp1('/clip.mp4', { headers: { authorization: '' } });
    strictEqual(response.statusCode, 401);
    response.resume();
  });

  it('proxies an HTTP/1.1 request with its body', async () => {
    const response = await fetchHttp1('/api', { method: 'POST' }, 'body');
    strictEqual(await text(response), `POST localhost:${boundPort(server)} body`);
  });

  it('keeps a proxied body of unknown length inside its request', async () => {
    const expected = `DELETE localhost:${boundPort(server)} body`;
    const response = await fetchHttp1('/api', { method: 'DELETE', headers: { 'transfer-encoding': 'chunked' } }, 'body');
    strictEqual(await text(response), expected);

    const session = connect(`https://localhost:${boundPort(server)}`, { rejectUnauthorized: false });
    const stream = session.request({ ':method': 'DELETE', ':path': '/api', authorization }, { endStream: false });
    stream.end('body');
    strictEqual(await text(stream), expected);
    session.close();
  });

  it('proxies a WebSocket opened over HTTP/1.1', async () => {
    const request = requestHttp1('/api', { headers: { connection: 'Upgrade', upgrade: 'websocket' } }).end();
    const [response, socket] = await once(request, 'upgrade');
    strictEqual(response.headers['sec-websocket-protocol'], 'echo');
    socket.write('frame');
    strictEqual(String((await once(socket, 'data'))[0]), 'frame');
    socket.destroy();
  });

  it('announces to a proxy target all that was removed from the path, its own base included', async () => {
    const proxy = { '/api': `http://127.0.0.1:${(target.address() as AddressInfo).port}` };
    const basedServer = new Server({ rootPath, port: 0, base: 'mounted', proxy });
    await basedServer.ready;
    const port = boundPort(basedServer);
    try {
      for (const [announced, expected] of [['/app', '/app/mounted'], ['../malformed', '/mounted']]) {
        const headers = { 'x-forwarded-prefix': announced };
        announcedPrefixes.length = 0;
        await fetchBody(port, '/mounted/api', headers);
        const upgrade = httpsRequest({ host: 'localhost', port, path: '/mounted/api', headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket' }, rejectUnauthorized: false }).end();
        (await once(upgrade, 'upgrade'))[1].destroy();
        const session = connect(`https://localhost:${port}`, { rejectUnauthorized: false });
        await once(session, 'remoteSettings');
        const stream = session.request({ ':method': 'CONNECT', ':protocol': 'websocket', ':path': '/mounted/api', ...headers });
        await once(stream, 'response');
        stream.destroy();
        session.close();
        strictEqual(announcedPrefixes.join(), [expected, expected, expected].join());
      }
    }
    finally {
      await basedServer.close();
    }
    await fetchHttp1('/api', { headers: { 'x-forwarded-prefix': '../malformed' } });
    strictEqual(announcedPrefixes.at(-1), undefined);
  });

  it('proxies a WebSocket opened over HTTP/2, only with the credentials', async () => {
    const session = connect(`https://localhost:${boundPort(server)}`, { rejectUnauthorized: false });
    await once(session, 'remoteSettings');
    const webSocketHeaders = { ':method': 'CONNECT', ':protocol': 'websocket', ':path': '/api' };

    const refused = session.request(webSocketHeaders);
    strictEqual((await once(refused, 'response'))[0][':status'], 401);
    refused.destroy();

    const stream = session.request({ ...webSocketHeaders, authorization });
    const [headers] = await once(stream, 'response');
    strictEqual(headers[':status'], 200);
    strictEqual(headers['sec-websocket-protocol'], 'echo');
    stream.write('frame');
    strictEqual(String((await once(stream, 'data'))[0]), 'frame');
    stream.destroy();
    session.close();
  });
});

// The startup banner belongs to the CLI: an in-process server must not print its
// URLs into the middle of a caller's output, yet still tell the caller where it is.
describe('startup', () => {
  it('reports its URLs without printing them', async () => {
    const rootPath = await mkdtemp(join(tmpdir(), 'server-startup-'));
    const log = mock.method(console, 'log', () => {});
    const server = new Server({ rootPath, watch: false, port: 0, base: 'mounted', path: 'page.html' });
    try {
      await server.ready;
    }
    finally {
      log.mock.restore();
    }
    try {
      strictEqual(server.urls[0], `https://localhost:${boundPort(server)}/mounted/page.html`);
      const printed = log.mock.calls.flatMap(call => call.arguments).join('\n');
      ok(server.urls.every(url => !printed.includes(url)), `expected no URL printed, got: ${printed}`);
    }
    finally {
      await server.close();
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it('closes a server whose start failed, without throwing', async () => {
    const rootPath = await mkdtemp(join(tmpdir(), 'server-startup-'));
    // A documentation address (TEST-NET-1) is never this machine's, so the bind fails.
    const server = new Server({ rootPath, watch: false, port: 0, host: '192.0.2.1' });
    try {
      await rejects(server.ready);
      await server.close();
    }
    finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it('closes a server still starting once it has bound, rather than leaving it listening', async () => {
    const rootPath = await mkdtemp(join(tmpdir(), 'server-startup-'));
    const server = new Server({ rootPath, watch: false, port: 0 });
    try {
      await server.close();
      ok(!server.http2SecureServer.listening, 'expected the server to be closed');
    }
    finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });
});

describe('certificate cache', () => {
  const certificatesPath = join(homePath, '.local/share/damienmortini-server/.certificates');

  it('keeps its certificates in a per-user data directory', async () => {
    const server = new Server({ rootPath: join(homePath, '.local/share'), watch: false, port: 0 });
    try {
      await server.ready;
      for (const name of ['certificate-authority.key', 'localhost.key']) {
        strictEqual((await stat(join(certificatesPath, name))).mode & 0o777, 0o600);
        strictEqual(await fetchStatus(boundPort(server), `/damienmortini-server/.certificates/${name}`), 404);
      }
    }
    finally {
      await server.close();
    }
  });

  // Servers starting at once on an empty cache can leave one's certificate beside another's
  // key.
  it('replaces a cached certificate whose key is not its own, instead of failing to start', async () => {
    const rootPath = await mkdtemp(join(tmpdir(), 'server-certificate-'));
    const warmup = new Server({ rootPath, watch: false, port: 0 });
    await warmup.ready;
    await warmup.close();
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    await writeFile(join(certificatesPath, 'localhost.key'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const server = new Server({ rootPath, watch: false, port: 0 });
    try {
      await server.ready;
      strictEqual(await fetchStatus(boundPort(server), '/missing'), 404);
      const [cert, key] = await Promise.all(['localhost.crt', 'localhost.key'].map(name => readFile(join(certificatesPath, name), 'utf-8')));
      ok(new X509Certificate(cert).checkPrivateKey(createPrivateKey(key)), 'expected the cache to hold a matching pair again');
    }
    finally {
      await server.close();
      await rm(rootPath, { recursive: true, force: true });
    }
  });
});

describe('port', () => {
  it('starts on a port near the top of the range', async () => {
    const rootPath = await mkdtemp(join(tmpdir(), 'server-port-'));
    const server = new Server({ rootPath, watch: false, port: 65500 });
    try {
      await server.ready;
      ok(boundPort(server) >= 65500, `expected a port from 65500, got ${boundPort(server)}`);
    }
    finally {
      await server.close();
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it('moves up from a port that is taken', async () => {
    const rootPath = await mkdtemp(join(tmpdir(), 'server-port-'));
    const taken = createServer().listen(0, '127.0.0.1');
    await once(taken, 'listening');
    const takenPort = (taken.address() as AddressInfo).port;
    const server = new Server({ rootPath, watch: false, port: takenPort });
    try {
      await server.ready;
      ok(boundPort(server) > takenPort, `expected a port above ${takenPort}, got ${boundPort(server)}`);
      strictEqual(server.urls[0], `https://localhost:${boundPort(server)}/`);
    }
    finally {
      await server.close();
      taken.close();
      await rm(rootPath, { recursive: true, force: true });
    }
  });
});

// A development server is reachable from the network only when asked to be.
describe('listening address', () => {
  it('listens on loopback by default, and on every interface when asked', async () => {
    const rootPath = await mkdtemp(join(tmpdir(), 'server-host-'));
    const loopbackServer = new Server({ rootPath, watch: false, port: 0 });
    const exposedServer = new Server({ rootPath, watch: false, port: 0, host: '0.0.0.0' });
    try {
      await Promise.all([loopbackServer.ready, exposedServer.ready]);
      strictEqual((loopbackServer.http2SecureServer.address() as AddressInfo).address, '127.0.0.1');
      strictEqual(loopbackServer.urls.length, 1, 'a loopback server must not advertise external URLs');
      strictEqual((exposedServer.http2SecureServer.address() as AddressInfo).address, '0.0.0.0');
      const externalAddresses = Object.values(networkInterfaces()).flat().filter(networkInterface => networkInterface?.family === 'IPv4' && !networkInterface.internal);
      strictEqual(exposedServer.urls.length, 1 + externalAddresses.length, 'an exposed server must advertise each external interface');
      strictEqual(await fetchStatus(boundPort(loopbackServer), '/missing'), 404);
    }
    finally {
      await Promise.all([loopbackServer.close(), exposedServer.close()]);
      await rm(rootPath, { recursive: true, force: true });
    }
  });
});

// Run the command line to its exit; one that starts serving instead is killed, with a null code.
async function runCommandLine(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [commandLinePath, ...args], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 25_000 });
  const [stdout, stderr, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')]);
  return { code, stdout, stderr };
}

// Run the command line until it has printed its local URL, and hand that URL to `use`.
async function withCommandLine(args: string[], use: (url: URL) => Promise<void>): Promise<void> {
  const child = spawn(process.execPath, [commandLinePath, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    // The first URL printed is the local one, once the server is ready —
    // after any certificate setup lines.
    let url = '';
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('https://')) {
        url = line;
        break;
      }
    }
    // Keep draining, so the rest of the banner never fills the pipe and blocks the child.
    child.stdout.resume();
    ok(url, 'expected the server to print its URL');
    await use(new URL(url));
  }
  finally {
    child.kill();
  }
}

describe('command line', () => {
  let rootPath: string;

  before(async () => {
    rootPath = await mkdtemp(join(tmpdir(), 'server-cli-'));
    await writeFile(join(rootPath, 'index.html'), '<html><head></head><body></body></html>');
    await mkdir(join(rootPath, 'pages'));
    await writeFile(join(rootPath, 'pages/index.html'), '<html><head></head><body>pages</body></html>');
  });

  after(async () => {
    await rm(rootPath, { recursive: true, force: true });
  });

  it('serves pages without the live-reload client under --no-live-reload', { timeout: 30_000 }, async () => {
    await withCommandLine(['--root', rootPath, '--port', '0', '--no-live-reload'], async (url) => {
      const body = await fetchBody(Number(url.port), '/');
      ok(body.includes('<body>'), 'expected the page to be served');
      ok(!body.includes('EventSource'), 'expected no live-reload client under --no-live-reload');
    });
  });

  it('takes a value written --option=value', { timeout: 30_000 }, async () => {
    await withCommandLine([`--root=${rootPath}`, '--path=pages', '--port=0', '--no-live-reload'], async (url) => {
      strictEqual(url.pathname, '/pages');
      ok((await fetchBody(Number(url.port), '/pages/')).includes('<body>pages'), 'expected the directory to be served');
    });
  });

  it('takes the options after the `--` pnpm forwards', { timeout: 30_000 }, async () => {
    await withCommandLine(['--root', rootPath, '--no-live-reload', '--', '--port', '0', '--path', 'pages'], async (url) => {
      strictEqual(url.pathname, '/pages');
    });
  });

  it('proxies each --proxy path to the target after it', { timeout: 30_000 }, async () => {
    const targets = ['first', 'second'].map(name => createServer((_request, response) => response.end(name)).listen(0, '127.0.0.1'));
    try {
      await Promise.all(targets.map(target => target.listening || once(target, 'listening')));
      const [first, second] = targets.map(target => `http://127.0.0.1:${(target.address() as AddressInfo).port}`);
      await withCommandLine(['--root', rootPath, '--proxy', '/first', first, '--port', '0', '--proxy=/second', second, '--no-live-reload'], async (url) => {
        strictEqual(await fetchBody(Number(url.port), '/first/'), 'first');
        strictEqual(await fetchBody(Number(url.port), '/second/'), 'second');
      });
    }
    finally {
      for (const target of targets) target.close();
    }
  });

  it('prints its usage under --help', { timeout: 30_000 }, async () => {
    const { code, stdout, stderr } = await runCommandLine(['--help']);
    strictEqual(code, 0, stderr);
    ok(stdout.startsWith('Usage: server '), stdout);
  });

  it('refuses arguments it does not know, without starting', { timeout: 60_000 }, async () => {
    await Promise.all([
      ['--unknown'],
      ['--unknown=value'],
      ['stray'],
      ['--path'],
      ['--port', 'abc'],
      ['--port', ''],
      ['--port=-1'],
      ['--proxy', '/api'],
      ['--proxy', '/api', '--verbose', 'http://127.0.0.1:1'],
      ['--proxy', '', 'http://127.0.0.1:1'],
      ['--proxy', '/api', 'http://127.0.0.1:1', 'stray'],
    ].map(async (args) => {
      const { code, stdout, stderr } = await runCommandLine(args);
      const label = JSON.stringify(args);
      strictEqual(code, 1, `${label}: ${stderr}`);
      strictEqual(stdout, '', `${label}: expected no URL printed`);
      ok(stderr.includes('Usage: server '), `${label}: ${stderr}`);
    }));
  });
});

it('the source condition loads the server from its TypeScript', () => {
  const output = execFileSync(process.execPath, ['--conditions=source', '--input-type=module', '-e', 'const { Server } = await import(\'@damienmortini/server\'); console.log(import.meta.resolve(\'@damienmortini/server\'), typeof Server);'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  ok(/\/src\/index\.ts function\n$/.test(output), output);
  const built = execFileSync(process.execPath, ['--input-type=module', '-e', 'console.log(import.meta.resolve(\'@damienmortini/server\'), import.meta.resolve(\'@damienmortini/server/package.json\'));'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  ok(/\/dist\/index\.js \S+\/package\.json\n$/.test(built), built);
});
