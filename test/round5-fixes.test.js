// Builder tests for the round-5 review: M-F (the real reason a page didn't load), L-L (allowed
// requests that fail are reported), L-M (no --root advice for a URL target), L-N (one cut-off
// text, one FAIL), and L-O (tests that kill mutants m4, m7, m14, m15, m20, m21 and m23, which
// survived round 5). The guard-level tests drive Guard.handle() with a stand-in route and
// request, so they need no browser; the rest run the real checker.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCheck } from '../checks/run.js';
import { launchBrowser } from '../checks/browser.js';
import { Guard, blockedSummary, failedSummary } from '../checks/guard.js';
import { fetchChecked, describeFetchError } from '../checks/fetch.js';
import { localKind } from '../checks/address.js';

const T = { timeout: 240000 };
const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'cli', 'app-taste.js');
const FETCH = pathToFileURL(join(HERE, '..', 'checks', 'fetch.js')).href;
const CANARY = 'R5CANARY-victim internal token';
let browser;
const dirs = [];
const closers = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'app-taste-r5-')); dirs.push(d); return d; };
before(async () => { ({ browser } = await launchBrowser()); });
after(async () => {
  if (browser) await browser.close();
  for (const c of closers) { try { c(); } catch { /* closed */ } }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function listen(handler, host = '127.0.0.1') {
  const srv = createServer(handler);
  await new Promise((ok, no) => { srv.once('error', no); srv.listen(0, host, ok); });
  closers.push(() => { srv.close(); srv.closeAllConnections?.(); });
  return srv;
}

/** A local service holding the canary; every request is logged with its headers. */
async function victim() {
  const log = [];
  const srv = await listen((req, res) => {
    log.push({ url: req.url, headers: req.headers });
    res.writeHead(200, { 'content-type': /frame/.test(req.url) ? 'text/html' : 'text/plain' });
    res.end(CANARY);
  });
  return { port: srv.address().port, log };
}

/** A port nothing listens on (opened, then closed). */
async function closedPort() {
  const srv = net.createServer();
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const { port } = srv.address();
  await new Promise((ok) => srv.close(ok));
  return port;
}

/** A stub resolver: a fixed answer per name; any other name fails as getaddrinfo does. */
function stubResolver(table) {
  return async (name) => {
    const a = table[name];
    if (a === undefined) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
    return [].concat(a).map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
}

const PAGE = (body, head = '') => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>p</title>
<style>body{font:16px/24px system-ui,sans-serif;margin:24px;color:#18181b;background:#fff}</style>${head}</head>
<body><main><h1>Status</h1>${body}</main></body></html>`;

/** A stand-in for Playwright's Request and Route, enough for Guard.handle(). */
function fakeRoute(url, { headers = {}, nav = false, type = 'fetch', method = 'GET' } = {}) {
  const frame = { parentFrame: () => null, page: () => ({}), goto: async () => null };
  const req = {
    url: () => url, method: () => method, allHeaders: async () => headers, postDataBuffer: () => null,
    resourceType: () => type, isNavigationRequest: () => nav, frame: () => frame,
  };
  const route = {
    result: null,
    request: () => req,
    fulfill: async (a) => { route.result = { fulfilled: a }; },
    abort: async (code) => { route.result = { aborted: code }; },
    continue: async () => { route.result = { continued: true }; },
  };
  return route;
}

const loadFail = (r) => r.findings.filter((f) => f.rule === 'load');
const quick = (target, opts = {}) => runCheck(target, { browser, screenshots: false, stress: false, widths: [1280], ...opts });

// ---------------------------------------------------------------- M-F: why a page didn't load

test('M-F: the reason a fetch failed is kept, in plain words', () => {
  assert.equal(describeFetchError(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' })), 'connection refused (nothing is listening there)');
  // localhost tries 127.0.0.1 and ::1; Node reports both inside an AggregateError.
  const agg = Object.assign(new AggregateError([{ code: 'ECONNREFUSED' }, { code: 'EAFNOSUPPORT' }], ''), { code: 'ECONNREFUSED' });
  assert.equal(describeFetchError(agg), 'connection refused (nothing is listening there)');
  assert.equal(describeFetchError(Object.assign(new Error('getaddrinfo ENOTFOUND x.test'), { code: 'ENOTFOUND' })), 'the name did not resolve');
  assert.equal(describeFetchError(Object.assign(new Error('x'), { code: 'CERT_HAS_EXPIRED' })), 'TLS error (CERT_HAS_EXPIRED)');
  assert.equal(describeFetchError(new Error('timed out after 30s')), 'timed out after 30s');
});

test('M-F: a dev server that isn\'t running, a name that doesn\'t resolve and a redirect loop each say so', T, async () => {
  const port = await closedPort();
  for (const host of ['localhost', '127.0.0.1']) {
    const r = await quick(`http://${host}:${port}/settings`);
    const [f] = loadFail(r);
    assert.ok(f, JSON.stringify(r.findings));
    assert.equal(f.message, `could not load http://${host}:${port}/settings: connection refused (nothing is listening there: is the server running?); not checked`);
    assert.deepEqual(r.errors, []);
  }
  const nx = await quick('http://nothing-here.test/', { resolve: stubResolver({}) });
  assert.match(loadFail(nx)[0].message, /^could not load http:\/\/nothing-here\.test\/: the name did not resolve; not checked$/);
  const srv = await listen((req, res) => { res.writeHead(302, { location: '/loop' }); res.end(); });
  const loop = await quick(`http://127.0.0.1:${srv.address().port}/start`);
  assert.match(loadFail(loop)[0].message, /could not load http:\/\/127\.0\.0\.1:\d+\/start: too many redirects \(more than 10\); not checked/);
  for (const r of [nx, loop]) assert.doesNotMatch(loadFail(r)[0].message, /about:blank|outside the page/);
});

test('M-F: the CLI, on the README\'s dev-server path with nothing listening, exits 1 with the reason and a report', T, async () => {
  const port = await closedPort();
  const base = tmp();
  const r = await cli(['check', `http://localhost:${port}/settings/billing`, '--widths', '1280', '--no-stress', '--out', 'o'], base);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /FAIL load: could not load http:\/\/localhost:\d+\/settings\/billing: connection refused \(nothing is listening there: is the server running\?\); not checked/);
  assert.doesNotMatch(r.out, /about:blank/);
  assert.match(readFileSync(join(base, 'o', 'report.md'), 'utf8'), /connection refused/);
});

