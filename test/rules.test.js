import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkContrast, checkTargets, checkOverflow, checkHorizontal, onScale, checkSpacing,
  checkType, checkPalette, checkTells, checkA11y, checkFocus, checkStates, requiredStates, newFindings,
} from '../checks/rules.js';

const text = (over = {}) => ({
  sel: 'p', tag: 'p', text: 'Hello', chars: 5, color: 'rgb(24, 24, 27)', bgLayers: ['rgb(255, 255, 255)'],
  bgImage: null, opacity: 1, fontSize: 14, fontWeight: '400', fontFamily: 'Arial', textAlign: 'left',
  display: 'block', disabled: false, hasTitle: false, textShare: 1,
  overflow: { sw: 100, cw: 100, sh: 20, ch: 20, ox: 'visible', oy: 'visible', textOverflow: 'clip', lineClamp: 'none' },
  ...over,
});

test('contrast: fails pale grey, passes dark, respects large text and disabled', () => {
  assert.equal(checkContrast([text({ color: 'rgb(161, 161, 170)' })]).findings.length, 1);
  assert.equal(checkContrast([text()]).findings.length, 0);
  // 3.5:1 is fine for 24px text but not for 14px
  const grey = 'rgb(136, 136, 136)';
  assert.equal(checkContrast([text({ color: grey, fontSize: 24 })]).findings.length, 0);
  assert.equal(checkContrast([text({ color: grey, fontSize: 14 })]).findings.length, 1);
  assert.equal(checkContrast([text({ color: grey, disabled: true })]).findings.length, 0);
});

test('contrast: translucent text and ancestor opacity lower the ratio', () => {
  assert.equal(checkContrast([text({ color: 'rgba(0, 0, 0, 0.4)' })]).findings.length, 1);
  assert.equal(checkContrast([text({ opacity: 0.4 })]).findings.length, 1);
});

