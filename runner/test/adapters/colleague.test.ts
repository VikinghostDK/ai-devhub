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

// ---- team mode: assign ------------------------------------------------------------------------------------
const OTHERS = [
  { id: 'm2', name: 'Coder', role: 'coder', title: 'Coder', brief: 'Writes and changes the code.', writes: true, ai: 'ChatGPT (gpt-6-luna)' },
  { id: 'm3', name: 'Reviewer', role: 'reviewer', title: 'Reviewer', brief: 'Reads changes and says what is wrong.', writes: false, ai: 'Gemini (gemini-4-hydrogen)' },
  { id: 'm4', name: 'Coder 2', role: 'coder', title: 'Coder', brief: 'Writes and changes the code.', writes: true, ai: 'Claude (sonnet)' },
];
const teamReq = (lead: boolean) => ({ self: { id: lead ? 'm1' : 'm2', role: lead ? 'lead' : 'coder', provider: 'claude', model: 'opus', effort: null, name: lead ? 'Lead' : 'Coder' }, brief: lead ? 'Plans and hands out work.' : 'Writes and changes the code.', lead, others: lead ? OTHERS : [] });

function teamSetup(lead: boolean, sliceS = 0) {
  const s = setup([], sliceS);
  (s.req as any).team = teamReq(lead);
  return s;
}

test('team: a member\'s own turn has no assign tool; its brief goes into its standing instructions', async () => {
  const s = teamSetup(false);
  const c = await openColleagues(s.deps, s.req, s.core);
  assert.equal(c.server, null);
  const { standingInstructions } = await import('../../src/adapters/common.ts');
  assert.equal(standingInstructions({ ...(s.req as any), instructions: 'Room rules.' }), 'Room rules.\n\nYou are Coder in a team. Your role: Writes and changes the code.');
  assert.equal(standingInstructions({ ...(s.req as any), instructions: 'Room rules.', team: null }), 'Room rules.');
});

test('team: the lead\'s assign: who is on the team, a waited result, "Assigned Coder: ...", roles and names resolve', async () => {
  const s = teamSetup(true);
  const c = await openColleagues(s.deps, s.req, s.core);
  const m = mcp(c.server!);
  try {
    await m.ask('initialize', {});
    const tools = (await m.ask('tools/list')).result.tools;
    assert.deepEqual(tools.map((t: any) => t.name), ['assign', 'assign_plan'], 'no ask_colleague without colleagues');
    const d = tools[0].description;
    for (const want of [/Coder \(id "m2", role Coder, ChatGPT \(gpt-6-luna\); writes: changes files and runs commands\): Writes and changes the code\./, /Reviewer \(id "m3", role Reviewer, Gemini \(gemini-4-hydrogen\); only reads\)/,
      /really do the work, in the same folder/, /assign it with wait: true \(the default\), one writing member per call, never two writing members in the same batch/, /with wait: false is refused/, /Reading members may be assigned with wait: false, up to three at once/, /write the task in full/, /not your own thinking/, /wait: false/, /16 assignments per message, 30 minutes per assignment, 2 hours/]) assert.match(d, want);
    const pending = m.ask('tools/call', { name: 'assign', arguments: { member: 'Reviewer', task: 'Check the login form.' } });
    for (let i = 0; i < 200 && !s.events.find(e => e.type === 'assign'); i++) await new Promise(r => setTimeout(r, 20));
    const ev = s.events.find(e => e.type === 'assign') as any;
    assert.deepEqual({ to: ev.to, task: ev.task, wait: ev.wait }, { to: 'm3', task: 'Check the login form.', wait: true });
    assert.deepEqual(s.events.find(e => e.type === 'tool'), { type: 'tool', id: ev.id, kind: 'other', title: 'Assigned Reviewer: Check the login form.', status: 'running' });
    s.core.answer(ev.id, 'Two problems.\n\nFiles changed: none');
    assert.equal((await pending).result.content[0].text, 'Reviewer finished the task.\n\nTwo problems.\n\nFiles changed: none');
    // a role held by two members goes to the engine as the role; one held by one, as that member
    const p2 = m.ask('tools/call', { name: 'assign', arguments: { member: 'coder', task: 'Fix it.' } });
    for (let i = 0; i < 200 && s.events.filter(e => e.type === 'assign').length < 2; i++) await new Promise(r => setTimeout(r, 20));
    const ev2 = s.events.filter(e => e.type === 'assign')[1] as any;
    assert.equal(ev2.to, 'coder');
    s.core.answer(ev2.id, 'The member is signed out', true);
    assert.equal((await p2).result.content[0].text, 'Coder could not do the task: The member is signed out. Decide how to go on without it.');
    assert.match((await m.ask('tools/call', { name: 'assign', arguments: { member: 'Designer', task: 'x' } })).result.content[0].text, /no member called "Designer"/);
  } finally { m.p.kill(); c.close(); }
});

