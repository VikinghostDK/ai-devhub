import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { join } from 'node:path';
import { SCHEMA_VERSION, Store } from '../src/store.ts';
import { removeHome, tempHome } from './helpers.ts';

const home = tempHome();
after(() => removeHome(home));

function conv(store: Store, id = 'c1') {
  store.insertConversation({ id, title: 't', mode: 'solo', rounds: 1, participants: [{ provider: 'claude', model: '', effort: null }], archived: false, createdAt: 1, updatedAt: 1, busy: false });
}

test('store: WAL, a schema version table, and it reopens without migrating twice', () => {
  const file = join(home, 'a.db');
  const s = new Store(file);
  assert.equal(s.journalMode(), 'wal');
  assert.equal(s.schemaVersion(), SCHEMA_VERSION);
  conv(s);
  s.close();
  const again = new Store(file);
  assert.equal(again.schemaVersion(), SCHEMA_VERSION);
  assert.equal(again.getConversation('c1')?.title, 't');
  again.close();
});

test('store: one increasing seq across conversations, kept past deleted rows', () => {
  const s = new Store(join(home, 'b.db'));
  conv(s, 'c1');
  conv(s, 'c2');
  const a = s.addEvent('c1', 'm1', 'text', { messageId: 'm1', delta: 'a' });
  const b = s.addEvent('c2', null, 'conversation', {});
  const c = s.addEvent('c1', 'm1', 'text', { messageId: 'm1', delta: 'b' });
  assert.ok(a.seq < b.seq && b.seq < c.seq);
  s.deleteDeltas('m1');
  assert.equal(s.maxSeq(), c.seq, 'the cursor does not go back when the newest rows are removed');
  const d = s.addEvent('c1', 'm1', 'message', {});
  assert.ok(d.seq > c.seq, 'seq is never reused');
  s.close();
});

test('store: final text lives in messages, deltas are removed, a resume from inside them gets the final event', () => {
  const s = new Store(join(home, 'c.db'));
  conv(s);
  s.insertMessage({ id: 'm1', conversationId: 'c1', author: 'claude', model: null, text: '', thinking: '', tools: [], status: 'running', note: null, createdAt: 1, finishedAt: null });
  const seqs: number[] = [];
  for (const d of ['he', 'll']) seqs.push(s.addEvent('c1', 'm1', 'text', { messageId: 'm1', delta: d }).seq);
  s.addEvent('c1', 'm1', 'thinking', { messageId: 'm1', delta: 'hm' });
  assert.equal(s.getMessage('m1')!.text, 'hell', 'while running, the text is read from its deltas');
  assert.equal(s.listMessages('c1')[0].thinking, 'hm');
  s.materialize('m1', { text: 'o', thinking: '' }); // "o" was buffered and never sent
  s.setMessageStatus('m1', 'done', null, 2);
  assert.equal(s.countDeltas('m1'), 0);
  assert.equal((s.db.prepare("SELECT text FROM messages WHERE id = 'm1'").get() as any).text, 'hello', 'the final text lives in the row');
  const final = s.addEvent('c1', 'm1', 'message', s.getMessage('m1'));
  s.deleteDeltas('m1');
  assert.equal(s.countDeltas('m1'), 0);
  const m = s.getMessage('m1')!;
  assert.equal(m.text, 'hello');
  assert.equal(m.thinking, 'hm');
  const resumed = s.eventsAfter('c1', seqs[0]); // the reader had seen only "he"
  assert.deepEqual(resumed.map((e) => e.event), ['message']);
  assert.equal(resumed[0].seq, final.seq);
  assert.equal((resumed[0].data as any).text, 'hello');
  s.close();
});

test('store: unfinished messages and pending approvals are found for recovery', () => {
  const s = new Store(join(home, 'd.db'));
  conv(s);
  for (const [id, status] of [['a', 'running'], ['b', 'queued'], ['c', 'done']] as const) {
    s.insertMessage({ id, conversationId: 'c1', author: 'claude', model: null, text: '', thinking: '', tools: [], status, note: null, createdAt: 1, finishedAt: null });
  }
  s.insertApproval({ id: 'p', conversationId: 'c1', messageId: 'a', provider: 'claude', kind: 'command', title: 'ls', detail: '', state: 'pending', createdAt: 1, nativeId: 'n' });
  assert.deepEqual(s.unfinishedMessages().map((m) => m.id), ['a', 'b']);
  assert.deepEqual(s.pendingApprovals().map((a) => a.id), ['p']);
  s.close();
});

test('store: native session id and last revision per conversation and AI', () => {
  const s = new Store(join(home, 'e.db'));
  conv(s);
  assert.deepEqual(s.getSession('c1', 'claude'), { sessionId: null, lastRev: 0 });
  s.setSession('c1', 'claude', { sessionId: 'x', lastRev: 4 });
  s.setSession('c1', 'claude', { lastRev: 7 });
  s.setSession('c1', 'gemini', { sessionId: 'g' });
  assert.deepEqual(s.getSession('c1', 'claude'), { sessionId: 'x', lastRev: 7 });
  assert.deepEqual(s.getSession('c1', 'gemini'), { sessionId: 'g', lastRev: 0 });
  s.close();
});

test('store: search escapes LIKE wildcards and deleting a conversation removes its rows', () => {
  const s = new Store(join(home, 'f.db'));
  conv(s, 'c1');
  conv(s, 'c2');
  s.updateConversation('c2', { title: '100% sure' });
  s.insertMessage({ id: 'm', conversationId: 'c1', author: 'user', model: null, text: 'about_x', thinking: '', tools: [], status: 'done', note: null, createdAt: 1, finishedAt: 1 });
  assert.deepEqual(s.listConversations('%', false).map((c) => c.id), ['c2']);
  assert.deepEqual(s.listConversations('abo_t', false).map((c) => c.id), []);
  assert.deepEqual(s.listConversations('ut_x', false).map((c) => c.id), ['c1']);
  s.addEvent('c1', 'm', 'message', {});
  s.deleteConversation('c1');
  assert.equal(s.getMessage('m'), null);
  assert.equal(s.eventsAfter('c1', 0).length, 0);
  s.close();
});
