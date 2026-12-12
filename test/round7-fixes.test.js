// Builder tests for the round-7 review: L-W (a box's own cut-off text in an inline element,
// right-to-left, or pushed wholly past the edge keeps its FAIL next to a cut child block),
// L-X (an event stream that never answered is reported; a refused one too), L-Y (refusals
// name the port; https:// to a plain-HTTP server says so) and L-Z (mutants q2, q21, q22).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCheck } from '../checks/run.js';
import { launchBrowser } from '../checks/browser.js';
import { Guard } from '../checks/guard.js';
import { describeFetchError } from '../checks/fetch.js';

const T = { timeout: 240000 };
let browser;
const dirs = [];
const closers = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'app-taste-r7-')); dirs.push(d); return d; };
before(async () => { ({ browser } = await launchBrowser()); });
after(async () => {
  if (browser) await browser.close();
  for (const c of closers) { try { c(); } catch { /* closed */ } }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function listen(handler) {
  const srv = createServer(handler);
  await new Promise((ok, no) => { srv.once('error', no); srv.listen(0, '127.0.0.1', ok); });
  closers.push(() => { srv.close(); srv.closeAllConnections?.(); });
  return srv;
}

/** A port nothing listens on. */
async function closedPort() {
  const srv = createServer();
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const { port } = srv.address();
  await new Promise((ok) => srv.close(ok));
  return port;
}

const PAGE = (body) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>p</title>
<style>body{font:16px/24px system-ui,sans-serif;margin:24px;color:#18181b;background:#fff}</style></head>
<body><main><h1>Status</h1>${body}</main></body></html>`;

const quick = (target, opts = {}) => runCheck(target, { browser, screenshots: false, stress: false, widths: [1280], ...opts });
const loadFail = (r) => r.findings.filter((f) => f.rule === 'load');
const fetchFailed = (r) => r.findings.filter((f) => f.rule === 'fetch-failed');

// ---------------------------------------------------------------- L-W: own text, every way it's written

const BOX = 'width:320px;overflow:hidden;white-space:nowrap';
const OWN = 'Own text in the box that is far too long to fit in it at all';
const CHILD = '<div>Child block text that is also far too long to fit in this box</div>';
// Most of the box's text, so the box is judged on its own text (ownCutX in probe.js).
const MOST = `${OWN}, and it carries on`;

test('L-W: own cut-off text in a span, right-to-left, wholly past the edge, or a minority of the box keeps the box\'s FAIL', T, async () => {
  const SPACER = '<span style="display:inline-block;width:400px"></span>';
  const boxes = {
    // Direct text, most of the box's text: judged on its own text.
    rtl: `<div class="rtl" dir="rtl" style="${BOX}">${MOST}${CHILD}</div>`,
    past: `<div class="past" style="${BOX}">${SPACER}${MOST}${CHILD}</div>`,
    // Right-to-left, so the spacer sits at the right and the text is pushed past the left edge.
    rtlpast: `<div class="rtlpast" dir="rtl" style="${BOX}">${SPACER}${MOST}${CHILD}</div>`,
    // No direct text, or under half of it: judged as a clip box.
    span: `<div class="span" style="${BOX}"><span>${OWN}</span>${CHILD}</div>`,
    spanrtl: `<div class="spanrtl" dir="rtl" style="${BOX}"><span>${OWN}</span>${CHILD}</div>`,
    spanpast: `<div class="spanpast" style="${BOX}">${SPACER}<span>${OWN}</span>${CHILD}</div>`,
    spanrtlpast: `<div class="spanrtlpast" dir="rtl" style="${BOX}">${SPACER}<span>${OWN}</span>${CHILD}</div>`,
    minority: `<div class="minority" style="${BOX}">${OWN}<div>Child block text that is also far too long to fit in this box, and it goes on for a good while longer</div></div>`,
  };
  const base = tmp();
  const file = join(base, 'own.html');
  writeFileSync(file, PAGE(Object.values(boxes).join('')));
  const r = await quick(file);
  const clipped = r.findings.filter((f) => f.rule === 'text-clipped');
  for (const k of Object.keys(boxes)) {
    const box = `main > div.${k}`;
    const own = clipped.filter((f) => f.where === box);
    assert.equal(own.length, 1, `${k}: the box's own cut-off text was dropped\n${JSON.stringify(clipped, null, 1)}`);
    assert.match(own[0].message, /^"Own text in the box/);
    assert.equal(clipped.filter((f) => f.where === `${box} > div` && f.message.includes(`cut off by ${box}`)).length, 1, `${k}: the child's FAIL`);
  }
  assert.equal(clipped.length, 2 * Object.keys(boxes).length, JSON.stringify(clipped, null, 1));
});

test('L-W: a right-to-left box with own text that fits, and a span pushed past the edge alone, add no FAIL', T, async () => {
  const base = tmp();
  const file = join(base, 'fits.html');
  writeFileSync(file, PAGE(
    // Own text that wraps and fits; only the child is cut, at the left.
    `<div class="rtlfits" dir="rtl" style="width:320px;overflow:hidden">This box has a long sentence of its own that wraps onto several lines, so it fits inside the box without any trouble<div style="white-space:nowrap">${'A child line that will not fit in this box, as it is far too long'}</div></div>` +
    // Text hidden wholly past the edge (image replacement), with nothing crossing the edge.
    '<div class="hidden" style="width:200px;overflow:hidden;white-space:nowrap;text-indent:100%"><span>Brand name</span><div style="text-indent:0">Fits</div></div>',
  ));
  const r = await quick(file);
  const clipped = r.findings.filter((f) => f.rule === 'text-clipped');
  assert.ok(!clipped.some((f) => f.where === 'main > div.rtlfits'), `a right-to-left box whose own text fits was blamed for its child\n${JSON.stringify(clipped, null, 1)}`);
  assert.equal(clipped.filter((f) => /^"A child line.*cut off by main > div\.rtlfits/.test(f.message)).length, 1, JSON.stringify(clipped, null, 1));
  assert.ok(!clipped.some((f) => f.where.startsWith('main > div.hidden')), JSON.stringify(clipped, null, 1));
});

// ---------------------------------------------------------------- L-Z: q21, q22

test('L-Z (q21): own text that fits, then a child, then own text that is cut: the box keeps its FAIL', T, async () => {
  const base = tmp();
  const file = join(base, 'q21.html');
  writeFileSync(file, PAGE(
    `<div class="q21" style="${BOX}">Fits<div>Child block text that is far too long to fit in this box</div>Own text after the child, far too long to fit in the box, going on and on</div>`,
  ));
  const r = await quick(file);
  const clipped = r.findings.filter((f) => f.rule === 'text-clipped');
  assert.equal(clipped.filter((f) => f.where === 'main > div.q21').length, 1, JSON.stringify(clipped, null, 1));
  assert.equal(clipped.filter((f) => f.message.includes('cut off by main > div.q21')).length, 1, JSON.stringify(clipped, null, 1));
  assert.equal(clipped.length, 2);
});

test('L-Z (q22): own text flush with the right edge of a box with a thick left border is not cut', T, async () => {
  const base = tmp();
  const file = join(base, 'q22.html');
  writeFileSync(file, PAGE(
    '<div class="q22" style="width:320px;overflow:hidden;border-left:40px solid #d4d4d8;text-align:right">' +
    'Right-aligned text of the box itself, long enough to wrap over a few lines, every one of them ending flush with the right edge' +
    '<div style="white-space:nowrap">A child line that is far too long to fit in this box at all</div></div>',
  ));
  const r = await quick(file);
  const clipped = r.findings.filter((f) => f.rule === 'text-clipped');
  assert.equal(clipped.length, 1, JSON.stringify(clipped, null, 1));
  assert.match(clipped[0].message, /^"A child line.*cut off by main > div\.q22/);
});

test('L-Z (q2): a typed https:// target with no port opens port 443 on that host, and only that', () => {
  const g = new Guard({ typed: ['https://localhost/settings'] });
  assert.equal(g.localOk('https://localhost/api'), true);
  assert.equal(g.localOk('https://localhost:443/api'), true);
  assert.equal(g.localOk('http://localhost/'), false);
  assert.equal(g.localOk('http://localhost:443/'), true, 'the same host and port, whatever the scheme');
  assert.equal(g.localOk('https://localhost:8443/'), false);
});

// ---------------------------------------------------------------- L-X: event streams that never answered

test('L-X (q8): an event stream to a port nothing listens on is still a failed fetch', T, async () => {
  const closed = await closedPort();
  const srv = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE(`<p>Live</p><script>new EventSource("http://127.0.0.1:${closed}/events")</script>`));
  });
  const r = await quick(`http://127.0.0.1:${srv.address().port}/`, { wait: 500, allowHosts: [`127.0.0.1:${closed}`] });
  const [f] = fetchFailed(r);
  assert.ok(f, JSON.stringify(r.findings));
  assert.match(f.message, new RegExp(`127\\.0\\.0\\.1:${closed}: connection refused`));
});

test('L-X (q9): an event stream that accepts and never answers is reported as timed out', T, async () => {
  const srv = await listen((req, res) => {
    if (req.url === '/events') return; // accepts, never sends headers
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE('<p>Live</p><script>new EventSource("/events")</script>'));
  });
  const r = await quick(`http://127.0.0.1:${srv.address().port}/`, { wait: 3000 });
  const [f] = fetchFailed(r);
  assert.ok(f, JSON.stringify(r.findings));
  assert.match(f.message, /timed out after 2s/);
  assert.deepEqual(loadFail(r), []);
});

