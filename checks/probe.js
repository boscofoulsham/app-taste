// Runs INSIDE the page via Playwright's page.evaluate(). It must stay
// self-contained: Playwright serialises the function source, so it cannot
// reference anything outside its own body. It only measures and returns raw
// data; every judgement (thresholds, pass/fail) lives in rules.js so it can be
// unit-tested without a browser.
//
// Playwright evaluate docs: https://playwright.dev/docs/api/class-page#page-evaluate

export function probe(options) {
  const opts = options || {};
  const MAX_ELEMENTS = opts.maxElements || 4000;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const doc = document.documentElement;

  const INTERACTIVE_SEL = [
    'a[href]', 'button', 'input:not([type="hidden"])', 'select', 'textarea', 'summary',
    '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]', '[role="switch"]',
    '[role="tab"]', '[role="menuitem"]', '[role="option"]', '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  function cssEscape(s) {
    return window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function sel(el) {
    if (!el || el.nodeType !== 1) return '';
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++) {
      if (cur === document.body || cur === doc) break;
      let part = cur.tagName.toLowerCase();
      if (cur.id && !/^\d/.test(cur.id)) {
        parts.unshift(part + '#' + cssEscape(cur.id));
        break;
      }
      const cls = Array.from(cur.classList).filter((c) => c.length < 30 && !/\d{3,}/.test(c)).slice(0, 2);
      if (cls.length) part += '.' + cls.map(cssEscape).join('.');
      const parent = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (same.length > 1 && !cls.length) part += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      cur = cur.parentElement;
    }
    return parts.join(' > ') || el.tagName.toLowerCase();
  }

  const styleCache = new Map();
  function cs(el) {
    let s = styleCache.get(el);
    if (!s) {
      s = getComputedStyle(el);
      styleCache.set(el, s);
    }
    return s;
  }

  function visible(el) {
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    if (el.closest('[aria-hidden="true"]')) return false;
    return true;
  }

  function isScreenReaderOnly(el) {
    const r = el.getBoundingClientRect();
    if (r.width <= 2 && r.height <= 2) return true;
    const s = cs(el);
    if (s.clipPath && s.clipPath.includes('inset(50%')) return true;
    if (s.clip && s.clip.startsWith('rect(0')) return true;
    return false;
  }

  function directText(el) {
    let t = '';
    for (const n of el.childNodes) if (n.nodeType === 3) t += n.nodeValue;
    return t.replace(/\s+/g, ' ').trim();
  }

  function rectOf(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left + window.scrollX, y: r.top + window.scrollY, w: r.width, h: r.height };
  }

  function isDisabled(el) {
    return !!el.closest('[disabled],[aria-disabled="true"],fieldset[disabled]');
  }

  function bgLayers(el) {
    // Walk outwards collecting background colours until an opaque layer or the root.
    const layers = [];
    let opacity = 1;
    let image = null;
    let imageBase = null;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const s = cs(cur);
      opacity *= parseFloat(s.opacity || '1');
      if (s.backgroundImage && s.backgroundImage !== 'none') {
        image = s.backgroundImage;
        imageBase = s.backgroundColor; // painted under the image
        break;
      }
      const c = s.backgroundColor;
      layers.push(c);
      const m = c.match(/rgba?\(([^)]+)\)/);
      if (m) {
        const parts = m[1].split(/[\s,/]+/).filter(Boolean);
        const a = parts.length > 3 ? parseFloat(parts[3]) : 1;
        if (a >= 1) break;
      } else if (c !== 'transparent' && !c.includes('/')) {
        break; // an opaque colour in another syntax
      }
      cur = cur.parentElement;
    }
    return { layers, image, imageBase, opacity };
  }

  function accessibleName(el) {
    const label = el.getAttribute('aria-label');
    if (label && label.trim()) return label.trim();
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean)
        .map((n) => n.textContent.trim()).join(' ').trim();
      if (t) return t;
    }
    if (el.labels && el.labels.length) {
      const t = Array.from(el.labels).map((l) => l.textContent.trim()).join(' ').trim();
      if (t) return t;
    }
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' && ['submit', 'button', 'reset'].includes(el.type) && el.value) return el.value;
    if (tag === 'input' && el.type === 'image' && el.alt) return el.alt;
    if (!['input', 'select', 'textarea'].includes(tag)) {
      const t = (el.innerText || el.textContent || '').trim();
      if (t) return t;
      const img = el.querySelector('img[alt]:not([alt=""])');
      if (img) return img.alt;
      const svgT = el.querySelector('svg title, svg[aria-label]');
      if (svgT) return svgT.getAttribute('aria-label') || svgT.textContent.trim();
    }
    const title = el.getAttribute('title');
    if (title && title.trim()) return title.trim();
    return '';
  }

  const all = Array.from(document.body ? document.body.querySelectorAll('*') : []).slice(0, MAX_ELEMENTS);
  const vis = all.filter((el) => !['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'HEAD', 'META', 'LINK'].includes(el.tagName) && visible(el));

  const out = {
    viewport: { w: vw, h: vh },
    doc: {
      scrollWidth: Math.max(doc.scrollWidth, document.body ? document.body.scrollWidth : 0),
      clientWidth: doc.clientWidth,
      height: doc.scrollHeight,
      lang: doc.getAttribute('lang') || '',
      rootOverflowX: cs(doc).overflowX,
      bodyOverflowX: document.body ? cs(document.body).overflowX : 'visible',
    },
    texts: [],
    targets: [],
    unnamedControls: [],
    unnamedButtons: [],
    imagesNoAlt: [],
    spacing: [],
    colors: { text: {}, bg: {}, border: {} },
    gradients: [],
    shadows: [],
    emoji: [],
    cardGroups: [],
    placeholders: [],
    pointerNonInteractive: [],
    offRight: [],
    offscreenRight: [],
    dataRegions: [],
    forms: [],
    positiveTabindex: [],
    fontFamilies: {},
    bodyText: '',
  };

  // ---- text elements: contrast, sizes, alignment, overflow ----
  for (const el of vis) {
    const t = directText(el);
    if (!t) continue;
    if (isScreenReaderOnly(el)) continue;
    const s = cs(el);
    const fontSize = parseFloat(s.fontSize);
    const bg = bgLayers(el);
    const textOverflow = s.textOverflow;
    out.texts.push({
      sel: sel(el),
      tag: el.tagName.toLowerCase(),
      text: t.slice(0, 60),
      chars: t.length,
      color: s.color,
      bgLayers: bg.layers,
      bgImage: bg.image,
      bgImageBase: bg.imageBase,
      opacity: bg.opacity,
      fontSize,
      fontWeight: s.fontWeight,
      fontFamily: s.fontFamily,
      textAlign: s.textAlign,
      display: s.display,
      disabled: isDisabled(el),
      hasTitle: !!el.closest('[title]') || !!el.getAttribute('aria-label'),
      box: { w: Math.round(el.getBoundingClientRect().width), h: Math.round(el.getBoundingClientRect().height) },
      lineHeight: parseFloat(s.lineHeight) || fontSize * 1.2,
      longestWord: Math.max(...t.split(/\s+/).map((w) => w.length)),
      textShare: t.length / Math.max(1, (el.textContent || '').replace(/\s+/g, ' ').trim().length),
      overflow: {
        sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight,
        ox: s.overflowX, oy: s.overflowY, textOverflow, lineClamp: s.webkitLineClamp || 'none',
        whiteSpace: s.whiteSpace,
      },
    });
    out.colors.text[s.color] = (out.colors.text[s.color] || 0) + 1;
    const fam = (s.fontFamily.split(',')[0] || '').replace(/["']/g, '').trim().toLowerCase();
    if (fam) out.fontFamilies[fam] = (out.fontFamilies[fam] || 0) + 1;
  }

  // ---- colours, spacing, gradients, shadows, pointer cursor ----
  const vArea = vw * vh;
  for (const el of vis) {
    const s = cs(el);
    if (s.backgroundColor && s.backgroundColor !== 'rgba(0, 0, 0, 0)' && s.backgroundColor !== 'transparent') {
      out.colors.bg[s.backgroundColor] = (out.colors.bg[s.backgroundColor] || 0) + 1;
    }
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
      if (parseFloat(s['border' + side + 'Width']) > 0 && s['border' + side + 'Style'] !== 'none') {
        const c = s['border' + side + 'Color'];
        out.colors.border[c] = (out.colors.border[c] || 0) + 1;
        break;
      }
    }
    const tag = el.tagName.toLowerCase();
    const isToggle = tag === 'input' && (el.type === 'checkbox' || el.type === 'radio');
    if (!isToggle) {
      const props = ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'marginTop', 'marginBottom'];
      if (/flex|grid/.test(s.display)) props.push('rowGap', 'columnGap');
      for (const p of props) {
        const v = parseFloat(s[p]);
        if (v > 0 && Number.isFinite(v)) out.spacing.push({ v, prop: p, sel: sel(el) });
      }
    }
    if (s.backgroundImage && s.backgroundImage.includes('gradient')) {
      const r = el.getBoundingClientRect();
      const clipText = (s.webkitBackgroundClip || s.backgroundClip || '') === 'text';
      out.gradients.push({ sel: sel(el), areaFrac: (r.width * r.height) / vArea, image: s.backgroundImage.slice(0, 200), isText: clipText });
    }
    if (s.boxShadow && s.boxShadow !== 'none') {
      const noColor = s.boxShadow.replace(/rgba?\([^)]*\)|color\([^)]*\)|#[0-9a-f]+/gi, '');
      let maxBlur = 0;
      for (const part of noColor.split(',')) {
        if (/inset/.test(part)) continue;
        const nums = (part.match(/-?[\d.]+px/g) || []).map(parseFloat);
        if (nums.length >= 3) maxBlur = Math.max(maxBlur, nums[2]);
      }
      const overlay = /fixed|absolute|sticky/.test(s.position) ||
        !!el.closest('dialog,[role="dialog"],[role="menu"],[role="listbox"],[role="tooltip"],[popover]');
      if (maxBlur > 0) out.shadows.push({ sel: sel(el), blur: maxBlur, overlay });
    }
    if (s.cursor === 'pointer' && !el.matches(INTERACTIVE_SEL) && !el.closest(INTERACTIVE_SEL.replace(/\[tabindex\]:not\(\[tabindex="-1"\]\)/, '[tabindex]')) && !el.closest('label')) {
      const parent = el.parentElement;
      if (!parent || cs(parent).cursor !== 'pointer') out.pointerNonInteractive.push({ sel: sel(el), text: (el.innerText || '').trim().slice(0, 40) });
    }
    const ti = el.getAttribute('tabindex');
    if (ti && parseInt(ti, 10) > 0) out.positiveTabindex.push({ sel: sel(el) });
  }

  // The page background itself (html/body) is not in the element list above.
  for (const root of [doc, document.body]) {
    if (!root) continue;
    const bi = cs(root).backgroundImage;
    if (bi && bi.includes('gradient')) out.gradients.push({ sel: root.tagName.toLowerCase(), areaFrac: 1, image: bi.slice(0, 200), isText: false });
  }

  // ---- content cut off or pushed past the right edge ----
  function scrollsOrClipsX(el) {
    let cur = el.parentElement;
    while (cur && cur !== document.body && cur !== doc) {
      const ox = cs(cur).overflowX;
      if (ox !== 'visible') return true;
      cur = cur.parentElement;
    }
    return false;
  }
  for (const el of vis) {
    const r = el.getBoundingClientRect();
    if (r.right > vw + 1 && r.left < vw && r.width > 0) {
      if (cs(el).position === 'fixed') continue;
      if (scrollsOrClipsX(el)) continue;
      const parent = el.parentElement;
      const pr = parent && parent !== document.body ? parent.getBoundingClientRect() : null;
      // Report the outermost offender only.
      if (pr && pr.right > vw + 1 && !scrollsOrClipsX(parent)) continue;
      out.offRight.push({ sel: sel(el), right: Math.round(r.right), width: Math.round(r.width) });
    } else if (r.left >= vw && r.width > 0 && cs(el).position !== 'fixed' && !scrollsOrClipsX(el)) {
      // Entirely past the right edge: usually an absolutely positioned element that escaped
      // its scroll container. Only used to name a culprit when the page scrolls sideways.
      if (out.offscreenRight.length < 5) out.offscreenRight.push({ sel: sel(el), right: Math.round(r.right), width: Math.round(r.width) });
    }
  }

  // ---- interactive targets and accessible names ----
  const interactive = Array.from(document.querySelectorAll(INTERACTIVE_SEL)).filter(visible);
  for (const el of interactive) {
    const tag = el.tagName.toLowerCase();
    const s = cs(el);
    let r = el.getBoundingClientRect();
    const isToggle = tag === 'input' && (el.type === 'checkbox' || el.type === 'radio');
    if (isToggle && el.labels && el.labels.length) {
      // Clicking the label toggles the input, so the label is part of the target.
      const lr = el.labels[0].getBoundingClientRect();
      if (lr.width > 0) {
        const x1 = Math.min(r.left, lr.left);
        const y1 = Math.min(r.top, lr.top);
        const x2 = Math.max(r.right, lr.right);
        const y2 = Math.max(r.bottom, lr.bottom);
        r = { left: x1, top: y1, width: x2 - x1, height: y2 - y1 };
      }
    } else if (isScreenReaderOnly(el)) {
      continue;
    }
    let inline = false;
    if (s.display === 'inline' && el.parentElement) {
      const pText = (el.parentElement.textContent || '').trim().length;
      const own = (el.textContent || '').trim().length;
      inline = pText > own + 3;
    }
    out.targets.push({
      sel: sel(el), tag, role: el.getAttribute('role') || '',
      x: r.left + window.scrollX, y: r.top + window.scrollY, w: r.width, h: r.height,
      inline, disabled: isDisabled(el),
    });

    const isField = ['input', 'select', 'textarea'].includes(tag) && !['submit', 'button', 'reset', 'image'].includes(el.type);
    const name = accessibleName(el);
    if (isField && !name) {
      out.unnamedControls.push({ sel: sel(el), placeholder: el.getAttribute('placeholder') || '' });
    } else if (!isField && !name) {
      out.unnamedButtons.push({ sel: sel(el), tag });
    }
  }
  for (const img of Array.from(document.querySelectorAll('img')).filter(visible)) {
    if (!img.hasAttribute('alt')) out.imagesNoAlt.push({ sel: sel(img), src: (img.getAttribute('src') || '').slice(0, 60) });
  }

  // ---- emoji used as icons in UI labels ----
  const EMOJI = /(?![©®™←-⇿])\p{Extended_Pictographic}/u;
  for (const el of vis) {
    if (!el.matches('h1,h2,h3,h4,h5,h6,th,label,button,legend,summary,dt,[role="tab"],nav a,a,li,span,div,p')) continue;
    const t = directText(el);
    if (t && EMOJI.test(t)) {
      if (!el.matches('h1,h2,h3,h4,h5,h6,th,label,button,legend,summary,dt,[role="tab"],nav a,a') && t.length > 4 && !/^\S{1,3}$/.test(t)) {
        // Body sentences with an emoji are copy, not chrome; only flag short icon-like uses there.
        continue;
      }
      out.emoji.push({ sel: sel(el), text: t.slice(0, 40) });
    }
  }

  // ---- identical icon cards (the "three feature cards" pattern) ----
  for (const el of vis) {
    const kids = Array.from(el.children).filter(visible);
    if (kids.length < 3 || kids.length > 4) continue;
    const tag0 = kids[0].tagName;
    if (!kids.every((k) => k.tagName === tag0)) continue;
    const r0 = kids[0].getBoundingClientRect();
    if (r0.width < 120) continue;
    const sameSize = kids.every((k) => {
      const r = k.getBoundingClientRect();
      return Math.abs(r.width - r0.width) <= 4 && Math.abs(r.height - r0.height) <= 24;
    });
    if (!sameSize) continue;
    const sig = (k) => Array.from(k.children).map((c) => c.tagName).join(',');
    if (!kids.every((k) => sig(k) === sig(kids[0]))) continue;
    const looksLikeFeatureCard = kids.every((k) => {
      const heading = k.querySelector('h2,h3,h4,h5,strong');
      const words = (k.innerText || '').trim().split(/\s+/).length;
      const first = k.firstElementChild;
      let icon = false;
      if (first && first !== heading) {
        const fr = first.getBoundingClientRect();
        const ft = (first.innerText || '').trim();
        icon = first.matches('svg,img,i') || !!first.querySelector('svg,img') ||
          (fr.width <= 72 && fr.height <= 72 && (ft.length <= 3));
      }
      return heading && icon && words >= 6;
    });
    if (looksLikeFeatureCard) out.cardGroups.push({ sel: sel(el), count: kids.length });
  }

  // ---- data regions and forms (for the states checklist) ----
  const chrome = 'nav,header,footer,[role="navigation"],[role="menu"],[role="tablist"],[role="menubar"]';
  for (const t of Array.from(document.querySelectorAll('table,[role="grid"],[role="table"]')).filter(visible)) {
    const rows = t.querySelectorAll('tbody tr, [role="row"]').length;
    out.dataRegions.push({ sel: sel(t), kind: 'table', rows });
  }
  for (const l of Array.from(document.querySelectorAll('ul,ol,[role="list"],[role="feed"]')).filter(visible)) {
    if (l.closest(chrome) || l.closest('table')) continue;
    const items = Array.from(l.children).filter((c) => c.tagName === 'LI' || c.getAttribute('role') === 'listitem' || c.tagName === 'ARTICLE');
    if (items.length < 3) continue;
    // A list of plain links is navigation, not data.
    const allLinks = items.every((i) => i.children.length === 1 && i.firstElementChild && i.firstElementChild.tagName === 'A');
    if (allLinks) continue;
    out.dataRegions.push({ sel: sel(l), kind: 'list', rows: items.length });
  }
  for (const f of Array.from(document.querySelectorAll('form')).filter(visible)) {
    const fields = f.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]),select,textarea').length;
    if (fields > 0) out.forms.push({ sel: sel(f), fields });
  }

  // ---- placeholder data ----
  const body = document.body ? document.body.innerText || '' : '';
  out.bodyText = body.slice(0, 20000);
  const PLACEHOLDER = [
    [/lorem ipsum|dolor sit amet|consectetur adipiscing/i, 'lorem ipsum'],
    [/\b(john|jane) doe\b/i, 'John/Jane Doe'],
    [/\b(item|user|product|project|customer|row) [1-9]\b/i, 'numbered stand-ins like "Item 1"'],
    [/\btest@test\.|\bfoo@|\buser@example\./i, 'stand-in email'],
    [/\b(xxx|TBD|TODO)\b/, 'TODO/TBD/xxx text'],
  ];
  for (const [re, label] of PLACEHOLDER) {
    const m = body.match(re);
    if (m) out.placeholders.push({ label, sample: m[0] });
  }

  return out;
}

