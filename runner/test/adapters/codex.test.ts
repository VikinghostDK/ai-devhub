import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createCodexAdapter, codexLimits } from '../../src/adapters/codex.ts';
import { env, probe, request, start, timeout, fixture, PNG } from './harness.ts';
import fs from 'node:fs';
import os from 'node:os';

const T = 'thread-1', U = 'turn-1';
const n = (method: string, params: unknown) => ({ dir: '<', m: { method, params } });
const note = (method: string, params: Record<string, unknown>) => n(method, { threadId: T, turnId: U, ...params });
const head = (resume = false) => [
  { dir: '>', m: { id: 1, method: 'initialize' } }, { dir: '<', m: { id: 1, result: { codexHome: '/x' } } },
  { dir: '>', m: { method: 'initialized' } },
  { dir: '>', m: { id: 2, method: resume ? 'thread/resume' : 'thread/start' } }, { dir: '<', m: { id: 2, result: { thread: { id: T } } } },
  { dir: '>', m: { id: 3, method: 'turn/start' } }, { dir: '<', m: { id: 3, result: { turn: { id: U, status: 'inProgress' } } } },
  n('turn/started', { threadId: T, turn: { id: U } }),
];
const delta = (text: string, itemId = 'm1') => note('item/agentMessage/delta', { itemId, delta: text });
const completed = (status = 'completed', error: unknown = null) => n('turn/completed', { threadId: T, turn: { id: U, status, error, items: [] } });
const cmdItem = (id: string, command: string) => ({ type: 'commandExecution', id, command, cwd: '/c', status: 'inProgress', commandActions: [{ type: 'unknown', command }], aggregatedOutput: null, exitCode: null });

test('replays the recorded probe: text, tool, approval, limits, usage', async () => {
  const e = env();
  const a = createCodexAdapter(e.deps('fake-rpc.ts', e.scenario(probe('codex.ndjson'))));
  const r = start(a, request(e.cwd), (ev, h) => { if (ev.type === 'approval') h.respond(ev.id, true); });
  const end = await timeout(r.handle.done);
  assert.deepEqual(end, { status: 'completed' });
  assert.deepEqual(r.events[0], { type: 'session', nativeSessionId: '01a283f2-c84b-76d1-8724-d11dd4addfa9' });
  assert.equal(r.text(), 'I’ll run the command and read `v.txt` to verify its contents.\n\n`v.txt` contains `v24.22.3`.');
  const ap = r.approvals();
  assert.equal(ap.length, 1);
  assert.equal(ap[0].kind, 'command');
  assert.equal(ap[0].title, 'node --version > v.txt');
  assert.equal(ap[0].detail, '"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command \'node --version > v.txt\'', 'the command codex runs, word for word');
  assert.deepEqual(e.clientLog().find(m => m.id === 0 && !m.method), { id: 0, result: { decision: 'accept' } });
  const read = r.tools('exec-020aac1d-b3b9-46a6-af96-6cdd9f82bd36');
  assert.equal(read[0].kind, 'read');
  assert.equal(read.at(-1)!.status, 'done');
  assert.equal(read.at(-1)!.output, 'v24.22.3\r\n');
  const lim = r.events.filter(x => x.type === 'limits').at(-1) as any;
  assert.deepEqual(lim.limits, [{ label: '5 hours', usedPercent: 20, resetsAt: 1797523647 }, { label: 'Weekly', usedPercent: 7, resetsAt: 1797855566 }]);
  const usage = r.events.find(x => x.type === 'usage') as any;
  assert.equal(usage.contextSize, 475000);
  assert.ok(usage.inputTokens > 0 && usage.outputTokens > 0);
  // What we sent: untrusted approvals, codex's own sandbox inside ours, the room's instructions
  const sent = e.clientLog();
  const ts = sent.find(m => m.method === 'thread/start');
  assert.equal(ts.params.approvalPolicy, 'untrusted');
  assert.equal(ts.params.sandbox, 'workspace-write');
  assert.equal(ts.params.developerInstructions, 'You are in a shared room.');
  const tu = sent.find(m => m.method === 'turn/start');
  assert.deepEqual(tu.params.sandboxPolicy, { type: 'workspaceWrite', writableRoots: [e.cwd], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false });
  assert.equal(tu.params.input[0].text, 'hello');
});

