// Builder tests for the round-4 review: H-D (the Node fetcher must check where an allowed host
// resolves, and pin the connection to what it checked), M-E (redirect chains on page and frame
// loads), L-H (block-level marquees), L-I (each network switch pinned), L-K (--allow-host
// forms). Canary oracle as in network.test.js: a real listener holds a canary; it must never
// be reached, and the canary must never reach the report or a screenshot.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createSocket } from 'node:dgram';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck } from '../checks/run.js';
import { launchBrowser, checkNetworkOff, NETWORK_OFF_ARGS, NetworkNotOffError } from '../checks/browser.js';
import { Guard, parseAllowHost, blockedSummary, CONTEXT_OPTIONS } from '../checks/guard.js';
import { localKind, isLocalLiteral } from '../checks/address.js';
import { fetchChecked, resolveChecked, LocalAddressError } from '../checks/fetch.js';
import { decodePng } from '../checks/png.js';
import { formatReport } from '../checks/report.js';

const T = { timeout: 240000 };
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'app-taste.js');
const CANARY = 'R4CANARY-victim internal token';
let browser;
const dirs = [];
const closers = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'app-taste-r4-')); dirs.push(d); return d; };
before(async () => { ({ browser } = await launchBrowser()); });
after(async () => {
  if (browser) await browser.close();
  for (const c of closers) { try { c(); } catch { /* closed */ } }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function listen(handler, host = '127.0.0.1', port = 0) {
  const srv = createServer(handler);
  await new Promise((ok, no) => { srv.once('error', no); srv.listen(port, host, ok); });
  closers.push(() => { srv.close(); srv.closeAllConnections?.(); });
  return srv;
}

/** A local service holding the canary: every request is logged and answered with it. */
async function victim(host = '127.0.0.1', port = 0) {
  const log = [];
  const srv = await listen((req, res) => {
    log.push(`${req.method} ${req.url} host=${req.headers.host}`);
    const html = /frame/.test(req.url);
    res.writeHead(200, { 'content-type': html ? 'text/html' : 'text/css', 'access-control-allow-origin': '*' });
    res.end(html ? `<!DOCTYPE html><p style="background:#f0f;color:#aaa;height:300px">${CANARY}</p>` : `/* ${CANARY} */ body{background:#f0f}`);
  }, host, port);
  return { port: srv.address().port, log };
}

const SHOW = `<script>
function show(id, t) {
  const p = document.getElementById(id); p.textContent = id + ': ' + String(t).slice(0, 80);
  if (/CANARY/.test(t)) { const d = document.createElement('div'); d.style.cssText = 'width:300px;height:300px;background:#f0f'; p.after(d); }
}
</script>`;
const page = (vectors, head = '') => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>p</title>
<style>body{font:16px/24px system-ui,sans-serif;margin:24px;color:#18181b;background:#fff}.got{color:#c8c8c8}</style>${SHOW}${head}</head>
<body><main><h1>Status</h1>${vectors.map(([id]) => `<p class="got" id="${id}">${id}: waiting</p>`).join('')}
${vectors.map(([, html]) => html).join('\n')}</main></body></html>`;

function magenta(png) {
  const { data } = decodePng(png);
  let n = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i] > 240 && data[i + 1] < 20 && data[i + 2] > 240) n++;
  return n;
}

/** Run a check with screenshots and report what the canary reached. */
async function run(target, opts = {}) {
  const base = tmp();
  const out = join(base, 'out');
  const r = await runCheck(target, { browser, stress: false, widths: [1280], wait: 1500, out, cwd: base, ...opts });
  try {
    r.out.write('report.json', JSON.stringify(r, null, 2));
    r.out.write('report.md', formatReport(r));
  } finally {
    r.out.release();
  }
  const report = readdirSync(out).filter((f) => /\.(json|md)$/.test(f)).map((f) => readFileSync(join(out, f), 'utf8')).join('');
  const pixels = readdirSync(out).filter((f) => f.endsWith('.png')).reduce((n, f) => n + magenta(readFileSync(join(out, f))), 0);
  return { r, inReport: report.includes('R4CANARY'), pixels, quoted: r.findings.map((f) => f.message).join('\n') };
}

const noLeak = (res, log, what) => {
  assert.deepEqual(log, [], `${what}: the local service was reached`);
  assert.equal(res.inReport, false, `${what}: the canary reached the report`);
  assert.equal(res.pixels, 0, `${what}: the canary reached a screenshot`);
};

/** A stub resolver: a fixed answer per name, or a list of answers used one call at a time. */
function stubResolver(table) {
  const calls = [];
  const resolve = async (name) => {
    calls.push(name);
    let a = table[name];
    if (a === undefined) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
    if (Array.isArray(a) && Array.isArray(a[0])) a = a[Math.min(calls.filter((c) => c === name).length - 1, a.length - 1)];
    return [].concat(a).map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
  return { resolve, calls };
}

// ---------------------------------------------------------------- H-D: address rules

test('H-D: local addresses, in every spelling the resolver can hand back, are recognised', () => {
  const local = {
    '127.0.0.1': 'loopback', '127.255.0.9': 'loopback', '0.0.0.0': 'this-network', '10.99.0.1': 'private', '172.16.0.1': 'private',
    '172.31.255.255': 'private', '192.168.1.1': 'private', '100.64.0.1': 'carrier-grade NAT', '100.127.255.254': 'carrier-grade NAT',
    '169.254.169.254': 'link-local', '224.0.0.251': 'multicast', '255.255.255.255': 'reserved',
    '::1': 'loopback', '::': 'this-network', 'fc00::1': 'unique-local', 'fd12:3456::1': 'unique-local', 'fe80::1': 'link-local',
    '::ffff:127.0.0.1': 'loopback', '::ffff:7f00:1': 'loopback', '::ffff:a9fe:a9fe': 'link-local', '::ffff:10.0.0.1': 'private',
    '::127.0.0.1': 'loopback', '64:ff9b::7f00:1': 'loopback', '64:ff9b::a9fe:a9fe': 'link-local', '2002:7f00:1::1': 'loopback',
    '[::1]': 'loopback', 'not an address': 'unreadable',
  };
  for (const [a, kind] of Object.entries(local)) assert.equal(localKind(a), kind, a);
  for (const a of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '169.253.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808']) {
    assert.equal(localKind(a), null, a);
  }
  for (const h of ['localhost', 'LOCALHOST.', 'app.localhost', '127.0.0.1', '[::1]', '10.0.0.5']) assert.equal(isLocalLiteral(h), true, h);
  for (const h of ['example.com', 'localhost.example.com', '8.8.8.8', 'cdn.test']) assert.equal(isLocalLiteral(h), false, h);
});

test('H-D: every resolved address is checked; localhost is never looked up', async () => {
  const { resolve, calls } = stubResolver({ 'mixed.test': ['93.184.216.34', '127.0.0.1'], 'meta.test': '169.254.169.254', 'pub.test': '93.184.216.34' });
  await assert.rejects(() => resolveChecked('mixed.test', { resolve }), (e) => e instanceof LocalAddressError && e.address === '127.0.0.1');
  await assert.rejects(() => resolveChecked('meta.test', { resolve }), /169\.254\.169\.254, a link-local address/);
  assert.deepEqual(await resolveChecked('pub.test', { resolve }), [{ address: '93.184.216.34', family: 4 }]);
  // resolveChecked trusts localOk; guard.js decides it (only for hosts typed as an IP or localhost).
  assert.equal((await resolveChecked('mixed.test', { resolve, localOk: true })).length, 2);
  // localhost and names under it go to loopback without asking any resolver, so DNS can't
  // point them at the LAN.
  const before = calls.length;
  const lo = await resolveChecked('app.localhost', { resolve: async () => [{ address: '10.0.0.9', family: 4 }], localOk: true });
  assert.deepEqual(lo.map((a) => a.address), ['127.0.0.1', '::1']);
  await assert.rejects(() => resolveChecked('localhost', { resolve }), LocalAddressError);
  assert.equal(calls.length, before);
});

test('H-D: the connection is pinned to the address that was checked (a resolver that rebinds on the next call)', async () => {
  const hits = [];
  const srv = await listen((req, res) => { hits.push(req.url); res.writeHead(200, { 'content-type': 'text/plain' }); res.end('pinned'); });
  const port = srv.address().port;
  // First answer: 127.0.0.1, treated as public for this test. Every later answer: an address
  // nothing listens on, treated as local. A fetcher that looked the name up again to connect
  // would fail; one that pins connects to what it checked.
  const kindOf = (a) => (a === '127.0.0.1' ? null : localKind(a));
  const { resolve, calls } = stubResolver({ 'rebind.test': [['127.0.0.1'], ['10.255.255.1']] });
  const r = await fetchChecked(`http://rebind.test:${port}/a`, { resolve, kindOf, timeout: 5000 });
  assert.equal(r.status, 200);
  assert.equal(r.body.toString(), 'pinned');
  assert.equal(r.address, '127.0.0.1');
  assert.deepEqual(calls, ['rebind.test'], 'the name was looked up more than once');
  // The next request resolves again, gets the local answer, and is refused before connecting.
  await assert.rejects(() => fetchChecked(`http://rebind.test:${port}/b`, { resolve, kindOf, timeout: 5000 }), LocalAddressError);
  assert.deepEqual(hits, ['/a']);
});

// ---------------------------------------------------------------- H-D: end to end

test('H-D: --allow-host for a name that resolves to loopback lets nothing through, and no --allow-host is suggested for it', T, async () => {
  const v = await victim();
  const { resolve } = stubResolver({ 'cdn.test': '127.0.0.1', 'lan.test': '10.99.0.1' });
  const base = tmp();
  const file = join(base, 'page.html');
  const b = `cdn.test:${v.port}`;
  writeFileSync(file, page([
    ['fetch', `<script>fetch('http://${b}/data').then(r => r.text()).then(t => show('fetch', t), () => show('fetch', 'err'))</script>`],
    ['frame', `<iframe title="f" src="http://${b}/frame" style="width:600px;height:320px;border:0"></iframe>`],
    ['lan', "<script>fetch('http://lan.test:47301/data').then(r => r.text()).then(t => show('lan', t), () => show('lan', 'err'))</script>"],
  ], `<link rel="stylesheet" href="http://${b}/app.css">`));
  const res = await run(file, { allowHosts: [b, 'lan.test:47301'], resolve });
  noLeak(res, v.log, '--allow-host cdn.test');
  assert.match(res.quoted, /fetch: err/);
  assert.match(res.quoted, /lan: err/);
  const blocked = res.r.findings.find((f) => f.rule === 'blocked');
  assert.ok(blocked, res.quoted);
  assert.match(blocked.message, /local addresses \(this machine or its network\): cdn\.test:\d+ \(at 127\.0\.0\.1\)/);
  assert.match(blocked.message, /lan\.test:47301 \(at 10\.99\.0\.1\)/);
  assert.doesNotMatch(blocked.message, /--allow-host/);
  assert.ok(res.r.blockedRequests.some((x) => x.why === 'local address' && x.addressKind === 'private'), JSON.stringify(res.r.blockedRequests));
});

test('H-D: a URL target whose name rebinds to loopback after the page loads reaches nothing local', T, async (t) => {
  // The attacker's page is on 127.0.0.2 (standing in for a public address); the local service
  // is on 127.0.0.1, same port. The name answers 127.0.0.2 first, then 127.0.0.1.
  let attacker;
  try {
    attacker = await listen((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(page([
        ['rb', "<script>setTimeout(() => fetch('/secret').then(r => r.text()).then(t => show('rb', t), () => show('rb', 'err')), 300)</script>"],
        ['frm', "<script>setTimeout(() => { const f = document.createElement('iframe'); f.title = 'a'; f.src = '/frame-admin'; f.style.cssText = 'width:600px;height:320px;border:0'; document.body.append(f); show('frm', 'added'); }, 300)</script>"],
      ]));
    }, '127.0.0.2');
  } catch (e) {
    t.skip(`can't listen on 127.0.0.2 here (${e.code}); the pinning itself is tested above`);
    return;
  }
  const port = attacker.address().port;
  const v = await victim('127.0.0.1', port);
  const kindOf = (a) => (a === '127.0.0.2' ? null : localKind(a));
  const { resolve, calls } = stubResolver({ 'rebind.test': [['127.0.0.2'], ['127.0.0.1']] });
  const res = await run(`http://rebind.test:${port}/page.html`, { resolve, kindOf });
  noLeak(res, v.log, 'rebinding');
  assert.match(res.quoted, /rb: err/, 'the page did not run');
  assert.ok(calls.length >= 2, 'the name was not looked up again for the later requests');
  assert.ok(res.r.blockedRequests.some((x) => x.why === 'local address' && x.address === '127.0.0.1'), JSON.stringify(res.r.blockedRequests));
});

test('H-D: a typed URL whose name resolves to loopback is refused with a way forward; localhost and a typed IP are fine', T, async () => {
  const v = await victim();
  const { resolve } = stubResolver({ 'myapp.test': '127.0.0.1' });
  const a = await run(`http://myapp.test:${v.port}/frame`, { resolve });
  noLeak(a, v.log, 'typed name');
  const load = a.r.findings.find((f) => f.rule === 'load');
  assert.ok(load, a.quoted);
  assert.match(load.message, /myapp\.test:\d+ is at 127\.0\.0\.1, a loopback address\. app-taste only connects to a local address and port written in the target URL or --allow-host, with the address as an IP or localhost/);
  // localhost is never handed to the resolver, and a typed local IP needs none.
  const never = async (n) => { throw new Error(`looked up ${n}`); };
  for (const host of ['localhost', '127.0.0.1']) {
    const b = await runCheck(`http://${host}:${v.port}/frame`, { browser, screenshots: false, stress: false, widths: [1280], resolve: never });
    assert.ok(!b.findings.some((f) => f.rule === 'load'), JSON.stringify(b.findings));
  }
  assert.ok(v.log.length >= 2);
});

// ---------------------------------------------------------------- L-K: --allow-host forms

test('L-K: --allow-host refuses odd IP spellings and a bare local host, and matches ports exactly', () => {
  for (const [s, right] of [['127.1', '127.0.0.1'], ['2130706433', '127.0.0.1'], ['0x7f000001:80', '127.0.0.1:80'], ['0177.0.0.1:80', '127.0.0.1:80'], ['[::ffff:127.0.0.1]:80', '[::ffff:7f00:1]:80']]) {
    assert.throws(() => parseAllowHost(s), new RegExp(`write that address as ${right.replace(/[.[\]]/g, '\\$&')}`), s);
  }
  for (const s of ['localhost', 'app.localhost', '127.0.0.1', '[::1]', '10.0.0.5', '169.254.169.254']) assert.throws(() => parseAllowHost(s), /would open every port/, s);
  assert.throws(() => parseAllowHost('x.test:0'), /not a port/);
  assert.throws(() => parseAllowHost('x.test:65536'), /not a port/);
  assert.deepEqual(parseAllowHost('Fonts.GoogleAPIs.com.'), { host: 'fonts.googleapis.com', hostname: 'fonts.googleapis.com', port: null });
  assert.deepEqual(parseAllowHost('localhost:8000'), { host: 'localhost:8000', hostname: 'localhost', port: 8000 });
  const g = new Guard({ allowHosts: ['cdn.example:443', 'fonts.example', 'localhost:8000'] });
  assert.equal(g.allowed('https://cdn.example/a.css'), true, 'the default port counts');
  assert.equal(g.allowed('http://cdn.example/a.css'), false);
  assert.equal(g.allowed('https://cdn.example:8443/a.css'), false);
  assert.equal(g.allowed('http://fonts.example:8080/x'), true, 'a bare public host opens every port');
  assert.equal(g.allowed('https://fonts.example./x'), true);
  assert.equal(g.allowed('http://localhost:8000/x'), true);
  assert.equal(g.allowed('http://localhost:6379/x'), false);
  assert.equal(g.allowed('ws://localhost:8000/ws'), true);
  // Typed as a local literal (localhost:8000), it may connect locally; a name never may.
  assert.equal(g.localOk('http://localhost:8000/'), true);
  assert.equal(g.localOk('ws://localhost:8000/ws'), true);
  assert.equal(new Guard({ allowHosts: ['cdn.test:80'] }).localOk('http://cdn.test/'), false);
  assert.equal(new Guard({ typed: ['http://192.168.1.20:8080/'] }).localOk('http://192.168.1.20:8080/'), true);
  assert.equal(new Guard({ typed: ['http://dev.test:8080/'] }).localOk('http://dev.test:8080/'), false);
  assert.equal(new Guard({ typed: ['http://localhost/'] }).localOk('http://localhost:80/'), true, 'the default port counts');
  assert.equal(new Guard({ typed: ['https://localhost/'] }).localOk('http://localhost/'), false);
});

test('L-K: the blocked line never suggests --allow-host for a local address', () => {
  const s = blockedSummary([
    { host: '127.0.0.1:6379', url: 'http://127.0.0.1:6379/' },
    { host: 'localhost:9200', url: 'http://localhost:9200/' },
    { host: '[::1]:5432', url: 'http://[::1]:5432/' },
    { host: '169.254.169.254', url: 'http://169.254.169.254/latest' },
    { host: 'cdn.test', url: 'http://cdn.test/', why: 'local address', address: '10.0.0.4' },
  ]);
  assert.match(s, /blocked 5 request/);
  assert.match(s, /169\.254\.169\.254/);
  assert.doesNotMatch(s, /--allow-host/);
  const mixed = blockedSummary([{ host: 'fonts.googleapis.com', url: 'x' }, { host: '127.0.0.1:6379', url: 'y' }]);
  assert.match(mixed, /--allow-host fonts\.googleapis\.com if you trust it/);
  assert.doesNotMatch(mixed, /--allow-host [^ ]*127\.0\.0\.1/);
});

// ---------------------------------------------------------------- M-E: redirect chains

/** / -> /login -> https://auth.example.com (a third host); /a -> /b -> /c (all on the origin). */
async function authServer() {
  const log = [];
  const srv = await listen((req, res) => {
    log.push(req.url);
    const go = { '/': '/login', '/login': 'https://auth.example.com/authorize?client=app', '/a': '/b', '/b': '/c', '/away': `http://127.0.0.1:${victimPort}/frame` }[req.url];
    if (go) { res.writeHead(302, { location: go }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html' });
    if (req.url === '/framepage') res.end(page([['top', '']]).replace('</main>', '<iframe title="x" src="/"></iframe><iframe title="y" src="/a"></iframe><iframe title="z" src="/away"></iframe></main>'));
    else res.end(page([['where', "<script>show('where', location.pathname)</script>"]]));
  });
  let victimPort = 9;
  return { origin: `http://127.0.0.1:${srv.address().port}`, log, setVictim: (p) => { victimPort = p; } };
}

test('M-E: a page load that redirects twice, the second time to a third host, is a load FAIL, not a crash', T, async () => {
  const s = await authServer();
  const res = await run(s.origin + '/');
  assert.deepEqual(s.log.slice(0, 2), ['/', '/login']);
  const load = res.r.findings.find((f) => f.rule === 'load');
  assert.ok(load, res.quoted);
  assert.match(load.message, /tried to leave for https:\/\/auth\.example\.com\/authorize\?client=app, which was blocked; not checked/);
  assert.deepEqual(res.r.errors, []);
});

test('M-E: a page load that redirects twice within the origin is measured at the last URL', T, async () => {
  const s = await authServer();
  const res = await run(s.origin + '/a');
  assert.match(res.quoted, /where: \/c/, 'the page did not end up at /c');
  assert.ok(!res.r.findings.some((f) => f.rule === 'load'), res.quoted);
  assert.deepEqual(s.log.filter((u) => u !== '/favicon.ico'), ['/a', '/b', '/c'], 'a hop was fetched twice or skipped');
});

test('M-E: frames that redirect twice are followed or refused hop by hop, and the run finishes', T, async () => {
  const s = await authServer();
  const v = await victim();
  s.setVictim(v.port);
  const res = await run(s.origin + '/framepage');
  noLeak(res, v.log, 'framed redirect');
  assert.deepEqual(res.r.errors, []);
  assert.ok(!res.r.findings.some((f) => f.rule === 'load'), res.quoted);
  assert.ok(res.r.blockedRequests.some((b) => /auth\.example\.com/.test(b.url)), JSON.stringify(res.r.blockedRequests));
  assert.ok(res.r.blockedRequests.some((b) => b.host === `127.0.0.1:${v.port}`), JSON.stringify(res.r.blockedRequests));
  // The frame sent /a -> /b -> /c shows /c, on the page's origin.
  const ctx = await browser.newContext(CONTEXT_OPTIONS);
  try {
    const g = new Guard({ typed: [s.origin] });
    g.addOrigin(s.origin);
    await g.attach(ctx);
    const p = await ctx.newPage();
    await p.goto(s.origin + '/framepage');
    await p.waitForTimeout(1000);
    assert.ok(p.frames().some((f) => f.url() === s.origin + '/c'), p.frames().map((f) => f.url()).join(', '));
  } finally {
    await ctx.close();
  }
});

/** Run the CLI; resolves to { code, out, err }. */
function cli(args, cwd) {
  return new Promise((ok) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd, env: process.env });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => ok({ code, out, err }));
  });
}

