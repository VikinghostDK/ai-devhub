// Messages written while an AI answers: read inside the answer or sent as the next message, once, and never by themselves
// after a stop, a failure, a limit or a restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../src/engine.ts';
import { Store } from '../src/store.ts';
import { createFakeAdapters } from './fake-adapter.ts';
import { apply, makeRunner, openStream, removeHome, waitFor } from './helpers.ts';
import type { TestRunner } from './helpers.ts';

const one = (provider = 'claude') => ({ mode: 'solo', participants: [{ provider, model: `${provider}-fake-1`, effort: null }] });
const three = (mode: string, extra = {}) => ({ mode, participants: ['claude', 'chatgpt', 'gemini'].map((provider) => ({ provider, model: `${provider}-fake-1`, effort: null })), ...extra });
const team = { mode: 'team', members: [
  { role: 'lead', provider: 'claude', model: 'claude-fake-1', effort: null, name: 'Lead' },
  { role: 'coder', provider: 'chatgpt', model: 'chatgpt-fake-1', effort: null, name: 'Coder' },
] };

async function withRunner(fn: (t: TestRunner) => Promise<void>, cfg = {}): Promise<void> {
  const t = await makeRunner({ mergeMs: 1, ...cfg });
  try { await fn(t); } finally { await t.close(); removeHome(t.home); }
}
const snap = async (t: TestRunner, id: string) => (await t.api('GET', `/conversations/${id}`)).body;
const running = (t: TestRunner, id: string, n = 1) => waitFor(async () => {
  const s = await snap(t, id);
  return s.messages.filter((m: any) => m.status === 'running').length >= n && t.fakes.some((f) => f.running) ? s : null;
}, 'an answer to run');
const write = (t: TestRunner, id: string, text: string, when = 'break', extra = {}) => t.post(id, text, { when, ...extra });
const states = (s: any) => s.waiting.map((w: any) => [w.text, w.state]);
const users = (s: any) => s.messages.filter((m: any) => m.author === 'user').map((m: any) => m.text);
const upload = async (t: TestRunner, id: string, name = 'note.txt', text = 'hello') =>
  (await t.api('POST', `/conversations/${id}/files`, Buffer.from(text), { 'content-type': 'text/plain', 'x-filename': encodeURIComponent(name) })).body;

test('read inside the answer: the message stands where it was read, and the answer goes on', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(one());
    await t.post(c.id, 'go {{text:before }}{{listen}}{{text: after}}');
    const s0 = await running(t, c.id);
    const live = await openStream(t.base, c.id, s0.cursor);
    const r = await write(t, c.id, 'also this');
    assert.equal(r.status, 202);
    assert.deepEqual([r.body.message, r.body.waiting.text, r.body.waiting.state, r.body.waiting.note], [undefined, 'also this', 'handed', 'Claude reads this at the next break.']);
    const s = await t.idle(c.id);
    const [, answer, added] = s.messages;
    assert.equal(s.messages.length, 3);
    assert.equal(answer.status, 'done');
    assert.equal(answer.text, 'before [heard: also this] after');
    assert.deepEqual(added.into, { messageId: answer.id, at: 'before '.length });
    assert.equal(answer.into, null);
    assert.deepEqual(s.waiting, []);
    assert.equal(t.fake('claude').requests.length, 1, 'one turn');
    // a page that was there all along ends with the same conversation
    await live.waitFor((e) => e.event === 'conversation' && !e.data.busy);
    assert.deepEqual([...apply(s0, live.events).values()], s.messages);
    assert.deepEqual(live.events.filter((e) => e.event === 'waiting').at(-1)!.data, { waiting: [] });
    live.close();
    // The same AI is not told again; another one is, with the moment it was said.
    await t.post(c.id, 'next');
    await t.idle(c.id);
    assert.equal(t.fake('claude').requests[1].prompt, '[User]: next');
    await t.post(c.id, '@gemini and you?');
    await t.idle(c.id);
    assert.match(t.fake('gemini').requests[0].prompt, /\[User, said while Claude was writing the answer above\]: also this/);
    assert.equal(t.fake('gemini').requests[0].prompt.match(/also this/g)!.length, 2, 'the AI\'s echo and the message');
  });
});

