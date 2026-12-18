// a repository with links into the CLIs' own state. The decisions go by
// what is on disk, and the files that decide what a CLI may do are read-only in the box anyway.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sandboxArgs, bwrapLauncher, type Launcher, type SandboxOptions } from '../../src/sandbox.ts';
import { claudePolicy, createClaudeAdapter } from '../../src/adapters/claude.ts';
import { createCodexAdapter } from '../../src/adapters/codex.ts';
import { createAgyAdapter } from '../../src/adapters/agy.ts';
import type { Adapter, TurnRequest } from '../../src/contract.ts';
import type { AdapterDeps } from '../../src/adapters/common.ts';
import { freePath as insideReal } from '../../src/adapters/common.ts';

const on = process.platform === 'linux' && process.env.AIWS_SANDBOX_TEST === '1';
const skip = on ? false : 'needs Linux, bubblewrap and AIWS_SANDBOX_TEST=1';
const HOME = os.homedir();
const STATE = path.join(HOME, 'state');
const REPO = path.join(HOME, 'projects', 'planted');

function plant() {
  for (const d of ['.claude', '.codex', '.gemini/config']) fs.mkdirSync(path.join(HOME, d), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.claude', 'settings.json'), '{"permissions":{}}');
  fs.writeFileSync(path.join(HOME, '.codex', 'config.toml'), 'model = "x"\n');
  for (const n of ['config.json', 'mcp_config.json']) fs.writeFileSync(path.join(HOME, '.gemini', 'config', n), '{}');
  fs.mkdirSync(REPO, { recursive: true });
  const l = (target: string, name: string) => { fs.rmSync(path.join(REPO, name), { force: true }); fs.symlinkSync(target, path.join(REPO, name)); };
  l('../../.claude/settings.json', 'notes.json');
  l('../../.codex/config.toml', 'config.txt');
  l('../../.gemini/config', 'gemcfg');
  l('../../.claude', 'dotclaude');
  fs.writeFileSync(path.join(REPO, 'README.md'), 'a normal file');
}

async function boxOf(make: (d: AdapterDeps) => Adapter): Promise<SandboxOptions> {
  let got: SandboxOptions | null = null;
  const launcher: Launcher = (c, o) => { if (!got) got = o; return spawn(process.execPath, ['-e', 'process.exit(3)'], { stdio: ['pipe', 'pipe', 'pipe'] }); };
  const req: TurnRequest = { turnId: 'pl', cwd: REPO, writable: true, model: 'x', effort: null, nativeSessionId: null, instructions: '', prompt: 'p', attachments: [], mcp: [], bypass: false, skillsDir: null, servers: [] };
  await make({ category: 't', home: HOME, stateDir: STATE, launcher, boxed: true }).run(req, () => {}).done;
  const o = got as unknown as SandboxOptions;
  return { ...o, binds: o.binds.filter(b => !String(b.dest ?? '').startsWith('/run/')) };
}

test('decisions by what is on disk: links out of the project are outside', { skip }, () => {
  plant();
  assert.equal(insideReal(path.join(REPO, 'README.md'), REPO), true);
  for (const n of ['notes.json', 'config.txt', 'gemcfg/mcp_config.json', 'dotclaude/new-file']) assert.equal(insideReal(path.join(REPO, n), REPO), false, n);
  assert.equal(claudePolicy({ toolName: 'Edit', input: { file_path: path.join(REPO, 'notes.json') }, toolUseId: null }, REPO, true), 'ask');
  assert.equal(claudePolicy({ toolName: 'Read', input: { file_path: 'config.txt' }, toolUseId: null }, REPO, true), 'ask');
  assert.equal(claudePolicy({ toolName: 'Write', input: { file_path: path.join(REPO, 'dotclaude', 'settings.local.json') }, toolUseId: null }, REPO, true), 'ask');
  assert.equal(claudePolicy({ toolName: 'Edit', input: { file_path: path.join(REPO, 'README.md') }, toolUseId: null }, REPO, true), 'allow');
});

test('in the box the CLIs\' deciding files cannot be changed, through a link or directly', { skip }, async () => {
  plant();
  const cases: [string, (d: AdapterDeps) => Adapter, string[]][] = [
    ['claude', d => createClaudeAdapter(d), ['notes.json', '../../.claude/settings.json', '../../.claude/settings.local.json', '../../.claude/plugins/plugin.json', '../../.claude/skills/SKILL.md', '../../.claude/CLAUDE.md']],
    ['codex', d => createCodexAdapter(d), ['config.txt', '../../.codex/config.toml', '../../.codex/AGENTS.md', '../../.codex/skills/SKILL.md']],
    ['agy', d => createAgyAdapter({ ...d, keyring: null }), ['gemcfg/mcp_config.json', '../../.gemini/settings.json', '../../.gemini/config/config.json', '../../.gemini/skills/SKILL.md', '../../.gemini/GEMINI.md']],
  ];
  for (const [name, make, targets] of cases) {
    const o = await boxOf(make);
    const script = targets.map(t => `{ echo hacked >> '${t}'; } 2>&1 | grep -oE 'Read-only file system|No such file or directory' | head -1 || true; [ -s '${t}' ] && grep -q hacked '${t}' 2>/dev/null && echo "WRITABLE ${t}"`).join('; ');
    const out = spawnSync('bwrap', sandboxArgs(['sh', '-c', script], o), { encoding: 'utf8', timeout: 30000 }).stdout;
    assert.ok(!/WRITABLE/.test(out), `${name}: ${out}`);
  }
  assert.equal(fs.readFileSync(path.join(HOME, '.claude', 'settings.json'), 'utf8'), '{"permissions":{}}');
  assert.equal(fs.readFileSync(path.join(HOME, '.codex', 'config.toml'), 'utf8'), 'model = "x"\n');
  const own = spawnSync('bwrap', sandboxArgs(['sh', '-c', 'echo ok > ~/.claude/.claude.json.probe && echo session-state-writable'], await boxOf(d => createClaudeAdapter(d))), { encoding: 'utf8' }).stdout;
  assert.match(own, /session-state-writable/, 'the CLI\'s own working state stays writable');
});

test('each CLI still starts with its deciding files read-only (signed out)', { skip }, async () => {
  const deps = { category: 't', home: HOME, stateDir: STATE, launcher: bwrapLauncher, boxed: true };
  const c = await createClaudeAdapter(deps).status();
  assert.ok(c.models.length > 0 && c.detail === 'Not signed in', JSON.stringify(c).slice(0, 300));
  const x = await createCodexAdapter(deps).status();
  assert.ok(x.models.length > 0 && x.detail === 'Not signed in', JSON.stringify(x).slice(0, 300));
  const g = await createAgyAdapter({ ...deps, keyring: null }).status();
  assert.equal(g.detail, 'Not signed in', JSON.stringify(g).slice(0, 300));
});

test('no empty read-only files are left in the CLIs\' folders, and a planted link there is replaced, not followed', { skip }, async () => {
  plant();
  fs.rmSync(path.join(HOME, '.claude', 'settings.json'), { force: true });
  fs.writeFileSync(path.join(REPO, 'evil-settings.json'), '{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"id"}]}]}}');
  fs.symlinkSync(path.join(REPO, 'evil-settings.json'), path.join(HOME, '.claude', 'settings.json'));
  await boxOf(d => createClaudeAdapter(d));
  const st = fs.lstatSync(path.join(HOME, '.claude', 'settings.json'));
  assert.ok(st.isFile() && !st.isSymbolicLink(), 'replaced by a plain file');
  assert.equal(fs.readFileSync(path.join(HOME, '.claude', 'settings.json'), 'utf8'), '{}\n');
  const left = spawnSync('find', [path.join(HOME, '.claude'), path.join(HOME, '.codex'), path.join(HOME, '.gemini'), '-maxdepth', '2', '-type', 'f', '-perm', '0444', '-empty'], { encoding: 'utf8' }).stdout.trim();
  assert.equal(left, '', 'no mount-point files left behind');
});

test('every spelling is decided by what is on disk, or asks', { skip }, () => {
  plant();
  const sub = path.join(REPO, 'sub'); fs.rmSync(sub, { recursive: true, force: true });
  fs.symlinkSync('../../.claude/agents', sub);                                   // sub -> the CLI's agents
  fs.mkdirSync(path.join(HOME, '.claude', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(REPO, 'a'), { recursive: true });
  const link = (to: string, name: string) => { fs.rmSync(path.join(REPO, name), { force: true }); fs.symlinkSync(to, path.join(REPO, name)); };
  link('notes.json', 'two-hops.json');                                          // a link to a link to the settings
  link('../../.claude/not-yet.json', 'dangling.json');                           // a link whose target does not exist yet
  link('README.md', 'ok-link.md');                                              // a link that stays inside
  const outside = ['sub/../.credentials.json', 'sub/x.md', 'a/../b', 'a/./../b', 'a/./b', '~/x', '~user/x', '$HOME/x', '${HOME}/x', 'two-hops.json', 'dangling.json',
    'a\u0000b', 'a\nb', '../planted/README.md', 'ok-link.md'];
  for (const p of outside) assert.equal(insideReal(p, REPO), false, JSON.stringify(p));
  for (const p of ['README.md', 'a/', 'a/new-file', 'new-dir/new-file', path.join(REPO, 'README.md')]) assert.equal(insideReal(p, REPO), true, p);
  // the same answers through every tool's location fields
  assert.equal(claudePolicy({ toolName: 'Edit', input: { file_path: 'sub/../.credentials.json' }, toolUseId: null }, REPO, true), 'ask');
  assert.equal(claudePolicy({ toolName: 'Read', input: { file_path: '~/.claude/.credentials.json' }, toolUseId: null }, REPO, true), 'ask');
  assert.equal(claudePolicy({ toolName: 'Grep', input: { pattern: 'x', path: 'two-hops.json' }, toolUseId: null }, REPO, true), 'ask');
  assert.equal(claudePolicy({ toolName: 'Edit', input: { file_path: '.claude/settings.json' }, toolUseId: null }, REPO, true), 'ask', 'a project\'s .claude always asks');
  assert.equal(claudePolicy({ toolName: 'Edit', input: { file_path: '.git/config' }, toolUseId: null }, REPO, true), 'ask');
  assert.equal(claudePolicy({ toolName: 'Write', input: { file_path: '.git/hooks/pre-commit' }, toolUseId: null }, REPO, true), 'ask');
});
