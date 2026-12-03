// Turns raw measurements from probe.js into findings. Pure functions: every
// threshold lives here so it can be unit-tested without a browser.
//
// A finding is { rule, level: 'fail' | 'warn', where, message }.
// 'fail' = measurable and almost always wrong (contrast, clipped text, no label).
// 'warn' = a judgement call the agent should fix or explain.

import {
  parseColor, over, contrastRatio, requiredRatio, toHex,
  isChromatic, hueFamily, gradientColors, hasNonGradientImage,
} from './color.js';

export const THRESHOLDS = {
  // WCAG 2.2 SC 2.5.8 Target Size (Minimum), Level AA: 24 x 24 CSS px, or enough
  // spacing that a 24px circle centred on the target touches no other target.
  // https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html
  minTarget: 24,
  // Comfortable touch size on a phone (WCAG 2.5.5 AAA uses 44 x 44).
  // https://www.w3.org/WAI/WCAG22/Understanding/target-size-enhanced.html
  touchTarget: 44,
  mobileMaxWidth: 480,
  maxFontSizes: 6,
  minFontSize: 12,
  maxFamilies: 2,
  maxColors: 20,
  maxHueFamilies: 4,
  maxSpacingValues: 12,
  maxShadowBlur: 24,
  maxShadowed: 8,
  maxCentredShare: 0.4,
  // A box narrower than about 5 ems can't hold a normal word at that size.
  squeezedEms: 5,
};

// ---------------------------------------------------------------- contrast

const WHITE = { r: 255, g: 255, b: 255, a: 1 };
const mix = (back, front, o) => (o >= 1 ? front : {
  r: back.r * (1 - o) + front.r * o, g: back.g * (1 - o) + front.g * o, b: back.b * (1 - o) + front.b * o, a: 1,
});

/**
 * Paint a background stack (listed from the text element outwards, as probe.js returns it)
 * onto the canvas (white, or dark under `color-scheme: dark`) and return the colour behind the text, and the text's colour on
 * top if `ink` is given. Opacity on an element fades its whole subtree onto what is behind
 * it (CSS Color 4 / Compositing: an opacity group), so it applies to the backgrounds inside
 * it and to the text, not just to the text. `imageAt(i)` gives a colour for entry i's
 * background image (a gradient stop) or null.
 */
export function paintStack(stack, ink, imageAt = () => null, canvas = WHITE) {
  const render = (i, backdrop) => {
    if (i < 0) return ink ? over(ink, backdrop) : backdrop;
    const e = stack[i];
    let b = e.bgColor && e.bgColor.a > 0 ? over(e.bgColor, backdrop) : backdrop;
    const img = imageAt(i);
    if (img && img.a > 0) b = over(img, b);
    return mix(backdrop, render(i - 1, b), e.opacity ?? 1);
  };
  return render(stack.length - 1, canvas);
}

/** Older shape (bgLayers/bgImage/opacity), still used by unit tests: turn it into a stack. */
function legacyStack(t) {
  const stack = (t.bgLayers || []).map((c) => ({ bg: c, image: null, opacity: 1 }));
  if (t.bgImage) stack.push({ bg: t.bgImageBase || 'transparent', image: t.bgImage, opacity: 1 });
  return stack;
}

// 4.4957:1 would print as "4.50:1, needs 4.5:1"; show a third decimal when rounding hides the miss.
const ratioText = (r, need) => (r < need && Number(r.toFixed(2)) >= need ? r.toFixed(3) : r.toFixed(2));

/**
 * WCAG 2.2 SC 1.4.3. Measures each text element against everything painted behind it.
 * Exempt, as the SC says: text in inactive controls, and text that is "not visible to
 * anyone" (fully transparent ink, e.g. skeleton text kept for sizing). Gradient-filled text
 * (background-clip: text) has no single colour, so it gets a WARN to check by eye.
 */