test('without "when" a busy conversation refuses as before; an idle one takes any "when" as a normal message', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(one());
    const r = await write(t, c.id, 'first {{hang}}');
    assert.equal(r.body.message.text, 'first {{hang}}');
    const again = await t.post(c.id, 'second');
    assert.deepEqual([again.status, again.body.error.code], [409, 'busy']);
    assert.equal((await write(t, c.id, 'x', 'later')).status, 400);
    assert.equal((await write(t, c.id, ' ')).status, 400);
    await t.api('POST', `/conversations/${c.id}/stop`);
    assert.deepEqual((await t.idle(c.id)).waiting, []);
  });
});

test('an AI that takes nothing in: what waits is sent after the answer, one by one and in order', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(one('gemini'));
    await t.post(c.id, 'a {{wait:150}}');
    await running(t, c.id);
    const b = await write(t, c.id, 'b {{wait:50}}');
    assert.deepEqual([b.body.waiting.state, b.body.waiting.note], ['waiting', 'Sent when Gemini has finished.']);
    await write(t, c.id, 'c');
    const s = await waitFor(async () => { const x = await snap(t, c.id); return !x.conversation.busy && !x.waiting.length ? x : null; });
    assert.deepEqual(s.messages.map((m: any) => m.author), ['user', 'gemini', 'user', 'gemini', 'user', 'gemini']);
    assert.deepEqual(users(s), ['a {{wait:150}}', 'b {{wait:50}}', 'c']);
    assert.ok(s.messages.every((m: any) => m.into === null && m.status === 'done'));
    assert.deepEqual(t.fake('gemini').requests.map((r) => r.prompt.split('\n').at(-1)), ['[User]: a {{wait:150}}', '[User]: b {{wait:50}}', '[User]: c']);
  });
});

test('a page sees no gap: the conversation stays busy from one message to the next', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(one('gemini'));
    await t.post(c.id, 'a {{wait:60}}');
    const live = await openStream(t.base, c.id, (await running(t, c.id)).cursor);
    await write(t, c.id, 'b');
    await live.waitFor((e) => e.event === 'conversation' && !e.data.busy);
    const at = live.events.findIndex((e) => e.event === 'conversation' && !e.data.busy);
    assert.equal(live.events.slice(0, at).filter((e) => e.event === 'message' && e.data.author === 'gemini' && e.data.status === 'done').length, 2);
    live.close();
  });
});

test('handed over in the moment the answer ends: given back and sent next, once', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(one('chatgpt'));
    await t.post(c.id, 'a {{deaf}}{{wait:100}}');
    await running(t, c.id);
    await write(t, c.id, 'b');
    await write(t, c.id, 'c');
    const s = await waitFor(async () => { const x = await snap(t, c.id); return !x.conversation.busy && !x.waiting.length ? x : null; });
    assert.deepEqual(users(s), ['a {{deaf}}{{wait:100}}', 'b', 'c']);
    // c may be read inside b's answer; b was a message of its own, and nothing came twice
    assert.equal(s.messages.filter((m: any) => m.text === 'b')[0].into, null);
  });
});

test('many messages at any moment of many answers: each is delivered exactly once, in order', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(one());
    await t.post(c.id, 'start {{wait:5}}');
    const sent: string[] = [];
    for (let i = 0; i < 60; i++) {
      const text = `m${i} {{wait:${i % 4}}}`;
      for (;;) {
        const r = await write(t, c.id, text);
        if (r.status === 202) break;
        assert.equal(r.body.error.code, 'too_many');
        await new Promise((r2) => setTimeout(r2, 5));
      }
      sent.push(text);
      await new Promise((r) => setTimeout(r, (i * 7) % 11));
    }
    const s = await waitFor(async () => { const x = await snap(t, c.id); return !x.conversation.busy && !x.waiting.length ? x : null; }, 'all to be answered', 15000);
    assert.deepEqual(users(s), ['start {{wait:5}}', ...sent]);
    const given = t.fake('claude').requests.map((r) => r.prompt).join('\n') + s.messages.filter((m: any) => m.author === 'claude').map((m: any) => m.text).join('\n');
    for (let i = 0; i < 60; i++) assert.equal(given.match(new RegExp(`(?:\\[User\\]|heard): m${i}\\b`, 'g'))?.length, 1, `m${i} reached the AI once`);
  });
});

