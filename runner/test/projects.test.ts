// Projects in the engine: the working folder, one writing turn per folder, /fs busy, bypass, migration.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { MIGRATIONS, SCHEMA_VERSION, Store } from '../src/store.ts';
import { makeRunner, openStream, removeHome, tempHome, waitFor } from './helpers.ts';
import type { TestRunner } from './helpers.ts';

const homes: string[] = [];
after(() => { for (const h of homes) removeHome(h); });

async function runner(): Promise<TestRunner> {
  const t = await makeRunner();
  homes.push(t.home);
  for (const p of ['site', 'other']) assert.equal((await t.api('POST', '/projects', { name: p })).status, 200);
  return t;
}

const status = async (t: TestRunner, id: string, i = 1) => (await t.api('GET', `/conversations/${id}`)).body.messages[i]?.status;

describe('working folder', () => {
  test('a project conversation works in the project folder; its own folder otherwise', async () => {
    const t = await runner();
    try {
      const a = await t.conversation({ project: 'site' });
      const b = await t.conversation();
      await t.post(a.id, 'x');
      await t.post(b.id, 'y');
      await t.idle(a.id);
      await t.idle(b.id);
      const [ra, rb] = t.fake('claude').requests;
      assert.equal(ra.cwd, join(t.home, 'projects', 'site'));
      assert.equal(rb.cwd, join(t.home, 'work', b.id));
      assert.equal(ra.writable, true);
      assert.equal(ra.bypass, false);
    } finally { await t.close(); }
  });

  test('project can change only before the first message', async () => {
    const t = await runner();
    try {
      const c = await t.conversation();
      assert.equal((await t.api('PATCH', `/conversations/${c.id}`, { project: 'site' })).body.project, 'site');
      assert.equal((await t.api('PATCH', `/conversations/${c.id}`, { project: 'nope' })).status, 400);
      await t.post(c.id, 'hi');
      await t.idle(c.id);
      const r = await t.api('PATCH', `/conversations/${c.id}`, { project: 'other' });
      assert.equal(r.status, 409);
      assert.equal(r.body.error.code, 'has_messages');
      assert.equal((await t.api('PATCH', `/conversations/${c.id}`, { project: 'site', title: 'same' })).status, 200, 'the same project is no change');
      // Deleting a project conversation leaves the project's files alone.
      writeFileSync(join(t.home, 'projects', 'site', 'keep.txt'), 'k');
      assert.equal((await t.api('DELETE', `/conversations/${c.id}`)).status, 204);
      assert.equal((await t.api('GET', '/fs/text?path=projects/site/keep.txt')).body.text, 'k');
    } finally { await t.close(); }
  });

  test('image requests in a project land in the project; the prompt line stays neutral', async () => {
    const t = await runner();
    try {
      const c = await t.conversation({ project: 'site' });
      await t.post(c.id, 'a fox in the snow {{image}}', { image: 'chatgpt' });
      const snap = await t.idle(c.id);
      const f = snap.messages[1].files[0];
      assert.ok(f, 'the image became a file');
      assert.equal((await t.api('GET', `/fs/file?path=projects/site/${encodeURIComponent(f.name)}`)).headers['content-type'], 'image/png');
      const p = t.fake('chatgpt').requests[0].prompt;
      assert.ok(p.includes('[User]: a fox in the snow {{image}}'), 'the owner\'s words, unchanged');
      assert.ok(p.endsWith('\n\n(Image request: make exactly one image for the newest message from User, then reply in one or two sentences.)'));
    } finally { await t.close(); }
  });
});

