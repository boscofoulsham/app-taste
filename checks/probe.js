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
    controlTexts: [],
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

  // The colour Chrome paints behind everything when html and body set no background. It is
  // white, except under `color-scheme: dark` (on the root or in a <meta name="color-scheme">).
  out.canvas = 'rgb(255, 255, 255)';
  try {
    const c = document.createElement('div');
    c.setAttribute('style', 'position:absolute;width:0;height:0;background-color:Canvas');
    doc.appendChild(c);
    out.canvas = getComputedStyle(c).backgroundColor || out.canvas;
    c.remove();
  } catch { /* keep white */ }

  const clipsOf = (s) => ({
    x: s.overflowX === 'hidden' || s.overflowX === 'clip',
    y: s.overflowY === 'hidden' || s.overflowY === 'clip',
  });
  const visSet = new Set(vis);
  // Elements whose endless move finishAnimations() stopped (marquees, tickers).
  const moving = window.__appTasteMoving || null;

  /**
   * Text that overflows its own box sideways, with overflow visible, can still be cut by a
   * clipping box further up (a <button style="overflow:hidden"> around a flex label). Returns
   * { sel, moving } for that box (moving: the text, or something between it and the box, is
   * a marquee whose endless move was stopped), or null when the text really does spill out
   * where it can be seen.
   */
  function cutByAncestor(el) {
    const r = el.getBoundingClientRect();
    const textRight = r.left + el.scrollWidth;
    let mov = !!(moving && moving.has(el));
    let n = 0;
    for (let a = el.parentElement; a && a !== document.body && n < 12; a = a.parentElement, n++) {
      if (!clipsOf(cs(a)).x) {
        if (moving && moving.has(a)) mov = true;
        continue;
      }
      const ar = a.getBoundingClientRect();
      if (ar.left + a.clientLeft + a.clientWidth < textRight - 1) return { sel: sel(a), moving: mov };
      return null;
    }
    return null;
  }

  /**
   * Is a text's line rect cut sideways by a box whose inside runs from `left` to `right`? It
   * is when it crosses either edge (right-to-left text overflows, and is cut, at the left).
   * With `past`, for text in the box's own line boxes, text wholly beyond the edge its line
   * runs towards (the right, or the left in a right-to-left box) counts too: it was pushed out
   * of sight along the line.
   */
  function cutSideways(q, left, right, past, rtl) {
    if (q.width < 1 || q.height < 1) return false;
    if (q.left < right - 1 && q.right > right + 1) return true;
    if (q.left < left - 1 && q.right > left + 1) return true;
    return past && (rtl ? q.right <= left + 1 : q.left >= right - 1);
  }

  /**
   * Point a range at a text node's visible characters: without leading and trailing white
   * space, which can hang past the edge of a pre-wrap box without anything showing there.
   * false when the node is only white space.
   */
  function selectInk(range, n) {
    const v = n.nodeValue;
    const start = v.search(/\S/);
    if (start < 0) return false;
    const end = v.length - (v.length - v.trimEnd().length);
    range.setStart(n, start);
    range.setEnd(n, end);
    return true;
  }

  /**
   * The line rects of a text node's visible characters. White space can hang past a box's
   * edge where a pre-wrap line breaks, without anything showing there; so when a rect pokes
   * out sideways (outside(q)) and the text has white space inside it, its words are measured
   * one by one and each line's rect is rebuilt from the words on it.
   */
  function inkRects(range, n, outside) {
    if (!selectInk(range, n)) return [];
    const rects = [...range.getClientRects()];
    const v = n.nodeValue;
    if (!/\S\s+\S/.test(v) || !rects.some(outside)) return rects;
    const lines = [];
    const re = /\S+/g;
    for (let m = re.exec(v), k = 0; m; m = re.exec(v), k++) {
      if (k >= 2000) return rects;
      range.setStart(n, m.index);
      range.setEnd(n, m.index + m[0].length);
      for (const w of range.getClientRects()) {
        if (w.width < 1 || w.height < 1) continue;
        const line = lines.find((l) => Math.abs(l.top - w.top) < 1 && Math.abs(l.bottom - w.bottom) < 1);
        if (line) { line.left = Math.min(line.left, w.left); line.right = Math.max(line.right, w.right); }
        else lines.push({ left: w.left, right: w.right, top: w.top, bottom: w.bottom });
      }
    }
    return lines.map((l) => ({ ...l, width: l.right - l.left, height: l.bottom - l.top }));
  }

  /**
   * Does a box's overflow clip leave this absolutely or fixed positioned element alone? It
   * does when the element's containing block is outside the box: CSS clips a positioned
   * element only by the overflow of boxes between it and its containing block. (A tooltip
   * whose containing block is the page, poking out of an overflow:hidden card, is not cut.)
   */
  function escapesClip(a, as, box) {
    const fixed = as.position === 'fixed';
    for (let b = a.parentElement; b; b = b.parentElement) {
      const bs = cs(b);
      // What makes a containing block for absolute (and, but for position, fixed) elements.
      // content-visibility: auto applies containment that getComputedStyle's contain doesn't
      // show. container-type doesn't (it no longer applies layout containment, and Chromium
      // positions and paints such a popover outside the box).
      // https://drafts.csswg.org/css-position-3/#def-cb
      const contains = (!fixed && bs.position !== 'static') || bs.transform !== 'none' || bs.filter !== 'none' ||
        (bs.backdropFilter && bs.backdropFilter !== 'none') || bs.perspective !== 'none' ||
        /paint|layout|strict|content/.test(bs.contain) || /transform|perspective|filter/.test(bs.willChange) ||
        bs.contentVisibility === 'auto';
      if (contains) return !box.contains(b);
      if (b === box) break;
    }
    // No containing block up to the box: it is further out (or the viewport).
    return true;
  }

  /**
   * Text cut off by a clipping box it is nested in, whatever sits between them (inline
   * links, a flex row with an avatar, a block wrapper): <td style="overflow:hidden"><div
   * style="display:flex"><img><a>Long name</a></div></td>. Range rects are laid out but not
   * clipped, so a line that starts inside the box and runs past its edge is visibly cut. Text
   * entirely outside the box (the next slide of a carousel) is hidden on purpose, not cut.
   * Text in a positioned element the box doesn't clip (escapesClip) is skipped.
   * The box's own text (direct, or in inline elements, so in its own line boxes) is counted
   * here too: the box gets here only when most of its text is in children, and checkOverflow
   * doesn't judge it then. ownCut says whether that own text is cut (see ownCutX).
   */
  function clipBoxFor(el, s) {
    const c = clipsOf(s);
    if ((!c.x && !c.y) || /^inline/.test(s.display) || s.display === 'contents' || isScreenReaderOnly(el)) return null;
    const r = el.getBoundingClientRect();
    const left = r.left + el.clientLeft;
    const top = r.top + el.clientTop;
    const right = left + el.clientWidth;
    const bottom = top + el.clientHeight;
    const clamp = s.webkitLineClamp && s.webkitLineClamp !== 'none';
    const rtl = s.direction === 'rtl';
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let cutX = false;
    let cutY = false;
    let ownCut = false;
    let inlineOnly = true;
    let minLeft = left;
    let maxRight = right;
    let maxBottom = bottom;
    let seen = 0;
    let movingCut = 0;
    let stillCut = 0;
    const range = document.createRange();
    for (let n = walker.nextNode(); n && seen < 200 && !(cutX && cutY && ownCut); n = walker.nextNode()) {
      const p = n.parentElement;
      if (!n.nodeValue.trim() || !visSet.has(p)) continue;
      // A nearer clipping box between the text and this one owns that text.
      // inl: the text is in the box's own line boxes, perhaps inside inline-blocks.
      // flow: it is in them as plain inline text, not inside an inline-block (a slide).
      // A clipping box only clips text it doesn't let escape (escapesClip): positioned
      // elements between the text and a box are kept to ask that.
      let between = false;
      let inl = true;
      let flow = true;
      let mov = false;
      const positioned = [];
      const escapes = (box) => positioned.some(([a, as]) => escapesClip(a, as, box));
      for (let a = p; a && a !== el; a = a.parentElement) {
        const as = cs(a);
        const ac = clipsOf(as);
        if ((ac.x || ac.y) && !/^inline/.test(as.display) && !escapes(a)) { between = true; break; }
        if (as.position === 'absolute' || as.position === 'fixed') positioned.push([a, as]);
        if (!/^inline/.test(as.display)) inl = false;
        if (as.display !== 'inline') flow = false;
        if (moving && moving.has(a)) mov = true;
      }
      if (between || escapes(el)) continue;
      seen++;
      for (const q of inkRects(range, n, (q) => q.right > right + 1 || q.left < left - 1)) {
        if (q.width < 1 || q.height < 1) continue;
        const vertIn = q.bottom > top + 1 && q.top < bottom - 1;
        if (c.x && vertIn && cutSideways(q, left, right, false, rtl)) {
          cutX = true;
          if (mov) movingCut++; else stillCut++;
          if (inl) ownCut = true; else inlineOnly = false;
          minLeft = Math.min(minLeft, q.left);
          maxRight = Math.max(maxRight, q.right);
        } else if (c.x && vertIn && flow && cutSideways(q, left, right, true, rtl)) {
          ownCut = true;
        }
        if (c.y && !clamp && q.left < right - 1 && q.right > left + 1 && q.top < bottom - 1 && q.bottom > bottom + 1) {
          cutY = true;
          maxBottom = Math.max(maxBottom, q.bottom);
        }
      }
    }
    range.detach();
    if (!cutX && !cutY) return null;
    const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
    // text-overflow: ellipsis only draws an ellipsis for text in the box's own line boxes.
    const o = overflowOf(el, s);
    o.textOverflow = cutX && inlineOnly ? s.textOverflow : 'clip';
    o.sw = cutX ? Math.max(o.sw, Math.ceil(maxRight - minLeft), o.cw + 2) : Math.min(o.sw, o.cw);
    o.sh = cutY ? Math.max(o.sh, Math.ceil(maxBottom - top), o.ch + 2) : Math.min(o.sh, o.ch);
    return {
      sel: sel(el), tag: el.tagName.toLowerCase(), text: txt.slice(0, 60), chars: 0, display: s.display,
      textShare: 1, hasTitle: hasTitleFor(el), fontSize: parseFloat(s.fontSize),
      box: { w: Math.round(r.width), h: Math.round(r.height) }, overflow: o,
      moving: movingCut > 0 && !stillCut && !cutY,
      ownCut,
    };
  }

  /**
   * For a box that clips sideways: is text in its own line boxes (its direct text, and inline
   * elements in it) cut at one of its edges, or (plain inline text only, not an inline-block
   * such as a carousel slide) pushed wholly past the edge its line runs towards? A block child's text is not counted: that child reports it, naming this box.
   * null when the box doesn't clip or nothing overflows.
   */
  function ownCutX(el, s) {
    if (!clipsOf(s).x || el.scrollWidth <= el.clientWidth + 1) return null;
    const r = el.getBoundingClientRect();
    const left = r.left + el.clientLeft;
    const right = left + el.clientWidth;
    const rtl = s.direction === 'rtl';
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let cut = false;
    let seen = 0;
    for (let n = walker.nextNode(); n && seen < 200 && !cut; n = walker.nextNode()) {
      if (!n.nodeValue.trim()) continue;
      let own = true;
      let flow = true;
      for (let a = n.parentElement; a && a !== el; a = a.parentElement) {
        const d = cs(a).display;
        if (!/^inline/.test(d)) { own = false; break; }
        if (d !== 'inline') flow = false;
      }
      if (!own) continue;
      seen++;
      for (const q of inkRects(range, n, (q) => q.right > right + 1 || q.left < left - 1)) {
        if (cutSideways(q, left, right, flow, rtl)) { cut = true; break; }
      }
    }
    range.detach();
    return cut;
  }

  // ---- text elements: contrast, sizes, alignment, overflow ----
  for (const el of vis) {
    const t = directText(el);
    const s = cs(el);
    // Text of its own is judged below (checkOverflow skips it when most of the text is in
    // children); otherwise look for nested text this box cuts.
    const ownShare = t ? t.length / Math.max(1, (el.textContent || '').replace(/\s+/g, ' ').trim().length) : 0;
    if (el !== document.body && ownShare < 0.5) {
      const cb = clipBoxFor(el, s);
      if (cb) out.clipBoxes.push(cb);
    }
    if (!t) continue;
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
      ownCut: ownCutX(el, s),
      ...(() => {
        const c = s.overflowX === 'visible' && el.scrollWidth > el.clientWidth + 1 ? cutByAncestor(el) : null;
        return { cutBy: c ? c.sel : null, cutMoving: !!(c && c.moving) };
      })(),
    });
    out.colors.text[s.color] = (out.colors.text[s.color] || 0) + 1;
    const fam = (s.fontFamily.split(',')[0] || '').replace(/["']/g, '').trim().toLowerCase();
    if (fam) out.fontFamilies[fam] = (out.fontFamilies[fam] || 0) + 1;
  }

  // ---- text drawn by form controls: placeholders, typed values, input buttons ----
  // These have no text node, so the loop above can't see them. Measured for contrast only.
  const TYPED = /^(text|email|search|url|tel|password|number|date|time|datetime-local|month|week)$/;
  for (const el of vis) {
    if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') continue;
    const type = el.tagName === 'TEXTAREA' ? 'textarea' : (el.getAttribute('type') || 'text').toLowerCase();
    const s = cs(el);
    let text = '';
    let ts = s;
    let where = sel(el);
    if (['submit', 'button', 'reset'].includes(type)) {
      text = el.value || '';
    } else if (type === 'textarea' || TYPED.test(type)) {
      if (el.value) text = type === 'password' ? '' : el.value;
      else if (el.placeholder) {
        text = el.placeholder;
        ts = getComputedStyle(el, '::placeholder');
        where += '::placeholder';
      }
    }
    text = text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    out.controlTexts.push({
      sel: where, tag: el.tagName.toLowerCase(), text: text.slice(0, 60), chars: text.length,
      color: ts.color, ink: ts.webkitTextFillColor || ts.color, stack: bgStack(el).stack, fill: null,
      skeleton: inSkeleton(el), fontSize: parseFloat(ts.fontSize) || parseFloat(s.fontSize),
      fontWeight: ts.fontWeight || s.fontWeight, disabled: isDisabled(el),
      // ::placeholder { opacity } fades the placeholder text only (some CSS resets use it).
      inkOpacity: ts !== s && ts.opacity !== '' ? Math.min(1, Math.max(0, parseFloat(ts.opacity))) : 1,
    });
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
    // A small decorative icon (a tick before each plan feature) doesn't make an item a record.
    const isIcon = (c) => {
      const r = c.getBoundingClientRect();
      if (r.width > 24 || r.height > 24) return false;
      if (c.matches('svg,i,img[alt=""],[aria-hidden="true"]')) return true;
      return c.children.length === 1 && c.firstElementChild.matches('svg,img') && !(c.textContent || '').trim();
    };
    const structured = (i) => !!i.querySelector('a[href],button,input,select,time,[role="button"]') ||
      Array.from(i.children).filter((c) => !isIcon(c)).length >= 2 ||
      Array.from(i.querySelectorAll('img,svg')).some((m) => !isIcon(m) && !(m.parentElement && m.parentElement !== i && isIcon(m.parentElement)));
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
 * Bring the page to rest before measuring: finite CSS animations, transitions and Web
 * Animations are jumped to their end (an entrance fade measured mid-way gives a wrong,
 * different contrast ratio on every run), and infinite ones (spinners, skeleton pulses) are
 * cancelled back to the element's own style. Then, if anything is still part-transparent,
 * wait (up to capMs) until opacities stop changing, for fades driven from JavaScript.
 * Returns what it did, for the report.
 * Web Animations API: https://www.w3.org/TR/web-animations-1/#the-animation-interface
 */
export async function finishAnimations(capMs) {
  const cap = capMs || 2000;
  const MOVES = ['transform', 'translate', 'left', 'right', 'marginLeft', 'marginRight', 'insetInlineStart', 'insetInlineEnd', 'textIndent'];
  const movesForever = (a) => {
    try {
      return !!(a.effect && a.effect.target && a.effect.getKeyframes().some((k) => MOVES.some((m) => k[m] !== undefined && k[m] !== 'none')));
    } catch { return false; }
  };
  const t0 = performance.now();
  const done = { finished: 0, stopped: 0, waitedMs: 0, still: false };
  const frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fades = () => {
    let sig = '';
    let n = 0;
    for (const el of document.getElementsByTagName('*')) {
      if (++n > 6000) break;
      const o = getComputedStyle(el).opacity;
      if (o !== '1') sig += n + ':' + o + ';';
    }
    return sig;
  };
  for (let round = 0; round < 8; round++) {
    const list = document.getAnimations ? document.getAnimations() : [];
    let touched = 0;
    for (const a of list) {
      if (a.playState !== 'running' && a.playState !== 'paused') continue;
      let end = Infinity;
      try { end = a.effect ? a.effect.getComputedTiming().endTime : Infinity; } catch { /* treat as infinite */ }
      try {
        if (Number.isFinite(end)) { a.finish(); done.finished++; } else {
          // An endless move (a marquee or ticker) is cut by its box on purpose: note it, so a
          // cut-off measured with the move stopped is a warning, not a FAIL.
          if (movesForever(a)) (window.__appTasteMoving ||= new WeakSet()).add(a.effect.target);
          a.cancel(); done.stopped++;
        }
        touched++;
      } catch { /* e.g. a zero playback rate */ }
    }
    await frame();
    if (!touched) break;
  }
  // Fades driven by requestAnimationFrame don't show up in getAnimations().
  let before = fades();
  while (before && performance.now() - t0 < cap) {
    await sleep(100);
    const now = fades();
    if (now === before) break;
    before = now;
    if (performance.now() - t0 >= cap) done.still = true;
  }
  done.waitedMs = Math.round(performance.now() - t0);
  return done;
}

/**
 * Focus check, step 1. Called right after a real Tab key press. Finds the element that
 * really has focus (through open shadow roots and same-origin iframes), marks it, works out
 * the box around it where a focus indicator could be drawn (the element, its labels, its
 * parent and its neighbours, so Tailwind `peer-focus`, `focus-within` and a ring on a
 * hidden input's label all count), and records the computed styles of all of those as a
 * fallback for when the box is off screen. run.js then screenshots the box, calls
 * focusBlur, screenshots it again and compares.
 * Returns null when focus has left the page, { wrapped } when Tab came back round, and
 * { frame } when focus is inside a frame from another origin, which can't be looked into.
 */
export function focusPrepare() {
  let el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return null;
  // Descend to the deepest focused element, adding up frame offsets on the way.
  let ox = 0;
  let oy = 0;
  let crossFrame = null;
  for (let guard = 0; guard < 20; guard++) {
    if (el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue; }
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      let inner = null;
      try { inner = el.contentDocument; } catch { inner = null; }
      const a = inner && inner.activeElement;
      if (!a || a === inner.body || a === inner.documentElement) {
        crossFrame = el;
        break;
      }
      const fr = el.getBoundingClientRect();
      const fs = getComputedStyle(el);
      ox += fr.left + el.clientLeft + parseFloat(fs.paddingLeft || '0');
      oy += fr.top + el.clientTop + parseFloat(fs.paddingTop || '0');
      el = a;
      continue;
    }
    break;
  }
  const last = window.__appTasteLast;
  window.__appTasteLast = el;
  // Mark each element we visit so we know when Tab has wrapped around, even if
  // two elements look the same (e.g. two unlabelled inputs).
  const opaqueName = () => {
    const t = el.getAttribute('title') || el.getAttribute('aria-label') || el.getAttribute('name') || (el.id ? '#' + el.id : '') || '';
    return el.tagName.toLowerCase() + (t ? ' "' + t.slice(0, 40) + '"' : '');
  };
  if (el.hasAttribute('data-app-taste-focus')) {
    // Tab moved, but the same element still has focus: focus is moving between controls
    // inside something we can't see into (a frame from another origin, a closed shadow root).
    if (last === el) return { frame: true, again: true, kind: crossFrame ? 'frame' : 'shadow', sel: opaqueName() };
    return { wrapped: true };
  }
  el.setAttribute('data-app-taste-focus', '');
  if (crossFrame) return { frame: true, kind: 'frame', sel: opaqueName() };
  // A custom element that isn't in the Tab order itself but has focus: the focus is inside
  // its closed shadow root, where it can't be blurred or looked at.
  if (el.tagName.includes('-') && !el.shadowRoot && el.tabIndex < 0) return { frame: true, kind: 'shadow', sel: opaqueName() };
  window.__appTasteCurrent = el;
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
  const rect = (n) => {
    const r = n.getBoundingClientRect();
    return { left: r.left + ox, top: r.top + oy, right: r.right + ox, bottom: r.bottom + oy, width: r.width, height: r.height };
  };
  const gcs = (n, pseudo) => (n.ownerDocument.defaultView || window).getComputedStyle(n, pseudo || null);
  const tiny = (r) => r.width <= 2 && r.height <= 2;
  function seen(node) {
    // Effectively invisible: faded out, or a 1px sr-only box.
    for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (parseFloat(gcs(cur).opacity) === 0) return false;
    }
    return !tiny(rect(node));
  }
  // Only what can be seen counts: a transparent outline or shadow draws nothing.
  function snap(node, pseudo) {
    if (!node || node.nodeType !== 1) return '';
    const s = gcs(node, pseudo);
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
  // In a shadow root the top-level children have no parentElement; the host plays that part.
  const root = el.getRootNode ? el.getRootNode() : null;
  const parent = el.parentElement || (root && root.host) || null;
  const small = (n) => { const r = rect(n); return r.width * r.height <= (vw * vh) / 2; };
  if (parent && parent !== el.ownerDocument.body && parent !== document.body && small(parent)) add(parent);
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
  const el = window.__appTasteCurrent;
  if (!el) return '';
  el.blur();
  return window.__appTasteSnap ? window.__appTasteSnap() : '';
}

/**
 * Focus check, step 3: put focus back, so the next Tab continues from the same place and
 * run.js can take a third screenshot. A focus style comes back with focus; what a blur
 * handler drew (a validation message) stays, so it isn't mistaken for a focus style.
 */
export function focusRestore() {
  const el = window.__appTasteCurrent;
  if (!el) return;
  try { el.focus({ preventScroll: true, focusVisible: true }); } catch { el.focus(); }
}

/** Focus check, step 4: undo our marks. */
export function focusDone() {
  const el = window.__appTasteCurrent;
  if (!el) return;
  if (el.hasAttribute('data-app-taste-style')) {
    const v = el.getAttribute('data-app-taste-style');
    if (v === '\u0000') el.removeAttribute('style'); else el.setAttribute('style', v);
    el.removeAttribute('data-app-taste-style');
  }
  delete window.__appTasteCurrent;
  delete window.__appTasteSnap;
}