/**
 * Stress test helper, also runs in the page: makes realistic text much longer
 * (names, labels, cell values, headings, buttons) so we can see what breaks
 * when a customer is called "Maximilian Featherstonehaugh-Vandersteen" or an
 * invoice line is a full sentence.
 */
export function lengthenText() {
  const targets = document.querySelectorAll('td,th,li,label,button,a,h1,h2,h3,h4,dt,dd,p,span,strong,option,legend');
  let changed = 0;
  for (const el of targets) {
    for (const n of Array.from(el.childNodes)) {
      if (n.nodeType !== 3) continue;
      const t = n.nodeValue.trim();
      if (t.length < 2 || el.closest('script,style')) continue;
      if (/^[\d\s.,:%$€£+-]+$/.test(t)) {
        // Figures get bigger, not longer sentences: $1,284.50 becomes $1,284.5000000.
        n.nodeValue = n.nodeValue.replace(t, t + '00000');
      } else if (el.matches('td,dd')) {
        // Data cells also get one long unbroken value, the way an email address or ID behaves.
        const token = (t.replace(/[^A-Za-z0-9]/g, '').toLowerCase() + 'abcdefghijklmnopqrstuvwxyz').slice(0, 18);
        n.nodeValue = n.nodeValue.replace(t, t + ' ' + t + ' ' + token + '@' + token + '.com');
      } else {
        // Everything else: three times as long, breakable at spaces.
        n.nodeValue = n.nodeValue.replace(t, t + ' ' + t + ' ' + t);
      }
      changed++;
    }
  }
  return changed;
}

