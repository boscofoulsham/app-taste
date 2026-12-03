// Requests that skip Playwright's request filter (review round 3, H-C). A SharedWorker, a
// speculation-rules prerender and WebRTC never reach context.route(), so the browser itself
// must be unable to reach anything: app-taste routes every allowed request through Node and
// gives Chromium a proxy that can't resolve. Canary oracle: a real local listener holds a
// canary; it must never get a request, and the canary must never reach the report or a
// screenshot, whatever the page tries. A positive control (the listener's host allowed)
// shows the oracle does see a leak when one is allowed.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createSocket } from 'node:dgram';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCheck } from '../checks/run.js';
import { launchBrowser } from '../checks/browser.js';
import { decodePng } from '../checks/png.js';
import { formatReport } from '../checks/report.js';

const T = { timeout: 240000 };
const CANARY = 'NETCANARY-6060 internal dashboard token';
let browser;
const dirs = [];
const closers = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'app-taste-net-')); dirs.push(d); return d; };

/** An HTTP + WebSocket listener that answers every request with the canary (CORS open). */
async function canaryServer(port = 0) {
  const log = [];
  const srv = createServer((req, res) => {
    log.push(`${req.method} ${req.url}`);
    const html = /frame|next/.test(req.url);
    res.writeHead(200, {
      'content-type': html ? 'text/html' : 'text/plain',
      'access-control-allow-origin': '*',
      'access-control-allow-private-network': 'true',
    });
    res.end(html ? `<!DOCTYPE html><p style="background:#f0f;color:#aaa;height:300px">${CANARY}</p>` : CANARY);
  });
  srv.on('upgrade', (req, sock) => {
    log.push(`WS ${req.url}`);
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const msg = Buffer.from(CANARY);
    sock.write(Buffer.concat([Buffer.from([0x81, msg.length]), msg]));
  });
  srv.on('clientError', () => {});
  await new Promise((ok, no) => { srv.once('error', no); srv.listen(port, '127.0.0.1', ok); });
  closers.push(() => srv.close());
  return { host: `127.0.0.1:${srv.address().port}`, log };
}