test('contrast: measures against every gradient stop and skips photos', () => {
  const onGradient = text({ color: 'rgb(255, 255, 255)', bgImage: 'linear-gradient(rgb(37, 99, 235), rgb(191, 219, 254))', bgLayers: ['rgba(0, 0, 0, 0)'] });
  assert.equal(checkContrast([onGradient]).findings.length, 1);
  // A translucent white card over a pastel gradient: the card layer must be composited on top.
  const onCard = text({ color: 'rgb(196, 181, 253)', bgLayers: ['rgba(255, 255, 255, 0.7)'], bgImage: 'radial-gradient(rgb(196, 181, 253), rgba(0, 0, 0, 0) 40%)', bgImageBase: 'rgb(250, 245, 255)' });
  const m = checkContrast([onCard]).findings[0].message;
  assert.doesNotMatch(m, /#c4b5fd on #c4b5fd/);
  assert.match(m, /on #e[0-9a-f]{5}/);
  const onPhoto = text({ bgImage: 'url("hero.jpg")' });
  const r = checkContrast([onPhoto]);
  assert.equal(r.findings.length, 0);
  assert.equal(r.skipped, 1);
});

test('targets: undersized and crowded fails, undersized with room passes (WCAG 2.5.8 spacing)', () => {
  const t = (x, y, w = 16, h = 16, extra = {}) => ({ sel: `b${x}`, tag: 'button', x, y, w, h, inline: false, disabled: false, ...extra });
  assert.equal(checkTargets([t(0, 0), t(18, 0)], 1280).filter((f) => f.level === 'fail').length, 2);
  assert.equal(checkTargets([t(0, 0), t(40, 0)], 1280).length, 0);
  assert.equal(checkTargets([t(0, 0, 32, 32), t(34, 0, 32, 32)], 1280).length, 0);
  // inline links inside a sentence are exempt
  assert.equal(checkTargets([t(0, 0, 30, 14, { inline: true }), t(32, 0, 30, 14, { inline: true })], 1280).length, 0);
});

test('targets: phone width warns about controls under 44px', () => {
  const b = { sel: 'button', tag: 'button', x: 0, y: 0, w: 80, h: 36, inline: false, disabled: false };
  assert.equal(checkTargets([b], 375)[0].rule, 'touch-size');
  assert.equal(checkTargets([b], 1280).length, 0);
  assert.equal(checkTargets([{ ...b, h: 44 }], 375).length, 0);
});

test('overflow: clipped, spilling, ellipsis without title', () => {
  const wide = { sw: 200, cw: 120, sh: 20, ch: 20, oy: 'visible', lineClamp: 'none' };
  assert.equal(checkOverflow([text({ overflow: { ...wide, ox: 'hidden', textOverflow: 'clip' } })])[0].rule, 'text-clipped');
  assert.equal(checkOverflow([text({ overflow: { ...wide, ox: 'visible', textOverflow: 'clip' } })])[0].rule, 'text-spill');
  assert.equal(checkOverflow([text({ overflow: { ...wide, ox: 'hidden', textOverflow: 'ellipsis' } })])[0].rule, 'truncated-no-title');
  assert.equal(checkOverflow([text({ hasTitle: true, overflow: { ...wide, ox: 'hidden', textOverflow: 'ellipsis' } })]).length, 0);
  const tall = { sw: 100, cw: 100, sh: 60, ch: 20, ox: 'visible', oy: 'hidden', textOverflow: 'clip', lineClamp: 'none' };
  assert.equal(checkOverflow([text({ overflow: tall })])[0].rule, 'text-clipped');
  assert.equal(checkOverflow([text({ overflow: { ...tall, lineClamp: '2' } })]).length, 0);
  // inline elements and text that is mostly a child's are not judged
  assert.equal(checkOverflow([text({ display: 'inline', overflow: { ...wide, ox: 'visible' } })]).length, 0);
  assert.equal(checkOverflow([text({ textShare: 0.1, overflow: { ...wide, ox: 'visible' } })]).length, 0);
});

test('squeezed text: narrow box that wraps every few letters', () => {
  const squeezed = text({ text: 'Oluwaseun Adebayo-Fairweather', chars: 29, longestWord: 18, box: { w: 40, h: 160 }, lineHeight: 20 });
  assert.equal(checkOverflow([squeezed])[0].rule, 'squeezed-text');
  assert.equal(checkOverflow([{ ...squeezed, box: { w: 220, h: 40 } }]).length, 0);
  // a narrow numeric badge that wraps nothing is fine
  assert.equal(checkOverflow([{ ...squeezed, chars: 3, longestWord: 3, box: { w: 30, h: 20 } }]).length, 0);
});

test('horizontal scroll and hidden cut-off content', () => {
  const vp = { w: 375, h: 812 };
  assert.equal(checkHorizontal({ scrollWidth: 900 }, [{ sel: 'table', right: 900 }], vp)[0].rule, 'horizontal-scroll');
  assert.equal(checkHorizontal({ scrollWidth: 375 }, [{ sel: 'table', right: 900 }], vp)[0].rule, 'cut-off');
  assert.equal(checkHorizontal({ scrollWidth: 375 }, [], vp).length, 0);
});

test('spacing scale: 4px grid with small 2px steps', () => {
  for (const v of [1, 2, 4, 6, 8, 10, 12, 16, 20, 24, 32, 48, 64]) assert.equal(onScale(v), true, `${v} should be on scale`);
  for (const v of [3, 5, 7, 9, 13, 14, 18, 22, 9.6, 21.44]) assert.equal(onScale(v), false, `${v} should be off scale`);
  const f = checkSpacing([{ v: 13, sel: 'a' }, { v: 16, sel: 'b' }, { v: 13, sel: 'c' }]);
  assert.equal(f.length, 1);
  assert.match(f[0].message, /13px x2/);
  const many = Array.from({ length: 14 }, (_, i) => ({ v: (i + 1) * 4, sel: 'x' }));
  assert.equal(checkSpacing(many).some((x) => x.rule === 'spacing-count'), true);
});

test('type: too many sizes, tiny text, too many families (mono excluded)', () => {
  const sizes = [11, 12, 13, 14, 16, 20, 24].map((s) => text({ fontSize: s }));
  const f = checkType(sizes, { arial: 7 });
  assert.equal(f.some((x) => x.rule === 'font-sizes'), true);
  assert.equal(f.some((x) => x.rule === 'tiny-text'), true);
  assert.equal(checkType([text()], { inter: 3, georgia: 1, 'sf mono': 2 }).length, 0);
  assert.equal(checkType([text()], { inter: 3, georgia: 1, verdana: 2 })[0].rule, 'font-families');
});

test('palette: too many hue families', () => {
  const text = { 'rgb(185, 28, 28)': 1, 'rgb(194, 65, 12)': 1, 'rgb(21, 128, 61)': 1, 'rgb(29, 78, 216)': 1, 'rgb(126, 34, 206)': 1 };
  assert.equal(checkPalette({ text, bg: {}, border: {} })[0].rule, 'accent-count');
  assert.equal(checkPalette({ text: { 'rgb(24, 24, 27)': 5, 'rgb(29, 78, 216)': 1 }, bg: { 'rgb(255, 255, 255)': 1 }, border: {} }).length, 0);
});

test('tells: gradients, emoji, shadows, centring, identical cards, placeholders', () => {
  const base = { viewport: { w: 1280, h: 800 }, gradients: [], emoji: [], shadows: [], texts: [], cardGroups: [], placeholders: [] };
  assert.equal(checkTells(base).length, 0);
  assert.equal(checkTells({ ...base, gradients: [{ sel: 'h', areaFrac: 0.2, isText: false }] })[0].rule, 'gradient');
  assert.equal(checkTells({ ...base, gradients: [{ sel: 'h', areaFrac: 0.001, isText: false }] }).length, 0);
  assert.equal(checkTells({ ...base, emoji: [{ sel: 'h2', text: '🚀 Launch' }] })[0].rule, 'emoji-icon');
  assert.equal(checkTells({ ...base, shadows: [{ sel: 'c', blur: 40, overlay: false }] })[0].rule, 'shadow');
  assert.equal(checkTells({ ...base, shadows: [{ sel: 'menu', blur: 40, overlay: true }] }).length, 0);
  const centred = Array.from({ length: 5 }, () => text({ chars: 100, textAlign: 'center' }));
  assert.equal(checkTells({ ...base, texts: centred })[0].rule, 'centred');
  assert.equal(checkTells({ ...base, viewport: { w: 375, h: 800 }, texts: centred }).length, 0);
  assert.equal(checkTells({ ...base, cardGroups: [{ sel: '.grid', count: 3 }] })[0].rule, 'identical-cards');
  assert.equal(checkTells({ ...base, placeholders: [{ label: 'lorem ipsum', sample: 'Lorem ipsum' }] })[0].rule, 'placeholder-data');
});

test('a11y basics and focus', () => {
  const data = { unnamedControls: [{ sel: 'input', placeholder: 'Email' }], unnamedButtons: [{ sel: 'button', tag: 'button' }], imagesNoAlt: [{ sel: 'img' }], doc: { lang: '' }, positiveTabindex: [], pointerNonInteractive: [] };
  const f = checkA11y(data);
  assert.deepEqual(f.map((x) => x.rule).sort(), ['alt', 'label', 'lang', 'name']);
  assert.match(f.find((x) => x.rule === 'label').message, /placeholder/);
  assert.equal(checkFocus([{ sel: 'a', changed: false, autoOutline: false }]).length, 1);
  assert.equal(checkFocus([{ sel: 'a', changed: true, autoOutline: false }, { sel: 'b', changed: false, autoOutline: true }]).length, 0);
});

test('states: required set, missing, skipped, identical to default', () => {
  const base = { dataRegions: [{ kind: 'table', sel: 'table' }], forms: [] };
  assert.deepEqual(requiredStates(base.dataRegions, []), ['empty', 'loading', 'error', 'one', 'many']);
  assert.deepEqual(requiredStates([], [{ sel: 'form' }]), ['invalid']);
  assert.deepEqual(requiredStates([], []), []);
  // no manifest: one warning that names the states
  const none = checkStates(null, base, {});
  assert.equal(none.length, 1);
  assert.equal(none[0].level, 'warn');
  // manifest missing three
  const partial = checkStates({ states: { empty: '?e', loading: '?l' } }, base, { default: 'a', empty: 'b', loading: 'c' });
  assert.equal(partial.filter((f) => f.level === 'fail').length, 3);
  // skip needs a reason
  const skips = checkStates({ states: { empty: '?e', loading: { skip: '' }, error: { skip: 'no network on this screen' }, one: '?o', many: '?m' } }, base, { default: 'a' });
  assert.equal(skips.length, 1);
  assert.match(skips[0].message, /without a reason/);
  // a state that renders the same as default
  const same = checkStates({ states: { empty: '?e', loading: '?l', error: '?x', one: '?o', many: '?m' } }, base, { default: 'a', empty: 'a', loading: 'b' });
  assert.equal(same.length, 1);
  assert.match(same[0].message, /same content/);
  // no data regions: nothing required
  assert.equal(checkStates(null, { dataRegions: [], forms: [] }, {}).length, 0);
});

test('newFindings only reports what the stress test added', () => {
  const a = [{ rule: 'text-spill', where: 'h1' }];
  const b = [{ rule: 'text-spill', where: 'h1' }, { rule: 'text-spill', where: 'td' }];
  assert.deepEqual(newFindings(a, b), [{ rule: 'text-spill', where: 'td' }]);
});
