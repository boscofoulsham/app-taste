// What the browser may load (checks/guard.js). Canary oracle: a secret file sits next to the
// page's folder; no route a page can take (relative paths, encoded ../, a symlink, a fetch, a
// frame, a redirect to another origin) may get its text into the measurements or a screenshot.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCheck } from '../checks/run.js';
import { launchBrowser } from '../checks/browser.js';
import { Guard, blockedSummary, parseAllowHost } from '../checks/guard.js';
import { changedPixels } from '../checks/png.js';

const T = { timeout: 180000 };
let browser;
const dirs = [];
const servers = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'app-taste-guard-')); dirs.push(d); return d; };
before(async () => { ({ browser } = await launchBrowser()); });
after(async () => {
  if (browser) await browser.close();
  for (const s of servers) s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const SECRET = 'lorem ipsum CANARY-5512 ';
const page = (body) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>p</title></head><body><main><h1>Invoices</h1>${body}</main></body></html>`;

/** A repo folder with page.html, and a secret file in a sibling folder. */
function repo(body, extra = {}) {
  const base = tmp();
  mkdirSync(join(base, 'home', '.ssh'), { recursive: true });
  const secret = join(base, 'home', '.ssh', 'id_rsa.txt');
  writeFileSync(secret, SECRET.repeat(4));
  const dir = join(base, 'repo');
  mkdirSync(dir);
  writeFileSync(join(dir, 'page.html'), page(body));
  for (const [name, content] of Object.entries(extra)) writeFileSync(join(dir, name), content);
  return { base, dir, file: join(dir, 'page.html'), secret };
}

const check = (file, opts = {}) => runCheck(file, { browser, screenshots: false, stress: false, widths: [1280], ...opts });

/** Did the secret reach the measurements, or change the screenshot? */
async function leaks(r, opts = {}) {
  const run = (out) => check(r.file, { screenshots: true, out: join(r.base, out), cwd: r.base, ...opts });
  const a = await run('out-a');
  const measured = a.findings.some((f) => f.rule === 'placeholder-data') || JSON.stringify(a).includes('CANARY');
  // Same length, different text: if any of it reaches the screenshot, the pixels change.
  writeFileSync(r.secret, 'x'.repeat(readFileSync(r.secret).length));
  await run('out-b');
  const shot = (o) => readFileSync(join(r.base, o, 'default-1280.png'));
  return { leaked: measured || changedPixels(shot('out-a'), shot('out-b')) > 0, result: a };
}

test('guard: encoded ../ and a symlink out of the folder are refused, a file inside is served', T, async () => {
  const r = repo('');
  symlinkSync(r.secret, join(r.dir, 'notes.txt'));
  const g = new Guard();
  const origin = g.addRoot(r.dir);
  writeFileSync(join(r.dir, 'ok.txt'), 'inside');
  const ctx = await browser.newContext({ serviceWorkers: 'block' });
  const blocked = [];
  try {
    await g.attach(ctx, (b) => blocked.push(b));
    const p = await ctx.newPage();
    await p.goto(g.loadUrl(pathToFileURL(r.file).href));
    const got = await p.evaluate(async (o) => {
      const get = async (u) => { try { const x = await fetch(u); return x.status + ':' + (await x.text()); } catch { return 'blocked'; } };
      return {
        ok: await get('ok.txt'),
        encoded: await get('..%2Fhome%2F.ssh%2Fid_rsa.txt'),
        encoded2: await get('%2e%2e/home/.ssh/id_rsa.txt'),
        link: await get('notes.txt'),
        rel: await get('../home/.ssh/id_rsa.txt'),
        other: await get('http://127.0.0.1:9/'),
      };
    }, origin);
    assert.equal(got.ok, '200:inside');
    assert.equal(got.link, 'blocked');
    assert.equal(got.rel, 'blocked');
    assert.ok(!got.encoded.startsWith('200') && !got.encoded2.startsWith('200'), JSON.stringify(got));
    for (const v of Object.values(got)) assert.ok(!v.includes('CANARY'), JSON.stringify(got));
    assert.ok(blocked.some((b) => /link to outside/.test(b.why)));
    assert.ok(blocked.some((b) => b.why === 'outside the folder' && /home\/\.ssh\/id_rsa\.txt$/.test(b.url)), JSON.stringify(blocked));
    assert.ok(blocked.some((b) => b.host === '127.0.0.1:9'));
  } finally {
    await ctx.close();
  }
});

for (const [name, body] of [
  ['an iframe through a symlink', '<iframe title="t" src="notes.txt" style="width:600px;height:60px;border:0"></iframe>'],
  ['an iframe with a relative ../', '<iframe title="t" src="../home/.ssh/id_rsa.txt" style="width:600px;height:60px;border:0"></iframe>'],
  ['an iframe with an encoded ../', '<iframe title="t" src="/..%2Fhome%2F.ssh%2Fid_rsa.txt" style="width:600px;height:60px;border:0"></iframe>'],
  ['a file:// iframe', (s) => `<iframe title="t" src="${pathToFileURL(s).href}" style="width:600px;height:60px;border:0"></iframe>`],
  ['a fetch written into the page', '<p id="x">x</p><script>fetch("notes.txt").then(r => r.text()).then(t => { document.getElementById("x").textContent = t; }).catch(() => {})</script>'],
  ['a delayed redirect', (s) => `<p>x</p><script>setTimeout(() => { location.href = ${JSON.stringify(pathToFileURL(s).href)}; }, 30)</script>`],
]) {
  test(`guard: the default page can't show a file outside its folder through ${name}`, T, async () => {
    const r = repo('');
    symlinkSync(r.secret, join(r.dir, 'notes.txt'));
    writeFileSync(r.file, page(typeof body === 'function' ? body(r.secret) : body));
    const { leaked } = await leaks(r);
    assert.equal(leaked, false);
  });
}

