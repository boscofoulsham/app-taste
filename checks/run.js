// Orchestrates one check: load the target (and each declared state) at each
// viewport width, screenshot it, measure it with probe.js, judge it with
// rules.js, and run two interactive checks (keyboard focus, long-text stress).

import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { probe, lengthenText, contentFingerprint, focusPrepare, focusBlur, focusRestore } from './probe.js';
import {
  evaluateSnapshot, checkFocus, checkStates, checkOverflow, checkHorizontal, newFindings, checkCoverage,
} from './rules.js';
import { launchBrowser } from './browser.js';
import { prepareOutDir as prepare, OutDirError, MANIFEST } from './outdir.js';
import { changedPixels } from './png.js';

export class UsageError extends Error {}
export { OutDirError };

export const DEFAULT_WIDTHS = [375, 768, 1280];
const HEIGHT_FOR = { 375: 812, 768: 1024, 1280: 800 };
// Full-page screenshots are cut at this height. Chromium struggles past about 16,000px
// (a 5,000-row table is 185,000px tall), and nobody reads a screenshot that long.
export const MAX_SHOT_HEIGHT = 10000;
// A focus indicator has to change at least this many pixels (see png.js for what counts).
const MIN_FOCUS_PIXELS = 4;

/**
 * Output folder name for a file: its path relative to the working folder, so
 * examples/a/before.html and examples/b/before.html don't share .app-taste/before/.
 * A file outside the working folder uses its parent folder's name plus its own.
 */
export function fileSlug(p, cwd = process.cwd()) {
  const noExt = p.slice(0, p.length - extname(p).length);
  const rel = relative(cwd, noExt);
  const parts = rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep) : [basename(dirname(noExt)), basename(noExt)];
  return parts.join('-').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'page';
}

/** Turn a CLI target (URL, file or folder) into a URL plus a few facts about it. */
export function resolveTarget(target, cwd = process.cwd()) {
  if (!target) throw new UsageError('missing target: give a URL or an .html file');
  if (/^(https?|file):\/\//i.test(target)) {
    const u = new URL(target);
    const slug = (u.hostname + u.pathname).replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'page';
    return { url: u.href, file: u.protocol === 'file:' ? decodeURIComponent(u.pathname) : null, slug };
  }
  let p = resolve(cwd, target);
  if (!existsSync(p)) throw new UsageError(`not found: ${target}`);
  if (statSync(p).isDirectory()) {
    const idx = join(p, 'index.html');
    if (!existsSync(idx)) throw new UsageError(`${target} is a folder with no index.html; point at a file`);
    p = idx;
  }
  return { url: pathToFileURL(p).href, file: p, slug: fileSlug(p, cwd) };
}

/**
 * States file format (JSON):
 * { "states": { "empty": "?state=empty", "loading": "#loading", "many": "big.html",
 *               "one": { "url": "?rows=1" }, "invalid": { "skip": "no form submit on this screen" } } }
 * Each value is resolved relative to the target URL.
 */
export function loadStates(statesPath, resolved) {
  let path = statesPath;
  if (!path && resolved.file) {
    const auto = join(dirname(resolved.file), basename(resolved.file, extname(resolved.file)) + '.states.json');
    if (existsSync(auto)) path = auto;
  }
  if (!path) return { manifest: null, path: null };
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new UsageError(`could not read states file ${path}: ${e.message}`);
  }
  if (!manifest || typeof manifest !== 'object' || typeof manifest.states !== 'object' || Array.isArray(manifest.states)) {
    throw new UsageError(`states file ${path} needs a "states" object, e.g. {"states": {"empty": "?state=empty"}}`);
  }
  for (const [name, v] of Object.entries(manifest.states)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || name === 'default') throw new UsageError(`states file: bad state name "${name}" (lowercase letters, digits, hyphens; not "default")`);
    const ok = typeof v === 'string' || (v && typeof v === 'object' && (typeof v.url === 'string' || v.skip !== undefined));
    if (!ok) throw new UsageError(`states file: state "${name}" must be a URL string, {"url": ...} or {"skip": "reason"}`);
  }
  return { manifest, path };
}