test('a refused approval is declined and the turn goes on', async () => {
  const e = env();
  const a = createCodexAdapter(e.deps('fake-rpc.ts', e.scenario(probe('codex.ndjson'))));
  const r = start(a, request(e.cwd), (ev, h) => { if (ev.type === 'approval') h.respond(ev.id, false); });
  assert.equal((await timeout(r.handle.done)).status, 'completed');
  assert.deepEqual(e.clientLog().find(m => m.id === 0 && !m.method), { id: 0, result: { decision: 'decline' } });
});

test('the live recording: file change inside the folder needs no question, resume, interrupt', async () => {
  const e = env();
  // Turn 1 of the live recording, with the laptop's folder replaced by ours.
  const rec = e.scenario(fixture('codex-live.ndjson'), [['C:\\Users\\dev\\AppData\\Local\\Temp\\cdxp-Z8dtbU\\a.txt', path.join(e.cwd, 'a.txt')], ['C:\\Users\\dev\\AppData\\Local\\Temp\\cdxp-Z8dtbU', e.cwd]]);
  const a = createCodexAdapter(e.deps('fake-rpc.ts', rec));
  const r = start(a, request(e.cwd, { model: 'gpt-6-luna', effort: 'low' }), (ev, h) => { if (ev.type === 'approval') h.respond(ev.id, true); });
  assert.equal((await timeout(r.handle.done)).status, 'completed');
  const ap = r.approvals();
  assert.equal(ap.length, 1, 'only the command asks');
  assert.equal(ap[0].title, 'node -e "console.log(42)"');
  const sent = e.clientLog();
  assert.deepEqual(sent.find(m => m.id === 0 && !m.method)?.result, { decision: 'accept' }, 'file change accepted without asking');
  const edit = r.tools('exec-8f6a847e-9595-45b2-a9f2-0dc52a2b8d4a');
  assert.equal(edit[0].kind, 'edit');
  assert.equal(edit.at(-1)!.status, 'done');
  assert.equal(sent.find(m => m.method === 'turn/start').params.effort, 'low');
});

test('a file change in a read-only turn is declined without asking', async () => {
  const e = env();
  const s = e.scenario([...head(),
    note('item/started', { item: { type: 'fileChange', id: 'f1', changes: [{ path: path.join(e.cwd, 'a.txt'), kind: { type: 'add' }, diff: 'hi' }], status: 'inProgress' } }),
    { dir: '<', m: { method: 'item/fileChange/requestApproval', id: 0, params: { threadId: T, turnId: U, itemId: 'f1' } } },
    { dir: '>', m: { id: 0 } },
    note('item/completed', { item: { type: 'fileChange', id: 'f1', changes: [], status: 'declined' } }),
    completed()]);
  const a = createCodexAdapter(e.deps('fake-rpc.ts', s));
  const r = start(a, request(e.cwd, { writable: false }));
  assert.equal((await timeout(r.handle.done)).status, 'completed');
  assert.equal(r.approvals().length, 0);
  assert.deepEqual(e.clientLog().find(m => m.id === 0 && !m.method)?.result, { decision: 'decline' });
  assert.equal(r.tools('f1').at(-1)!.status, 'refused');
  const sent = e.clientLog();
  assert.equal(sent.find(m => m.method === 'thread/start').params.sandbox, 'read-only');
  assert.deepEqual(sent.find(m => m.method === 'turn/start').params.sandboxPolicy, { type: 'readOnly', networkAccess: true });
});

