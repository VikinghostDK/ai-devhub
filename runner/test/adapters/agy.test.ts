import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createAgyAdapter, agyLimits, agyModels, acpMcp } from '../../src/adapters/agy.ts';
import { env, probe, request, start, timeout, fixture, PNG, JPEG, type Env } from './harness.ts';

const S = 'sess-1';
const rpc = (m: Record<string, unknown>) => ({ jsonrpc: '2.0', ...m });
const upd = (update: Record<string, unknown>) => ({ dir: '<', m: rpc({ method: 'session/update', params: { sessionId: S, update } }) });
const head = (resume = false) => [
  { dir: '>', m: rpc({ id: 1, method: 'initialize' }) }, { dir: '<', m: rpc({ id: 1, result: { protocolVersion: 1 } }) },
  { dir: '>', m: rpc({ id: 2, method: resume ? 'session/resume' : 'session/new' }) }, { dir: '<', m: rpc({ id: 2, result: { sessionId: S } }) },
  { dir: '>', m: rpc({ id: 9, method: 'session/prompt' }) },
];
const result = (stopReason = 'end_turn') => ({ dir: '<', m: rpc({ id: 9, result: { stopReason, usage: { inputTokens: 10, outputTokens: 2 } } }) });
const chunk = (text: string, messageId = 'step-1') => upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId });
const permission = (id: string, toolCall: Record<string, unknown>) => ({ dir: '<', m: rpc({ method: 'session/request_permission', id, params: { sessionId: S, toolCall, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } }) });
const slice = (file: string, ...ranges: [number, number][]) => {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  return ranges.flatMap(([a, b]) => lines.slice(a, b + 1).filter(Boolean).map(l => JSON.parse(l)));
};
const adapter = (e: Env, s: string) => createAgyAdapter({ ...e.deps('fake-rpc.ts', s), keyring: null });
const answer = (e: Env, id: string) => e.clientLog().find(m => m.id === id && !m.method)?.result;
const LAPTOP = 'C:\\Users\\dev\\AppData\\Local\\Temp\\agyp-gX5OLO';

test('replays the recorded probe: approval for the command, tools, text, usage', async () => {
  const e = env();
  const r = start(adapter(e, e.scenario(probe('agy.ndjson'))), request(e.cwd, { model: 'gemini-4-neon', effort: 'low' }), (ev, h) => { if (ev.type === 'approval') h.respond(ev.id, true); });
  assert.deepEqual(await timeout(r.handle.done), { status: 'completed' });
  assert.deepEqual(r.events[0], { type: 'session', nativeSessionId: '7bb07083-0cfe-41e9-8fa7-7a205b77a792' });
  const ap = r.approvals();
  assert.equal(ap.length, 1);
  assert.equal(ap[0].kind, 'command');
  assert.equal(ap[0].title, 'node --version > v.txt');
  assert.equal(ap[0].detail, 'node --version > v.txt');
  assert.deepEqual(answer(e, '1'), { outcome: { outcome: 'selected', optionId: 'allow' } });
  assert.equal(r.text(), '[v.txt](file:///C:/Users/dev/AppData/Local/Temp/probe-6i2lAb/v.txt) contains `v24.22.3`.');
  const cmd = r.tools('call_15942821433951999697');
  assert.equal(cmd.at(-1)!.status, 'done');
  assert.equal(cmd.at(-1)!.output, 'Command exited with code 0.\n\nNo output from the command.');
  assert.equal(r.tools('call_14799771751598563035')[0].kind, 'read');
  assert.deepEqual(r.events.find(x => x.type === 'usage'), { type: 'usage', inputTokens: 19265, outputTokens: 302, contextUsed: 15090, contextSize: 1048576 });
  const sent = e.clientLog();
  const sets = sent.filter(m => m.method === 'session/set_config_option').map(m => [m.params.configId, m.params.value]);
  assert.deepEqual(sets, [['model', 'gemini-4-neon'], ['thought_level', 'low'], ['mode', 'default']]);
  const prompt = sent.find(m => m.method === 'session/prompt').params.prompt;
  assert.equal(prompt[0].text, 'You are in a shared room.\n\nhello', 'a new session gets the standing instructions first');
});

