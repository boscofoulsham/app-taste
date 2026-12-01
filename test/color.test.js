import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseColor, contrastRatio, flatten, over, isLargeText, requiredRatio, toHex,
  hueFamily, isChromatic, gradientColors,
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
  assert.equal(parseColor('oklch(0.5 0.1 200)'), null);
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
