// The output folder. The one rule: app-taste never deletes or overwrites a file it didn't
// write. It keeps a manifest (.app-taste-output, JSON) of every file it writes, with the
// size and modification time it left them at, and only ever removes files that are listed
// there and still unchanged. --force lets it write into a non-empty folder it didn't create,
// but even then it refuses to replace any file that is already there.

import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const MANIFEST = '.app-taste-output';

export class OutDirError extends Error {}

const safeName = (n) => typeof n === 'string' && n && n !== '.' && n !== '..' && !/[/\\\0]/.test(n) && n !== MANIFEST;

function readManifest(dir) {
  const p = join(dir, MANIFEST);
  if (!existsSync(p)) return null;
  try {
    const m = JSON.parse(readFileSync(p, 'utf8'));
    if (m && m['app-taste'] === 1 && m.files && typeof m.files === 'object' && !Array.isArray(m.files)) return m;
  } catch { /* not ours */ }
  return { foreign: true };
}

const unchanged = (path, stamp) => {
  try {
    const st = lstatSync(path);
    return st.isFile() && st.size === stamp.size && Math.abs(st.mtimeMs - stamp.mtimeMs) < 1;
  } catch {
    return false;
  }
};

export class OutDir {
  constructor(dir, manifest) {
    this.dir = dir;
    this.manifest = manifest;
  }

  path(name) {
    return join(this.dir, name);
  }

  save() {
    const body = {
      'app-taste': 1,
      note: 'Written by app-taste check. app-taste only ever deletes the files listed here, and only if they are unchanged.',
      createdFolder: this.manifest.createdFolder,
      files: this.manifest.files,
    };
    writeFileSync(join(this.dir, MANIFEST), JSON.stringify(body, null, 2) + '\n');
  }

  /** Write a file, refusing to replace anything that isn't one of ours and unchanged. */
  write(name, data) {
    if (!safeName(name)) throw new OutDirError(`refusing to write "${name}"`);
    const p = join(this.dir, name);
    if (existsSync(p) || isLink(p)) {
      const stamp = this.manifest.files[name];
      if (!stamp || !unchanged(p, stamp)) {
        throw new OutDirError(`${p} already exists and app-taste didn't write it, so it won't overwrite it. Pick another --out folder.`);
      }
    }
    writeFileSync(p, data);
    const st = statSync(p);
    this.manifest.files[name] = { size: st.size, mtimeMs: st.mtimeMs };
    this.save();
    return p;
  }
}

function isLink(p) {
  try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
}

/**
 * Get an output folder ready. `planned` lists the file names this run will write, so a
 * clash with a user's file is caught before anything is written.
 */
export function prepareOutDir(outDir, { force = false, planned = [] } = {}) {
  let manifest;
  if (existsSync(outDir)) {
    if (!statSync(outDir).isDirectory()) throw new OutDirError(`--out ${outDir} exists and is not a folder`);
    const entries = readdirSync(outDir);
    const found = readManifest(outDir);
    if (found && found.foreign) {
      throw new OutDirError(`--out ${outDir} has a ${MANIFEST} file that app-taste didn't write. Pick another folder.`);
    }
    if (!found && entries.length && !force) {
      throw new OutDirError(`--out ${outDir} already has files that app-taste didn't write. Pick another folder, or pass --force to add files next to them (app-taste never deletes or overwrites files it didn't write).`);
    }
    manifest = found ? { createdFolder: !!found.createdFolder, files: {} } : { createdFolder: false, files: {} };
    // Clear our own files from the last run: only names in the manifest, only if unchanged.
    if (found) {
      for (const [name, stamp] of Object.entries(found.files)) {
        if (!safeName(name) || !stamp || typeof stamp !== 'object') continue;
        const p = join(outDir, name);
        if (unchanged(p, stamp)) unlinkSync(p);
      }
    }
  } else {
    mkdirSync(outDir, { recursive: true });
    manifest = { createdFolder: true, files: {} };
  }
  const clash = planned.filter((n) => existsSync(join(outDir, n)) || isLink(join(outDir, n)));
  if (clash.length) {
    throw new OutDirError(`--out ${outDir} already has ${clash.slice(0, 3).join(', ')}${clash.length > 3 ? ', ...' : ''}, which app-taste didn't write (or which changed since), so it won't overwrite ${clash.length > 1 ? 'them' : 'it'}. Pick another folder.`);
  }
  const out = new OutDir(outDir, manifest);
  out.save();
  return out;
}

/**
 * One run at a time per output folder. Two runs on the same page at once would each see the
 * other's screenshots as files "app-taste didn't write". The lock lives in the system temp
 * folder, not in the output folder, so it never sits next to the user's files. A lock left by
 * a run that died (its process is gone) is taken over.
 */
const held = new Set();
let exitHook = false;

export function lockPath(outDir) {
  const key = createHash('sha256').update(resolve(outDir)).digest('hex').slice(0, 32);
  return join(tmpdir(), 'app-taste-locks', key + '.lock');
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

export async function lockOutDir(outDir, { timeoutMs = 10 * 60 * 1000, onWait } = {}) {
  const p = lockPath(outDir);
  mkdirSync(join(p, '..'), { recursive: true });
  const started = Date.now();
  let told = false;
  const token = randomUUID();
  for (;;) {
    try {
      const fd = openSync(p, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, token, dir: resolve(outDir), at: new Date().toISOString() }));
      closeSync(fd);
      held.add(p);
      if (!exitHook) {
        exitHook = true;
        process.on('exit', () => { for (const h of held) { try { unlinkSync(h); } catch { /* gone */ } } });
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        held.delete(p);
        // Only remove it if it is still ours (another in-process run may have taken it over).
        try { if (JSON.parse(readFileSync(p, 'utf8')).token === token) unlinkSync(p); } catch { /* gone */ }
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    let owner = null;
    try { owner = JSON.parse(readFileSync(p, 'utf8')); } catch { /* being written, or not ours */ }
    // Same process (an earlier in-process run that wasn't released) or a dead process: take over.
    let stale = false;
    if (!owner) { try { stale = Date.now() - statSync(p).mtimeMs > 10000; } catch { stale = true; } }
    if (stale || (owner && (owner.pid === process.pid || !alive(owner.pid)))) {
      try { unlinkSync(p); } catch { /* someone else took it */ }
      held.delete(p);
      continue;
    }
    if (Date.now() - started > timeoutMs) {
      throw new OutDirError(`another app-taste run${owner ? ` (process ${owner.pid})` : ''} is writing to ${outDir}. Wait for it to finish, or pick another --out folder.`);
    }
    if (!told && onWait) { told = true; onWait(owner); }
    await new Promise((r) => setTimeout(r, 250));
  }
}
