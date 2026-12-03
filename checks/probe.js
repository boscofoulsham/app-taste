// Runs INSIDE the page via Playwright's page.evaluate(). It must stay
// self-contained: Playwright serialises the function source, so it cannot
// reference anything outside its own body. It only measures and returns raw
// data; every judgement (thresholds, pass/fail) lives in rules.js so it can be
// unit-tested without a browser.
//
// Playwright evaluate docs: https://playwright.dev/docs/api/class-page#page-evaluate

export function probe(options) {
  const opts = options || {};
  // No silent cap: very long repeated lists are sampled (and reported), and if a page is
  // still bigger than this after sampling, the report says how many elements were skipped.
  const MAX_ELEMENTS = opts.maxElements || 20000;
  // Rows of a long table or list share their markup, so measuring a sample finds the same
  // problems. Keep the first 40, 10 spread through the middle and the last 10.
  const SAMPLE_OVER = opts.sample === false ? Infinity : (opts.sampleOver || 100);
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const doc = document.documentElement;

  const INTERACTIVE_SEL = [
    'a[href]', 'button', 'input:not([type="hidden"])', 'select', 'textarea', 'summary',
    '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]', '[role="switch"]',
    '[role="tab"]', '[role="menuitem"]', '[role="option"]', '[tabindex]:not([tabindex="-1"])',
  ].join(',');
  const WIDGET_SEL = INTERACTIVE_SEL.replace(',[tabindex]:not([tabindex="-1"])', '');
  // Roles that make an element something you click. An element matched only because of
  // tabindex="0" with any other role (or none) is a keyboard stop, e.g. the recommended
  // scrollable table region (axe "scrollable-region-focusable"), not a pointer target.
  const LEAF_ROLES = ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'option', 'slider', 'spinbutton', 'textbox', 'searchbox', 'combobox', 'treeitem', 'gridcell', 'scrollbar'];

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
      if (parent && !cls.length) {
        const nth = nthOfType(cur);
        if (nth.count > 1) part += ':nth-of-type(' + nth.index + ')';
      }
      parts.unshift(part);
      cur = cur.parentElement;
    }
    return parts.join(' > ') || el.tagName.toLowerCase();
  }

  // Index of each child among same-tag siblings, computed once per parent (a 5,000-row
  // tbody would otherwise cost 5,000 sibling scans per row).
  const nthCache = new Map();
  function nthOfType(el) {
    const parent = el.parentElement;
    let m = nthCache.get(parent);
    if (!m) {
      m = { idx: new Map(), counts: new Map() };
      for (const c of parent.children) {
        const n = (m.counts.get(c.tagName) || 0) + 1;
        m.counts.set(c.tagName, n);
        m.idx.set(c, n);
      }
      nthCache.set(parent, m);
    }
    return { index: m.idx.get(el), count: m.counts.get(el.tagName) };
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

  function alphaOf(c) {
    if (!c || c === 'transparent') return 0;
    const slash = c.lastIndexOf('/');
    if (slash > -1) {
      const v = c.slice(slash + 1).replace(')', '').trim();
      return v.endsWith('%') ? parseFloat(v) / 100 : parseFloat(v);
    }
    const m = c.match(/^rgba\(([^)]+)\)/);
    if (m) {
      const parts = m[1].split(/[\s,]+/).filter(Boolean);
      return parts.length > 3 ? parseFloat(parts[3]) : 1;
    }
    return 1;
  }

  /**
   * Everything that paints behind the text, from the element out to <html>: each
   * element's background colour, background image and opacity. Opacity on any ancestor
   * fades the whole group onto what is behind it, so the walk can't stop at the first
   * opaque background; it stops at the first opaque background outside the outermost
   * translucent ancestor. A background-clip:text owner is the text's ink, not a backdrop.
   */
  function bgStack(el) {
    const all = [];
    let fill = null;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const s = cs(cur);
      const image = s.backgroundImage && s.backgroundImage !== 'none' ? s.backgroundImage : null;
      const opacity = parseFloat(s.opacity || '1');
      if (!fill && (s.webkitBackgroundClip === 'text' || s.backgroundClip === 'text')) {
        fill = { image, bg: s.backgroundColor };
        all.push({ bg: 'transparent', image: null, opacity });
        continue;
      }
      all.push({ bg: s.backgroundColor, image, opacity });
    }
    let outerFade = -1;
    for (let i = 0; i < all.length; i++) if (all[i].opacity < 1) outerFade = i;
    let end = all.length;
    for (let i = outerFade + 1; i < all.length; i++) {
      if (alphaOf(all[i].bg) >= 1) { end = i + 1; break; }
    }
    return { stack: all.slice(0, end), fill };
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

  // ---- which elements to measure: everything, except rows sampled out of long repeats ----
  const sampledOut = new Set();
  const sampled = [];
  if (document.body && SAMPLE_OVER !== Infinity) {
    for (const parent of document.body.querySelectorAll('*')) {
      const kids = parent.children;
      if (kids.length <= SAMPLE_OVER) continue;
      const tag = kids[0].tagName;
      let same = 0;
      for (const k of kids) if (k.tagName === tag) same++;
      if (same < kids.length * 0.9) continue; // not a repeat of one row shape
      const keep = new Set();
      for (let i = 0; i < 40; i++) keep.add(i);
      for (let i = kids.length - 10; i < kids.length; i++) keep.add(i);
      for (let j = 1; j <= 10; j++) keep.add(Math.floor((j * (kids.length - 50)) / 11) + 40);
      let skippedEls = 0;
      for (let i = 0; i < kids.length; i++) {
        if (keep.has(i)) continue;
        sampledOut.add(kids[i]);
        skippedEls += 1 + kids[i].getElementsByTagName('*').length;
      }
      sampled.push({ sel: sel(parent), kept: keep.size, total: kids.length, elements: skippedEls });
    }
  }
  const all = [];
  let overCap = 0;
  if (document.body) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {
      acceptNode: (n) => (sampledOut.has(n) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (all.length < MAX_ELEMENTS) all.push(n);
      else overCap++;
    }
  }
  const measured = new Set(all);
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
    coverage: {
      elements: all.length,
      sampled,
      sampledElements: sampled.reduce((n, x) => n + x.elements, 0),
      overCap,
    },
    texts: [],
    clipBoxes: [],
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

  function hasTitleFor(el) {
    return !!el.closest('[title]') || !!el.getAttribute('aria-label') || !!el.querySelector('[title],[aria-label]');
  }

  function overflowOf(el, s) {
    return {
      sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight,
      ox: s.overflowX, oy: s.overflowY, textOverflow: s.textOverflow, lineClamp: s.webkitLineClamp || 'none',
      whiteSpace: s.whiteSpace,
    };
  }

  // Loading placeholders: text kept only to size a skeleton block.
  function inSkeleton(el) {
    if (el.closest('[aria-busy="true"]')) return true;
    let cur = el;
    for (let i = 0; cur && i < 4; i++, cur = cur.parentElement) {
      if (/skeleton|shimmer|placeholder-glow|animate-pulse/i.test(cur.getAttribute('class') || '')) return true;
    }
    return false;
  }

  // ---- text elements: contrast, sizes, alignment, overflow ----
  for (const el of vis) {
    const t = directText(el);
    const s = cs(el);
    if (!t) {
      // A clipping box whose text sits in inline children, e.g. <td style="overflow:hidden"><a>Long name</a></td>.
      const ox = s.overflowX;
      const oy = s.overflowY;
      const clips = ox === 'hidden' || ox === 'clip' || oy === 'hidden' || oy === 'clip';
      if (!clips || /^inline/.test(s.display)) continue;
      const desc = el.getElementsByTagName('*');
      if (!desc.length || desc.length > 6) continue;
      let inlineOnly = true;
      for (const d of desc) if (!/^inline/.test(cs(d).display) && d.tagName !== 'BR') { inlineOnly = false; break; }
      if (!inlineOnly) continue;
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt) continue;
      const r = el.getBoundingClientRect();
      out.clipBoxes.push({
        sel: sel(el), tag: el.tagName.toLowerCase(), text: txt.slice(0, 60), chars: 0, display: s.display,
        textShare: 1, hasTitle: hasTitleFor(el), fontSize: parseFloat(s.fontSize),
        box: { w: Math.round(r.width), h: Math.round(r.height) }, overflow: overflowOf(el, s),
      });
      continue;
    }
    if (isScreenReaderOnly(el)) continue;
    const fontSize = parseFloat(s.fontSize);
    const bg = bgStack(el);
    out.texts.push({
      sel: sel(el),
      tag: el.tagName.toLowerCase(),
      text: t.slice(0, 60),
      chars: t.length,
      color: s.color,
      // -webkit-text-fill-color paints the glyphs when set; it computes to the colour otherwise.
      ink: s.webkitTextFillColor || s.color,
      stack: bg.stack,
      fill: bg.fill,
      skeleton: inSkeleton(el),
      fontSize,
      fontWeight: s.fontWeight,
      fontFamily: s.fontFamily,
      textAlign: s.textAlign,
      display: s.display,
      disabled: isDisabled(el),
      hasTitle: hasTitleFor(el),
      box: { w: Math.round(el.getBoundingClientRect().width), h: Math.round(el.getBoundingClientRect().height) },
      lineHeight: parseFloat(s.lineHeight) || fontSize * 1.2,
      longestWord: Math.max(...t.split(/\s+/).map((w) => w.length)),
      textShare: t.length / Math.max(1, (el.textContent || '').replace(/\s+/g, ' ').trim().length),
      overflow: overflowOf(el, s),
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
  // WCAG 2.2 SC 2.5.8 exception "User Agent Control": "The size of the target is determined
  // by the user agent and is not modified by the author". We measure the browser's own
  // default for the same control inside a shadow root (page styles don't reach it, and
  // `all: initial` on the host stops inherited ones) and compare.
  // https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html
  let uaHost = null;
  const uaSizes = new Map();
  function uaDefaultSize(el) {
    const tag = el.tagName.toLowerCase();
    const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
    const key = tag + ':' + type + ':' + (el.getAttribute('size') || '');
    if (uaSizes.has(key)) return uaSizes.get(key);
    if (!uaHost) {
      uaHost = document.createElement('div');
      uaHost.setAttribute('style', 'all: initial; position: absolute; left: -10000px; top: 0;');
      uaHost.attachShadow({ mode: 'open' });
      document.documentElement.appendChild(uaHost);
    }
    const twin = document.createElement(tag);
    if (type) twin.setAttribute('type', type);
    if (el.getAttribute('size')) twin.setAttribute('size', el.getAttribute('size'));
    uaHost.shadowRoot.appendChild(twin);
    const r = twin.getBoundingClientRect();
    const size = { w: r.width, h: r.height };
    twin.remove();
    uaSizes.set(key, size);
    return size;
  }
  const UA_TYPES = /^(checkbox|radio|range|color|text|email|search|url|tel|password|number|date|time|datetime-local|month|week)$/;
  function isUaControl(el, s) {
    const tag = el.tagName.toLowerCase();
    if (s.appearance === 'none' || s.webkitAppearance === 'none') return false;
    if (tag === 'input' && !UA_TYPES.test((el.getAttribute('type') || 'text').toLowerCase())) return false;
    if (tag !== 'input' && tag !== 'select') return false;
    const r = el.getBoundingClientRect();
    const d = uaDefaultSize(el);
    // A <select> is as wide as its longest option, so only its height says whether the author resized it.
    return Math.abs(r.height - d.h) < 0.5 && (tag === 'select' || Math.abs(r.width - d.w) < 0.5);
  }

  try {
    const interactive = Array.from(document.querySelectorAll(INTERACTIVE_SEL)).filter((el) => measured.has(el) && visible(el));
    for (const el of interactive) {
      const tag = el.tagName.toLowerCase();
      const s = cs(el);
      if (!el.matches(WIDGET_SEL)) {
        // Only here because of tabindex. A focusable scroll region or group does nothing on
        // click, so it is not a "region of the display that will accept a pointer action".
        const role = (el.getAttribute('role') || '').trim();
        const clickable = el.hasAttribute('onclick') || s.cursor === 'pointer';
        if (!clickable && !LEAF_ROLES.includes(role)) continue;
      }
      let r = el.getBoundingClientRect();
      const isToggle = tag === 'input' && (el.type === 'checkbox' || el.type === 'radio');
      const uaControl = isUaControl(el, s);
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
      // Exception "Inline": "The target is in a sentence or its size is otherwise constrained
      // by the line-height of non-target text".
      let inline = false;
      if (s.display === 'inline' && el.parentElement) {
        const pText = (el.parentElement.textContent || '').trim().length;
        const own = (el.textContent || '').trim().length;
        inline = pText > own + 3;
      }
      const rawHref = tag === 'a' ? (el.getAttribute('href') || '').trim() : '';
      out.targets.push({
        sel: sel(el), tag, role: el.getAttribute('role') || '',
        x: r.left + window.scrollX, y: r.top + window.scrollY, w: r.width, h: r.height,
        inline, disabled: isDisabled(el), uaControl,
        // Exception "Essential" can't be measured; authors mark it (with a reason) instead.
        essential: !!el.closest('[data-app-taste-essential]'),
        // For the "Equivalent" exception: another link to the same place.
        href: rawHref && !rawHref.startsWith('#') && !/^javascript:/i.test(rawHref) ? el.href : '',
      });

      const isField = ['input', 'select', 'textarea'].includes(tag) && !['submit', 'button', 'reset', 'image'].includes(el.type);
      const name = accessibleName(el);
      if (isField && !name) {
        out.unnamedControls.push({ sel: sel(el), placeholder: el.getAttribute('placeholder') || '' });
      } else if (!isField && !name) {
        out.unnamedButtons.push({ sel: sel(el), tag });
      }
    }
  } finally {
    if (uaHost) uaHost.remove();
  }
  for (const img of Array.from(document.querySelectorAll('img')).filter((i) => measured.has(i) && visible(i))) {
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
    if (el.children.length > 12) continue;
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
    // A list of plain sentences (plan features, steps, tips) is static copy, not loaded records.
    // Records have structure: several parts, a link, a control, a time or a picture.
    const structured = (i) => i.children.length >= 2 || !!i.querySelector('a[href],button,input,select,time,img,svg,[role="button"]');
    if (l.getAttribute('role') !== 'feed' && !items.some(structured)) continue;
    out.dataRegions.push({ sel: sel(l), kind: 'list', rows: items.length });
  }
  for (const f of Array.from(document.querySelectorAll('form')).filter(visible)) {
    const fieldEls = Array.from(f.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]),select,textarea'));
    if (!fieldEls.length) continue;
    // A search box has no "invalid" state to design: any query is valid.
    const searchOnly = f.matches('[role="search"]') || !!f.closest('search,[role="search"]') ||
      fieldEls.every((x) => x.type === 'search');
    if (searchOnly) continue;
    out.forms.push({ sel: sel(f), fields: fieldEls.length });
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
 * Focus check, step 1. Called right after a real Tab key press. Marks the focused
 * element, works out the box around it where a focus indicator could be drawn (the
 * element, its labels, its parent and its neighbours, so Tailwind `peer-focus`,
 * `focus-within` and a ring on a hidden input's label all count), and records the
 * computed styles of all of those as a fallback for when the box is off screen.
 * run.js then screenshots the box, calls focusBlur, screenshots it again and compares.
 */
export function focusPrepare() {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return null;
  // Mark each element we visit so we know when Tab has wrapped around, even if
  // two elements look the same (e.g. two unlabelled inputs).
  if (el.hasAttribute('data-app-taste-focus')) return { wrapped: true };
  el.setAttribute('data-app-taste-focus', '');
  el.setAttribute('data-app-taste-current', '');
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  function alphaOf(c) {
    if (!c || c === 'transparent') return 0;
    const slash = c.lastIndexOf('/');
    if (slash > -1) {
      const v = c.slice(slash + 1).replace(')', '').trim();
      return v.endsWith('%') ? parseFloat(v) / 100 : parseFloat(v);
    }
    const m = c.match(/^rgba\(([^)]+)\)/);
    if (m) {
      const p = m[1].split(/[\s,]+/).filter(Boolean);
      return p.length > 3 ? parseFloat(p[3]) : 1;
    }
    return 1;
  }
  const rect = (n) => n.getBoundingClientRect();
  const tiny = (r) => r.width <= 2 && r.height <= 2;
  function seen(node) {
    // Effectively invisible: faded out, or a 1px sr-only box.
    for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (parseFloat(getComputedStyle(cur).opacity) === 0) return false;
    }
    return !tiny(rect(node));
  }
  // Only what can be seen counts: a transparent outline or shadow draws nothing.
  function snap(node, pseudo) {
    if (!node || node.nodeType !== 1) return '';
    const s = getComputedStyle(node, pseudo || null);
    if (pseudo && (s.content === 'none' || s.content === 'normal')) return '';
    const outline = s.outlineStyle === 'none' || parseFloat(s.outlineWidth) === 0 || alphaOf(s.outlineColor) === 0
      ? 'none' : [s.outlineStyle, s.outlineWidth, s.outlineColor, s.outlineOffset].join(' ');
    const shadow = (s.boxShadow || 'none').split(/,(?![^(]*\))/).map((x) => x.trim())
      .filter((x) => x !== 'none' && !/rgba\([^)]*,\s*0\)|\/\s*0\)|transparent/.test(x)).join(',');
    const border = ['Top', 'Right', 'Bottom', 'Left'].map((d) =>
      s['border' + d + 'Style'] === 'none' || parseFloat(s['border' + d + 'Width']) === 0 || alphaOf(s['border' + d + 'Color']) === 0
        ? 'none' : s['border' + d + 'Width'] + ' ' + s['border' + d + 'Color']).join(',');
    const bg = alphaOf(s.backgroundColor) === 0 ? 'none' : s.backgroundColor;
    return [outline, shadow, border, bg, s.backgroundImage, s.color, s.textDecorationLine, s.transform].join('|');
  }
  const around = [];
  const add = (n) => { if (n && n.nodeType === 1 && !around.includes(n)) around.push(n); };
  add(el);
  if (el.labels) for (const l of el.labels) add(l);
  const parent = el.parentElement;
  const small = (n) => { const r = rect(n); return r.width * r.height <= (vw * vh) / 2; };
  if (parent && parent !== document.body && small(parent)) add(parent);
  for (const sib of [el.previousElementSibling, el.nextElementSibling]) if (sib && small(sib)) add(sib);

  const parts = around.map((n) => (n === el && !seen(el) ? '' : snap(n) + '/' + snap(n, '::before') + '/' + snap(n, '::after')));
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const n of around) {
    const r = rect(n);
    if (r.width === 0 && r.height === 0) continue;
    x1 = Math.min(x1, r.left); y1 = Math.min(y1, r.top); x2 = Math.max(x2, r.right); y2 = Math.max(y2, r.bottom);
  }
  // Rings are drawn outside the box (outline-offset, spread), so look a little wider.
  const pad = 8;
  x1 = Math.max(0, Math.floor(x1 - pad)); y1 = Math.max(0, Math.floor(y1 - pad));
  x2 = Math.min(vw, Math.ceil(x2 + pad)); y2 = Math.min(vh, Math.ceil(y2 + pad));
  const region = x2 - x1 >= 1 && y2 - y1 >= 1 ? { x: x1, y: y1, width: x2 - x1, height: y2 - y1 } : null;

  // A ring around a 1px sr-only box is a dot, not a focus indicator: hide the element's
  // own outline for both screenshots so only changes elsewhere (a label, a sibling) count.
  const r0 = rect(el);
  if (tiny(r0)) {
    el.setAttribute('data-app-taste-style', el.getAttribute('style') ?? '\u0000');
    el.style.setProperty('outline', 'none', 'important');
    el.style.setProperty('box-shadow', 'none', 'important');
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
  // Keep the snapshot function for step 2.
  window.__appTasteSnap = () => around.map((n) => (n === el && !seen(el) ? '' : snap(n) + '/' + snap(n, '::before') + '/' + snap(n, '::after'))).join('//');
  return { sel: label(el), region, styles: parts.join('//') };
}

/** Focus check, step 2: blur the element and return the same style snapshot unfocused. */
export function focusBlur() {
  const el = document.querySelector('[data-app-taste-current]');
  if (!el) return '';
  el.blur();
  return window.__appTasteSnap ? window.__appTasteSnap() : '';
}

/** Focus check, step 3: put focus back so the next Tab continues from the same place, and undo our marks. */
export function focusRestore() {
  const el = document.querySelector('[data-app-taste-current]');
  if (!el) return;
  el.removeAttribute('data-app-taste-current');
  if (el.hasAttribute('data-app-taste-style')) {
    const v = el.getAttribute('data-app-taste-style');
    if (v === '\u0000') el.removeAttribute('style'); else el.setAttribute('style', v);
    el.removeAttribute('data-app-taste-style');
  }
  el.focus({ preventScroll: true });
  delete window.__appTasteSnap;
}