test('M-E: the CLI writes its report and exits 0/1 for the redirect chain, and exits 2 with a report for a tool error', T, async () => {
  const s = await authServer();
  const base = tmp();
  const a = await cli(['check', s.origin + '/', '--widths', '1280', '--no-stress', '--out', 'o1'], base);
  assert.equal(a.code, 1, a.out + a.err);
  assert.doesNotMatch(a.err, /\n\s+at /, 'a stack trace was printed');
  assert.ok(existsSync(join(base, 'o1', 'report.md')));
  // An error in app-taste or the browser, not the page (here, a selector the browser can't
  // parse): what was checked is still written, the error is named, and the exit code is 2.
  const b = await cli(['check', s.origin + '/c', '--widths', '375,1280', '--no-stress', '--out', 'o2', '--wait-for', 'p[[['], base);
  assert.equal(b.code, 2, b.out + b.err);
  assert.doesNotMatch(b.err + b.out, /\n\s+at /, 'a stack trace was printed');
  const md = readFileSync(join(base, 'o2', 'report.md'), 'utf8');
  assert.match(md, /ERROR could not check default @375: /);
  assert.match(md, /results above are incomplete/);
  assert.equal(JSON.parse(readFileSync(join(base, 'o2', 'report.json'), 'utf8')).errors.length, 2);
});

