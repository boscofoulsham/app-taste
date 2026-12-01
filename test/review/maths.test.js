// Review: contrast maths against WCAG 2.2 and target spacing against SC 2.5.8 (no browser).
// Contrast: https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html
// Targets:  https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contrastRatio, parseColor, over, flatten, isLargeText, requiredRatio } from '../../checks/color.js';
import { checkContrast, checkTargets } from '../../checks/rules.js';

const c = (s) => parseColor(s);
const near = (a, b, eps = 0.01) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('review: contrast ratios match known WCAG values', () => {
  near(contrastRatio(c('#000'), c('#fff')), 21);
  near(contrastRatio(c('#fff'), c('#fff')), 1);
  near(contrastRatio(c('#767676'), c('#fff')), 4.54);   // the classic lightest AA grey on white
  near(contrastRatio(c('#777777'), c('#fff')), 4.48);   // one step lighter fails
  near(contrastRatio(c('#595959'), c('#fff')), 7.0);    // the classic lightest AAA grey on white
  // Order of arguments does not matter.
  near(contrastRatio(c('#fff'), c('#595959')), contrastRatio(c('#595959'), c('#fff')), 1e-9);
});

test('review: alpha compositing (source-over) is right', () => {
  const half = over(c('rgba(0, 0, 0, 0.5)'), c('#fff'));
  near(half.r, 127.5, 1e-9);
  const stacked = flatten([c('rgba(255, 0, 0, 0.5)'), c('rgba(0, 0, 255, 0.5)')]); // red over blue over white
  near(stacked.r, 191.25, 1e-9); near(stacked.g, 63.75, 1e-9); near(stacked.b, 127.5, 1e-9);
  assert.deepEqual(c('rgb(10 20 30 / 50%)'), { r: 10, g: 20, b: 30, a: 0.5 });
});

test('review: large-text thresholds are 18pt (24px) or 14pt bold (18.67px)', () => {
  assert.equal(isLargeText(24, '400'), true);
  assert.equal(isLargeText(23.9, '400'), false);
  assert.equal(isLargeText(18.67, '700'), true);
  assert.equal(isLargeText(18.67, '600'), false);
  assert.equal(isLargeText(18, '700'), false);
  assert.equal(requiredRatio(16, '400'), 4.5);
});

const text = (color, bg = ['rgb(255, 255, 255)'], extra = {}) => ({
  sel: 'p', text: 'x', color, bgLayers: bg, bgImage: null, opacity: 1, fontSize: 14, fontWeight: '400', ...extra,
});

test('review: 4.54:1 grey passes and 4.48:1 grey fails at body size', () => {
  assert.equal(checkContrast([text('rgb(118, 118, 118)')]).findings.length, 0);
  assert.equal(checkContrast([text('rgb(119, 119, 119)')]).findings.length, 1);
});

test('review: WCAG says ratios are not rounded, so 4.4957:1 must fail', {
  todo: 'checkContrast rounds to 2dp before comparing; WCAG 1.4.3 Understanding: "4.499:1 would not meet the 4.5:1 threshold"',
}, () => {
  // #647b7d on white = 4.4956:1
  assert.equal(checkContrast([text('rgb(100, 123, 125)')]).findings.length, 1);
});

test('review: text that is not visible (color: transparent) is exempt, not a 1:1 failure', {
  todo: 'transparent text (skeletons, background-clip:text headings) is reported as 1.00:1 FAIL',
}, () => {
  assert.equal(checkContrast([text('rgba(0, 0, 0, 0)', ['rgb(228, 228, 231)'])]).findings.length, 0);
});

test('review: oklch() colours (Tailwind v4, shadcn/ui) are measured, not skipped', {
  todo: 'parseColor returns null for oklch/oklab/lab/lch, so contrast is skipped on Tailwind v4 pages',
}, () => {
  // Tailwind v4 gray-400 on white is about 2.6:1.
  const r = checkContrast([text('oklch(0.707 0.022 261.325)', ['oklch(1 0 0)'])]);
  assert.equal(r.skipped, 0);
  assert.equal(r.findings.length, 1);
});

// ---- SC 2.5.8 ----
const T = (x, y, w, h, extra = {}) => ({ sel: `t${x},${y}`, tag: 'button', x, y, w, h, inline: false, disabled: false, ...extra });

test('review: 2.5.8 spacing exception: 20x20 targets 24px apart (centre to centre) pass', () => {
  assert.equal(checkTargets([T(0, 0, 20, 20), T(24, 0, 20, 20)], 1280).length, 0);
});

test('review: 2.5.8: 20x20 targets 22px apart fail', () => {
  assert.equal(checkTargets([T(0, 0, 20, 20), T(22, 0, 20, 20)], 1280).filter((f) => f.rule === 'tap-target').length, 2);
});

test('review: 2.5.8: an undersized target whose 24px circle touches a large target fails', () => {
  // 16x16 icon at x=0..16, centre (8,8). A button whose left edge is at x=20 is 12px from the
  // centre: the 24px circle only touches it, so the spacing exception holds.
  assert.equal(checkTargets([T(0, 0, 16, 16), T(20, -12, 100, 40)], 1280).length, 0);
  // Button 8px from the icon's centre: the circle (radius 12) intersects it. Kills the "T / 2" mutant.
  assert.equal(checkTargets([T(0, 0, 16, 16), T(16, -12, 100, 40)], 1280).filter((f) => f.rule === 'tap-target').length, 1);
});

test('review: 2.5.8 inline exception: links in a sentence are not checked', () => {
  assert.equal(checkTargets([T(0, 0, 30, 17, { inline: true, tag: 'a' }), T(32, 0, 30, 17, { inline: true, tag: 'a' })], 1280).length, 0);
});

test('review: disabled controls are not targets', () => {
  assert.equal(checkTargets([T(0, 0, 10, 10, { disabled: true }), T(12, 0, 10, 10)], 1280).length, 0);
});
