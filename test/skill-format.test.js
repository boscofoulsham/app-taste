// Validates the skill folder and plugin manifests against the published formats.
//   Agent Skills spec: https://agentskills.io/specification
//   Claude Code skills: https://code.claude.com/docs/en/skills
//   Claude Code marketplace: https://code.claude.com/docs/en/plugins/marketplace-reference.md
//   npx skills discovery (skills/<name>/SKILL.md): https://github.com/vercel-labs/skills/blob/main/docs/creating-skills.md
// CI also runs the reference validator (skills-ref) and `claude plugin validate .`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const skillDir = join(root, 'skills', 'app-taste');

/** Minimal frontmatter reader for the subset the spec uses: scalars and one level of map. */
export function parseFrontmatter(src) {
  const m = src.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) throw new Error('SKILL.md must start with YAML frontmatter between --- lines');
  const data = {};
  let current = null;
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const nested = line.match(/^\s+([A-Za-z0-9_.-]+):\s*(.*)$/);
    if (nested && current) {
      data[current][nested[1]] = unquote(nested[2]);
      continue;
    }
    const top = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!top) throw new Error(`cannot parse frontmatter line: ${line}`);
    if (top[2] === '') {
      data[top[1]] = {};
      current = top[1];
    } else {
      data[top[1]] = unquote(top[2]);
      current = null;
    }
  }
  return { data, body: m[2] };
}

function unquote(v) {
  const s = v.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  return s;
}

/** The checks from the Agent Skills spec. Returns a list of problems. */
export function validateSkill(dir) {
  const problems = [];
  const file = join(dir, 'SKILL.md');
  if (!existsSync(file)) return ['SKILL.md missing'];
  const src = readFileSync(file, 'utf8');
  let fm;
  try { fm = parseFrontmatter(src); } catch (e) { return [e.message]; }
  const { data, body } = fm;
  const allowed = new Set(['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools']);
  for (const k of Object.keys(data)) if (!allowed.has(k)) problems.push(`unexpected frontmatter field: ${k}`);
  const name = data.name;
  if (typeof name !== 'string' || !name) problems.push('name is required');
  else {
    if (name.length > 64) problems.push('name longer than 64 characters');
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) problems.push('name must be lowercase letters, digits and single hyphens, not at the ends');
    if (name !== basename(dir)) problems.push(`name "${name}" must match folder "${basename(dir)}"`);
  }
  const d = data.description;
  if (typeof d !== 'string' || !d.trim()) problems.push('description is required');
  else if (d.length > 1024) problems.push(`description is ${d.length} characters (max 1024)`);
  if (data.compatibility !== undefined && (typeof data.compatibility !== 'string' || data.compatibility.length > 500)) problems.push('compatibility must be a string of at most 500 characters');
  if (data.metadata !== undefined) {
    if (typeof data.metadata !== 'object') problems.push('metadata must be a map');
    else for (const [k, v] of Object.entries(data.metadata)) if (typeof v !== 'string') problems.push(`metadata.${k} must be a string`);
  }
  const lines = src.split('\n').length;
  if (lines > 500) problems.push(`SKILL.md is ${lines} lines (spec recommends under 500)`);
  // Every relative link in the body must point at a file in the skill folder, one level deep.
  for (const [, link] of body.matchAll(/\]\(((?!https?:)[^)#]+)\)/g)) {
    if (!existsSync(join(dir, link))) problems.push(`broken link: ${link}`);
    if (link.split('/').length > 2) problems.push(`link more than one level deep: ${link}`);
  }
  return problems;
}

test('skills/app-taste follows the Agent Skills spec', () => {
  assert.deepEqual(validateSkill(skillDir), []);
});

test('the validator catches real mistakes', async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const base = mkdtempSync(join(tmpdir(), 'app-taste-skill-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const make = (folder, content) => {
    const d = join(base, folder);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'SKILL.md'), content);
    return d;
  };
  assert.match(validateSkill(make('Bad-Name', '---\nname: Bad-Name\ndescription: x\n---\n')).join(), /lowercase/);
  assert.match(validateSkill(make('other', '---\nname: thing\ndescription: x\n---\n')).join(), /must match folder/);
  assert.match(validateSkill(make('nodesc', '---\nname: nodesc\n---\n')).join(), /description is required/);
  assert.match(validateSkill(make('long', `---\nname: long\ndescription: ${'x'.repeat(1100)}\n---\n`)).join(), /max 1024/);
  assert.match(validateSkill(make('extra', '---\nname: extra\ndescription: x\nversion: 1\n---\n')).join(), /unexpected/);
  assert.match(validateSkill(make('links', '---\nname: links\ndescription: x\n---\nSee [x](references/nope.md)\n')).join(), /broken link/);
  assert.match(validateSkill(make('nofm', '# no frontmatter\n')).join(), /frontmatter/);
});

test('SKILL.md body stays focused and names the check command', () => {
  const src = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
  assert.match(src, /npx -y app-taste check/);
  const words = src.split(/\s+/).length;
  // Spec: under ~5000 tokens for the body. Words are a conservative proxy.
  assert.ok(words < 3000, `SKILL.md has ${words} words`);
  for (const f of readdirSync(join(skillDir, 'references'))) assert.match(f, /\.md$/);
});

test('npx skills finds the skill where it looks (skills/<name>/SKILL.md)', () => {
  assert.ok(existsSync(join(root, 'skills', 'app-taste', 'SKILL.md')));
  // A SKILL.md at the repo root would make the whole repo one skill and shadow this one.
  assert.ok(!existsSync(join(root, 'SKILL.md')));
});

test('Claude Code plugin and marketplace manifests are consistent', () => {
  const plugin = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
  const market = JSON.parse(readFileSync(join(root, '.claude-plugin', 'marketplace.json'), 'utf8'));
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const idRule = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
  assert.match(market.name, idRule);
  assert.ok(market.owner && market.owner.name, 'marketplace owner.name is required');
  assert.ok(Array.isArray(market.plugins) && market.plugins.length === 1);
  const entry = market.plugins[0];
  assert.match(entry.name, idRule);
  assert.equal(entry.name, plugin.name, 'entry name and plugin.json name must match');
  assert.ok(entry.source.startsWith('./') && !entry.source.includes('..'));
  assert.ok(existsSync(join(root, entry.source, 'skills', 'app-taste', 'SKILL.md')), 'plugin root must contain skills/app-taste');
  assert.equal(plugin.version, pkg.version);
  // claude.ai and Cowork don't install a plugin with a top-level bin/ folder
  // (https://code.claude.com/docs/en/plugins-reference, "Standard layout"), so the CLI lives in cli/.
  assert.ok(!existsSync(join(root, entry.source, 'bin')), 'the plugin root must not have a bin/ folder');
  assert.ok(Object.values(pkg.bin).every((p) => !p.startsWith('bin/')), JSON.stringify(pkg.bin));
  const { data } = parseFrontmatter(readFileSync(join(skillDir, 'SKILL.md'), 'utf8'));
  assert.equal(data.metadata.version, pkg.version);
});
