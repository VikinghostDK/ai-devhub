// Review changes: what an answer changed in its folder, and undoing one file of it.
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import type { ChangeDetail, FileSummary, Review } from '../src/contract.ts';
import { countLines, isSecretName, looksRemote } from '../src/changes.ts';
import { makeRunner, removeHome, waitFor } from './helpers.ts';
import type { TestRunner } from './helpers.ts';

const homes: string[] = [];
after(() => { for (const h of homes) removeHome(h); });

async function withRunner(fn: (t: TestRunner) => Promise<void>): Promise<void> {
  const t = await makeRunner();
  homes.push(t.home);
  try { await fn(t); } finally { await t.close(); }
}
const dirOf = (t: TestRunner, id: string) => join(t.home, 'work', id);
const reviews = async (t: TestRunner, id: string): Promise<Review[]> => (await t.api('GET', `/conversations/${id}/changes`)).body.reviews;
const detailRes = (t: TestRunner, id: string, mid: string, path: string) =>
  t.api('GET', `/conversations/${id}/changes/${mid}?path=${encodeURIComponent(path)}`);
const detail = async (t: TestRunner, id: string, mid: string, path: string): Promise<ChangeDetail> => (await detailRes(t, id, mid, path)).body;
const undo = (t: TestRunner, id: string, mid: string, path: unknown, token: unknown) =>
  t.api('POST', `/conversations/${id}/changes/${mid}/undo`, { path, token });
const brief = (files: FileSummary[]) => files.map((f) => [f.path, f.status]);

// One conversation whose first answer runs the script; before it, prepare() fills its folder.
async function answered(t: TestRunner, script: string, prepare: (dir: string) => void = () => {}, body: unknown = {}) {
  const c = await t.conversation(body);
  const dir = dirOf(t, c.id);
  prepare(dir);
  assert.equal((await t.post(c.id, script)).status, 202);
  await t.idle(c.id);
  return { id: c.id as string, dir, list: await reviews(t, c.id) };
}

describe('counting and rules', () => {
  test('line counts: edits, additions, deletions, a missing last newline; null when too complex', () => {
    const n = (a: string, b: string, steps = 100_000, max = 2000) => countLines(a, b, { steps }, max);
    assert.deepEqual(n('', 'a\nb\n'), { additions: 2, deletions: 0 });
    assert.deepEqual(n('a\nb\n', ''), { additions: 0, deletions: 2 });
    assert.deepEqual(n('a\nb\nc\n', 'a\nx\nc\n'), { additions: 1, deletions: 1 });
    assert.deepEqual(n('a\nb\nc\nd\n', 'b\nc\nx\nd\ne\n'), { additions: 2, deletions: 1 });
    assert.deepEqual(n('a', 'a\n'), { additions: 1, deletions: 1 });
    assert.deepEqual(n('same\n', 'same\n'), { additions: 0, deletions: 0 });
    const many = (p: string) => Array.from({ length: 50 }, (_, i) => `${p}${i}\n`).join('');
    assert.deepEqual(n(many('a'), many('b')), { additions: 50, deletions: 50 });
    assert.equal(n(many('a'), many('b'), 100_000, 20), null);
    assert.equal(n(many('a'), many('b'), 10), null);
  });

  test('secret names, and what counts as remote', () => {
    for (const s of ['.env', '.env.local', 'prod.env', 'server.pem', 'ID_RSA', '.npmrc', 'credentials.json', 'secrets.yaml']) assert.ok(isSecretName(s, false), s);
    for (const s of ['.env.example', 'environment.ts', 'keyboard.ts', 'id_rsa.pub', 'secretary.md']) assert.ok(!isSecretName(s, false), s);
    assert.ok(isSecretName('.ssh', true));
    const tool = (kind: any, title: string, status: any = 'done') => [{ id: 'x', kind, title, status, output: '' }];
    for (const s of ['ssh web uptime', "bash -lc 'rsync -a . web:/srv'", '/usr/bin/scp a web:']) assert.ok(looksRemote(tool('command', s), false), s);
    for (const s of ['ls', 'cat ssh.md', 'npm run ssh-docs', 'ls .ssh/']) assert.ok(!looksRemote(tool('command', s), true), s);
    assert.ok(looksRemote(tool('mcp', 'github: push'), false));
    assert.ok(!looksRemote(tool('command', 'ssh web', 'refused'), true));
  });
});

