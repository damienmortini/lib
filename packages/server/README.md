# @damienmortini/server

Simple live reloading HTTP2 server for development, which answers HTTP/1.1 clients too

```
npx server [--path <path>] [--root <path>] [--base <base>] [--port <port>] [--host <address>]
           [--watch <path>] [--watch-ignore <a,b>] [--proxy <path> <target>]
           [--auth <user:pass>] [--external-certificate] [--no-resolve-modules]
           [--directory-listing] [--no-live-reload] [--error-details] [--verbose] [--help]
```

An option's value may also be written `--option=value`, and must be when it
starts with a `-`. An unknown option, or an argument no option takes, prints the
usage and exits with an error.

The server listens on loopback (`127.0.0.1`) only, so nothing else on the
network can reach it; `--host 0.0.0.0` exposes it on every interface, to open
the page from another device — the startup banner then prints each external URL
with a QR code.

The server takes `--port` (3000 by default), or the next free port above it when that one is
taken. `--port 0` leaves the choice to the system, at the moment the server binds, so two
servers started together never land on the same port; the URL it prints says which it got.

`--watch` and `--proxy` may be repeated. A `--proxy` path matches whole segments, once `..` is
resolved: `/api` covers `/api` and `/api/users`, not `/apixyz`, `/api/../admin` nor
`/api/..%2Fadmin`; one ending in `/` covers what is below it. `--directory-listing` serves a
browsable listing for a directory that has no `index.html`, which otherwise
404s; it is off by default because a listing exposes every file name under the
served root. A path with any segment starting with `.` — `.env`, `.git/`,
`.npmrc` — 404s like a missing file and is left out of listings, except
`.well-known` and the `node_modules/.pnpm/` store pnpm resolves packages into.
A segment shaped like a Windows short name (`ABCDEF~1.TXT`: a few characters, `~` and
a number, at most eight before the extension) 404s too, on every platform: request the
file by its full name.
Live reload is on by default; `--no-live-reload` turns it off, and
with it all file watching (`--watch` is then ignored), so served pages hold no
open connection and a one-shot headless load (`chrome --headless --dump-dom`)
can finish. `--error-details` puts the failing path and the error message in the
body of a 500, which is otherwise empty; it is off by default because the message
can name files and paths on the serving machine. The `--auth`
credential can also be passed as `SERVER_AUTH` in the environment, which keeps it
out of argv — and so out of `ps` and `/proc/<pid>/cmdline`; the flag wins when
both are set.

## TypeScript served from source (no build step)

A request for `<package>/dist/<path>.js` is served from the sibling
`<package>/src/<path>.ts` whenever that source exists — the source always wins,
so a stale `dist/` on disk is never served. Types are stripped with
`node:module`'s `stripTypeScriptTypes`; the module body is otherwise unchanged,
apart from the bare-specifier rewrite described below.

HTML can therefore keep pointing `<script src=".../dist/element/index.js">` at
the published path: edit the `.ts` source and reload, with no build to run and
no `dist/` to refresh. Keep pointing at that `dist/` URL rather than at `src/` —
the mapping is keyed on `/dist/`, so a direct `.ts` request is served raw and
the browser rejects it on MIME grounds.

## Importing the server from source

A program importing `Server` gets `dist/` by default. Under `node --conditions=source` a checkout
linked into another repository loads `src/` instead, so its last build going stale does not matter.
Node refuses to strip types under `node_modules`, so an installed copy throws under that flag, and
the `server` command always runs `dist/`.

## Certificates

The server signs its HTTPS certificate with a certificate authority it creates on first start,
one per user, both kept in `.local/share/damienmortini-server/.certificates` under your home
directory. Trust `certificate-authority.crt` from there on a device to browse without
certificate warnings. Deleting that directory makes the next start create a new authority, to
trust again. The home directory must be writable: where it is not, as in some containers, set
`HOME` to one that is.

### Removing an authority trusted earlier

Earlier versions kept their certificates in a `certificates` folder inside the package. Those
are no longer used: delete the folder where it is still there (pnpm can keep the one of an
earlier version under `node_modules/.pnpm/`), and remove its authority from every device that
trusted it. It is listed as `Development CA (<computer name>)`, perhaps with a word
before it. Each install had its own, so there may be several: remove them all. The current one
is `Dev server CA (<computer name>)`.

- **macOS**: Keychain Access, search for `Development CA`, delete it.
- **Windows**: `certmgr.msc` (`certlm.msc` when trusted for the whole computer), Trusted Root
  Certification Authorities, Certificates, delete it.
- **Linux**: delete the copy you added, in `/usr/local/share/ca-certificates/` on Debian and
  Ubuntu, then run `sudo update-ca-certificates --fresh`. In Chrome's own store,
  `$HOME/.pki/nssdb` or else `$HOME/.local/share/pki/nssdb`, `certutil -d sql:<store> -L` lists
  it and `certutil -d sql:<store> -D -n '<name>'` deletes it.
- **Android**: Settings, search for "Trusted credentials", User tab, open it, remove it.
- **iOS**: Settings, General, VPN & Device Management, remove its profile.
- **Firefox**, which keeps its own list: Settings, Certificates, View Certificates, Authorities.

## Bare specifiers in the browser

