// Images the CLIs leave: read through one descriptor, so a file swapped for a link meanwhile is never
// followed; and only from the working folder or that CLI's own image folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { imageCollector } from '../../src/adapters/output.ts';
import { createCodexAdapter } from '../../src/adapters/codex.ts';
import { env, request, start, timeout, PNG } from './harness.ts';

const SECRET = Buffer.concat([PNG, Buffer.from('SECRET-OF-ANOTHER-PROJECT')]);
const MINE = Buffer.concat([PNG, Buffer.from('the image the AI made')]);

test('a real swap race: the file flips between an image and a link to a secret; the secret is never copied', { skip: process.platform !== 'linux' && 'needs Linux' }, async () => {
  const e = env();
  const brain = path.join(e.root, 'brain'); fs.mkdirSync(brain);
  const outside = path.join(e.root, 'other-project'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.png'), SECRET);
  const target = path.join(brain, 'race.png');
  // In another process, as fast as it can: an image, then a link to the secret, each put in place atomically.
  const flipper = spawn(process.execPath, ['-e', `
    const fs = require('fs'), d = ${JSON.stringify(brain)}, t = ${JSON.stringify(target)}, s = ${JSON.stringify(path.join(outside, 'secret.png'))};
    const img = Buffer.from(${JSON.stringify(MINE.toString('base64'))}, 'base64');
    for (let i = 0; ; i++) {
      try { if (i % 2) { fs.symlinkSync(s, d + '/l'); fs.renameSync(d + '/l', t); } else { fs.writeFileSync(d + '/f', img); fs.renameSync(d + '/f', t); } } catch {}
    }`], { stdio: 'ignore' });
  try {
    await new Promise(r => setTimeout(r, 300));
    let copied = 0, leaked = 0;
    for (let i = 0; i < 3000; i++) {
      const take = imageCollector(e.cwd, path.join(e.stateDir, 'images', String(i)), [brain]);
      const got = take(target);
      if (!got) continue;
      copied++;
      if (fs.readFileSync(got).equals(SECRET)) leaked++;
    }
    assert.equal(leaked, 0, 'the secret behind a swapped-in link was copied');
    assert.ok(copied > 0, 'some honest reads got through');
  } finally { flipper.kill('SIGKILL'); }
});

test('a savedPath outside the working folder and codex\'s own image folder is ignored', async () => {
  const e = env();
  const elsewhere = path.join(e.root, 'elsewhere.png'); fs.writeFileSync(elsewhere, SECRET);
  const T = 'th', U = 'tu';
  const s = e.scenario([
    { dir: '>', m: { id: 1, method: 'initialize' } }, { dir: '<', m: { id: 1, result: {} } }, { dir: '>', m: { method: 'initialized' } },
    { dir: '>', m: { id: 2, method: 'thread/start' } }, { dir: '<', m: { id: 2, result: { thread: { id: T } } } },
    { dir: '>', m: { id: 3, method: 'turn/start' } }, { dir: '<', m: { id: 3, result: { turn: { id: U } } } },
    { dir: '<', m: { method: 'item/completed', params: { threadId: T, turnId: U, item: { type: 'imageGeneration', id: 'i', status: 'completed', failure: null, savedPath: elsewhere } } } },
    { dir: '<', m: { method: 'turn/completed', params: { threadId: T, turn: { id: U, status: 'completed' } } } }]);
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', s)), request(e.cwd));
  await timeout(r.handle.done);
  assert.deepEqual(r.events.filter(x => x.type === 'image'), []);
});