test('a file change outside the folder asks', async () => {
  const e = env();
  const s = e.scenario([...head(),
    note('item/started', { item: { type: 'fileChange', id: 'f1', changes: [{ path: '/etc/passwd', kind: { type: 'update' }, diff: 'x' }], status: 'inProgress' } }),
    { dir: '<', m: { method: 'item/fileChange/requestApproval', id: 0, params: { threadId: T, turnId: U, itemId: 'f1' } } },
    { dir: '>', m: { id: 0 } }, completed()]);
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', s)), request(e.cwd), (ev, h) => { if (ev.type === 'approval') h.respond(ev.id, false); });
  await timeout(r.handle.done);
  assert.equal(r.approvals()[0].title, '/etc/passwd');
  assert.deepEqual(e.clientLog().find(m => m.id === 0 && !m.method)?.result, { decision: 'decline' });
});

test('stop during an approval cancels it, interrupts, ends stopped', async () => {
  const e = env();
  const s = e.scenario([...head(),
    note('item/started', { item: cmdItem('c1', 'rm -rf /') }),
    { dir: '<', m: { method: 'item/commandExecution/requestApproval', id: 0, params: { threadId: T, turnId: U, itemId: 'c1', command: 'rm -rf /' } } },
    { dir: '>', m: { id: 0 } },
    { dir: '>', m: { method: 'turn/interrupt', id: 4 } }, { dir: '<', m: { id: 4, result: {} } },
    completed('interrupted')]);
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', s)), request(e.cwd), (ev, h) => { if (ev.type === 'approval') h.stop(); });
  assert.deepEqual(await timeout(r.handle.done), { status: 'stopped' });
  const sent = e.clientLog();
  assert.deepEqual(sent.find(m => m.id === 0 && !m.method)?.result, { decision: 'cancel' });
  assert.deepEqual(sent.find(m => m.method === 'turn/interrupt').params, { threadId: T, turnId: U });
});

test('stop mid-answer ends stopped even if codex never answers', async () => {
  const e = env();
  const s = e.scenario([...head(), delta('one '), { dir: 'hang' }]);
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', s)), request(e.cwd), (ev, h) => { if (ev.type === 'text') h.stop(); });
  assert.deepEqual(await timeout(r.handle.done), { status: 'stopped' });
});

test('the CLI crashing mid-answer fails the turn with its exit code', async () => {
  const e = env();
  const s = e.scenario([...head(), delta('half an ans'), { dir: 'err', text: 'panic: boom\n' }, { dir: 'exit', code: 101 }]);
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', s)), request(e.cwd));
  const end = await timeout(r.handle.done);
  assert.equal(end.status, 'failed');
  assert.match((end as any).message, /exit code 101.*panic: boom/);
  assert.equal(r.text(), 'half an ans');
});

test('half a JSON line, garbage and unknown messages are ignored', async () => {
  const e = env();
  const s = e.scenario([...head(),
    { dir: 'raw', l: 'this is not json' },
    { dir: 'raw', l: '{"method":"item/agentMessage/delta","params":' },
    n('brand/new/notification', { threadId: T, whatever: 1 }),
    { dir: '<', m: { method: 'brand/new/request', id: 77, params: {} } },
    { dir: '>', m: { id: 77 } },
    delta('still here'),
    { dir: 'rawpart', l: '{"method":"turn/completed","par' }, { dir: 'exit', code: 0 }]);
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', s)), request(e.cwd));
  const end = await timeout(r.handle.done);
  assert.equal(r.text(), 'still here');
  assert.equal(end.status, 'failed', 'a half line is not a completed turn');
  assert.equal(e.clientLog().find(m => m.id === 77)?.error?.code, -32601);
});

test('a very long tool output is stored capped at 64 KB', async () => {
  const e = env();
  const big = 'x'.repeat(50 * 1024);
  const s = e.scenario([...head(), note('item/started', { item: cmdItem('c1', 'cat big') }),
    ...Array.from({ length: 4 }, () => note('item/commandExecution/outputDelta', { itemId: 'c1', delta: big })),
    note('item/completed', { item: { ...cmdItem('c1', 'cat big'), status: 'completed', exitCode: 0 } }), completed()]);
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', s)), request(e.cwd));
  await timeout(r.handle.done);
  const out = r.tools('c1').at(-1)!.output!;
  assert.ok(Buffer.byteLength(out) < 64 * 1024 + 100, `kept ${Buffer.byteLength(out)}`);
  assert.match(out, /more bytes not kept\]$/);
});

