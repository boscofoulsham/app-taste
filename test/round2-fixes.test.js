// Builder tests for the round-2 review fixes (H-B, M-A, M-B, M-C and the lows), beyond the
// reviewer's own cases in test/review/round2*.test.js: controls that must NOT fail, and
// variants the reviewer didn't try.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCheck } from '../checks/run.js';
import { launchBrowser } from '../checks/browser.js';
import { prepareOutDir, lockOutDir, lockPath } from '../checks/outdir.js';
import { spawnSync } from 'node:child_process';
import { formatReport } from '../checks/report.js';

const T = { timeout: 180000 };
let browser;
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'app-taste-r2-')); dirs.push(d); return d; };
before(async () => { ({ browser } = await launchBrowser()); });
after(async () => {
  if (browser) await browser.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const CSS = 'body{font:14px/20px system-ui,sans-serif;margin:24px;color:#18181b;background:#fff}';
const html = (body, head = '') => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>t</title><style>${CSS}</style>${head}</head><body><main>${body}</main></body></html>`;
async function check(markup, opts = {}) {
  const f = join(tmp(), 'page.html');
  writeFileSync(f, markup);
  return runCheck(f, { browser, screenshots: false, stress: false, widths: [1280], ...opts });
}
const fails = (r, rule) => r.findings.filter((f) => f.level === 'fail' && (!rule || f.rule === rule));
const show = (r) => r.findings.map((f) => `${f.level} ${f.rule}: ${f.message} at ${f.where}`).join('\n') || '(none)';

// ---------------------------------------------------------------- H-B animations

test('H-B: a fade driven by requestAnimationFrame is waited for, not measured mid-way', T, async () => {
  const r = await check(html('<h1 id="h">Invoices</h1><p id="p">Paid invoices from the last 30 days.</p>',
    '<script>addEventListener("load", () => { const t0 = performance.now(); const els = [h, p];' +
    ' (function f(now) { const k = Math.min(1, (now - t0) / 700); for (const e of els) e.style.opacity = k; if (k < 1) requestAnimationFrame(f); })(t0); });</script>'));
  assert.equal(fails(r, 'contrast').length, 0, show(r));
});

test('H-B: an endless pulse is stopped at the element\'s own style, and the report says so', T, async () => {
  const r = await check(html('<p class="pulse">Loading invoices</p>',
    '<style>@keyframes pulse{50%{opacity:.2}}.pulse{animation:pulse 1s infinite}</style>'));
  assert.equal(fails(r, 'contrast').length, 0, show(r));
  assert.equal(r.animations.stopped, 1);
  assert.match(formatReport(r), /1 endless animation\(s\)/);
});

test('H-B: a colour transition still running at load is measured at its end colour', T, async () => {
  // Starts pale (#e4e4e7, 1.3:1) and transitions to #18181b over 2s; the end state is fine.
  const r = await check(html('<p id="t" style="color:#e4e4e7;transition:color 2s">Your plan renews on 1 January.</p>',
    '<script>addEventListener("load", () => requestAnimationFrame(() => { t.style.color = "#18181b"; }));</script>'));
  assert.equal(fails(r, 'contrast').length, 0, show(r));
});

// ---------------------------------------------------------------- M-A clipped text

test('M-A: the next slide of a carousel, hidden entirely past the edge, is not "cut off"', T, async () => {
  const slide = (t) => `<div style="flex:0 0 300px;padding:8px"><h2>${t}</h2><p>One short line.</p></div>`;
  const r = await check(html(`<div style="width:300px;overflow:hidden"><div style="display:flex">${slide('Teams')}${slide('Billing')}${slide('Reports')}</div></div>`));
  assert.equal(fails(r, 'text-clipped').length, 0, show(r));
});

test('M-A: an ellipsis on the cell with an inline link inside is a truncation WARN, not a FAIL', T, async () => {
  const r = await check(html('<table style="table-layout:fixed;width:200px"><tbody><tr><td style="overflow:hidden;white-space:nowrap;text-overflow:ellipsis"><a href="/c/1">Oluwaseun Adebayo-Fairweather Holdings</a></td></tr></tbody></table>'));
  assert.equal(fails(r, 'text-clipped').length, 0, show(r));
  assert.ok(r.findings.some((f) => f.rule === 'truncated-no-title'), show(r));
});

test('M-A: an ellipsis on the cell does nothing for text in a flex wrapper, so that is still a FAIL', T, async () => {
  const r = await check(html('<table style="table-layout:fixed;width:200px"><tbody><tr><td style="overflow:hidden;white-space:nowrap;text-overflow:ellipsis"><div style="display:flex;gap:4px"><a href="/c/1">Oluwaseun Adebayo-Fairweather Holdings</a></div></td></tr></tbody></table>'));
  assert.equal(fails(r, 'text-clipped').length, 1, show(r));
});

test('M-A: text cut at the bottom of a fixed-height card, inside a block child, is a FAIL; line-clamp is not', T, async () => {
  const card = (extra) => `<div style="height:44px;width:220px;overflow:hidden;${extra}"><div><p style="margin:0">Payment failed for invoice 2041 because the card on file expired last month.</p></div></div>`;
  const a = await check(html(card('')));
  assert.equal(fails(a, 'text-clipped').length, 1, show(a));
  const b = await check(html('<div style="width:220px;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2"><span>Payment failed for invoice 2041 because the card on file expired last month and needs updating.</span></div>'));
  assert.equal(fails(b, 'text-clipped').length, 0, show(b));
});

// ---------------------------------------------------------------- M-B Tab walk

test('M-B: a frame from another origin is reported as not checked, and the walk carries on after it', T, async () => {
  const frame = 'data:text/html,' + encodeURIComponent('<input aria-label="Card number"><input aria-label="CVC">');
  const r = await check(html(`<iframe title="Card details" src="${frame}" style="height:44px;width:320px;border:0"></iframe>
    <p><button type="button" style="outline:none;border:1px solid #71717a;background:#fff;padding:8px 12px">Save card</button></p>`));
  assert.equal(fails(r, 'focus').length, 1, show(r));
  assert.match(fails(r, 'focus')[0].where, /Save card/);
  const cov = r.findings.find((f) => f.rule === 'coverage' && /Card details/.test(f.message));
  assert.ok(cov, show(r));
  assert.equal(r.coverage.focus.frames[0].presses, 2);
  assert.notEqual(r.coverage.focus.ended, 'error');
});

test('M-B: a closed shadow root with two stops is reported, not taken for the walk wrapping round', T, async () => {
  const r = await check(html('<date-range></date-range> <button type="button" style="outline:none;border:1px solid #71717a;background:#fff">Apply</button>',
    '<script>customElements.define("date-range", class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: "closed" }).innerHTML = "<button>From</button> <button>To</button>"; } });</script>'));
  assert.equal(fails(r, 'focus').length, 1, show(r));
  assert.match(fails(r, 'focus')[0].where, /Apply/);
  assert.ok(r.findings.some((f) => f.rule === 'coverage' && /closed shadow root/.test(f.message)), show(r));
});

test('M-B: the walk reports how many stops it checked and why it ended', T, async () => {
  const many = Array.from({ length: 45 }, (_, i) => `<a href="/r/${i}">Row ${i + 10}</a>`).join(' ');
  const r = await check(html(`<p>${many}</p>`));
  assert.equal(r.coverage.focus.stops, 40);
  assert.equal(r.coverage.focus.ended, 'limit');
  assert.match(formatReport(r), /checked the first 40 stops/);
  const strict = await check(html(`<p>${many}</p>`), { strict: true });
  assert.ok(fails(strict, 'coverage').some((f) => /limit of 40/.test(f.message)), show(strict));
  const small = await check(html('<p><a href="/a">Invoices</a> <a href="/b">Customers</a></p>'));
  assert.equal(small.coverage.focus.stops, 2);
  assert.match(small.coverage.focus.ended, /left the page|wrapped/);
});

test('M-B: nested shadow roots are walked, and a bad focus style inside one is found', T, async () => {
  const r = await check(html('<div id="outer"></div><button type="button">Apply</button>',
    '<script>addEventListener("DOMContentLoaded", () => { const o = outer.attachShadow({ mode: "open" }); o.innerHTML = "<div id=in></div><button>Reset</button>";' +
    ' o.getElementById("in").attachShadow({ mode: "open" }).innerHTML = "<button style=\\"outline:none;border:1px solid #71717a;background:#fff\\">From</button>"; });</script>'));
  assert.equal(fails(r, 'focus').length, 1, show(r));
  assert.match(fails(r, 'focus')[0].where, /From/);
  assert.equal(r.coverage.focus.stops, 3);
});

// ---------------------------------------------------------------- M-C dark canvas

test('M-C: <meta name="color-scheme" content="dark"> with no background is measured on the dark canvas', T, async () => {
  const r = await check('<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="dark"><title>t</title></head><body><main><h1>Settings</h1><p>Your workspace is on the Team plan.</p></main></body></html>');
  assert.equal(fails(r, 'contrast').length, 0, show(r));
});

test('M-C: pale text on a dark canvas still fails, and a page that sets its own background ignores the canvas', T, async () => {
  const a = await check('<!DOCTYPE html><html lang="en" style="color-scheme:dark"><head><title>t</title></head><body><main><p style="color:#3f3f46">Dim text on the dark canvas.</p></main></body></html>');
  assert.equal(fails(a, 'contrast').length, 1, show(a));
  const b = await check('<!DOCTYPE html><html lang="en" style="color-scheme:dark;background:#fff"><head><title>t</title></head><body><main><p style="color:#18181b">Dark text on white.</p></main></body></html>');
  assert.equal(fails(b, 'contrast').length, 0, show(b));
});

// ---------------------------------------------------------------- lows

test('L2: placeholders, typed values and input buttons are measured; the browser default placeholder passes', T, async () => {
  const r = await check(html('<form><label for="a">Name</label> <input id="a" placeholder="Jane Smith"> <label for="b">Team</label> <input id="b" value="Finance" style="color:#d4d4d8"> <input type="submit" value="Save" disabled style="color:#d4d4d8"></form>'));
  const c = fails(r, 'contrast');
  assert.equal(c.length, 1, show(r)); // the typed value; the default placeholder is #757575 (4.6:1) and the button is disabled
  assert.match(c[0].message, /"Finance"/);
});

test('L4: a plan card\'s feature list with a tick icon on each line is not a data list', T, async () => {
  const tick = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16"><path d="M3 8l3 3 7-7" stroke="currentColor" fill="none"/></svg>';
  const li = (t) => `<li style="display:flex;gap:8px">${tick}<span>${t}</span></li>`;
  const r = await check(html(`<section><h2>Team plan</h2><ul>${li('Unlimited projects')}${li('SSO and audit log')}${li('Priority support')}</ul></section>`));
  assert.ok(!r.findings.some((f) => f.rule === 'states'), show(r));
  // A list of people with avatars and names is still data.
  const avatar = '<img alt="" width="32" height="32" src="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2732%27 height=%2732%27/%3E">';
  const people = await check(html(`<ul>${['Ana Silva', 'Ben Okafor', 'Chen Wei'].map((n) => `<li>${avatar}${n}</li>`).join('')}</ul>`));
  assert.ok(people.findings.some((f) => f.rule === 'states'), show(people));
});

test('L5: a file app-taste wrote and the user then changed is never deleted by the next run', () => {
  const d = join(tmp(), 'out');
  const out = prepareOutDir(d, { planned: [] });
  out.write('default-375.png', 'ours');
  writeFileSync(join(d, 'default-375.png'), 'the user replaced this');
  prepareOutDir(d, { planned: [] });
  assert.ok(existsSync(join(d, 'default-375.png')));
  assert.equal(readFileSync(join(d, 'default-375.png'), 'utf8'), 'the user replaced this');
});

test('L3: the output-folder lock is taken over from a process that died, and released after use', async () => {
  const d = join(tmp(), 'out');
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout.toString();
  const release = await lockOutDir(d);
  writeFileSync(lockPath(d), JSON.stringify({ pid: Number(dead), dir: d }));
  let waited = false;
  const r2 = await lockOutDir(d, { onWait: () => { waited = true; } });
  assert.equal(waited, false);
  assert.equal(JSON.parse(readFileSync(lockPath(d), 'utf8')).pid, process.pid);
  release(); // the first holder lost the lock: releasing it must not remove the new holder's lock
  assert.ok(existsSync(lockPath(d)));
  r2();
  assert.ok(!existsSync(lockPath(d)));
});
