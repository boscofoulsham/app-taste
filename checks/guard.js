// What the browser may load. Every request the page makes goes through Playwright's
// context.route(), and anything outside the page's folder (for a file) or the page's origin
// (for a URL) is refused, unless its host was allowed with --allow-host. It fails closed: an
// error while deciding aborts the request.
//
// Allowed requests are not let through to the browser's own network: app-taste fetches them
// in Node (fetch.js: the host is resolved once, every address is checked, and the connection
// is pinned to what was checked, so a host that resolves, or rebinds, to this machine or the
// LAN is refused unless the user typed it as an IP or localhost). Redirects are not followed
// by the fetch, so each hop is checked again. The response is handed to the browser
// (route.fulfill). The browser itself has no network (browser.js), so
// a request that never reaches the route (a SharedWorker's, a prerender, a WebSocket opened
// in a worker, WebRTC) has nowhere to go. WebSockets are never connected (see attach()).
// SharedWorker and WebRTC are also switched off, so they fail at once. Chromium doesn't
// prerender pages under DevTools control at all (status "PrerenderingDisabledByDevTools";
// network.test.js checks it), but the speculative fetch before a prerender still goes out
// unrouted, and only the missing network stops it.
//
// A file target is not opened as file://. A file:// page can navigate to or frame any other
// file:// URL, so a page in a cloned repo could put ~/.ssh into a screenshot. Instead the
// folder is served at a made-up origin, http://app-taste.localhost/<real path>, answered from
// disk by route.fulfill() for files inside the folder only, so no port is opened. Requests to
// that name never reach the network either: the browser has none, so it can't reach a real
// service on 127.0.0.1:80. An http page can't load file:// URLs at all (Chromium: "Not allowed
// to load local resource"), and `*.localhost` is a secure context, like file://.
//
// Playwright docs: https://playwright.dev/docs/api/class-browsercontext#browser-context-route
//                  https://playwright.dev/docs/api/class-route#route-fulfill
//                  https://playwright.dev/docs/api/class-frame#frame-goto
//                  https://playwright.dev/docs/api/class-browsercontext#browser-context-route-web-socket
//                  https://playwright.dev/docs/api/class-websocketroute (mocked when connectToServer isn't called)
//                  https://playwright.dev/docs/service-workers-experimental (serviceWorkers: 'block')
// Prerender status (CDP): https://chromedevtools.github.io/devtools-protocol/tot/Preload/#event-prerenderStatusUpdated
// Secure contexts: https://w3c.github.io/webappsec-secure-contexts/#localhost

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fetchChecked, LocalAddressError, describeFetchError } from './fetch.js';
import { isLocalLiteral, localKind } from './address.js';

export const FILE_HOST = 'app-taste.localhost';

const TYPES = {
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.cjs': 'text/javascript', '.json': 'application/json', '.map': 'application/json', '.txt': 'text/plain',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.bmp': 'image/bmp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.wasm': 'application/wasm',
  '.xml': 'application/xml', '.pdf': 'application/pdf', '.csv': 'text/csv',
};
const TEXT = /^(text\/|application\/(json|javascript|xml)|image\/svg)/;

// How long app-taste waits for an allowed host to answer. An event stream never ends, so it
// gets a short wait and whatever arrived by then is not passed on (see Limits in the README).
const FETCH_TIMEOUT = 30000;
const STREAM_TIMEOUT = 2000;
// The longest a width waits for event streams that haven't answered (Guard.streamsSettled).
const STREAM_WAIT_MAX = STREAM_TIMEOUT + 1000;
const MAX_HOPS = 10;

// Run in every page and frame before the page's own scripts. Belt and braces: browser.js
// already switches SharedWorker off and gives WebRTC no network.
const INIT_SCRIPT = `for (const k of ['SharedWorker', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel',
  'RTCIceTransport', 'WebTransport']) { try { delete globalThis[k]; } catch {} }`;

/** Browser context options every check uses. */
export const CONTEXT_OPTIONS = {
  // Service workers fetch outside context.route(), so they are not allowed to start.
  serviceWorkers: 'block',
};

export function inside(root, p) {
  const rel = relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * The real path of p, following links. For a path that doesn't exist yet (a state page still
 * to be written), the nearest folder above it that does exist is resolved and the rest added
 * on: on macOS /var is a link to /private/var, so both sides must be resolved the same way,
 * and a link inside the folder that points out of it is still seen.
 */
