import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import type { Snapshot } from '../src/contract.ts';
import { apply, makeRunner, openStream, removeHome, waitFor } from './helpers.ts';
import type { Ev, TestRunner } from './helpers.ts';

const homes: string[] = [];
after(() => { for (const h of homes) removeHome(h); });

async function runner(cfg: Parameters<typeof makeRunner>[0] = {}): Promise<TestRunner> {
  const t = await makeRunner(cfg);
  homes.push(t.home);
  return t;
}

const plain = (msgs: Map<string, any>) => [...msgs.values()].map((m) => ({ id: m.id, author: m.author, text: m.text, thinking: m.thinking, status: m.status, tools: m.tools, files: m.files }));

test('GET /about: the version, the database schema and the start of this process', async () => {
  const before = Date.now();
  const t = await runner();
  try {
    const r = await t.api('GET', '/about');
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.body).sort(), ['schema', 'started', 'version']);
    assert.equal(r.body.version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    assert.ok(Number.isInteger(r.body.schema) && r.body.schema > 0);
    assert.ok(r.body.started >= before && r.body.started <= Date.now());
    assert.equal((await t.api('POST', '/about', {})).status, 404);
  } finally { await t.close(); }
});

describe('the stream', () => {
  test('a page reload during a running turn: snapshot plus stream loses and duplicates nothing', async () => {
    const t = await runner({ mergeMs: 20 });
    try {
      const c = await t.conversation();
      const text = 'Grüße 😀 '.repeat(40);
      await t.post(c.id, `{{chunk:1}}{{think:hmm}}{{tool:ls}}{{text:${text}}}{{image}}`);
      // Reload many times while the turn runs: each "page" takes a snapshot, then streams from its cursor.
      const pages: { snap: Snapshot; events: Ev[]; close: () => void }[] = [];
      while (true) {
        const snap = (await t.api('GET', `/conversations/${c.id}`)).body as Snapshot;
        const s = await openStream(t.base, c.id, snap.cursor);
        pages.push({ snap, events: s.events, close: () => s.close() });
        if (!snap.conversation.busy) break;
        await new Promise((r) => setTimeout(r, 15 + Math.random() * 30));
      }
      assert.ok(pages.length > 5, `only ${pages.length} reloads happened during the turn`);
      const final = await t.idle(c.id);
      const want = plain(new Map(final.messages.map((m) => [m.id, m])));
      assert.equal(final.messages[1].text, text);
      for (const [i, p] of pages.entries()) {
        await waitFor(() => p.events.some((e) => e.event === 'conversation' && !e.data.busy) || !p.snap.conversation.busy, `page ${i} to see the end`);
        assert.deepEqual(plain(apply(p.snap, p.events)), want, `page ${i}`);
        const seqs = p.events.map((e) => e.id);
        assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'in order');
        assert.equal(new Set(seqs).size, seqs.length, 'no event twice');
        assert.ok(seqs.every((s) => s > p.snap.cursor), 'nothing the snapshot already holds');
        p.close();
      }
    } finally { await t.close(); }
  });

  test('a reconnect with Last-Event-ID from inside the removed deltas gets the final message', async () => {
    const t = await runner({ mergeMs: 10 });
    try {
      const c = await t.conversation();
      const snap = (await t.api('GET', `/conversations/${c.id}`)).body as Snapshot;
      const s1 = await openStream(t.base, c.id, snap.cursor);
      await t.post(c.id, `{{chunk:1}}{{text:${'abcdefghij'.repeat(10)}}}{{wait:300}}`);
      await s1.waitFor((e, all) => all.filter((x) => x.event === 'text').length >= 3, 'a few deltas');
      s1.close();
      const lastSeen = s1.events[s1.events.length - 1].id;
      await t.idle(c.id);
      const s2 = await openStream(t.base, c.id, 0, { lastEventId: lastSeen });
      await s2.waitFor((e) => e.event === 'conversation' && !e.data.busy, 'end');
      assert.ok(s2.events.every((e) => e.id > lastSeen));
      assert.ok(!s2.events.some((e) => e.event === 'text'), 'the remaining deltas were folded into the final message');
      const shown = apply(snap, [...s1.events, ...s2.events]);
      const final = (await t.api('GET', `/conversations/${c.id}`)).body as Snapshot;
      assert.deepEqual(plain(shown), plain(new Map(final.messages.map((m) => [m.id, m]))));
      s2.close();
    } finally { await t.close(); }
  });

  test('a browser that stops reading is cut off, the runner carries on, and it can resume', async () => {
    const t = await runner({ maxStreamBuffer: 64 * 1024, streamStallMs: 300, mergeMs: 5 });
    try {
      const c = await t.conversation();
      const stuck = await openStream(t.base, c.id, 0, { paused: true });
      await waitFor(() => t.runner.engine.subscriberCount(c.id) === 1, 'subscribed');
      await t.post(c.id, '{{flood:4000}}');
      await waitFor(() => t.runner.engine.subscriberCount(c.id) === 0, 'the stuck reader to be dropped', 20_000);
      const snap = await t.idle(c.id);
      assert.equal(snap.messages[1].status, 'done');
      assert.equal(snap.messages[1].text.length, 4_000 * 1000);
      stuck.close();
      const fresh = await openStream(t.base, c.id, 0);
      const ev = await fresh.waitFor((e) => e.event === 'message' && e.data.author === 'claude' && e.data.status === 'done', 'final message', 20_000);
      assert.equal(ev.data.text.length, 4_000 * 1000);
      fresh.close();
      const other = await t.conversation();
      await t.post(other.id, 'still alive?');
      assert.equal((await t.idle(other.id)).messages[1].text, 'ok from claude');
    } finally { await t.close(); }
  });

  test('keep-alive comments, the /live prefix, 404 for unknown conversations', async () => {
    const t = await runner({ keepaliveMs: 50 });
    try {
      const c = await t.conversation();
      const s = await openStream(t.base, c.id, 0);
      await waitFor(() => s.comments.includes(': keepalive'), 'keepalive');
      s.close();
      const status = await new Promise<number>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: Number(new URL(t.base).port), path: `/live/test/conversations/${c.id}/events` }, (res) => {
          resolve(res.statusCode ?? 0);
          req.destroy();
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(status, 200, 'nginx may pass the public path');
      assert.equal((await openStream(t.base, 'nope', 0)).res!.statusCode, 404);
    } finally { await t.close(); }
  });
});

