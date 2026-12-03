// Review round 2 (Gate 2, 3 Dec 2026): re-checks the round-1 fixes with new variants, and
// reproduces new findings. Tests marked `todo` reproduce an open finding from
// /home/claude/builds/app-taste.review2.md and fail today; `todo` keeps `npm test` green.
// When a finding is fixed, its test should start passing; then drop the `todo`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, fails, root, browser, closeBrowser } from './helpers.js';
import { parseColor } from '../../checks/color.js';
import { decodePng } from '../../checks/png.js';

after(closeBrowser);
const T = { timeout: 180000 };
const r2 = (f) => join(root, 'test', 'review', 'fixtures', 'round2', f);
const fmt = (fs) => fs.map((f) => `${f.rule}@${f.width}: ${f.message} at ${f.where}`).join('\n') || '(none)';

/** Write a variant of a round-2 fixture into a temp folder and check it. */
async function checkVariant(name, edit, opts) {
  const dir = mkdtempSync(join(tmpdir(), 'rv2-apptaste-'));
  try {
    const f = join(dir, name);
    writeFileSync(f, edit(readFileSync(r2(name), 'utf8')));
    return await check(f, opts);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---------------------------------------------------------------- round-1 fixes, new variants (should pass)

test('round 2 (H1): parseColor of the computed value matches the pixel Chromium paints, for 31 CSS colour forms', T, async () => {
  const list = [
    'oklch(0.707 0.022 261.325)', 'oklch(70.7% 0.022 261.325)', 'oklch(0.627 0.265 303.9)', 'oklch(0.9 0.4 140)',
    'oklch(0.5 none 0)', 'lab(52 40 -60)', 'lch(52 80 300)', 'lab(98 -20 90)', 'color(display-p3 1 0 0)',
    'color(display-p3 0.2 0.6 0.3)', 'color(rec2020 0.3 0.7 0.2)', 'color(xyz 0.2 0.3 0.4)', 'color(xyz-d50 0.2 0.3 0.4)',
    'color(a98-rgb 0.2 0.8 0.4)', 'color(prophoto-rgb 0.4 0.6 0.2)', 'color(srgb-linear 0.2 0.5 0.1)',
    'color-mix(in oklab, oklch(0.6 0.2 30) 40%, white)', 'color-mix(in srgb, #3b82f6 30%, #fff)', 'color-mix(in hsl, red, blue)',
    'color-mix(in lch, #0f0, #00f)', 'oklch(from #3b82f6 calc(l - 0.2) c h)', 'rgb(from oklch(0.6 0.2 250) r g b)',
    'light-dark(oklch(0.4 0.1 200), black)', 'hwb(200 20% 30%)', 'hsl(210 40% 50%)', 'oklab(0.6 0.1 -0.1)', 'oklab(60% 25% -25%)',
    'color(display-p3 1.2 -0.1 0.5)', 'lab(50 200 -200)', 'oklch(1.2 0 0)', 'color-mix(in oklch, oklch(0.8 0.1 30), oklch(0.3 0.2 280))',
  ];
  const ctx = await (await browser()).newContext({ viewport: { width: 200, height: 100 }, deviceScaleFactor: 1 });
  try {
    const page = await ctx.newPage();
    await page.setContent('<html><body style="margin:0"><div id="d" style="width:40px;height:40px"></div></body></html>');
    const wrong = [];
    for (const c of list) {
      const computed = await page.evaluate((c) => {
        const d = document.getElementById('d');
        d.style.background = '';
        d.style.background = c;
        return getComputedStyle(d).backgroundColor;
      }, c);
      const px = decodePng(await page.screenshot({ clip: { x: 10, y: 10, width: 2, height: 2 } })).data;
      const p = parseColor(computed);
      const d = p ? Math.max(...[p.r, p.g, p.b].map((v, i) => Math.abs(Math.round(v) - px[i]))) : 999;
      if (d > 2) wrong.push(`${c} -> ${computed}: parsed ${p && [p.r, p.g, p.b].map(Math.round)}, painted ${[px[0], px[1], px[2]]}`);
    }
    assert.deepEqual(wrong, []);
  } finally { await ctx.close(); }
});

test('round 2 (H3): focus shown on a sibling track, a focus-within parent, a label ::before or as a background change is seen', T, async () => {
  const r = await check(r2('rings.html'));
  assert.equal(fails(r, 'focus').length, 0, fmt(fails(r)));
});

test('round 2 (H3 control): the same page with every focus style removed fails each Tab stop', T, async () => {
  const r = await checkVariant('rings.html', (h) => h.replace(/[^\n]*(focus-visible|focus-within|:focus)[^\n]*\n/g, ''));
  assert.equal(fails(r, 'focus').length, 4, fmt(r.findings));
});

test('round 2 (M1): a white outline on a white page is not a visible focus style', T, async () => {
  const r = await check(r2('invisible-focus-2.html'));
  assert.equal(fails(r, 'focus').length, 1, fmt(r.findings));
});

test('round 2 (H4): the skeleton exemption does not hide real low-contrast text inside an aria-busy region', T, async () => {
  const r = await check(r2('busy-text.html'));
  const c = fails(r, 'contrast');
  assert.equal(c.length, 1, fmt(r.findings));
  assert.match(c[0].message, /Loading invoices/);
});

// ---------------------------------------------------------------- open findings (todo until fixed)

test('round 2 (H-B, open): text in the middle of an entrance animation is not measured as if the fade were its colour', {
  ...T, todo: 'probe runs 150ms after load while CSS and Web Animations fades are still running',
}, async () => {
  const r = await check(r2('fade-in.html'), { widths: [375, 1280] });
  assert.equal(fails(r, 'contrast').length, 0, fmt(fails(r)));
});

test('round 2 (M-A, open): a name cut off by its cell, inside a flex/block wrapper, is a text-clipped FAIL', {
  ...T, todo: 'M2 fix only covers clipping boxes whose descendants are all inline',
}, async () => {
  const r = await check(r2('clip-flex-cell.html'));
  assert.ok(fails(r, 'text-clipped').length >= 2, fmt(r.findings));
});

test('round 2 (M-B, open): the Tab walk carries on past an iframe and checks the buttons after it', {
  ...T, todo: 'focusPrepare treats a second stop inside the same iframe as "wrapped" and stops the walk',
}, async () => {
  // Control: without the iframe the two buttons fail (they have no focus style).
  const control = await checkVariant('focus-iframe.html', (h) => h.replace(/<iframe[\s\S]*?<\/iframe>/, ''));
  assert.equal(fails(control, 'focus').length, 2, fmt(control.findings));
  const r = await check(r2('focus-iframe.html'));
  assert.equal(fails(r, 'focus').length, 2, fmt(r.findings));
});

test('round 2 (M-B, open): the Tab walk carries on past a shadow root with two stops', {
  ...T, todo: 'document.activeElement is the shadow host for both stops, so the walk thinks it wrapped',
}, async () => {
  const r = await check(r2('focus-shadow.html'));
  assert.equal(fails(r, 'focus').length, 1, fmt(r.findings));
  assert.match(fails(r, 'focus')[0].where, /Apply filters/);
});

test('round 2 (M-C, open): text on a dark canvas (color-scheme: dark, no background set) is not a contrast FAIL', {
  ...T, todo: 'paintStack always starts from a white canvas',
}, async () => {
  const r = await check(r2('dark-canvas.html'));
  assert.equal(fails(r, 'contrast').length, 0, fmt(fails(r)));
});

test('round 2 (L, open): a validation message shown on blur is not a focus indicator', {
  ...T, todo: 'any pixel change after blur() counts, including what blur handlers draw',
}, async () => {
  const r = await check(r2('focus-blur-message.html'));
  assert.equal(fails(r, 'focus').length, 1, fmt(r.findings));
});

test('round 2 (L, open): placeholder text and input type=submit labels are measured for contrast', {
  ...T, todo: 'only text nodes are measured; text drawn by form controls is not',
}, async () => {
  const r = await check(r2('control-text.html'));
  assert.ok(fails(r, 'contrast').length >= 2, fmt(r.findings));
});
