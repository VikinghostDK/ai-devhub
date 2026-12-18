// The engine's side of models and replies: the exact model, a retired model replaced, a turn with no
// written reply, pictures from the adapters' turn folders, and the daily provider refresh.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { TINY_PNG } from '../src/fake-adapter.ts';
import { makeRunner, openStream, removeHome, waitFor } from './helpers.ts';
import type { TestRunner } from './helpers.ts';

const homes: string[] = [];
after(() => { for (const h of homes) removeHome(h); });
async function runner(cfg: Record<string, unknown> = {}): Promise<TestRunner> {
  const t = await makeRunner(cfg as any);
  homes.push(t.home);
  return t;
}
const NOTE = 'Claude Old 1 was retired; Claude New 2 answered instead.';

test('a retired model: the note goes into the message, and a participant fixed on it moves to the new one', async () => {
  const t = await runner();
  try {
    const c = await t.conversation({ participants: [{ provider: 'claude', model: 'claude-old-1' }] });
    const s = await openStream(t.base, c.id, 0);
    await t.post(c.id, `{{model:claude-new-2|note=${NOTE}}}`);
    const snap = await t.idle(c.id);
    assert.deepEqual([snap.messages[1].status, snap.messages[1].model, snap.messages[1].note], ['done', 'claude-new-2', NOTE], 'a done message may have a note');
    assert.equal(snap.conversation.participants[0].model, 'claude-new-2');
    await s.waitFor((e) => e.event === 'conversation' && e.data.participants?.[0]?.model === 'claude-new-2', 'the conversation event');
    s.close();
    await t.post(c.id, 'again');
    await t.idle(c.id);
    assert.equal(t.fake('claude').requests[1].model, 'claude-new-2', 'the next turn asks for the new one');
  } finally { await t.close(); }
});

test('"auto" and a family stay as they are; the exact model is still recorded', async () => {
  const t = await runner();
  try {
    for (const model of ['auto', 'opus']) {
      const c = await t.conversation({ participants: [{ provider: 'claude', model }] });
      await t.post(c.id, `{{model:claude-new-2|note=${NOTE}}}`);
      const snap = await t.idle(c.id);
      assert.deepEqual([snap.conversation.participants[0].model, snap.messages[1].model, snap.messages[1].note], [model, 'claude-new-2', NOTE], model);
    }
  } finally { await t.close(); }
});

test('done with no written reply says so, with or without tools; a picture is a reply', async () => {
  const t = await runner();
  try {
    const c = await t.conversation();
    for (const [text, note] of [['{{silent}}', 'The AI gave no written reply.'], ['{{silent}}{{tool:ls}}', 'The AI gave no written reply.'], ['{{silent}}{{image}}', null], ['hello', null]] as const) {
      await t.post(c.id, text);
      const snap = await t.idle(c.id);
      const m = snap.messages[snap.messages.length - 1];
      assert.deepEqual([m.status, m.note], ['done', note], text);
    }
  } finally { await t.close(); }
});

test('pictures the adapters copied into a turn folder under the state folder become files', async () => {
  const t = await runner();
  try {
    const dir = join(t.home, 'state', 'turns', 'turn-1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'ig_0001.png'), TINY_PNG);
    const c = await t.conversation();
    await t.post(c.id, `{{imagepath:${join(dir, 'ig_0001.png')}}}`);
    const snap = await t.idle(c.id);
    assert.deepEqual(snap.messages[1].files.map((f) => [f.name, f.mime]), [['ig_0001.png', 'image/png']]);
    assert.equal((await t.api('GET', `/files/${snap.messages[1].files[0].id}`)).headers['content-type'], 'image/png');
  } finally { await t.close(); }
});

test('the providers are asked again daily, but never while a turn runs or waits', async () => {
  const t = await runner({ refreshMs: 40 });
  try {
    const f = t.fake('claude');
    await waitFor(() => f.statusCalls >= 2, 'a refresh');
    const c = await t.conversation();
    await t.post(c.id, '{{hang}}');
    await waitFor(async () => (await t.api('GET', `/conversations/${c.id}`)).body.messages[1]?.status === 'running', 'running');
    const during = f.statusCalls;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(f.statusCalls, during, 'not while a turn runs');
    await t.api('POST', `/conversations/${c.id}/stop`);
    await t.idle(c.id);
    await waitFor(() => f.statusCalls > during, 'once it is quiet again');
  } finally { await t.close(); }
});
