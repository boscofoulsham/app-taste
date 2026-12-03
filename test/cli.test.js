// End-to-end: runs bin/app-taste.js the way a user (or an agent) does.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'app-taste.js');
const fx = join(root, 'test', 'fixtures');

function run(args, cwd = root) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [bin, ...args], { cwd, env: process.env });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

const tmpDirs = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'app-taste-cli-'));
  tmpDirs.push(d);
  return d;
};

let server;
let base;
before(async () => {
  server = createServer((req, res) => {
    const p = join(fx, decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (!p.startsWith(fx) || !existsSync(p)) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': extname(p) === '.html' ? 'text/html' : 'application/json' });
    res.end(readFileSync(p));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  if (server) server.close();
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

test('help, version and usage errors', async () => {
  const h = await run(['--help']);
  assert.equal(h.code, 0);
  assert.match(h.out, /app-taste check <url-or-file>/);
  const v = await run(['--version']);
  assert.equal(v.out.trim(), JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version);
  assert.equal((await run([])).code, 2);
  assert.equal((await run(['explode'])).code, 2);
  assert.equal((await run(['check'])).code, 2);
  assert.equal((await run(['check', 'a.html', 'b.html'])).code, 2);
  assert.equal((await run(['check', join(fx, 'contrast-good.html'), '--widths', 'wide'])).code, 2);
  assert.equal((await run(['check', join(fx, 'contrast-good.html'), '--bogus'])).code, 2);
  const missing = await run(['check', 'does-not-exist.html']);
  assert.equal(missing.code, 2);
  assert.match(missing.err, /not found/);
});

test('skill-path points at the bundled skill', async () => {
  const r = await run(['skill-path']);
  assert.equal(r.code, 0);
  assert.ok(existsSync(join(r.out.trim(), 'SKILL.md')));
});

test('a page with problems exits 1 and writes screenshots and a report', async () => {
  const cwd = tmp();
  const r = await run(['check', join(fx, 'contrast-bad.html')], cwd);
  assert.equal(r.code, 1, r.err);
  assert.match(r.out, /result: 1 fail/);
  assert.match(r.out, /FAIL contrast: "Last synced 4 minutes ago from Stripe" is #a1a1aa on #ffffff/);
  // A file outside the working folder is named after its folder and itself.
  const out = join(cwd, '.app-taste', 'fixtures-contrast-bad');
  const files = readdirSync(out);
  for (const f of ['default-375.png', 'default-768.png', 'default-1280.png', 'report.md', 'report.json', '.app-taste-output']) {
    assert.ok(files.includes(f), `missing ${f} in ${files}`);
  }
  const png = readFileSync(join(out, 'default-1280.png'));
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.equal(JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')).findings.some((f) => f.rule === 'contrast'), true);
});

test('a clean page exits 0', async () => {
  const r = await run(['check', join(fx, 'overflow-good.html'), '--no-screenshots']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /result: 0 fail, 0 warn/);
});

test('--json prints the full result', async () => {
  const r = await run(['check', join(fx, 'focus-bad.html'), '--no-screenshots', '--json', '--widths', '1280']);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.out);
  assert.deepEqual(j.widths, [1280]);
  assert.ok(j.findings.some((f) => f.rule === 'focus'));
});

test('never writes into a folder it did not create, unless --force', async () => {
  const cwd = tmp();
  const outDir = join(cwd, 'mine');
  mkdirSync(outDir);
  writeFileSync(join(outDir, 'notes.txt'), 'keep me');
  const r = await run(['check', join(fx, 'overflow-good.html'), '--out', 'mine'], cwd);
  assert.equal(r.code, 2);
  assert.match(r.err, /didn't write/);
  assert.deepEqual(readdirSync(outDir), ['notes.txt']);
  const forced = await run(['check', join(fx, 'overflow-good.html'), '--out', 'mine', '--force'], cwd);
  assert.equal(forced.code, 0, forced.err);
  assert.equal(readFileSync(join(outDir, 'notes.txt'), 'utf8'), 'keep me');
  assert.ok(existsSync(join(outDir, 'default-1280.png')));
  // A second run into its own folder is fine and does not need --force.
  const again = await run(['check', join(fx, 'overflow-good.html'), '--out', 'mine'], cwd);
  assert.equal(again.code, 0, again.err);
  assert.equal(readFileSync(join(outDir, 'notes.txt'), 'utf8'), 'keep me');
});

test('handles spaces and non-ASCII characters in paths', async () => {
  const d = join(tmp(), 'my screens', 'réglages');
  mkdirSync(d, { recursive: true });
  copyFileSync(join(fx, 'contrast-good.html'), join(d, 'facturación página.html'));
  const r = await run(['check', join(d, 'facturación página.html'), '--out', join(d, 'out dir')]);
  assert.equal(r.code, 0, r.err);
  assert.ok(existsSync(join(d, 'out dir', 'default-375.png')));
});

test('checks a page served over http, including its states', async () => {
  const ok = await run(['check', `${base}/table.html`, '--states', join(fx, 'table.states.json'), '--no-screenshots']);
  assert.equal(ok.code, 0, ok.out + ok.err);
  assert.match(ok.out, /6 states \(default, empty, loading, error, one, many\)/);
  const notFound = await run(['check', `${base}/nope.html`, '--no-screenshots']);
  assert.equal(notFound.code, 1);
  assert.match(notFound.out, /FAIL load: HTTP 404/);
});

test('a malformed states file is a usage error', async () => {
  const r = await run(['check', join(fx, 'table.html'), '--states', join(fx, 'states-variants', 'bad.json'), '--no-screenshots']);
  assert.equal(r.code, 2);
  assert.match(r.err, /needs a "states" object/);
});

test('--allow-host and --root are checked before anything runs', async () => {
  const bad = await run(['check', join(fx, 'contrast-good.html'), '--allow-host', 'http://cdn.example/', '--no-screenshots']);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--allow-host takes host names/);
  const url = await run(['check', 'http://127.0.0.1:9/', '--root', '.', '--no-screenshots']);
  assert.equal(url.code, 2);
  assert.match(url.err, /--root only applies to a file/);
  const missing = await run(['check', 'file:///no/such/page.html', '--no-screenshots']);
  assert.equal(missing.code, 2);
  assert.match(missing.err, /not found/);
  const help = await run(['--help']);
  assert.match(help.out, /--allow-host <hosts>/);
  assert.match(help.out, /--root <dir>/);
});
