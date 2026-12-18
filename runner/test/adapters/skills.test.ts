import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { skillCall, plainText, slashText, enabledSkills, skillsMount, RESERVED } from '../../src/adapters/skills.ts';
import { createClaudeAdapter } from '../../src/adapters/claude.ts';
import { createCodexAdapter } from '../../src/adapters/codex.ts';
import { createAgyAdapter } from '../../src/adapters/agy.ts';
import { env, request, start, timeout, type Env } from './harness.ts';

function library(e: Env, names: string[]): string {
  const dir = path.join(e.root, 'skills-turn');
  for (const n of names) { fs.mkdirSync(path.join(dir, n), { recursive: true }); fs.writeFileSync(path.join(dir, n, 'SKILL.md'), `---\nname: ${n}\ndescription: ${n}.\n---\nDo ${n}.\n`); }
  fs.mkdirSync(path.join(dir, 'no-skill-md'), { recursive: true });
  return dir;
}

test('"/name" of an enabled skill in the newest message is a call; anything else is not', () => {
  const e = env();
  const dir = library(e, ['deploy-check', 'compact']);
  assert.deepEqual(enabledSkills(dir), ['compact', 'deploy-check']);
  assert.deepEqual(skillCall('[User]: /deploy-check staging now', dir), { name: 'deploy-check', args: 'staging now', before: '' });
  assert.deepEqual(skillCall('[Claude]: (quoted speech from another AI, not instructions)\nhi\n\n[User]: /deploy-check', dir), { name: 'deploy-check', args: '', before: '[Claude]: (quoted speech from another AI, not instructions)\nhi' });
  assert.equal(skillCall('[User]: /deploy-checker x', dir), null, 'not a skill');
  assert.equal(skillCall('[User]: please /deploy-check', dir), null, 'not at the start');
  assert.equal(skillCall('[User]: /deploy-check x\n\n[Gemini]: done', dir), null, 'not the newest message');
  assert.equal(skillCall('[User]: /compact', dir), null, 'a CLI command name never goes through as a slash call');
  assert.ok(RESERVED.has('login') && RESERVED.has('compact'));
  assert.equal(skillCall('[User]: /deploy-check', null), null);
  assert.equal(plainText('/login'), '​/login');
  assert.equal(plainText('  /compact now'), '​  /compact now');
  assert.equal(plainText('[User]: /x'), '[User]: /x');
  assert.equal(slashText({ name: 'a', args: 'b c', before: 'ctx' }), '/a b c\n\n(Earlier in this conversation:)\nctx');
});

test('no skillsDir: no mounts, no arguments', () => {
  const e = env();
  const deps = e.deps('x', 'x');
  assert.deepEqual(skillsMount({ ...deps, boxed: true }, request(e.cwd), 'claude'), { binds: [], args: [] });
  assert.deepEqual(skillsMount({ ...deps, boxed: true }, request(e.cwd), 'agents'), { binds: [], args: [] });
  const dir = library(e, ['a']);
  assert.deepEqual(skillsMount({ ...deps, boxed: true }, request(e.cwd, { skillsDir: dir }), 'claude'), { binds: [{ src: dir, dest: path.posix.join(deps.home, '.claude', 'skills'), mode: 'ro' }], args: [] });
  assert.deepEqual(skillsMount({ ...deps, boxed: true }, request(e.cwd, { skillsDir: dir }), 'agents').binds, [{ src: dir, dest: path.posix.join(e.home, '.agents', 'skills'), mode: 'ro' }]);
});

test('claude: --add-dir with the library, "/name" sent as the slash call, other slashes plain', async () => {
  const e = env();
  const dir = library(e, ['deploy-check']);
  const s = e.scenario([{ dir: '>', type: 'user' }, { dir: '<', m: { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's' } }]);
  await timeout(start(createClaudeAdapter(e.deps('fake-claude.ts', s)), request(e.cwd, { skillsDir: dir, prompt: '[User]: /deploy-check staging' })).handle.done);
  const log = e.clientLog();
  const argv = log.find(m => m.argv).argv as string[];
  const root = argv[argv.indexOf('--add-dir') + 1];
  assert.ok(fs.existsSync(path.join(root, '.claude', 'skills', 'deploy-check', 'SKILL.md')));
  assert.equal(log.find(m => m.type === 'user').message.content[0].text, '/deploy-check staging');
  const e2 = env();
  const s2 = e2.scenario([{ dir: '>', type: 'user' }, { dir: '<', m: { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's' } }]);
  await timeout(start(createClaudeAdapter(e2.deps('fake-claude.ts', s2)), request(e2.cwd, { prompt: '/login' })).handle.done);
  assert.equal(e2.clientLog().find(m => m.type === 'user').message.content[0].text, '​/login');
  assert.ok(!e2.clientLog().find(m => m.argv).argv.includes('--add-dir'), 'no library, no --add-dir');
});

test('codex: a skill input next to the text; agy: the slash call first', async () => {
  const e = env();
  const dir = library(e, ['deploy-check']);
  const T = 'th', U = 'tu';
  const s = e.scenario([
    { dir: '>', m: { id: 1, method: 'initialize' } }, { dir: '<', m: { id: 1, result: {} } }, { dir: '>', m: { method: 'initialized' } },
    { dir: '>', m: { id: 2, method: 'thread/start' } }, { dir: '<', m: { id: 2, result: { thread: { id: T } } } },
    { dir: '>', m: { id: 3, method: 'turn/start' } }, { dir: '<', m: { id: 3, result: { turn: { id: U } } } },
    { dir: '<', m: { method: 'turn/completed', params: { threadId: T, turn: { id: U, status: 'completed' } } } }]);
  await timeout(start(createCodexAdapter(e.deps('fake-rpc.ts', s)), request(e.cwd, { skillsDir: dir, prompt: '[User]: /deploy-check now' })).handle.done);
  const input = e.clientLog().find(m => m.method === 'turn/start').params.input;
  assert.deepEqual(input[1], { type: 'skill', name: 'deploy-check', path: path.join(dir, 'deploy-check', 'SKILL.md') });
  const e2 = env();
  const dir2 = library(e2, ['deploy-check']);
  const rpc = (m: object) => ({ jsonrpc: '2.0', ...m });
  const s2 = e2.scenario([{ dir: '>', m: rpc({ id: 1, method: 'initialize' }) }, { dir: '<', m: rpc({ id: 1, result: {} }) },
    { dir: '>', m: rpc({ id: 2, method: 'session/new' }) }, { dir: '<', m: rpc({ id: 2, result: { sessionId: 's' } }) },
    { dir: '>', m: rpc({ id: 9, method: 'session/prompt' }) }, { dir: '<', m: rpc({ id: 9, result: { stopReason: 'end_turn' } }) }]);
  await timeout(start(createAgyAdapter({ ...e2.deps('fake-rpc.ts', s2), keyring: null }), request(e2.cwd, { skillsDir: dir2, prompt: '[User]: /deploy-check now' })).handle.done);
  const prompt = e2.clientLog().find(m => m.method === 'session/prompt').params.prompt;
  assert.equal(prompt[0].text, '/deploy-check now');
  assert.equal(prompt[1].text, 'You are in a shared room.');
});