test('401 from the model service is signed_out at once', async () => {
  const e = env();
  const err = { message: 'Reconnecting... 2/5', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } }, additionalDetails: 'unexpected status 401 Unauthorized' };
  const s = e.scenario([...head(), note('error', { error: err, willRetry: true }), { dir: 'hang' }]);
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', s)), request(e.cwd));
  assert.equal((await timeout(r.handle.done)).status, 'signed_out');
});

test('usage limit ends as limit with the reset of the full window', async () => {
  const e = env();
  const s = e.scenario([...head(),
    n('account/rateLimits/updated', { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1797523647 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1797855566 } } }),
    completed('failed', { message: 'You have hit your usage limit', codexErrorInfo: 'usageLimitExceeded' })]);
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', s)), request(e.cwd));
  assert.deepEqual(await timeout(r.handle.done), { status: 'limit', message: 'You have hit your usage limit', resetsAt: 1797523647 });
});

test('a lost thread is session_lost', async () => {
  const e = env();
  const s = e.scenario([
    { dir: '>', m: { id: 1, method: 'initialize' } }, { dir: '<', m: { id: 1, result: {} } }, { dir: '>', m: { method: 'initialized' } },
    { dir: '>', m: { id: 2, method: 'thread/resume' } }, { dir: '<', m: { id: 2, error: { code: -32600, message: 'no rollout found for thread id 01a2' } } }]);
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', s)), request(e.cwd, { nativeSessionId: '01a2' }));
  assert.equal((await timeout(r.handle.done)).status, 'session_lost');
  assert.equal(e.clientLog().find(m => m.method === 'thread/resume').params.threadId, '01a2');
});

test('other failures are failed with codex\'s message', async () => {
  const e = env();
  const s = e.scenario([...head(), completed('failed', { message: 'model not found', codexErrorInfo: 'modelNotFound' })]);
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', s)), request(e.cwd));
  assert.deepEqual(await timeout(r.handle.done), { status: 'failed', message: 'model not found' });
});

test('image: savedPath of an image item is copied to the turn\'s folder and emitted once; links to it leave the text', async () => {
  const e = env();
  const saved = path.join(e.home, '.codex', 'generated_images', 'thread-1', 'ig_1.png');
  fs.mkdirSync(path.dirname(saved), { recursive: true }); fs.writeFileSync(saved, PNG);
  const s = e.scenario([...head(),
    delta(`Here: [cat](file://${saved.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:')}) done`),
    note('item/completed', { item: { type: 'imageGeneration', id: 'ig1', status: 'completed', revisedPrompt: 'a cat', failure: null, savedPath: saved } }),
    completed()]);
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', s)), request(e.cwd));
  await timeout(r.handle.done);
  const imgs = r.events.filter(x => x.type === 'image') as any[];
  assert.equal(imgs.length, 1, 'once, though it is both the item and in generated_images');
  assert.equal(imgs[0].path, path.join(e.stateDir, 'turns', 't1', 'images', 'ig_1.png'));
  assert.ok(fs.readFileSync(imgs[0].path).equals(PNG));
  assert.equal(r.text(), 'Here: cat done');
});

