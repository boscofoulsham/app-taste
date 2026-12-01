// Orchestrates one check: load the target (and each declared state) at each
// viewport width, screenshot it, measure it with probe.js, judge it with
// rules.js, and run two interactive checks (keyboard focus, long-text stress).

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { probe, lengthenText, contentFingerprint, focusProbe } from './probe.js';
import {
  evaluateSnapshot, checkFocus, checkStates, checkOverflow, checkHorizontal, newFindings,
} from './rules.js';
import { launchBrowser } from './browser.js';

export class UsageError extends Error {}

export const DEFAULT_WIDTHS = [375, 768, 1280];
const HEIGHT_FOR = { 375: 812, 768: 1024, 1280: 800 };
const MARKER = '.app-taste-output';
const OUR_FILES = /^(.+-\d+(-longtext)?\.png|report\.(md|json))$/;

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
  const slug = basename(p, extname(p)).replace(/[^a-z0-9]+/gi, '-') || 'page';
  return { url: pathToFileURL(p).href, file: p, slug };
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

export function stateUrls(manifest, baseUrl) {
  const list = [{ name: 'default', url: baseUrl }];
  if (!manifest) return list;
  for (const [name, v] of Object.entries(manifest.states)) {
    if (v && typeof v === 'object' && v.skip !== undefined) continue;
    const rel = typeof v === 'string' ? v : v.url;
    list.push({ name, url: new URL(rel, baseUrl).href });
  }
  return list;
}

/** Make sure we only ever write into a folder that is empty or already ours. */
export function prepareOutDir(outDir, { force = false } = {}) {
  if (existsSync(outDir)) {
    if (!statSync(outDir).isDirectory()) throw new UsageError(`--out ${outDir} exists and is not a folder`);
    const entries = readdirSync(outDir);
    const ours = entries.includes(MARKER);
    if (entries.length && !ours && !force) {
      throw new UsageError(`--out ${outDir} already has files that app-taste didn't write. Pick another folder or pass --force.`);
    }
    if (ours) {
      // Clear our own stale screenshots and reports from the last run, nothing else.
      for (const e of entries) if (OUR_FILES.test(e)) unlinkSync(join(outDir, e));
    }
  } else {
    mkdirSync(outDir, { recursive: true });
  }
  writeFileSync(join(outDir, MARKER), 'Written by app-taste check. Safe to delete.\n');
}

async function settle(page, waitMs, waitFor) {
  try { await page.evaluate(() => (document.fonts ? document.fonts.ready.then(() => true) : true)); } catch { /* ignore */ }
  if (waitFor) await page.waitForSelector(waitFor, { timeout: 15000 });
  if (waitMs) await page.waitForTimeout(waitMs);
}

async function focusWalk(page, maxTabs = 40) {
  const results = [];
  const seen = new Set();
  for (let i = 0; i < maxTabs; i++) {
    await page.keyboard.press('Tab');
    const r = await page.evaluate(focusProbe);
    if (!r) break;
    const key = r.sel;
    if (seen.has(key) && i > 0) break; // wrapped around
    seen.add(key);
    results.push(r);
  }
  return results;
}

/**
 * Run every check. Returns a plain object (also written as report.json).
 * opts: { states, widths, out, force, wait, waitFor, screenshots, stress, browser, cwd }
 */
export async function runCheck(target, opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const resolved = resolveTarget(target, cwd);
  const { manifest, path: statesPath } = loadStates(opts.states ? resolve(cwd, opts.states) : null, resolved);
  const widths = (opts.widths && opts.widths.length ? opts.widths : DEFAULT_WIDTHS).slice().sort((a, b) => a - b);
  const screenshots = opts.screenshots !== false;
  const stress = opts.stress !== false;
  const outDir = resolve(cwd, opts.out || join('.app-taste', resolved.slug));
  if (screenshots) prepareOutDir(outDir, { force: opts.force });

  const own = !opts.browser;
  const { browser, via } = own ? await launchBrowser() : { browser: opts.browser, via: 'caller' };
  const states = stateUrls(manifest, resolved.url);
  const findings = [];
  const shots = [];
  const fingerprints = {};
  let baseData = null;
  let contrastSkipped = 0;

  const add = (list, state, width) => {
    for (const f of list) findings.push({ ...f, state, width });
  };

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
          await settle(page, opts.wait ?? 150, opts.waitFor);
          if (screenshots) {
            const file = join(outDir, `${st.name}-${w}.png`);
            await page.screenshot({ path: file, fullPage: true });
            shots.push(file);
          }
          const data = await page.evaluate(probe, {});
          const res = evaluateSnapshot(data);
          contrastSkipped += res.contrastSkipped;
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
            const before = [...checkOverflow(data.texts), ...checkHorizontal(data.doc, data.offRight, data.viewport, data.offscreenRight)];
            const changed = await page.evaluate(lengthenText);
            if (changed) {
              await page.waitForTimeout(50);
              const longer = await page.evaluate(probe, {});
              const after = [...checkOverflow(longer.texts), ...checkHorizontal(longer.doc, longer.offRight, longer.viewport, longer.offscreenRight)];
              const fresh = newFindings(before, after).map((f) => ({
                ...f,
                rule: 'long-text',
                level: 'warn',
                message: `with longer real-world text: ${f.message}`,
              }));
              add(fresh, st.name, w);
              if (screenshots && fresh.length) {
                const file = join(outDir, `default-${w}-longtext.png`);
                await page.screenshot({ path: file, fullPage: true });
                shots.push(file);
              }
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

  const result = {
    target,
    url: resolved.url,
    statesFile: statesPath,
    states: states.map((s) => s.name),
    skippedStates: manifest ? Object.entries(manifest.states).filter(([, v]) => v && typeof v === 'object' && v.skip !== undefined).map(([k, v]) => ({ state: k, reason: String(v.skip) })) : [],
    widths,
    outDir: screenshots ? outDir : null,
    screenshots: shots,
    contrastSkipped,
    browser: via,
    findings,
  };
  return result;
}