/**
 * Where a state URL may point without --any-state-url: the page's own origin for http(s)
 * pages, and the page's own folder (or below it) for a file. A states file can be picked
 * up automatically from a repo you just cloned, so it must not be able to point the
 * browser at ~/.ssh or a cloud metadata address and save a screenshot of it.
 */
export function stateUrlAllowed(url, baseUrl) {
  const u = new URL(url);
  const b = new URL(baseUrl);
  if (b.protocol === 'file:') {
    if (u.protocol !== 'file:' || (u.host && u.host !== b.host)) return false;
    const folder = dirname(fileURLToPath(b));
    let p = fileURLToPath(u);
    let root = folder;
    try { root = realpathSync(folder); } catch { /* keep */ }
    try { p = realpathSync(p); } catch { /* a page that doesn't exist yet fails to load later */ }
    const rel = relative(root, p);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  }
  return u.origin === b.origin;
}

export function stateUrls(manifest, baseUrl, { anyUrl = false } = {}) {
  const list = [{ name: 'default', url: baseUrl }];
  if (!manifest) return list;
  for (const [name, v] of Object.entries(manifest.states)) {
    if (v && typeof v === 'object' && v.skip !== undefined) continue;
    const rel = typeof v === 'string' ? v : v.url;
    let url;
    try {
      url = new URL(rel, baseUrl).href;
    } catch {
      throw new UsageError(`states file: state "${name}" has a URL that can't be read: ${rel}`);
    }
    if (!anyUrl && !stateUrlAllowed(url, baseUrl)) {
      const where = new URL(baseUrl).protocol === 'file:' ? "the page's own folder" : `the page's origin (${new URL(baseUrl).origin})`;
      throw new UsageError(`states file: state "${name}" points at ${url}, outside ${where}. Pass --any-state-url if you trust this states file.`);
    }
    list.push({ name, url });
  }
  return list;
}

/**
 * Get an output folder ready; see outdir.js. Kept here for callers that import it from run.js.
 * Throws UsageError-compatible OutDirError.
 */
export function prepareOutDir(outDir, opts = {}) {
  return prepare(outDir, opts);
}

async function settle(page, waitMs, waitFor) {
  try { await page.evaluate(() => (document.fonts ? document.fonts.ready.then(() => true) : true)); } catch { /* ignore */ }
  if (waitFor) await page.waitForSelector(waitFor, { timeout: 15000 });
  if (waitMs) await page.waitForTimeout(waitMs);
}

/**
 * Press Tab up to maxTabs times. For each stop, screenshot the box around the focused
 * element, blur it, screenshot again and count the pixels that changed. Nothing changed
 * means no visible focus indicator, wherever it is drawn (the element, its label, a
 * sibling, its parent). When the box is off screen, fall back to comparing computed styles.
 */
async function focusWalk(page, maxTabs = 40) {
  const results = [];
  const shot = (clip) => page.screenshot({ clip, animations: 'disabled', caret: 'hide', scale: 'css' });
  for (let i = 0; i < maxTabs; i++) {
    await page.keyboard.press('Tab');
    const info = await page.evaluate(focusPrepare);
    if (!info || info.wrapped) break;
    let pixels = null;
    let plainStyles = '';
    try {
      const a = info.region ? await shot(info.region) : null;
      plainStyles = await page.evaluate(focusBlur);
      const b = info.region ? await shot(info.region) : null;
      if (a && b) pixels = changedPixels(a, b);
    } catch {
      pixels = null; // fall back to styles
    } finally {
      await page.evaluate(focusRestore);
    }
    const changed = pixels === null ? info.styles !== plainStyles : pixels >= MIN_FOCUS_PIXELS;
    results.push({ sel: info.sel, changed, pixels, method: pixels === null ? 'styles' : 'pixels' });
  }
  return results;
}

