// Finds a Chromium to drive. Tries, in order:
//   1. APP_TASTE_CHROMIUM=/path/to/chrome
//   2. the Chromium that matches this playwright-core version (npx playwright-core install chromium)
//   3. any other Playwright-downloaded Chromium in the browsers cache
//   4. an installed Google Chrome or Microsoft Edge (Playwright "channel")
// Playwright browser docs: https://playwright.dev/docs/browsers
// Launch options: https://playwright.dev/docs/api/class-browsertype#browser-type-launch

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, platform } from 'node:os';

export class NoBrowserError extends Error {}

function cacheDirs() {
  const dirs = [];
  if (process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== '0') dirs.push(process.env.PLAYWRIGHT_BROWSERS_PATH);
  const p = platform();
  if (p === 'darwin') dirs.push(join(homedir(), 'Library', 'Caches', 'ms-playwright'));
  else if (p === 'win32') dirs.push(join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'ms-playwright'));
  else dirs.push(join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'ms-playwright'));
  return dirs;
}

/** Any Playwright-downloaded Chromium build, newest first. */
export function findCachedChromium() {
  const rel = {
    linux: [['chrome-linux64', 'chrome'], ['chrome-linux', 'chrome']],
    darwin: [
      ['chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
      ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
      ['chrome-mac-x64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
    ],
    win32: [['chrome-win64', 'chrome.exe'], ['chrome-win', 'chrome.exe']],
  }[platform()] || [];
  for (const dir of cacheDirs()) {
    let entries = [];
    try { entries = readdirSync(dir); } catch { continue; }
    const builds = entries.filter((e) => /^chromium-\d+$/.test(e)).sort((a, b) => +b.split('-')[1] - +a.split('-')[1]);
    for (const b of builds) {
      for (const parts of rel) {
        const exe = join(dir, b, ...parts);
        if (existsSync(exe)) return exe;
      }
    }
  }
  return null;
}

export async function launchBrowser() {
  const { chromium } = await import('playwright-core');
  const tried = [];
  const attempts = [];
  if (process.env.APP_TASTE_CHROMIUM) attempts.push(['APP_TASTE_CHROMIUM', { executablePath: process.env.APP_TASTE_CHROMIUM }]);
  attempts.push(['playwright chromium', {}]);
  const cached = findCachedChromium();
  if (cached) attempts.push(['cached chromium ' + cached, { executablePath: cached }]);
  attempts.push(['chrome', { channel: 'chrome' }]);
  attempts.push(['msedge', { channel: 'msedge' }]);
  for (const [label, opts] of attempts) {
    try {
      const browser = await chromium.launch({ headless: true, ...opts });
      return { browser, via: label };
    } catch (e) {
      tried.push(`${label}: ${String(e.message).split('\n')[0]}`);
    }
  }
  throw new NoBrowserError(
    'No Chromium found. Install one with:\n  npx playwright-core install chromium\n' +
    'or install Google Chrome, or set APP_TASTE_CHROMIUM=/path/to/chrome.\nTried:\n  ' + tried.join('\n  '),
  );
}