/** Fingerprint of what the page shows, used to tell whether a state URL changed anything. */
export function contentFingerprint() {
  const t = (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').trim();
  let h = 0;
  for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0;
  return String(h) + ':' + t.length;
}

/**
 * Called right after a real Tab key press. Records the focused element's
 * styles, blurs it, records them again, then puts focus back so the next Tab
 * continues from the same place. If nothing differs, there is no visible focus
 * indicator. The parent is included because some designs ring the wrapper
 * (:focus-within).
 */
export function focusProbe() {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return null;
  // Mark each element we visit so we know when Tab has wrapped around, even if
  // two elements look the same (e.g. two unlabelled inputs).
  if (el.hasAttribute('data-app-taste-focus')) return { wrapped: true };
  el.setAttribute('data-app-taste-focus', '');
  function snap(node) {
    if (!node || node.nodeType !== 1) return '';
    const s = getComputedStyle(node);
    // Only count what can be seen: Chrome's own stylesheet changes outline-offset on
    // focused links even when the outline is "none", which is invisible.
    const outline = s.outlineStyle === 'none' || parseFloat(s.outlineWidth) === 0
      ? 'none' : [s.outlineStyle, s.outlineWidth, s.outlineColor, s.outlineOffset].join(' ');
    const border = ['Top', 'Right', 'Bottom', 'Left'].map((d) =>
      s['border' + d + 'Style'] === 'none' || parseFloat(s['border' + d + 'Width']) === 0
        ? 'none' : s['border' + d + 'Width'] + ' ' + s['border' + d + 'Color']).join(',');
    return [outline, s.boxShadow, border, s.backgroundColor, s.backgroundImage, s.color, s.textDecorationLine].join('|');
  }
  function label(node) {
    let t = node.tagName.toLowerCase();
    if (node.id) return t + '#' + node.id;
    const cls = Array.from(node.classList).slice(0, 2);
    if (cls.length) t += '.' + cls.join('.');
    const field = /^(INPUT|SELECT|TEXTAREA)$/.test(node.tagName);
    const raw = field
      ? node.getAttribute('aria-label') || node.getAttribute('placeholder') || node.getAttribute('name') || ''
      : node.innerText || node.getAttribute('aria-label') || '';
    const txt = raw.replace(/\s+/g, ' ').trim().slice(0, 30);
    return txt ? t + ' "' + txt + '"' : t;
  }
  const s = getComputedStyle(el);
  const autoOutline = s.outlineStyle === 'auto' && parseFloat(s.outlineWidth) > 0;
  const focused = snap(el) + '//' + snap(el.parentElement);
  el.blur();
  const plain = snap(el) + '//' + snap(el.parentElement);
  el.focus({ preventScroll: true });
  return { sel: label(el), changed: focused !== plain, autoOutline };
}
