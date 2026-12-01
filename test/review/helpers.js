// Shared helpers for the independent review tests (Gate 2).
// Run with: node --test test/review/*.test.js
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { runCheck } from '../../checks/run.js';
import { launchBrowser } from '../../checks/browser.js';

export const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const good = (f) => join(root, 'test', 'review', 'fixtures', 'good', f);
export const bad = (f) => join(root, 'test', 'review', 'fixtures', 'bad', f);

let shared = null;
export async function browser() {
  if (!shared) shared = (await launchBrowser()).browser;
  return shared;
}
export async function closeBrowser() {
  if (shared) await shared.close();
  shared = null;
}

/** Run the checker in-process without screenshots. Returns the findings list. */
export async function check(file, opts = {}) {
  const r = await runCheck(file, { screenshots: false, stress: false, widths: [1280], ...opts, browser: await browser() });
  return r;
}

export const fails = (r, rule) => r.findings.filter((f) => f.level === 'fail' && (!rule || f.rule === rule));

export function cli(args, cwd = root) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [join(root, 'bin', 'app-taste.js'), ...args], { cwd, env: process.env });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}
