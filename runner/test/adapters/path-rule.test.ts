// The one path rule: a table of spellings, each with the answer it must get.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freePath, freePattern } from '../../src/adapters/common.ts';
import { claudePolicy } from '../../src/adapters/claude.ts';

const linux = process.platform !== 'win32';
function world() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pathrule-')));
  const home = path.join(base, 'home'), cwd = path.join(home, 'projects', 'p');
  fs.mkdirSync(path.join(home, '.claude', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'a', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'README.md'), 'x');
  fs.writeFileSync(path.join(cwd, 'a', 'deep', 'f.txt'), 'x');
  let links = true;
  const link = (to: string, name: string) => { try { fs.symlinkSync(to, path.join(cwd, name), 'junction' as any); } catch { links = false; } };
  link('../../.claude/agents', 'sub');              // sub/../.credentials.json
  link('README.md', 'ok-link.md');                  // a link inside: still asks
  link('ok-link.md', 'two-hops.md');                // a link to a link
  link('../../.claude/not-yet.json', 'dangling.md'); // a link whose target does not exist yet
  link('.', 'self');                                // a link to the project itself hides ".claude"
  if (linux) link('../../.claude', 'a\\b');         // a backslash in a link's name
  // a cwd reached through a link: the real path is the one that counts
  const viaLink = path.join(base, 'cwd-link'); try { fs.symlinkSync(cwd, viaLink, 'junction' as any); } catch { links = false; }
  return { cwd, viaLink, links };
}

test('path rule: the table of spellings', () => {
  const { cwd, viaLink, links } = world();
  const free: string[] = ['README.md', 'a/', 'a//deep/f.txt', 'a/deep/new.txt', 'new-dir/new-file', path.join(cwd, 'README.md'), path.join(cwd, 'a', 'deep', 'f.txt'), '.gitignore', '.github/workflows/x.yml', 'my.claude.txt'];
  const asks: string[] = [
    '', '.', '..', 'a/..', 'a/../b', 'a/./../b', 'a/./b', './README.md', 'sub/../.credentials.json', '../p/README.md', cwd + '/../p/README.md',
    '~/x', '~user/x', '~', '$HOME/x', '${HOME}/x', 'a$b', 'a*', 'a?', '[ab]', '{a,b}', 'a\u0000b', 'a\nb', 'a\u001bb',
    '.git/config', '.git/hooks/pre-commit', '.GIT/config', 'a/.git/config', '.claude/settings.json', '.Claude/x', 'a/deep/.claude/skills/x/SKILL.md',
    '.codex/config.toml', '.gemini/settings.json', '.agents/skills/x', '.agent/x', '_agents/x', '.mcp.json', 'a/.mcp.json', 'codeium.yaml', '.codeium.yml', 'CLAUDE.local.md',
    '.vscode/settings.json', '/etc/passwd', '/', path.dirname(cwd),
  ];
  if (linux) asks.push('a\\b', 'a\\b/settings.json', '..\\x');
  if (links) asks.push('sub/x.md', 'sub', 'ok-link.md', 'two-hops.md', 'dangling.md', 'self/.claude/settings.json', 'self/README.md', path.join(viaLink, 'sub', 'x'));
  for (const p of free) assert.equal(freePath(p, cwd), true, `should pass: ${JSON.stringify(p)}`);
  for (const p of asks) assert.equal(freePath(p, cwd), false, `should ask: ${JSON.stringify(p)}`);
  if (links) {
    // the working folder given through a link: judged by its real path, either spelling works
    assert.equal(freePath(path.join(viaLink, 'README.md'), viaLink), true);
    assert.equal(freePath(path.join(cwd, 'README.md'), viaLink), true);
  }
  assert.equal(freePath(42 as unknown, cwd), false);
});

test('path rule: lstat failing for another reason than "does not exist" asks', { skip: !linux }, () => {
  const { cwd } = world();
  assert.equal(freePath('README.md/x', cwd), false, 'ENOTDIR');
});

test('path rule: Glob and Grep patterns', () => {
  for (const g of ['*.ts', '**/*.md', 'src/**/x?.js', 'a/[ab].txt']) assert.equal(freePattern(g), true, g);
  for (const g of ['../*', '**/../x', '/etc/*', '~/x', '$HOME/*', '{..,x}/y', '*.{ts,js}', 'C:/x', 'a\\..\\b', '.git/*', '**/.claude/**', '**/.MCP.json', './x']) assert.equal(freePattern(g), false, g);
});