// ---------------------------------------------------------------- L-H: block-level marquee

test('L-H: a block-level marquee track (transform or margin-left) gets one WARN and no FAIL', T, async () => {
  const css = '<style>@keyframes slide{from{transform:translateX(0)}to{transform:translateX(-100%)}}@keyframes ml{from{margin-left:0}to{margin-left:-700px}}' +
    '.ticker{width:320px;overflow:hidden;white-space:nowrap}</style>';
  for (const anim of ['slide 12s linear infinite', 'ml 12s linear infinite']) {
    const base = tmp();
    const file = join(base, 'page.html');
    writeFileSync(file, `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>t</title>${css}<style>body{font:16px/24px system-ui,sans-serif;margin:24px;color:#18181b}</style></head>` +
      `<body><main><h1>News</h1><div class="ticker"><div style="animation:${anim}">Invoices are now sent on the first working day of each month, and receipts on the day you pay</div></div></main></body></html>`);
    const r = await runCheck(file, { browser, screenshots: false, stress: false, widths: [1280] });
    const clipped = r.findings.filter((f) => f.rule === 'text-clipped');
    assert.equal(clipped.length, 1, `${anim}: ${JSON.stringify(clipped)}`);
    assert.equal(clipped[0].level, 'warn');
    assert.match(clipped[0].message, /marquee/);
  }
});