describe('what an answer changed', () => {
  test('added, modified and deleted against the uncommitted files that were there; the branch; exact shapes', () => withRunner(async (t) => {
    const { id, list } = await answered(t, '{{file:new.txt}}{{file:edit.txt}}{{rm:gone.txt}}', (d) => {
      writeFileSync(join(d, 'edit.txt'), 'draft\nnot committed\n');
      writeFileSync(join(d, 'gone.txt'), 'one\ntwo\n');
      writeFileSync(join(d, 'same.txt'), 'same');
      mkdirSync(join(d, '.git'));
      writeFileSync(join(d, '.git', 'HEAD'), 'ref: refs/heads/feature/x\n');
    });
    const snap = (await t.api('GET', `/conversations/${id}`)).body;
    const mid = snap.messages.at(-1).id;
    const base = { member: null, binary: false, restored: false };
    assert.deepEqual(list, [{
      messageId: mid, branch: 'feature/x', partial: false, remote: false,
      files: [
        { path: 'edit.txt', status: 'modified', additions: 1, deletions: 2, ...base },
        { path: 'gone.txt', status: 'deleted', additions: 0, deletions: 2, ...base },
        { path: 'new.txt', status: 'added', additions: 1, deletions: 0, ...base },
      ],
    }]);
    const d = await detail(t, id, mid, 'edit.txt');
    assert.deepEqual(Object.keys(d).sort(), ['after', 'before', 'canUndo', 'file', 'reason', 'token']);
    assert.deepEqual([d.before, d.after, d.canUndo, d.reason], ['draft\nnot committed\n', 'made by claude', true, null]);
    assert.equal(typeof d.token, 'string');
    assert.equal((await detail(t, id, mid, 'gone.txt')).after, null);
    assert.equal((await detail(t, id, mid, 'new.txt')).before, null);
  }));

  test('nothing changed: no review, unless something remote ran; a failed or stopped answer has one too', () => withRunner(async (t) => {
    assert.deepEqual((await answered(t, 'hello')).list, []);
    const remote = (await answered(t, '{{tool:ssh web uptime}}')).list;
    assert.deepEqual([remote.length, remote[0].remote, remote[0].files], [1, true, []]);
    assert.deepEqual(brief((await answered(t, '{{file:a.txt}}{{end:failed}}')).list[0].files), [['a.txt', 'added']]);
    const c = await t.conversation();
    await t.post(c.id, '{{file:b.txt}}{{hang}}');
    await waitFor(() => existsSync(join(dirOf(t, c.id), 'b.txt')), 'the file');
    await t.api('POST', `/conversations/${c.id}/stop`);
    await t.idle(c.id);
    assert.deepEqual(brief((await reviews(t, c.id))[0].files), [['b.txt', 'added']]);
  }));

  test('an attachment placed for the answer is not one of its changes', () => withRunner(async (t) => {
    const c = await t.conversation();
    const f = await t.api('POST', `/conversations/${c.id}/files`, Buffer.from('mine'), { 'x-filename': 'mine.txt', 'content-type': 'text/plain' });
    await t.post(c.id, '{{file:out.txt}}', { files: [f.body.id] });
    await t.idle(c.id);
    assert.ok(existsSync(join(dirOf(t, c.id), 'mine.txt')));
    assert.deepEqual(brief((await reviews(t, c.id))[0].files), [['out.txt', 'added']]);
  }));

  test('secrets and links are never named or stored; generated folders are left out', () => withRunner(async (t) => {
    const { id, dir, list } = await answered(t, '{{file:.env}}{{file:link.txt}}{{file:ok.txt}}{{file:key.txt}}', (d) => {
      writeFileSync(join(d, '.env'), 'TOKEN=hunter2');
      writeFileSync(join(d, 'key.txt'), '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----\nhunter2\n');
      mkdirSync(join(d, 'node_modules'));
      writeFileSync(join(d, 'target.txt'), 'before');
      symlinkSync('target.txt', join(d, 'link.txt'));
    });
    assert.equal(readFileSync(join(dir, 'target.txt'), 'utf8'), 'made by claude');
    assert.deepEqual(brief(list[0].files), [['ok.txt', 'added'], ['target.txt', 'modified']]);
    assert.equal(list[0].partial, true);
    const stored = JSON.stringify(t.runner.store.db.prepare('SELECT * FROM review_files').all());
    assert.doesNotMatch(stored, /hunter2|\.env|key\.txt|link\.txt/);
    assert.equal((await detailRes(t, id, list[0].messageId, '.env')).status, 404);
  }));

  test('binary files are listed without contents and cannot be undone', () => withRunner(async (t) => {
    const { id, list } = await answered(t, '{{file:pic.bin}}', (d) => writeFileSync(join(d, 'pic.bin'), Buffer.from([1, 0, 2])));
    assert.deepEqual([list[0].files[0].binary, list[0].files[0].additions, list[0].files[0].deletions], [true, null, null]);
    const d = await detail(t, id, list[0].messageId, 'pic.bin');
    assert.deepEqual([d.before, d.after, d.canUndo, d.token], [null, null, false, null]);
    assert.match(d.reason!, /Binary/);
  }));

  test('limits: a large file without its text; a walk cut short invents no additions or deletions', () => withRunner(async (t) => {
    const { limits } = t.runner.engine.changes;
    limits.fileBytes = 20;
    const big = await answered(t, '{{file:big.txt}}', (d) => writeFileSync(join(d, 'big.txt'), 'x'.repeat(100)));
    assert.deepEqual([big.list[0].partial, big.list[0].files[0].status, big.list[0].files[0].additions], [true, 'modified', null]);
    const d = await detail(t, big.id, big.list[0].messageId, 'big.txt');
    assert.deepEqual([d.before, d.after, d.canUndo], [null, null, false]);
    limits.entries = 3;
    const cut = await answered(t, '{{file:new.txt}}{{rm:f1.txt}}', (dir) => { for (let i = 0; i < 6; i++) writeFileSync(join(dir, `f${i}.txt`), 'x'); });
    assert.deepEqual(cut.list, []);
  }));

  test('old reviews go; a deleted conversation takes its reviews along', () => withRunner(async (t) => {
    t.runner.engine.changes.limits.perConversation = 2;
    const c = await t.conversation();
    for (const n of ['1', '2', '3']) { await t.post(c.id, `{{file:${n}.txt}}`); await t.idle(c.id); }
    assert.deepEqual((await reviews(t, c.id)).map((r) => r.files[0].path), ['2.txt', '3.txt']);
    assert.equal((await t.api('DELETE', `/conversations/${c.id}`)).status, 204);
    assert.equal((t.runner.store.db.prepare('SELECT (SELECT COUNT(*) FROM reviews) + (SELECT COUNT(*) FROM review_files) AS n').get() as any).n, 0);
    assert.equal((await t.api('GET', `/conversations/${c.id}/changes`)).status, 404);
  }));

  test('a folder that cannot be read does not stop the answer', () => withRunner(async (t) => {
    (t.runner.engine.changes as any).snapshot = () => { throw new Error('no'); };
    const { id, list } = await answered(t, '{{file:a.txt}}{{text:fine}}');
    assert.deepEqual(list, []);
    const last = (await t.api('GET', `/conversations/${id}`)).body.messages.at(-1);
    assert.deepEqual([last.status, last.text], ['done', 'fine']);
  }));
});