/** Screenshot the whole page, cut at MAX_SHOT_HEIGHT. Returns { buf, cut } or { error }. */
async function pageShot(page) {
  try {
    const size = await page.evaluate(() => ({
      w: Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0),
      h: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0),
    }));
    if (size.h > MAX_SHOT_HEIGHT) {
      const buf = await page.screenshot({ fullPage: true, clip: { x: 0, y: 0, width: size.w, height: MAX_SHOT_HEIGHT }, timeout: 60000 });
      return { buf, cut: size.h };
    }
    return { buf: await page.screenshot({ fullPage: true, timeout: 60000 }), cut: 0 };
  } catch (e) {
    return { error: String(e.message || e).split('\n')[0] };
  }
}

/**
 * Run every check. Returns a plain object (also written as report.json).
 * opts: { states, widths, out, force, wait, waitFor, screenshots, stress, browser, cwd,
 *         anyStateUrl, sample, strict }
 */
export async function runCheck(target, opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const resolved = resolveTarget(target, cwd);
  const { manifest, path: statesPath } = loadStates(opts.states ? resolve(cwd, opts.states) : null, resolved);
  const widths = (opts.widths && opts.widths.length ? opts.widths : DEFAULT_WIDTHS).slice().sort((a, b) => a - b);
  const screenshots = opts.screenshots !== false;
  const stress = opts.stress !== false;
  const states = stateUrls(manifest, resolved.url, { anyUrl: !!opts.anyStateUrl });
  const allowedOrigin = (url) => !!opts.anyStateUrl || stateUrlAllowed(url, resolved.url);

  let out = null;
  if (screenshots) {
    const defaultRoot = resolve(cwd, '.app-taste');
    const outDir = resolve(cwd, opts.out || join('.app-taste', resolved.slug));
    const madeRoot = !opts.out && !existsSync(defaultRoot);
    const planned = ['report.json', 'report.md'];
    for (const st of states) for (const w of widths) planned.push(`${st.name}-${w}.png`);
    for (const w of new Set([widths[0], widths[widths.length - 1]])) planned.push(`default-${w}-longtext.png`);
    out = prepareOutDir(outDir, { force: opts.force, planned });
    // We made .app-taste/ just now, so keep it out of git without asking anyone to edit .gitignore.
    if (madeRoot) writeFileSync(join(defaultRoot, '.gitignore'), '# Written by app-taste check: screenshots and reports, not source.\n*\n');
  }
  const outDir = out ? out.dir : null;

  const own = !opts.browser;
  const { browser, via } = own ? await launchBrowser() : { browser: opts.browser, via: 'caller' };
  const findings = [];
  const shots = [];
  const notes = [];
  const fingerprints = {};
  let baseData = null;
  let contrastSkipped = 0;
  const coverage = { sampled: [], sampledElements: 0, overCap: 0, shotsCut: [] };

  const add = (list, state, width) => {
    for (const f of list) findings.push({ ...f, state, width });
  };
  const save = async (page, name, state, width) => {
    const r = await pageShot(page);
    if (r.error) {
      add([{ rule: 'screenshot', level: 'warn', where: 'page', message: `could not take a screenshot: ${r.error}` }], state, width);
      return;
    }
    if (r.cut) coverage.shotsCut.push({ name, height: r.cut });
    shots.push(out.write(name, r.buf));
  };
  const probeOpts = { sample: opts.sample !== false };

  try {
    for (const st of states) {
      for (const w of widths) {
        const context = await browser.newContext({
          viewport: { width: w, height: HEIGHT_FOR[w] || 900 },
          deviceScaleFactor: 1,
          reducedMotion: 'reduce',
        });
        const page = await context.newPage();
        const jsErrors = [];
        page.on('pageerror', (e) => jsErrors.push(String(e.message || e).split('\n')[0]));
        try {
          let resp;
          try {
            resp = await page.goto(st.url, { waitUntil: 'load', timeout: 30000 });
          } catch (e) {
            add([{ rule: 'load', level: 'fail', where: st.url, message: `could not load: ${String(e.message).split('\n')[0]}` }], st.name, w);
            continue;
          }
          if (resp && resp.status() >= 400) {
            add([{ rule: 'load', level: 'fail', where: st.url, message: `HTTP ${resp.status()}` }], st.name, w);
            continue;
          }
          if (st.name !== 'default' && !allowedOrigin(page.url())) {
            // A state URL that redirected somewhere else: don't measure or screenshot it.
            add([{ rule: 'load', level: 'fail', where: st.url, message: `redirected to ${page.url()}, outside the page's origin; not checked` }], st.name, w);
            continue;
          }
          await settle(page, opts.wait ?? 150, opts.waitFor);
          if (out) await save(page, `${st.name}-${w}.png`, st.name, w);
          const data = await page.evaluate(probe, probeOpts);
          const res = evaluateSnapshot(data);
          contrastSkipped += res.contrastSkipped;
          if (data.coverage) {
            for (const smp of data.coverage.sampled) {
              if (!coverage.sampled.some((x) => x.sel === smp.sel)) coverage.sampled.push(smp);
            }
            coverage.sampledElements = Math.max(coverage.sampledElements, data.coverage.sampledElements);
            coverage.overCap = Math.max(coverage.overCap, data.coverage.overCap);
          }
          add(res.findings, st.name, w);
          for (const msg of [...new Set(jsErrors)].slice(0, 3)) {
            add([{ rule: 'js-error', level: 'warn', where: 'console', message: msg }], st.name, w);
          }
          if (w === widths[widths.length - 1]) {
            fingerprints[st.name] = await page.evaluate(contentFingerprint);
            if (st.name === 'default') baseData = data;
          }

          if (st.name === 'default' && w === widths[widths.length - 1]) {
            add(checkFocus(await focusWalk(page)), st.name, w);
          }
          if (st.name === 'default' && stress && (w === widths[0] || w === widths[widths.length - 1])) {
            const clipped = (d) => [...d.texts, ...(d.clipBoxes || [])];
            const before = [...checkOverflow(clipped(data)), ...checkHorizontal(data.doc, data.offRight, data.viewport, data.offscreenRight)];
            const changed = await page.evaluate(lengthenText);
            if (changed) {
              await page.waitForTimeout(50);
              const longer = await page.evaluate(probe, probeOpts);
              const after = [...checkOverflow(clipped(longer)), ...checkHorizontal(longer.doc, longer.offRight, longer.viewport, longer.offscreenRight)];
              const fresh = newFindings(before, after).map((f) => ({
                ...f,
                rule: 'long-text',
                level: 'warn',
                message: `with longer real-world text: ${f.message}`,
              }));
              add(fresh, st.name, w);
              if (out && fresh.length) await save(page, `default-${w}-longtext.png`, st.name, w);
            }
          }
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    if (own) await browser.close();
  }

  if (baseData) add(checkStates(manifest, baseData, fingerprints), 'all', null);
  add(checkCoverage(coverage, contrastSkipped, { strict: !!opts.strict }), 'all', null);

  const result = {
    target,
    url: resolved.url,
    statesFile: statesPath,
    states: states.map((s) => s.name),
    skippedStates: manifest ? Object.entries(manifest.states).filter(([, v]) => v && typeof v === 'object' && v.skip !== undefined).map(([k, v]) => ({ state: k, reason: String(v.skip) })) : [],
    widths,
    outDir,
    screenshots: shots,
    contrastSkipped,
    coverage,
    strict: !!opts.strict,
    browser: via,
    findings,
  };
  // The writer for report.md / report.json goes with the result but not into the JSON.
  Object.defineProperty(result, 'out', { value: out, enumerable: false });
  return result;
}

export { MANIFEST };