test('team: wait false returns a ticket at once; the result comes back by itself, or by calling again with the ticket', async () => {
  const s = teamSetup(true);
  const c = await openColleagues(s.deps, s.req, s.core);
  const m = mcp(c.server!);
  try {
    await m.ask('initialize', {});
    const r1 = (await m.ask('tools/call', { name: 'assign', arguments: { member: 'm2', task: 'Build the page.', wait: false } })).result.content[0].text;
    assert.match(r1, /^Coder is working on it \(ticket "assign-[^"]+"\)\. Its result comes back to you by itself/);
    const r2 = (await m.ask('tools/call', { name: 'assign', arguments: { member: 'm3', task: 'Review the plan.', wait: false } })).result.content[0].text;
    const [t1, t2] = [r1, r2].map(x => x.match(/ticket "([^"]+)"/)![1]);
    assert.deepEqual(s.events.filter(e => e.type === 'assign').map((e: any) => e.wait), [false, false], 'both run at once');
    // one is collected by calling again with its ticket; the other comes back by itself at the end
    const collect = m.ask('tools/call', { name: 'assign', arguments: { ticket: t2 } });
    s.core.answer(t2, 'Plan is fine.');
    assert.equal((await collect).result.content[0].text, 'Reviewer finished the task.\n\nPlan is fine.');
    const later = c.undelivered();
    s.core.answer(t1, 'Page built.\n\nFiles changed: index.html');
    assert.equal(await later, 'Coder finished the task.\n\nPage built.\n\nFiles changed: index.html');
    assert.equal(await c.undelivered(), null);
  } finally { m.p.kill(); c.close(); }
});

test('team: with slices, assign hands back a ticket and goes on waiting on the next call', async () => {
  const s = teamSetup(true, 1);
  const c = await openColleagues(s.deps, s.req, s.core, 1);
  const m = mcp(c.server!);
  try {
    await m.ask('initialize', {});
    const first = (await m.ask('tools/call', { name: 'assign', arguments: { member: 'm2', task: 'Long job.' } })).result.content[0].text;
    assert.match(first, /^Coder is still working \(1 min so far; an assignment can take up to 30 minutes\)\. Call assign again now with ticket "/);
    const ticket = first.match(/ticket "([^"]+)"/)![1];
    const again = m.ask('tools/call', { name: 'assign', arguments: { ticket } });
    await new Promise(r => setTimeout(r, 200));
    s.core.answer(ticket, 'Done.');
    assert.equal((await again).result.content[0].text, 'Coder finished the task.\n\nDone.');
    assert.equal(s.events.filter(e => e.type === 'assign').length, 1, 'assigned once');
  } finally { m.p.kill(); c.close(); }
});

test('team: assign_plan passes the whole plan on, names as ids, and gives the one answer; also over tickets', async () => {
  const s = teamSetup(true, 1);
  const c = await openColleagues(s.deps, s.req, s.core, 1);
  const m = mcp(c.server!);
  try {
    await m.ask('initialize', {});
    const tool = (await m.ask('tools/list')).result.tools[1];
    assert.deepEqual(Object.keys(tool.inputSchema.properties.tasks.items.properties), ['key', 'member', 'task', 'title', 'after', 'reviewer', 'task_id']);
    assert.match(tool.description, /up to three readers beside one writer[\s\S]*call assign_plan again with that ticket/);
    const plan = (args: object) => m.ask('tools/call', { name: 'assign_plan', arguments: args }).then((r: any) => r.result.content[0].text as string);
    assert.match(await plan({}), /^Give the plan in "tasks"/);
    const long = 'ø'.repeat(20_000);
    const first = await plan({ tasks: [
      { key: 'a', member: 'Coder 2', task: long, reviewer: 'reviewer' }, { key: 'b', member: 'coder', task: 'x', after: ['a'], title: 'Second' }, { key: 'c', task_id: 'task-1' },
      ...Array.from({ length: 13 }, (_, i) => ({ key: `k${i}`, member: 'painter', task: long })),
    ] });
    const ev = s.events.find(e => e.type === 'assign_plan') as any;
    assert.deepEqual(ev.tasks.slice(1, 3), [{ key: 'b', member: 'coder', task: 'x', after: ['a'], title: 'Second' }, { key: 'c', task_id: 'task-1' }]);
    assert.deepEqual([ev.tasks[0].member, ev.tasks[0].reviewer, ev.tasks[0].task.length, ev.tasks[3].member, ev.tasks.length], ['m4', 'm3', 20_000, 'painter', 16], 'the engine says what is wrong with it');
    assert.match((s.events.find(e => e.type === 'tool') as any).title, /^Assigned a plan of 16 tasks: ø+/);
    assert.match(first, /^The plan is still being worked on \(1 min so far; it can take up to 2 hours\)\. Call assign_plan again now with ticket "plan-/);
    const ticket = first.match(/ticket "([^"]+)"/)![1];
    const again = plan({ ticket });
    s.core.answer(ev.id, 'The plan has ended.');
    assert.equal(await again, 'The plan has ended.');
    assert.equal(s.events.filter(e => e.type === 'assign_plan').length, 1, 'started once');
    assert.equal(await c.undelivered(), null);
    // refused: the engine's sentence as it is; and a plan the lead stopped waiting for comes back by itself
    const p2 = plan({ tasks: [{ key: 'a', member: 'coder', task: 'x' }] });
    for (let i = 0; i < 200 && s.events.filter(e => e.type === 'assign_plan').length < 2; i++) await new Promise(r => setTimeout(r, 5));
    s.core.answer((s.events.filter(e => e.type === 'assign_plan')[1] as any).id, 'The plan was not started: no.', true);
    assert.equal(await p2, 'The plan was not started: no.');
    await plan({ tasks: [{ key: 'a', member: 'coder', task: 'x' }] });
    const later = c.undelivered();
    s.core.answer((s.events.filter(e => e.type === 'assign_plan')[2] as any).id, 'Later.');
    assert.equal(await later, 'Later.');
  } finally { m.p.kill(); c.close(); }
});

test('team: assign with a title, a reviewer, and task_id without member and task', async () => {
  const s = teamSetup(true);
  const c = await openColleagues(s.deps, s.req, s.core);
  const m = mcp(c.server!);
  try {
    await m.ask('initialize', {});
    const evs = () => s.events.filter(e => e.type === 'assign') as any[];
    const one = async (args: object, n: number) => {
      const p = m.ask('tools/call', { name: 'assign', arguments: args });
      for (let i = 0; i < 200 && evs().length < n; i++) await new Promise(r => setTimeout(r, 5));
      s.core.answer(evs()[n - 1].id, 'ok');
      return (await p).result.content[0].text;
    };
    await one({ member: 'm2', task: 'Build it.', title: 'Page', reviewer: 'Reviewer' }, 1);
    const { id: _a, ...e1 } = evs()[0];
    assert.deepEqual(e1, { type: 'assign', to: 'm2', task: 'Build it.', wait: true, title: 'Page', reviewer: 'm3' });
    assert.equal(await one({ task_id: 'task-9' }, 2), 'The member finished the task.\n\nok');
    const { id: _b, ...e2 } = evs()[1];
    assert.deepEqual(e2, { type: 'assign', to: '', task: '', wait: true, taskId: 'task-9' });
    assert.match((await m.ask('tools/call', { name: 'assign', arguments: { member: 'm2' } })).result.content[0].text, /^Write the task/);
  } finally { m.p.kill(); c.close(); }
});

test('team: the lead\'s assign call needs no approval (the member\'s own work asks as usual)', async () => {
  const { ASSIGN_TOOL, PLAN_TOOL } = await import('../../src/adapters/claude.ts');
  assert.equal(claudePolicy({ toolName: PLAN_TOOL, input: { tasks: [{ key: 'a', member: 'm2', task: 'x' }] }, toolUseId: null }, os.tmpdir(), true), 'allow');
  assert.equal(claudePolicy({ toolName: ASSIGN_TOOL, input: { member: 'm2', task: 'x' }, toolUseId: null }, os.tmpdir(), true), 'allow');
});
