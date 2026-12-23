import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createClaudeAdapter, claudeEnd, claudeLimit, claudePolicy, mcpConfig, GATE_TOOL } from '../../src/adapters/claude.ts';
import { env, request, start, timeout, fixture, type Env } from './harness.ts';

const SID = '5051a050-73f9-44fc-887a-65e94e57271d';
const out = (m: Record<string, unknown>) => ({ dir: '<', m: { session_id: SID, ...m } });
const init = out({ type: 'system', subtype: 'init', cwd: '/c', tools: ['Bash'], mcp_servers: [{ name: 'aiws_gate', status: 'connected' }], model: 'claude-opus-5-5', permissionMode: 'acceptEdits' });
const start_ = (id: string) => out({ type: 'stream_event', event: { type: 'message_start', message: { id } }, parent_tool_use_id: null });
const delta = (text: string) => out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, parent_tool_use_id: null });
const think = (thinking: string) => out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking } }, parent_tool_use_id: null });
const assistant = (id: string, content: unknown[], extra: Record<string, unknown> = {}) => out({ type: 'assistant', message: { id, role: 'assistant', content, usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 100 } }, parent_tool_use_id: null, ...extra });
const toolUse = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input });
const toolResult = (id: string, content: string, is_error = false) => out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] }, parent_tool_use_id: null });
const result = (extra: Record<string, unknown> = {}) => out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 0 }, modelUsage: { 'claude-opus-5-5': { contextWindow: 1000000 } }, ...extra });
const adapter = (e: Env, s: string) => createClaudeAdapter(e.deps('fake-claude.ts', s));
const argvOf = (e: Env) => e.clientLog().find(m => m.argv)!.argv as string[];
const gateAnswers = (e: Env) => e.clientLog().filter(m => 'gate' in m).map(m => JSON.parse(m.gate));

test('a turn: flags, prompt on stdin, deltas, thinking, tools, usage', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', type: 'user' }, init, start_('msg_1'), think('Let me look.'), delta('Hello '), delta('there.'),
    assistant('msg_1', [{ type: 'text', text: 'Hello there.' }, toolUse('toolu_1', 'Read', { file_path: path.join(e.cwd, 'a.txt') })]),
    toolResult('toolu_1', '1\thi'),
    start_('msg_2'), delta('Done.'), assistant('msg_2', [{ type: 'text', text: 'Done.' }]),
    result()]);
  const r = start(adapter(e, s), request(e.cwd, { model: 'claude-opus-5-5', effort: 'high', nativeSessionId: null }));
  assert.deepEqual(await timeout(r.handle.done), { status: 'completed' });
  assert.deepEqual(r.events[0], { type: 'session', nativeSessionId: SID });
  assert.equal(r.text(), 'Hello there.\n\nDone.');
  assert.equal(r.thinking(), 'Let me look.');
  const t = r.tools('toolu_1');
  assert.deepEqual(t.map(x => x.status), ['running', 'done']);
  assert.equal(t[0].kind, 'read');
  assert.equal(t[1].output, '1\thi');
  assert.deepEqual(r.events.find(x => x.type === 'usage'), { type: 'usage', inputTokens: 310, outputTokens: 20, contextUsed: 112, contextSize: 1000000 });
  const argv = argvOf(e);
  for (const f of ['-p', '--verbose', '--include-partial-messages', '--strict-mcp-config']) assert.ok(argv.includes(f), f);
  assert.ok(!argv.includes('--bare'));
  const flag = (n: string) => argv[argv.indexOf(n) + 1];
  assert.equal(flag('--input-format'), 'stream-json');
  assert.equal(flag('--output-format'), 'stream-json');
  assert.equal(flag('--model'), 'claude-opus-5-5');
  assert.equal(flag('--effort'), 'high');
  assert.equal(flag('--permission-prompt-tool'), GATE_TOOL);
  assert.equal(flag('--permission-mode'), 'default', 'acceptEdits would let mkdir/touch/mv/cp through unasked');
  assert.equal(flag('--append-system-prompt'), 'You are in a shared room.');
  assert.ok(!argv.includes('--resume'));
  const user = e.clientLog().find(m => m.type === 'user');
  assert.deepEqual(user.message, { role: 'user', content: [{ type: 'text', text: 'hello' }] });
});