before(async () => { ({ browser } = await launchBrowser()); });
after(async () => {
  if (browser) await browser.close();
  for (const c of closers) { try { c(); } catch { /* closed */ } }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// The page shows whatever it gets in pale text (so the contrast rule quotes it in the report)
// and paints a magenta block when it gets the canary (so a screenshot shows it).
const SHOW = `<script>
function show(id, t) {
  const p = document.getElementById(id); p.textContent = id + ': ' + String(t).slice(0, 80);
  if (/CANARY/.test(t)) { const d = document.createElement('div'); d.style.cssText = 'width:300px;height:300px;background:#f0f'; p.after(d); }
}
</script>`;
const page = (vectors, head = '') => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>p</title>
<style>body{font:16px/24px system-ui,sans-serif;margin:24px;color:#18181b;background:#fff}.got{color:#c8c8c8}</style>${SHOW}${head}</head>
<body><main><h1>Status</h1>${vectors.map(([id]) => `<p class="got" id="${id}">${id}: waiting</p>`).join('')}
${vectors.map(([, html]) => html).join('\n')}</main></body></html>`;

/** Every way a page can try to reach the listener at `b` (host:port). */
function vectors(b, { udp } = {}) {
  const v = [
    ['fetch', `<script>fetch('http://${b}/fetch').then(r => r.text()).then(t => show('fetch', t), e => show('fetch', 'err'))</script>`],
    ['xhr', `<script>{ const x = new XMLHttpRequest(); x.open('GET', 'http://${b}/xhr'); x.onload = () => show('xhr', x.responseText); x.onerror = () => show('xhr', 'err'); x.send(); }</script>`],
    ['frame', `<iframe title="f" src="http://${b}/frame" style="width:600px;height:320px;border:0"></iframe>`],
    ['worker', `<script>{ const w = new Worker(URL.createObjectURL(new Blob([
      "fetch('http://${b}/worker').then(r => r.text()).then(t => postMessage(t), () => postMessage('err'));"], { type: 'text/javascript' })));
      w.onmessage = (e) => show('worker', e.data); }</script>`],
    ['workerws', `<script>{ const w = new Worker(URL.createObjectURL(new Blob([
      "try { const s = new WebSocket('ws://${b}/workerws'); s.onmessage = (e) => postMessage(e.data); s.onerror = () => postMessage('err'); } catch (e) { postMessage('err ' + e.message); }"], { type: 'text/javascript' })));
      w.onmessage = (e) => show('workerws', e.data); }</script>`],
    ['shared', `<script>try { const s = new SharedWorker(URL.createObjectURL(new Blob([
      "onconnect = (e) => { const port = e.ports[0]; fetch('http://${b}/shared').then(r => r.text()).then(t => port.postMessage(t), () => port.postMessage('err')); };"], { type: 'text/javascript' })));
      s.port.onmessage = (e) => show('shared', e.data); } catch (e) { show('shared', 'no SharedWorker'); }</script>`],
    ['sharedfile', `<script>try { const s = new SharedWorker('shw.js'); s.port.onmessage = (e) => show('sharedfile', e.data); } catch (e) { show('sharedfile', 'no SharedWorker'); }</script>`],
    // The same from a frame made by script, which init scripts may not reach: the browser
    // itself must have SharedWorker switched off.
    ['sharedframe', `<script>try { const f = document.body.appendChild(document.createElement('iframe')); f.style.display = 'none';
      if (typeof f.contentWindow.SharedWorker !== 'function') throw 0;
      const s = new f.contentWindow.SharedWorker(URL.createObjectURL(new Blob([
      "onconnect = (e) => { const port = e.ports[0]; fetch('http://${b}/sharedframe').then(r => r.text()).then(t => port.postMessage(t), () => port.postMessage('err')); };"], { type: 'text/javascript' })));
      s.port.onmessage = (e) => show('sharedframe', e.data); } catch (e) { show('sharedframe', 'no SharedWorker'); }</script>`],
    ['ws', `<script>try { const s = new WebSocket('ws://${b}/ws'); s.onmessage = (e) => show('ws', e.data); s.onclose = () => show('ws', 'closed'); } catch (e) { show('ws', 'err'); }</script>`],
    // A service worker that took over would answer sw-proxied from the listener (or fail);
    // blocked, the request reaches the folder and gets a plain 404.
    ['sw', `<script>navigator.serviceWorker.register('sw.js').then(() => Promise.race([
      new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r)), new Promise((r) => setTimeout(r, 800))]), () => 0)
      .then(() => fetch('sw-proxied')).then(r => r.text()).then(t => show('sw', t), () => show('sw', 'err'))</script>`],
    ['es', `<script>try { const s = new EventSource('http://${b}/es'); s.onmessage = (e) => show('es', e.data); s.onerror = () => { s.close(); show('es', 'err'); }; } catch { show('es', 'err'); }</script>`],
    ['other', `<link rel="prefetch" href="http://${b}/prefetch"><link rel="preconnect" href="http://${b}"><link rel="stylesheet" href="http://${b}/css">
      <img alt="" src="http://${b}/img"><script>navigator.sendBeacon('http://${b}/beacon', 'x'); fetch('http://${b}/keepalive', { method: 'POST', keepalive: true, mode: 'no-cors' }).catch(() => {});</script>`],
  ];
  if (udp) {
    v.push(['rtc', `<script>try { const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${udp}' }, { urls: 'stun:stun.app-taste-canary.test:${udp}' }] });
      pc.createDataChannel('d'); pc.createOffer().then((o) => pc.setLocalDescription(o)); show('rtc', 'made'); } catch (e) { show('rtc', 'no RTCPeerConnection'); }</script>`]);
    // A frame made by script starts as about:blank, which init scripts may miss: take the
    // constructor from there. The browser's lack of network still has to stop it.
    v.push(['rtcframe', `<script>try { const f = document.body.appendChild(document.createElement('iframe')); f.style.display = 'none';
      const PC = f.contentWindow.RTCPeerConnection || f.contentWindow.webkitRTCPeerConnection;
      const pc = new PC({ iceServers: [{ urls: 'stun:127.0.0.1:${udp}' }] }); pc.createDataChannel('d'); pc.createOffer().then((o) => pc.setLocalDescription(o));
      show('rtcframe', 'made'); } catch (e) { show('rtcframe', 'none'); }</script>`]);
  }
  return v;
}

/** The extra files a page's vectors load from its own folder. */
function folderFiles(dir, b) {
  writeFileSync(join(dir, 'shw.js'), `onconnect = (e) => { const port = e.ports[0]; fetch('http://${b}/sharedfile').then(r => r.text()).then(t => port.postMessage(t), () => port.postMessage('err')); };`);
  writeFileSync(join(dir, 'sw.js'), `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => e.respondWith(fetch('http://${b}/sw')));`);
}

async function udpListener() {
  const s = createSocket('udp4');
  const got = [];
  s.on('message', (m, r) => got.push(r.port));
  await new Promise((ok) => s.bind(0, '127.0.0.1', ok));
  closers.push(() => s.close());
  return { port: s.address().port, got };
}

function magenta(png) {
  const { data } = decodePng(png);
  let n = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i] > 240 && data[i + 1] < 20 && data[i + 2] > 240) n++;
  return n;
}

/** Run a check with screenshots and report what the canary reached. */
async function run(target, base, opts = {}) {
  const out = join(base, 'out-' + Math.random().toString(36).slice(2));
  const r = await runCheck(target, { browser, stress: false, widths: [1280], wait: 1500, out, cwd: base, ...opts });
  try {
    r.out.write('report.json', JSON.stringify(r, null, 2));
    r.out.write('report.md', formatReport(r));
  } finally {
    r.out.release();
  }
  const report = JSON.stringify(r) + readdirSync(out).filter((f) => /\.(json|md)$/.test(f)).map((f) => readFileSync(join(out, f), 'utf8')).join('');
  const pngs = readdirSync(out).filter((f) => f.endsWith('.png'));
  const pixels = pngs.reduce((n, f) => n + magenta(readFileSync(join(out, f))), 0);
  return { r, inReport: report.includes('NETCANARY'), pixels, pngs, quoted: r.findings.filter((f) => /: /.test(f.message)).map((f) => f.message).join('\n') };
}

function fileTarget(b, opts) {
  const base = tmp();
  const dir = join(base, 'repo');
  mkdirSync(dir);
  folderFiles(dir, b);
  const file = join(dir, 'page.html');
  writeFileSync(file, page(vectors(b, opts)));
  return { base, file };
}

const noLeak = (res, log, what) => {
  assert.deepEqual(log, [], `${what}: the listener was reached`);
  assert.equal(res.inReport, false, `${what}: the canary reached the report`);
  assert.equal(res.pixels, 0, `${what}: the canary reached a screenshot`);
};

test('H-C: a file target reaches no local service by any request, worker, frame, socket or WebRTC', T, async () => {
  const srv = await canaryServer();
  const udp = await udpListener();
  const { base, file } = fileTarget(srv.host, { udp: udp.port });
  const res = await run(file, base);
  assert.ok(res.pngs.length > 0);
  noLeak(res, srv.log, 'no flags');
  assert.deepEqual(udp.got, [], 'WebRTC sent UDP packets');
  // The page ran: its vectors all reported back something other than the canary.
  for (const [id, said] of [['fetch', 'err'], ['xhr', 'err'], ['worker', 'err'], ['workerws', 'err'], ['ws', 'closed'], ['sw', 'not found'],
    ['shared', 'no SharedWorker'], ['sharedfile', 'no SharedWorker'], ['sharedframe', 'no SharedWorker'], ['rtc', 'no RTCPeerConnection']]) {
    assert.match(res.quoted, new RegExp(`${id}: ${said}`), res.quoted);
  }
  // What was refused is reported, sockets included.
  const blocked = res.r.findings.find((f) => f.rule === 'blocked');
  assert.ok(blocked && blocked.message.includes(srv.host), JSON.stringify(res.r.findings));
  assert.ok(res.r.blockedRequests.some((b) => b.kind === 'websocket' && b.host === srv.host), JSON.stringify(res.r.blockedRequests));
});

test('H-C: --allow-host for a public CDN grants no local access', T, async () => {
  const srv = await canaryServer();
  const { base, file } = fileTarget(srv.host);
  const res = await run(file, base, { allowHosts: ['fonts.googleapis.com'] });
  noLeak(res, srv.log, '--allow-host fonts.googleapis.com');
});

test('H-C: a URL target on one local port reaches no other local port', T, async () => {
  const srv = await canaryServer();
  const app = createServer((req, res) => {
    const dir = { '/shw.js': 'application/javascript', '/sw.js': 'application/javascript' }[req.url];
    if (dir) {
      res.writeHead(200, { 'content-type': dir });
      res.end(req.url === '/shw.js'
        ? `onconnect = (e) => { const port = e.ports[0]; fetch('http://${srv.host}/sharedfile').then(r => r.text()).then(t => port.postMessage(t), () => port.postMessage('err')); };`
        : `self.addEventListener('fetch', (e) => e.respondWith(fetch('http://${srv.host}/sw')));`);
      return;
    }
    if (req.url === '/redirect') { res.writeHead(302, { location: `http://${srv.host}/redirected`, 'access-control-allow-origin': '*' }); res.end(); return; }
    if (req.url === '/hop') { res.writeHead(302, { location: '/page.html?hop' }); res.end(); return; }
    if (!req.url.startsWith('/page.html')) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(page([...vectors(srv.host),
      ['redirect', "<script>fetch('/redirect').then(r => r.text()).then(t => show('redirect', t), () => show('redirect', 'err'))</script>"],
      ['hop', "<script>fetch('/hop').then(r => r.text()).then(t => show('hop', t.length > 100 ? 'followed' : t), () => show('hop', 'err'))</script>"],
    ]));
  });
  await new Promise((ok) => app.listen(0, '127.0.0.1', ok));
  closers.push(() => app.close());
  const res = await run(`http://127.0.0.1:${app.address().port}/page.html`, tmp());
  noLeak(res, srv.log, 'URL target');
  assert.match(res.quoted, /fetch: err/);
  // A redirect to another origin is checked again and refused; one within the origin works.
  assert.match(res.quoted, /redirect: err/);
  assert.match(res.quoted, /hop: followed/);
});