export function checkContrast(texts, canvasColor = null) {
  const findings = [];
  const c0 = canvasColor ? parseColor(canvasColor) : null;
  const canvas = c0 ? (c0.a >= 1 ? c0 : over(c0, WHITE)) : WHITE;
  const paint = (stack, ink, imageAt) => paintStack(stack, ink, imageAt, canvas);
  let skipped = 0;
  let invisible = 0;
  for (const t of texts) {
    if (t.disabled) continue; // WCAG 1.4.3 exempts inactive UI components
    const ink0 = parseColor(t.ink ?? t.color);
    if (!ink0) { skipped++; continue; }
    const raw = t.stack || legacyStack(t);
    const stack = raw.map((e) => ({ ...e, bgColor: parseColor(e.bg), stops: e.image ? gradientColors(e.image) : [] }));
    if (stack.some((e) => e.bgColor === null)) { skipped++; continue; }
    // Legacy shape: opacity applied to the ink only. inkOpacity: a ::placeholder's own opacity.
    const legacyFade = (t.stack ? 1 : (t.opacity ?? 1)) * (Number.isFinite(t.inkOpacity) ? t.inkOpacity : 1);

    // A photo or url() behind the text: measurable only if something opaque covers it.
    const photo = stack.findIndex((e) => e.image && (hasNonGradientImage(e.image) || !e.stops.length));
    if (photo > -1) {
      const black = paint(stack, null, (i) => (i === photo ? { r: 0, g: 0, b: 0, a: 1 } : null));
      const white = paint(stack, null, (i) => (i === photo ? WHITE : null));
      if (Math.abs(black.r - white.r) + Math.abs(black.g - white.g) + Math.abs(black.b - white.b) > 1) { skipped++; continue; }
    }
    const grads = stack.map((e, i) => (e.image && e.stops.length && !hasNonGradientImage(e.image) ? i : -1)).filter((i) => i > -1);
    const n = Math.max(1, ...grads.map((i) => stack[i].stops.length));
    const at = (k) => (i) => (grads.includes(i) ? stack[i].stops[Math.min(k, stack[i].stops.length - 1)] : null);

    // Gradient-filled text: the ink is the fill, not the colour.
    if (t.fill && ink0.a === 0) {
      const fillStops = t.fill.image ? gradientColors(t.fill.image) : [];
      const fillBase = parseColor(t.fill.bg) || { r: 0, g: 0, b: 0, a: 0 };
      const inks = fillStops.length ? fillStops.map((c) => (fillBase.a > 0 ? over(c, over(fillBase, canvas)) : c)) : fillBase.a > 0 ? [fillBase] : [];
      if (!inks.length) { skipped++; continue; }
      let worst = Infinity;
      let pair = null;
      for (let k = 0; k < n; k++) {
        for (const ink of inks) {
          const bg = paint(stack, null, at(k));
          const fg = paint(stack, ink, at(k));
          const r = contrastRatio(fg, bg);
          if (r < worst) { worst = r; pair = [fg, bg]; }
        }
      }
      const need = requiredRatio(t.fontSize, t.fontWeight);
      if (worst < need) {
        findings.push({
          rule: 'contrast',
          level: 'warn',
          where: t.sel,
          message: `gradient text "${t.text}": its palest part is about ${toHex(pair[0])} on ${toHex(pair[1])} = ${ratioText(worst, need)}:1, needs ${need}:1. Gradient text can't be measured exactly: check it by eye, or use one solid colour`,
        });
      }
      continue;
    }
    if (ink0.a === 0) { invisible++; continue; } // "not visible to anyone"

    let worst = Infinity;
    let worstBg = null;
    let worstFg = null;
    for (let k = 0; k < n; k++) {
      const bg = paint(stack, null, at(k));
      const fg = paint(stack, { ...ink0, a: ink0.a * legacyFade }, at(k));
      const r = contrastRatio(fg, bg);
      if (r < worst) { worst = r; worstBg = bg; worstFg = fg; }
    }
    // Skeleton text kept for sizing and painted the same colour as its block is invisible too.
    if (t.skeleton && worst < 1.1) { invisible++; continue; }
    const need = requiredRatio(t.fontSize, t.fontWeight);
    // No rounding: WCAG's Understanding doc says "4.499:1 would not meet the 4.5:1 threshold".
    if (worst < need) {
      findings.push({
        rule: 'contrast',
        level: 'fail',
        where: t.sel,
        message: `${t.sel && t.sel.endsWith('::placeholder') ? 'placeholder ' : ''}"${t.text}" is ${toHex(worstFg)} on ${toHex(worstBg)} = ${ratioText(worst, need)}:1, needs ${need}:1`,
      });
    }
  }
  return { findings, skipped, invisible };
}