test('Stop sends nothing: what waits is held, and says why', async () => {
  await withRunner(async (t) => {
    for (const provider of ['claude', 'gemini']) {
      const c = await t.conversation(one(provider));
      await t.post(c.id, 'a {{hang}}');
      await running(t, c.id);
      await write(t, c.id, 'b');
      await write(t, c.id, 'c');
      await t.api('POST', `/conversations/${c.id}/stop`);
      const s = await t.idle(c.id);
      await new Promise((r) => setTimeout(r, 40));
      assert.deepEqual(states(await snap(t, c.id)), [['b', 'held'], ['c', 'held']], provider);
      assert.equal(s.waiting[0].note, 'Not sent: the answer was stopped.');
      assert.equal(s.messages.length, 2);
      // A new message goes on its own; the held ones stay where they are, also when it ends well.
      await t.post(c.id, 'd');
      await t.idle(c.id);
      assert.deepEqual(states(await snap(t, c.id)), [['b', 'held'], ['c', 'held']]);
      // Send on an idle conversation simply sends.
      const id = s.waiting[1].id;
      assert.equal((await t.api('POST', `/conversations/${c.id}/waiting/${id}/send`)).status, 202);
      assert.equal((await t.api('POST', `/conversations/${c.id}/waiting/${id}/send`)).status, 404, 'a second click finds nothing');
      const end = await t.idle(c.id);
      assert.deepEqual(users(end), ['a {{hang}}', 'd', 'c']);
      assert.deepEqual(states(end), [['b', 'held']]);
    }
  });
});

test('a limit, a sign-out and a failure send nothing by themselves', async () => {
  await withRunner(async (t) => {
    for (const [how, note] of [['limit', /Gemini has reached its plan limit/], ['signed_out', /Gemini is signed out/], ['failed', /the answer before it failed/]] as const) {
      const c = await t.conversation(one('gemini'));
      await t.post(c.id, `a {{wait:80}}{{end:${how}}}`);
      await running(t, c.id);
      await write(t, c.id, 'b');
      const s = await t.idle(c.id);
      assert.deepEqual(states(s), [['b', 'held']], how);
      assert.match(s.waiting[0].note, note);
      assert.equal(s.messages.length, 2);
    }
  });
});

test('uncertain whether it was read: held with the reason, and what is behind it too; never sent again by itself', async () => {
  await withRunner(async (t) => {
    for (const end of ['{{end:failed}}', '']) {
      const c = await t.conversation(one());
      await t.post(c.id, `a {{mute}}{{wait:80}}${end}`);
      await running(t, c.id);
      await write(t, c.id, 'b');
      await write(t, c.id, '@gemini c');
      const s = await t.idle(c.id);
      assert.deepEqual(states(s), [['b', 'held'], ['@gemini c', 'held']]);
      assert.match(s.waiting[0].note, /^Not sent again: .*Claude.*may have been read/);
      assert.equal(s.messages.length, 2);
    }
  });
});

test('now: the answer is stopped, keeps what it has, and this message goes first; the others stay behind it', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(one());
    await t.post(c.id, 'a {{text:half}}{{hang}}');
    await waitFor(async () => (await snap(t, c.id)).messages[1].text === 'half');
    await new Promise((r) => setTimeout(r, 20));
    await write(t, c.id, 'b');
    const r = await write(t, c.id, 'c {{wait:30}}', 'now');
    assert.equal(r.status, 202);
    assert.equal(r.body.waiting.note, 'Sent as soon as the answer has stopped.');
    const s = await waitFor(async () => { const x = await snap(t, c.id); return !x.conversation.busy && !x.waiting.length ? x : null; });
    assert.deepEqual([s.messages[1].text, s.messages[1].status], ['half', 'stopped']);
    assert.deepEqual(users(s), ['a {{text:half}}{{hang}}', 'c {{wait:30}}', 'b']);
    assert.equal(s.messages.find((m: any) => m.text.startsWith('c')).into, null);
  });
});

