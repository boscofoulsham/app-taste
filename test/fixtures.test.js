// Runs the real checker (real Chromium) on fixture pages with known problems
// and on fixed versions of the same pages.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck } from '../checks/run.js';
import { launchBrowser } from '../checks/browser.js';
import { counts } from '../checks/report.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
let browser;

before(async () => {
  ({ browser } = await launchBrowser());
});
after(async () => {
  if (browser) await browser.close();
});

const check = (file, extra = {}) => runCheck(join(dir, file), { browser, screenshots: false, ...extra });
const rules = (r, level) => new Set(r.findings.filter((f) => !level || f.level === level).map((f) => f.rule));

const pairs = [
  ['contrast', 'contrast', 'fail'],
  ['targets', 'tap-target', 'fail'],
  ['overflow', 'text-clipped', 'fail'],
  ['overflow', 'text-spill', 'fail'],
  ['squeezed', 'squeezed-text', 'warn'],
  ['hscroll', 'horizontal-scroll', 'fail'],
  ['spacing', 'spacing-scale', 'warn'],
  ['type', 'font-sizes', 'warn'],
  ['type', 'font-families', 'warn'],
  ['palette', 'accent-count', 'warn'],
  ['focus', 'focus', 'fail'],
  ['a11y', 'label', 'fail'],
  ['a11y', 'name', 'fail'],
  ['a11y', 'alt', 'fail'],
  ['tells', 'gradient', 'warn'],
  ['tells', 'emoji-icon', 'warn'],
  ['tells', 'shadow', 'warn'],
  ['tells', 'centred', 'warn'],
  ['tells', 'identical-cards', 'warn'],
  ['tells', 'placeholder-data', 'warn'],
];

const cache = new Map();
const cached = (file) => {
  if (!cache.has(file)) cache.set(file, check(file));
  return cache.get(file);
};

for (const [name, rule, level] of pairs) {
  test(`${name}-bad.html triggers ${rule} (${level})`, async () => {
    const r = await cached(`${name}-bad.html`);
    assert.ok(rules(r, level).has(rule), `expected ${rule}; got ${[...rules(r)].join(', ')}`);
  });
  test(`${name}-good.html does not trigger ${rule}`, async () => {
    const r = await cached(`${name}-good.html`);
    assert.ok(!rules(r).has(rule), `unexpected ${rule}: ${JSON.stringify(r.findings.filter((f) => f.rule === rule)[0])}`);
  });
}

test('every *-good.html has zero FAIL findings', async () => {
  for (const name of new Set(pairs.map((p) => p[0]))) {
    const r = await cached(`${name}-good.html`);
    assert.equal(counts(r.findings).fail, 0, `${name}-good.html: ${JSON.stringify(r.findings.filter((f) => f.level === 'fail'))}`);
  }
});

test('contrast finding names the colours and the ratio', async () => {
  const r = await cached('contrast-bad.html');
  const f = r.findings.find((x) => x.rule === 'contrast');
  assert.match(f.message, /#a1a1aa on #ffffff = 2\.56:1, needs 4\.5:1/);
});

test('focus check catches a link with outline: none (Chrome only shifts outline-offset)', async () => {
  const r = await cached('focus-bad.html');
  const where = r.findings.filter((f) => f.rule === 'focus').map((f) => f.where);
  assert.ok(where.some((w) => w.startsWith('a ')), where.join(', '));
  assert.ok(where.some((w) => w.startsWith('button')), where.join(', '));
});

test('sideways scroll only at the widths where it happens', async () => {
  const r = await cached('hscroll-bad.html');
  const widths = new Set(r.findings.filter((f) => f.rule === 'horizontal-scroll').map((f) => f.width));
  assert.ok(widths.has(375));
  assert.ok(!widths.has(1280));
});

test('states file next to the page is picked up and every state is loaded', async () => {
  const r = await check('table.html');
  assert.deepEqual(r.states, ['default', 'empty', 'loading', 'error', 'one', 'many']);
  assert.equal(r.findings.filter((f) => f.rule === 'states').length, 0);
  assert.equal(counts(r.findings).fail, 0);
});

test('missing required states fail', async () => {
  const r = await check('table.html', { states: join(dir, 'states-variants', 'missing.json') });
  const missing = r.findings.filter((f) => f.rule === 'states' && f.level === 'fail').map((f) => f.message);
  assert.equal(missing.length, 3);
  assert.ok(missing.some((m) => m.includes('"error"')));
});

test('a state URL that changes nothing fails', async () => {
  const r = await check('table.html', { states: join(dir, 'states-variants', 'broken.json') });
  assert.ok(r.findings.some((f) => f.rule === 'states' && /same content/.test(f.message)));
});

test('without a states file, a page with a table gets one states warning', async () => {
  const r = await cached('hscroll-good.html');
  const s = r.findings.filter((f) => f.rule === 'states');
  assert.equal(s.length, 1);
  assert.equal(s[0].level, 'warn');
  assert.match(s[0].message, /empty, loading, error, one, many/);
});

test('long-text stress finds layouts that only break with longer content', async () => {
  // A fixed-width nowrap label is fine with short text and spills when it gets longer.
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const d = mkdtempSync(join(tmpdir(), 'app-taste-stress-'));
  const file = join(d, 'stress.html');
  writeFileSync(file, '<!doctype html><html lang="en"><body style="margin:0;padding:16px;font:14px/20px Arial"><div style="display:flex;gap:8px"><span style="white-space:nowrap">Plan</span><button style="white-space:nowrap;width:100px;height:32px">Upgrade</button></div></body></html>');
  const r = await runCheck(file, { browser, screenshots: false });
  assert.equal(counts(r.findings).fail, 0);
  assert.ok(r.findings.some((f) => f.rule === 'long-text'), JSON.stringify(r.findings));
});

const examples = join(dir, '..', '..', 'examples');
for (const ex of ['billing-settings', 'admin-table', 'onboarding-step']) {
  test(`example ${ex}: after.html passes with every state, before.html fails`, async () => {
    const good = await runCheck(join(examples, ex, 'after.html'), { browser, screenshots: false });
    assert.ok(good.states.length > 1, 'after.states.json should be picked up');
    assert.deepEqual(counts(good.findings), { fail: 0, warn: 0 }, JSON.stringify(good.findings.slice(0, 3)));
    const bad = await runCheck(join(examples, ex, 'before.html'), { browser, screenshots: false });
    assert.ok(counts(bad.findings).fail > 0);
    assert.ok(counts(bad.findings).warn > 0);
  });
}
