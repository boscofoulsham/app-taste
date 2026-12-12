// Orchestrates one check: load the target (and each declared state) at each
// viewport width, screenshot it, measure it with probe.js, judge it with
// rules.js, and run two interactive checks (keyboard focus, long-text stress).

import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  probe, lengthenText, contentFingerprint, focusPrepare, focusBlur, focusRestore, focusDone, finishAnimations,
} from './probe.js';
import {
  evaluateSnapshot, checkFocus, checkStates, checkOverflow, checkHorizontal, newFindings, checkCoverage,
} from './rules.js';
import { launchBrowser, isNetworkOff } from './browser.js';
import { prepareOutDir as prepare, OutDirError, MANIFEST, lockOutDir } from './outdir.js';
import { focusPixels } from './png.js';
import { Guard, blockedSummary, failedSummary, CONTEXT_OPTIONS } from './guard.js';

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

/** "Any address" as URLs write it (0, 0.0.0.0, 0x0 and [0::0] all become one of these). */
export const UNSPECIFIED = new Set(['0.0.0.0', '[::]', '[::ffff:0:0]']);

/** Turn a CLI target (URL, file or folder) into a URL plus a few facts about it. */
export function resolveTarget(target, cwd = process.cwd()) {
  if (!target) throw new UsageError('missing target: give a URL or an .html file');
  if (/^(https?|file):\/\//i.test(target)) {
    const u = new URL(target);
    if (UNSPECIFIED.has(u.hostname)) {
      // python3 -m http.server and many dev servers print http://0.0.0.0:<port>/. That is the
      // address they listen on, not one to open: say what to type instead.
      const port = u.port ? `:${u.port}` : '';
      const rest = u.pathname + u.search + u.hash;
      throw new UsageError(`${u.hostname} is the address a server listens on, not one to open. Use ${u.protocol}//127.0.0.1${port}${rest} or ${u.protocol}//localhost${port}${rest}`);
    }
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
export function stateUrlAllowed(url, baseUrl, rootDir = null) {
  const u = new URL(url);
  const b = new URL(baseUrl);
  if (b.protocol === 'file:') {
    if (u.protocol !== 'file:' || (u.host && u.host !== b.host)) return false;
    const folder = rootDir || dirname(fileURLToPath(b));
    let p = fileURLToPath(u);
    let root = folder;
    try { root = realpathSync(folder); } catch { /* keep */ }
    try { p = realpathSync(p); } catch { /* a page that doesn't exist yet fails to load later */ }
    const rel = relative(root, p);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  }
  return u.origin === b.origin;
}

export function stateUrls(manifest, baseUrl, { anyUrl = false, root = null } = {}) {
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
    let ok;
    try {
      ok = anyUrl || stateUrlAllowed(url, baseUrl, root);
    } catch (e) {
      // e.g. an encoded slash (%2f) in a file path: Node refuses to turn it into a path.
      throw new UsageError(`states file: state "${name}" has a URL app-taste can't use: ${rel} (${String(e.message).split('\n')[0]})`);
    }
    if (!ok) {
      const where = new URL(baseUrl).protocol === 'file:' ? (root ? `the --root folder (${root})` : "the page's own folder") : `the page's origin (${new URL(baseUrl).origin})`;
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
  return rest(page);
}

/** Finish entrance animations and transitions so contrast is measured at rest. See probe.js. */
async function rest(page) {
  try { return await page.evaluate(finishAnimations, 2000); } catch { return null; }
}

// Tab presses the walk may spend in total, including those inside frames it can't look into.
const MAX_PRESSES = 120;

/**
 * Press Tab up to maxTabs times. For each stop, screenshot the box around the focused
 * element, blur it, screenshot again, focus it again and screenshot a third time. Pixels that
 * changed on blur and came back on focus are the focus indicator, wherever it is drawn (the
 * element, its label, a sibling, its parent); nothing like that means no visible focus
 * indicator. When the box is off screen, fall back to comparing computed styles.
 * The walk goes into open shadow roots and same-origin frames. Frames from another origin
 * can't be looked into: their Tab stops are counted and reported as not checked.
 * Returns { results, walk: { stops, ended, frames, error } }.
 */
async function focusWalk(page, maxTabs = 40) {
  const results = [];
  const frames = new Map();
  const walk = { stops: 0, ended: 'left the page', frames: [], error: null };
  const shot = (clip) => page.screenshot({ clip, animations: 'disabled', caret: 'hide', scale: 'css' });
  try {
    for (let presses = 0; ; presses++) {
      if (results.length >= maxTabs) { walk.ended = 'limit'; break; }
      if (presses >= MAX_PRESSES) { walk.ended = 'limit'; break; }
      await page.keyboard.press('Tab');
      const info = await page.evaluate(focusPrepare);
      if (!info) { walk.ended = 'left the page'; break; }
      if (info.wrapped) { walk.ended = 'wrapped'; break; }
      if (info.frame) {
        const f = frames.get(info.sel) || { sel: info.sel, kind: info.kind, presses: 0 };
        f.presses++;
        frames.set(info.sel, f);
        continue;
      }
      let pixels = null;
      let plainStyles = '';
      try {
        const a = info.region ? await shot(info.region) : null;
        plainStyles = await page.evaluate(focusBlur);
        const b = info.region ? await shot(info.region) : null;
        await page.evaluate(focusRestore);
        const c = info.region ? await shot(info.region) : null;
        if (a && b) pixels = focusPixels(a, b, c);
      } catch {
        pixels = null; // fall back to styles
      } finally {
        await page.evaluate(focusRestore);
        await page.evaluate(focusDone);
      }
      const changed = pixels === null ? info.styles !== plainStyles : pixels >= MIN_FOCUS_PIXELS;
      results.push({ sel: info.sel, changed, pixels, method: pixels === null ? 'styles' : 'pixels' });
    }
  } catch (e) {
    walk.ended = 'error';
    walk.error = String(e.message || e).split('\n')[0].slice(0, 120);
  }
  walk.stops = results.length;
  walk.frames = [...frames.values()];
  return { results, walk };
}

/** Screenshot the whole page, cut at MAX_SHOT_HEIGHT. Returns { buf, cut } or { error }. */
async function pageShot(page) {
  try {
    const size = await page.evaluate(() => ({
      w: Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0),
      h: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0),
    }));
    const o = { fullPage: true, animations: 'disabled', timeout: 60000 };
    if (size.h > MAX_SHOT_HEIGHT) {
      const buf = await page.screenshot({ ...o, clip: { x: 0, y: 0, width: size.w, height: MAX_SHOT_HEIGHT } });
      return { buf, cut: size.h };
    }
    return { buf: await page.screenshot(o), cut: 0 };
  } catch (e) {
    return { error: String(e.message || e).split('\n')[0] };
  }
}

const CHROMIUM_FILE_BLOCK = /Not allowed to load local resource: (\S+)/;

/** "could not load <url>" for a page or state the guard fetched but couldn't get. */
function couldNotLoad(entry) {
  const error = entry.error.replace('(nothing is listening there)', '(nothing is listening there: is the server running?)');
  return `could not load ${entry.url}: ${error}`;
}

/** The browser's reason a page didn't load, without Playwright's prefix and call log. */
function browserError(e, st) {
  return String((e && e.message) || e).split('\n')[0].replace(/^page\.goto: /, '').split(st.load).join(st.url).replace(/ at \S+$/, '').trim();
}

/**
 * page.goto, following a redirect. guard.js fetches each redirect hop itself and, for a page
 * load, aborts the first navigation and starts a new one at the last hop's URL; this waits for
 * that one. Throws like page.goto when nothing could be loaded.
 */
async function gotoFollowing(page, guard, url, timeout = 30000) {
  try {
    return await page.goto(url, { waitUntil: 'load', timeout });
  } catch (e) {
    const next = guard.followed(page);
    if (!next) throw e;
    const resp = await next;
    if (!resp) throw e;
    return resp;
  }
}

/**
 * Run every check. Returns a plain object (also written as report.json).
 * opts: { states, widths, out, force, wait, waitFor, screenshots, stress, browser, cwd,
 *         anyStateUrl, allowHosts, root, sample, strict }
 * Tests only: opts.resolve (a stub DNS resolver) and opts.kindOf (which addresses count as
 * local); see guard.js and fetch.js. opts.loadTimeout: how long a page load may take (30s).
 * opts.fetchTimeout: how long one request the page makes may take (30s).
 * When screenshots are on, the output folder stays locked until result.out.release() (the
 * CLI calls it after writing the report) or the process exits.
 */
export async function runCheck(target, opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const resolved = resolveTarget(target, cwd);
  let rootDir = null;
  if (opts.root) {
    if (!resolved.file) throw new UsageError('--root only applies to a file target');
    rootDir = resolve(cwd, opts.root);
    if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) throw new UsageError(`--root ${opts.root} is not a folder`);
    rootDir = realpathSync(rootDir);
    if (!existsSync(resolved.file)) throw new UsageError(`not found: ${target}`);
    const rel = relative(rootDir, realpathSync(resolved.file));
    if (rel.startsWith('..') || isAbsolute(rel)) throw new UsageError(`--root ${opts.root} doesn't contain ${target}`);
  } else if (resolved.file) {
    if (!existsSync(resolved.file)) throw new UsageError(`not found: ${target}`);
    rootDir = realpathSync(dirname(resolved.file));
  }
  const { manifest, path: statesPath } = loadStates(opts.states ? resolve(cwd, opts.states) : null, resolved);
  const widths = (opts.widths && opts.widths.length ? opts.widths : DEFAULT_WIDTHS).slice().sort((a, b) => a - b);
  const screenshots = opts.screenshots !== false;
  const stress = opts.stress !== false;
  const states = stateUrls(manifest, resolved.url, { anyUrl: !!opts.anyStateUrl, root: opts.root ? rootDir : null });

  // What the browser may load: the page's folder (served at a made-up origin) or its origin.
  // Each state gets its own guard, so a folder or origin that --any-state-url opens for one
  // state isn't open to the others. They share one list of what was refused.
  const refusedAll = [];
  for (const st of states) {
    try {
      st.guard = new Guard({ allowHosts: opts.allowHosts || [], typed: [resolved.url], blocked: refusedAll, resolve: opts.resolve, kindOf: opts.kindOf, fetchTimeout: opts.fetchTimeout });
    } catch (e) {
      throw new UsageError(e.message);
    }
    if (resolved.file) st.guard.addRoot(rootDir);
    try {
      st.load = st.guard.loadUrl(st.url, { addFolder: !!opts.anyStateUrl });
    } catch (e) {
      throw new UsageError(`state "${st.name}": ${e.message}`);
    }
  }

  // A caller's browser must have come from launchBrowser(): the request filter relies on the
  // browser having no network of its own.
  if (opts.browser && !isNetworkOff(opts.browser)) {
    throw new Error('runCheck: opts.browser must come from launchBrowser(), which switches its network off');
  }

  let out = null;
  let release = () => {};
  if (screenshots) {
    const defaultRoot = resolve(cwd, '.app-taste');
    const outDir = resolve(cwd, opts.out || join('.app-taste', resolved.slug));
    release = await lockOutDir(outDir, {
      onWait: (o) => process.stderr.write(`app-taste: waiting for another run${o ? ` (process ${o.pid})` : ''} writing to ${outDir}\n`),
    });
    try {
      const madeRoot = !opts.out && !existsSync(defaultRoot);
      const planned = ['report.json', 'report.md'];
      for (const st of states) for (const w of widths) planned.push(`${st.name}-${w}.png`);
      for (const w of new Set([widths[0], widths[widths.length - 1]])) planned.push(`default-${w}-longtext.png`);
      out = prepareOutDir(outDir, { force: opts.force, planned });
      // We made .app-taste/ just now, so keep it out of git without asking anyone to edit .gitignore.
      if (madeRoot) writeFileSync(join(defaultRoot, '.gitignore'), '# Written by app-taste check: screenshots and reports, not source.\n*\n');
    } catch (e) {
      release();
      throw e;
    }
    out.release = release;
  }
  const outDir = out ? out.dir : null;

  const own = !opts.browser;
  let browser;
  let via;
  try {
    ({ browser, via } = own ? await launchBrowser() : { browser: opts.browser, via: 'caller' });
  } catch (e) {
    release();
    throw e;
  }
  const findings = [];
  const shots = [];
  const fingerprints = {};
  let baseData = null;
  let contrastSkipped = 0;
  const coverage = { sampled: [], sampledElements: 0, overCap: 0, shotsCut: [], focus: null };
  const animations = { finished: 0, stopped: 0, still: false };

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
  const noteAnimations = (a) => {
    if (!a) return;
    animations.finished = Math.max(animations.finished, a.finished);
    animations.stopped = Math.max(animations.stopped, a.stopped);
    if (a.still) animations.still = true;
  };
  const probeOpts = { sample: opts.sample !== false };

  // Errors in app-taste or the browser (not in the page): the run goes on to the next state
  // and width, the report says what couldn't be checked, and the CLI exits 2.
  const errors = [];
  try {
    pages: for (const st of states) {
      for (const w of widths) {
        let context = null;
        // Requests this page tried to make outside its folder or origin.
        const refused = [];
        try {
          context = await browser.newContext({
            viewport: { width: w, height: HEIGHT_FOR[w] || 900 },
            deviceScaleFactor: 1,
            reducedMotion: 'reduce',
            ...CONTEXT_OPTIONS,
          });
          const guard = st.guard;
          await guard.attach(context, (b) => refused.push(b));
          const page = await context.newPage();
          const jsErrors = [];
          page.on('pageerror', (e) => jsErrors.push(String(e.message || e).split('\n')[0]));
          page.on('console', (m) => {
            const hit = m.type() === 'error' && CHROMIUM_FILE_BLOCK.exec(m.text());
            if (hit) guard.note((b) => refused.push(b), { url: hit[1], host: 'file', kind: 'file URL', why: 'file:// from a page' });
          });
          const home = new URL(st.load).origin;
          // Fail closed: the page (and every frame in it) must still be where we sent it.
          const leftHome = () => {
            const nav = refused.find((b) => b.mainFrame);
            if (nav && nav.why === 'local address') {
              return `${nav.host} is at ${nav.address}, a ${nav.addressKind} address. app-taste only connects to a local address and port written in the target URL or --allow-host, with the address as an IP or localhost (http://127.0.0.1:<port>/ or http://localhost:<port>/), not one a states file or the page points at`;
            }
            if (nav && nav.why === 'fetch failed') return couldNotLoad(nav);
            if (nav) return `tried to leave for ${nav.url}, which was blocked`;
            let now = page.url();
            try {
              if (new URL(now).origin !== home) return `ended up at ${guard.displayUrl(now)}, outside the page's ${resolved.file ? 'folder' : 'origin'}`;
            } catch {
              return `ended up at ${now}`;
            }
            for (const f of page.frames()) {
              now = f.url();
              if (!guard.frameOk(now)) return `has a frame showing ${now}, outside the page's ${resolved.file ? 'folder' : 'origin'}`;
            }
            return null;
          };
          const notChecked = (why) => add([{ rule: 'load', level: 'fail', where: st.url, message: `${why}; not checked` }], st.name, w);

          let resp;
          try {
            resp = await gotoFollowing(page, guard, st.load, opts.loadTimeout);
          } catch (e) {
            // A page that never loaded is left on about:blank or Chromium's error page. That is
            // not the page leaving its origin: say why it didn't load (from the guard's record
            // when app-taste fetched it, else from the browser's own error).
            const now = page.url();
            const blank = !now || now === 'about:blank' || now.startsWith('chrome-error:');
            const left = blank && !refused.some((b) => b.mainFrame) ? null : leftHome();
            if (left) notChecked(left);
            else add([{ rule: 'load', level: 'fail', where: st.url, message: `could not load ${st.url}: ${browserError(e, st)}` }], st.name, w);
            continue;
          }
          if (resp && resp.status() >= 400) {
            add([{ rule: 'load', level: 'fail', where: st.url, message: `HTTP ${resp.status()}` }], st.name, w);
            continue;
          }
          if (leftHome()) { notChecked(leftHome()); continue; }
          noteAnimations(await settle(page, opts.wait ?? 150, opts.waitFor));
          if (leftHome()) { notChecked(leftHome()); continue; }
          if (out) await save(page, `${st.name}-${w}.png`, st.name, w);
          let data;
          try {
            data = await page.evaluate(probe, probeOpts);
          } catch (e) {
            notChecked(leftHome() || `the page changed while it was being measured (${String(e.message).split('\n')[0]})`);
            continue;
          }
          if (leftHome()) { notChecked(leftHome()); continue; }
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
            const { results, walk } = await focusWalk(page);
            coverage.focus = walk;
            add(checkFocus(results), st.name, w);
          }
          if (st.name === 'default' && stress && (w === widths[0] || w === widths[widths.length - 1])) {
            const clipped = (d) => [...d.texts, ...(d.clipBoxes || [])];
            const before = [...checkOverflow(clipped(data)), ...checkHorizontal(data.doc, data.offRight, data.viewport, data.offscreenRight)];
            const changed = await page.evaluate(lengthenText);
            if (changed) {
              await page.waitForTimeout(50);
              await rest(page);
              if (leftHome()) continue;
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
        } catch (e) {
          errors.push({ state: st.name, width: w, message: String((e && e.message) || e).split('\n')[0].slice(0, 300) });
          if (!browser.isConnected()) break pages;
        } finally {
          // An event stream that hasn't answered yet is reported when it times out (2s at
          // most): wait for that, so whether it's reported doesn't depend on the page's speed.
          await st.guard.streamsSettled().catch(() => {});
          if (context) await context.close().catch(() => {});
        }
      }
    }
  } finally {
    if (own) await browser.close().catch(() => {});
  }

  if (baseData) add(checkStates(manifest, baseData, fingerprints), 'all', null);
  add(checkCoverage(coverage, contrastSkipped, { strict: !!opts.strict }), 'all', null);
  const blocked = blockedSummary(refusedAll, { fileTarget: !!resolved.file });
  if (blocked) add([{ rule: 'blocked', level: 'warn', where: 'page', message: blocked }], 'all', null);
  const failed = failedSummary(refusedAll);
  if (failed) add([{ rule: 'fetch-failed', level: 'warn', where: 'page', message: failed }], 'all', null);

  const result = {
    target,
    url: resolved.url,
    root: rootDir,
    statesFile: statesPath,
    states: states.map((s) => s.name),
    skippedStates: manifest ? Object.entries(manifest.states).filter(([, v]) => v && typeof v === 'object' && v.skip !== undefined).map(([k, v]) => ({ state: k, reason: String(v.skip) })) : [],
    widths,
    outDir,
    screenshots: shots,
    contrastSkipped,
    coverage,
    animations,
    blocked: refusedAll.filter((b) => b.why !== 'fetch failed').length,
    failed: refusedAll.filter((b) => b.why === 'fetch failed').length,
    errors,
    strict: !!opts.strict,
    browser: via,
    findings,
  };
  // The writer for report.md / report.json goes with the result but not into the JSON.
  Object.defineProperty(result, 'out', { value: out, enumerable: false });
  Object.defineProperty(result, 'blockedRequests', { value: refusedAll.slice(), enumerable: false });
  return result;
}

export { MANIFEST };
