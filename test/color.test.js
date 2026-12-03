import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseColor, contrastRatio, flatten, over, isLargeText, requiredRatio, toHex,
  hueFamily, isChromatic, gradientColors, toOklab,
} from '../checks/color.js';

const ratio = (a, b) => contrastRatio(parseColor(a), parseColor(b));

test('parses the colour formats Chrome returns', () => {
  assert.deepEqual(parseColor('rgb(10, 20, 30)'), { r: 10, g: 20, b: 30, a: 1 });
  assert.deepEqual(parseColor('rgba(10, 20, 30, 0.5)'), { r: 10, g: 20, b: 30, a: 0.5 });
  assert.deepEqual(parseColor('rgb(10 20 30 / 50%)'), { r: 10, g: 20, b: 30, a: 0.5 });
  assert.deepEqual(parseColor('#abc'), { r: 170, g: 187, b: 204, a: 1 });
  assert.equal(parseColor('transparent').a, 0);
  const c = parseColor('color(srgb 1 0 0 / 0.25)');
  assert.equal(Math.round(c.r), 255);
  assert.equal(c.a, 0.25);
  assert.equal(parseColor('oklch(0.5 0.1)'), null);
  assert.equal(parseColor('color(made-up 1 0 0)'), null);
});

// CSS Color 4 (https://www.w3.org/TR/css-color-4/#color-conversion-code). Expected hex
// values are Tailwind v4's oklch palette as sRGB (https://tailwindcss.com/docs/colors);
// fixtures.test.js also checks these against what Chromium itself paints.
test('converts oklch, oklab, lab, lch and color() to sRGB per CSS Color 4', () => {
  const hex = (s) => toHex(parseColor(s));
  assert.equal(hex('oklch(0.707 0.022 261.325)'), '#99a1af'); // gray-400
  assert.equal(hex('oklch(70.7% 0.022 261.325)'), '#99a1af'); // percentage L
  assert.equal(hex('oklch(0.623 0.214 259.815)'), '#2b7fff'); // blue-500
  assert.equal(hex('oklch(0.13 0.028 261.692)'), '#030712'); // gray-950
  assert.equal(hex('oklch(1 0 0)'), '#ffffff');
  assert.equal(hex('oklch(0 0 none)'), '#000000');
  assert.equal(hex('oklch(0.623 53.5% 259.815deg)'), '#2b7fff'); // chroma 100% = 0.4
  // oklab is the same colour in rectangular form
  const lab = parseColor('oklch(0.623 0.214 259.815)');
  const a = 0.214 * Math.cos((259.815 * Math.PI) / 180);
  const b = 0.214 * Math.sin((259.815 * Math.PI) / 180);
  assert.equal(toHex(parseColor(`oklab(0.623 ${a} ${b})`)), toHex(lab));
  assert.equal(parseColor('oklab(0.623 -0.03 -0.2 / 0.1)').a, 0.1);
  assert.equal(hex('lab(50 20 30)'), hex('lch(50 36.0555 56.3099)'));
  assert.equal(hex('lab(100 0 0)'), '#ffffff');
  assert.equal(hex('color(srgb 0.5 0.5 0.5)'), '#808080');
  assert.equal(hex('color(srgb-linear 0.21586 0.21586 0.21586)'), '#808080');
  assert.equal(hex('color(display-p3 1 1 1)'), '#ffffff');
  assert.equal(hex('color(xyz-d65 0 0 0)'), '#000000');
  // Out of the sRGB gamut: clipped per channel, as Chromium paints it.
  assert.equal(hex('color(display-p3 1 0 0)'), '#ff0000');
  // Round trip: sRGB -> OKLab (the spec's forward matrices) -> parseColor -> the same sRGB.
  for (const h of ['#18181b', '#1d4ed8', '#b91c1c', '#e4e4e7', '#15803d']) {
    const [L, A, B] = toOklab(parseColor(h));
    assert.equal(hex(`oklab(${L} ${A} ${B})`), h);
  }
  // Tailwind v4 gray-400 on white: the review's example, about 2.6:1, a clear AA fail.
  assert.equal(ratio('oklch(0.707 0.022 261.325)', 'oklch(1 0 0)').toFixed(2), '2.60');
});

test('contrast ratios match published WCAG reference values', () => {
  assert.equal(ratio('#000000', '#ffffff').toFixed(2), '21.00');
  assert.equal(ratio('#ffffff', '#ffffff').toFixed(2), '1.00');
  // #767676 on white is the classic "lightest grey that passes AA" (4.54:1).
  assert.equal(ratio('#767676', '#ffffff').toFixed(2), '4.54');
  assert.equal(ratio('#777777', '#ffffff').toFixed(2), '4.48');
  // order does not matter
  assert.equal(ratio('#ffffff', '#767676').toFixed(2), '4.54');
});

test('large text thresholds: 24px, or 18.66px bold', () => {
  assert.equal(isLargeText(24, '400'), true);
  assert.equal(isLargeText(23, '400'), false);
  assert.equal(isLargeText(19, '700'), true);
  assert.equal(isLargeText(19, '600'), false);
  assert.equal(requiredRatio(14, '400'), 4.5);
  assert.equal(requiredRatio(32, '400'), 3);
});

test('flattens translucent layers onto white', () => {
  const half = flatten([parseColor('rgba(0, 0, 0, 0.5)')]);
  assert.equal(toHex(half), '#808080');
  const stacked = flatten([parseColor('rgba(255, 0, 0, 0.5)'), parseColor('rgb(0, 0, 255)')]);
  assert.equal(toHex(stacked), '#800080');
  assert.equal(toHex(over(parseColor('rgba(0,0,0,0)'), parseColor('#123456'))), '#123456');
});

test('hue families and neutrals', () => {
  assert.equal(hueFamily(parseColor('#1d4ed8')), 'blue');
  assert.equal(hueFamily(parseColor('#b91c1c')), 'red');
  assert.equal(hueFamily(parseColor('#15803d')), 'green');
  assert.equal(hueFamily(parseColor('#7e22ce')), 'purple');
  assert.equal(isChromatic(parseColor('#6b6b76')), false);
  assert.equal(isChromatic(parseColor('#ffffff')), false);
  assert.equal(isChromatic(parseColor('#1d4ed8')), true);
});

test('pulls colour stops out of a computed gradient', () => {
  const stops = gradientColors('linear-gradient(135deg, rgb(124, 58, 237), rgb(37, 99, 235))');
  assert.equal(stops.length, 2);
  assert.equal(toHex(stops[0]), '#7c3aed');
  assert.deepEqual(gradientColors('url(x.png)'), []);
});
