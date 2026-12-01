#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck, UsageError } from '../checks/run.js';
import { formatReport, counts } from '../checks/report.js';
import { NoBrowserError } from '../checks/browser.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const HELP = `app-taste ${pkg.version}

Usage:
  app-taste check <url-or-file> [options]   screenshot and check an app screen
  app-taste skill-path                      print the folder of the bundled skill

Check options:
  --states <file.json>   states to load as well (empty, loading, error, ...).
                         For page.html, page.states.json next to it is used automatically.
  --widths 375,768,1280  viewport widths (default 375,768,1280)
  --out <dir>            where screenshots and report go (default .app-taste/<name>)
  --force                allow writing into a non-empty --out folder app-taste didn't create
  --wait <ms>            extra wait after load (default 150)
  --wait-for <selector>  wait for this selector before measuring
  --no-screenshots       measure only, write nothing
  --no-stress            skip the long-text stress test
  --json                 print the full result as JSON instead of the report

Exit codes: 0 no FAIL findings, 1 at least one FAIL, 2 could not run.
`;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`);
      return v;
    };
    if (a === '--states') args.states = val();
    else if (a === '--widths') {
      args.widths = val().split(',').map((s) => parseInt(s.trim(), 10));
      if (args.widths.some((n) => !Number.isFinite(n) || n < 200 || n > 4000)) throw new UsageError('--widths takes numbers between 200 and 4000, e.g. 375,768,1280');
    } else if (a === '--out') args.out = val();
    else if (a === '--force') args.force = true;
    else if (a === '--wait') {
      args.wait = parseInt(val(), 10);
      if (!Number.isFinite(args.wait) || args.wait < 0) throw new UsageError('--wait takes a number of milliseconds');
    } else if (a === '--wait-for') args.waitFor = val();
    else if (a === '--no-screenshots') args.screenshots = false;
    else if (a === '--no-stress') args.stress = false;
    else if (a === '--json') args.json = true;
    else if (a === '-h' || a === '--help') args.help = true;
    else if (a === '-v' || a === '--version') args.version = true;
    else if (a.startsWith('--')) throw new UsageError(`unknown option ${a}`);
    else args._.push(a);
  }
  return args;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`app-taste: ${e.message}\n\n${HELP}`);
    return 2;
  }
  if (args.version) { process.stdout.write(pkg.version + '\n'); return 0; }
  const [cmd, target, ...rest] = args._;
  if (args.help || !cmd) { process.stdout.write(HELP); return cmd || args.help ? 0 : 2; }
  if (cmd === 'skill-path') {
    process.stdout.write(join(root, 'skills', 'app-taste') + '\n');
    return 0;
  }
  if (cmd !== 'check') {
    process.stderr.write(`app-taste: unknown command "${cmd}"\n\n${HELP}`);
    return 2;
  }
  if (rest.length) {
    process.stderr.write(`app-taste: check takes one target; got ${[target, ...rest].join(' ')}\n`);
    return 2;
  }
  try {
    const result = await runCheck(target, args);
    if (result.outDir) {
      writeFileSync(join(result.outDir, 'report.json'), JSON.stringify(result, null, 2) + '\n');
      writeFileSync(join(result.outDir, 'report.md'), formatReport(result) + '\n');
    }
    if (args.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    else process.stdout.write(formatReport(result) + '\n');
    return counts(result.findings).fail > 0 ? 1 : 0;
  } catch (e) {
    if (e instanceof UsageError || e instanceof NoBrowserError) {
      process.stderr.write(`app-taste: ${e.message}\n`);
      return 2;
    }
    process.stderr.write(`app-taste: ${e.stack || e}\n`);
    return 2;
  }
}

main().then((code) => { process.exitCode = code; });