describe('stream lifetime', () => {
  test('every stream ends after its lifetime, even while events flow; coming back with the cursor loses nothing', async () => {
    const t = await runner({ streamMaxMs: 300, mergeMs: 10 });
    try {
      const c = await t.conversation();
      const snap = (await t.api('GET', `/conversations/${c.id}`)).body as Snapshot;
      const seen: Ev[] = [];
      let cursor = snap.cursor;
      await t.post(c.id, `{{chunk:1}}{{text:${'x'.repeat(150)}}}`);
      const t0 = Date.now();
      let streams = 0;
      while (true) {
        const s = await openStream(t.base, c.id, cursor);
        streams++;
        const opened = Date.now();
        await waitFor(() => s.closed, 'the runner to end the stream', 3000);
        assert.ok(Date.now() - opened < 1500, 'ended by its lifetime');
        seen.push(...s.events);
        if (s.events.length) cursor = s.events[s.events.length - 1].id;
        if (seen.some((e) => e.event === 'conversation' && !e.data.busy)) break;
        assert.ok(Date.now() - t0 < 20_000);
      }
      assert.ok(streams >= 2, `the answer spanned ${streams} streams`);
      const final = (await t.api('GET', `/conversations/${c.id}`)).body as Snapshot;
      assert.deepEqual(plain(apply(snap, seen)), plain(new Map(final.messages.map((m) => [m.id, m]))));
    } finally { await t.close(); }
  });
});

