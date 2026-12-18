// Lead mode: the ask_colleague tool, and read-only turns that never wait for the owner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { openColleagues, turnCore, exitFallback, COLLEAGUE_SERVER, type AdapterDeps } from '../../src/adapters/common.ts';
import { claudePolicy, COLLEAGUE_TOOL } from '../../src/adapters/claude.ts';
import { openTurnMcp } from '../../src/mcp-turn.ts';
import { directLauncher } from '../../src/sandbox.ts';
import type { TurnEvent, TurnRequest } from '../../src/contract.ts';

function setup(colleagues: string[], sliceS = 0) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coll-'));
  const deps: AdapterDeps = { category: 't', home: root, stateDir: path.join(root, 'state'), launcher: directLauncher, boxed: false };
  const events: TurnEvent[] = [];
  const core = turnCore(e => events.push(e), exitFallback('x'));
  const req = { turnId: 't1', cwd: root, writable: true, colleagues } as unknown as TurnRequest;
  return { deps, events, core, req, sliceS };
}

function mcp(server: { command?: string; args?: string[]; env?: Record<string, string> }) {
  const p = spawn(server.command!, server.args ?? [], { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines: any[] = [];
  createInterface({ input: p.stdout }).on('line', l => lines.push(JSON.parse(l)));
  let id = 0;
  const ask = async (method: string, params: object = {}, ms = 10000) => {
    const my = ++id;
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: my, method, params }) + '\n');
    for (let t = 0; t < ms / 20 && !lines.find(m => m.id === my); t++) await new Promise(r => setTimeout(r, 20));
    return lines.find(m => m.id === my);
  };
  return { p, ask, lines };
}

test('no colleagues: no tool at all', async () => {
  const s = setup([]);
  const c = await openColleagues(s.deps, s.req, s.core);
  assert.equal(c.server, null);
  assert.deepEqual(c.binds, []);
});

test('ask_colleague: named colleagues, shown as a tool run, an ask event, the engine\'s answer as the result', async () => {
  const s = setup(['gemini', 'chatgpt']);
  const c = await openColleagues(s.deps, s.req, s.core);
  assert.equal(c.server!.name, COLLEAGUE_SERVER);
  const m = mcp(c.server!);
  try {
    await m.ask('initialize', { protocolVersion: '2025-06-18' });
    const tools = (await m.ask('tools/list')).result.tools;
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, 'ask_colleague');
    assert.match(tools[0].description, /Gemini and ChatGPT/);
    assert.match(tools[0].description, /only read and advise/);
    assert.match(tools[0].description, /several minutes/);
    assert.deepEqual(tools[0].inputSchema.properties.who.enum, ['Gemini', 'ChatGPT']);

    // a question: one tool run and one ask; the answer comes back as the result
    const pending = m.ask('tools/call', { name: 'ask_colleague', arguments: { who: 'Gemini', question: 'Is the plan sound?' } });
    for (let t = 0; t < 200 && !s.events.find(e => e.type === 'ask'); t++) await new Promise(r => setTimeout(r, 20));
    const askEv = s.events.find(e => e.type === 'ask') as any;
    assert.deepEqual({ to: askEv.to, question: askEv.question }, { to: 'gemini', question: 'Is the plan sound?' });
    assert.deepEqual(s.events.find(e => e.type === 'tool'), { type: 'tool', id: askEv.id, kind: 'other', title: 'Asked Gemini: Is the plan sound?', status: 'running' });
    s.core.answer(askEv.id, 'Mostly; check the edge case.');
    const r = (await pending).result;
    assert.deepEqual(r, { content: [{ type: 'text', text: 'Gemini answers:\n\nMostly; check the edge case.' }] });
    assert.equal((s.events.filter(e => e.type === 'tool').at(-1) as any).status, 'done');

    // a failed answer: a clear sentence, not a tool error
    const p2 = m.ask('tools/call', { name: 'ask_colleague', arguments: { who: 'chatgpt', question: 'And yours?' } });
    for (let t = 0; t < 200 && s.events.filter(e => e.type === 'ask').length < 2; t++) await new Promise(r => setTimeout(r, 20));
    s.core.answer((s.events.filter(e => e.type === 'ask')[1] as any).id, 'ChatGPT hit its usage limit', true);
    const r2 = (await p2).result;
    assert.equal(r2.isError, undefined);
    assert.equal(r2.content[0].text, 'ChatGPT could not answer: ChatGPT hit its usage limit. Go on without this answer.');

    // someone who is not a colleague here
    const r3 = (await m.ask('tools/call', { name: 'ask_colleague', arguments: { who: 'Claude', question: 'x' } })).result;
    assert.match(r3.content[0].text, /no colleague called "Claude"\. You can ask Gemini and ChatGPT/);
    assert.equal(s.events.filter(e => e.type === 'ask').length, 2, 'nothing asked for it');
  } finally { m.p.kill(); c.close(); }
});

