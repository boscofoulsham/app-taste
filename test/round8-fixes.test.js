// Builder tests for the round-8 review: L-AA (an event stream that never answered is reported
// at default settings, once per width), L-AB (a carousel slide hidden past the edge isn't the
// box's own cut text), L-AC (trailing pre-wrap spaces and a positioned element the box doesn't
// clip are not cut text) and L-AD (mutants r7 and r16).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCheck } from '../checks/run.js';
import { launchBrowser } from '../checks/browser.js';
import { Guard } from '../checks/guard.js';

const T = { timeout: 240000 };
let browser;
const dirs = [];
const closers = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'app-taste-r8-')); dirs.push(d); return d; };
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

const PAGE = (body) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>p</title>
<style>body{font:16px/24px system-ui,sans-serif;margin:24px;color:#18181b;background:#fff}</style></head>
<body><main><h1>Status</h1>${body}</main></body></html>`;

const quick = (target, opts = {}) => runCheck(target, { browser, screenshots: false, stress: false, widths: [1280], ...opts });
const clippedOf = (r) => r.findings.filter((f) => f.rule === 'text-clipped');

async function page(body) {
  const file = join(tmp(), 'p.html');
  writeFileSync(file, PAGE(body));
  return quick(file);
}

// ---------------------------------------------------------------- L-AA: hung streams, default settings

test('L-AA: at the default --wait, a hung event stream (or one redirected to a hung server) is reported once per width; an answered one is not', T, async () => {
  const srv = await listen((req, res) => {
    if (req.url === '/hang') return; // accepts, never answers
    if (req.url === '/moved') { res.writeHead(302, { location: '/hang' }); res.end(); return; }
    if (req.url === '/live') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: hi\n\n'); // answers, never ends
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE('<p>Live</p><script>new EventSource("/hang"); new EventSource("/moved"); new EventSource("/live")</script>'));
  });
  const port = srv.address().port;
  const r = await quick(`http://127.0.0.1:${port}/`, { widths: [375, 1280] });
  const f = r.findings.filter((x) => x.rule === 'fetch-failed');
  assert.equal(f.length, 1, JSON.stringify(r.findings));
  assert.equal(f[0].message, `4 request(s) the page made could not be fetched. 127.0.0.1:${port}: timed out after 2s (x4). The screen may look different from in a browser.`);
});

test('L-AA: an event stream that has answered no longer holds up the run', T, async () => {
  const srv = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: hi\n\n'); // and never ends
  });
  const url = `http://127.0.0.1:${srv.address().port}/live`;
  const g = new Guard({ typed: [url] });
  const route = { fulfill: async () => {}, abort: async () => {} };
  const req = {
    resourceType: () => 'eventsource', isNavigationRequest: () => false, url: () => url, method: () => 'GET',
    allHeaders: async () => ({}), postDataBuffer: () => null, frame: () => null,
  };
  const forwarded = g.forward(route, req, null).then(() => 'stream cut');
  const first = await Promise.race([new Promise((ok) => setTimeout(ok, 50)).then(() => g.streamsSettled()).then(() => 'settled'), forwarded]);
  assert.equal(first, 'settled', 'the run waited for an answered stream to be cut');
  assert.equal(await forwarded, 'stream cut');
  await g.streamsSettled();
});

// ---------------------------------------------------------------- L-AB: carousel slides

test('L-AB: an inline-block slide hidden wholly past the edge is not the box\'s own cut text', T, async () => {
  const slides = '<span style="display:inline-block;width:320px">Slide one fits</span><span style="display:inline-block;width:320px">Slide two waits off to the right</span>';
  const cap = '<div>Caption block text that is far too long to fit in this box</div>';
  const r = await page(
    `<div class="c" style="width:320px;overflow:hidden;white-space:nowrap">${slides}${cap}</div>` +
    `<div class="f" style="width:320px;overflow:hidden;white-space:nowrap">Featured: ${slides}${cap}</div>` +
    // Most of the box's text is its own, wrapped so it fits: the box is judged on its own text.
    `<div class="w" style="width:320px;overflow:hidden">This week's picks from the team, chosen by hand, with a short note on each one, and wrapped over several lines so that all of it fits <span style="white-space:nowrap">${slides}</span><div style="white-space:nowrap">A caption block text far too long to fit in this box</div></div>`,
  );
  const c = clippedOf(r);
  assert.deepEqual(c.map((f) => f.where).sort(), ['main > div.c > div', 'main > div.f > div', 'main > div.w > div'], JSON.stringify(c, null, 1));
});

// ---------------------------------------------------------------- L-AC: hanging spaces, escaping popovers

test('L-AC: trailing pre-wrap spaces past the edge are not cut text', T, async () => {
  const r = await page('<div class="c" style="width:200px;overflow:hidden;white-space:pre-wrap;font-family:monospace">ab cd ef gh ij kl         <div>child line that wraps fine and goes on for a while more</div></div>');
  assert.deepEqual(clippedOf(r), []);
});