Every served HTML page gets a generated
`<script type="importmap">` injected at the top of its `<head>`, after a leading
`<meta charset>`. **Browser code
can import installed packages by bare name, exactly like Node** — there is no
need to fetch a `package.json` and compute a path by hand:

```js
import { Signal } from '@damienmortini/signal';

const module = await import(`@app/${name}-element/demo`); // computed names and subpaths too
```

Only bare specifiers go through the map. Relative imports must carry real
extensions (`./x.js`) — they are standard browser ESM and pass through as-is.

Resolution anchors on the served root (`--root`, defaulting to the working
directory), so the tree the server serves is the tree it resolves against
wherever the process itself was started from.

### What gets an entry

The server crawls the page's module graph — the `<script type="module">` tags
and their imports, transitively — and adds:

- **One entry per bare specifier the crawl reached**, pointing at the canonical
  served URL of that module. Each specifier is resolved from the importing
  module's own location (Node semantics, so pnpm-style nested `node_modules`
  work), and symlinks are collapsed so a package reached through different
  links still maps to a single URL — browsers deduplicate modules by URL. A
  link pointing *outside* the served root (a submodule linked to a sibling
  checkout) is kept at the path it sits at, since there is no in-root path to
  collapse it onto; that path then *mounts* the checkout, so links deeper into
  the same one — pnpm gives every workspace dependency a link inside its
  consumer's own `node_modules` — collapse back onto it rather than staying
  distinct URLs. When the same specifier resolves differently depending on the
  importer, the odd ones out get a `scopes` entry keyed on the importer's
  directory.
- **One entry per installed package name**, for every package found along the
  `node_modules` chains of the crawled modules. Import maps have no fallback
  for unmapped bare specifiers, so a name the crawl never reached would throw
  before any network request. Those names map to the reserved
  `/@resolve/<name>` route instead of a file, which keeps them lazy.
- **One trailing-slash prefix entry per installed package** (`<name>/` →
  `/@resolve/<name>/`), so subpath imports (`@app/number-input-element/demo`)
  resolve as well.

`/@resolve/<specifier>` resolves the specifier server-side **at import time**
— relative to the importing page, taken from the `Referer` — and answers with a
small re-export shim pointing at the canonical served URL (re-exporting the
default too when the target declares one). That is what makes a *computed*
`import('@app/' + name)` work: the browser only needs the name to be a map
key, and the actual resolution happens on the request.

Static bare imports inside served module bodies are rewritten to resolved URLs
server-side rather than left to the map, so module Workers — which never
receive the page's import map — resolve their dependencies too.

### Interaction with the `dist/` → `src/` rewrite

Map entries point at each package's **published** entry point (typically
`dist/….js`), which is also what the browser requests, so the URLs in the map
stay stable while the code behind them is always
[the live source](#typescript-served-from-source-no-build-step). A package whose
`dist/` has never been built still gets a map entry, the one it will have once
built, as long as the `src/` counterpart of its target exists: the request is
then answered from there.

### Limits

- A module reached *only* through `/@resolve/` was never crawled, so package
  names visible solely from that module's own non-hoisted `node_modules` are
  not enumerated.
- A specifier that cannot be resolved is left out of the map on purpose, so the
  browser's error names the real specifier. The server logs it too, with the
  module that imports it, each time it serves that module — including one only
  the page's own import map resolves, which a module's file says nothing of. A
  computed `import()` of a package that is not installed is not logged: the
  browser throws before it asks the server for anything.
- A specifier that resolves outside the served root — a dependency hoisted to a
  workspace's `node_modules` above a package the server was started from — has
  no served URL, so it counts as unresolvable; the log names the served root. Serve
  from the directory that holds the `node_modules` instead.
- Imports are found by pattern, in every `.js` and `.mjs` file: one quoted in a
  string or a comment is rewritten, or logged, like a real one.
- The generated map is injected first, and a document's import maps merge in
  order with the earlier map winning on a conflicting key, so a page's own
  hand-authored `<script type="importmap">` cannot override an entry for a
  specifier the crawl reached. It does win for the names the crawl did not reach,
  whose `/@resolve/` fallback is then left out, key by key: mapping `@app/` leaves
  the entry of an installed `@app/widget` in place. To map a reached package
  elsewhere, pass `--no-resolve-modules` (`resolveModules: false`), which injects
  no map and serves module bodies with their specifiers as written.
  (`--resolve-modules`, from when this was opt-in, is still accepted and changes
  nothing.)

## Injected scripts and a page's Content-Security-Policy

The live-reload client is injected right after the import map, at the top of the
`<head>`; a page with no `<head>` tag gets no live reload. A
`<meta http-equiv="Content-Security-Policy">` does not apply to what precedes it,
so a page that refuses inline scripts with one needs no hash or nonce for either.
The connection live reload opens still falls under the policy's `connect-src`, or
its `default-src` without one, which must allow `'self'`.

A policy sent as a response header, by a proxy for instance, applies to the whole
page, injected scripts included.

## Opting out of automatic reloads

Before reloading on a file change or reconnect, the injected live-reload client
dispatches a cancelable `server:livereload` event
(`CustomEvent<{ reason: 'change' | 'reconnect' }>`) on `window`. Call
`event.preventDefault()` to take over the update yourself — for example to show
a manual refresh control instead of reloading the page:

```js
window.addEventListener('server:livereload', (event) => {
  event.preventDefault();
  showRefreshButton();
});
```