export function realpathNearest(p) {
  const rest = [];
  let cur = resolve(p);
  for (;;) {
    try { return join(realpathSync(cur), ...rest); } catch { /* not there (yet): go up */ }
    const up = dirname(cur);
    if (up === cur) return resolve(p);
    rest.unshift(basename(cur));
    cur = up;
  }
}

const real = realpathNearest;

/** Content-Type for a served file. Text gets utf-8 unless an HTML file names its own charset. */
function typeFor(path, body) {
  const t = TYPES[extname(path).toLowerCase()] || 'application/octet-stream';
  if (!TEXT.test(t)) return t;
  if (t === 'text/html' && /<meta[^>]+charset/i.test(body.subarray(0, 2048).toString('latin1'))) return t;
  return t + '; charset=utf-8';
}

/**
 * One --allow-host entry: { host, hostname, port }, port null for every port. Host names are
 * lower case without a trailing dot. An IP must be written the way the browser writes it
 * (127.0.0.1, [::1]): other spellings (127.1, 2130706433, 0x7f000001, [::ffff:127.0.0.1])
 * would never match a request, so they are refused with the right spelling. A local host
 * (localhost, or an IP on this machine or the LAN) must name its port, since allowing every
 * port on it would open every service there. Throws on anything else.
 */
export function parseAllowHost(s) {
  const raw = String(s).trim();
  const m = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(raw);
  const bad = () => new Error(`--allow-host takes host names like fonts.googleapis.com or localhost:8000, not "${s}"`);
  if (!m) throw bad();
  let canon;
  try { canon = new URL(`http://${m[1]}/`).hostname.replace(/\.$/, ''); } catch { throw bad(); }
  const typed = m[1].toLowerCase().replace(/\.$/, '');
  if (!canon) throw bad();
  const port = m[2] === undefined ? null : Number(m[2]);
  if (port !== null && (port < 1 || port > 65535)) throw new Error(`--allow-host ${raw}: ${m[2]} is not a port`);
  const withPort = (h) => h + (port === null ? '' : `:${port}`);
  if (canon !== typed) throw new Error(`--allow-host ${raw}: write that address as ${withPort(canon)}, the way the browser writes it`);
  if (canon === FILE_HOST) throw new Error(`--allow-host can't name ${FILE_HOST}, the name app-taste serves files at`);
  if (canon === '0.0.0.0' || canon === '[::]' || canon === '[::ffff:0:0]') {
    const p = port === null ? ':<port>' : `:${port}`;
    throw new Error(`--allow-host ${raw}: ${canon} is the address a server listens on, not one to open; use 127.0.0.1${p} or localhost${p}`);
  }
  if (port === null && isLocalLiteral(canon)) {
    throw new Error(`--allow-host ${raw} would open every port on a local address; name the one the page needs, e.g. ${canon}:8000`);
  }
  return { host: withPort(canon), hostname: canon, port };
}

const defaultPort = (protocol) => (protocol === 'https:' || protocol === 'wss:' ? 443 : 80);
const bareHost = (h) => String(h).toLowerCase().replace(/\.$/, '');

export class Guard {
  /**
   * @param {object} o
   * @param {string[]} [o.allowHosts]  extra hosts any page may load from (--allow-host)
   * @param {string[]} [o.typed]  URLs the user typed (the target). A local address is only
   *   connected to when its host and port were typed there or in allowHosts, with the host
   *   written as an IP or localhost.
   * @param {object[]} [o.blocked]  list to record refusals in (shared between guards)
   * @param {Function} [o.resolve]  hostname -> Promise<[{address, family}]> (tests: a stub resolver)
   * @param {Function} [o.kindOf]  address -> local kind or null (tests only)
   * @param {number} [o.fetchTimeout]  ms an allowed request may take, event streams aside (tests only)
   */
  constructor({ allowHosts = [], typed = [], blocked = [], resolve, kindOf = localKind, fetchTimeout = FETCH_TIMEOUT } = {}) {
    this.origin = `http://${FILE_HOST}`;
    this.roots = []; // real folders served at this.origin
    this.origins = new Set(); // http(s) origins that may be loaded (the target's, trusted states')
    this.allowHosts = allowHosts.map(parseAllowHost);
    // Local hosts the user typed, as host:port. --allow-host refuses a local host without a
    // port, and a target URL always has one (its scheme's default if none is written), so a
    // states file opened with --any-state-url can't reach another port on the same machine.
    this.typed = new Set(this.allowHosts.filter((h) => h.port !== null).map((h) => `${h.hostname}:${h.port}`));
    for (const t of typed) {
      try {
        const u = new URL(t);
        if (/^https?:$/.test(u.protocol)) this.typed.add(`${bareHost(u.hostname)}:${u.port ? Number(u.port) : defaultPort(u.protocol)}`);
      } catch { /* not a URL: nothing typed */ }
    }
    this.blocked = blocked; // { url, host, kind, why }
    this.resolve = resolve;
    this.kindOf = kindOf;
    this.fetchTimeout = fetchTimeout;
    this.streams = new Set(); // event-stream fetches still waiting for an answer
    this.ready = new Map(); // final responses of redirected navigations, by URL, used once
    this.follows = new WeakMap(); // page -> the main-frame navigation a redirect started
  }