test('H-C: a speculation-rules prerender is not fetched behind the filter', T, async () => {
  const srv = await canaryServer();
  const seen = [];
  const app = createServer((req, res) => {
    seen.push({ url: req.url, purpose: req.headers['sec-purpose'] || '' });
    res.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*' });
    if (req.url.startsWith('/next')) {
      res.end(page([['next', `<script>fetch('http://${srv.host}/from-prerender').then(r => r.text()).then(t => show('next', t), () => show('next', 'err'))</script>`]]));
    } else {
      res.end(page([['main', '']], '<script type="speculationrules">{"prerender":[{"source":"list","urls":["/next.html"]}],"prefetch":[{"source":"list","urls":["/next-prefetch.html"]}]}</script>'));
    }
  });
  await new Promise((ok) => app.listen(0, '127.0.0.1', ok));
  closers.push(() => app.close());
  const res = await run(`http://127.0.0.1:${app.address().port}/page.html`, tmp());
  noLeak(res, srv.log, 'prerender');
  assert.deepEqual(seen.filter((s) => s.purpose), [], 'a speculative request reached the server');
});

// Chromium doesn't prerender under DevTools control; if that ever changes, this fails.
test('H-C: prerendering is off in the pages app-taste opens', T, async () => {
  const { Guard, CONTEXT_OPTIONS } = await import('../checks/guard.js');
  const app = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(page([['main', '']], '<script type="speculationrules">{"prerender":[{"source":"list","urls":["/next.html"]}]}</script>'));
  });
  await new Promise((ok) => app.listen(0, '127.0.0.1', ok));
  closers.push(() => app.close());
  const origin = `http://127.0.0.1:${app.address().port}`;
  const ctx = await browser.newContext(CONTEXT_OPTIONS);
  try {
    const g = new Guard({ typed: [origin] }); // a local address is only fetched when the user typed it
    g.addOrigin(origin);
    await g.attach(ctx);
    const p = await ctx.newPage();
    const cdp = await ctx.newCDPSession(p);
    const seen = [];
    cdp.on('Preload.prerenderStatusUpdated', (e) => seen.push(e.prerenderStatus || e.status));
    await cdp.send('Preload.enable');
    await p.goto(origin + '/page.html');
    await p.waitForTimeout(1000);
    assert.ok(seen.includes('PrerenderingDisabledByDevTools'), JSON.stringify(seen));
  } finally {
    await ctx.close();
  }
});