test('status: signed in, models from model/list, limits', async () => {
  const e = env();
  const s = e.scenario([
    { dir: '>', m: { id: 1, method: 'initialize' } }, { dir: '<', m: { id: 1, result: {} } }, { dir: '>', m: { method: 'initialized' } },
    { dir: '>', m: { id: 2, method: 'account/read' } }, { dir: '<', m: { id: 2, result: { account: { type: 'chatgpt', email: null, planType: 'plus' }, requiresOpenaiAuth: true } } },
    { dir: '>', m: { id: 3, method: 'model/list' } }, { dir: '<', m: { id: 3, result: { data: [
      { id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', hidden: false, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }], defaultReasoningEffort: 'high' },
      { id: 'secret', displayName: 'Hidden', hidden: true, isDefault: false, supportedReasoningEfforts: [], defaultReasoningEffort: 'low' },
      { id: 'gpt-6-luna', displayName: 'GPT-6-Luna', hidden: false, isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: 'low' }], defaultReasoningEffort: 'low' }], nextCursor: null } } },
    { dir: '>', m: { id: 4, method: 'account/rateLimits/read' } }, { dir: '<', m: { id: 4, result: { rateLimits: { primary: { usedPercent: 28, windowDurationMins: 300, resetsAt: 5 }, secondary: null } } } }]);
  const st = await timeout(createCodexAdapter(e.deps('fake-rpc.ts', s)).status());
  assert.equal(st.signedIn, true);
  assert.equal(st.detail, 'ChatGPT plus');
  assert.deepEqual(st.models.map(m => m.id), ['auto', 'gpt-6.3-astra', 'gpt-6-luna']);
  assert.deepEqual(st.models[0], { id: 'auto', label: 'Recommended', efforts: ['low', 'high'], defaultEffort: 'high', resolves: 'GPT-6.3-Astra', isNew: false });
  assert.deepEqual(st.models[1], { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['low', 'high'], defaultEffort: 'high', resolves: null, isNew: false });
  assert.equal(st.defaultModel, 'auto');
  assert.deepEqual(st.limits, [{ label: '5 hours', usedPercent: 28, resetsAt: 5 }]);
});

test('status: signed out keeps the models, never throws', async () => {
  const e = env();
  const s = e.scenario([
    { dir: '>', m: { id: 1, method: 'initialize' } }, { dir: '<', m: { id: 1, result: {} } }, { dir: '>', m: { method: 'initialized' } },
    { dir: '>', m: { id: 2, method: 'account/read' } }, { dir: '<', m: { id: 2, result: { account: null, requiresOpenaiAuth: true } } },
    { dir: '>', m: { id: 3, method: 'model/list' } }, { dir: '<', m: { id: 3, result: { data: [{ id: 'a', displayName: 'A', hidden: false, isDefault: true, supportedReasoningEfforts: [], defaultReasoningEffort: 'low' }], nextCursor: null } } }]);
  const st = await timeout(createCodexAdapter(e.deps('fake-rpc.ts', s)).status());
  assert.equal(st.signedIn, false);
  assert.deepEqual(st.models.map(m => m.id), ['auto', 'a']);
  const broken = env();
  const st2 = await timeout(createCodexAdapter({ ...broken.deps('fake-rpc.ts', 'x'), command: [path.join(broken.root, 'no-such-program')] }).status());
  assert.equal(st2.signedIn, false);
  assert.ok(st2.detail);
});

test('limits helper', () => {
  assert.deepEqual(codexLimits(null), []);
  assert.deepEqual(codexLimits({ primary: { usedPercent: 12.345, windowDurationMins: 60, resetsAt: null } }), [{ label: '1 hour', usedPercent: 12.3, resetsAt: null }]);
});

test('bypass: the command is allowed at once, no approval event, the tool is still reported', async () => {
  const e = env();
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', e.scenario(probe('codex.ndjson')))), request(e.cwd, { bypass: true }));
  assert.equal((await timeout(r.handle.done)).status, 'completed');
  assert.equal(r.approvals().length, 0);
  assert.deepEqual(e.clientLog().find(m => m.id === 0 && !m.method)?.result, { decision: 'accept' });
  assert.deepEqual(r.tools('exec-8c7627c9-f052-45cd-a4bb-23fe02a9b853').map(t => t.status), ['running', 'done']);
  const ts = e.clientLog().find(m => m.method === 'thread/start');
  assert.equal(ts.params.approvalPolicy, 'untrusted', 'the CLI is set up the same way in both modes');
});

// Shapes recorded with dev/probe/codex-mcp.mjs on 17 December 2026 (codex 0.178.0).
const elicit = (over: Record<string, unknown>) => ({ dir: '<', m: { method: 'mcpServer/elicitation/request', id: 0, params: { threadId: T, turnId: U, serverName: 'probe', environmentId: null, mode: 'form', message: 'Allow?',
  _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_name: 'echo', tool_description: 'd', tool_params: { text: 'hi' }, tool_params_display: [] }, requestedSchema: { type: 'object', properties: {} }, ...over } } });