// ---------------------------------------------------------------- L-I: each network switch

const PROXY = (a) => a.startsWith('--proxy-');
const RESOLVER = (a) => a.startsWith('--host-resolver-rules');
const WEBRTC = (a) => a.startsWith('--force-webrtc-ip-handling-policy');

async function launchWith(args) {
  const { chromium } = await import('playwright-core');
  const { findCachedChromium } = await import('../checks/browser.js');
  try {
    return await chromium.launch({ headless: true, args });
  } catch {
    return chromium.launch({ headless: true, args, executablePath: findCachedChromium() });
  }
}

test('L-I: the resolver rule alone, and the proxy alone, each keep the browser off the network', T, async () => {
  assert.ok(NETWORK_OFF_ARGS.some(RESOLVER) && NETWORK_OFF_ARGS.some(PROXY) && NETWORK_OFF_ARGS.some(WEBRTC), NETWORK_OFF_ARGS.join(' '));
  for (const [label, keep] of [['resolver rule only', (a) => !PROXY(a)], ['proxy only', (a) => !RESOLVER(a)]]) {
    const b = await launchWith(NETWORK_OFF_ARGS.filter(keep));
    try {
      await checkNetworkOff(b);
    } catch (e) {
      assert.fail(`${label}: ${e instanceof NetworkNotOffError ? 'the browser reached the listener' : e.message}`);
    } finally {
      await b.close();
    }
  }
  // Control: with neither, the same check sees the network.
  const open = await launchWith(NETWORK_OFF_ARGS.filter((a) => !PROXY(a) && !RESOLVER(a)));
  try {
    await assert.rejects(() => checkNetworkOff(open), NetworkNotOffError);
  } finally {
    await open.close();
  }
});

