// Builder tests for the round-6 review: L-V (--any-state-url can't reach another port on a
// typed local host), L-Q (a box with its own cut-off text keeps its FAIL), L-R (0.0.0.0
// targets get plain advice), L-T (event-stream timeouts aren't failed fetches; no "...."),
// and L-U (load failures only the browser sees, and the mutants n3 and n17).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck, resolveTarget, UsageError } from '../checks/run.js';
import { launchBrowser } from '../checks/browser.js';
import { Guard, parseAllowHost, failedSummary, blockedSummary } from '../checks/guard.js';
import { describeFetchError } from '../checks/fetch.js';

const T = { timeout: 240000 };
const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'cli', 'app-taste.js');
const CANARY = 'R6CANARY-second local port';
let browser;
const dirs = [];
const closers = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'app-taste-r6-')); dirs.push(d); return d; };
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

const PAGE = (body, head = '') => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>p</title>
<style>body{font:16px/24px system-ui,sans-serif;margin:24px;color:#18181b;background:#fff}</style>${head}</head>
<body><main><h1>Status</h1>${body}</main></body></html>`;

/** A page server, and a second local service on another port holding the canary. */
async function twoPorts() {
  const site = await listen((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE('<p>Hi</p>')); });
  const log = [];
  const victim = await listen((req, res) => {
    log.push(req.url);
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!DOCTYPE html><html lang="en"><head><title>v</title></head><body style="background:#f0f"><p>${CANARY}</p></body></html>`);
  });
  return { site: site.address().port, victim: victim.address().port, log };
}

const loadFail = (r) => r.findings.filter((f) => f.rule === 'load');
const quick = (target, opts = {}) => runCheck(target, { browser, screenshots: false, stress: false, widths: [1280], ...opts });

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

// ---------------------------------------------------------------- L-V: one typed port, not every port

test('L-V: with --any-state-url and a typed localhost:<port> target, a state on a second local port is never reached', T, async () => {
  const p = await twoPorts();
  const base = tmp();
  for (const host of ['localhost', '127.0.0.1']) {
    const states = join(base, `${host}.states.json`);
    writeFileSync(states, JSON.stringify({ states: { svc: `http://${host}:${p.victim}/frame` } }));
    const r = await runCheck(`http://${host}:${p.site}/`, {
      browser, stress: false, widths: [1280], anyStateUrl: true, states, out: join(base, `o-${host}`), cwd: base,
    });
    assert.deepEqual(p.log, [], `the service on the second port was reached (${host})`);
    assert.doesNotMatch(JSON.stringify(r), /R6CANARY/);
    const f = loadFail(r).find((x) => x.state === 'svc');
    assert.ok(f, JSON.stringify(r.findings));
    assert.match(f.message, new RegExp(`${host.replace(/\./g, '\\.')}:${p.victim} is at 127\\.0\\.0\\.1, a loopback address\\. app-taste only connects to a local address and port written in the target URL or --allow-host`));
    assert.ok(!loadFail(r).some((x) => x.state === 'default'), 'the typed port itself still loads');
    r.out.release();
  }
  // Control: naming the second port with --allow-host does reach it, so the oracle works.
  const states = join(base, 'control.states.json');
  writeFileSync(states, JSON.stringify({ states: { svc: `http://localhost:${p.victim}/frame` } }));
  const c = await quick(`http://localhost:${p.site}/`, { anyStateUrl: true, states, allowHosts: [`localhost:${p.victim}`] });
  assert.equal(p.log.length, 1, 'the control did not reach the second port');
  assert.deepEqual(loadFail(c), []);
});

test('L-V: the guard opens only the typed port of a local host', () => {
  const g = new Guard({ typed: ['http://localhost:3000/settings'] });
  assert.equal(g.localOk('http://localhost:3000/api'), true);
  assert.equal(g.localOk('http://localhost:5432/'), false);
  assert.equal(g.localOk('http://localhost/'), false);
  assert.equal(g.localOk('http://127.0.0.1:3000/'), false, 'another spelling of the address was not typed');
  const a = new Guard({ allowHosts: ['127.0.0.1:8000'] });
  assert.equal(a.localOk('http://127.0.0.1:8000/x'), true);
  assert.equal(a.localOk('http://127.0.0.1:8001/x'), false);
});

// ---------------------------------------------------------------- L-Q: own text and a child's