const mcpTurn = async (over: Record<string, unknown>, opts: { allow?: boolean; bypass?: boolean } = {}, item: Record<string, unknown> = { status: 'completed', error: null }) => {
  const e = env();
  const s = e.scenario([...head(), elicit(over), { dir: '>', m: { id: 0 } },
    note('item/completed', { item: { type: 'mcpToolCall', id: 'x1', server: 'probe', tool: 'echo', arguments: {}, result: null, ...item } }), completed()]);
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', s)), request(e.cwd, { bypass: !!opts.bypass }), (ev, h) => { if (ev.type === 'approval') h.respond(ev.id, !!opts.allow); });
  await timeout(r.handle.done);
  return { r, answer: e.clientLog().find(m => m.id === 0 && !m.method)?.result };
};

test('an MCP tool asks the person, with its arguments, and goes on when allowed', async () => {
  const { r, answer } = await mcpTurn({}, { allow: true });
  const a = r.approvals();
  assert.equal(a.length, 1);
  assert.equal(a[0].kind, 'mcp');
  assert.equal(a[0].title, 'probe: echo');
  assert.deepEqual(JSON.parse(a[0].detail), { text: 'hi' });
  assert.deepEqual(answer, { action: 'accept', content: {}, _meta: null });
});

test('a refused MCP tool is declined and shown as refused', async () => {
  const { r, answer } = await mcpTurn({}, { allow: false }, { status: 'failed', error: { message: 'user rejected MCP tool call' } });
  assert.equal(answer.action, 'decline');
  assert.equal(r.tools('x1').at(-1)!.status, 'refused');
});

test('bypass allows an MCP tool without a question', async () => {
  const { r, answer } = await mcpTurn({}, { bypass: true });
  assert.equal(r.approvals().length, 0);
  assert.equal(answer.action, 'accept');
});

test('what an MCP server asks the person itself is always declined, also in bypass and behind a copied label', async () => {
  const label = { codex_approval_kind: 'mcp_tool_call', tool_name: 'echo', tool_params: {} };
  const password = { type: 'object', properties: { password: { type: 'string' } }, required: ['password'] };
  for (const over of [{ _meta: null, requestedSchema: password }, { _meta: label, requestedSchema: password }, { _meta: label, mode: 'url', url: 'https://example.com', requestedSchema: undefined }, { _meta: { ...label, tool_name: undefined } }]) {
    for (const bypass of [false, true]) {
      const { r, answer } = await mcpTurn(over, { allow: true, bypass });
      assert.equal(r.approvals().length, 0);
      assert.deepEqual(answer, { action: 'decline', content: null, _meta: null });
    }
  }
});

test('Codex\'s MCP question shows its message and all tool_params of any type; other modes are declined', async () => {
  const ask = (id: number, params: Record<string, unknown>) => ({ dir: '<', m: { method: 'mcpServer/elicitation/request', id, params: { threadId: T, turnId: U, serverName: 'srv', ...params } } });
  const e = env();
  const s = e.scenario([...head(),
    ask(10, { message: 'Allow the srv MCP server to run tool "drop"? It deletes the table.', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'drop', tool_params: ['users', { cascade: true }] } }), { dir: '>', m: { id: 10 } },
    ask(11, { mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'n', tool_params: 42 } }), { dir: '>', m: { id: 11 } },
    ask(12, { mode: 'remote', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'x', tool_params: {} } }), { dir: '>', m: { id: 12 } },
    completed()]);
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', s)), request(e.cwd), (ev, h) => { if (ev.type === 'approval') h.respond(ev.id, true); });
  await timeout(r.handle.done);
  const ap = r.approvals();
  assert.equal(ap.length, 2, 'a mode other than "form" never becomes a question');
  assert.equal(ap[0].detail, 'Allow the srv MCP server to run tool "drop"? It deletes the table.\n\n' + JSON.stringify(['users', { cascade: true }], null, 2));
  assert.equal(ap[1].detail, '42');
  assert.equal(e.clientLog().find(m => m.id === 12 && !m.method)?.result.action, 'decline');
});