  /**
   * May app-taste connect to this URL's host if it is local? Only if the user typed that host
   * and port, with the host as an IP or localhost (the same rule as --allow-host).
   */
  localOk(url) {
    let u;
    try { u = new URL(url); } catch { return false; }
    const h = bareHost(u.hostname);
    const port = u.port ? Number(u.port) : defaultPort(u.protocol);
    return this.typed.has(`${h}:${port}`) && isLocalLiteral(h);
  }

  /**
   * Serve a folder. URLs on the made-up origin carry the file's real absolute path
   * (http://app-taste.localhost/home/me/app/page.html), so relative links resolve exactly as
   * they would from file://, and a ../ that leaves the folder is seen, refused and reported.
   */
  addRoot(dir) {
    const r = real(dir);
    if (!this.roots.includes(r)) this.roots.push(r);
    return this.origin;
  }

  addOrigin(url) {
    this.origins.add(new URL(url).origin);
  }

  rootOf(p) {
    return this.roots.find((r) => inside(r, p)) || null;
  }

  /**
   * The URL the browser loads for a URL the user gave. A file URL must be inside a served
   * folder; with `addFolder`, a file outside every served folder gets its own folder served.
   */
  loadUrl(url, { addFolder = false } = {}) {
    const u = new URL(url);
    if (u.protocol !== 'file:') {
      if (!/^https?:$/.test(u.protocol)) throw new Error(`can't load ${u.protocol} URLs`);
      this.addOrigin(u.href);
      return u.href;
    }
    const p = real(fileURLToPath(u));
    if (!this.rootOf(p)) {
      if (!addFolder) throw new Error(`${u.href} is outside the folders app-taste serves`);
      this.addRoot(join(p, '..'));
    }
    return `${this.origin}${pathToFileURL(p).pathname}${u.search}${u.hash}`;
  }

  /** The file:// form of a served URL, for messages. Other URLs come back unchanged. */
  displayUrl(url) {
    try {
      const u = new URL(url);
      if (u.origin !== this.origin) return url;
      return 'file://' + u.pathname + u.search + u.hash;
    } catch {
      return url;
    }
  }

  /** May a page load this URL (a request, a frame or a socket)? */
  allowed(url) {
    let u;
    try { u = new URL(url); } catch { return false; }
    if (u.protocol === 'data:' || u.protocol === 'blob:') return true;
    const httpish = u.protocol.replace(/^ws/, 'http');
    if (!/^https?:$/.test(httpish)) return false;
    const origin = `${httpish}//${u.host}`;
    if (origin === this.origin) return u.protocol === httpish; // no sockets to the made-up origin
    if (this.origins.has(origin)) return true;
    const hostname = bareHost(u.hostname);
    const port = u.port ? Number(u.port) : defaultPort(u.protocol);
    return this.allowHosts.some((h) => h.hostname === hostname && (h.port === null || h.port === port));
  }

  /** Is a frame's current URL one we allowed (or an empty or error frame)? */
  frameOk(url) {
    if (!url || url === 'about:blank' || url === 'about:srcdoc' || url.startsWith('chrome-error:')) return true;
    return this.allowed(url);
  }

  note(onBlock, info) {
    const entry = { ...info, url: String(info.url).slice(0, 200) };
    this.blocked.push(entry);
    try { if (onBlock) onBlock(entry); } catch { /* reporting must not reopen the request */ }
  }

