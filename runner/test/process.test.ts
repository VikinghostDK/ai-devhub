// The runner as a real process (`node src/main.ts`, AIWS_FAKE=1): killed in the middle of a turn,
// stopped with SIGTERM, and listening on a unix socket.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Snapshot } from '../src/contract.ts';
import { apply, call, openStream, removeHome, tempHome, waitFor } from './helpers.ts';
import type { Ev } from './helpers.ts';

const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');
const homes: string[] = [];
const children: ChildProcess[] = [];
after(() => {
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
  for (const h of homes) removeHome(h);
});

function start(home: string, extra: Record<string, string> = {}): Promise<{ child: ChildProcess; base: string; exited: Promise<number | null> }> {
  return new Promise((resolve, reject) => {
    const env: Record<string, string> = { ...process.env as Record<string, string>, AIWS_CATEGORY: 'test', AIWS_HOME: home, AIWS_FAKE: '1', ...extra };
    if (!extra.AIWS_SOCKET) env.AIWS_PORT = '0';
    const child = spawn(process.execPath, [MAIN], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
    let out = '';
    let err = '';
    child.stderr!.on('data', (d) => { err += d; });
    child.stdout!.on('data', (d) => {
      out += d;
      const line = out.split('\n').find((l) => l.startsWith('{"listening"'));
      if (line) resolve({ child, base: JSON.parse(line).listening, exited });
    });
    child.on('exit', (code) => reject(new Error(`runner exited (${code}) before listening: ${err}`)));
  });
}

test('killed in the middle of a turn: nothing shown is lost, nothing is repeated, nothing is replayed', async () => {
  const home = tempHome();
  homes.push(home);
  const r1 = await start(home);
  const conv = (await call(r1.base, 'POST', '/conversations', {})).body;
  const snap1 = (await call(r1.base, 'GET', `/conversations/${conv.id}`)).body as Snapshot;
  const s1 = await openStream(r1.base, conv.id, snap1.cursor);
  const text = 'Kill me softly 😀 '.repeat(30);
  assert.equal((await call(r1.base, 'POST', `/conversations/${conv.id}/messages`, { text: `{{chunk:1}}{{text:${text}}}` })).status, 202);
  await s1.waitFor((e, all) => all.filter((x) => x.event === 'text').map((x) => x.data.delta).join('').length >= 60, 'some text shown');
  r1.child.kill('SIGKILL');
  await r1.exited;
  await waitFor(() => s1.closed, 'stream to drop');
  const shownEvents: Ev[] = [...s1.events];
  const shown = apply(snap1, shownEvents);
  const aiId = [...shown.values()].find((m) => m.author === 'claude')!.id;
  const shownText = shown.get(aiId)!.text;
  assert.ok(shownText.length >= 60 && shownText.length < text.length, `killed mid-turn (${shownText.length} of ${text.length} shown)`);

  const r2 = await start(home);
  try {
    // The page reconnects where it left off.
    const lastId = shownEvents[shownEvents.length - 1].id;
    const s2 = await openStream(r2.base, conv.id, 0, { lastEventId: lastId });
    await s2.waitFor((e) => e.event === 'message' && e.data.id === aiId, 'final message after restart');
    const after = apply(snap1, [...shownEvents, ...s2.events]);
    const msg = after.get(aiId)!;
    assert.equal(msg.status, 'interrupted');
    assert.ok(msg.text.startsWith(shownText), 'everything shown is still there');
    assert.ok(text.startsWith(msg.text), 'and nothing is doubled');
    // A fresh page load agrees.
    const snap2 = (await call(r2.base, 'GET', `/conversations/${conv.id}`)).body as Snapshot;
    assert.equal(snap2.messages.find((m) => m.id === aiId)!.text, msg.text);
    assert.equal(snap2.conversation.busy, false);
    assert.equal(snap2.messages.length, 2);
    await new Promise((r) => setTimeout(r, 300));
    const snap3 = (await call(r2.base, 'GET', `/conversations/${conv.id}`)).body as Snapshot;
    assert.equal(snap3.messages.length, 2, 'the turn was not run again');
    assert.equal(snap3.messages[1].status, 'interrupted');
    s2.close();
    // The conversation goes on.
    assert.equal((await call(r2.base, 'POST', `/conversations/${conv.id}/messages`, { text: 'still there?' })).status, 202);
    await waitFor(async () => (await call(r2.base, 'GET', `/conversations/${conv.id}`)).body.messages[3]?.status === 'done', 'next answer');
  } finally {
    r2.child.kill('SIGKILL');
    await r2.exited;
  }
});

test('killed during a pending approval: the approval expires and cannot be answered', async () => {
  const home = tempHome();
  homes.push(home);
  const r1 = await start(home);
  const conv = (await call(r1.base, 'POST', '/conversations', {})).body;
  const s1 = await openStream(r1.base, conv.id, 0);
  await call(r1.base, 'POST', `/conversations/${conv.id}/messages`, { text: '{{text:let me check}}{{approval:rm -rf build}}' });
  const ap = await s1.waitFor((e) => e.event === 'approval');
  await new Promise((r) => setTimeout(r, 100)); // let the 60 ms merge send the text
  r1.child.kill('SIGKILL');
  await r1.exited;
  const r2 = await start(home);
  try {
    const snap = (await call(r2.base, 'GET', `/conversations/${conv.id}`)).body as Snapshot;
    assert.equal(snap.approvals[0].id, ap.data.id);
    assert.equal(snap.approvals[0].state, 'expired');
    assert.equal(snap.messages[1].status, 'interrupted');
    assert.equal(snap.messages[1].text, 'let me check');
    assert.equal((await call(r2.base, 'POST', `/approvals/${ap.data.id}`, { allow: true })).status, 409);
  } finally {
    r2.child.kill('SIGKILL');
    await r2.exited;
  }
});

test('SIGTERM: turns stop, are marked interrupted, streams close, the process exits within 10 s', { skip: process.platform === 'win32' && 'Windows has no SIGTERM to catch; the same shutdown path is tested in process by engine.test.ts' }, async () => {
  const home = tempHome();
  homes.push(home);
  const r1 = await start(home);
  const conv = (await call(r1.base, 'POST', '/conversations', {})).body;
  const s = await openStream(r1.base, conv.id, 0);
  await call(r1.base, 'POST', `/conversations/${conv.id}/messages`, { text: '{{text:working}}{{hang}}' });
  await s.waitFor((e) => e.event === 'text');
  const t0 = Date.now();
  r1.child.kill('SIGTERM');
  const code = await r1.exited;
  assert.equal(code, 0);
  assert.ok(Date.now() - t0 < 10_000);
  await waitFor(() => s.closed, 'stream closed');
  const final = s.events.find((e) => e.event === 'message' && e.data.author === 'claude' && e.data.status === 'interrupted');
  assert.ok(final, 'the stream was told before it closed');
  const r2 = await start(home);
  try {
    const snap = (await call(r2.base, 'GET', `/conversations/${conv.id}`)).body as Snapshot;
    assert.equal(snap.messages[1].status, 'interrupted');
    assert.match(snap.messages[1].note!, /shut down/);
    assert.equal(snap.messages[1].text, 'working');
  } finally {
    r2.child.kill('SIGKILL');
    await r2.exited;
  }
});

test('listens on a unix socket (mode 0660) and replaces a stale one', { skip: process.platform === 'win32' && 'unix sockets: tested on the server' }, async () => {
  const home = tempHome();
  homes.push(home);
  const sock = join(home, 'runner.sock');
  const r1 = await start(home, { AIWS_SOCKET: sock });
  assert.equal(r1.base, sock);
  assert.equal(statSync(sock).mode & 0o777, 0o660);
  const st = await call(sock, 'GET', '/state');
  assert.equal(st.status, 200);
  assert.equal(st.body.category, 'test');
  r1.child.kill('SIGKILL'); // leaves the socket file behind
  await r1.exited;
  assert.ok(statSync(sock).isSocket());
  const r2 = await start(home, { AIWS_SOCKET: sock });
  try {
    assert.equal((await call(sock, 'GET', '/state')).status, 200);
  } finally {
    r2.child.kill('SIGTERM');
    await r2.exited;
  }
});
