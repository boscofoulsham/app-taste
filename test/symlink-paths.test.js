// A page's folder reached through a symlink, as every temp folder is on macOS (/var is a link
// to /private/var): a state page that doesn't exist yet must still count as inside the folder,
// and a link inside the folder that points out of it must still count as outside.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stateUrlAllowed, stateUrls } from '../checks/run.js';
import { Guard, realpathNearest } from '../checks/guard.js';

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'app-taste-link-')));
  dirs.push(base);
  const real = join(base, 'private', 'var', 'site');
  mkdirSync(real, { recursive: true });
  writeFileSync(join(real, 'page.html'), '<!DOCTYPE html><title>p</title>');
  const outside = join(base, 'elsewhere');
  mkdirSync(outside);
  symlinkSync(outside, join(real, 'out')); // a link in the folder that points out of it
  const link = join(base, 'var');
  symlinkSync(join(base, 'private', 'var'), link); // like macOS: /var -> /private/var
  const site = join(link, 'site');
  return { real, site, outside, page: pathToFileURL(join(site, 'page.html')).href };
}

test('a state page not written yet, under a symlinked folder, is inside the page\'s folder', () => {
  const { site, page } = setup();
  const f = (rel) => pathToFileURL(join(site, rel)).href;
  assert.equal(stateUrlAllowed(f('later.html'), page), true);
  assert.equal(stateUrlAllowed(f('new/deep/later.html'), page), true);
  assert.equal(stateUrlAllowed(f('page.html'), page), true);
  assert.equal(stateUrlAllowed(f('../other/later.html'), page), false);
  assert.equal(stateUrlAllowed(f('out/later.html'), page), false, 'a link in the folder that points out of it');
  const list = stateUrls({ states: { later: 'later.html', deep: 'new/x.html?tab=2' } }, page);
  assert.deepEqual(list.map((s) => s.name), ['default', 'later', 'deep']);
});

test('the guard serves a state page not written yet under a symlinked folder at its real path', () => {
  const { real, site } = setup();
  const g = new Guard({});
  g.addRoot(site);
  const u = g.loadUrl(pathToFileURL(join(site, 'later.html')).href);
  assert.equal(u, `${g.origin}${pathToFileURL(join(real, 'later.html')).pathname}`);
  assert.throws(() => g.loadUrl(pathToFileURL(join(site, 'out', 'later.html')).href), /outside the folders app-taste serves/);
});

test('realpathNearest resolves the nearest folder that exists', () => {
  const { real, site, outside } = setup();
  assert.equal(realpathNearest(join(site, 'a', 'b.html')), join(real, 'a', 'b.html'));
  assert.equal(realpathNearest(join(site, 'out', 'x.html')), join(outside, 'x.html'));
  assert.equal(realpathNearest(join(site, 'page.html')), join(real, 'page.html'));
});