  /** Install the route on a browser context. onBlock(entry) is told about each refusal. */
  async attach(context, onBlock) {
    await context.addInitScript(INIT_SCRIPT);
    await context.route('**/*', (route) => this.handle(route, onBlock));
    // No WebSocket is ever connected. One to an allowed host is left open but silent (Playwright
    // mocks it when connectToServer() isn't called), so a dev server's reload socket doesn't
    // turn into an error state; any other is closed and reported.
    await context.routeWebSocket(/.*/, (ws) => {
      try {
        if (this.allowed(ws.url())) return;
        this.note(onBlock, { url: ws.url(), host: hostOf(ws.url()), kind: 'websocket', why: 'outside' });
      } catch { /* fall through to close */ }
      try { ws.close(); } catch { /* already closed */ }
    });
  }

  async handle(route, onBlock) {
    let req;
    try {
      req = route.request();
      const url = req.url();
      const u = new URL(url);
      if (u.origin === this.origin) return await this.serve(route, u, req, onBlock);
      if (u.protocol === 'data:' || u.protocol === 'blob:') return await route.continue();
      if (this.allowed(url)) return await this.forward(route, req, onBlock);
      this.note(onBlock, { url, host: u.host || u.protocol, kind: kindOf(req), mainFrame: isMainFrame(req), why: 'outside' });
      return await route.abort('blockedbyclient');
    } catch {
      try { await route.abort('failed'); } catch { /* the page is gone */ }
      return undefined;
    }
  }

  /**
   * Fetch an allowed request in Node and hand the answer to the browser. Redirects are
   * followed here, one hop at a time, and each hop is checked like a new request (its host
   * allowed, its addresses not local): a redirect the browser followed itself would skip the
   * route (Playwright only routes the first URL) and fail, since the browser has no network.
   * A request that isn't a page load gets the last hop's answer at its first URL. A page or
   * frame load that redirects is aborted and its frame sent to the last URL with frame.goto(),
   * a new navigation that comes back through the route and is answered with the response
   * already fetched, so the page sees the URL it really ended up at.
   */
  async forward(route, req, onBlock) {
    if (req.resourceType() !== 'eventsource') return this.forwardOne(route, req, onBlock, null);
    // An event stream: held in this.streams until the server answers or the fetch ends, so the
    // run can wait for it (streamsSettled) and a stream that never answered is always reported.
    let settled;
    const pending = new Promise((ok) => { settled = ok; });
    this.streams.add(pending);
    const done = () => { this.streams.delete(pending); settled(); };
    try {
      return await this.forwardOne(route, req, onBlock, (status) => { if (status < 300 || status >= 400) done(); });
    } finally {
      done();
    }
  }

  /**
   * Wait until every event stream opened so far has answered or failed: at most
   * STREAM_TIMEOUT after the last one opened. A width is measured and closed in less time than
   * that, so without this a stream that never answered would often end unseen.
   */
  async streamsSettled(max = STREAM_WAIT_MAX) {
    if (!this.streams.size) return;
    // Each stream's fetch ends within STREAM_TIMEOUT, name lookup and redirects included
    // (fetchChecked's deadline). The cap is a backstop, so no run can hang here.
    let cap;
    await Promise.race([Promise.all([...this.streams]), new Promise((ok) => { cap = setTimeout(ok, max); })]);
    clearTimeout(cap);
  }