test('L-X (q9): any other request that answers and then stalls is reported as timed out', T, async () => {
  const srv = await listen((req, res) => {
    if (req.url === '/data.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"rows":['); // and never ends
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE('<p id="s">Loading</p><script>fetch("/data.json").then((r) => r.text()).catch(() => {})</script>'));
  });
  const r = await quick(`http://127.0.0.1:${srv.address().port}/`, { wait: 2500, fetchTimeout: 1500 });
  const [f] = fetchFailed(r);
  assert.ok(f, JSON.stringify(r.findings));
  assert.match(f.message, /timed out after 1\.5s/);
});

// ---------------------------------------------------------------- L-Y: clearer refusals

test('L-Y: a refused state on a local host shows the port, even the scheme\'s default', T, async () => {
  const site = await listen((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE('<p>Hi</p>')); });
  const base = tmp();
  const states = join(base, 'states.json');
  writeFileSync(states, JSON.stringify({ states: { plain: 'http://localhost/', tls: 'https://localhost/x' } }));
  const r = await quick(`http://localhost:${site.address().port}/`, { anyStateUrl: true, states, cwd: base });
  const msg = (st) => (loadFail(r).find((f) => f.state === st) || {}).message || '';
  assert.match(msg('plain'), /^localhost:80 is at 127\.0\.0\.1, a loopback address\./, JSON.stringify(r.findings));
  assert.match(msg('tls'), /^localhost:443 is at 127\.0\.0\.1, a loopback address\./, JSON.stringify(r.findings));
  assert.ok(!loadFail(r).some((f) => f.state === 'default'));
});

test('L-Y: https:// to a plain-HTTP server says the server isn\'t speaking HTTPS', T, async () => {
  const srv = await listen((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE('<p>Hi</p>')); });
  const url = `https://127.0.0.1:${srv.address().port}/`;
  const r = await quick(url);
  const [f] = loadFail(r);
  assert.ok(f, JSON.stringify(r.findings));
  assert.equal(f.message, `could not load ${url}: TLS error: the server isn't speaking HTTPS (try http://); not checked`);
  const e = Object.assign(new Error('write EPROTO 80D8:error:0A00010B:SSL routines:tls_validate_record_header:wrong version number:../deps/openssl/ssl.c:78:\n'), { code: 'EPROTO' });
  assert.equal(describeFetchError(e), "TLS error: the server isn't speaking HTTPS (try http://)");
  assert.equal(describeFetchError(Object.assign(new Error('x'), { code: 'EPROTO' })), 'x', 'another EPROTO keeps its own words');
});