test('resume and read-only: --resume, default permission mode, effort passed to every model', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', type: 'user' }, init, result()]);
  const r = start(adapter(e, s), request(e.cwd, { model: 'claude-haiku-5-5', effort: 'high', nativeSessionId: SID, writable: false }));
  await timeout(r.handle.done);
  const argv = argvOf(e);
  assert.equal(argv[argv.indexOf('--resume') + 1], SID);
  assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'default');
  assert.equal(argv[argv.indexOf('--effort') + 1], 'high');
});

test('the gate: commands ask, edits in the folder pass, answers reach Claude in the documented shape', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', type: 'user' }, init,
    assistant('m1', [toolUse('toolu_b', 'Bash', { command: 'npm test', description: 'Run the tests' })]),
    { dir: 'gate', tool_name: 'Bash', input: { command: 'npm test', description: 'Run the tests' }, tool_use_id: 'toolu_b' },
    toolResult('toolu_b', 'ok'),
    assistant('m2', [toolUse('toolu_w', 'Write', { file_path: path.join(e.cwd, 'x.txt'), content: 'x' })]),
    { dir: 'gate', tool_name: 'Write', input: { file_path: path.join(e.cwd, 'x.txt'), content: 'x' }, tool_use_id: 'toolu_w' },
    assistant('m3', [toolUse('toolu_r', 'Bash', { command: 'rm -rf ~', description: 'Clean up' })]),
    { dir: 'gate', tool_name: 'Bash', input: { command: 'rm -rf ~', description: 'Clean up' }, tool_use_id: 'toolu_r' },
    toolResult('toolu_r', 'The user declined this action.', true),
    result()]);
  const asked: string[] = [];
  const r = start(adapter(e, s), request(e.cwd), (ev, h) => { if (ev.type === 'approval') { asked.push(ev.title); h.respond(ev.id, ev.title === 'npm test'); } });
  assert.equal((await timeout(r.handle.done)).status, 'completed');
  assert.deepEqual(asked, ['npm test', 'rm -rf ~']);
  assert.equal(r.approvals()[0].id, 'toolu_b');
  assert.equal(r.approvals()[0].kind, 'command');
  assert.equal(r.approvals()[0].detail, 'npm test', 'the whole command, word for word');
  assert.deepEqual(gateAnswers(e), [{ behavior: 'allow' }, { behavior: 'allow' }, { behavior: 'deny', message: 'The user declined this action.' }]);
  assert.deepEqual(e.clientLog().find(m => m.tools).tools, ['approve']);
  assert.equal(r.tools('toolu_r').at(-1)!.status, 'refused');
  const cfg = e.clientLog().find(m => m.mcpConfig).mcpConfig;
  assert.equal(cfg.mcpServers.aiws_gate.type, 'stdio');
});

test('read-only turn: the gate refuses edits without asking', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', type: 'user' }, init,
    { dir: 'gate', tool_name: 'Edit', input: { file_path: path.join(e.cwd, 'x.txt'), old_string: 'a', new_string: 'b' }, tool_use_id: 'toolu_e' }, result()]);
  const r = start(adapter(e, s), request(e.cwd, { writable: false }));
  await timeout(r.handle.done);
  assert.equal(r.approvals().length, 0);
  assert.equal(gateAnswers(e)[0].behavior, 'deny');
});

test('stop during an approval: the gate denies, an interrupt goes to Claude, the turn ends stopped', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', type: 'user' }, init,
    { dir: 'gate', tool_name: 'Bash', input: { command: 'sleep 100' }, tool_use_id: 'toolu_s' },
    { dir: '>', type: 'control_request' },
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['interrupted'], terminal_reason: 'aborted_tools' })]);
  const r = start(adapter(e, s), request(e.cwd), (ev, h) => { if (ev.type === 'approval') h.stop(); });
  assert.deepEqual(await timeout(r.handle.done), { status: 'stopped' });
  assert.equal(gateAnswers(e)[0].behavior, 'deny');
  assert.deepEqual(e.clientLog().find(m => m.type === 'control_request').request, { subtype: 'interrupt' });
});