test('refusing the command answers reject_once', async () => {
  const e = env();
  const r = start(adapter(e, e.scenario(probe('agy.ndjson'))), request(e.cwd), (ev, h) => { if (ev.type === 'approval') h.respond(ev.id, false); });
  await timeout(r.handle.done);
  assert.deepEqual(answer(e, '1'), { outcome: { outcome: 'selected', optionId: 'deny' } });
});

test('live recording: model and effort set, answer streams', async () => {
  const e = env();
  const s = e.scenario(slice(fixture('agy-live.ndjson'), [0, 8], [12, 20]), [[LAPTOP, e.cwd]]);
  const r = start(adapter(e, s), request(e.cwd, { model: 'gemini-4-hydrogen', effort: 'low' }));
  assert.deepEqual(await timeout(r.handle.done), { status: 'completed' });
  assert.equal(r.text(), 'hello from gemini.');
  assert.equal(e.clientLog().find(m => m.method === 'session/new').params.cwd, e.cwd);
});

test('live recording: resume, edit inside the folder needs no question', async () => {
  const e = env();
  const s = e.scenario(slice(fixture('agy-live.ndjson'), [28, 31], [21, 27]), [[LAPTOP, e.cwd]]);
  const r = start(adapter(e, s), request(e.cwd, { nativeSessionId: 'ce71bf5f-5dcc-4929-966f-2a2dfa7ccf85' }));
  assert.deepEqual(await timeout(r.handle.done), { status: 'completed' });
  assert.equal(r.approvals().length, 0);
  const t = r.tools('call_17956366038600646595');
  assert.equal(t[0].kind, 'edit');
  assert.equal(t.at(-1)!.status, 'done');
  assert.equal(r.text(), 'done');
  const sent = e.clientLog();
  assert.equal(sent.find(m => m.method === 'session/resume').params.sessionId, 'ce71bf5f-5dcc-4929-966f-2a2dfa7ccf85');
  assert.equal(sent.find(m => m.method === 'session/prompt').params.prompt[0].text, 'hello', 'no instructions on a resumed session');
});

test('live recording: stop sends session/cancel and ends stopped', async () => {
  const e = env();
  const s = e.scenario(slice(fixture('agy-live.ndjson'), [28, 38]), [[LAPTOP, e.cwd]]);
  const r = start(adapter(e, s), request(e.cwd, { nativeSessionId: 'ce71bf5f-5dcc-4929-966f-2a2dfa7ccf85' }), (ev, h) => { if (ev.type === 'text') h.stop(); });
  assert.deepEqual(await timeout(r.handle.done), { status: 'stopped' });
  assert.ok(e.clientLog().some(m => m.method === 'session/cancel'));
});