test('L-AC: a positioned element the box doesn\'t clip is not cut by it; one it does clip is', T, async () => {
  const tip = (side, text) => `<span style="position:absolute;${side};top:0;white-space:nowrap;background:#fff">${text}</span>`;
  const r = await page(
    // The tooltip's containing block is outside the card, so the card doesn't clip it.
    `<div style="position:relative;padding-left:100px"><div class="left" style="width:300px;overflow:hidden;border:1px solid #ccc"><p>Card body text that fits fine in the card</p>${tip('left:20px', 'Tooltip text that crosses the left edge of the card')}</div></div>` +
    `<div style="position:relative;width:600px"><div class="right" style="width:200px;overflow:hidden;border:1px solid #ccc"><p>Card body text that fits</p>${tip('left:150px', 'Tooltip text crossing the right edge of the card')}</div></div>` +
    // Control: the card itself is the containing block, so it does cut the text.
    `<div style="width:600px"><div class="held" style="position:relative;width:200px;height:120px;overflow:hidden;border:1px solid #ccc"><p>Card body text that fits</p>${tip('left:150px', 'Tooltip text crossing the right edge of the card')}</div></div>`,
  );
  const c = clippedOf(r);
  assert.deepEqual(c.map((f) => f.where), ['main > div:nth-of-type(3) > div.held'], JSON.stringify(c, null, 1));
  assert.match(c[0].message, /Tooltip text crossing/);
});

// ---------------------------------------------------------------- L-AD: r7, r16

test('L-AD (r7): text cut at a box\'s left edge gives its real width', T, async () => {
  const r = await page(
    '<div class="c" dir="rtl" style="width:320px;overflow:hidden;white-space:nowrap"><span>Own text in the box that is far too long to fit in it at all</span><div>Child block text that is also far too long to fit in this box</div></div>' +
    // Left-to-right: overflow to the left isn't in scrollWidth, so only the text's rect says how wide it is.
    '<div class="l" style="position:relative;width:320px;height:48px;overflow:hidden"><span style="position:absolute;left:-60px;top:0;white-space:nowrap">A label pushed out to the left</span></div>',
  );
  const px = (where) => {
    const f = clippedOf(r).find((x) => x.where === where);
    assert.ok(f, JSON.stringify(clippedOf(r), null, 1));
    return Number(f.message.match(/\((\d+)px of text in a 320px box/)[1]);
  };
  const rtl = px('main > div.c');
  assert.ok(rtl > 380 && rtl < 600, String(rtl));
  assert.equal(px('main > div.l'), 380);
});

test('L-AD (r16): a box clipped both ways keeps its own cut text when a child cut both ways comes first', T, async () => {
  const r = await page(
    '<div class="c" style="width:320px;height:36px;overflow:hidden;white-space:nowrap">' +
    // Two lines: the first crosses the right edge, the second the bottom edge. The negative
    // margin puts the box's own line back at the top, inside the box.
    '<div style="margin-bottom:-48px">Child block text that is also far too long to fit in this box<br>Second child line</div>' +
    '<span>Own text in the box that is far too long to fit in it at all</span></div>',
  );
  const c = clippedOf(r);
  assert.equal(c.filter((f) => f.where === 'main > div.c' && /is cut off \(/.test(f.message)).length, 1, JSON.stringify(c, null, 1));
  assert.equal(c.filter((f) => f.where === 'main > div.c > div' && /cut off by main > div\.c/.test(f.message)).length, 1, JSON.stringify(c, null, 1));
});

// ---------------------------------------------------------------- round 8b: L-AE, L-AF, L-AG

/** Fails the test instead of hanging when the run doesn't end. */
const within = (ms, p) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`still running after ${ms}ms`)), ms).unref())]);

test('L-AE: an event stream whose name lookup never answers is reported, and the run doesn\'t hang', T, async () => {
  const srv = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE(`<p>Live</p><script>new EventSource("http://slow.test:${req.socket.localPort}/events")</script>`));
  });
  const port = srv.address().port;
  const r = await within(60000, quick(`http://127.0.0.1:${port}/`, {
    widths: [375, 1280], allowHosts: [`slow.test:${port}`], resolve: () => new Promise(() => {}),
  }));
  const f = r.findings.filter((x) => x.rule === 'fetch-failed');
  assert.equal(f.length, 1, JSON.stringify(r.findings));
  assert.equal(f[0].message, `2 request(s) the page made could not be fetched. slow.test:${port}: timed out after 2s (x2). The screen may look different from in a browser.`);
});

test('L-AE: the wait for event streams has a hard upper bound', { timeout: 20000 }, async () => {
  const g = new Guard({});
  g.streams.add(new Promise(() => {})); // a stream that never settles, whatever the reason
  const t0 = Date.now();
  await g.streamsSettled(300);
  assert.ok(Date.now() - t0 < 5000);
  const t1 = Date.now();
  await g.streamsSettled();
  assert.ok(Date.now() - t1 < 10000, 'the default cap');
});