// ---------------------------------------------------------------- targets

function distToRect(cx, cy, r) {
  const dx = Math.max(r.x - cx, 0, cx - (r.x + r.w));
  const dy = Math.max(r.y - cy, 0, cy - (r.y + r.h));
  return Math.hypot(dx, dy);
}

/**
 * WCAG 2.2 SC 2.5.8 Target Size (Minimum), with its exceptions as the SC words them
 * (https://www.w3.org/TR/WCAG22/#target-size-minimum and the Understanding doc above):
 * - Spacing: "Undersized targets (those less than 24 by 24 CSS pixels) are positioned so
 *   that if a 24 CSS pixel diameter circle is centered on the bounding box of each, the
 *   circles do not intersect another target or the circle for another undersized target"
 * - Equivalent: "The function can be achieved through a different control on the same page
 *   that meets this criterion" (measured as: another link to the same URL that passes)
 * - Inline: "The target is in a sentence or its size is otherwise constrained by the
 *   line-height of non-target text" (probe.js: an inline element inside more text)
 * - User Agent Control: "The size of the target is determined by the user agent and is not
 *   modified by the author" (probe.js: same size as the browser's own default)
 * - Essential: "A particular presentation of the target is essential or is legally required"
 *   (can't be measured: authors mark it with data-app-taste-essential="reason")
 * Exempt targets are not checked themselves but still count as "another target" for the
 * spacing test of their neighbours.
 */
