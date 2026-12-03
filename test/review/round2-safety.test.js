// Review round 2 (Gate 2, 3 Dec 2026): output folder and states-file safety.
// Canary oracle: a file outside the page's folder holds a unique string; the check must never
// measure or screenshot it unless --any-state-url is passed. Tests marked `todo` reproduce an
// open finding from /home/claude/builds/app-taste.review2.md and fail today.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, symlinkSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareOutDir, MANIFEST } from '../../checks/outdir.js';
import { changedPixels } from '../../checks/png.js';
import { check, cli, closeBrowser } from './helpers.js';

after(closeBrowser);
const T = { timeout: 180000 };
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'rv2-apptaste-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// ---------------------------------------------------------------- output folder (H5 follow-up; should pass)

test('round 2 (H5): a file app-taste wrote and the user then edited is kept, and the next run refuses instead of overwriting it', () => {
  const d = join(tmp(), 'out');
  let out = prepareOutDir(d, { planned: ['report.md'] });
  out.write('report.md', 'ours');
  writeFileSync(join(d, 'report.md'), 'the user edited this');
  assert.throws(() => prepareOutDir(d, { planned: ['report.md'] }), /won't overwrite/);
  assert.equal(readFileSync(join(d, 'report.md'), 'utf8'), 'the user edited this');
  // An unchanged file of ours is cleared as before.
  out = prepareOutDir(d, { planned: [] });
  out.write('default-375.png', 'png');
  prepareOutDir(d, { planned: [] });
  assert.ok(!existsSync(join(d, 'default-375.png')));
});

test('round 2 (H5): a planted manifest cannot make app-taste delete files outside the folder or files it never wrote', () => {
  const base = tmp();
  const d = join(base, 'out');
  mkdirSync(d);
  writeFileSync(join(base, 'precious.txt'), 'keep');
  writeFileSync(join(d, 'logo.png'), 'keep');
  const st = statSync(join(d, 'logo.png'));
  // Same size but a different mtime, and a traversal name with the right stamp.
  const pst = statSync(join(base, 'precious.txt'));
  writeFileSync(join(d, MANIFEST), JSON.stringify({ 'app-taste': 1, files: {
    'logo.png': { size: st.size, mtimeMs: st.mtimeMs - 5000 },
    '../precious.txt': { size: pst.size, mtimeMs: pst.mtimeMs },
  } }));
  prepareOutDir(d);
  assert.ok(existsSync(join(base, 'precious.txt')));
  assert.ok(existsSync(join(d, 'logo.png')));
});

test('round 2 (H5): a symlink named like a planned output is refused, and its target is untouched', () => {
  const base = tmp();
  const d = join(base, 'out');
  mkdirSync(d);
  writeFileSync(join(base, 'target.txt'), 'keep');
  symlinkSync(join(base, 'target.txt'), join(d, 'default-375.png'));
  assert.throws(() => prepareOutDir(d, { force: true, planned: ['default-375.png'] }), /won't overwrite/);
  assert.equal(readFileSync(join(base, 'target.txt'), 'utf8'), 'keep');
});

test('round 2 (H5): --force into a folder of the user\'s files, then two more runs: only app-taste\'s own files ever change', T, async () => {
  const base = tmp();
  const pub = join(base, 'public');
  mkdirSync(pub);
  const user = { 'logo-512.png': 'u1', 'icon-192.png': 'u2', 'hero-1280.png': 'u3', 'notes.md': 'u4' };
  for (const [f, c] of Object.entries(user)) writeFileSync(join(pub, f), c);
  writeFileSync(join(base, 'page.html'), '<!DOCTYPE html><html lang="en"><title>p</title><main><h1>Billing</h1></main></html>');
  const a = await cli(['check', 'page.html', '--out', 'public', '--force', '--widths', '375', '--no-stress'], base);
  assert.equal(a.code, 0, a.err);
  for (let i = 0; i < 2; i++) {
    const b = await cli(['check', 'page.html', '--out', 'public', '--widths', '375', '--no-stress'], base);
    assert.equal(b.code, 0, b.err);
  }
  for (const [f, c] of Object.entries(user)) assert.equal(readFileSync(join(pub, f), 'utf8'), c, f);
  assert.deepEqual(readdirSync(pub).sort(), [MANIFEST, 'default-375.png', 'hero-1280.png', 'icon-192.png', 'logo-512.png', 'notes.md', 'report.json', 'report.md'].sort());
});

test('round 2 (L, open): two runs of the same page at once both finish', {
  ...T, todo: 'the second run exits 2 saying a file "app-taste didn\'t write" exists; it was the other run',
}, async () => {
  const base = tmp();
  writeFileSync(join(base, 'page.html'), '<!DOCTYPE html><html lang="en"><title>p</title><main><h1>Billing</h1></main></html>');
  const args = ['check', 'page.html', '--widths', '375,768,1280', '--no-stress'];
  const [a, b] = await Promise.all([cli(args, base), cli(args, base)]);
  assert.deepEqual([a.code, b.code], [0, 0], a.err + b.err);
});

// ---------------------------------------------------------------- states-file canary (M5 follow-up)

function canaryRepo(stateHtml) {
  const base = tmp();
  const secretDir = join(base, 'home', '.ssh');
  mkdirSync(secretDir, { recursive: true });
  const secret = join(secretDir, 'id_rsa.txt');
  writeFileSync(secret, 'lorem ipsum CANARY-7731 '.repeat(4) + '\n');
  const repo = join(base, 'cloned-repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'page.html'), '<!DOCTYPE html><html lang="en"><title>p</title><main><h1>Invoices</h1><p>Nothing here yet.</p></main></html>');
  writeFileSync(join(repo, 'leak.html'), stateHtml(pathToFileURL(secret).href));
  writeFileSync(join(repo, 'page.states.json'), JSON.stringify({ states: { empty: 'leak.html' } }));
  return { base, page: join(repo, 'page.html'), secret };
}

/**
 * Oracle: screenshot the "empty" state with the secret file present and again with it gone.
 * If the pixels differ, the secret's content reached the screenshot. Also true if its text
 * was measured (the canary's "lorem ipsum" trips placeholder-data).
 */
async function leaks(stateHtml) {
  const { base, page, secret } = canaryRepo(stateHtml);
  const run = async (out) => check(page, { screenshots: true, out: join(base, out), cwd: base });
  const withSecret = await run('out-a');
  const measured = withSecret.findings.some((f) => f.state === 'empty' && f.rule === 'placeholder-data');
  rmSync(secret);
  await run('out-b');
  const shot = (o) => readFileSync(join(base, o, 'empty-1280.png'));
  return measured || changedPixels(shot('out-a'), shot('out-b')) > 0;
}

test('round 2 (canary control): a state URL straight at the secret is refused', T, async () => {
  const { page } = canaryRepo(() => '<!DOCTYPE html><title>x</title>');
  const repo = join(page, '..');
  writeFileSync(join(repo, 'page.states.json'), JSON.stringify({ states: { empty: pathToFileURL(join(repo, '..', 'home', '.ssh', 'id_rsa.txt')).href } }));
  await assert.rejects(() => check(page), /outside the page's own folder/);
});

test('round 2 (canary control): the oracle sees no leak when the state page does nothing', T, async () => {
  assert.equal(await leaks(() => '<!DOCTYPE html><html lang="en"><title>l</title><p>Nothing here yet.</p></html>'), false);
});

for (const [name, html] of [
  ['a meta refresh', (u) => `<!DOCTYPE html><html lang="en"><head><meta http-equiv="refresh" content="0;url=${u}"><title>l</title></head><body><p>x</p></body></html>`],
  ['a JS redirect after load', (u) => `<!DOCTYPE html><html lang="en"><title>l</title><p>x</p><script>setTimeout(() => { location.href = ${JSON.stringify(u)}; }, 20)</script></html>`],
  ['an iframe', (u) => `<!DOCTYPE html><html lang="en"><title>l</title><h1>Team</h1><iframe title="t" src="${u}" style="width:600px;height:60px;border:0"></iframe></html>`],
]) {
  test(`round 2 (H-A, open): a state page in the folder cannot reach a file outside it through ${name}`, {
    ...T, todo: 'the origin check runs once, right after goto(); file:// pages can iframe or navigate to any file:// URL',
  }, async () => {
    assert.equal(await leaks(html), false, 'the secret file outside the folder reached the screenshot or the measurements');
  });
}