test('L-AG (s2): an event stream redirected to a server that never answers is reported on its own', T, async () => {
  const srv = await listen((req, res) => {
    if (req.url === '/hang') return;
    if (req.url === '/moved') { res.writeHead(302, { location: '/hang' }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE('<p>Live</p><script>new EventSource("/moved")</script>'));
  });
  const port = srv.address().port;
  const r = await quick(`http://127.0.0.1:${port}/`, { widths: [375, 1280] });
  const f = r.findings.filter((x) => x.rule === 'fetch-failed');
  assert.equal(f.length, 1, JSON.stringify(r.findings));
  assert.equal(f[0].message, `2 request(s) the page made could not be fetched. 127.0.0.1:${port}: timed out after 2s (x2). The screen may look different from in a browser.`);
});

test('L-AF, L-AG (s6, s7): positioned text is cut by the boxes that really clip it, and only those', T, async () => {
  const pop = (text = 'Popover text that runs past the right edge of the box') => `<span style="position:absolute;left:150px;top:0;white-space:nowrap;background:#fff">${text}</span>`;
  const card = (cls, style) => `<div class="${cls}" style="width:200px;height:120px;overflow:hidden;border:1px solid #ccc;${style}"><p>Card text that fits</p>${pop()}</div>`;
  const r = await page(
    // The section is the containing block and clips; the card between doesn't (the text escapes it).
    '<section class="outer" style="position:relative;width:300px;overflow:hidden"><div style="width:200px;overflow:hidden;border:1px solid #ccc"><p>Card text that fits</p>' + pop() + '</div></section>' +
    // Each of these makes the card the containing block, so the card cuts the popover.
    card('cl', 'contain:paint') +
    card('cv', 'content-visibility:auto') +
    card('bf', 'backdrop-filter:blur(1px)') +
    card('tf', 'transform:translateX(0)') +
    // A fixed toast inside a positioned card: its containing block is the viewport, not the card.
    '<div class="fx" style="position:absolute;left:0;top:0;width:200px;height:120px;overflow:hidden"><p>Card text that fits</p><span style="position:fixed;left:150px;top:10px;white-space:nowrap">A fixed toast that runs past the card</span></div>',
  );
  const where = clippedOf(r).map((f) => f.where).sort();
  assert.deepEqual(where, ['main > div.bf', 'main > div.cl', 'main > div.cv', 'main > div.tf', 'main > section.outer'], JSON.stringify(clippedOf(r), null, 1));
});

test('L-AG (s9): pre-wrap spaces hanging past the edge (at line breaks and at the end) aren\'t the box\'s own cut text', T, async () => {
  const r = await page(
    '<div class="c" style="width:200px;overflow:hidden;white-space:pre-wrap;font-family:monospace">ab cd ef gh ij kl mn op qr st uv wx yz ab cd ef gh         ' +
    '<div style="white-space:nowrap">a child line too long</div></div>',
  );
  const c = clippedOf(r);
  assert.deepEqual(c.map((f) => f.where), ['main > div.c > div'], JSON.stringify(c, null, 1));
});

test('L-AE: an event stream\'s 2s covers all of its redirect hops', T, async () => {
  const srv = await listen((req, res) => {
    if (req.url === '/b') return; // never answers
    setTimeout(() => { res.writeHead(302, { location: '/b' }); res.end(); }, 1900);
  });
  const url = `http://127.0.0.1:${srv.address().port}/a`;
  const notes = [];
  const g = new Guard({ allowHosts: [`127.0.0.1:${srv.address().port}`], blocked: notes });
  let ended = null;
  const route = { fulfill: async () => { ended = 'fulfilled'; }, abort: async (why) => { ended = why; } };
  const req = {
    resourceType: () => 'eventsource', isNavigationRequest: () => false, url: () => url, method: () => 'GET',
    allHeaders: async () => ({}), postDataBuffer: () => null, frame: () => null,
  };
  const t0 = Date.now();
  await g.forward(route, req, null);
  const took = Date.now() - t0;
  assert.equal(ended, 'failed');
  assert.equal(notes.length, 1);
  assert.equal(notes[0].error, 'timed out after 2s');
  assert.ok(took < 3300, `the stream took ${took}ms over two hops`);
});

test('L-AG: a line cut where the edge falls in a gap between words is still cut', T, async () => {
  const r = await page('<div class="c" style="width:200px;overflow:hidden;white-space:nowrap"><span style="word-spacing:400px">Alpha Beta</span></div>');
  assert.deepEqual(clippedOf(r).map((f) => f.where), ['main > div.c'], JSON.stringify(r.findings, null, 1));
});

test('L-AF: container-type doesn\'t make a card the containing block, so a popover laid over its edge isn\'t cut by it', T, async () => {
  // Chromium places this popover against the page, not the card, and paints it past the card's
  // edge (checked against a screenshot when this test was written).
  const file = join(tmp(), 'ct.html');
  writeFileSync(file, `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>p</title></head>
<body style="margin:0;font:16px/24px system-ui,sans-serif"><div class="ct" style="container-type:inline-size;width:200px;height:120px;overflow:hidden">
<p style="margin:0">Card text</p><span style="position:absolute;left:150px;top:10px;white-space:nowrap">Popover text that runs past the card</span></div></body></html>`);
  const r = await quick(file);
  assert.deepEqual(clippedOf(r), []);
});