test('Send now on one that waits or that an AI has already, twice and from two pages: sent once', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(one());
    await t.post(c.id, 'a {{hang}}');
    await running(t, c.id);
    const id = (await write(t, c.id, 'b {{hang}}')).body.waiting.id;
    const all = await Promise.all([1, 2, 3].map(() => t.api('POST', `/conversations/${c.id}/waiting/${id}/send`)));
    assert.ok(all.every((r) => r.status === 202 || r.status === 404));
    const s = await waitFor(async () => { const x = await snap(t, c.id); return x.messages.length === 4 && x.messages[3].status === 'running' ? x : null; });
    assert.equal((await t.api('POST', `/conversations/${c.id}/waiting/${id}/send`)).status, 404, 'a late click does not stop its answer');
    assert.deepEqual(users(s), ['a {{hang}}', 'b {{hang}}']);
    assert.equal((await snap(t, c.id)).messages[3].status, 'running');
    await t.api('POST', `/conversations/${c.id}/stop`);
    assert.equal((await t.idle(c.id)).messages.length, 4);
  });
});

test('Send now on one the AI reads at the very moment it is stopped: it still gets an answer of its own', async () => {
  const fakes = createFakeAdapters();
  const claude = fakes[0];
  const run = claude.run.bind(claude);
  let given = '';
  claude.run = (req, emit) => { const h = run(req, emit); return { ...h, say: (id, text, files) => { given = id; h.say!(id, text, files); },
    stop: () => { if (given) emit({ type: 'said', id: given }); h.stop(); } }; };
  await withRunner(async (t) => {
    const c = await t.conversation(one());
    await t.post(c.id, 'a {{hang}}');
    await running(t, c.id);
    const w = (await write(t, c.id, 'b')).body.waiting;
    assert.equal(w.state, 'handed');
    await t.api('POST', `/conversations/${c.id}/waiting/${w.id}/send`);
    const s = await waitFor(async () => { const x = await snap(t, c.id); return !x.conversation.busy && !x.waiting.length ? x : null; });
    assert.deepEqual(s.messages.map((m: any) => [m.author, m.status, m.into]), [['user', 'done', null], ['claude', 'stopped', null], ['user', 'done', null], ['claude', 'done', null]]);
  }, { adapters: fakes });
});

test('Stop after Send now wins: nothing is sent', async () => {
  const fakes = createFakeAdapters();
  // This AI takes a moment to stop.
  const claude = fakes[0];
  const run = claude.run.bind(claude);
  claude.run = (req, emit) => { const h = run(req, emit); return { ...h, stop: () => { setTimeout(() => h.stop(), 80); } }; };
  await withRunner(async (t) => {
    const c = await t.conversation(one());
    await t.post(c.id, 'a {{hang}}');
    await running(t, c.id);
    await write(t, c.id, 'b', 'now');
    await write(t, c.id, 'c', 'now');
    await t.api('POST', `/conversations/${c.id}/stop`);
    const s = await t.idle(c.id);
    assert.deepEqual(states(s), [['b', 'held'], ['c', 'held']]);
    assert.equal(s.messages.length, 2);
  }, { adapters: fakes });
});