test('path rule: every location field of Claude\'s tools', () => {
  const { cwd } = world();
  const ask = (toolName: string, input: object) => claudePolicy({ toolName, input, toolUseId: null }, cwd, true);
  assert.equal(ask('Read', { file_path: 'README.md' }), 'allow');
  assert.equal(ask('Read', { file_path: 'a/../README.md' }), 'ask');
  assert.equal(ask('Edit', { file_path: 'a/deep/.claude/x' }), 'ask');
  assert.equal(ask('NotebookEdit', { notebook_path: '.git/config' }), 'ask');
  assert.equal(ask('Grep', { pattern: 'x', path: '~' }), 'ask');
  assert.equal(ask('Grep', { pattern: 'x', glob: '*.{ts,..}' }), 'ask');
  assert.equal(ask('Glob', { pattern: '../**' }), 'ask');
  assert.equal(ask('Glob', { pattern: '**/*.ts' }), 'allow');
  assert.equal(ask('LS', { path: '.' }), 'ask');
  assert.equal(ask('Write', { file_path: 'new.txt' }), 'allow');
});

test('path rule: every location field present counts; one that is not a string asks', () => {
  const { cwd } = world();
  const ask = (toolName: string, input: object) => claudePolicy({ toolName, input, toolUseId: null }, cwd, true);
  assert.equal(ask('Read', { file_path: 'README.md', path: '/etc' }), 'ask', 'a second field outside');
  assert.equal(ask('Read', { file_path: 'README.md', notebook_path: '.git/config' }), 'ask');
  assert.equal(ask('Read', { file_path: 42 }), 'ask');
  assert.equal(ask('Grep', { pattern: 'x', path: ['a'] }), 'ask');
  assert.equal(ask('Grep', { pattern: 'x', glob: 7 }), 'ask');
  assert.equal(ask('Edit', { file_path: 'README.md', path: {} }), 'ask');
  assert.equal(ask('Edit', {}), 'ask', 'an edit with no location asks');
  assert.equal(ask('Read', { file_path: 'README.md', path: 'a' }), 'allow');
});

test('path rule: a wildcard in a part that begins with a dot asks', () => {
  for (const g of ['.claud?/*', '.*/settings.json', '**/.[cg]*/x', 'src/.g*']) assert.equal(freePattern(g), false, g);
  for (const g of ['src/*.ts', '**/*.test.ts', 'a.b/*.ts']) assert.equal(freePattern(g), true, g);
});

test('the runner reads instruction files with one descriptor: a pipe, a link or a folder on the way is left out, nothing hangs', { skip: !linux }, async () => {
  const { projectDocs } = await import('../../src/adapters/common.ts');
  const { cwd } = world();
  const { execFileSync } = await import('node:child_process');
  execFileSync('mkfifo', [path.join(cwd, 'FIFO.md')]);
  fs.writeFileSync(path.join(cwd, 'PLAIN.md'), 'plain words');
  fs.mkdirSync(path.join(cwd, 'real-dir')); fs.writeFileSync(path.join(cwd, 'real-dir', 'X.md'), 'through a linked folder');
  fs.symlinkSync('real-dir', path.join(cwd, 'dir-link'));
  fs.symlinkSync('PLAIN.md', path.join(cwd, 'LINK.md'));
  const t0 = Date.now();
  const out = projectDocs(cwd, ['FIFO.md', 'LINK.md', 'dir-link/X.md', 'real-dir', 'PLAIN.md', 'missing.md']);
  assert.ok(Date.now() - t0 < 2000, 'a pipe does not hang the runner');
  assert.equal(out, "Contents of PLAIN.md (the project's instructions):\n\nplain words");
});

test('path rule: a part that begins with a wildcard which could match a protected name asks', () => {
  for (const g of ['?git/*', '[.]git/*', '[._]agents/x', '*laude/settings.json', '*/config', '**/*', '*', 'a/*/b']) assert.equal(freePattern(g), false, g);
  for (const g of ['**/*.ts', 'src/*.ts', '*.md', '*.json', '**/*.md', '**/x?.js', 'src/[ab].txt']) assert.equal(freePattern(g), true, g);
});
