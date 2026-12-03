// Builder tests for the round-3 review lows (L-A, L-D, L-E, L-F, L-G). H-C and L-B are in
// network.test.js, M-D in skill-format.test.js.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCheck, UsageError } from '../checks/run.js';
import { launchBrowser } from '../checks/browser.js';

const T = { timeout: 180000 };
let browser;
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'app-taste-r3-')); dirs.push(d); return d; };
before(async () => { ({ browser } = await launchBrowser()); });
after(async () => {
  if (browser) await browser.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const CSS = 'body{font:16px/24px system-ui,sans-serif;margin:24px;color:#18181b;background:#fff}';
const html = (body, head = '') => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>t</title><style>${CSS}</style>${head}</head><body><main>${body}</main></body></html>`;
async function check(markup, opts = {}) {
  const f = join(tmp(), 'page.html');
  writeFileSync(f, markup);
  return runCheck(f, { browser, screenshots: false, stress: false, widths: [1280], ...opts });
}
const show = (r) => r.findings.map((f) => `${f.level} ${f.rule}: ${f.message} at ${f.where}`).join('\n') || '(none)';
const find = (r, rule, level) => r.findings.filter((f) => f.rule === rule && (!level || f.level === level));

// ---------------------------------------------------------------- L-A

test('L-A: --any-state-url opens a state\'s folder to that state only, not to the default page', T, async () => {
  const base = tmp();
  mkdirSync(join(base, 'repo'));
  mkdirSync(join(base, 'elsewhere'));
  writeFileSync(join(base, 'elsewhere', 'secret.txt'), 'CANARY-ANY-7070 lorem');
  writeFileSync(join(base, 'elsewhere', 'notes.html'), html('<h1>Notes</h1><p>Nothing here.</p>'));
  const fetcher = '<p id="x" style="color:#c8c8c8">x</p><script>fetch(' + JSON.stringify(pathToFileURL(join(base, 'elsewhere', 'secret.txt')).pathname) +
    ').then(r => r.text()).then(t => { x.textContent = t; }, () => {})</script>';
  const file = join(base, 'repo', 'page.html');
  writeFileSync(file, html('<h1>Invoices</h1>' + fetcher));
  const states = join(base, 'repo', 'page.states.json');
  writeFileSync(states, JSON.stringify({ states: { notes: pathToFileURL(join(base, 'elsewhere', 'notes.html')).href } }));
  const r = await runCheck(file, { browser, screenshots: false, stress: false, widths: [1280], anyStateUrl: true });
  assert.ok(!JSON.stringify(r).includes('CANARY'), show(r));
  assert.ok(r.states.includes('notes'));
  // The notes state itself loaded and was measured.
  assert.ok(!r.findings.some((f) => f.state === 'notes' && f.rule === 'load'), show(r));
  assert.ok(r.blockedRequests.some((b) => /elsewhere\/secret\.txt$/.test(b.url)), JSON.stringify(r.blockedRequests));
});

// ---------------------------------------------------------------- L-D

test('L-D: a placeholder dimmed with opacity is measured with that opacity', T, async () => {
  const field = (style) => html(`<h1>Search</h1><label for="q">Search</label> <input id="q" placeholder="Invoice number"><style>input::placeholder{${style}}</style>`);
  const dim = await check(field('color:#18181b;opacity:.2'));
  assert.ok(find(dim, 'contrast', 'fail').some((f) => /placeholder "Invoice number"/.test(f.message)), show(dim));
  const solid = await check(field('color:#52525b;opacity:1'));
  assert.ok(!find(solid, 'contrast', 'fail').some((f) => /placeholder/.test(f.message)), show(solid));
});

// ---------------------------------------------------------------- L-E

test('L-E: a states value with an encoded slash is a usage error, not a stack trace', T, async () => {
  const dir = tmp();
  const file = join(dir, 'page.html');
  writeFileSync(file, html('<h1>x</h1>'));
  writeFileSync(join(dir, 'page.states.json'), JSON.stringify({ states: { empty: '..%2fsecret.html' } }));
  await assert.rejects(() => runCheck(file, { browser, screenshots: false }), (e) => e instanceof UsageError && /state "empty" has a URL app-taste can't use/.test(e.message));
});

// ---------------------------------------------------------------- L-F

const MARQUEE = '<style>@keyframes slide{from{transform:translateX(0)}to{transform:translateX(-100%)}}.ticker{width:320px;overflow:hidden;white-space:nowrap}' +
  '.track{display:inline-block;animation:slide 12s linear infinite}</style>';

test('L-F: a marquee cut by its box on purpose is a warning, not a FAIL', T, async () => {
  const r = await check(html('<h1>News</h1><div class="ticker"><div class="track">Invoices are now sent on the first working day of each month, and receipts on the day you pay</div></div>', MARQUEE));
  assert.ok(!find(r, 'text-clipped', 'fail').length, show(r));
  assert.ok(find(r, 'text-clipped', 'warn').some((f) => /marquee/.test(f.message)), show(r));
});

test('L-F control: the same box without the animation is still a FAIL, and so is a spinner beside cut text', T, async () => {
  const still = await check(html('<h1>News</h1><div class="ticker"><div class="track" style="animation:none">Invoices are now sent on the first working day of each month, and receipts on the day you pay</div></div>', MARQUEE));
  assert.ok(find(still, 'text-clipped', 'fail').length, show(still));
  // An endless animation that doesn't move the text (a spin) doesn't excuse the cut.
  const spin = await check(html('<h1>News</h1><div class="ticker"><div class="track" style="animation:spin 1s linear infinite">Invoices are now sent on the first working day of each month, and receipts on the day you pay</div></div>',
    MARQUEE + '<style>@keyframes spin{to{opacity:.99}}</style>'));
  assert.ok(find(spin, 'text-clipped', 'fail').length, show(spin));
});

// ---------------------------------------------------------------- L-G

test('L-G: a label cut off inside an overflow:hidden button is reported as cut off, not as spilling', T, async () => {
  const r = await check(html('<h1>Reports</h1><button style="overflow:hidden;width:90px;white-space:nowrap;font:inherit"><span style="display:flex">Download the quarterly report</span></button>'));
  assert.ok(!find(r, 'text-spill').length, show(r));
  assert.ok(find(r, 'text-clipped', 'fail').some((f) => /cut off by/.test(f.message)), show(r));
  // A label that really does spill out (nothing clips it) is still text-spill.
  const spill = await check(html('<h1>Reports</h1><button style="width:90px;white-space:nowrap;font:inherit"><span style="display:flex">Download the quarterly report</span></button>'));
  assert.ok(find(spill, 'text-spill', 'fail').length, show(spill));
});