test('remove and edit: gone once, its file can be sent again; a handed one stays', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(one('gemini'));
    await t.post(c.id, 'a {{hang}}');
    await running(t, c.id);
    const f = await upload(t, c.id);
    const w = (await write(t, c.id, 'b', 'break', { files: [f.id] })).body.waiting;
    assert.deepEqual(w.files, [f]);
    assert.equal((await write(t, c.id, 'c', 'break', { files: [f.id] })).body.error.code, 'bad_file', 'reserved');
    const gone = await t.api('DELETE', `/conversations/${c.id}/waiting/${w.id}`);
    assert.deepEqual([gone.status, gone.body.waiting.text, gone.body.waiting.files], [200, 'b', [f]]);
    assert.equal((await t.api('DELETE', `/conversations/${c.id}/waiting/${w.id}`)).status, 404);
    assert.equal((await write(t, c.id, 'b2', 'break', { files: [f.id] })).status, 202, 'free again');
    await t.api('POST', `/conversations/${c.id}/stop`);
    await t.idle(c.id);

    const d = await t.conversation(one());
    await t.post(d.id, 'a {{hang}}');
    await running(t, d.id);
    const h = (await write(t, d.id, 'b')).body.waiting;
    const no = await t.api('DELETE', `/conversations/${d.id}/waiting/${h.id}`);
    assert.deepEqual([no.status, no.body.error.code], [409, 'handed']);
    assert.equal((await t.api('DELETE', `/conversations/${c.id}/waiting/${h.id}`)).status, 404, 'another conversation');
    await t.api('POST', `/conversations/${d.id}/stop`);
    await t.idle(d.id);
  });
});

test('at most ten wait', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(one('gemini'));
    await t.post(c.id, 'a {{hang}}');
    await running(t, c.id);
    for (let i = 0; i < 10; i++) assert.equal((await write(t, c.id, `m${i}`)).status, 202);
    for (const when of ['break', 'now']) assert.deepEqual([(await write(t, c.id, 'more', when)).body.error.code], ['too_many']);
    assert.equal((await snap(t, c.id)).messages[1].status, 'running', 'a refused "now" stops nothing');
    await t.api('POST', `/conversations/${c.id}/stop`);
    await t.idle(c.id);
  });
});

test('a file goes into the folder with the message and is not the answer\'s change', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(one());
    await t.post(c.id, 'a {{listen}}{{file:made.txt}}');
    await running(t, c.id);
    const f = await upload(t, c.id);
    await write(t, c.id, 'see this', 'break', { files: [f.id] });
    const s = await t.idle(c.id);
    assert.equal(s.messages[1].text, '[heard: see this\n(attached files: note.txt) +1 file]');
    assert.deepEqual(s.messages[2].files.map((x: any) => x.id), [f.id]);
    assert.equal(readFileSync(join(t.home, 'work', c.id, 'note.txt'), 'utf8'), 'hello');
    if (process.platform !== 'win32') {
      const { reviews } = (await t.api('GET', `/conversations/${c.id}/changes`)).body;
      assert.deepEqual(reviews[0].files.map((x: any) => x.path), ['made.txt']);
    }
  });
});

test('a picture, "@name" and "/skill" wait for the end, and what is behind them too', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(one());
    await t.post(c.id, 'a {{hang}}');
    await running(t, c.id);
    const first = (await write(t, c.id, '@gemini b')).body.waiting;
    assert.deepEqual([first.state, first.note], ['waiting', 'Sent when Claude has finished.']);
    assert.equal((await write(t, c.id, 'c')).body.waiting.state, 'waiting');
    assert.equal((await write(t, c.id, '/plan d')).body.waiting.state, 'waiting');
    assert.equal((await write(t, c.id, 'e', 'break', { image: 'gemini' })).body.waiting.state, 'waiting');
    await t.api('DELETE', `/conversations/${c.id}/waiting/${first.id}`);
    assert.deepEqual(states(await snap(t, c.id)), [['c', 'handed'], ['/plan d', 'waiting'], ['e', 'waiting']]);
    await t.api('POST', `/conversations/${c.id}/stop`);
    await t.idle(c.id);
  });
});