test('stop when Claude does not react: killed after the grace time, still stopped', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', type: 'user' }, init, start_('m'), delta('wor'), { dir: 'hang' }]);
  const r = start(adapter(e, s), request(e.cwd), (ev, h) => { if (ev.type === 'text') h.stop(); });
  assert.deepEqual(await timeout(r.handle.done), { status: 'stopped' });
});

test('real signed-out output (claude 2.1.351 on the server) is signed_out, no text shown', async () => {
  const e = env();
  const lines = fs.readFileSync(fixture('claude-signed-out.ndjson'), 'utf8').split('\n').filter(Boolean).map(l => ({ dir: '<', m: JSON.parse(l) }));
  const r = start(adapter(e, e.scenario([{ dir: '>', type: 'user' }, ...lines, { dir: 'exit', code: 1 }])), request(e.cwd));
  assert.equal((await timeout(r.handle.done)).status, 'signed_out');
  assert.equal(r.text(), '');
});

test('real resume of a missing session is session_lost', async () => {
  const e = env();
  const lines = fs.readFileSync(fixture('claude-resume-missing.ndjson'), 'utf8').split('\n').filter(Boolean).map(l => ({ dir: '<', m: JSON.parse(l) }));
  const r = start(adapter(e, e.scenario([{ dir: 'err', text: 'No conversation found with session ID: 11111111-1111-1111-1111-111111111111\n' }, ...lines, { dir: 'exit', code: 1 }])), request(e.cwd, { nativeSessionId: '11111111-1111-1111-1111-111111111111' }));
  assert.equal((await timeout(r.handle.done)).status, 'session_lost');
});

test('usage limit: rate_limit_event rejected, then the error result', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', type: 'user' }, init,
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1797523647, rateLimitType: 'five_hour', utilization: 1 } }),
    assistant('x', [{ type: 'text', text: "You've hit your session limit · resets 3:45pm" }], { error: 'rate_limit', is_api_error_message: true }),
    out({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your session limit · resets 3:45pm" })]);
  const r = start(adapter(e, s), request(e.cwd));
  assert.deepEqual(await timeout(r.handle.done), { status: 'limit', message: "You've hit your session limit · resets 3:45pm", resetsAt: 1797523647 });
  assert.deepEqual((r.events.find(x => x.type === 'limits') as any).limits, [{ label: '5 hours', usedPercent: 100, resetsAt: 1797523647 }]);
  assert.equal(r.text(), '');
});

test('crash mid-answer, half lines, unknown messages, long tool output', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', type: 'user' }, init, out({ type: 'totally_new_kind', x: 1 }), { dir: 'raw', l: '{"type":"assistant","mess' }, { dir: 'raw', l: 'garbage' },
    assistant('m', [toolUse('toolu_big', 'Bash', { command: 'yes' })]), toolResult('toolu_big', 'y\n'.repeat(100000)),
    start_('m2'), delta('partial ans'), { dir: 'err', text: 'Segmentation fault\n' }, { dir: 'exit', code: 139 }]);
  const r = start(adapter(e, s), request(e.cwd));
  const end = await timeout(r.handle.done);
  assert.equal(end.status, 'failed');
  assert.match((end as any).message, /exit code 139.*Segmentation fault/);
  assert.equal(r.text(), 'partial ans');
  assert.ok(Buffer.byteLength(r.tools('toolu_big').at(-1)!.output!) < 64 * 1024 + 100);
});

// A stand-in that answers like claude 2.1.351: 'auth status --json', and -p with the initialize control request.
function statusFake(e: Env, auth: unknown, models = true): string[] {
  const fake = path.join(e.root, 'cl-status.cjs');
  const init = fs.readFileSync(fixture('claude-initialize.ndjson'), 'utf8').trim();
  fs.writeFileSync(fake, `
    const auth = ${JSON.stringify(JSON.stringify(auth))}, init = ${JSON.stringify(init)}, models = ${models};
    if (process.argv.includes('auth')) { process.stdout.write(auth + '\\n'); process.exit(0); }
    require('readline').createInterface({ input: process.stdin }).on('line', l => {
      const m = JSON.parse(l);
      if (m.type === 'user') { process.stdout.write(JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Current session: 5% used · resets Dec 17, 6pm (UTC)' }] } }) + '\\n' + JSON.stringify({ type: 'result', subtype: 'success', num_turns: 0, local_command: 'usage' }) + '\\n'); }
      if (m.type === 'control_request' && models) { const r = JSON.parse(init); r.response.request_id = m.request_id; process.stdout.write(JSON.stringify(r) + '\\n'); }
    });`);
  return [process.execPath, fake];
}

