// Colour maths for the contrast and palette checks. Pure functions, no browser.
//
// Contrast follows WCAG 2.2 SC 1.4.3 Contrast (Minimum):
//   https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html
// Relative luminance and contrast ratio definitions:
//   https://www.w3.org/WAI/WCAG22/Techniques/general/G18 (and the WCAG 2.2 glossary)
// The sRGB linearisation threshold is 0.04045 (the WCAG text historically printed
// 0.03928; the difference never changes a result at 8-bit precision).

/**
 * Parse a CSS colour as returned by getComputedStyle: rgb(), rgba(), #hex, transparent,
 * and the CSS Color 4 forms Chrome keeps in computed values: oklch(), oklab(), lab(),
 * lch() and color(<space> ...). Tailwind v4 and shadcn/ui ship their palettes as oklch(),
 * and color-mix() results serialise as oklab(... / a), so these are the common case in 2026.
 * Returns { r, g, b, a } with r/g/b as unrounded sRGB 0..255 and a in 0..1, or null.
 */
export function parseColor(input) {
  if (input == null) return null;
  const s = String(input).trim().toLowerCase();
  if (s === 'transparent' || s === '') return { r: 0, g: 0, b: 0, a: 0 };
  let m = s.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/);
  if (m) {
    return {
      r: clamp255(+m[1]),
      g: clamp255(+m[2]),
      b: clamp255(+m[3]),
      a: m[4] === undefined ? 1 : parseAlpha(m[4]),
    };
  }
  m = s.match(/^#([0-9a-f]{3,8})$/);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('');
    if (h.length !== 6 && h.length !== 8) return null;
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }
  m = s.match(/^(oklch|oklab|lab|lch|color)\(\s*(.*?)\s*\)$/);
  if (m) return parseColor4(m[1], m[2]);
  return null;
}

function parseAlpha(v) {
  if (v === 'none') return 0;
  if (v.endsWith('%')) return Math.max(0, Math.min(1, parseFloat(v) / 100));
  return Math.max(0, Math.min(1, parseFloat(v)));
}

// ---------------------------------------------------------------- CSS Color 4 -> sRGB
//
// Spec: CSS Color Module Level 4, https://www.w3.org/TR/css-color-4/
//   9.3 lab() and lch():      https://www.w3.org/TR/css-color-4/#specifying-lab-lch
//   9.4 oklab() and oklch():  https://www.w3.org/TR/css-color-4/#specifying-oklab-oklch
//   10  color() and the predefined spaces: https://www.w3.org/TR/css-color-4/#predefined
//   15  sample conversion code: https://www.w3.org/TR/css-color-4/#color-conversion-code
// The matrices and transfer functions below are copied from that sample code
// (https://github.com/w3c/csswg-drafts/blob/main/css-color-4/conversions.js).
// Out-of-gamut results are clipped per channel, which is what Chrome does when it paints
// to an sRGB surface (checked against Chromium's own canvas in test/fixtures.test.js), rather
// than the CSS gamut-mapping algorithm in section 13, which browsers don't use for display.

const D50 = [0.3457 / 0.3585, 1.0, (1.0 - 0.3457 - 0.3585) / 0.3585];

const mul = (M, v) => M.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2]);