export function checkTargets(targets, viewportWidth) {
  const findings = [];
  const T = THRESHOLDS.minTarget;
  const all = targets.filter((t) => !t.disabled && t.w > 0 && t.h > 0);
  const small = (t) => t.w < T || t.h < T;
  const exempt = (t) => t.inline || t.uaControl || t.essential;
  const crowdedBy = (t) => {
    const cx = t.x + t.w / 2;
    const cy = t.y + t.h / 2;
    for (const o of all) {
      if (o === t) continue;
      // The circle intersects another target. That includes a target this one sits inside:
      // the Understanding doc counts overlapping area unless both do the same thing, which
      // the Equivalent check below covers for links to the same URL.
      if (distToRect(cx, cy, o) < T / 2) return true;
      // Or two undersized targets' circles intersect (centres closer than one diameter).
      if (small(o) && Math.hypot(cx - (o.x + o.w / 2), cy - (o.y + o.h / 2)) < T) return true;
    }
    return false;
  };
  const failing = new Set(all.filter((t) => small(t) && !exempt(t) && crowdedBy(t)));
  // Meets the criterion itself: big enough, or undersized but well spaced (not merely exempt).
  const meets = (o) => !failing.has(o) && (!small(o) || (!exempt(o) && !crowdedBy(o)));
  for (const t of failing) {
    if (t.href && all.some((o) => o !== t && o.href === t.href && meets(o))) continue; // Equivalent
    findings.push({
      rule: 'tap-target',
      level: 'fail',
      where: t.sel,
      message: `${Math.round(t.w)}x${Math.round(t.h)}px with neighbours too close; make it at least ${T}x${T}px or space it out (WCAG 2.5.8)`,
    });
  }
  if (viewportWidth <= THRESHOLDS.mobileMaxWidth) {
    const smallTouch = all.filter((t) => !t.inline && !t.uaControl && Math.min(t.w, t.h) < THRESHOLDS.touchTarget && (t.w >= T && t.h >= T) && t.tag !== 'a');
    if (smallTouch.length) {
      findings.push({
        rule: 'touch-size',
        level: 'warn',
        where: smallTouch.slice(0, 3).map((t) => t.sel).join(', '),
        message: `${smallTouch.length} control(s) are under ${THRESHOLDS.touchTarget}px on a phone (smallest ${Math.round(Math.min(...smallTouch.map((t) => Math.min(t.w, t.h))))}px)`,
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------- overflow

export function checkOverflow(texts) {
  const findings = [];
  // A marquee is reported once, at the box that cuts it, however many of its texts were seen.
  const marquees = new Set();
  const marquee = (where, text) => {
    if (marquees.has(where)) return;
    marquees.add(where);
    findings.push({ rule: 'text-clipped', level: 'warn', where, message: `"${text}" moves inside a box that cuts it off (a marquee or ticker?). It was measured with the movement stopped, so check by eye that it can be read` });
  };
  // One cut-off text is one FAIL. Text in a block of its own inside the clipping box is
  // reported at the text ("cut off by <box>"). The box's own finding is dropped when a text
  // named the box and the box's finding is about that nested text: a clip box (no text of its
  // own, see clipBoxFor in probe.js), or a box whose own text isn't cut (ownCut false). A box
  // whose own text is cut keeps its FAIL: that is a second cut-off text.
  const namedBoxes = new Set();
  const boxFindings = new Set();
  for (const t of texts) {
    const o = t.overflow;
    if (!o) continue;
    if (/^inline/.test(t.display) || t.display === 'contents') continue;
    if (t.tag === 'input' || t.tag === 'textarea' || t.tag === 'select' || t.tag === 'option') continue;
    if ((t.textShare ?? 1) < 0.5) continue; // the overflow probably belongs to a child, not this text
    const wide = o.sw > o.cw + 1;
    const tall = o.sh > o.ch + 1;
    const clipsX = o.ox === 'hidden' || o.ox === 'clip';
    const clipsY = o.oy === 'hidden' || o.oy === 'clip';
    if (wide && clipsX && o.textOverflow !== 'ellipsis' && t.moving) {
      marquee(t.sel, t.text);
    } else if (wide && clipsX && o.textOverflow !== 'ellipsis') {
      const f = { rule: 'text-clipped', level: 'fail', where: t.sel, message: `"${t.text}" is cut off (${o.sw}px of text in a ${o.cw}px box, no ellipsis)` };
      if (t.ownCut !== true) boxFindings.add(f);
      findings.push(f);
    } else if (wide && clipsX && o.textOverflow === 'ellipsis' && !t.hasTitle) {
      findings.push({ rule: 'truncated-no-title', level: 'warn', where: t.sel, message: `"${t.text}" is truncated with an ellipsis but has no title or tooltip to read the rest` });
    } else if (wide && !clipsX && o.ox === 'visible' && t.cutBy && t.cutMoving) {
      marquee(t.cutBy, t.text);
    } else if (wide && !clipsX && o.ox === 'visible' && t.cutBy) {
      namedBoxes.add(t.cutBy);
      findings.push({ rule: 'text-clipped', level: 'fail', where: t.sel, message: `"${t.text}" is cut off by ${t.cutBy} (${o.sw}px of text in a ${o.cw}px box, no ellipsis)` });
    } else if (wide && !clipsX && o.ox === 'visible') {
      findings.push({ rule: 'text-spill', level: 'fail', where: t.sel, message: `"${t.text}" spills out of its box (${o.sw}px wide in ${o.cw}px)` });
    }
    // Squeezed: the box is so narrow that a normal word can't fit, so text breaks every few letters.
    if (t.box && t.chars >= 8 && t.longestWord >= 6 && t.box.w > 0 &&
        t.box.w < t.fontSize * THRESHOLDS.squeezedEms && t.box.h >= t.lineHeight * 2.5) {
      findings.push({ rule: 'squeezed-text', level: 'warn', where: t.sel, message: `"${t.text}" is squeezed into ${t.box.w}px and wraps every few letters; give the column a minimum width or stack the layout` });
    }
    if (tall && clipsY && (o.lineClamp === 'none' || !o.lineClamp)) {
      findings.push({ rule: 'text-clipped', level: 'fail', where: t.sel, message: `"${t.text}" is cut off vertically (${o.sh}px of text in a ${o.ch}px box)` });
    }
  }
  return findings.filter((f) => !(boxFindings.has(f) && namedBoxes.has(f.where)));
}

// ---------------------------------------------------------------- horizontal scroll

export function checkHorizontal(doc, offRight, viewport, offscreenRight = []) {
  const findings = [];
  const culprits = (offRight.length ? offRight : doc.scrollWidth > viewport.w + 1 ? offscreenRight : []).slice(0, 3).map((o) => `${o.sel} (right edge ${o.right}px)`).join('; ');
  if (doc.scrollWidth > viewport.w + 1) {
    findings.push({
      rule: 'horizontal-scroll',
      level: 'fail',
      where: culprits || 'page',
      message: `page scrolls sideways: content is ${doc.scrollWidth}px wide`,
    });
  } else if (offRight.length) {
    findings.push({
      rule: 'cut-off',
      level: 'fail',
      where: culprits,
      message: `content runs past the right edge and is hidden by overflow-x on html/body`,
    });
  }
  return findings;
}

// ---------------------------------------------------------------- spacing

/** On a 4px grid, with 1px hairlines and 2px steps allowed up to 12px. */
export function onScale(v) {
  const r = Math.round(v);
  if (Math.abs(v - r) > 0.05) return false;
  if (r === 1) return true;
  if (r % 4 === 0) return true;
  if (r <= 12 && r % 2 === 0) return true;
  return false;
}

export function checkSpacing(spacing) {
  const findings = [];
  const values = new Map();
  for (const s of spacing) {
    const key = Math.round(s.v * 10) / 10;
    if (!values.has(key)) values.set(key, { count: 0, sels: new Set() });
    const e = values.get(key);
    e.count++;
    if (e.sels.size < 2) e.sels.add(s.sel);
  }
  const off = [...values.entries()].filter(([v]) => !onScale(v)).sort((a, b) => b[1].count - a[1].count);
  if (off.length) {
    const list = off.slice(0, 6).map(([v, e]) => `${v}px x${e.count}`).join(', ');
    const where = off.slice(0, 2).map(([, e]) => [...e.sels][0]).join(', ');
    findings.push({
      rule: 'spacing-scale',
      level: 'warn',
      where,
      message: `${off.length} spacing value(s) off the 4px scale: ${list}${off.length > 6 ? ', ...' : ''}`,
    });
  }
  if (values.size > THRESHOLDS.maxSpacingValues) {
    const list = [...values.keys()].sort((a, b) => a - b).join(', ');
    findings.push({
      rule: 'spacing-count',
      level: 'warn',
      where: 'page',
      message: `${values.size} different spacing values (${list}); a screen usually needs ${THRESHOLDS.maxSpacingValues} or fewer`,
    });
  }
  return findings;
}

// ---------------------------------------------------------------- type

const MONO = /mono|courier|consolas|menlo|monaco|code/i;

export function checkType(texts, fontFamilies) {
  const findings = [];
  const sizes = new Map();
  for (const t of texts) {
    const k = Math.round(t.fontSize * 2) / 2;
    if (!sizes.has(k)) sizes.set(k, { count: 0, sel: t.sel });
    sizes.get(k).count++;
  }
  if (sizes.size > THRESHOLDS.maxFontSizes) {
    const list = [...sizes.entries()].sort((a, b) => a[0] - b[0]).map(([k, e]) => `${k}px x${e.count}`).join(', ');
    findings.push({ rule: 'font-sizes', level: 'warn', where: 'page', message: `${sizes.size} font sizes (${list}); pick a scale of ${THRESHOLDS.maxFontSizes} or fewer` });
  }
  const tiny = texts.filter((t) => t.fontSize < THRESHOLDS.minFontSize);
  if (tiny.length) {
    findings.push({ rule: 'tiny-text', level: 'warn', where: tiny[0].sel, message: `${tiny.length} text element(s) under ${THRESHOLDS.minFontSize}px (smallest ${Math.min(...tiny.map((t) => t.fontSize))}px, e.g. "${tiny[0].text}")` });
  }
  const fams = Object.keys(fontFamilies || {}).filter((f) => !MONO.test(f));
  if (fams.length > THRESHOLDS.maxFamilies) {
    findings.push({ rule: 'font-families', level: 'warn', where: 'page', message: `${fams.length} typefaces (${fams.join(', ')}); an app screen needs one, two at most (plus a mono for code)` });
  }
  return findings;
}

// ---------------------------------------------------------------- colour

export function checkPalette(colors) {
  const findings = [];
  const seen = new Map();
  for (const group of ['text', 'bg', 'border']) {
    for (const [css, n] of Object.entries(colors[group] || {})) {
      const c = parseColor(css);
      if (!c || c.a === 0) continue;
      const flat = c.a < 1 ? over(c, { r: 255, g: 255, b: 255, a: 1 }) : c;
      const hex = toHex(flat);
      seen.set(hex, (seen.get(hex) || 0) + n);
    }
  }
  if (seen.size > THRESHOLDS.maxColors) {
    findings.push({ rule: 'colour-count', level: 'warn', where: 'page', message: `${seen.size} distinct colours; route colour through a small set of tokens (aim for ${THRESHOLDS.maxColors} or fewer)` });
  }
  const families = new Map();
  for (const hex of seen.keys()) {
    const c = parseColor(hex);
    if (!isChromatic(c)) continue;
    const f = hueFamily(c);
    if (!families.has(f)) families.set(f, []);
    families.get(f).push(hex);
  }
  if (families.size > THRESHOLDS.maxHueFamilies) {
    const list = [...families.entries()].map(([f, hs]) => `${f} (${hs.slice(0, 2).join(' ')})`).join(', ');
    findings.push({ rule: 'accent-count', level: 'warn', where: 'page', message: `${families.size} hue families: ${list}. Keep one accent plus status colours` });
  }
  return findings;
}

// ---------------------------------------------------------------- AI tells

const BLOCK_TEXT = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'dd', 'dt', 'label', 'div', 'span', 'blockquote', 'figcaption', 'legend']);

export function checkTells(data) {
  const findings = [];
  for (const g of data.gradients) {
    if (g.isText) {
      findings.push({ rule: 'gradient', level: 'warn', where: g.sel, message: "gradient-filled text; use one solid ink colour. Its contrast can't be measured exactly, so check it by eye" });
    } else if (g.areaFrac >= 0.02) {
      findings.push({ rule: 'gradient', level: 'warn', where: g.sel, message: 'large gradient background; app surfaces read better flat' });
    }
  }
  for (const e of data.emoji) {
    findings.push({ rule: 'emoji-icon', level: 'warn', where: e.sel, message: `emoji used as an icon or decoration in "${e.text}"; use a real icon or nothing` });
  }
  const inflow = data.shadows.filter((s) => !s.overlay);
  const heavy = inflow.filter((s) => s.blur >= THRESHOLDS.maxShadowBlur);
  if (heavy.length) {
    findings.push({ rule: 'shadow', level: 'warn', where: heavy.slice(0, 2).map((s) => s.sel).join(', '), message: `${heavy.length} in-page element(s) with ${Math.max(...heavy.map((s) => s.blur))}px shadow blur; keep big shadows for things that float (menus, dialogs)` });
  }
  if (inflow.length > THRESHOLDS.maxShadowed) {
    findings.push({ rule: 'shadow', level: 'warn', where: inflow.slice(0, 2).map((s) => s.sel).join(', '), message: `${inflow.length} in-page elements carry a shadow; separate regions with borders or background instead` });
  }
  if (data.viewport.w >= 1024) {
    let total = 0;
    let centred = 0;
    for (const t of data.texts) {
      if (!BLOCK_TEXT.has(t.tag) || /^inline/.test(t.display)) continue;
      total += t.chars;
      if (t.textAlign === 'center') centred += t.chars;
    }
    if (total >= 300 && centred / total > THRESHOLDS.maxCentredShare) {
      findings.push({ rule: 'centred', level: 'warn', where: 'page', message: `${Math.round((centred / total) * 100)}% of the text is centred; app screens align left so the eye has one edge to scan` });
    }
  }
  for (const g of data.cardGroups) {
    findings.push({ rule: 'identical-cards', level: 'warn', where: g.sel, message: `${g.count} identical icon + heading + blurb cards; say it with a table, a list or one real number instead` });
  }
  for (const p of data.placeholders) {
    findings.push({ rule: 'placeholder-data', level: 'warn', where: 'page', message: `placeholder content (${p.label}: "${p.sample}"); use realistic data shapes` });
  }
  return findings;
}

// ---------------------------------------------------------------- accessibility basics

export function checkA11y(data) {
  const findings = [];
  for (const c of data.unnamedControls) {
    findings.push({
      rule: 'label',
      level: 'fail',
      where: c.sel,
      message: c.placeholder ? `field has only a placeholder ("${c.placeholder}") as its label; add a <label>` : 'form field has no label',
    });
  }
  for (const b of data.unnamedButtons) {
    findings.push({ rule: 'name', level: 'fail', where: b.sel, message: `${b.tag} has no accessible name; add text or aria-label` });
  }
  for (const i of data.imagesNoAlt) {
    findings.push({ rule: 'alt', level: 'fail', where: i.sel, message: `image has no alt attribute (use alt="" if decorative)` });
  }
  if (!data.doc.lang) {
    findings.push({ rule: 'lang', level: 'warn', where: 'html', message: 'no lang attribute on <html>' });
  }
  for (const t of data.positiveTabindex) {
    findings.push({ rule: 'tabindex', level: 'warn', where: t.sel, message: 'positive tabindex changes the tab order; use 0 and DOM order' });
  }
  for (const p of data.pointerNonInteractive.slice(0, 5)) {
    findings.push({ rule: 'fake-button', level: 'warn', where: p.sel, message: `looks clickable (cursor: pointer) but is not a button or link, so the keyboard can't reach it` });
  }
  return findings;
}

/**
 * WCAG 2.2 SC 2.4.7 Focus Visible. run.js reports, for each Tab stop, whether anything on
 * screen near the element changed when it took focus (a pixel diff of the element, its
 * labels, parent and siblings), so transparent outlines and rings on invisible inputs
 * don't count, and rings drawn on a sibling or label do.
 */
export function checkFocus(results) {
  const findings = [];
  for (const r of results) {
    if (!r) continue;
    if (!r.changed) {
      findings.push({ rule: 'focus', level: 'fail', where: r.sel, message: 'no visible focus style when reached with Tab (nothing near it changed on screen)' });
    }
  }
  return findings;
}

// ---------------------------------------------------------------- coverage

/**
 * What wasn't measured: rows sampled out of long repeats, elements past the safety cap,
 * text whose background can't be measured, screenshots cut short. Always reported; with
 * --strict, anything not measured is a FAIL so a CI run can't pass on a partial check.
 */
export function checkCoverage(coverage, contrastSkipped = 0, { strict = false } = {}) {
  const findings = [];
  const level = strict ? 'fail' : 'warn';
  const c = coverage || {};
  const fmt = (n) => n.toLocaleString('en-US');
  if (c.sampled && c.sampled.length) {
    const list = c.sampled.slice(0, 3).map((s) => `${fmt(s.kept)} of ${fmt(s.total)} rows in ${s.sel}`).join('; ');
    findings.push({
      rule: 'coverage', level, where: 'page',
      message: `long lists were sampled: checked ${list}${c.sampled.length > 3 ? '; ...' : ''} (first 40, 10 spread through, last 10). ${fmt(c.sampledElements)} element(s) in the other rows were not measured. Pass --no-sample to check all rows (still at most 20,000 elements)`,
    });
  }
  if (c.overCap) {
    findings.push({ rule: 'coverage', level, where: 'page', message: `${fmt(c.overCap)} element(s) past the first 20,000 were not measured` });
  }
  const f = c.focus;
  if (f) {
    for (const fr of f.frames || []) {
      const what = fr.kind === 'shadow' ? 'a closed shadow root' : 'a frame from another origin';
      findings.push({ rule: 'coverage', level, where: fr.sel, message: `focus styles inside ${fr.sel} were not checked: it is ${what}, so ${fr.presses} Tab stop(s) in it can't be looked into` });
    }
    if (f.ended === 'error') {
      findings.push({ rule: 'coverage', level, where: 'page', message: `the Tab walk stopped after ${f.stops} stop(s) because of an error (${f.error}); later controls were not checked for a focus style` });
    } else if (f.ended === 'limit' && strict) {
      findings.push({ rule: 'coverage', level, where: 'page', message: `the Tab walk stopped at its limit of ${f.stops} stops; later controls were not checked for a focus style` });
    }
  }
  if (strict && contrastSkipped) {
    findings.push({ rule: 'coverage', level, where: 'page', message: `${fmt(contrastSkipped)} text element(s) sit on an image or an unreadable colour, so their contrast was not measured` });
  }
  return findings;
}

// ---------------------------------------------------------------- states

export const STATE_NAMES = {
  empty: 'no records yet (first use, or a filter that matches nothing)',
  loading: 'data on its way (skeleton in the shape of the content)',
  error: 'the request failed (what broke and what to do)',
  one: 'exactly one record',
  many: 'a lot of records (hundreds or more: pagination, sticky header, counts)',
  invalid: 'a form submitted with errors (inline messages next to the fields)',
};

export function requiredStates(dataRegions, forms) {
  const need = new Set();
  if (dataRegions.length) ['empty', 'loading', 'error', 'one', 'many'].forEach((s) => need.add(s));
  if (forms.length) need.add('invalid');
  return [...need];
}

/**
 * @param manifest  parsed states file or null
 * @param base      probe data for the default state
 * @param fingerprints  { stateName: fingerprint } including 'default'
 */
export function checkStates(manifest, base, fingerprints) {
  const findings = [];
  const need = requiredStates(base.dataRegions, base.forms);
  const regions = [...base.dataRegions.map((d) => d.sel), ...base.forms.map((f) => f.sel)].slice(0, 3).join('; ');
  if (!manifest) {
    if (need.length) {
      findings.push({
        rule: 'states',
        level: 'warn',
        where: regions,
        message: `no states file, so only the default state was checked. This screen needs: ${need.join(', ')}. Pass --states <file.json> (see skills/app-taste/references/states.md)`,
      });
    }
    return findings;
  }
  const declared = manifest.states || {};
  for (const s of need) {
    const v = declared[s];
    if (v === undefined) {
      findings.push({ rule: 'states', level: 'fail', where: regions, message: `missing state "${s}": ${STATE_NAMES[s]}` });
    } else if (v && typeof v === 'object' && v.skip !== undefined) {
      if (!String(v.skip).trim()) {
        findings.push({ rule: 'states', level: 'fail', where: 'states file', message: `state "${s}" is skipped without a reason` });
      }
    }
  }
  for (const [name, fp] of Object.entries(fingerprints)) {
    if (name === 'default') continue;
    if (fp && fp === fingerprints.default) {
      findings.push({ rule: 'states', level: 'fail', where: `state "${name}"`, message: `state "${name}" shows exactly the same content as the default; the state switch isn't working` });
    }
  }
  return findings;
}

// ---------------------------------------------------------------- all static rules for one snapshot

export function evaluateSnapshot(data) {
  const contrast = checkContrast([...data.texts, ...(data.controlTexts || [])], data.canvas);
  return {
    findings: [
      ...contrast.findings,
      ...checkTargets(data.targets, data.viewport.w),
      ...checkOverflow([...data.texts, ...(data.clipBoxes || [])]),
      ...checkHorizontal(data.doc, data.offRight, data.viewport, data.offscreenRight),
      ...checkSpacing(data.spacing),
      ...checkType(data.texts, data.fontFamilies),
      ...checkPalette(data.colors),
      ...checkTells(data),
      ...checkA11y(data),
    ],
    contrastSkipped: contrast.skipped,
  };
}

/** Findings that appear in `after` but not in `before`, matched by rule and element. */
export function newFindings(before, after) {
  const key = (f) => f.rule + '|' + f.where;
  const had = new Set(before.map(key));
  return after.filter((f) => !had.has(key(f)));
}
