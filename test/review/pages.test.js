// Review: false positives on well-built public-pattern pages, and false negatives on pages
// with real problems. Pages are in fixtures/good and fixtures/bad; each says what it copies.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, fails, good, bad, closeBrowser } from './helpers.js';

after(closeBrowser);
const T = { timeout: 120000 };
const fmt = (fs) => fs.map((f) => `${f.rule}@${f.width}: ${f.message} at ${f.where}`).join('\n');

// ---------------------------------------------------------------- no wrong FAILs on good pages

test('review: GOV.UK-style form (custom radios/checkboxes, skip link, date input) has no FAIL in either state', T, async () => {
  const r = await check(good('govuk-form.html'), { widths: [375, 1280] });
  assert.deepEqual(r.states, ['default', 'invalid']);
  assert.equal(fails(r).length, 0, fmt(fails(r)));
});

test('review: Tailwind UI-style users table has no FAIL', T, async () => {
  const r = await check(good('tailwind-table.html'), { widths: [375, 1280] });
  assert.equal(fails(r).length, 0, fmt(fails(r)));
});

test('review: Primer-style sign-in form has no FAIL', T, async () => {
  const r = await check(good('signin.html'), { widths: [375, 1280] });
  assert.equal(fails(r).length, 0, fmt(fails(r)));
});

test('review: settings page whose sr-only toggle shows focus on its sibling track has no focus FAIL', {
  ...T, todo: 'focusProbe only diffs the focused element and its parent; Tailwind "peer-focus" / sibling-pseudo focus rings are missed',
}, async () => {
  const r = await check(good('settings.html'), { widths: [1280] });
  assert.equal(fails(r).length, 0, fmt(fails(r)));
});

test('review: links inside a keyboard-focusable scroll region (tabindex=0) are not tap-target failures', {
  ...T, todo: 'a tabindex=0 scroll container is treated as a pointer target that contains every link in it',
}, async () => {
  const r = await check(good('dashboard.html'), { widths: [1280] });
  assert.equal(fails(r, 'tap-target').length, 0, fmt(fails(r)));
});

test('review: the same dashboard without tabindex on the scroll region has no FAIL (isolates the cause)', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-apptaste-dash-'));
  try {
    const f = join(dir, 'dash.html');
    writeFileSync(f, readFileSync(good('dashboard.html'), 'utf8').replace(' role="region" aria-labelledby="inv-h" tabindex="0"', ''));
    const r = await check(f, { widths: [375, 1280] });
    assert.equal(fails(r).length, 0, fmt(fails(r)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('review: invisible text (gradient-clipped heading, transparent skeleton text) is not a contrast FAIL', {
  ...T, todo: 'color: transparent is measured as 1.00:1',
}, async () => {
  const r = await check(good('transparent-text.html'));
  assert.equal(fails(r, 'contrast').length, 0, fmt(fails(r)));
});

// ---------------------------------------------------------------- true positives the checker gets right

test('review: a visually hidden <th> label that escapes its scroll box is caught (horizontal-scroll)', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-apptaste-tw-'));
  try {
    const f = join(dir, 'table.html');
    writeFileSync(f, readFileSync(good('tailwind-table.html'), 'utf8').replace('  th:last-child { position: relative; }\n', ''));
    const r = await check(f, { widths: [375] });
    assert.equal(fails(r, 'horizontal-scroll').length, 1, fmt(r.findings));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- false negatives

test('review: pale oklch() text (Tailwind v4 gray-400 on white, ~2.6:1) is a contrast FAIL', {
  ...T, todo: 'oklch/oklab colours are skipped; the run exits 0 with only a note',
}, async () => {
  const r = await check(bad('oklch-pale-text.html'));
  assert.ok(fails(r, 'contrast').length >= 1, fmt(r.findings));
});

test('review: a transparent outline is not a visible focus style; an opacity:0 input with no label change has none', {
  ...T, todo: 'any computed-style change counts, including outline-color: transparent and the UA ring on an invisible input',
}, async () => {
  const r = await check(bad('invisible-focus.html'));
  assert.ok(fails(r, 'focus').length >= 3, fmt(r.findings));
});

test('review: link text clipped by overflow:hidden on its table cell is a FAIL', {
  ...T, todo: 'text-clipped only checks elements with their own text; inline children of a clipping box are skipped',
}, async () => {
  const r = await check(bad('clipped-child.html'));
  assert.ok(fails(r, 'text-clipped').length >= 1, fmt(r.findings));
});

test('review: opacity on an ancestor above the card background lowers text contrast', {
  ...T, todo: 'bgLayers stops at the first opaque background, so opacity higher up is ignored',
}, async () => {
  const r = await check(bad('opacity-grandparent.html'));
  assert.ok(fails(r, 'contrast').length >= 1, fmt(r.findings));
});

test('review: text past the 4,000th element is still checked (a 1,200-row "many" state)', {
  ...T, timeout: 300000, todo: 'probe() slices the element list at 4,000 with no note in the report',
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-apptaste-many-'));
  try {
    let rows = '';
    for (let i = 0; i < 1200; i++) rows += `<tr><td>INV-${i}</td><td>Customer ${i % 7}</td><td>£${(i * 3.7).toFixed(2)}</td></tr>`;
    const f = join(dir, 'many.html');
    writeFileSync(f, `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>many</title><style>body{font:14px/20px system-ui;margin:24px;color:#18181b}td{padding:8px}</style></head><body><table><thead><tr><th scope="col">Invoice</th><th scope="col">Customer</th><th scope="col">Amount</th></tr></thead><tbody>${rows}</tbody></table><p style="color:#d4d4d8">Totals exclude refunds issued after the export.</p></body></html>`);
    const r = await check(f);
    assert.ok(fails(r, 'contrast').length >= 1, fmt(r.findings));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