test('permission policy: edits in the folder free, read-only turn refuses edits, outside asks', async () => {
  const e = env();
  const s = e.scenario([...head(),
    permission('p1', { toolCallId: 'a', kind: 'edit', title: 'File a.txt', locations: [{ path: path.join(e.cwd, 'a.txt') }] }), { dir: '>', m: rpc({ id: 'p1' }) },
    permission('p2', { toolCallId: 'b', kind: 'read', title: '/etc/hosts', locations: [{ path: '/etc/hosts' }] }), { dir: '>', m: rpc({ id: 'p2' }) },
    permission('p3', { toolCallId: 'c', kind: 'edit', title: 'File /etc/x', locations: [{ path: '/etc/x' }] }), { dir: '>', m: rpc({ id: 'p3' }) },
    permission('p4', { toolCallId: 'd', kind: 'fetch', title: 'https://example.com', rawInput: { Url: 'https://example.com' } }), { dir: '>', m: rpc({ id: 'p4' }) },
    result()]);
  const asked: string[] = [];
  const r = start(adapter(e, s), request(e.cwd), (ev, h) => { if (ev.type === 'approval') { asked.push(ev.title); h.respond(ev.id, ev.kind === 'web'); } });
  assert.equal((await timeout(r.handle.done)).status, 'completed');
  assert.deepEqual(asked, ['/etc/hosts', 'File /etc/x', 'https://example.com'], 'a read outside the folder asks');
  assert.equal(answer(e, 'p1').outcome.optionId, 'allow');
  assert.equal(answer(e, 'p2').outcome.optionId, 'deny');
  assert.equal(answer(e, 'p3').outcome.optionId, 'deny');
  assert.equal(answer(e, 'p4').outcome.optionId, 'allow');

  const e2 = env();
  const s2 = e2.scenario([...head(), permission('p1', { toolCallId: 'a', kind: 'edit', title: 'File a.txt', locations: [{ path: path.join(e2.cwd, 'a.txt') }] }), { dir: '>', m: rpc({ id: 'p1' }) }, result()]);
  const r2 = start(adapter(e2, s2), request(e2.cwd, { writable: false }));
  await timeout(r2.handle.done);
  assert.equal(r2.approvals().length, 0);
  assert.equal(answer(e2, 'p1').outcome.optionId, 'deny');
});

test('stop during an approval answers cancelled, then session/cancel', async () => {
  const e = env();
  const s = e.scenario([...head(), permission('p1', { toolCallId: 'a', kind: 'execute', title: 'rm -rf /', rawInput: { CommandLine: 'rm -rf /' } }),
    { dir: '>', m: rpc({ id: 'p1' }) }, { dir: '>', m: rpc({ method: 'session/cancel' }) }, result('cancelled')]);
  const r = start(adapter(e, s), request(e.cwd), (ev, h) => { if (ev.type === 'approval') h.stop(); });
  assert.deepEqual(await timeout(r.handle.done), { status: 'stopped' });
  assert.deepEqual(answer(e, 'p1'), { outcome: { outcome: 'cancelled' } });
});

test('not signed in: session/new says Authentication required', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', m: rpc({ id: 1, method: 'initialize' }) }, { dir: '<', m: rpc({ id: 1, result: {} }) },
    { dir: '>', m: rpc({ id: 2, method: 'session/new' }) }, { dir: '<', m: rpc({ id: 2, error: { code: -32000, message: 'Authentication required' } }) }]);
  const r = start(adapter(e, s), request(e.cwd));
  assert.equal((await timeout(r.handle.done)).status, 'signed_out');
});

test('a lost session: resume fails, load says not found -> session_lost, history not replayed', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', m: rpc({ id: 1, method: 'initialize' }) }, { dir: '<', m: rpc({ id: 1, result: {} }) },
    { dir: '>', m: rpc({ id: 2, method: 'session/resume' }) }, { dir: '<', m: rpc({ id: 2, error: { code: -32603, message: 'Failed to read session x; retry, or load it with session/load' } }) },
    { dir: '>', m: rpc({ id: 3, method: 'session/load' }) }, { dir: '<', m: rpc({ id: 3, error: { code: -32002, message: 'Session not found: x' } }) }]);
  const r = start(adapter(e, s), request(e.cwd, { nativeSessionId: 'x' }));
  assert.equal((await timeout(r.handle.done)).status, 'session_lost');
});