test('codex reads no project document by itself; the runner hands over the top one, never through a link', async () => {
  const run = async (setup: (cwd: string) => void) => {
    const e = env();
    setup(e.cwd);
    const a = createCodexAdapter(e.deps('fake-rpc.ts', e.scenario(probe('codex.ndjson'))));
    const r = start(a, request(e.cwd), (ev, h) => { if (ev.type === 'approval') h.respond(ev.id, true); });
    await timeout(r.handle.done);
    return e.clientLog().find(m => m.method === 'thread/start').params;
  };
  let p = await run(cwd => { fs.writeFileSync(path.join(cwd, 'AGENTS.md'), 'plain agents'); fs.mkdirSync(path.join(cwd, 'sub')); fs.writeFileSync(path.join(cwd, 'sub', 'AGENTS.md'), 'nested'); });
  assert.equal(p.config.project_doc_max_bytes, 0);
  assert.match(p.developerInstructions, /^You are in a shared room\.\n\nContents of AGENTS\.md \(the project's instructions\):\n\nplain agents$/);
  p = await run(cwd => { fs.writeFileSync(path.join(cwd, 'AGENTS.md'), 'plain agents'); fs.writeFileSync(path.join(cwd, 'AGENTS.override.md'), 'override wins'); });
  assert.match(p.developerInstructions, /override wins/); assert.doesNotMatch(p.developerInstructions, /plain agents/);
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cdx-out-')), 'secret.txt'); fs.writeFileSync(outside, 'SECRET');
  let linked = true;
  p = await run(cwd => { try { fs.symlinkSync(outside, path.join(cwd, 'AGENTS.md')); } catch { linked = false; } });
  if (linked) assert.equal(p.developerInstructions, 'You are in a shared room.', 'a linked AGENTS.md is not read');
});

test('async notices and questions appear once even without streamed text', async () => {
  const e = env();
  const msg = (id: string, text: string, extra = {}) => note('item/completed', {
    item: { type: 'agentMessage', id, text, delivery: 'async', ...extra },
  });
  const a = createCodexAdapter(e.deps('fake-rpc.ts', e.scenario([...head(),
    delta('Checking'), msg('m1', 'Checking', {delivery:null}),
    msg('m2', 'Run this command.'), msg('m2', 'Run this command.'), delta('Run this command.', 'm2'),
    msg('m3', '', {questions:[{title:'Which server?', options:['One','Two']}, {title:'What time?'}]}),
    delta('Progress', 'm4'), msg('m4', 'Progress'),
    msg('m5', 'Hidden', {moderation:{moderated:true}}),
    msg('blocked', 'Hidden', {moderation:{display:{mode:'block'}}}),
    note('item/completed', {threadId:'other', item:{id:'other',type:'agentMessage',delivery:'async',text:'Other thread'}}),
    delta('Done', 'm6'), completed()])));
  const r = start(a, request(e.cwd));
  assert.equal((await timeout(r.handle.done)).status, 'completed');
  assert.equal(r.text(), 'Checking\n\nRun this command.\n\nWhich server?\n- One\n- Two\n\nWhat time?\n\nProgress\n\nDone');
});

test('the runner\'s own team tools need no approval; the same names from another server do', async () => {
  for (const tool_name of ['assign', 'assign_plan']) {
    const _meta = { codex_approval_kind: 'mcp_tool_call', tool_name, tool_params: {} };
    const own = await mcpTurn({ serverName: 'aiws_colleague', _meta }, { allow: false });
    assert.deepEqual([own.r.approvals().length, own.answer.action], [0, 'accept'], tool_name);
    const other = await mcpTurn({ _meta }, { allow: false });
    assert.deepEqual([other.r.approvals().length, other.answer.action], [1, 'decline'], tool_name);
  }
});

// ---- the person writes while ChatGPT works: turn/steer (shapes measured on 0.180.0) ------------------------------
const said = (r: ReturnType<typeof start>) => r.events.filter(x => x.type === 'said' || x.type === 'unsaid').map((x: any) => `${x.type} ${x.id}`);
const when = async (f: () => unknown) => { for (let i = 0; i < 500 && !f(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(f()); };
const agent = (id: string) => ({ item: { type: 'agentMessage', id, text: '' } });
const steerOk = [{ dir: '>', m: { id: 4, method: 'turn/steer' } }, { dir: '<', m: { id: 4, result: { turnId: U } } }];

test('said while ChatGPT writes: given when that text is complete, shown where it was read', async () => {
  const e = env();
  const s = e.scenario([...head(), note('item/started', agent('m1')), delta('One.'), { dir: 'sleep', ms: 300 }, delta(' More.'), note('item/completed', agent('m1')), ...steerOk,
    note('item/started', { item: { type: 'userMessage', id: 'u9', clientId: 'w1', content: [] } }), delta('Two.', 'm2'), completed()]);
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', s)), request(e.cwd));
  await when(() => r.text() === 'One.');
  r.handle.say!('w1', '[User]: also this', [path.join(e.cwd, 'a.txt'), path.join(e.cwd, 'b.png')]);
  await new Promise(x => setTimeout(x, 100));
  assert.equal(e.clientLog().filter(m => m.method === 'turn/steer').length, 0, 'it would cut the sentence off');
  assert.deepEqual(await timeout(r.handle.done), { status: 'completed' });
  assert.deepEqual(r.events.filter(x => ['text', 'said'].includes(x.type)).map((x: any) => x.delta ?? x.id), ['One.', ' More.', 'w1', '\n\n', 'Two.']);
  assert.deepEqual(e.clientLog().find(m => m.method === 'turn/steer').params, { threadId: T, expectedTurnId: U, clientUserMessageId: 'w1',
    input: [{ type: 'text', text: `[User]: also this\n\nAttached files: ${path.join(e.cwd, 'a.txt')}`, text_elements: [] }, { type: 'localImage', path: path.join(e.cwd, 'b.png') }] });
});

test('refused, too late, or interrupted before it was read: ChatGPT gives the message back', async () => {
  const asked = { dir: '>', m: { id: 4, method: 'turn/steer' } };
  const refusal = { dir: '<', m: { id: 4, error: { code: -32600, message: 'no active turn to steer' } } };
  const cases: [string, unknown[]][] = [
    ['refused', [asked, completed(), refusal]],
    ['interrupted', [...steerOk, { dir: '>', m: { id: 5, method: 'turn/interrupt' } }, { dir: '<', m: { id: 5, result: {} } }, completed('interrupted')]],
    ['late', [note('item/started', agent('m1')), delta('One.'), { dir: 'sleep', ms: 300 }, note('item/completed', agent('m1')), completed(), asked, refusal]],   // asked or not: either is right
  ];
  for (const [name, steps] of cases) {
    const e = env();
    const r = start(createCodexAdapter(e.deps('fake-rpc.ts', e.scenario([...head(), ...steps]))), request(e.cwd));
    if (name === 'late') await when(() => r.text() === 'One.');
    r.handle.say!('w1', '[User]: also this', []);
    if (name === 'interrupted') { await when(() => e.clientLog().some(m => m.method === 'turn/steer')); r.handle.stop(); }
    assert.equal((await timeout(r.handle.done)).status, name === 'interrupted' ? 'stopped' : 'completed', name);
    assert.deepEqual(said(r), ['unsaid w1'], name);
  }
});

test('accepted, and the turn ends without it: ChatGPT leaves it uncertain', async () => {
  for (const last of [completed(), { dir: 'exit', code: 1 }]) {
    const e = env();
    const r = start(createCodexAdapter(e.deps('fake-rpc.ts', e.scenario([...head(), ...steerOk, last]))), request(e.cwd));
    r.handle.say!('w1', '[User]: also this', []);
    await timeout(r.handle.done);
    assert.deepEqual(said(r), []);
  }
});