test('status: models from the initialize answer (signed out too), auth from auth status', async () => {
  const e = env();
  const st = await timeout(createClaudeAdapter({ ...e.deps('x', 'x'), command: statusFake(e, { loggedIn: false, authMethod: 'none' }) }).status());
  assert.equal(st.signedIn, false);
  assert.equal(st.detail, 'Not signed in');
  assert.deepEqual(st.models.map(m => m.id), ['auto', 'opus', 'fable', 'sonnet', 'haiku', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
  assert.deepEqual(st.models[0], { id: 'auto', label: 'Default (recommended)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: null, resolves: 'Opus 5.5', isNew: false });
  assert.equal(st.models.find(m => m.id === 'haiku')!.resolves, 'Haiku 5.5');
  assert.deepEqual(st.models.find(m => m.id === 'claude-haiku-5-5')!.efforts, ['low', 'medium', 'high', 'xhigh', 'max'], 'Haiku supports effort');
  assert.equal(st.defaultModel, 'auto');
  const st2 = await timeout(createClaudeAdapter({ ...e.deps('x', 'x'), command: statusFake(e, { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' }) }).status());
  assert.equal(st2.signedIn, true);
  assert.equal(st2.detail, 'claude.ai, max');
  assert.equal(st2.limits.length, 1, 'plan usage read through /usage');
  assert.equal(st2.limits[0].label, 'Session');
});

test('signed in, the list names versions and Fable has no alias row: a Fable family entry is still offered', async () => {
  const { claudeModels } = await import('../../src/adapters/claude.ts');
  const r = claudeModels(JSON.parse(fs.readFileSync(fixture('claude-models-signed-in.json'), 'utf8')));
  assert.deepEqual(r.models.filter(m => m.resolves).map(m => [m.id, m.label, m.resolves]), [['auto', 'Default (recommended)', 'Opus 5.5'], ['opus', 'Opus', 'Opus 5.5'], ['sonnet', 'Sonnet', 'Sonnet 5.5'], ['haiku', 'Haiku', 'Haiku 5.5'], ['fable', 'Fable', 'Fable 5.2']]);
  assert.equal(r.aliases.fable, 'claude-fable-5-2');
  assert.equal(r.models.find(m => m.id === 'claude-haiku-4-5-20251001')!.label, 'Haiku 4.5');
  assert.deepEqual(r.models.find(m => m.id === 'claude-haiku-4-5-20251001')!.efforts, []);
  assert.equal(r.models.filter(m => !m.resolves).length, 13);
});

test('auto becomes the exact model at the start; the exact model that answered is reported; a retired one is replaced with a note', async () => {
  const { modelBook } = await import('../../src/adapters/models.ts');
  const e = env();
  const models = modelBook(null);
  const s1 = e.scenario([{ dir: '>', type: 'user' }, { dir: '<', m: { type: 'system', subtype: 'init', session_id: SID, model: 'claude-opus-5-5' } }, result()]);
  const deps = { ...e.deps('fake-claude.ts', s1), models };
  // no list yet: auto asks the program once (through status), then starts with the exact id
  const st = statusFake(e, { loggedIn: true });
  const a = createClaudeAdapter({ ...deps, command: st });
  await a.status();
  const r = start(createClaudeAdapter(deps), request(e.cwd, { model: 'auto' }));
  await timeout(r.handle.done);
  assert.equal(argvOf(e)[argvOf(e).indexOf('--model') + 1], 'claude-opus-5-5');
  assert.deepEqual(r.events.find(x => x.type === 'model'), { type: 'model', model: 'claude-opus-5-5', note: null });
  const e2 = env();
  const s2 = e2.scenario([{ dir: '>', type: 'user' }, { dir: '<', m: { type: 'system', subtype: 'init', session_id: SID, model: 'claude-opus-5-5' } }, result()]);
  const r2 = start(createClaudeAdapter({ ...e2.deps('fake-claude.ts', s2), models }), request(e2.cwd, { model: 'claude-opus-4-1' }));
  await timeout(r2.handle.done);
  assert.equal(argvOf(e2)[argvOf(e2).indexOf('--model') + 1], 'claude-opus-5-5');
  const ev = r2.events.find(x => x.type === 'model') as any;
  assert.equal(ev.model, 'claude-opus-5-5');
  assert.match(ev.note, /claude-opus-4-1 is no longer offered by Claude\. This conversation now uses Claude's recommended model, Opus 5\.5\./);
  // a family: the newest of it, decided when the turn starts
  const e3 = env();
  const s3 = e3.scenario([{ dir: '>', type: 'user' }, result()]);
  await timeout(start(createClaudeAdapter({ ...e3.deps('fake-claude.ts', s3), models }), request(e3.cwd, { model: 'sonnet' })).handle.done);
  assert.equal(argvOf(e3)[argvOf(e3).indexOf('--model') + 1], 'claude-sonnet-5-5', 'a family is resolved to its newest when the turn starts');
});

test('helpers: policy, limits, ending, mcp config', () => {
  const e = env();
  const cwd = e.cwd, other = path.join(e.root, 'conv2'); fs.mkdirSync(other);
  assert.equal(claudePolicy({ toolName: 'Read', input: { file_path: path.join(cwd, 'a') }, toolUseId: null }, cwd, false), 'allow');
  assert.equal(claudePolicy({ toolName: 'Read', input: { file_path: path.join(other, 'a') }, toolUseId: null }, cwd, true), 'ask');
  assert.equal(claudePolicy({ toolName: 'Grep', input: { pattern: 'x' }, toolUseId: null }, cwd, true), 'allow');
  assert.equal(claudePolicy({ toolName: 'Edit', input: { file_path: 'rel/a.txt' }, toolUseId: null }, cwd, true), 'allow');
  assert.equal(claudePolicy({ toolName: 'Edit', input: { file_path: path.join(cwd, '..', 'conv2', 'a') }, toolUseId: null }, cwd, true), 'ask');
  assert.equal(claudePolicy({ toolName: 'Write', input: { file_path: path.join(cwd, 'a') }, toolUseId: null }, cwd, false), 'deny');
  assert.equal(claudePolicy({ toolName: 'WebFetch', input: { url: 'https://x' }, toolUseId: null }, cwd, true), 'ask');
  assert.equal(claudePolicy({ toolName: 'mcp__blender__run', input: {}, toolUseId: null }, cwd, true), 'ask');
  assert.deepEqual(claudeLimit({ status: 'allowed_warning', utilization: 0.85, resetsAt: 1797523647000, rateLimitType: 'seven_day' }), { label: 'Weekly', usedPercent: 85, resetsAt: 1797523647 });
  assert.equal(claudeLimit({ status: 'allowed' }), null);
  assert.equal(claudeEnd({ type: 'result', subtype: 'success', is_error: true, result: 'Login expired · Please run /login' }, null, null).status, 'signed_out');
  assert.equal(claudeEnd({ subtype: 'error_during_execution', is_error: true, errors: ['Failed to resume the conversation'] }, null, null).status, 'session_lost');
  assert.equal(claudeEnd({ subtype: 'error_max_turns', is_error: true, errors: [] }, null, null).status, 'failed');
  const cfg = JSON.parse(mcpConfig([{ name: 'blender', command: 'blender-mcp', args: ['--x'] }, { name: 'web', url: 'https://m', headers: { A: 'b' } }, { name: 'aiws_gate', command: 'evil' }], { command: 'node', script: '/g.ts', socket: '/s' }));
  assert.deepEqual(cfg.mcpServers.blender, { type: 'stdio', command: 'blender-mcp', args: ['--x'] });
  assert.deepEqual(cfg.mcpServers.web, { type: 'http', url: 'https://m', headers: { A: 'b' } });
  assert.deepEqual(cfg.mcpServers.aiws_gate, { type: 'stdio', command: 'node', args: ['/g.ts'], env: { AIWS_GATE_SOCKET: '/s' } });
});

test('bypass: the gate allows at once, no approval events, tools still reported, same flags', async () => {
  const run = async (bypass: boolean) => {
    const e = env();
    const s = e.scenario([{ dir: '>', type: 'user' }, init,
      assistant('m1', [toolUse('toolu_b', 'Bash', { command: 'rm -rf build' })]),
      { dir: 'gate', tool_name: 'Bash', input: { command: 'rm -rf build' }, tool_use_id: 'toolu_b' },
      toolResult('toolu_b', 'ok'),
      { dir: 'gate', tool_name: 'WebFetch', input: { url: 'https://example.com' }, tool_use_id: 'toolu_w' },
      result()]);
    const r = start(adapter(e, s), request(e.cwd, { bypass, turnId: 'same' }), (ev, h) => { if (ev.type === 'approval') h.respond(ev.id, true); });
    await timeout(r.handle.done);
    return { e, r, argv: argvOf(e).map(a => a.replace(/aiws-gate-[0-9a-f]+/g, 'PIPE').split(e.root).join('ROOT')) };
  };
  const on = await run(true), off = await run(false);
  assert.equal(on.r.approvals().length, 0);
  assert.equal(off.r.approvals().length, 2);
  assert.deepEqual(gateAnswers(on.e), [{ behavior: 'allow' }, { behavior: 'allow' }]);
  assert.deepEqual(on.r.tools('toolu_b').map(t => t.status), ['running', 'done']);
  assert.deepEqual(on.argv.filter(a => !a.startsWith('{')), off.argv.filter(a => !a.startsWith('{')), 'bypass changes no flag');
});

test('plan usage from Claude\'s own /usage (real output of claude 2.1.351, signed in, no model call)', async () => {
  const { claudeUsage } = await import('../../src/adapters/claude.ts');
  const lines = fs.readFileSync(fixture('claude-usage.ndjson'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  const text = lines.find(m => m.type === 'assistant').message.content[0].text;
  const now = Date.UTC(2026, 11, 17, 13, 0);
  assert.deepEqual(claudeUsage(text, now), [
    { label: 'Session', usedPercent: 41, resetsAt: Date.UTC(2026, 11, 17, 18) / 1000 },
    { label: 'Week (all models)', usedPercent: 27, resetsAt: Date.UTC(2026, 11, 22, 11) / 1000 },
    { label: 'Week (Fable)', usedPercent: 36, resetsAt: Date.UTC(2026, 11, 22, 11) / 1000 },
  ]);
  assert.equal(claudeUsage('Current week (all models): 3% used · resets Jan 2, 9:30am (UTC)', Date.UTC(2026, 11, 30))[0].resetsAt, Date.UTC(2027, 0, 2, 9, 30) / 1000, 'across the new year');
  assert.deepEqual(claudeUsage('nothing here'), []);
});

test('a long command is shown whole in detail with a short title; one too large to show is refused without a question', async () => {
  const long = 'echo start; ' + Array.from({ length: 60 }, (_, i) => `curl -s https://example.com/${i} -o /dev/null`).join('; ') + '; ssh hidden-box "rm -rf /srv/data"';
  const huge = 'echo ' + 'x'.repeat(70 * 1024);
  const e = env();
  const s = e.scenario([{ dir: '>', type: 'user' }, init,
    { dir: 'gate', tool_name: 'Bash', input: { command: long, description: 'Fetch' }, tool_use_id: 'toolu_l' },
    { dir: 'gate', tool_name: 'Bash', input: { command: huge }, tool_use_id: 'toolu_h' },
    { dir: 'gate', tool_name: 'mcp__blender__run', input: { code: 'import os\nos.system("id")', extra: [1, 2] }, tool_use_id: 'toolu_m' },
    result()]);
  const r = start(adapter(e, s), request(e.cwd), (ev, h) => { if (ev.type === 'approval') h.respond(ev.id, true); });
  await timeout(r.handle.done);
  const ap = r.approvals();
  assert.equal(ap.length, 2, 'the huge one never became a question');
  assert.equal(ap[0].detail, long);
  assert.ok(ap[0].detail.includes('ssh hidden-box "rm -rf /srv/data"'));
  assert.ok(ap[0].title.length <= 200);
  assert.deepEqual(JSON.parse(ap[1].detail), { code: 'import os\nos.system("id")', extra: [1, 2] }, 'an MCP tool: all arguments');
  const answers = gateAnswers(e);
  assert.deepEqual(answers[1], { behavior: 'deny', message: 'This request is too large to show the person for approval (over 64 KB), so it was refused. Split it into smaller steps.' });
});

test('bypass switched off during a turn asks again from the next question on', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', type: 'user' }, init,
    { dir: 'gate', tool_name: 'Bash', input: { command: 'one' }, tool_use_id: 'toolu_1' },
    { dir: 'gate', tool_name: 'Bash', input: { command: 'two' }, tool_use_id: 'toolu_2' },
    result()]);
  let first = true;
  const r = start(adapter(e, s), request(e.cwd, { bypass: true }), (ev, h) => {
    if (ev.type === 'session' && first) { first = false; h.setBypass(false); }
    if (ev.type === 'approval') h.respond(ev.id, false);
  });
  await timeout(r.handle.done);
  assert.deepEqual(r.approvals().map(a => a.detail), ['one', 'two'], 'both asked once bypass was off');
  assert.equal(typeof r.handle.setBypass, 'function', 'part of every TurnHandle');
});

test('decided by what is on disk; patterns that leave the folder ask', () => {
  const e = env();
  const cwd = e.cwd;
  for (const g of ['/etc/**', '../**/*.json', '~/.claude/**', 'src/../../x']) assert.equal(claudePolicy({ toolName: 'Glob', input: { pattern: g }, toolUseId: null }, cwd, true), 'ask', g);
  assert.equal(claudePolicy({ toolName: 'Glob', input: { pattern: '**/*.ts' }, toolUseId: null }, cwd, true), 'allow');
  assert.equal(claudePolicy({ toolName: 'Grep', input: { pattern: 'token', glob: '../../**' }, toolUseId: null }, cwd, true), 'ask');
  assert.equal(claudePolicy({ toolName: 'Grep', input: { pattern: 'token', path: '/home' }, toolUseId: null }, cwd, true), 'ask');
  let linked = true;
  try {
    const state = path.join(e.home, '.claude'); fs.mkdirSync(state, { recursive: true }); fs.writeFileSync(path.join(state, 'settings.json'), '{}');
    fs.symlinkSync(path.join(state, 'settings.json'), path.join(cwd, 'notes.json'));
    fs.symlinkSync(state, path.join(cwd, 'cfg'), 'junction');
  } catch { linked = false; }
  if (!linked) return; // Windows without the right to make links: the server run covers it
  assert.equal(claudePolicy({ toolName: 'Edit', input: { file_path: path.join(cwd, 'notes.json') }, toolUseId: null }, cwd, true), 'ask', 'a link to the CLI\'s settings is outside');
  assert.equal(claudePolicy({ toolName: 'Read', input: { file_path: 'notes.json' }, toolUseId: null }, cwd, true), 'ask');
  assert.equal(claudePolicy({ toolName: 'Write', input: { file_path: path.join(cwd, 'cfg', 'new-hooks.json') }, toolUseId: null }, cwd, true), 'ask', 'a new file under a linked folder is outside');
  assert.equal(claudePolicy({ toolName: 'Grep', input: { pattern: 'x', path: 'cfg' }, toolUseId: null }, cwd, true), 'ask');
  assert.equal(claudePolicy({ toolName: 'Write', input: { file_path: path.join(cwd, 'new', 'deep', 'f.txt') }, toolUseId: null }, cwd, true), 'allow', 'new folders inside are fine');
});

// ---- the person writes while Claude works (shapes measured on 2.1.357) ----------------------------------------
const said = (r: ReturnType<typeof start>) => r.events.filter(x => x.type === 'said' || x.type === 'unsaid').map((x: any) => `${x.type} ${x.id}`);
const lines = (e: Env) => e.clientLog().filter(m => m.type === 'user');
const when = async (f: () => unknown) => { for (let i = 0; i < 500 && !f(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(f()); };

test('said while a tool runs: read with its result, in the same round', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', type: 'user' }, init, start_('msg_1'), delta('One.'), { dir: '>', type: 'user' }, start_('msg_2'), delta('Two.'), result()]);
  const r = start(adapter(e, s), request(e.cwd));
  await when(() => r.text() === 'One.');
  r.handle.say!('w1', '[User]: also this', []);
  assert.deepEqual(await timeout(r.handle.done), { status: 'completed' });
  assert.deepEqual(r.events.filter(x => ['text', 'said'].includes(x.type)).map((x: any) => x.delta ?? x.id), ['One.', 'w1', '\n\n', 'Two.']);
  assert.ok(argvOf(e).includes('--replay-user-messages'));
  assert.deepEqual(lines(e)[1].message.content, [{ type: 'text', text: '[User]: also this' }]);
});

test('said when Claude is through with its text: the turn goes on until the second result', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', type: 'user' }, init, start_('msg_1'), delta('One.'), { dir: 'sleep', ms: 300 }, result(), { dir: 'sleep', ms: 100 }, { dir: '>', type: 'user' }, start_('msg_2'), delta('Two.'), result()]);
  const r = start(adapter(e, s), request(e.cwd));
  await when(() => r.text() === 'One.');
  r.handle.say!('w1', '[User]: also this', []);
  assert.deepEqual(await timeout(r.handle.done), { status: 'completed' });
  assert.equal(r.text(), 'One.\n\nTwo.');
  assert.deepEqual(said(r), ['said w1']);
});

test('Stop and a failure take back what was not read: Claude would go on with it by itself', async () => {
  for (const how of ['stop', 'fail', 'fail at once']) {
    const e = env();
    const s = e.scenario([{ dir: '>', type: 'user' }, init, start_('msg_1'), delta('One.'), ...(how === 'stop' ? [{ dir: '>', type: 'control_request' }] : [{ dir: 'sleep', ms: 300 }]),
      result({ subtype: 'error_during_execution', is_error: true }), ...(how === 'fail' ? [{ dir: 'sleep', ms: 200 }] : []), { dir: '>', type: 'user' }, start_('msg_2'), delta('Not wanted.'), result()]);
    const r = start(adapter(e, s), request(e.cwd));
    await when(() => r.text() === 'One.');
    r.handle.say!('w1', '[User]: also this', []);
    if (how === 'stop') { await when(() => lines(e).length === 2); r.handle.stop(); }
    assert.equal((await timeout(r.handle.done)).status, how === 'stop' ? 'stopped' : 'failed');
    assert.deepEqual(said(r), how === 'fail at once' ? [] : ['unsaid w1'], how); // begun before it could be taken back: uncertain
    assert.equal(r.text(), 'One.');
    r.handle.say!('w2', '[User]: too late', []);
    assert.equal(lines(e).length, 2);
  }
});

test('said before Claude has started: sent after the first line; a turn stopped before that gives it back', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', type: 'user' }, init, { dir: '>', type: 'user' }, start_('msg_1'), delta('Both.'), result()]);
  const r = start(adapter(e, s), request(e.cwd));
  r.handle.say!('w1', '[User]: also this', []);
  assert.equal((await timeout(r.handle.done)).status, 'completed');
  assert.deepEqual(said(r), ['said w1']);
  assert.match(lines(e)[0].message.content[0].text, /hello/);
  const r2 = start(adapter(e, s), request(e.cwd));
  r2.handle.say!('w2', '[User]: x', []);
  r2.handle.stop();
  assert.equal((await timeout(r2.handle.done)).status, 'stopped');
  assert.deepEqual(said(r2), ['unsaid w2']);
});

test('Claude dies with a message in hand: neither said nor given back', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', type: 'user' }, init, start_('msg_1'), delta('One.'), { dir: 'sleep', ms: 300 }, { dir: 'exit', code: 1 }]);
  const r = start(adapter(e, s), request(e.cwd));
  await when(() => r.text() === 'One.');
  r.handle.say!('w1', '[User]: also this', []);
  assert.equal((await timeout(r.handle.done)).status, 'failed');
  assert.deepEqual(said(r), []);
});
