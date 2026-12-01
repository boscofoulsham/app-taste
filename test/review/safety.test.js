// Review: output-folder rule, URLs in states files, huge pages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareOutDir, stateUrls, loadStates, resolveTarget } from '../../checks/run.js';
import { cli, root } from './helpers.js';

const tmp = (p) => mkdtempSync(join(tmpdir(), `rv-apptaste-${p}-`));

test('review: refuses a non-empty folder it did not create, and leaves it untouched', () => {
  const d = tmp('out');
  try {
    writeFileSync(join(d, 'logo-512.png'), 'user');
    assert.throws(() => prepareOutDir(d), /didn't write/);
    assert.deepEqual(readdirSync(d), ['logo-512.png']);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('review: after one --force run into a user folder, a later run must not delete the user\'s PNGs', {
  todo: '--force writes the marker, so the next run treats the folder as its own and unlinks every *-<digits>.png and report.md',
}, () => {
  const d = tmp('force');
  try {
    for (const f of ['logo-512.png', 'icon-192.png', 'hero-1280.png']) writeFileSync(join(d, f), 'user');
    prepareOutDir(d, { force: true });
    prepareOutDir(d); // the next ordinary run
    for (const f of ['logo-512.png', 'icon-192.png', 'hero-1280.png']) assert.ok(existsSync(join(d, f)), `${f} was deleted`);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('review: an auto-discovered states file cannot point the browser at other local files or other hosts', {
  todo: 'state URLs are resolved with new URL() and loaded as-is; page.states.json in an untrusted repo can screenshot ~/.ssh or cloud metadata',
}, () => {
  const d = tmp('states');
  try {
    writeFileSync(join(d, 'page.html'), '<!DOCTYPE html><title>p</title>');
    writeFileSync(join(d, 'page.states.json'), JSON.stringify({ states: { a: 'file:///etc/passwd', b: 'http://169.254.169.254/' } }));
    const resolved = resolveTarget(join(d, 'page.html'));
    let urls = [];
    try {
      const { manifest } = loadStates(null, resolved);
      urls = stateUrls(manifest, resolved.url).map((s) => s.url);
    } catch { return; } // refusing the file is also fine
    assert.ok(!urls.includes('file:///etc/passwd'));
    assert.ok(!urls.some((u) => u.startsWith('http://169.254.169.254')));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('review: relative state URLs resolve against the page, keeping spaces and unicode', () => {
  const d = tmp('ünï cödé');
  try {
    mkdirSync(join(d, 'my screens'));
    writeFileSync(join(d, 'my screens', 'página.html'), '<!DOCTYPE html><title>p</title>');
    const resolved = resolveTarget(join(d, 'my screens', 'página.html'));
    const urls = stateUrls({ states: { empty: '?state=empty', other: 'página-empty.html' } }, resolved.url);
    assert.equal(decodeURIComponent(new URL(urls[1].url).pathname), join(d, 'my screens', 'página.html'));
    assert.equal(new URL(urls[1].url).search, '?state=empty');
    assert.equal(decodeURIComponent(new URL(urls[2].url).pathname), join(d, 'my screens', 'página-empty.html'));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('review: states file with Windows line endings and a BOM-free CRLF body parses', () => {
  const d = tmp('crlf');
  try {
    writeFileSync(join(d, 'p.html'), '<!DOCTYPE html><title>p</title>');
    writeFileSync(join(d, 'p.states.json'), '{\r\n  "states": {\r\n    "empty": "?state=empty"\r\n  }\r\n}\r\n');
    const { manifest } = loadStates(null, resolveTarget(join(d, 'p.html')));
    assert.equal(manifest.states.empty, '?state=empty');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('review: a very tall page (5,000 rows) still produces a report instead of crashing on the screenshot', {
  timeout: 500000,
  todo: 'with the default widths, a full-page screenshot times out after 30s (about 200s in); exit 2 with a Playwright stack and no report',
}, async () => {
  const d = tmp('huge');
  try {
    let rows = '';
    for (let i = 0; i < 5000; i++) rows += `<tr><td>INV-${i}</td><td>Customer ${i % 7}</td><td>£${(i * 3.7).toFixed(2)}</td></tr>`;
    writeFileSync(join(d, 'huge.html'), `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>huge</title><style>body{font:14px/20px system-ui;margin:24px;color:#18181b}td{padding:8px}</style></head><body><table><thead><tr><th scope="col">Invoice</th><th scope="col">Customer</th><th scope="col">Amount</th></tr></thead><tbody>${rows}</tbody></table></body></html>`);
    const r = await cli(['check', 'huge.html'], d); // defaults, as the README runs it
    assert.notEqual(r.code, 2, r.err.slice(0, 300));
    assert.ok(existsSync(join(d, '.app-taste', 'huge', 'report.json')));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('review: unknown and malformed arguments are usage errors (exit 2), not crashes', async () => {
  for (const args of [['check', 'x.html', '--wait', '-5'], ['check', 'x.html', '--widths', '100'], ['check', 'x.html', '--states']]) {
    const r = await cli(args);
    assert.equal(r.code, 2, args.join(' '));
    assert.doesNotMatch(r.err, /\n\s+at /, 'no stack trace');
  }
  assert.ok(root);
});