describe('one writing turn per folder', () => {
  test('a second conversation in the same project queues; another project does not wait', async () => {
    const t = await runner();
    try {
      const a = await t.conversation({ project: 'site' });
      const b = await t.conversation({ project: 'site' });
      const c = await t.conversation({ project: 'other' });
      await t.post(a.id, '{{hang}}');
      await t.post(b.id, 'second');
      await t.post(c.id, '{{hang}}');
      await waitFor(async () => (await status(t, c.id)) === 'running', 'the other project to run');
      assert.equal(await status(t, a.id), 'running');
      assert.equal(await status(t, b.id), 'queued');
      assert.equal((await t.api('GET', `/conversations/${b.id}`)).body.messages[1].note, 'Starts when the answer that is working in the same folder has finished.');
      assert.equal(t.fakes.reduce((n, f) => n + f.running, 0), 2);
      await t.api('POST', `/conversations/${a.id}/stop`);
      await t.idle(b.id);
      assert.equal(await status(t, b.id), 'done');
      await t.api('POST', `/conversations/${c.id}/stop`);
      await t.idle(c.id);
    } finally { await t.close(); }
  });

  test('/fs changes are 409 busy while an AI writes in that project; reading goes on; other projects are free', async () => {
    const t = await runner();
    try {
      writeFileSync(join(t.home, 'projects', 'site', 'a.txt'), 'a');
      const c = await t.conversation({ project: 'site' });
      await t.post(c.id, '{{hang}}');
      await waitFor(async () => (await status(t, c.id)) === 'running', 'running');
      const changes: [string, string, unknown, Record<string, string>?][] = [
        ['POST', '/fs/folder', { path: 'projects/site/new' }],
        ['POST', '/fs/move', { path: 'projects/site/a.txt', name: 'b.txt' }],
        ['POST', '/fs/move', { paths: ['projects/site/a.txt'], to: 'projects/other' }],
        ['POST', '/fs/copy', { paths: ['projects/other'], to: 'projects/site' }],
        ['POST', '/fs/trash', { paths: ['projects/site/a.txt'] }],
        ['PUT', '/fs/text?path=projects/site/n.txt', { text: 'x', version: null }],
        ['POST', '/fs/upload?path=projects/site', Buffer.from('x'), { 'x-filename': 'u.txt' }],
      ];
      for (const [m, path, body, headers] of changes) {
        const r = await t.api(m, path, body, headers);
        assert.equal(r.status, 409, `${m} ${path}`);
        assert.equal(r.body.error.code, 'busy');
      }
      assert.equal((await t.api('GET', '/fs/text?path=projects/site/a.txt')).body.text, 'a');
      assert.equal((await t.api('GET', '/fs?path=projects/site')).status, 200);
      assert.equal((await t.api('POST', '/fs/folder', { path: 'projects/other/free' })).status, 200);
      // An attachment may still be chosen: it waits in private staging, the running AI cannot see it.
      const draft = await t.api('POST', `/conversations/${c.id}/files`, Buffer.from('DRAFT'), { 'x-filename': 'a.txt' });
      assert.equal(draft.status, 200);
      assert.deepEqual(readdirSync(join(t.home, 'projects', 'site')).sort(), ['a.txt'], 'nothing new in the project while the other AI writes');
      assert.equal(readFileSync(join(t.home, 'projects', 'site', 'a.txt'), 'utf8'), 'a');
      await t.api('POST', `/conversations/${c.id}/stop`);
      await t.idle(c.id);
      assert.equal((await t.api('POST', '/fs/folder', { path: 'projects/site/new' })).status, 200);
      // A conversation's own folder is busy the same way.
      const own = await t.conversation();
      await t.post(own.id, '{{hang}}');
      await waitFor(async () => (await status(t, own.id)) === 'running', 'running');
      assert.equal((await t.api('POST', '/fs/folder', { path: `conversations/${own.id}/x` })).status, 409);
      await t.api('POST', `/conversations/${own.id}/stop`);
      await t.idle(own.id);
    } finally { await t.close(); }
  });
});

