// Finds a Chromium to drive. Tries, in order:
//   1. APP_TASTE_CHROMIUM=/path/to/chrome
//   2. the Chromium that matches this playwright-core version (npx playwright-core install chromium)
//   3. any other Playwright-downloaded Chromium in the browsers cache
//   4. an installed Google Chrome or Microsoft Edge (Playwright "channel")
// Playwright browser docs: https://playwright.dev/docs/browsers
// Launch options: https://playwright.dev/docs/api/class-browsertype#browser-type-launch
//
// The browser gets no network of its own. Some requests never reach Playwright's
// context.route() (a SharedWorker's, a speculation-rules prerender, WebSockets opened in a
// worker, WebRTC), so a filter alone can't stop a page reaching a local service. Instead:
//   - every connection goes to a proxy whose host can't be resolved, loopback included
//     (by default Chromium never proxies localhost; "<-loopback>" removes that exception);
//   - the host resolver answers "not found" for every name, so DNS can't be used either;
//   - WebRTC may only use proxied TCP, so it sends no UDP;
//   - SharedWorker is switched off.
// Everything the page is allowed to load is fetched by app-taste in Node and handed to the
// browser (guard.js), so none of it needs the browser's network. Each of the proxy and the
// resolver rule is enough on its own (round4-fixes.test.js launches with one at a time), so a
// Chrome whose proxy is set by managed policy, which overrides --proxy-server, still has no
// network: the resolver rule refuses IP literals too. Playwright's default headless shell
// doesn't read managed policies at all. launchBrowser() then checks the result: it opens a
// listener on 127.0.0.1 for a moment and makes sure the browser, with no route installed,
// can't reach it. If it can, for whatever reason, it refuses to run.
// Chromium switches: https://source.chromium.org/chromium/chromium/src/+/main:net/base/host_mapping_rules.h
//   (--host-resolver-rules), https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md
//   (--proxy-server, --proxy-bypass-list, "<-loopback>"),
//   https://source.chromium.org/chromium/chromium/src/+/main:content/public/common/content_switches.cc
//   (--force-webrtc-ip-handling-policy), --disable-blink-features (Blink runtime features).

import { existsSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { homedir, platform } from 'node:os';

export class NoBrowserError extends Error {}
export class NetworkNotOffError extends Error {}

export const NETWORK_OFF_ARGS = [
  '--proxy-server=http://app-taste-no-network.invalid:9',
  '--proxy-bypass-list=<-loopback>',
  '--host-resolver-rules=MAP * ~NOTFOUND',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--disable-blink-features=SharedWorker',
];

const offline = new WeakSet();

/** Was this browser launched by launchBrowser(), with its network off and checked? */
export function isNetworkOff(browser) {
  return offline.has(browser);
}

/**
 * Open a listener on 127.0.0.1 and make sure a page in this browser, with nothing routed,
 * can't reach it, by plain navigation or by fetch. Throws NetworkNotOffError if it can.
 */
export async function checkNetworkOff(browser) {
  let hits = 0;
  const srv = createServer((req, res) => { hits++; res.writeHead(200, { 'access-control-allow-origin': '*' }); res.end('reached'); });
  await new Promise((ok, no) => { srv.once('error', no); srv.listen(0, '127.0.0.1', ok); });
  const url = `http://127.0.0.1:${srv.address().port}/`;
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    await page.goto(url, { timeout: 10000 }).catch(() => {});
    await page.evaluate((u) => fetch(u).then(() => 1, () => 0), url).catch(() => {});
    await page.goto(`http://localhost:${srv.address().port}/`, { timeout: 10000 }).catch(() => {});
  } finally {
    await context.close().catch(() => {});
    srv.close();
    srv.closeAllConnections?.();
  }
  if (hits) {
    throw new NetworkNotOffError(
      'this browser can still reach the network directly, so app-taste could not stop a page from reaching local services. ' +
      'Use Playwright\'s Chromium instead: npx playwright-core install chromium',
    );
  }
}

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

/** opts.args is for tests only: the switches that take the network away. */
export async function launchBrowser({ args = NETWORK_OFF_ARGS } = {}) {
  const { chromium } = await import('playwright-core');
  const tried = [];
  let netFail = false;
  const attempts = [];
  if (process.env.APP_TASTE_CHROMIUM) attempts.push(['APP_TASTE_CHROMIUM', { executablePath: process.env.APP_TASTE_CHROMIUM }]);
  attempts.push(['playwright chromium', {}]);
  const cached = findCachedChromium();
  if (cached) attempts.push(['cached chromium ' + cached, { executablePath: cached }]);
  attempts.push(['chrome', { channel: 'chrome' }]);
  attempts.push(['msedge', { channel: 'msedge' }]);
  for (const [label, opts] of attempts) {
    let browser;
    try {
      browser = await chromium.launch({ headless: true, ...opts, args });
    } catch (e) {
      tried.push(`${label}: ${String(e.message).split('\n')[0]}`);
      continue;
    }
    try {
      await checkNetworkOff(browser);
    } catch (e) {
      await browser.close().catch(() => {});
      if (e instanceof NetworkNotOffError) { netFail = true; tried.push(`${label}: ${e.message}`); continue; }
      throw e;
    }
    offline.add(browser);
    return { browser, via: label };
  }
  throw new NoBrowserError(
    (netFail ? 'No Chromium found that app-taste can cut off from the network. ' : 'No Chromium found. ') + 'Install one with:\n  npx playwright-core install chromium\n' +
    'or install Google Chrome, or set APP_TASTE_CHROMIUM=/path/to/chrome.\nTried:\n  ' + tried.join('\n  '),
  );
}