test('a session that only loads: replayed history is not emitted again', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', m: rpc({ id: 1, method: 'initialize' }) }, { dir: '<', m: rpc({ id: 1, result: {} }) },
    { dir: '>', m: rpc({ id: 2, method: 'session/resume' }) }, { dir: '<', m: rpc({ id: 2, error: { code: -32603, message: 'Failed to read session' } }) },
    { dir: '>', m: rpc({ id: 3, method: 'session/load' }) }, chunk('old words', 'old'), { dir: '<', m: rpc({ id: 3, result: {} }) },
    { dir: '>', m: rpc({ id: 9, method: 'session/prompt' }) }, chunk('new words'), result()]);
  const r = start(adapter(e, s), request(e.cwd, { nativeSessionId: S }));
  assert.equal((await timeout(r.handle.done)).status, 'completed');
  assert.equal(r.text(), 'new words');
});

test('quota errors are limit; unknown model is failed', async () => {
  for (const [msg, status] of [['RESOURCE_EXHAUSTED: quota exceeded for Gemini Models', 'limit'], ['Unknown model ID: x', 'failed']] as const) {
    const e = env();
    const s = e.scenario([...head(), { dir: '<', m: rpc({ id: 9, error: { code: -32603, message: msg } }) }]);
    const r = start(adapter(e, s), request(e.cwd));
    assert.equal((await timeout(r.handle.done)).status, status, msg);
  }
});

test('crash mid-answer, half lines, unknown updates, long output', async () => {
  const e = env();
  const big = 'y'.repeat(150 * 1024);
  const s = e.scenario([...head(),
    upd({ sessionUpdate: 'something_new', x: 1 }), { dir: 'raw', l: '{"jsonrpc":"2.0","method":"session/upd' }, { dir: 'raw', l: '[1,2,3]' },
    { dir: '<', m: rpc({ method: 'fs/read_text_file', id: 'q1', params: {} }) }, { dir: '>', m: rpc({ id: 'q1' }) },
    upd({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', title: 'cat big', status: 'in_progress' }),
    upd({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: big } }] }),
    chunk('partial'), { dir: 'exit', code: 2 }]);
  const r = start(adapter(e, s), request(e.cwd));
  const end = await timeout(r.handle.done);
  assert.equal(end.status, 'failed');
  assert.match((end as any).message, /exit code 2/);
  assert.equal(r.text(), 'partial');
  assert.ok(Buffer.byteLength(r.tools('t1').at(-1)!.output!) < 64 * 1024 + 100);
  assert.equal(e.clientLog().find(m => m.id === 'q1')?.error?.code, -32601);
});

test('new images in the folder are emitted after the turn', async () => {
  const e = env();
  fs.writeFileSync(path.join(e.cwd, 'old.png'), PNG);
  const s = e.scenario([...head(), chunk('drawing'), { dir: 'sleep', ms: 50 }, result()]);
  const r = start(adapter(e, s), request(e.cwd), ev => { if (ev.type === 'text') { fs.writeFileSync(path.join(e.cwd, 'cat.png'), PNG); fs.writeFileSync(path.join(e.cwd, 'fake.png'), 'not an image'); } });
  await timeout(r.handle.done);
  assert.deepEqual(r.events.filter(x => x.type === 'image'), [{ type: 'image', path: path.join(e.cwd, 'cat.png') }]);
});

