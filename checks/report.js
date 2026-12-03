// Formats a check result as a short plain-text report an agent can act on.

import { relative, isAbsolute } from 'node:path';

const PER_RULE = 6;

/** Merge identical findings seen at several widths/states into one line. */
export function group(findings) {
  const map = new Map();
  for (const f of findings) {
    const key = [f.level, f.rule, f.where, f.message].join('\u0000');
    if (!map.has(key)) map.set(key, { ...f, states: new Set(), widths: new Set() });
    const g = map.get(key);
    if (f.state) g.states.add(f.state);
    if (f.width) g.widths.add(f.width);
  }
  return [...map.values()].map((g) => ({
    ...g,
    states: [...g.states],
    widths: [...g.widths].sort((a, b) => a - b),
  }));
}

export function counts(findings) {
  const g = group(findings);
  return {
    fail: g.filter((f) => f.level === 'fail').length,
    warn: g.filter((f) => f.level === 'warn').length,
  };
}

function scope(g) {
  const parts = [];
  if (g.states.length && !(g.states.length === 1 && g.states[0] === 'all')) parts.push(g.states.join(','));
  if (g.widths.length) parts.push('@' + g.widths.join(','));
  return parts.length ? ` [${parts.join(' ')}]` : '';
}

export function formatReport(result, { cwd = process.cwd() } = {}) {
  const grouped = group(result.findings);
  const fails = grouped.filter((f) => f.level === 'fail');
  const warns = grouped.filter((f) => f.level === 'warn');
  const lines = [];
  lines.push(`app-taste check ${result.target}`);
  const stateNote = result.states.length > 1 ? `${result.states.length} states (${result.states.join(', ')})` : '1 state (default)';
  lines.push(`checked: ${stateNote} at ${result.widths.join(', ')}px`);
  if (result.skippedStates && result.skippedStates.length) {
    lines.push(`skipped on purpose: ${result.skippedStates.map((s) => `${s.state} (${s.reason})`).join('; ')}`);
  }
  if (result.outDir) {
    const rel = relative(cwd, result.outDir);
    lines.push(`screenshots: ${rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : result.outDir}/`);
  }
  lines.push(`result: ${fails.length} fail, ${warns.length} warn`);
  const errors = result.errors || [];
  if (errors.length) {
    lines.push('');
    for (const e of errors.slice(0, PER_RULE)) lines.push(`ERROR could not check ${e.state ? `${e.state} ` : ''}${e.width ? `@${e.width}` : ''}: ${e.message}`.replace(/check :/, 'check:'));
    if (errors.length > PER_RULE) lines.push(`ERROR ...and ${errors.length - PER_RULE} more (see report.json)`);
    lines.push('This is an error in app-taste or the browser, not in the page; the results above are incomplete.');
  }

  for (const [label, list] of [['FAIL', fails], ['WARN', warns]]) {
    if (!list.length) continue;
    lines.push('');
    const byRule = new Map();
    for (const f of list) {
      if (!byRule.has(f.rule)) byRule.set(f.rule, []);
      byRule.get(f.rule).push(f);
    }
    for (const [rule, items] of byRule) {
      for (const f of items.slice(0, PER_RULE)) {
        lines.push(`${label} ${rule}: ${f.message}${scope(f)}`);
        if (f.where && f.where !== 'page') lines.push(`     at ${f.where}`);
      }
      if (items.length > PER_RULE) lines.push(`${label} ${rule}: ...and ${items.length - PER_RULE} more like this (see report.json)`);
    }
  }
  const notes = [];
  if (result.contrastSkipped && !result.strict) {
    notes.push(`note: ${result.contrastSkipped} text element(s) sit on an image or an unreadable colour, so their contrast was not measured.`);
  }
  const cut = (result.coverage && result.coverage.shotsCut) || [];
  if (cut.length) {
    notes.push(`note: the page is ${cut[0].height.toLocaleString('en-US')}px tall; screenshots stop at 10,000px (${cut.map((c) => c.name).slice(0, 3).join(', ')}${cut.length > 3 ? ', ...' : ''}). The checks measure the live page, not the screenshot.`);
  }
  const walk = result.coverage && result.coverage.focus;
  if (walk && walk.ended === 'limit' && !result.strict) {
    notes.push(`note: the Tab walk checked the first ${walk.stops} stops for a focus style and stopped there; controls after them were not checked.`);
  }
  const anim = result.animations;
  if (anim && anim.stopped) {
    notes.push(`note: ${anim.stopped} endless animation(s) (spinners, pulses) were stopped so the page could be measured at rest.`);
  }
  if (anim && anim.still) {
    notes.push('note: something on the page was still fading after 2 seconds, so some contrast results may change between runs.');
  }
  if (notes.length) lines.push('', ...notes);
  lines.push('');
  if (fails.length || warns.length) {
    lines.push('Next: fix every FAIL and re-run. For each WARN, fix it or say in one line why it stays.');
  } else {
    lines.push('No problems found by the measurable checks.');
  }
  if (result.outDir) lines.push('Then open the screenshots: these checks cannot judge hierarchy, copy or whether the screen makes sense.');
  return lines.join('\n');
}