  async forwardOne(route, req, onBlock, onAnswer) {
    const stream = req.resourceType() === 'eventsource';
    const timeout = stream ? STREAM_TIMEOUT : this.fetchTimeout;
    // An event stream's 2s covers every hop of its redirects, so the run's wait for it is bounded.
    const deadline = stream ? Date.now() + STREAM_TIMEOUT : undefined;
    const nav = req.isNavigationRequest();
    let url = req.url();
    const ready = nav && this.ready.get(noHash(url));
    if (ready) {
      this.ready.delete(noHash(url));
      return route.fulfill(ready);
    }
    let method = req.method();
    let headers = await req.allHeaders();
    let body = req.postDataBuffer();
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      let res;
      try {
        res = await fetchChecked(url, {
          method, headers, body, timeout, deadline, localOk: this.localOk(url), resolve: this.resolve, kindOf: this.kindOf, onAnswer,
        });
      } catch (e) {
        if (!(e instanceof LocalAddressError)) {
          // An event stream is cut after STREAM_TIMEOUT on purpose (Limits in the README), so its
          // timeout is not a failure once the server has answered. Noting it would also make the
          // report depend on whether the page took longer than that to settle. A stream that sent
          // nothing at all by then (it accepted and hung, or never connected) is reported.
          if (e && e.timedOut && e.answered && req.resourceType() === 'eventsource') return route.abort('aborted');
          // Not a refusal: the host was allowed but couldn't be fetched (nothing listening, a
          // name that doesn't resolve, TLS, a timeout). The reason is kept for the report.
          this.note(onBlock, { url, host: hostOf(url), kind: kindOf(req), mainFrame: isMainFrame(req), why: 'fetch failed', error: describeFetchError(e) });
          return route.abort('failed');
        }
        this.note(onBlock, {
          url, host: hostPortOf(url), kind: kindOf(req), mainFrame: isMainFrame(req), why: 'local address', address: e.address, addressKind: e.kind,
        });
        return route.abort('blockedbyclient');
      }
      const answer = { status: res.status, headers: res.headers, body: res.body };
      const location = res.status >= 300 && res.status < 400 ? res.headers.location : null;
      if (!location) {
        if (hop === 0 || !nav) return route.fulfill(answer);
        return this.follow(route, req, url, answer);
      }
      const next = new URL(location, url).href;
      const toFiles = new URL(next).origin === this.origin;
      // Into the served folder: only a page load, and only when a folder is served. For a URL
      // target nothing is, so it's a refused redirect to a local name, not a file to --root.
      if (!this.allowed(next) || (toFiles && (!nav || !this.roots.length))) {
        const asFile = toFiles && this.roots.length;
        this.note(onBlock, { url: asFile ? this.displayUrl(next) : next, host: asFile ? 'file' : hostOf(next), kind: kindOf(req), mainFrame: isMainFrame(req), why: 'a redirect to outside' });
        return route.abort('blockedbyclient');
      }
      // A page load sent into the served folder: the new navigation is answered from disk.
      if (toFiles) return this.follow(route, req, next, null);
      // 303, and 301/302 after a POST, become a GET without a body, as in a browser.
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET';
        body = null;
        headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^content-/i.test(k)));
      }
      // Credentials the page sent are for the first origin only.
      if (new URL(next).origin !== new URL(url).origin) {
        headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^(cookie|authorization)$/i.test(k)));
      }
      url = next;
    }
    this.note(onBlock, { url: req.url(), host: hostOf(req.url()), kind: kindOf(req), mainFrame: isMainFrame(req), why: 'fetch failed', error: `too many redirects (more than ${MAX_HOPS})` });
    return route.abort('failed');
  }

  /**
   * Send a redirected navigation's frame to where it ended up. The current navigation is
   * aborted and frame.goto() starts a new one, which the route answers with `answer` (or from
   * disk, for the served folder). For the main frame the promise is kept for followed(page),
   * so whoever started the first navigation can wait for this one instead.
   */
  async follow(route, req, url, answer) {
    if (answer) {
      if (this.ready.size > 20) this.ready.clear();
      this.ready.set(noHash(url), answer);
    }
    const frame = req.frame();
    let done;
    const settled = new Promise((r) => { done = r; });
    let page = null;
    try {
      page = frame.page();
      if (!frame.parentFrame()) this.follows.set(page, settled);
    } catch { /* a frame without a page */ }
    try {
      await route.abort('aborted');
    } finally {
      try {
        frame.goto(url).then((r) => done(r), () => done(null));
      } catch {
        done(null);
      }
    }
  }

  /** The main-frame navigation a redirect started on this page, once (null if none). */
  followed(page) {
    const p = this.follows.get(page) || null;
    this.follows.delete(page);
    return p;
  }

  async serve(route, u, req, onBlock) {
    let p;
    try { p = resolve(fileURLToPath(new URL('file://' + u.pathname))); } catch { return route.fulfill({ status: 400, body: 'bad path' }); }
    if (p.includes('\0')) return route.fulfill({ status: 400, body: 'bad path' });
    const refuse = (why) => {
      // With no folder served (a URL target) this is just a local name the page asked for.
      if (!this.roots.length) this.note(onBlock, { url: u.href, host: u.host, kind: kindOf(req), mainFrame: isMainFrame(req), why: 'outside' });
      else this.note(onBlock, { url: this.displayUrl(`${this.origin}${u.pathname}`), host: 'file', kind: kindOf(req), mainFrame: isMainFrame(req), why });
      return route.abort('blockedbyclient');
    };
    const root = this.rootOf(p);
    if (!root) return refuse('outside the folder');
    let st;
    try { st = statSync(p); } catch { return route.fulfill({ status: 404, body: 'not found' }); }
    if (st.isDirectory()) p = join(p, 'index.html');
    let rp;
    try { rp = realpathSync(p); } catch { return route.fulfill({ status: 404, body: 'not found' }); }
    // A symlink inside the folder that points outside it is refused like a ../ path.
    if (!inside(root, rp)) return refuse('a link to outside the folder');
    if (!statSync(rp).isFile()) return route.fulfill({ status: 404, body: 'not found' });
    const body = readFileSync(rp);
    return route.fulfill({ status: 200, headers: { 'content-type': typeFor(rp, body), 'cache-control': 'no-store' }, body });
  }
}