describe('undo', () => {
  test('an edit, a deletion and an addition; permissions kept; saved as restored, and only once', () => withRunner(async (t) => {
    const { id, dir, list } = await answered(t, '{{file:edit.sh}}{{rm:gone.txt}}{{file:new.txt}}', (d) => {
      writeFileSync(join(d, 'edit.sh'), '\ufeffold ø\r\n');
      chmodSync(join(d, 'edit.sh'), 0o750);
      writeFileSync(join(d, 'gone.txt'), 'back\n');
      chmodSync(join(d, 'gone.txt'), 0o600);
    });
    const mid = list[0].messageId;
    let token: string | null = null;
    for (const path of ['edit.sh', 'gone.txt', 'new.txt']) {
      token = (await detail(t, id, mid, path)).token;
      const r = await undo(t, id, mid, path, token);
      assert.deepEqual([r.status, r.body], [200, { ok: true }], path);
    }
    assert.equal(readFileSync(join(dir, 'edit.sh'), 'utf8'), '\ufeffold ø\r\n');
    assert.equal(statSync(join(dir, 'edit.sh')).mode & 0o777, 0o750);
    assert.equal(readFileSync(join(dir, 'gone.txt'), 'utf8'), 'back\n');
    assert.equal(statSync(join(dir, 'gone.txt')).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir).sort(), ['edit.sh', 'gone.txt'], 'the added file is gone, nothing temporary stays');
    assert.ok((await reviews(t, id))[0].files.every((f) => f.restored));
    const again = await undo(t, id, mid, 'new.txt', token);
    assert.deepEqual([again.status, again.body.error.code], [409, 'stale']);
    assert.equal((await detail(t, id, mid, 'new.txt')).canUndo, false);
  }));

  test('newer edits win: changed after the preview, made again, linked or replaced', () => withRunner(async (t) => {
    const names = ['edited.txt', 'touched.txt', 'linked.txt', 'swapped.txt'];
    const { id, dir, list } = await answered(t, names.map((n) => `{{file:${n}}}`).join('') + '{{rm:gone.txt}}', (d) => {
      for (const n of [...names, 'gone.txt']) writeFileSync(join(d, n), 'old');
    });
    const mid = list[0].messageId;
    const tokens = new Map<string, string>();
    for (const n of [...names, 'gone.txt']) tokens.set(n, (await detail(t, id, mid, n)).token!);
    writeFileSync(join(dir, 'edited.txt'), 'my newer work');
    writeFileSync(join(dir, 'touched.txt.new'), 'made by claude');
    renameSync(join(dir, 'touched.txt.new'), join(dir, 'touched.txt')); // the same text in another file
    linkSync(join(dir, 'linked.txt'), join(dir, 'second-name.txt'));
    rmSync(join(dir, 'swapped.txt'));
    symlinkSync('edited.txt', join(dir, 'swapped.txt'));
    writeFileSync(join(dir, 'gone.txt'), 'a new one');
    for (const [n, token] of tokens) {
      const r = await undo(t, id, mid, n, token);
      assert.deepEqual([r.status, r.body.error?.code], [409, 'stale'], n);
      const d = await detail(t, id, mid, n);
      assert.deepEqual([d.canUndo, d.token, typeof d.reason], [false, null, 'string'], n);
    }
    assert.equal(readFileSync(join(dir, 'edited.txt'), 'utf8'), 'my newer work');
    assert.equal(readFileSync(join(dir, 'gone.txt'), 'utf8'), 'a new one');
    assert.ok(!readdirSync(dir).some((n) => n.startsWith('.aiws-')));
  }));

  test('several answers to one file are undone newest first; a hand edit in between still wins', () => withRunner(async (t) => {
    const { id, dir } = await answered(t, '{{file:kept.txt}}{{file:mine.txt}}', (d) => {
      for (const n of ['kept.txt', 'mine.txt']) writeFileSync(join(d, n), 'original');
    });
    await t.post(id, '{{rm:kept.txt}}{{rm:mine.txt}}');
    await t.idle(id);
    const [first, second] = (await reviews(t, id)).map((r) => r.messageId);
    const step = async (mid: string, path: string) => undo(t, id, mid, path, (await detail(t, id, mid, path)).token ?? 'none');
    assert.equal((await step(first, 'kept.txt')).status, 409, 'the newer answer comes first');
    for (const n of ['kept.txt', 'mine.txt']) assert.equal((await step(second, n)).status, 200, n);
    assert.equal(readFileSync(join(dir, 'kept.txt'), 'utf8'), 'made by claude');
    writeFileSync(join(dir, 'mine.txt'), 'my newer work');
    assert.equal((await step(first, 'kept.txt')).status, 200);
    assert.equal(readFileSync(join(dir, 'kept.txt'), 'utf8'), 'original');
    assert.equal((await step(first, 'mine.txt')).status, 409);
    assert.equal(readFileSync(join(dir, 'mine.txt'), 'utf8'), 'my newer work');
  }));

  test('a wrong token, paths outside the review, another conversation, a replaced folder', () => withRunner(async (t) => {
    const a = await answered(t, '{{file:a.txt}}');
    const b = await answered(t, '{{file:a.txt}}');
    const mid = a.list[0].messageId;
    const { token } = await detail(t, a.id, mid, 'a.txt');
    assert.equal((await undo(t, a.id, mid, 'a.txt', 'x')).status, 409);
    assert.equal((await undo(t, a.id, mid, 'a.txt', undefined)).status, 400);
    assert.equal((await undo(t, a.id, mid, ['a.txt'], token)).status, 400);
    for (const p of ['../a.txt', '/etc/passwd', './a.txt', `../${b.id}/a.txt`, 'A.TXT']) assert.equal((await undo(t, a.id, mid, p, token)).status, 404, p);
    assert.equal((await t.api('GET', `/conversations/${a.id}/changes/${mid}`)).status, 400, 'no path');
    assert.equal((await undo(t, b.id, mid, 'a.txt', token)).status, 404);
    assert.equal((await detailRes(t, b.id, mid, 'a.txt')).status, 404);
    renameSync(a.dir, `${a.dir}-old`);
    mkdirSync(a.dir);
    writeFileSync(join(a.dir, 'a.txt'), 'made by claude');
    assert.equal((await undo(t, a.id, mid, 'a.txt', token)).status, 409);
    rmSync(a.dir, { recursive: true });
    symlinkSync(`${a.dir}-old`, a.dir);
    assert.equal((await undo(t, a.id, mid, 'a.txt', token)).status, 409);
    assert.ok(existsSync(join(`${a.dir}-old`, 'a.txt')));
  }));

  test('a deleted file whose folder is gone is not put back; a folder replaced by a link is refused', () => withRunner(async (t) => {
    const c = await t.conversation();
    const dir = dirOf(t, c.id);
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'x.txt'), 'x');
    await t.post(c.id, '{{wait:400}}');
    await waitFor(() => t.fake('claude').requests.length === 1, 'the turn');
    rmSync(join(dir, 'sub', 'x.txt'));
    await t.idle(c.id);
    const [r] = await reviews(t, c.id);
    assert.deepEqual(brief(r.files), [['sub/x.txt', 'deleted']]);
    const { token } = await detail(t, c.id, r.messageId, 'sub/x.txt');
    rmSync(join(dir, 'sub'), { recursive: true });
    assert.equal((await undo(t, c.id, r.messageId, 'sub/x.txt', token)).status, 409);
    mkdirSync(join(dir, 'other'));
    symlinkSync('other', join(dir, 'sub'));
    assert.equal((await undo(t, c.id, r.messageId, 'sub/x.txt', token)).status, 409);
    assert.deepEqual(readdirSync(join(dir, 'other')), []);
  }));

  test('refused while an AI works in the project, also from another conversation', () => withRunner(async (t) => {
    await t.api('POST', '/projects', { name: 'site' });
    const a = await t.conversation({ project: 'site' });
    await t.post(a.id, '{{file:a.txt}}');
    await t.idle(a.id);
    const mid = (await reviews(t, a.id))[0].messageId;
    const { token } = await detail(t, a.id, mid, 'a.txt');
    const b = await t.conversation({ project: 'site' });
    await t.post(b.id, '{{hang}}');
    const r = await undo(t, a.id, mid, 'a.txt', token);
    assert.deepEqual([r.status, r.body.error.code], [409, 'busy']);
    assert.equal((await detail(t, a.id, mid, 'a.txt')).canUndo, false);
    await t.api('POST', `/conversations/${b.id}/stop`);
    await t.idle(b.id);
    assert.equal((await undo(t, a.id, mid, 'a.txt', token)).status, 200);
    assert.ok(!existsSync(join(t.home, 'projects', 'site', 'a.txt')));
  }));
});