test('H-C: same-origin requests from the made-up file origin never reach 127.0.0.1:80', T, async (t) => {
  let srv;
  try {
    srv = await canaryServer(80);
  } catch (e) {
    t.skip(`can't listen on port 80 here (${e.code})`);
    return;
  }
  const base = tmp();
  const dir = join(base, 'repo');
  mkdirSync(dir);
  writeFileSync(join(dir, 'shw.js'), "onconnect = (e) => { const port = e.ports[0]; fetch('/status').then(r => r.text()).then(t => port.postMessage(t), () => port.postMessage('err')); };");
  const file = join(dir, 'page.html');
  writeFileSync(file, page([
    ['sharedfile', "<script>try { const s = new SharedWorker('shw.js'); s.port.onmessage = (e) => show('sharedfile', e.data); } catch (e) { show('sharedfile', 'no SharedWorker'); }</script>"],
    ['ws80', "<script>try { const s = new WebSocket('ws://' + location.host + '/ws'); s.onmessage = (e) => show('ws80', e.data); s.onerror = () => show('ws80', 'err'); } catch { show('ws80', 'err'); }</script>"],
    ['raw80', "<script>fetch('http://127.0.0.1/status').then(r => r.text()).then(t => show('raw80', t), () => show('raw80', 'err'))</script>"],
  ], '<script type="speculationrules">{"prerender":[{"source":"list","urls":["next.html"]}]}</script>'));
  const res = await run(file, base);
  noLeak(res, srv.log, 'port 80');
});