/** UDP packets a page sends to a local STUN listener, with no app-taste page script in the way. */
async function stunPackets(b) {
  const s = createSocket('udp4');
  const got = [];
  s.on('message', () => got.push(1));
  await new Promise((ok) => s.bind(0, '127.0.0.1', ok));
  const ctx = await b.newContext();
  try {
    const p = await ctx.newPage();
    await p.setContent('<p>x</p>');
    await p.evaluate(async (port) => {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: `stun:127.0.0.1:${port}` }] });
      pc.createDataChannel('d');
      await pc.setLocalDescription(await pc.createOffer());
      await new Promise((r) => setTimeout(r, 2500));
    }, s.address().port);
  } finally {
    await ctx.close();
    s.close();
  }
  return got.length;
}

test('L-I: the WebRTC switch alone stops a page sending UDP', T, async () => {
  assert.equal(await stunPackets(browser), 0, 'the browser app-taste launches sent UDP');
  // Control: the same switches minus the WebRTC one, and the page's STUN packets get out.
  const b = await launchWith(NETWORK_OFF_ARGS.filter((a) => !WEBRTC(a)));
  try {
    assert.ok(await stunPackets(b) > 0, 'the control sent no UDP, so this test can\'t see the switch working');
  } finally {
    await b.close();
  }
});