describe('a team', () => {
  const members = [{ role: 'lead', provider: 'claude' }, { role: 'coder', provider: 'chatgpt' }, { role: 'coder', provider: 'gemini' }];

  test('one review on the lead\'s answer, each file with who changed it', () => withRunner(async (t) => {
    const { id, list } = await answered(t,
      '{{file:lead.txt}}{{assign:coder:<<file:coder.txt>><<file:both.txt>>}}{{assign:coder-2:<<wait:50>><<file:both.txt>>}}', () => {}, { mode: 'team', members });
    const lead = (await t.api('GET', `/conversations/${id}`)).body.messages.find((m: any) => m.part === 'answer' && m.author !== 'user');
    assert.deepEqual(list.map((r) => r.messageId), [lead.id]);
    assert.deepEqual(list[0].files.map((f) => [f.path, f.member]), [['both.txt', null], ['coder.txt', 'Coder'], ['lead.txt', 'Lead']]);
  }));

  test('stopped while a member writes: its files are in the review, stored before the folder is free', () => withRunner(async (t) => {
    const c = await t.conversation({ mode: 'team', members });
    await t.post(c.id, '{{assign:coder:<<file:half.txt>><<hang>>}}');
    await waitFor(() => existsSync(join(dirOf(t, c.id), 'half.txt')), 'the member\'s file');
    await t.api('POST', `/conversations/${c.id}/stop`);
    await t.idle(c.id);
    const list = await reviews(t, c.id);
    assert.equal(list.length, 1);
    assert.deepEqual(list[0].files.map((f) => [f.path, f.member]), [['half.txt', 'Coder']]);
    assert.equal(t.runner.engine.writers.size, 0);
  }));
});