const sign = (f) => (v) => (v < 0 ? -f(-v) : f(v));
const linSRGB = sign((v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
const gamSRGB = sign((v) => (v > 0.0031308 ? 1.055 * Math.pow(v, 1 / 2.4) - 0.055 : 12.92 * v));
const linProPhoto = sign((v) => (v <= 16 / 512 ? v / 16 : Math.pow(v, 1.8)));
const linA98 = sign((v) => Math.pow(v, 563 / 256));
// rec2020: the current CSS Color 4 sample code uses a pure 2.4 gamma (BT.1886), but
// Chromium still paints rec2020 with the BT.2020 piecewise curve below, and the checker
// measures what is painted. test/fixtures.test.js checks this against Chromium's canvas.
const lin2020 = sign((v) => (v < 0.018053968510807 * 4.5 ? v / 4.5 : Math.pow((v + 0.09929682680944) / 1.09929682680944, 1 / 0.45)));

const XYZ_TO_LIN_SRGB = [
  [12831 / 3959, -329 / 214, -1974 / 3959],
  [-851781 / 878810, 1648619 / 878810, 36519 / 878810],
  [705 / 12673, -2585 / 12673, 705 / 667],
];
const LIN_SRGB_TO_XYZ = [
  [506752 / 1228815, 87881 / 245763, 12673 / 70218],
  [87098 / 409605, 175762 / 245763, 12673 / 175545],
  [7918 / 409605, 87881 / 737289, 1001167 / 1053270],
];
const LIN_P3_TO_XYZ = [
  [608311 / 1250200, 189793 / 714400, 198249 / 1000160],
  [35783 / 156275, 247089 / 357200, 198249 / 2500400],
  [0, 32229 / 714400, 5220557 / 5000800],
];
const LIN_A98_TO_XYZ = [
  [573536 / 994567, 263643 / 1420810, 187206 / 994567],
  [591459 / 1989134, 6239551 / 9945670, 374412 / 4972835],
  [53769 / 1989134, 351524 / 4972835, 4929758 / 4972835],
];
const LIN_2020_TO_XYZ = [
  [63426534 / 99577255, 20160776 / 139408157, 47086771 / 278816314],
  [26158966 / 99577255, 472592308 / 697040785, 8267143 / 139408157],
  [0, 19567812 / 697040785, 295819943 / 278816314],
];
const LIN_PROPHOTO_TO_XYZ_D50 = [
  [0.7977666449006423, 0.13518129740053308, 0.0313477341283922],
  [0.2880748288194013, 0.711835234241873, 0.00008993693872564],
  [0, 0, 0.8251046025104602],
];
const D50_TO_D65 = [
  [0.955473421488075, -0.02309845494876471, 0.06325924320057072],
  [-0.0283697093338637, 1.0099953980813041, 0.021041441191917323],
  [0.012314014864481998, -0.020507649298898964, 1.330365926242124],
];
const OKLAB_TO_LMS = [
  [1.0, 0.3963377773761749, 0.2158037573099136],
  [1.0, -0.1055613458156586, -0.0638541728258133],
  [1.0, -0.0894841775298119, -1.2914855480194092],
];
const LMS_TO_XYZ = [
  [1.2268798758459243, -0.5578149944602171, 0.2813910456659647],
  [-0.0405757452148008, 1.112286803280317, -0.0717110580655164],
  [-0.0763729366746601, -0.4214933324022432, 1.5869240198367816],
];

function labToXyzD50([L, a, b]) {
  const k = 24389 / 27;
  const e = 216 / 24389;
  const f1 = L / 116 + 16 / 116;
  const f0 = f1 + a / 500;
  const f2 = f1 - b / 200;
  const xyz = [
    f0 ** 3 > e ? f0 ** 3 : (L / 116 + a / 500) * (116 / k),
    L > k * e ? ((L + 16) / 116) ** 3 : L / k,
    f2 ** 3 > e ? f2 ** 3 : (L / 116 - b / 200) * (116 / k),
  ];
  return xyz.map((v, i) => v * D50[i]);
}

function oklabToXyz(lab) {
  return mul(LMS_TO_XYZ, mul(OKLAB_TO_LMS, lab).map((c) => c ** 3));
}

const polar = ([L, C, H]) => [L, C * Math.cos((H * Math.PI) / 180), C * Math.sin((H * Math.PI) / 180)];

/** Read one channel token: a number, a percentage (scaled by pct), or `none` (0). */
function num(tok, pct = 1) {
  if (tok === undefined) return NaN;
  if (tok === 'none') return 0;
  if (tok.endsWith('%')) return (parseFloat(tok) / 100) * pct;
  if (tok.endsWith('deg')) return parseFloat(tok);
  if (tok.endsWith('turn')) return parseFloat(tok) * 360;
  if (tok.endsWith('rad')) return (parseFloat(tok) * 180) / Math.PI;
  return parseFloat(tok);
}

function parseColor4(fn, body) {
  const [main, alphaTok] = body.split('/').map((x) => x.trim());
  let toks = main.split(/[\s,]+/).filter(Boolean);
  const a = alphaTok === undefined ? 1 : parseAlpha(alphaTok);
  let xyz; // D65
  let linear; // linear-light sRGB
  if (fn === 'color') {
    const space = toks.shift();
    const v = toks.map((t) => num(t, 1));
    if (v.length !== 3 || v.some((x) => !Number.isFinite(x))) return null;
    if (space === 'srgb') linear = v.map(linSRGB);
    else if (space === 'srgb-linear') linear = v;
    else if (space === 'display-p3') xyz = mul(LIN_P3_TO_XYZ, v.map(linSRGB));
    else if (space === 'a98-rgb') xyz = mul(LIN_A98_TO_XYZ, v.map(linA98));
    else if (space === 'rec2020') xyz = mul(LIN_2020_TO_XYZ, v.map(lin2020));
    else if (space === 'prophoto-rgb') xyz = mul(D50_TO_D65, mul(LIN_PROPHOTO_TO_XYZ_D50, v.map(linProPhoto)));
    else if (space === 'xyz' || space === 'xyz-d65') xyz = v;
    else if (space === 'xyz-d50') xyz = mul(D50_TO_D65, v);
    else return null;
  } else {
    if (toks.length !== 3) return null;
    // Percentage reference ranges from sections 9.3 and 9.4: oklab/oklch L 100% = 1,
    // oklab a/b 100% = 0.4, oklch C 100% = 0.4; lab/lch L 100% = 100, lab a/b 100% = 125,
    // lch C 100% = 150.
    let v;
    if (fn === 'oklab') v = [num(toks[0], 1), num(toks[1], 0.4), num(toks[2], 0.4)];
    else if (fn === 'oklch') v = polar([num(toks[0], 1), num(toks[1], 0.4), num(toks[2])]);
    else if (fn === 'lab') v = [num(toks[0], 100), num(toks[1], 125), num(toks[2], 125)];
    else v = polar([num(toks[0], 100), num(toks[1], 150), num(toks[2])]);
    if (v.some((x) => !Number.isFinite(x))) return null;
    xyz = fn.startsWith('ok') ? oklabToXyz(v) : mul(D50_TO_D65, labToXyzD50(v));
  }
  if (!linear) linear = mul(XYZ_TO_LIN_SRGB, xyz);
  const [r, g, b] = linear.map(gamSRGB).map((c) => clamp255(c * 255));
  return { r, g, b, a };
}

/** sRGB colour to OKLab (used by tests to round-trip). */
export function toOklab({ r, g, b }) {
  const xyz = mul(LIN_SRGB_TO_XYZ, [r, g, b].map((c) => linSRGB(c / 255)));
  const XYZ_TO_LMS = [
    [0.819022437996703, 0.3619062600528904, -0.1288737815209879],
    [0.0329836539323885, 0.9292868615863434, 0.0361446663506424],
    [0.0481771893596242, 0.2642395317527308, 0.6335478284694309],
  ];
  const LMS_TO_OKLAB = [
    [0.210454268309314, 0.7936177747023054, -0.0040720430116193],
    [1.9779985324311684, -2.42859224204858, 0.450593709617411],
    [0.0259040424655478, 0.7827717124575296, -0.8086757549230774],
  ];
  return mul(LMS_TO_OKLAB, mul(XYZ_TO_LMS, xyz).map(Math.cbrt));
}

function clamp255(n) {
  return Math.max(0, Math.min(255, n));
}

/** Composite layers (listed from the element outwards) onto an opaque base colour. */
export function flattenOnto(layers, base) {
  let out = base;
  for (let i = layers.length - 1; i >= 0; i--) {
    const c = layers[i];
    if (!c || c.a === 0) continue;
    out = over(c, out);
  }
  return out;
}

/** Composite `top` over an opaque `bottom` (source-over). */
export function over(top, bottom) {
  const a = top.a;
  return {
    r: top.r * a + bottom.r * (1 - a),
    g: top.g * a + bottom.g * (1 - a),
    b: top.b * a + bottom.b * (1 - a),
    a: 1,
  };
}

/** Flatten a stack of background layers, listed from the element outwards, onto white. */
export function flatten(layers) {
  return flattenOnto(layers, { r: 255, g: 255, b: 255, a: 1 }); // the canvas is white unless something paints it
}

function channel(v) {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function luminance({ r, g, b }) {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function contrastRatio(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * WCAG "large scale" text: at least 18pt, or 14pt bold.
 * 18pt = 24 CSS px, 14pt = 18.67 CSS px (1pt = 4/3 px).
 */
export function isLargeText(fontSizePx, fontWeight) {
  const w = parseInt(fontWeight, 10) || 400;
  return fontSizePx >= 24 || (fontSizePx >= 18.66 && w >= 700);
}

export function requiredRatio(fontSizePx, fontWeight) {
  return isLargeText(fontSizePx, fontWeight) ? 3 : 4.5;
}

export function toHex({ r, g, b }) {
  const h = (n) => Math.round(n).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

/** HSL with h in degrees, s and l in 0..1. */
export function toHsl({ r, g, b }) {
  const rr = r / 255;
  const gg = g / 255;
  const bb = b / 255;
  const max = Math.max(rr, gg, bb);
  const min = Math.min(rr, gg, bb);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === rr) h = (gg - bb) / d + (gg < bb ? 6 : 0);
  else if (max === gg) h = (bb - rr) / d + 2;
  else h = (rr - gg) / d + 4;
  return { h: h * 60, s, l };
}

/** Is this a "colour" rather than a grey/near-black/near-white neutral? */
export function isChromatic(c) {
  const { s, l } = toHsl(c);
  return s >= 0.25 && l > 0.12 && l < 0.92;
}

/**
 * Hue family name for grouping accents. Families are 30-degree-ish buckets with
 * common names so the report reads like a person wrote it.
 */
export function hueFamily(c) {
  const { h } = toHsl(c);
  if (h < 15 || h >= 345) return 'red';
  if (h < 45) return 'orange';
  if (h < 70) return 'yellow';
  if (h < 160) return 'green';
  if (h < 195) return 'teal';
  if (h < 255) return 'blue';
  if (h < 290) return 'purple';
  return 'pink';
}

/** Extract colour stops from a CSS gradient string as computed by the browser. */
export function gradientColors(bgImage) {
  if (!bgImage || !bgImage.includes('gradient')) return [];
  const found = bgImage.match(/\b(?:rgba?|oklch|oklab|lab|lch|color)\([^()]*\)|#[0-9a-f]{3,8}\b|\btransparent\b/gi) || [];
  return found.map(parseColor).filter(Boolean);
}

/** True when a background-image value has something other than gradients in it (url(), image-set()...). */
export function hasNonGradientImage(bgImage) {
  if (!bgImage || bgImage === 'none') return false;
  return /\burl\(|image-set\(|\belement\(|\bcross-fade\(|\bpaint\(/i.test(bgImage) || !/gradient\(/i.test(bgImage);
}