test('guard: requests to other hosts are blocked and reported; --allow-host lets them through', T, async () => {
  let hits = 0;
  const srv = createServer((req, res) => { hits++; res.writeHead(200, { 'content-type': 'text/css', 'access-control-allow-origin': '*' }); res.end('h1{color:#18181b}'); });
  servers.push(srv);
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const host = `127.0.0.1:${srv.address().port}`;
  const r = repo('', {});
  writeFileSync(r.file, page('').replace('</head>', `<link rel="stylesheet" href="http://${host}/app.css"></head>`));
  const a = await check(r.file);
  assert.equal(hits, 0, 'the request left the browser');
  const w = a.findings.find((f) => f.rule === 'blocked');
  assert.ok(w, JSON.stringify(a.findings));
  // A local address is listed, but allowing it is never suggested (round 4, H-D).
  assert.match(w.message, new RegExp(`local addresses \\(this machine or its network\\): ${host.replace(/\./g, '\\.')}`));
  assert.doesNotMatch(w.message, /--allow-host/);
  // Typed by the user as an IP and port, it is let through.
  const b = await check(r.file, { allowHosts: [host] });
  assert.ok(hits >= 1);
  assert.ok(!b.findings.some((f) => f.rule === 'blocked'));
  assert.throws(() => parseAllowHost('http://x/'), /host names/);
});

test('guard: --root serves a parent folder; without it the parent\'s files are blocked and reported', T, async () => {
  const base = tmp();
  mkdirSync(join(base, 'site', 'pages'), { recursive: true });
  writeFileSync(join(base, 'site', 'app.css'), 'h1{color:rgb(1, 2, 3)}');
  const file = join(base, 'site', 'pages', 'p.html');
  writeFileSync(file, page('').replace('</head>', '<link rel="stylesheet" href="../app.css"></head>'));
  const a = await check(file);
  assert.ok(a.findings.some((f) => f.rule === 'blocked' && /--root/.test(f.message)), JSON.stringify(a.findings));
  const b = await check(file, { root: join(base, 'site') });
  assert.ok(!b.findings.some((f) => f.rule === 'blocked'), JSON.stringify(b.findings));
  await assert.rejects(() => check(file, { root: join(base, 'elsewhere') }), /not a folder/);
  mkdirSync(join(base, 'elsewhere'));
  await assert.rejects(() => check(file, { root: join(base, 'elsewhere') }), /doesn't contain/);
});

test('guard: an http state page that redirects to another origin in JS is not measured as that state', T, async () => {
  const other = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page('<p>lorem ipsum from elsewhere</p>')); });
  servers.push(other);
  await new Promise((ok) => other.listen(0, '127.0.0.1', ok));
  const otherUrl = `http://127.0.0.1:${other.address().port}/`;
  const app = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    if (req.url.startsWith('/empty')) res.end(page(`<p>x</p><script>setTimeout(() => { location.href = ${JSON.stringify(otherUrl)}; }, 20)</script>`));
    else res.end(page('<p>Nothing due.</p>'));
  });
  servers.push(app);
  await new Promise((ok) => app.listen(0, '127.0.0.1', ok));
  const dir = tmp();
  const states = join(dir, 's.json');
  writeFileSync(states, JSON.stringify({ states: { empty: '/empty' } }));
  const r = await check(`http://127.0.0.1:${app.address().port}/`, { states });
  assert.ok(!r.findings.some((f) => f.rule === 'placeholder-data'), 'the other origin was measured');
  assert.ok(r.findings.some((f) => f.state === 'empty' && f.rule === 'load' && /blocked/.test(f.message)), JSON.stringify(r.findings));
});

test('guard: blockedSummary groups hosts and files', () => {
  assert.equal(blockedSummary([]), null);
  const s = blockedSummary([
    { host: 'fonts.googleapis.com', url: 'https://fonts.googleapis.com/a' },
    { host: 'fonts.googleapis.com', url: 'https://fonts.googleapis.com/b' },
    { host: 'file', url: 'file:///x/app.css' },
  ]);
  assert.match(s, /blocked 3 request/);
  assert.match(s, /fonts\.googleapis\.com \(x2\)/);
  assert.match(s, /\/x\/app\.css/);
  assert.match(s, /--allow-host fonts\.googleapis\.com/);
  assert.match(s, /--root/);
});

test('guard: a file target is never opened as file://', T, async () => {
  const r = repo('<p id="u"></p><script>document.getElementById("u").textContent = location.protocol</script>');
  const res = await check(r.file);
  assert.ok(existsSync(r.file));
  assert.equal(res.url, pathToFileURL(r.file).href);
  const ctx = await browser.newContext();
  try {
    const g = new Guard();
    g.addRoot(r.dir);
    await g.attach(ctx);
    const p = await ctx.newPage();
    await p.goto(g.loadUrl(res.url));
    assert.equal(await p.textContent('#u'), 'http:');
  } finally {
    await ctx.close();
  }
});