describe('bypass', () => {
  test('passed to the adapter at the start of a turn', async () => {
    const t = await runner();
    try {
      const c = await t.conversation({ bypass: true });
      assert.equal(c.bypass, true);
      await t.post(c.id, 'go');
      await t.idle(c.id);
      assert.equal(t.fake('claude').requests[0].bypass, true);
      assert.equal((await t.api('POST', '/conversations', { bypass: 'yes' })).status, 400);
    } finally { await t.close(); }
  });

  test('switched on during a turn: the waiting question is allowed now, the adapter asks no more; off again asks', async () => {
    const t = await runner();
    try {
      const c = await t.conversation();
      const s = await openStream(t.base, c.id, 0);
      await t.post(c.id, '{{approval:first}}{{wait:300}}{{approval:second}}{{wait:400}}{{approval:third}}');
      const first = await s.waitFor((e) => e.event === 'approval' && e.data.title === 'first' && e.data.state === 'pending');
      const p = await t.api('PATCH', `/conversations/${c.id}`, { bypass: true });
      assert.equal(p.status, 200, 'bypass can be switched while busy');
      await s.waitFor((e) => e.event === 'approval' && e.data.id === first.data.id && e.data.state === 'allowed', 'first allowed');
      await s.waitFor((e) => e.event === 'tool' && e.data.tool.title === 'second' && e.data.tool.status === 'done', 'second ran without a question');
      await t.api('PATCH', `/conversations/${c.id}`, { bypass: false });
      const third = await s.waitFor((e) => e.event === 'approval' && e.data.title === 'third', 'third');
      assert.equal(third.data.state, 'pending', 'off again: the live turn asks');
      await t.api('POST', `/approvals/${third.data.id}`, { allow: false });
      const snap = await t.idle(c.id);
      assert.equal(snap.messages[1].text, 'allowedallowedrefused');
      assert.deepEqual(snap.approvals.map((a) => [a.title, a.state]), [['first', 'allowed'], ['third', 'refused']]);
      s.close();
    } finally { await t.close(); }
  });

  test('switched off during a turn that started in bypass: the next question asks', async () => {
    const t = await runner();
    try {
      const c = await t.conversation({ bypass: true });
      const s = await openStream(t.base, c.id, 0);
      await t.post(c.id, '{{approval:quiet}}{{wait:400}}{{approval:loud}}');
      await s.waitFor((e) => e.event === 'tool' && e.data.tool.title === 'quiet', 'the first ran in bypass');
      assert.equal((await t.api('PATCH', `/conversations/${c.id}`, { bypass: false })).status, 200);
      const loud = await s.waitFor((e) => e.event === 'approval' && e.data.title === 'loud', 'a question', 3000);
      assert.equal(loud.data.state, 'pending');
      await t.api('POST', `/approvals/${loud.data.id}`, { allow: false });
      await t.idle(c.id);
      s.close();
    } finally { await t.close(); }
  });
});