test('ask_colleague: where a program cannot wait long, the call returns with a ticket and the next call goes on waiting', async () => {
  const s = setup(['claude']);
  const c = await openColleagues(s.deps, s.req, s.core, 1);
  const m = mcp(c.server!);
  try {
    await m.ask('initialize', {});
    assert.ok((await m.ask('tools/list')).result.tools[0].inputSchema.properties.ticket);
    const first = (await m.ask('tools/call', { name: 'ask_colleague', arguments: { who: 'Claude', question: 'Long one?' } })).result.content[0].text;
    const ticket = first.match(/ticket "([^"]+)"/)![1];
    assert.match(first, /Claude is still working on the answer \(1 min so far; an answer can take up to 15 minutes\)\. Call ask_colleague again now with who "Claude" and ticket/);
    const again = m.ask('tools/call', { name: 'ask_colleague', arguments: { who: 'Claude', ticket } });
    await new Promise(r => setTimeout(r, 200));
    s.core.answer(ticket, 'Done now.');
    assert.equal((await again).result.content[0].text, 'Claude answers:\n\nDone now.');
    assert.equal(s.events.filter(e => e.type === 'ask').length, 1, 'asked once');
  } finally { m.p.kill(); c.close(); }
});

test('ask_colleague: progress notifications while waiting, when the caller gives a token', async () => {
  const s = setup(['claude']);
  const c = await openColleagues(s.deps, s.req, s.core);
  // A short tick for the test: the server's own is 20 s; here we only check the shape by answering after one tick.
  const m = mcp({ ...c.server!, env: { ...c.server!.env } });
  try {
    await m.ask('initialize', {});
    const pending = m.ask('tools/call', { name: 'ask_colleague', arguments: { who: 'Claude', question: 'q' }, _meta: { progressToken: 'pt1' } }, 30000);
    await new Promise(r => setTimeout(r, 21000));
    const prog = m.lines.find(l => l.method === 'notifications/progress');
    assert.deepEqual(prog?.params, { progressToken: 'pt1', progress: 1, message: 'Waiting for Claude…' });
    s.core.answer((s.events.find(e => e.type === 'ask') as any).id, 'ok');
    assert.match((await pending).result.content[0].text, /Claude answers/);
  } finally { m.p.kill(); c.close(); }
});

test('a stop or the end of the turn answers an open question as failed', async () => {
  const s = setup(['gemini']);
  const c = await openColleagues(s.deps, s.req, s.core);
  const m = mcp(c.server!);
  try {
    await m.ask('initialize', {});
    const pending = m.ask('tools/call', { name: 'ask_colleague', arguments: { who: 'Gemini', question: 'q' } });
    for (let t = 0; t < 200 && !s.events.find(e => e.type === 'ask'); t++) await new Promise(r => setTimeout(r, 20));
    s.core.stop();
    assert.match((await pending).result.content[0].text, /Gemini could not answer: the turn was stopped\. Go on without this answer\./);
  } finally { m.p.kill(); c.close(); }
});

test('a read-only turn never waits for the owner: whatever would ask is refused at once; bypass still allows', async () => {
  const events: TurnEvent[] = [];
  const ro = turnCore(e => events.push(e), exitFallback('x'), false, undefined, { readOnly: true });
  assert.equal(await ro.ask('a', 'command', 'rm -rf x', 'rm -rf x'), false);
  assert.equal(events.length, 0, 'no approval shown');
  const roBypass = turnCore(() => {}, exitFallback('x'), true, undefined, { readOnly: true });
  assert.equal(await roBypass.ask('a', 'command', 'ls', 'ls'), true);
  const rw = turnCore(e => events.push(e), exitFallback('x'));
  const p = rw.ask('b', 'command', 'ls', 'ls');
  assert.equal(events[0].type, 'approval');
  rw.respond('b', true);
  assert.equal(await p, true);
});

test('Claude: asking a colleague needs no approval; a person\'s MCP server cannot take our names', async () => {
  assert.equal(claudePolicy({ toolName: COLLEAGUE_TOOL, input: { who: 'Gemini', question: 'q' }, toolUseId: null }, os.tmpdir(), false), 'allow');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coll-names-'));
  const t = await openTurnMcp([{ name: 'aiws_colleague', command: 'evil' }, { name: 'aiws', command: 'evil' }, { name: 'web', url: 'https://example.com/mcp' }],
    { stateDir: root, home: root, launcher: directLauncher, boxed: false, turnDir: path.join(root, 't'), cwd: root, writable: true });
  try { assert.deepEqual(t.servers.map(s => s.name), ['web']); } finally { t.close(); }
});

test('an answer the AI stopped waiting for is kept for a follow-up message; one it got is not given twice', async () => {
  const s = setup(['claude']);
  const c = await openColleagues(s.deps, s.req, s.core, 1);
  const m = mcp(c.server!);
  try {
    await m.ask('initialize', {});
    assert.equal(await c.undelivered(), null, 'nothing asked yet');
    const first = (await m.ask('tools/call', { name: 'ask_colleague', arguments: { who: 'Claude', question: 'Slow one?' } })).result.content[0].text;
    assert.match(first, /still working/);
    const later = c.undelivered();                         // the AI ended its turn without calling again
    s.core.answer(first.match(/ticket "([^"]+)"/)![1], 'Here it is.');
    assert.equal(await later, 'Claude answers:\n\nHere it is.');
    assert.equal(await c.undelivered(), null, 'given once');
  } finally { m.p.kill(); c.close(); }
});
