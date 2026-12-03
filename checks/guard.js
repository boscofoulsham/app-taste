// What the browser may load. Every request the page makes goes through Playwright's
// context.route(), and anything outside the page's folder (for a file) or the page's origin
// (for a URL) is refused, unless its host was allowed with --allow-host. It fails closed: an
// error while deciding aborts the request.
//
// Allowed requests are not let through to the browser's own network: app-taste fetches them
// in Node (route.fetch, redirects not followed, so each hop is checked again) and hands the
// response to the browser (route.fulfill). The browser itself has no network (browser.js), so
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
//                  https://playwright.dev/docs/api/class-route#route-fetch (maxRedirects)
//                  https://playwright.dev/docs/api/class-browsercontext#browser-context-route-web-socket
//                  https://playwright.dev/docs/api/class-websocketroute (mocked when connectToServer isn't called)
//                  https://playwright.dev/docs/service-workers-experimental (serviceWorkers: 'block')
// Prerender status (CDP): https://chromedevtools.github.io/devtools-protocol/tot/Preload/#event-prerenderStatusUpdated
// Secure contexts: https://w3c.github.io/webappsec-secure-contexts/#localhost

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };

/** Content-Type for a served file. Text gets utf-8 unless an HTML file names its own charset. */
function typeFor(path, body) {
  const t = TYPES[extname(path).toLowerCase()] || 'application/octet-stream';
  if (!TEXT.test(t)) return t;
  if (t === 'text/html' && /<meta[^>]+charset/i.test(body.subarray(0, 2048).toString('latin1'))) return t;
  return t + '; charset=utf-8';
}

/** "host" or "host:port", lower case; throws on anything else. */
export function parseAllowHost(s) {
  const h = String(s).trim().toLowerCase();
  if (!/^[a-z0-9.-]+(:\d{1,5})?$|^\[[0-9a-f:.]+\](:\d{1,5})?$/.test(h)) throw new Error(`--allow-host takes host names like fonts.googleapis.com or localhost:8000, not "${s}"`);
  if (h.replace(/:\d+$/, '').replace(/\.$/, '') === FILE_HOST) throw new Error(`--allow-host can't name ${FILE_HOST}, the name app-taste serves files at`);
  return h;
}

export class Guard {
  /**
   * @param {object} o
   * @param {string[]} [o.allowHosts]  extra hosts any page may load from (--allow-host)
   * @param {object[]} [o.blocked]  list to record refusals in (shared between guards)
   */
  constructor({ allowHosts = [], blocked = [] } = {}) {
    this.origin = `http://${FILE_HOST}`;
    this.roots = []; // real folders served at this.origin
    this.origins = new Set(); // http(s) origins that may be loaded (the target's, trusted states')
    this.allowHosts = allowHosts.map(parseAllowHost);
    this.blocked = blocked; // { url, host, kind, why }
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
    return this.allowHosts.some((h) => h === u.host || h === u.hostname);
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
   * followed here, one hop at a time, and each hop is checked like a new request: a redirect
   * the browser followed itself would skip the route (Playwright only routes the first URL)
   * and fail, since the browser has no network. A page load that redirects is sent to the new
   * URL as a new navigation, which is routed again; Playwright replays HAR redirects the same
   * way (Route._redirectNavigationRequest, playwright-core 1.65).
   */
  async forward(route, req, onBlock) {
    const timeout = req.resourceType() === 'eventsource' ? STREAM_TIMEOUT : FETCH_TIMEOUT;
    const nav = req.isNavigationRequest();
    let url = req.url();
    let over = {};
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const response = await route.fetch({ ...over, maxRedirects: 0, timeout });
      const status = response.status();
      const location = status >= 300 && status < 400 ? response.headers().location : null;
      if (!location) return route.fulfill({ response });
      const next = new URL(location, url).href;
      const toFiles = new URL(next).origin === this.origin;
      if (!this.allowed(next) || (toFiles && !nav)) {
        this.note(onBlock, { url: this.displayUrl(next), host: toFiles ? 'file' : hostOf(next), kind: kindOf(req), mainFrame: isMainFrame(req), why: 'a redirect to outside' });
        return route.abort('blockedbyclient');
      }
      if (nav) {
        if (typeof route._redirectNavigationRequest !== 'function') return route.abort('failed');
        return route._redirectNavigationRequest(next);
      }
      // 303, and 301/302 after a POST, become a GET without a body, as in a browser.
      const toGet = status === 303 || ((status === 301 || status === 302) && req.method() === 'POST');
      over = { url: next, ...(toGet ? { method: 'GET', postData: '' } : {}) };
      url = next;
    }
    return route.abort('failed');
  }

  async serve(route, u, req, onBlock) {
    let p;
    try { p = resolve(fileURLToPath(new URL('file://' + u.pathname))); } catch { return route.fulfill({ status: 400, body: 'bad path' }); }
    if (p.includes('\0')) return route.fulfill({ status: 400, body: 'bad path' });
    const refuse = (why) => {
      this.note(onBlock, { url: this.displayUrl(`${this.origin}${u.pathname}`), host: 'file', kind: kindOf(req), mainFrame: isMainFrame(req), why });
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

function hostOf(url) {
  try { return new URL(url).host; } catch { return '?'; }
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

/**
 * One line about what was refused, for the report. File paths outside the folder and other
 * hosts get different advice.
 */
export function blockedSummary(blocked) {
  if (!blocked.length) return null;
  const files = new Map();
  const hosts = new Map();
  for (const b of blocked) {
    const m = b.host === 'file' ? files : hosts;
    const k = b.host === 'file' ? b.url.replace(/^file:\/\//, '') : b.host;
    m.set(k, (m.get(k) || 0) + 1);
  }
  const list = (m) => [...m].slice(0, 4).map(([k, n]) => (n > 1 ? `${k} (x${n})` : k)).join(', ') + (m.size > 4 ? ', ...' : '');
  const parts = [];
  if (hosts.size) parts.push(`other hosts: ${list(hosts)}`);
  if (files.size) parts.push(`files outside the page's folder: ${list(files)}`);
  const advice = [];
  if (hosts.size) advice.push(`--allow-host ${[...hosts.keys()].filter((h) => /^[a-z0-9.[\]:-]+$/i.test(h)).slice(0, 4).join(',') || '<host>'} if you trust ${hosts.size > 1 ? 'them' : 'it'}`);
  if (files.size) advice.push('--root <folder> to serve a parent folder');
  return `blocked ${blocked.length} request(s) to ${parts.join('; ')}. The screen may look different from in a browser. Pass ${advice.join(', or ')}`;
}