describe('renaming and deleting a project', () => {
  const all3 = { participants: [{ provider: 'claude' }, { provider: 'chatgpt' }, { provider: 'gemini' }] };
  const req = (t: TestRunner, p: 'claude' | 'chatgpt' | 'gemini') => t.fake(p).requests[t.fake(p).requests.length - 1];

  test('rename: folder, rows, files and trash follow; folder-bound CLIs start over, codex is told once', async () => {
    const t = await runner();
    try {
      const c = await t.conversation({ project: 'site', ...all3 });
      const f = await t.api('POST', `/conversations/${c.id}/files`, Buffer.from('notes'), { 'x-filename': 'notes.txt' });
      writeFileSync(join(t.home, 'projects', 'site', 'old.txt'), 'o');
      const tr = (await t.api('POST', '/fs/trash', { paths: ['projects/site/old.txt'] })).body.entries[0];
      await t.post(c.id, '@claude @chatgpt @gemini hi', { files: [f.body.id] });
      await t.idle(c.id);
      const before = { chatgpt: t.runner.store.getSession(c.id, 'chatgpt').sessionId };
      assert.ok(before.chatgpt);
      assert.equal((await t.api('PATCH', '/projects/site', { name: 'other' })).status, 409, 'a taken name');
      assert.equal((await t.api('PATCH', '/projects/site', { name: '../x' })).status, 400);
      assert.equal((await t.api('PATCH', '/projects/nope', { name: 'x' })).status, 404);
      const r = await t.api('PATCH', '/projects/site', { name: 'web' });
      assert.deepEqual([r.status, r.body.name, r.body.conversations], [200, 'web', 1]);
      assert.equal((await t.api('GET', `/conversations/${c.id}`)).body.conversation.project, 'web');
      assert.equal((await t.api('GET', `/files/${f.body.id}`)).body.toString(), 'notes', 'attachments follow');
      assert.equal((await t.api('GET', '/fs/text?path=projects/web/notes.txt')).body.text, 'notes');
      assert.equal((await t.api('GET', '/fs/trash')).body.entries[0].from, 'projects/web');
      await t.post(c.id, '@claude @chatgpt @gemini again');
      await t.idle(c.id);
      const webDir = join(t.home, 'projects', 'web');
      for (const p of ['claude', 'gemini'] as const) {
        assert.equal(req(t, p).nativeSessionId, null, `${p} starts a new session`);
        assert.match(req(t, p).prompt, /^Conversation title: /);
        assert.equal(req(t, p).cwd, webDir);
      }
      const g = req(t, 'chatgpt');
      assert.equal(g.nativeSessionId, before.chatgpt, 'codex keeps its thread');
      assert.ok(g.prompt.startsWith(`(Your working folder moved. It was ${join(t.home, 'projects', 'site')} and is now ${webDir}, the current directory.`));
      await t.post(c.id, '@chatgpt once more');
      await t.idle(c.id);
      assert.ok(!req(t, 'chatgpt').prompt.includes('folder moved'), 'told once');
      const back = await t.api('POST', '/fs/restore', { ids: [tr.id] });
      assert.equal(back.body.entries[0].path, 'projects/web/old.txt');
    } finally { await t.close(); }
  });

  test('delete: to the trash; its conversations stay readable but answer no_project; restore brings them back', async () => {
    const t = await runner();
    try {
      const c = await t.conversation({ project: 'site', title: 'Keep me' });
      await t.post(c.id, 'hello');
      await t.idle(c.id);
      assert.equal((await t.api('DELETE', '/projects/site')).status, 204);
      assert.ok(!(await t.api('GET', '/projects')).body.projects.some((p: any) => p.name === 'site'));
      const snap = await t.api('GET', `/conversations/${c.id}`);
      assert.deepEqual([snap.status, snap.body.messages.length, snap.body.conversation.project], [200, 2, 'site']);
      const p = await t.post(c.id, 'more');
      assert.deepEqual([p.status, p.body.error.code], [409, 'no_project']);
      assert.match(p.body.error.message, /in the trash/);
      assert.equal((await t.api('POST', `/conversations/${c.id}/files`, Buffer.from('x'), { 'x-filename': 'x' })).body.error.code, 'no_project');
      const entry = (await t.api('GET', '/fs/trash')).body.entries.find((e: any) => e.from === 'projects');
      assert.deepEqual([entry.name, entry.kind], ['site', 'folder']);
      // A new project with the same name does not pick up the old conversations.
      await t.api('POST', '/projects', { name: 'site' });
      assert.equal((await t.post(c.id, 'more')).body.error.code, 'no_project');
      const r = await t.api('POST', '/fs/restore', { ids: [entry.id] });
      assert.equal(r.body.entries[0].path, 'projects/site (2)', 'restoring never overwrites');
      assert.equal((await t.api('GET', `/conversations/${c.id}`)).body.conversation.project, 'site (2)');
      assert.equal((await t.post(c.id, 'back')).status, 202);
      await t.idle(c.id);
      assert.equal(req(t, 'claude').cwd, join(t.home, 'projects', 'site (2)'));
      assert.equal(req(t, 'claude').nativeSessionId, null, 'it came back in another folder');
    } finally { await t.close(); }
  });

  test('a conversation whose project is in the trash may move to its own folder or another project', async () => {
    const t = await runner();
    try {
      const c = await t.conversation({ project: 'site' });
      await t.post(c.id, 'hello');
      await t.idle(c.id);
      assert.equal((await t.api('PATCH', `/conversations/${c.id}`, { project: 'other' })).body.error.code, 'has_messages', 'not while its project exists');
      await t.api('DELETE', '/projects/site');
      const r = await t.api('PATCH', `/conversations/${c.id}`, { project: null });
      assert.deepEqual([r.status, r.body.project], [200, null]);
      assert.equal((await t.post(c.id, 'own folder now')).status, 202);
      await t.idle(c.id);
      assert.equal(req(t, 'claude').cwd, join(t.home, 'work', c.id));
      assert.equal((await t.api('GET', '/projects')).body.projects.find((p: any) => p.name === 'other').conversations, 0);
    } finally { await t.close(); }
  });

  test('rename and delete are refused with 409 busy while an AI works there', async () => {
    const t = await runner();
    try {
      const c = await t.conversation({ project: 'site' });
      await t.post(c.id, '{{hang}}');
      await waitFor(async () => (await status(t, c.id)) === 'running', 'running');
      for (const [m, body] of [['PATCH', { name: 'x' }], ['DELETE', undefined]] as const) {
        const r = await t.api(m, '/projects/site', body);
        assert.deepEqual([r.status, r.body.error.code], [409, 'busy'], m);
      }
      assert.equal((await t.api('PATCH', '/projects/other', { name: 'free' })).status, 200, 'another project is free');
      await t.api('POST', `/conversations/${c.id}/stop`);
      await t.idle(c.id);
      assert.equal((await t.api('PATCH', '/projects/site', { name: 'x' })).status, 200);
    } finally { await t.close(); }
  });
});