// ---------------------------------------------------------------- L-L: allowed requests that fail

test('L-L: an allowed host that fails, and a redirect chain over 10 hops, are reported, not silent', T, async () => {
  const srv = await listen((req, res) => {
    const m = /^\/hop(\d+)/.exec(req.url);
    if (m) { res.writeHead(302, { location: `/hop${Number(m[1]) + 1}` }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE('<p>Hi</p>', '<link rel="stylesheet" href="http://cdn.nothing-here.test/app.css"><link rel="stylesheet" href="/hop0">'));
  });
  const r = await quick(`http://127.0.0.1:${srv.address().port}/`, { allowHosts: ['cdn.nothing-here.test'], resolve: stubResolver({}) });
  assert.deepEqual(loadFail(r), []);
  const f = r.findings.find((x) => x.rule === 'fetch-failed');
  assert.ok(f, JSON.stringify(r.findings));
  assert.equal(f.level, 'warn');
  assert.match(f.message, /^2 request\(s\) the page made could not be fetched\. /);
  assert.match(f.message, /cdn\.nothing-here\.test: the name did not resolve/);
  assert.match(f.message, /127\.0\.0\.1:\d+: too many redirects \(more than 10\)/);
  assert.equal(r.failed, 2);
  assert.equal(r.blocked, 0);
  assert.ok(!r.findings.some((x) => x.rule === 'blocked'), 'a failed fetch was reported as blocked');
});

test('L-L: a page load that failed is a load FAIL only, not also a fetch-failed line', () => {
  assert.equal(failedSummary([]), null);
  assert.equal(failedSummary([{ why: 'fetch failed', mainFrame: true, host: 'localhost:3000', error: 'x' }]), null);
  assert.equal(failedSummary([{ why: 'outside', host: 'cdn.test' }]), null);
  const s = failedSummary([
    { why: 'fetch failed', host: 'cdn.test', error: 'the name did not resolve' },
    { why: 'fetch failed', host: 'cdn.test', error: 'the name did not resolve' },
    { why: 'fetch failed', host: 'api.test:8443', error: 'TLS error (CERT_HAS_EXPIRED)' },
  ]);
  assert.equal(s, '3 request(s) the page made could not be fetched. cdn.test: the name did not resolve (x2); api.test:8443: TLS error (CERT_HAS_EXPIRED). The screen may look different from in a browser.');
  assert.equal(blockedSummary([{ why: 'fetch failed', host: 'cdn.test', error: 'x' }]), null);
});

// ---------------------------------------------------------------- L-M: no --root for a URL target

test('L-M: for a URL target, app-taste.localhost is a refused local name, with no --root advice', T, async () => {
  const srv = await listen((req, res) => {
    if (req.url === '/go') { res.writeHead(302, { location: 'http://app-taste.localhost/etc/hostname' }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE('<img alt="" src="http://app-taste.localhost/home/x.png"><script>fetch("/go").catch(() => {})</script>'));
  });
  const r = await quick(`http://127.0.0.1:${srv.address().port}/`);
  const b = r.findings.find((x) => x.rule === 'blocked');
  assert.ok(b, JSON.stringify(r.findings));
  assert.match(b.message, /local addresses \(this machine or its network\): app-taste\.localhost \(x2\)/);
  assert.doesNotMatch(b.message, /--root|files outside/);
  // A file target still gets the --root advice for its own ../ files.
  assert.match(blockedSummary([{ host: 'file', url: 'file:///a/b.css' }]), /--root <folder>/);
  assert.doesNotMatch(blockedSummary([{ host: 'file', url: 'file:///a/b.css' }], { fileTarget: false }), /--root/);
});

// ---------------------------------------------------------------- L-N: one cut-off, one FAIL

test('L-N: text in a block inside a clipping box is one FAIL, not one at the text and one at the box', T, async () => {
  const base = tmp();
  const file = join(base, 'cut.html');
  writeFileSync(file, PAGE('<div class="box" style="width:320px;overflow:hidden;white-space:nowrap"><div>Invoices are now sent on the first working day of each month, and receipts later</div></div>' +
    '<div class="two" style="width:320px;overflow:hidden;white-space:nowrap"><div>The first long line of text that will not fit in this box at all</div><div>The second long line of text that will not fit in this box either</div></div>'));
  const r = await quick(file);
  const clipped = r.findings.filter((f) => f.rule === 'text-clipped');
  assert.equal(clipped.length, 3, JSON.stringify(clipped, null, 1));
  assert.equal(clipped.filter((f) => /cut off by main > div\.box/.test(f.message)).length, 1);
  assert.equal(clipped.filter((f) => /cut off by main > div\.two/.test(f.message)).length, 2, 'each cut text in the box gets its own line');
  assert.ok(!clipped.some((f) => f.where === 'main > div.box' || f.where === 'main > div.two'), 'the box was reported as well');
});

// ---------------------------------------------------------------- L-O: surviving mutants

test('m4: the socket must have connected to an address that was checked, even if something below the pin sends it elsewhere', async () => {
  const hits = [];
  const srv = await listen((req, res) => { hits.push(req.url); res.end(CANARY); });
  const port = srv.address().port;
  // The resolver says 127.0.0.2 (treated as public here); the patched connect sends the socket
  // to 127.0.0.1, standing in for a proxy agent or a hostile preload that ignores the pin.
  const kindOf = (a) => (a === '127.0.0.2' ? null : localKind(a));
  const swap = (name, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    if (opts && opts.all) cb(null, [{ address: '127.0.0.1', family: 4 }]); else cb(null, '127.0.0.1', 4);
  };
  const orig = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function connect(...args) {
    const o = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (o && typeof o === 'object' && o.host === 'swap.test') o.lookup = swap;
    return orig.apply(this, args);
  };
  try {
    await assert.rejects(
      () => fetchChecked(`http://swap.test:${port}/x`, { resolve: stubResolver({ 'swap.test': '127.0.0.2' }), kindOf, timeout: 5000 }),
      /connected to 127\.0\.0\.1, not an address that was checked/,
    );
  } finally {
    net.Socket.prototype.connect = orig;
  }
  // Control: unpatched, the same fetch to a checked address works.
  const ok = await fetchChecked(`http://swap.test:${port}/y`, { resolve: stubResolver({ 'swap.test': '127.0.0.1' }), kindOf: () => null, timeout: 5000 });
  assert.equal(ok.body.toString(), CANARY);
});

test('m7: only a local host and port the user typed (target URL or --allow-host) may be connected to', () => {
  const g = new Guard({ typed: ['http://dev.test:8080/'], allowHosts: ['cdn.test', 'localhost:5173'] });
  for (const h of ['127.0.0.1:5173', '10.0.0.5:5173', '[::1]:5173', '169.254.169.254', 'app.localhost:5173']) assert.equal(g.localOk(`http://${h}/`), false, h);
  assert.equal(g.localOk('http://localhost:5173/x'), true);
  assert.equal(g.localOk('http://localhost:5174/x'), false, 'another port on a typed local host (L-V)');
  assert.equal(new Guard({ typed: ['http://127.0.0.1:3000/'] }).localOk('http://127.0.0.1:3000/a'), true);
  assert.equal(new Guard({ typed: ['http://127.0.0.1:3000/'] }).localOk('http://localhost:3000/a'), false);
});

test('m7 (end to end): an --any-state-url state at a local address is refused, and says why', T, async () => {
  const v = await victim();
  const base = tmp();
  const file = join(base, 'page.html');
  writeFileSync(file, PAGE('<p>Hi</p>'));
  writeFileSync(join(base, 'page.states.json'), JSON.stringify({ states: { svc: `http://127.0.0.1:${v.port}/frame` } }));
  const r = await quick(file, { anyStateUrl: true });
  assert.deepEqual(v.log, [], 'the local service was reached');
  const f = loadFail(r).find((x) => x.state === 'svc');
  assert.ok(f, JSON.stringify(r.findings));
  assert.match(f.message, /127\.0\.0\.1:\d+ is at 127\.0\.0\.1, a loopback address\. app-taste only connects to a local address and port written in the target URL or --allow-host, with the address as an IP or localhost .*not one a states file or the page points at/);
});

test('m14: a stray promise rejection doesn\'t kill the CLI; the report is still written and the exit code is 2', T, async () => {
  const base = tmp();
  writeFileSync(join(base, 'page.html'), PAGE('<p>Hi</p>'));
  const preload = join(base, 'stray.mjs');
  writeFileSync(preload, "setTimeout(() => { Promise.reject(new Error('R5 stray rejection')); }, 0);\n");
  const r = await cli(['check', 'page.html', '--widths', '1280', '--no-stress', '--out', 'o'], base, ['--import', pathToFileURL(preload).href]);
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.err, /app-taste: error inside the browser driver: R5 stray rejection/);
  assert.match(r.out, /result: 0 fail/);
  assert.ok(existsSync(join(base, 'o', 'report.md')), 'no report was written');
});

test('m15: a redirected frame whose new navigation fails (detached frame) leaves no stray rejection', async () => {
  const g = new Guard();
  const page = {};
  const frame = { page: () => page, parentFrame: () => null, goto: () => Promise.reject(new Error('Frame was detached')) };
  const req = { frame: () => frame };
  const stray = [];
  const onStray = (e) => stray.push(e);
  process.on('unhandledRejection', onStray);
  try {
    await g.follow({ abort: async () => {} }, req, 'http://x.test/c', { status: 200, headers: {}, body: Buffer.from('') });
    const settled = await Promise.race([g.followed(page), new Promise((ok) => { setTimeout(() => ok('never settled'), 1000); })]);
    assert.equal(settled, null);
  } finally {
    process.off('unhandledRejection', onStray);
  }
  assert.deepEqual(stray.map(String), []);
});

/** Two local services; A redirects /away to B and /same to its own /land. */
async function twoOrigins() {
  const seen = [];
  const b = await listen((req, res) => { seen.push({ at: 'B', url: req.url, headers: req.headers }); res.end('B'); });
  const bPort = b.address().port;
  const a = await listen((req, res) => {
    seen.push({ at: 'A', url: req.url, headers: req.headers });
    if (req.url === '/away') { res.writeHead(302, { location: `http://127.0.0.1:${bPort}/land` }); res.end(); return; }
    if (req.url === '/same') { res.writeHead(302, { location: '/land' }); res.end(); return; }
    res.end('A');
  });
  return { aPort: a.address().port, bPort, seen };
}

test('m20: cookies and authorization go no further than the origin they were sent to', async () => {
  const { aPort, bPort, seen } = await twoOrigins();
  const g = new Guard({ allowHosts: [`127.0.0.1:${aPort}`, `127.0.0.1:${bPort}`] });
  const headers = { cookie: 'sid=R5SECRET', authorization: 'Bearer R5SECRET', accept: '*/*' };
  const away = fakeRoute(`http://127.0.0.1:${aPort}/away`, { headers });
  await g.handle(away);
  assert.equal(away.result.fulfilled.body.toString(), 'B');
  const atB = seen.find((s) => s.at === 'B');
  assert.ok(atB, JSON.stringify(seen));
  assert.equal(atB.headers.cookie, undefined, 'the cookie went to another origin');
  assert.equal(atB.headers.authorization, undefined, 'authorization went to another origin');
  // Control: a redirect within the origin keeps them.
  const same = fakeRoute(`http://127.0.0.1:${aPort}/same`, { headers });
  await g.handle(same);
  const land = seen.filter((s) => s.at === 'A' && s.url === '/land').pop();
  assert.equal(land.headers.cookie, 'sid=R5SECRET');
  assert.equal(land.headers.authorization, 'Bearer R5SECRET');
});

test('m21: the fetcher ignores Node\'s environment proxy (NODE_USE_ENV_PROXY), which would skip the pinning', async () => {
  const proxyHits = [];
  const proxy = await listen((req, res) => { proxyHits.push(req.url); res.end('via proxy'); });
  const target = await listen((req, res) => { res.end('direct'); });
  const p = `http://127.0.0.1:${proxy.address().port}`;
  const env = { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: p, http_proxy: p, HTTPS_PROXY: p, https_proxy: p, NO_PROXY: '', no_proxy: '', NODE_NO_WARNINGS: '1' };
  const code = `import { fetchChecked } from ${JSON.stringify(FETCH)};
const r = await fetchChecked('http://127.0.0.1:${target.address().port}/x', { localOk: true, timeout: 5000 });
process.stdout.write(r.body.toString());`;
  const run = (src) => new Promise((ok) => { execFile(process.execPath, ['--input-type=module', '-e', src], { env }, (e, out, err) => ok(out + err)); });
  assert.equal(await run(code), 'direct');
  assert.deepEqual(proxyHits, []);
  // Control: Node's own global agent, in the same environment, does use the proxy, so this
  // test can see the difference.
  const control = await run(`import http from 'node:http';
http.get('http://127.0.0.1:${target.address().port}/x', (r) => { let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => process.stdout.write(b)); });`);
  if (control !== 'via proxy') return; // this Node doesn't support NODE_USE_ENV_PROXY: nothing to compare
  assert.equal(proxyHits.length, 1);
});

test('m23: a typed local target doesn\'t let a redirect hop to an allowed name reach a local address', async () => {
  const v = await victim();
  const a = await listen((req, res) => { res.writeHead(302, { location: `http://evil.test:${v.port}/frame` }); res.end(); });
  const origin = `http://127.0.0.1:${a.address().port}`;
  const g = new Guard({ allowHosts: [`evil.test:${v.port}`], typed: [origin + '/'], resolve: stubResolver({ 'evil.test': '127.0.0.1' }) });
  g.addOrigin(origin);
  const refused = [];
  const route = fakeRoute(origin + '/go');
  await g.handle(route, (b) => refused.push(b));
  assert.deepEqual(v.log, [], 'the redirect reached the local service');
  assert.deepEqual(route.result, { aborted: 'blockedbyclient' });
  assert.equal(refused.length, 1);
  assert.equal(refused[0].why, 'local address');
  assert.equal(refused[0].host, `evil.test:${v.port}`);
});

/** Run the CLI; resolves to { code, out, err }. */
function cli(args, cwd, nodeArgs = []) {
  return new Promise((ok) => {
    const p = spawn(process.execPath, [...nodeArgs, CLI, ...args], { cwd, env: process.env });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => ok({ code, out, err }));
  });
}
