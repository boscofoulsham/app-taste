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