test('migration: a version 1 database gets projects, bypass, file roots and the trash, keeping its data', () => {
  const home = tempHome();
  homes.push(home);
  const file = join(home, 'v1.db');
  const db = new DatabaseSync(file);
  db.prepare('CREATE TABLE schema_version (version INTEGER NOT NULL)').run();
  for (const stmt of MIGRATIONS[0].split(';')) if (stmt.trim()) db.prepare(stmt).run();
  db.prepare('INSERT INTO schema_version (version) VALUES (1)').run();
  db.prepare(`INSERT INTO conversations (id, title, mode, rounds, participants, archived, created_at, updated_at)
    VALUES ('c1', 'old', 'solo', 1, '[{"provider":"claude","model":"","effort":null}]', 0, 1, 1)`).run();
  db.prepare(`INSERT INTO messages (id, conversation_id, author, model, text, status, created_at) VALUES ('m1', 'c1', 'user', NULL, 'hello', 'done', 1)`).run();
  db.prepare(`INSERT INTO files (id, conversation_id, message_id, name, mime, size, created_at) VALUES ('f1', 'c1', 'm1', 'a.txt', 'text/plain', 1, 1)`).run();
  db.close();
  const s = new Store(file);
  try {
    assert.equal(s.schemaVersion(), SCHEMA_VERSION);
    const c = s.getConversation('c1')!;
    assert.equal(c.project, null);
    assert.equal(c.bypass, false);
    assert.equal(s.getMessage('m1')!.text, 'hello');
    assert.equal(s.getFile('f1')!.root, 'conversations/c1');
    assert.deepEqual(s.listTrash(), []);
  } finally { s.close(); }
  const again = new Store(file);
  assert.equal(again.schemaVersion(), SCHEMA_VERSION);
  again.close();
});

test('an attachment stays private until the turn that sends it owns the folder; unsent drafts go after a day', async () => {
  const t = await runner();
  try {
    const dir = join(t.home, 'projects', 'site');
    const a = await t.conversation({ project: 'site' });
    const b = await t.conversation({ project: 'site' });
    await t.post(a.id, '{{hang}}');
    await waitFor(async () => (await status(t, a.id)) === 'running', 'A writes');
    const f = await t.api('POST', `/conversations/${b.id}/files`, Buffer.from('PLAN'), { 'x-filename': 'plan.txt' });
    assert.deepEqual(readdirSync(dir), [], 'not visible to the running AI');
    await t.post(b.id, 'read the plan', { files: [f.body.id] });
    assert.equal(await status(t, b.id), 'queued');
    assert.deepEqual(readdirSync(dir), [], 'still not: B does not own the folder yet');
    await t.api('POST', `/conversations/${a.id}/stop`);
    await t.idle(b.id);
    assert.equal(readFileSync(join(dir, 'plan.txt'), 'utf8'), 'PLAN', 'placed when B started');
    const req = t.fake('claude').requests.find((r) => r.prompt.includes('read the plan'))!;
    assert.deepEqual(req.attachments, [join(dir, 'plan.txt')]);
    // A draft never sent: gone after a day.
    const d = await t.api('POST', `/conversations/${b.id}/files`, Buffer.from('DRAFT'), { 'x-filename': 'draft.txt' });
    const eng = t.runner.engine;
    const real = eng.now;
    eng.now = () => real() + 25 * 3600 * 1000;
    eng.sweepStaging();
    eng.now = real;
    assert.equal((await t.api('GET', `/files/${d.body.id}`)).status, 404);
    assert.deepEqual(readdirSync(join(t.home, 'data', 'staging', b.id)), []);
  } finally { await t.close(); }
});