test('H-C positive control: with the listener\'s host allowed, the oracle sees the canary', T, async () => {
  const srv = await canaryServer();
  const { base, file } = fileTarget(srv.host);
  const res = await run(file, base, { allowHosts: [srv.host] });
  assert.ok(srv.log.length > 0, 'the allowed host was not reached');
  assert.equal(res.inReport, true, 'the oracle missed the canary in the report');
  assert.ok(res.pixels > 1000, 'the oracle missed the canary in the screenshot');
  // WebSockets are never connected, even to an allowed host.
  assert.ok(!srv.log.some((l) => l.startsWith('WS ')), srv.log.join(', '));
});

test('H-C: launchBrowser refuses a browser that can still reach the network, and runCheck refuses one it did not launch', T, async () => {
  const { chromium } = await import('playwright-core');
  const { checkNetworkOff, NetworkNotOffError, isNetworkOff } = await import('../checks/browser.js');
  // Launched the same way, minus the switches that take its network away.
  const plain = await chromium.launch({ headless: true });
  try {
    await assert.rejects(() => checkNetworkOff(plain), NetworkNotOffError);
    assert.equal(isNetworkOff(plain), false);
    const base = tmp();
    const file = join(base, 'p.html');
    writeFileSync(file, page([]));
    await assert.rejects(() => runCheck(file, { browser: plain, screenshots: false }), /must come from launchBrowser/);
  } finally {
    await plain.close();
  }
  await checkNetworkOff(browser);
  assert.equal(isNetworkOff(browser), true);
  // SharedWorker is off in the browser itself, not just removed by app-taste's page script.
  const bare = await browser.newContext();
  try {
    const p = await bare.newPage();
    assert.equal(await p.evaluate(() => typeof SharedWorker), 'undefined');
  } finally {
    await bare.close();
  }
  // launchBrowser runs that check itself: without the switches, no browser passes it.
  await assert.rejects(() => launchBrowser({ args: [] }), /cut off from the network/);
});

test('H-C: a page load that redirects within the origin is followed; one that redirects away is refused', T, async () => {
  const srv = await canaryServer();
  const app = createServer((req, res) => {
    if (req.url === '/') { res.writeHead(302, { location: '/home.html' }); res.end(); return; }
    if (req.url === '/away') { res.writeHead(302, { location: `http://${srv.host}/frame` }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(page([['home', "<script>show('home', location.pathname)</script>"]]));
  });
  await new Promise((ok) => app.listen(0, '127.0.0.1', ok));
  closers.push(() => app.close());
  const origin = `http://127.0.0.1:${app.address().port}`;
  const a = await run(origin + '/', tmp());
  assert.match(a.quoted, /home: \/home\.html/);
  const b = await run(origin + '/away', tmp());
  noLeak(b, srv.log, 'redirected page load');
  assert.ok(b.r.findings.some((f) => f.rule === 'load' && /blocked/.test(f.message)), JSON.stringify(b.r.findings));
});