test('L-Q: a box with its own cut-off text and a cut-off child block gives one FAIL per text', T, async () => {
  const base = tmp();
  const file = join(base, 'cut.html');
  writeFileSync(file, PAGE(
    '<div class="own" style="width:320px;overflow:hidden;white-space:nowrap">Direct text in the box that is far too long to fit in it at all<div>Child block text that is also far too long to fit in this box</div></div>' +
    // Own text that wraps and fits, and a child that doesn't: only the child's text is cut.
    '<div class="fits" style="width:320px;overflow:hidden">This box has a long sentence of its own that wraps onto several lines, so it fits inside the box without any trouble at all<div style="white-space:nowrap">A child line that will not fit in this box, as it is far too long</div></div>',
  ));
  const r = await quick(file);
  const clipped = r.findings.filter((f) => f.rule === 'text-clipped');
  assert.equal(clipped.length, 3, JSON.stringify(clipped, null, 1));
  const own = clipped.filter((f) => f.where === 'main > div.own');
  assert.equal(own.length, 1, 'the box\'s own cut-off text was dropped');
  assert.match(own[0].message, /^"Direct text in the box/);
  assert.equal(clipped.filter((f) => /^"Child block text.*cut off by main > div\.own/.test(f.message)).length, 1);
  assert.equal(clipped.filter((f) => /^"A child line.*cut off by main > div\.fits/.test(f.message)).length, 1);
  assert.ok(!clipped.some((f) => f.where === 'main > div.fits'), 'a box whose own text fits was blamed for its child');
});

// ---------------------------------------------------------------- L-R: 0.0.0.0

test('L-R: a 0.0.0.0 or [::] target is refused up front with what to type instead', async () => {
  for (const [t, want] of [
    ['http://0.0.0.0:8000/', 'Use http://127.0.0.1:8000/ or http://localhost:8000/'],
    ['http://0:8000/list?x=1', 'Use http://127.0.0.1:8000/list?x=1 or http://localhost:8000/list?x=1'],
    ['https://[::]:5173/', 'Use https://127.0.0.1:5173/ or https://localhost:5173/'],
  ]) {
    assert.throws(() => resolveTarget(t), (e) => e instanceof UsageError && e.message.includes(want) && /address a server listens on/.test(e.message), t);
  }
  assert.throws(() => parseAllowHost('0.0.0.0:8000'), /use 127\.0\.0\.1:8000 or localhost:8000/);
  const base = tmp();
  const r = await cli(['check', 'http://0.0.0.0:8000/', '--out', 'o'], base);
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.err + r.out, /0\.0\.0\.0 is the address a server listens on, not one to open\. Use http:\/\/127\.0\.0\.1:8000\/ or http:\/\/localhost:8000\//);
});

// ---------------------------------------------------------------- L-T: event streams, "...."

test('L-T: an event stream cut after 2s is not a failed fetch, however long the page waits', T, async () => {
  const srv = await listen((req, res) => {
    if (req.url === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write('data: hello\n\n'); // and never ends
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE('<p id="s">Waiting</p><script>new EventSource("/events")</script>'));
  });
  const r = await quick(`http://127.0.0.1:${srv.address().port}/`, { wait: 4000 });
  assert.ok(!r.findings.some((f) => f.rule === 'fetch-failed'), JSON.stringify(r.findings.filter((f) => f.rule === 'fetch-failed')));
  assert.equal(r.failed, 0);
  assert.deepEqual(loadFail(r), []);
});

test('L-T: more than four groups end with "and N more", not "...."', () => {
  const entries = ['a', 'b', 'c', 'd', 'e', 'f'].map((h) => ({ why: 'fetch failed', host: `${h}.test`, error: 'the name did not resolve' }));
  const s = failedSummary(entries);
  assert.doesNotMatch(s, /\.\.\./);
  assert.match(s, /d\.test: the name did not resolve; and 2 more\. The screen may look different/);
  const b = blockedSummary(['a', 'b', 'c', 'd', 'e'].map((h) => ({ why: 'outside', host: `${h}.test` })));
  assert.match(b, /other hosts: a\.test, b\.test, c\.test, d\.test, and 1 more\. The screen/);
});

// ---------------------------------------------------------------- L-U: browser-only load failures

test('L-U (n4, n19): a page load that times out in the browser says so, not "about:blank"', T, async () => {
  const srv = await listen(() => { /* accepts and never answers */ });
  const url = `http://127.0.0.1:${srv.address().port}/slow`;
  const r = await quick(url, { loadTimeout: 1500 });
  const [f] = loadFail(r);
  assert.ok(f, JSON.stringify(r.findings));
  assert.equal(f.message, `could not load ${url}: Timeout 1500ms exceeded.`);
  assert.deepEqual(r.errors, []);
});

test('L-U (n4, n19): through the CLI, a target the browser turns into a download says why it wasn\'t checked', T, async () => {
  const srv = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="export.csv"' });
    res.end('a,b\n1,2\n');
  });
  const base = tmp();
  const url = `http://127.0.0.1:${srv.address().port}/export.csv`;
  const r = await cli(['check', url, '--widths', '1280', '--no-stress', '--out', 'o'], base);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, new RegExp(`FAIL load: could not load ${url.replace(/[.]/g, '\\.')}: Download is starting`));
  assert.doesNotMatch(r.out, /about:blank|outside the page|page\.goto/);
});

test('L-U (n17): a URL page that asks for a file:// URL gets no --root advice', T, async () => {
  const srv = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE('<img alt="" src="file:///etc/hostname">'));
  });
  const r = await quick(`http://127.0.0.1:${srv.address().port}/`, { wait: 500 });
  const b = r.findings.find((x) => x.rule === 'blocked');
  assert.ok(b, JSON.stringify(r.findings));
  assert.match(b.message, /files outside the page's folder: \/etc\/hostname/);
  assert.doesNotMatch(b.message, /--root/);
});

test('L-U (n3): a connection refused that Node reports only inside an AggregateError is still named', () => {
  const agg = new AggregateError([Object.assign(new Error('a'), { code: 'EAFNOSUPPORT' }), Object.assign(new Error('b'), { code: 'ECONNREFUSED' })], '');
  assert.equal(describeFetchError(agg), 'connection refused (nothing is listening there)');
});
