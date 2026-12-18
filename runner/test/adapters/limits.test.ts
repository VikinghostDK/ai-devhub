// The light limits() of each adapter: the plan's windows only, nothing else asked, no session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createClaudeAdapter } from '../../src/adapters/claude.ts';
import { createCodexAdapter } from '../../src/adapters/codex.ts';
import { createAgyAdapter } from '../../src/adapters/agy.ts';
import { env, timeout } from './harness.ts';

// A stand-in program that logs every start (its arguments and every line it gets) and answers as told.
function fake(root: string, name: string, body: string): { cmd: string[]; log: () => any[] } {
  const log = path.join(root, `${name}.log`);
  const f = path.join(root, `${name}.cjs`);
  fs.writeFileSync(f, `const fs = require('fs'), log = (o) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(o) + '\\n');
log({ argv: process.argv.slice(2) });
${body}`);
  return { cmd: [process.execPath, f], log: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [] };
}

test('Claude: limits() is /usage alone, without a session; status() is not run', async () => {
  const e = env();
  const f = fake(e.root, 'claude', `
    require('readline').createInterface({ input: process.stdin }).on('line', l => { const m = JSON.parse(l); log({ in: m });
      if (m.type === 'user') process.stdout.write(JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Current session: 12% used · resets Dec 17, 6pm (UTC)' }] } }) + '\\n' + JSON.stringify({ type: 'result', subtype: 'success', num_turns: 0, local_command: 'usage' }) + '\\n'); });`);
  const l = await timeout(createClaudeAdapter({ ...e.deps('x', 'x'), command: f.cmd }).limits!());
  assert.equal(l.length, 1); assert.equal(l[0].label, 'Session'); assert.equal(l[0].usedPercent, 12);
  const starts = f.log().filter(x => x.argv);
  assert.equal(starts.length, 1, 'one program start');
  assert.ok(starts[0].argv.includes('--no-session-persistence') && !starts[0].argv.includes('auth'));
  assert.deepEqual(f.log().filter(x => x.in).map(x => x.in.type === 'user' ? x.in.message.content : x.in.type), ['/usage'], 'nothing but /usage');
});

test('Claude: limits() throws when /usage does not answer, so the engine keeps its numbers', async () => {
  const e = env();
  const f = fake(e.root, 'claude-dead', `process.exit(1);`);
  await assert.rejects(timeout(createClaudeAdapter({ ...e.deps('x', 'x'), command: f.cmd }).limits!()));
});

test('Codex: limits() is account/rateLimits/read alone: no account, no models, no thread', async () => {
  const e = env();
  const s = e.scenario([
    { dir: '>', m: { id: 1, method: 'initialize' } }, { dir: '<', m: { id: 1, result: {} } }, { dir: '>', m: { method: 'initialized' } },
    { dir: '>', m: { id: 2, method: 'account/rateLimits/read' } }, { dir: '<', m: { id: 2, result: { rateLimits: { primary: { usedPercent: 31, windowDurationMins: 300, resetsAt: 7 }, secondary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: 9 } } } } }]);
  const l = await timeout(createCodexAdapter(e.deps('fake-rpc.ts', s)).limits!());
  assert.deepEqual(l, [{ label: '5 hours', usedPercent: 31, resetsAt: 7 }, { label: 'Weekly', usedPercent: 4, resetsAt: 9 }]);
  assert.deepEqual(e.clientLog().filter(m => m.method).map(m => m.method), ['initialize', 'initialized', 'account/rateLimits/read']);
});

test('Codex: limits() throws on an error answer', async () => {
  const e = env();
  const s = e.scenario([
    { dir: '>', m: { id: 1, method: 'initialize' } }, { dir: '<', m: { id: 1, result: {} } }, { dir: '>', m: { method: 'initialized' } },
    { dir: '>', m: { id: 2, method: 'account/rateLimits/read' } }, { dir: '<', m: { id: 2, error: { code: -32000, message: 'not signed in' } } }]);
  await assert.rejects(timeout(createCodexAdapter(e.deps('fake-rpc.ts', s)).limits!()), /not signed in/);
});

test('agy: limits() is `agy usage --json` alone: no acp, no session', async () => {
  const e = env();
  const out = { command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.75, reset_time: '2026-12-18T16:00:00Z' }] }] } } };
  const f = fake(e.root, 'agy', `process.stdout.write(${JSON.stringify(JSON.stringify(out))} + '\\n');`);
  const l = await timeout(createAgyAdapter({ ...e.deps('x', 'x'), command: f.cmd, keyring: null }).limits!());
  assert.deepEqual(l, [{ label: 'Gemini Models: 5 hours', usedPercent: 25, resetsAt: Date.parse('2026-12-18T16:00:00Z') / 1000 }]);
  assert.deepEqual(f.log().map(x => x.argv), [['usage', '--json']]);
});

test('agy: limits() gives [] on output it cannot read', async () => {
  const e = env();
  const f = fake(e.root, 'agy-bad', `process.stdout.write('Error: not signed in\\n'); process.exit(1);`);
  assert.deepEqual(await timeout(createAgyAdapter({ ...e.deps('x', 'x'), command: f.cmd, keyring: null }).limits!()), []);
});

test('the runner\'s adapters (createAdapters) offer limits() for all three', async () => {
  const { createAdapters } = await import('../../src/adapters/index.ts');
  const e = env();
  const prev = process.env.AIWS_SANDBOX; process.env.AIWS_SANDBOX = 'off';
  try {
    const list = createAdapters({ category: 't', home: e.home, dataDir: path.join(e.root, 'data'), stateDir: e.stateDir, runDir: path.join(e.root, 'run') } as any);
    assert.deepEqual(list.map(a => [a.id, typeof a.limits]), [['claude', 'function'], ['chatgpt', 'function'], ['gemini', 'function']]);
  } finally { if (prev === undefined) delete process.env.AIWS_SANDBOX; else process.env.AIWS_SANDBOX = prev; }
});