test('status from session/new configOptions; signed out; helpers', async () => {
  const e = env();
  const rec = fs.readFileSync(probe('agy.ndjson'), 'utf8').split('\n');
  const newResult = JSON.parse(rec[3]).m.result;
  const s = e.scenario([{ dir: '>', m: rpc({ id: 1, method: 'initialize' }) }, { dir: '<', m: rpc({ id: 1, result: {} }) },
    { dir: '>', m: rpc({ id: 2, method: 'session/new' }) }, { dir: '<', m: rpc({ id: 2, result: newResult }) },
    { dir: '>', m: rpc({ id: 3, method: 'session/close' }) }, { dir: '<', m: rpc({ id: 3, result: {} }) }]);
  const st = await timeout(createAgyAdapter({ ...e.deps('fake-rpc.ts', s), keyring: null }).status());
  assert.equal(st.signedIn, true);
  assert.equal(st.detail, 'Google AI Pro');
  assert.equal(st.defaultModel, 'auto');
  assert.deepEqual({ ...st.models[0], efforts: [] }, { id: 'auto', label: 'Recommended', efforts: [], defaultEffort: 'high', resolves: 'Gemini 4 Neon', isNew: false });
  assert.ok(st.models.some(m => m.id === 'gemini-4-hydrogen' && m.label === 'Gemini 4 Hydrogen'));
  assert.deepEqual(st.models[0].efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(st.models[0].defaultEffort, 'high');

  const e2 = env();
  const s2 = e2.scenario([{ dir: '>', m: rpc({ id: 1, method: 'initialize' }) }, { dir: '<', m: rpc({ id: 1, result: {} }) },
    { dir: '>', m: rpc({ id: 2, method: 'session/new' }) }, { dir: '<', m: rpc({ id: 2, error: { code: -32000, message: 'Authentication required' } }) }]);
  const st2 = await timeout(createAgyAdapter({ ...e2.deps('fake-rpc.ts', s2), keyring: null }).status());
  assert.equal(st2.signedIn, false);
  assert.equal(st2.detail, 'Not signed in');

  assert.deepEqual(agyModels(undefined), { models: [], defaultModel: null, aliases: {} });
  assert.deepEqual(acpMcp([{ name: 'b', command: 'blender-mcp', args: ['-x'], env: { A: '1' } }, { name: 'w', url: 'https://x', headers: { H: 'v' } }]),
    [{ name: 'b', command: 'blender-mcp', args: ['-x'], env: [{ name: 'A', value: '1' }] }, { type: 'http', name: 'w', url: 'https://x', headers: [{ name: 'H', value: 'v' }] }]);
});

test('agy usage --json becomes limit windows', () => {
  const out = { command: { data: { groups: [
    { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.9794323444366455, reset_time: '2026-12-24T11:22:39Z' }, { window: '5h', remaining_fraction: 0.9181360602378845, reset_time: '2026-12-17T16:22:39Z' }] },
    { name: 'Claude and GPT models', buckets: [{ window: 'weekly', remaining_fraction: 1 }] }] } } };
  assert.deepEqual(agyLimits(out), [
    { label: 'Gemini Models: Weekly', usedPercent: 2.1, resetsAt: Date.parse('2026-12-24T11:22:39Z') / 1000 },
    { label: 'Gemini Models: 5 hours', usedPercent: 8.2, resetsAt: Date.parse('2026-12-17T16:22:39Z') / 1000 },
    { label: 'Claude and GPT models: Weekly', usedPercent: 0, resetsAt: null }]);
  assert.deepEqual(agyLimits('nonsense'), []);
});

test('bypass: permission answered allow at once, no approval event, tools reported; read-only still refuses edits', async () => {
  const e = env();
  const r = start(adapter(e, e.scenario(probe('agy.ndjson'))), request(e.cwd, { bypass: true }));
  assert.equal((await timeout(r.handle.done)).status, 'completed');
  assert.equal(r.approvals().length, 0);
  assert.deepEqual(answer(e, '1'), { outcome: { outcome: 'selected', optionId: 'allow' } });
  assert.equal(r.tools('call_15942821433951999697').at(-1)!.status, 'done');
  const e2 = env();
  const s2 = e2.scenario([...head(), permission('p1', { toolCallId: 'a', kind: 'edit', title: 'File a.txt', locations: [{ path: path.join(e2.cwd, 'a.txt') }] }), { dir: '>', m: rpc({ id: 'p1' }) }, result()]);
  const r2 = start(adapter(e2, s2), request(e2.cwd, { writable: false, bypass: true }));
  await timeout(r2.handle.done);
  assert.equal(answer(e2, 'p1').outcome.optionId, 'deny');
});

