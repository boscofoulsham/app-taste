// Turns raw measurements from probe.js into findings. Pure functions: every
// threshold lives here so it can be unit-tested without a browser.
//
// A finding is { rule, level: 'fail' | 'warn', where, message }.
// 'fail' = measurable and almost always wrong (contrast, clipped text, no label).
// 'warn' = a judgement call the agent should fix or explain.

import {
  parseColor, flatten, flattenOnto, over, contrastRatio, requiredRatio, toHex,
  isChromatic, hueFamily, gradientColors,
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

export function checkContrast(texts) {
  const findings = [];
  let skipped = 0;
  for (const t of texts) {
    if (t.disabled) continue; // WCAG 1.4.3 exempts inactive UI components
    const fg0 = parseColor(t.color);
    if (!fg0) { skipped++; continue; }
    let backgrounds;
    if (t.bgImage) {
      const stops = gradientColors(t.bgImage);
      if (!stops.length) { skipped++; continue; } // a photo or url(): can't measure honestly
      // The gradient owner's background colour sits under the image; the layers
      // between the text and the gradient owner sit on top of it.
      const white = { r: 255, g: 255, b: 255, a: 1 };
      const ownerBase = flattenOnto([parseColor(t.bgImageBase) || { r: 0, g: 0, b: 0, a: 0 }], white);
      const inner = t.bgLayers.map(parseColor);
      if (inner.some((l) => l === null)) { skipped++; continue; }
      backgrounds = stops.map((c) => flattenOnto(inner, over(c, ownerBase)));
    } else {
      const layers = t.bgLayers.map(parseColor);
      if (layers.some((l) => l === null)) { skipped++; continue; }
      backgrounds = [flatten(layers)];
    }
    let worst = Infinity;
    let worstBg = null;
    let worstFg = null;
    for (const bg of backgrounds) {
      const fgA = { ...fg0, a: fg0.a * (t.opacity ?? 1) };
      const fg = over(fgA, bg);
      const r = contrastRatio(fg, bg);
      if (r < worst) { worst = r; worstBg = bg; worstFg = fg; }
    }
    const need = requiredRatio(t.fontSize, t.fontWeight);
    // Round to 2dp before comparing, as contrast checkers do, so 4.499 doesn't fail on noise.
    if (Math.round(worst * 100) / 100 < need) {
      findings.push({
        rule: 'contrast',
        level: 'fail',
        where: t.sel,
        message: `"${t.text}" is ${toHex(worstFg)} on ${toHex(worstBg)} = ${worst.toFixed(2)}:1, needs ${need}:1`,
      });
    }
  }
  return { findings, skipped };
}

// ---------------------------------------------------------------- targets

function distToRect(cx, cy, r) {
  const dx = Math.max(r.x - cx, 0, cx - (r.x + r.w));
  const dy = Math.max(r.y - cy, 0, cy - (r.y + r.h));
  return Math.hypot(dx, dy);
}

export function checkTargets(targets, viewportWidth) {
  const findings = [];
  const T = THRESHOLDS.minTarget;
  const live = targets.filter((t) => !t.inline && !t.disabled && t.w > 0 && t.h > 0);
  const under = live.filter((t) => t.w < T || t.h < T);
  for (const t of under) {
    const cx = t.x + t.w / 2;
    const cy = t.y + t.h / 2;
    let crowded = false;
    for (const o of live) {
      if (o === t) continue;
      // Containment means a nested target (e.g. an icon button inside a row link): skip.
      if (distToRect(cx, cy, o) < T / 2) { crowded = true; break; }
      if (o.w < T || o.h < T) {
        const ocx = o.x + o.w / 2;
        const ocy = o.y + o.h / 2;
        if (Math.hypot(cx - ocx, cy - ocy) < T) { crowded = true; break; }
      }
    }
    if (crowded) {
      findings.push({
        rule: 'tap-target',
        level: 'fail',
        where: t.sel,
        message: `${Math.round(t.w)}x${Math.round(t.h)}px with neighbours too close; make it at least ${T}x${T}px or space it out (WCAG 2.5.8)`,
      });
    }
  }
  if (viewportWidth <= THRESHOLDS.mobileMaxWidth) {
    const small = live.filter((t) => Math.min(t.w, t.h) < THRESHOLDS.touchTarget && (t.w >= T && t.h >= T) && t.tag !== 'a');
    if (small.length) {
      findings.push({
        rule: 'touch-size',
        level: 'warn',
        where: small.slice(0, 3).map((t) => t.sel).join(', '),
        message: `${small.length} control(s) are under ${THRESHOLDS.touchTarget}px on a phone (smallest ${Math.round(Math.min(...small.map((t) => Math.min(t.w, t.h))))}px)`,
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------- overflow

export function checkOverflow(texts) {
  const findings = [];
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
    if (wide && clipsX && o.textOverflow !== 'ellipsis') {
      findings.push({ rule: 'text-clipped', level: 'fail', where: t.sel, message: `"${t.text}" is cut off (${o.sw}px of text in a ${o.cw}px box, no ellipsis)` });
    } else if (wide && clipsX && o.textOverflow === 'ellipsis' && !t.hasTitle) {
      findings.push({ rule: 'truncated-no-title', level: 'warn', where: t.sel, message: `"${t.text}" is truncated with an ellipsis but has no title or tooltip to read the rest` });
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
  return findings;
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
      findings.push({ rule: 'gradient', level: 'warn', where: g.sel, message: 'gradient-filled text; use one solid ink colour' });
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

export function checkFocus(results) {
  const findings = [];
  for (const r of results) {
    if (!r) continue;
    if (!r.changed && !r.autoOutline) {
      findings.push({ rule: 'focus', level: 'fail', where: r.sel, message: 'no visible focus style when reached with Tab' });
    }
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
  const contrast = checkContrast(data.texts);
  return {
    findings: [
      ...contrast.findings,
      ...checkTargets(data.targets, data.viewport.w),
      ...checkOverflow(data.texts),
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
