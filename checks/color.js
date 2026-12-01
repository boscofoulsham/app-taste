// Colour maths for the contrast and palette checks. Pure functions, no browser.
//
// Contrast follows WCAG 2.2 SC 1.4.3 Contrast (Minimum):
//   https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html
// Relative luminance and contrast ratio definitions:
//   https://www.w3.org/WAI/WCAG22/Techniques/general/G18 (and the WCAG 2.2 glossary)
// The sRGB linearisation threshold is 0.04045 (the WCAG text historically printed
// 0.03928; the difference never changes a result at 8-bit precision).

/** Parse a CSS colour as returned by getComputedStyle: rgb(), rgba(), color(srgb ...), #hex, transparent. */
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
  // Chrome serialises some colours (e.g. color-mix results) as color(srgb r g b / a) with 0..1 channels.
  m = s.match(/^color\(srgb\s+([\d.e-]+)\s+([\d.e-]+)\s+([\d.e-]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/);
  if (m) {
    return {
      r: clamp255(+m[1] * 255),
      g: clamp255(+m[2] * 255),
      b: clamp255(+m[3] * 255),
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
  return null; // oklch(), lab() etc. are reported as "unknown" by callers
}

function parseAlpha(v) {
  if (v.endsWith('%')) return Math.max(0, Math.min(1, parseFloat(v) / 100));
  return Math.max(0, Math.min(1, parseFloat(v)));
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
  const found = bgImage.match(/rgba?\([^)]*\)|color\(srgb[^)]*\)|#[0-9a-f]{3,8}\b/gi) || [];
  return found.map(parseColor).filter(Boolean);
}
