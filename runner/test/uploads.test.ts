// Uploads in pieces: exact offsets, size checks, the same placing rules as a normal upload, limits,
// busy folders, a restart in the middle, and leftovers that run out.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { makeRunner, removeHome, tempHome, waitFor } from './helpers.ts';
import type { TestRunner } from './helpers.ts';

const homes: string[] = [];
after(() => { for (const h of homes) removeHome(h); });

async function runner(home?: string): Promise<TestRunner> {
  const t = await makeRunner({}, home);
  if (!home) homes.push(t.home);
  if (!(await t.api('GET', '/projects')).body.projects.length) await t.api('POST', '/projects', { name: 'site' });
  return t;
}
const chunks = (t: TestRunner) => readdirSync(join(t.home, 'data', 'tmp')).filter((n) => n.startsWith('chunk-'));
const put = (t: TestRunner, id: string, offset: number | string, data: string, headers: Record<string, string> = {}) =>
  t.api('PUT', `/fs/upload/${id}?offset=${offset}`, Buffer.from(data), headers);

test('pieces must follow on exactly; the file lands only at finish, like a normal upload', async () => {
  const t = await runner();
  try {
    const dir = join(t.home, 'projects', 'site');
    writeFileSync(join(dir, 'big.bin'), 'OLD');
    const s = await t.api('POST', '/fs/upload/start', { path: 'projects/site', name: 'big.bin', size: 10 });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    const id = s.body.id;
    assert.deepEqual(readdirSync(dir), ['big.bin'], 'nothing is reserved by name');
    assert.deepEqual((await put(t, id, 0, 'abcd')).body, { offset: 4 });
    const again = await put(t, id, 0, 'abcd');
    assert.deepEqual([again.status, again.body.error.code, again.body.offset], [409, 'offset', 4]);
    assert.deepEqual([(await put(t, id, 9, 'x')).status, (await put(t, id, 'x', 'x')).status], [409, 409]);
    const early = await t.api('POST', `/fs/upload/${id}/finish`);
    assert.deepEqual([early.status, early.body.offset], [409, 4]);
    const past = await put(t, id, 4, 'efghijKLM');
    assert.equal(past.status, 413, 'more than the size given at the start');
    assert.deepEqual((await put(t, id, 4, 'efghij')).body, { offset: 10 }, 'a refused piece left nothing behind');
    const f = await t.api('POST', `/fs/upload/${id}/finish`);
    assert.deepEqual([f.status, f.body.name, f.body.path], [200, 'big (2).bin', 'projects/site/big (2).bin']);
    assert.equal(readFileSync(join(dir, 'big (2).bin'), 'utf8'), 'abcdefghij');
    assert.equal(readFileSync(join(dir, 'big.bin'), 'utf8'), 'OLD', 'never overwrites');
    assert.deepEqual(chunks(t), [], 'the pieces are gone');
    assert.equal((await t.api('POST', `/fs/upload/${id}/finish`)).status, 404);
    // A folder upload in pieces, and an empty file.
    const s2 = (await t.api('POST', '/fs/upload/start', { path: 'projects/site', name: 'photos/a.txt', size: 0 })).body.id;
    assert.equal((await t.api('POST', `/fs/upload/${s2}/finish`)).body.path, 'projects/site/photos/a.txt');
  } finally { await t.close(); }
});

test('refused at the start: outside paths, sizes over 2 GB, more than 20 unfinished; pieces over 90 MB', async () => {
  const t = await runner();
  try {
    assert.equal((await t.api('POST', '/fs/upload/start', { path: '../data', name: 'x', size: 1 })).status, 403);
    assert.equal((await t.api('POST', '/fs/upload/start', { path: 'projects/site', name: 'x', size: 3 * 1024 ** 3 })).status, 413);
    assert.equal((await t.api('POST', '/fs/upload/start', { path: 'projects/site', name: '', size: 1 })).status, 400);
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) ids.push((await t.api('POST', '/fs/upload/start', { path: 'projects/site', name: `f${i}`, size: 200 * 1024 * 1024 })).body.id);
    assert.equal((await t.api('POST', '/fs/upload/start', { path: 'projects/site', name: 'one-more', size: 1 })).status, 429);
    const big = await t.api('PUT', `/fs/upload/${ids[0]}?offset=0`, Buffer.alloc(1), { 'content-length': String(91 * 1024 * 1024) }).catch(() => ({ status: 413 }));
    assert.equal(big.status, 413);
    assert.equal((await t.api('DELETE', `/fs/upload/${ids[0]}`)).status, 204);
    assert.equal((await t.api('POST', '/fs/upload/start', { path: 'projects/site', name: 'now', size: 1 })).status, 200, 'a cancelled one frees a place');
    assert.equal((await put(t, 'not-an-id', 0, 'x')).status, 404);
    assert.equal((await put(t, '../../etc/passwd', 0, 'x')).status, 404);
  } finally { await t.close(); }
});