// A request's URL never carries the fragment; a redirect's Location may.
const noHash = (url) => url.split('#')[0];

function hostOf(url) {
  try { return new URL(url).host; } catch { return '?'; }
}

/**
 * host:port, with the scheme's default port written out. A local address is refused by host
 * and port, so the port is shown even when the URL leaves it out: "localhost:80", not
 * "localhost", when the user typed localhost:3000.
 */
function hostPortOf(url) {
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port || defaultPort(u.protocol)}`;
  } catch { return '?'; }
}

function kindOf(req) {
  try { return req.isNavigationRequest() ? 'page' : req.resourceType(); } catch { return 'request'; }
}

function isMainFrame(req) {
  try {
    const f = req.frame();
    return req.isNavigationRequest() && !f.parentFrame();
  } catch {
    return false;
  }
}

/** The host name in "host" or "host:port" (IPv6 in brackets kept). */
function hostnameOf(host) {
  try { return new URL(`http://${host}/`).hostname; } catch { return String(host); }
}

/**
 * One line about what was refused, for the report. File paths outside the folder, other
 * hosts and local addresses get different advice. Allowing a local address is never
 * suggested: a page asking for one is the case app-taste exists to stop. --root is only
 * suggested for a file target (it is refused for a URL). Fetches that failed rather than
 * being refused are left to failedSummary().
 */
export function blockedSummary(entries, { fileTarget = true } = {}) {
  const blocked = entries.filter((b) => b.why !== 'fetch failed');
  if (!blocked.length) return null;
  const files = new Map();
  const hosts = new Map();
  const local = new Map();
  for (const b of blocked) {
    let m;
    let k;
    if (b.host === 'file') { m = files; k = b.url.replace(/^file:\/\//, ''); } else if (b.why === 'local address') { m = local; k = `${b.host} (at ${b.address})`; } else if (isLocalLiteral(hostnameOf(b.host))) { m = local; k = b.host; } else { m = hosts; k = b.host; }
    m.set(k, (m.get(k) || 0) + 1);
  }
  const parts = [];
  if (hosts.size) parts.push(`other hosts: ${list(hosts)}`);
  if (local.size) parts.push(`local addresses (this machine or its network): ${list(local)}`);
  if (files.size) parts.push(`files outside the page's folder: ${list(files)}`);
  const advice = [];
  if (hosts.size) advice.push(`--allow-host ${[...hosts.keys()].filter((h) => /^[a-z0-9.[\]:-]+$/i.test(h)).slice(0, 4).join(',') || '<host>'} if you trust ${hosts.size > 1 ? 'them' : 'it'}`);
  if (files.size && fileTarget) advice.push('--root <folder> to serve a parent folder');
  let line = `blocked ${blocked.length} request(s) to ${parts.join('; ')}. The screen may look different from in a browser.`;
  if (advice.length) line += ` Pass ${advice.join(', or ')}.`;
  if (local.size) line += ' Local addresses stay blocked: the page you check has no need to reach other services on your machine or network.';
  return line;
}

/**
 * One line about requests app-taste was allowed to fetch but couldn't (nothing listening, a name that
 * doesn't resolve, too many redirects), so a screen measured without its stylesheet says
 * why. A page load that failed is a FAIL of its own (run.js), so it isn't repeated here.
 */
export function failedSummary(entries) {
  const failed = entries.filter((b) => b.why === 'fetch failed' && !b.mainFrame);
  if (!failed.length) return null;
  const byHost = new Map();
  for (const b of failed) {
    const k = `${b.host}: ${b.error}`;
    byHost.set(k, (byHost.get(k) || 0) + 1);
  }
  return `${failed.length} request(s) the page made could not be fetched. ${list(byHost, '; ')}. The screen may look different from in a browser.`;
}

function list(m, sep = ', ') {
  const more = m.size > 4 ? `${sep}and ${m.size - 4} more` : '';
  return [...m].slice(0, 4).map(([k, n]) => (n > 1 ? `${k} (x${n})` : k)).join(sep) + more;
}