test('an image agy saves in its brain folder reaches the turn once, also when also saved in the folder; its link leaves the text', async () => {
  const e = env();
  const brain = path.join(e.home, '.gemini', 'antigravity-cli', 'brain', S);
  const img = path.join(brain, 'small_lighthouse_night_1797515350476.jpg');
  const url = `file://${img.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:')}`;
  const s = e.scenario([...head(), chunk('Made it: '), chunk(`[small_lighthouse_night.jpg](${url.slice(0, 20)}`), chunk(`${url.slice(20)}) and a copy [lighthouse.jpg](file://${path.join(e.cwd, 'lighthouse.jpg').replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:')}).`), { dir: 'sleep', ms: 50 }, result()]);
  const r = start(adapter(e, s), request(e.cwd), ev => {
    if (ev.type === 'text' && !fs.existsSync(img)) { fs.mkdirSync(brain, { recursive: true }); fs.writeFileSync(img, JPEG); fs.writeFileSync(path.join(e.cwd, 'lighthouse.jpg'), JPEG); fs.writeFileSync(path.join(brain, 'notes.png'), 'text, not an image'); }
  });
  assert.equal((await timeout(r.handle.done)).status, 'completed');
  assert.deepEqual(r.events.filter(x => x.type === 'image'), [{ type: 'image', path: path.join(e.cwd, 'lighthouse.jpg') }], 'the same picture once, the folder copy first');
  assert.equal(r.text(), 'Made it: small_lighthouse_night.jpg and a copy lighthouse.jpg.');
});

test('only the brain copy: staged in the turn folder', async () => {
  const e = env();
  const brain = path.join(e.home, '.gemini', 'antigravity-cli', 'brain', S);
  const s = e.scenario([...head(), chunk('ok'), { dir: 'sleep', ms: 50 }, result()]);
  const r = start(adapter(e, s), request(e.cwd), ev => { if (ev.type === 'text') { fs.mkdirSync(brain, { recursive: true }); fs.writeFileSync(path.join(brain, 'x.jpg'), JPEG); } });
  await timeout(r.handle.done);
  assert.deepEqual(r.events.filter(x => x.type === 'image'), [{ type: 'image', path: path.join(e.stateDir, 'turns', 't1', 'images', 'x.jpg') }]);
});

test('a refused command is "refused", not "failed"; Claude and GPT models through Google are left out', async () => {
  const e = env();
  const s = e.scenario([...head(),
    upd({ sessionUpdate: 'tool_call', toolCallId: 'c1', kind: 'execute', title: 'touch refused.txt', status: 'pending' }),
    permission('p1', { toolCallId: 'c1', kind: 'execute', title: 'touch refused.txt', rawInput: { CommandLine: 'touch refused.txt' } }), { dir: '>', m: rpc({ id: 'p1' }) },
    upd({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'failed' }), result()]);
  const r = start(adapter(e, s), request(e.cwd), (ev, h) => { if (ev.type === 'approval') h.respond(ev.id, false); });
  await timeout(r.handle.done);
  assert.equal(r.tools('c1').at(-1)!.status, 'refused');
  const rec = fs.readFileSync(probe('agy.ndjson'), 'utf8').split('\n');
  const ids = agyModels(JSON.parse(rec[3]).m.result.configOptions).models.map(m => m.id);
  assert.ok(!ids.some(id => /claude|gpt/.test(id)), ids.join(' '));
  assert.ok(ids.includes('gemini-4-hydrogen'));
});