test('compare and a round: sent when everyone has answered; the last one of a round can take it in', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(three('compare'));
    await t.post(c.id, 'a {{wait:60}}');
    await running(t, c.id);
    const w = (await write(t, c.id, 'b')).body.waiting;
    assert.deepEqual([w.state, w.note], ['waiting', 'Sent when everyone has answered.']);
    const s = await waitFor(async () => { const x = await snap(t, c.id); return !x.conversation.busy && !x.waiting.length ? x : null; });
    assert.deepEqual(s.messages.map((m: any) => m.part + (m.author === 'user' ? '!' : '')), ['answer!', 'separate', 'separate', 'separate', 'merged', 'answer!', 'separate', 'separate', 'separate', 'merged']);

    const r = await t.conversation({ ...three('round'), participants: three('round').participants.slice(0, 2), rounds: 1 });
    await t.post(r.id, 'a {{wait:40}}{{chatgpt|listen}}');
    await running(t, r.id);
    assert.equal((await write(t, r.id, 'b')).body.waiting.state, 'waiting', 'ChatGPT answers after Claude');
    const e = await t.idle(r.id);
    assert.deepEqual(e.messages.map((m: any) => m.author), ['user', 'claude', 'chatgpt', 'user']);
    assert.equal(e.messages[3].into!.messageId, e.messages[2].id);

    // one of a round fails: the rest goes on, but nothing new is sent by itself
    const f = await t.conversation({ ...three('round'), rounds: 1 });
    await t.post(f.id, 'a {{wait:40}}{{claude|end:limit}}');
    await running(t, f.id);
    await write(t, f.id, '@claude b');
    assert.deepEqual(states(await t.idle(f.id)), [['@claude b', 'held']]);
  });
});

test('a team: the lead takes it in, also while a member works; a direct "@member" answer does not', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(team);
    await t.post(c.id, 'a {{assign:coder:<<wait:100>>}}{{listen}}');
    await waitFor(async () => (await snap(t, c.id)).messages.some((m: any) => m.part === 'work' && m.status === 'running'));
    const f = await upload(t, c.id);
    const w = (await write(t, c.id, 'b')).body.waiting;
    assert.deepEqual([w.state, w.note], ['handed', 'Lead reads this at the next break.']);
    const g = (await write(t, c.id, 'c', 'break', { files: [f.id] })).body.waiting;
    assert.equal(g.state, 'waiting', 'the folder is the member\'s just now');
    const s = await t.idle(c.id);
    const lead = s.messages.find((m) => m.part === 'answer' && m.author === 'claude')!;
    assert.deepEqual(s.messages.filter((m) => m.into).map((m) => [m.text, m.into!.messageId]), [['b', lead.id], ['c', lead.id]]);
    assert.equal(s.messages.find((m) => m.part === 'work')!.changed!.length, 0, 'the file is not the member\'s change');

    await t.post(c.id, '@Coder d {{wait:80}}');
    await running(t, c.id);
    assert.equal((await write(t, c.id, 'for the lead')).body.waiting.state, 'waiting');
    const e = await waitFor(async () => { const x = await snap(t, c.id); return !x.conversation.busy && !x.waiting.length ? x : null; });
    assert.deepEqual(e.messages.slice(-2).map((m: any) => [m.author, m.member === null]), [['user', true], ['claude', false]]);
  });
});

test('a team stopped after a message was read: the unfinished work can still be resumed', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(team);
    await t.post(c.id, 'a {{listen}}{{assign:coder:<<first|hang>>}}');
    await running(t, c.id);
    await write(t, c.id, 'b');
    await waitFor(async () => (await snap(t, c.id)).messages.some((m: any) => m.part === 'work' && m.status === 'running'));
    await write(t, c.id, '@Coder held');
    await t.api('POST', `/conversations/${c.id}/stop`);
    const s = await t.idle(c.id);
    assert.equal(s.team.resume!.open, 1);
    assert.equal((await t.api('POST', `/conversations/${c.id}/resume`, { group: s.team.resume!.group })).status, 202);
    const e = await t.idle(c.id);
    assert.equal(e.team.tasks[0].state, 'done');
    assert.deepEqual(states(e), [['@Coder held', 'held']], 'going on with the work sends nothing that was held');
  });
});

test('a session that is gone: the message goes to the second try', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(one());
    await t.post(c.id, 'a');
    await t.idle(c.id);
    await t.post(c.id, 'b {{lost}}{{listen}}');
    await write(t, c.id, 'c');
    const s = await t.idle(c.id);
    assert.deepEqual(users(s), ['a', 'b {{lost}}{{listen}}', 'c']);
    assert.equal(s.messages.filter((m: any) => /heard: c/.test(m.text)).length, 1);
  });
});