describe('conversations', () => {
  test('create, list newest first, search titles and text, archive, patch, delete (409 while busy)', async () => {
    const t = await runner();
    try {
      const a = await t.conversation({ title: 'Garden' });
      await new Promise((r) => setTimeout(r, 5));
      const b = await t.conversation();
      assert.equal(b.title, 'New conversation');
      assert.equal(b.mode, 'solo');
      assert.deepEqual(b.participants, [{ provider: 'claude', model: 'claude-fake-1', effort: null }]);
      await t.post(b.id, 'Tomatoes need sun');
      await t.idle(b.id);
      const list = (await t.api('GET', '/conversations')).body.conversations;
      assert.deepEqual(list.map((x: any) => x.id), [b.id, a.id]);
      assert.equal(list[0].title, 'Tomatoes need sun', 'the first message names an untitled conversation');
      assert.deepEqual((await t.api('GET', '/conversations?q=tomato')).body.conversations.map((x: any) => x.id), [b.id]);
      assert.deepEqual((await t.api('GET', '/conversations?q=garden')).body.conversations.map((x: any) => x.id), [a.id]);
      assert.deepEqual((await t.api('GET', '/conversations?q=ok%20from')).body.conversations.map((x: any) => x.id), [b.id], 'AI text is searched too');
      await t.api('PATCH', `/conversations/${a.id}`, { archived: true });
      assert.deepEqual((await t.api('GET', '/conversations?archived=0')).body.conversations.map((x: any) => x.id), [b.id]);
      assert.deepEqual((await t.api('GET', '/conversations?archived=1')).body.conversations.map((x: any) => x.id), [a.id]);
      const p = await t.api('PATCH', `/conversations/${a.id}`, { participants: [{ provider: 'gemini', model: 'g2', effort: 'high' }, { provider: 'claude' }] });
      assert.deepEqual(p.body.participants, [{ provider: 'gemini', model: 'g2', effort: 'high' }, { provider: 'claude', model: 'claude-fake-1', effort: null }]);
      for (const bad of [[], [{ provider: 'x' }], [{ provider: 'claude' }, { provider: 'claude' }], [1, 2, 3, 4]]) {
        assert.equal((await t.api('PATCH', `/conversations/${a.id}`, { participants: bad })).status, 400);
      }
      await t.post(b.id, '{{hang}}');
      const del = await t.api('DELETE', `/conversations/${b.id}`);
      assert.equal(del.status, 409);
      await t.api('POST', `/conversations/${b.id}/stop`);
      await t.idle(b.id);
      assert.equal((await t.api('DELETE', `/conversations/${b.id}`)).status, 204);
      assert.equal((await t.api('GET', `/conversations/${b.id}`)).status, 404);
      assert.ok(!existsSync(join(t.home, 'work', b.id)), 'its folder is gone');
    } finally { await t.close(); }
  });

  test('bad input: JSON, empty text, unknown routes, oversized bodies', async () => {
    const t = await runner();
    try {
      const c = await t.conversation();
      const bad = await t.api('POST', `/conversations/${c.id}/messages`, Buffer.from('{nope'), { 'content-type': 'application/json' });
      assert.equal(bad.status, 400);
      assert.equal(bad.body.error.code, 'bad_json');
      assert.equal((await t.post(c.id, '   ')).status, 400);
      assert.equal((await t.api('POST', `/conversations/${c.id}/messages`, { text: 5 })).status, 400);
      assert.equal((await t.api('GET', '/nothing')).status, 404);
      assert.equal((await t.api('POST', '/conversations/nope/messages', { text: 'x' })).status, 404);
      assert.equal((await t.api('GET', '/conversations/%E0%A4%A')).status, 400);
      const huge = await t.api('POST', `/conversations/${c.id}/messages`, Buffer.from(JSON.stringify({ text: 'x'.repeat(1_100_000) })));
      assert.equal(huge.status, 413);
      assert.equal((await t.api('GET', `/conversations/${c.id}`)).body.messages.length, 0);
    } finally { await t.close(); }
  });

  test('POST /state/refresh asks every CLI again', async () => {
    const t = await runner();
    try {
      t.fake('gemini').signedIn = false;
      const r = await t.api('POST', '/state/refresh');
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.providers.map((p: any) => [p.id, p.signedIn]), [['claude', true], ['chatgpt', true], ['gemini', false]]);
    } finally { await t.close(); }
  });
});