test('reads in the folder pass, reads without a location ask, only one-time grants are given', async () => {
  const e = env();
  const always = { sessionId: S, options: [{ optionId: 'ok-always', name: 'Always', kind: 'allow_always' }, { optionId: 'no-always', name: 'Never', kind: 'reject_always' }] };
  const s = e.scenario([...head(),
    permission('p1', { toolCallId: 'a', kind: 'read', title: 'a.txt', locations: [{ path: path.join(e.cwd, 'a.txt') }] }), { dir: '>', m: rpc({ id: 'p1' }) },
    permission('p2', { toolCallId: 'b', kind: 'search', title: 'grep secret' }), { dir: '>', m: rpc({ id: 'p2' }) },
    { dir: '<', m: rpc({ method: 'session/request_permission', id: 'p3', params: { ...always, toolCall: { toolCallId: 'c', kind: 'execute', title: 'ls' } } }) }, { dir: '>', m: rpc({ id: 'p3' }) },
    result()]);
  const asked: string[] = [];
  const r = start(adapter(e, s), request(e.cwd), (ev, h) => { asked.push(ev.type === 'approval' ? ev.title : ''); if (ev.type === 'approval') h.respond(ev.id, true); });
  await timeout(r.handle.done);
  assert.equal(answer(e, 'p1').outcome.optionId, 'allow', 'in the folder: no question');
  assert.deepEqual(r.approvals().map(a => a.title), ['grep secret', 'ls']);
  assert.equal(answer(e, 'p2').outcome.optionId, 'allow');
  assert.deepEqual(answer(e, 'p3'), { outcome: { outcome: 'cancelled' } }, 'no "always" grant, even when allowed');
});

test('malformed locations and search words that leave the folder ask; plain ones stay free', async () => {
  const e = env();
  const inside = path.join(e.cwd, 'a.txt');
  const s = e.scenario([...head(),
    permission('p1', { toolCallId: 'a', kind: 'read', title: 'bad', locations: [{ path: inside }, { path: 42 }] }), { dir: '>', m: rpc({ id: 'p1' }) },
    permission('p2', { toolCallId: 'b', kind: 'edit', title: 'bad2', locations: [{ path: inside }, {}] }), { dir: '>', m: rpc({ id: 'p2' }) },
    permission('p3', { toolCallId: 'c', kind: 'search', title: 'grep up', locations: [{ path: e.cwd }], rawInput: { Pattern: 'x', Include: '../../.gemini/**' } }), { dir: '>', m: rpc({ id: 'p3' }) },
    permission('p4', { toolCallId: 'd', kind: 'search', title: 'grep ok', locations: [{ path: e.cwd }], rawInput: { Pattern: 'hello', Include: '*.txt' } }), { dir: '>', m: rpc({ id: 'p4' }) },
    permission('p5', { toolCallId: 'e', kind: 'read', title: 'not a list', locations: { path: inside } }), { dir: '>', m: rpc({ id: 'p5' }) },
    result()]);
  const asked: string[] = [];
  const r = start(adapter(e, s), request(e.cwd), (ev, h) => { if (ev.type === 'approval') { asked.push(ev.title); h.respond(ev.id, false); } });
  assert.equal((await timeout(r.handle.done)).status, 'completed');
  assert.deepEqual(asked, ['bad', 'bad2', 'grep up', 'not a list']);
  assert.equal(answer(e, 'p4').outcome.optionId, 'allow');
});

test('the runner\'s own team tools need no approval; the same names from another server do', async () => {
  for (const [tool, asked, option] of [['mcp_aiws_colleague_assign', 0, 'allow'], ['mcp_aiws_colleague_assign_plan', 0, 'allow'], ['mcp_other_assign_plan', 1, 'deny']] as const) {
    const e = env();
    const s = e.scenario([...head(), permission('p1', { toolCallId: 'c1', title: `Run ${tool}`, kind: 'other' }), { dir: '>', m: rpc({ id: 'p1' }) }, result()]);
    const r = start(adapter(e, s), request(e.cwd), (ev, h) => { if (ev.type === 'approval') h.respond(ev.id, false); });
    await timeout(r.handle.done);
    assert.equal(r.approvals().length, asked, tool);
    assert.deepEqual(answer(e, 'p1'), { outcome: { outcome: 'selected', optionId: option } }, tool);
  }
});