test('shutting down and starting again: held, never sent; after a crash one that was handed over says so', async () => {
  const t = await makeRunner({ mergeMs: 1 });
  try {
    const c = await t.conversation(one('gemini'));
    await t.post(c.id, 'a {{hang}}');
    await running(t, c.id);
    const f = await upload(t, c.id);
    await write(t, c.id, 'b', 'break', { files: [f.id] });
    await t.close();
    const t2 = await makeRunner({ mergeMs: 1, now: () => Date.now() + 48 * 3600 * 1000 } as any, t.home);
    try {
      const s = await snap(t2, c.id);
      assert.deepEqual([states(s), s.waiting[0].note], [[['b', 'held']], 'Not sent: the runner restarted before its turn came.']);
      assert.equal(t2.fakes.flatMap((x) => x.requests).length, 0);
      assert.equal((await t2.api('POST', `/conversations/${c.id}/waiting/${s.waiting[0].id}/send`)).status, 202, 'its file is still there');
      assert.equal((await t2.idle(c.id)).messages[2].files.length, 1);
    } finally { await t2.close(); }
  } finally { removeHome(t.home); }

  const home = mkdtempSync(join(tmpdir(), 'aiws-crash-'));
  try {
    const open = () => { const store = new Store(join(home, 'db')); return { store, engine: new Engine({ store, home, category: 'test', adapters: createFakeAdapters() } as any) }; };
    const a = open();
    const c = a.engine.createConversation(one());
    const m = a.engine.postMessage(c.id, { text: 'a' });
    const mk = (text: string, state: 'waiting' | 'handed') => a.store.addWaiting({ id: randomUUID(), conversationId: c.id, text, files: [], image: null, state, note: null, createdAt: 1 });
    mk('b', 'handed'); mk('c', 'waiting');
    const cursor = a.store.maxSeq();
    const b = open();                                     // the first one never got to end anything
    const s = b.engine.snapshot(c.id);
    assert.deepEqual(states(s), [['b', 'held'], ['c', 'held']]);
    assert.match(s.waiting[0].note, /may have been read/);
    assert.ok(b.store.eventsAfter(c.id, cursor).some((e) => e.event === 'waiting'), 'a page that comes back hears of it');
    assert.equal(s.messages[0].id, m.id);
    await b.engine.shutdown(); b.store.close();
    await a.engine.shutdown(); a.store.close();
  } finally { rmSync(home, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }); }
});

test('sent by itself but refused (the members changed, a project is gone): held with that reason', async () => {
  await withRunner(async (t) => {
    const c = await t.conversation(one('gemini'));
    await t.post(c.id, 'a {{wait:60}}');
    await running(t, c.id);
    await write(t, c.id, 'b');
    const busy = t.runner.engine.signins.busy.bind(t.runner.engine.signins);
    t.runner.engine.signins.busy = () => true;
    const s = await t.idle(c.id);
    assert.deepEqual(states(s), [['b', 'held']]);
    assert.match(s.waiting[0].note, /^Not sent: Gemini is signing in or out/);
    assert.equal((await t.api('POST', `/conversations/${c.id}/waiting/${s.waiting[0].id}/send`)).body.error.code, 'signing_in');
    assert.deepEqual(states(await snap(t, c.id)), [['b', 'held']], 'a refused Send keeps it');
    t.runner.engine.signins.busy = busy;

    const p = await t.api('POST', '/projects', { name: 'site' });
    assert.ok(p.status < 300);
    const d = await t.conversation({ ...one('gemini'), project: 'site' });
    await t.post(d.id, 'a {{hang}}');
    await running(t, d.id);
    await write(t, d.id, 'b');
    await t.api('POST', `/conversations/${d.id}/stop`);
    await t.idle(d.id);
    t.runner.engine.deleteProject('site');
    const x = await snap(t, d.id);
    assert.ok((await t.api('POST', `/conversations/${d.id}/waiting/${x.waiting[0].id}/send`)).status >= 400);
    assert.deepEqual(states(await snap(t, d.id)), [['b', 'held']]);
    assert.equal((await t.api('DELETE', `/conversations/${d.id}`)).status, 204);
    assert.equal(t.runner.engine.store.listWaiting(d.id).length, 0);
  });
});