test('while an AI writes in the folder: no start, no finish; the pieces wait', async () => {
  const t = await runner();
  try {
    const id = (await t.api('POST', '/fs/upload/start', { path: 'projects/site', name: 'w.txt', size: 2 })).body.id;
    await put(t, id, 0, 'ok');
    const c = await t.conversation({ project: 'site' });
    await t.post(c.id, '{{hang}}');
    await waitFor(async () => (await t.api('GET', `/conversations/${c.id}`)).body.messages[1]?.status === 'running', 'running');
    assert.equal((await t.api('POST', '/fs/upload/start', { path: 'projects/site', name: 'x', size: 1 })).body.error.code, 'busy');
    assert.equal((await t.api('POST', `/fs/upload/${id}/finish`)).body.error.code, 'busy');
    await t.api('POST', `/conversations/${c.id}/stop`);
    await t.idle(c.id);
    assert.equal((await t.api('POST', `/fs/upload/${id}/finish`)).body.name, 'w.txt');
  } finally { await t.close(); }
});

test('an upload goes on after a restart; leftovers older than 24 h are removed at start and daily', async () => {
  const home = tempHome();
  homes.push(home);
  let t = await runner(home);
  const keep = (await t.api('POST', '/fs/upload/start', { path: 'projects/site', name: 'keep.txt', size: 6 })).body.id;
  await put(t, keep, 0, 'abc');
  const stale = (await t.api('POST', '/fs/upload/start', { path: 'projects/site', name: 'stale.txt', size: 6 })).body.id;
  await t.close();
  const meta = join(home, 'data', 'tmp', `chunk-${stale}.json`);
  writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, 'utf8')), createdAt: Date.now() - 25 * 3600 * 1000 }));
  writeFileSync(join(home, 'data', 'tmp', 'chunk-00000000-0000-0000-0000-000000000000.part'), 'orphan');
  t = await runner(home);
  try {
    assert.deepEqual(chunks(t).sort(), [`chunk-${keep}.json`, `chunk-${keep}.part`], 'the stale one and the orphan went at start');
    assert.deepEqual((await put(t, keep, 3, 'def')).body, { offset: 6 });
    assert.equal((await t.api('POST', `/fs/upload/${keep}/finish`)).body.name, 'keep.txt');
    const later = (await t.api('POST', '/fs/upload/start', { path: 'projects/site', name: 'later.txt', size: 1 })).body.id;
    const up = t.runner.engine.uploads;
    up.now = () => Date.now() + 25 * 3600 * 1000; // a day later
    assert.equal(up.sweep(), 1);
    assert.equal((await put(t, later, 0, 'x')).status, 404);
  } finally { await t.close(); }
});

test('an attachment in pieces: a draft of its conversation until it is sent, then in the folder', async () => {
  const t = await runner();
  try {
    const c = await t.conversation();
    const start = (body: any) => t.api('POST', '/fs/upload/start', body);
    assert.equal((await start({ conversation: 'nope', name: 'x', size: 1 })).status, 404);
    assert.equal((await start({ conversation: c.id, path: 'projects/site', name: 'x', size: 1 })).status, 400);
    assert.equal((await start({ conversation: c.id, name: 'x', size: 3 * 1024 ** 3 })).status, 413);
    const id = (await start({ conversation: c.id, name: '../data set.csv', size: 6, type: 'text/csv' })).body.id;
    await put(t, id, 0, 'a,b');
    await put(t, id, 3, '\n1,');
    const f = await t.api('POST', `/fs/upload/${id}/finish`);
    assert.equal(f.status, 200, JSON.stringify(f.body));
    assert.deepEqual([f.body.name.includes('/'), f.body.size], [false, 6]);
    assert.deepEqual(chunks(t), []);
    await t.post(c.id, 'look', { files: [f.body.id] });
    const s = await t.idle(c.id);
    assert.deepEqual(s.messages[0].files.map((x: any) => x.id), [f.body.id]);
    assert.equal(readFileSync(join(t.runner.engine.rootDir(t.runner.store.getConversation(c.id)!), f.body.name), 'utf8'), 'a,b\n1,');
    // The conversation went while its file was arriving.
    const gone = (await start({ conversation: c.id, name: 'y', size: 1 })).body.id;
    await put(t, gone, 0, 'y');
    await t.api('DELETE', `/conversations/${c.id}`);
    assert.equal((await t.api('POST', `/fs/upload/${gone}/finish`)).status, 404);
  } finally { await t.close(); }
});

test('no upload starts that would fill the disk', async () => {
  const t = await runner();
  try {
    t.runner.engine.uploads.free = () => 2.5 * 1024 ** 3;
    const start = (size: number) => t.api('POST', '/fs/upload/start', { path: 'projects/site', name: 'x', size });
    assert.deepEqual([(await start(1024 ** 3)).status, (await start(1024 ** 2)).status], [507, 200]);
  } finally { await t.close(); }
});
