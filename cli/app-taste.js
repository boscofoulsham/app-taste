#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck, UsageError, OutDirError } from '../checks/run.js';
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
  --force                allow adding files to a non-empty --out folder app-taste didn't
                         create. It still never deletes or overwrites a file it didn't write.
  --any-state-url        let the states file point outside the page's origin (or, for a
                         file, outside its folder). That folder or origin is opened to
                         that state only. A local address is still refused unless that
                         host and port are in the URL or --allow-host. Off by default.
  --root <dir>           for a file: the folder the page may load files from (default: the
                         page's own folder). Nothing outside it is served.
  --allow-host <hosts>   comma-separated hosts the page may also load from, e.g.
                         cdn.tailwindcss.com,fonts.googleapis.com. By default every request
                         outside the page's folder (or origin) is blocked and reported.
                         host:port opens one port, a bare host every port. A local host
                         (localhost, 127.0.0.1, 10.x, ...) needs a port, and only a local
                         host and port you type here or in the URL is ever connected to.
  --no-sample            measure all rows of long tables and lists, up to 20,000 elements
                         (default: first 40, 10 through the middle and last 10 of any list
                         over 100 rows)
  --strict               anything not measured (sampled rows, contrast on images) is a FAIL
  --wait <ms>            extra wait after load (default 150)
  --wait-for <selector>  wait for this selector before measuring
  --no-screenshots       measure only, write nothing
  --no-stress            skip the long-text stress test
  --json                 print the full result as JSON instead of the report

Exit codes: 0 no FAIL findings, 1 at least one FAIL, 2 could not run (or could not
check everything: the report says what).
Screenshots are cut at 10,000px tall; the report says when.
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
    else if (a === '--any-state-url') args.anyStateUrl = true;
    else if (a === '--root') args.root = val();
    else if (a === '--allow-host') args.allowHosts = [...(args.allowHosts || []), ...val().split(',').map((h) => h.trim()).filter(Boolean)];
    else if (a === '--no-sample') args.sample = false;
    else if (a === '--strict') args.strict = true;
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
    if (result.out) {
      try {
        result.out.write('report.json', JSON.stringify(result, null, 2) + '\n');
        result.out.write('report.md', formatReport(result) + '\n');
      } finally {
        result.out.release();
      }
    }
    if (args.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    else process.stdout.write(formatReport(result) + '\n');
    if (result.errors.length || stray.length) {
      for (const m of stray) process.stderr.write(`app-taste: error inside the browser driver: ${m}\n`);
      return 2;
    }
    return counts(result.findings).fail > 0 ? 1 : 0;
  } catch (e) {
    if (e instanceof UsageError || e instanceof NoBrowserError || e instanceof OutDirError) {
      process.stderr.write(`app-taste: ${e.message}\n`);
      return 2;
    }
    process.stderr.write(`app-taste: ${firstLine(e)}\n`);
    if (process.env.APP_TASTE_DEBUG) process.stderr.write(`${e && e.stack}\n`);
    return 2;
  }
}

const firstLine = (e) => String((e && e.message) || e).split('\n')[0].slice(0, 300);

// A promise rejected inside Playwright where nothing waits for it would otherwise end the
// process with a stack trace and exit code 1, which means "a FAIL was found". Note it, let the
// run finish and write its report, and exit 2. Anything thrown and not caught exits 2 at once.
const stray = [];
process.on('unhandledRejection', (e) => { stray.push(firstLine(e)); });
process.on('uncaughtException', (e) => {
  process.stderr.write(`app-taste: ${firstLine(e)}\n`);
  process.exit(2);
});

main().then((code) => { process.exitCode = code; }, (e) => {
  process.stderr.write(`app-taste: ${firstLine(e)}\n`);
  process.exitCode = 2;
});
