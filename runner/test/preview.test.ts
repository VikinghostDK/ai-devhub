// The files behind a page preview. The runner alone keeps them inside the folder: these requests are what the
// site would send if it checked nothing.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { previewType } from '../src/preview.ts';
import { makeRunner, removeHome, waitFor } from './helpers.ts';
import type { TestRunner } from './helpers.ts';

const LINUX = process.platform === 'linux';
const noLinks = !LINUX && 'file links need Linux here';
const homes: string[] = [];
after(() => { for (const h of homes) removeHome(h); });

async function site(): Promise<{ t: TestRunner; dir: string }> {
  const t = await makeRunner();
  homes.push(t.home);
  assert.equal((await t.api('POST', '/projects', { name: 'site' })).status, 200);
  assert.equal((await t.api('POST', '/projects', { name: 'other' })).status, 200);
  const dir = join(t.home, 'projects', 'site');
  writeFileSync(join(t.home, 'projects', 'other', 'index.html'), 'OTHER');
  writeFileSync(join(dir, 'above.txt'), 'ABOVE');
  mkdirSync(join(dir, 'dist', 'sub'), { recursive: true });
  writeFileSync(join(dir, 'dist', 'index.html'), '<h1>hi</h1>');
  writeFileSync(join(dir, 'dist', 'sub', 'index.html'), 'sub');
  writeFileSync(join(dir, 'dist', 'r.txt'), '0123456789');
  return { t, dir };
}
const get = (t: TestRunner, path: string, root = 'projects/site/dist', headers: Record<string, string> = {}, method = 'GET') =>
  t.api(method, `/fs/preview?root=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}`, undefined, headers);
const text = (r: { body: any }) => (Buffer.isBuffer(r.body) ? r.body.toString() : typeof r.body === 'string' ? r.body : JSON.stringify(r.body));

describe('page previews', () => {
  test('a file, a folder, Range, HEAD; a folder without its slash is sent to the one with it', async () => {
    const { t, dir } = await site();
    try {
      assert.deepEqual((await t.api('POST', '/fs/preview', { path: 'projects/site/dist' })).body, { path: 'projects/site/dist' });
      for (const [p, body] of [['', '<h1>hi</h1>'], ['index.html', '<h1>hi</h1>'], ['sub/', 'sub'], ['sub/index.html', 'sub'], ['r.txt', '0123456789']]) {
        const r = await get(t, p);
        assert.equal(r.status, 200, p);
        assert.equal(text(r), body, p);
        assert.equal(r.headers['x-content-type-options'], 'nosniff');
      }
      const slash = await get(t, 'sub');
      assert.deepEqual([slash.status, slash.headers.location], [302, './sub/']);
      const part = await get(t, 'r.txt', undefined, { range: 'bytes=2-5' });
      assert.deepEqual([part.status, text(part), part.headers['content-range']], [206, '2345', 'bytes 2-5/10']);
      assert.equal((await get(t, 'r.txt', undefined, { range: 'bytes=50-' })).status, 416);
      const head = await get(t, 'r.txt', undefined, {}, 'HEAD');
      assert.deepEqual([head.status, head.headers['content-length'], text(head).replace(/^null$|^""$/, '')], [200, '10', '']);
      assert.equal((await get(t, 'r.txt', undefined, {}, 'DELETE')).status, 404);
    } finally { await t.close(); }
  });

  test('".." and its cousins, other folders, hidden names and secrets are all the same plain 404', async () => {
    const { t, dir } = await site();
    try {
      for (const n of ['.env', '.hidden.html', 'server.key', 'id_rsa', 'auth.json', 'credentials.json']) writeFileSync(join(dir, 'dist', n), 'SECRET');
      for (const d of ['.git', '.well-known', 'secrets']) { mkdirSync(join(dir, 'dist', d)); writeFileSync(join(dir, 'dist', d, 'index.html'), 'SECRET'); }
      mkdirSync(join(dir, 'dist', 'empty'));
      for (const p of ['../above.txt', '..', '../', './index.html', 'sub/../index.html', '/index.html', '//index.html', 'sub//index.html', '/etc/passwd', '..\\above.txt', 'a\0b', 'index.html\n',
        '%2e%2e/above.txt', 'index.html/', 'index.html/x', 'missing', 'empty', 'empty/', 'x'.repeat(300), 'x/'.repeat(2100), '.env', '.hidden.html', 'server.key', 'SERVER.KEY', 'id_rsa', 'auth.json',
        'credentials.json', '.git/index.html', '.well-known/', 'secrets/', 'secrets/index.html', 'Secrets/index.html']) {
        const r = await get(t, p);
        assert.equal(r.status, 404, JSON.stringify(p.slice(0, 40)));
        assert.match(text(r), /^Not found\.\n?$/, p.slice(0, 40));
      }
      for (const root of ['', 'projects', 'projects/', 'conversations', 'projects/..', 'projects/../data', '../data', '/etc', 'data', 'projects/site/..', 'projects/site/dist/..', 'projects/nope', 'projects/site/dist/index.html',
        'projects/site/dist/.git', 'projects/site/dist/secrets', 'projects/.x', 'projects/site\0', 'x'.repeat(5000)]) {
        assert.equal((await get(t, 'index.html', root)).status, 404, JSON.stringify(root.slice(0, 40)));
        assert.equal((await t.api('POST', '/fs/preview', { path: root })).status, 404, JSON.stringify(root.slice(0, 40)));
      }
      for (const path of [undefined, 5, ['projects/site'], {}]) assert.equal((await t.api('POST', '/fs/preview', { path })).status, 404);
      assert.equal((await t.api('GET', '/fs/preview')).status, 404);
    } finally { await t.close(); }
  });

  test('links: inside the folder they work; out of it, into it from elsewhere, or to a hidden name they do not', { skip: noLinks }, async () => {
    const { t, dir } = await site();
    try {
      const d = join(dir, 'dist');
      writeFileSync(join(d, '.env'), 'SECRET');
      writeFileSync(join(d, 'server.key'), 'SECRET');
      const links: Record<string, string> = { 'ok.txt': 'r.txt', 'okdir': 'sub', 'abs.txt': join(d, 'r.txt'), 'above.txt': '../above.txt', up: '..', other: '../../other', etc: '/etc',
        'passwd.txt': '/etc/passwd', 'db.txt': join(t.home, 'data', 'aiws.db'), 'env.txt': '.env', 'key.txt': 'server.key', 'loop.txt': 'loop.txt', 'gone.txt': 'nothing', self: '.' };
      for (const [n, to] of Object.entries(links)) symlinkSync(to, join(d, n));
      assert.equal(text(await get(t, 'ok.txt')), '0123456789');
      assert.equal(text(await get(t, 'abs.txt')), '0123456789');
      assert.equal(text(await get(t, 'okdir/')), 'sub');
      for (const p of ['above.txt', 'up/above.txt', 'other/', 'other', 'other/index.html', 'etc/passwd', 'etc/hostname', 'passwd.txt', 'db.txt', 'env.txt', 'key.txt', 'loop.txt', 'gone.txt', 'up/../../other/index.html', 'self/.env']) {
        const r = await get(t, p);
        assert.equal(r.status, 404, p);
        assert.match(text(r), /^Not found\.\n?$/, p);
      }
      // An index.html that is itself a link out.
      mkdirSync(join(d, 'trap'));
      symlinkSync('/etc/passwd', join(d, 'trap', 'index.html'));
      assert.equal((await get(t, 'trap/')).status, 404);
      assert.equal((await get(t, 'trap')).status, 404);
      // Into the folder, by a link somewhere else: the folder asked for is not the folder reached.
      symlinkSync('../site/dist', join(t.home, 'projects', 'other', 'in'));
      symlinkSync('site', join(t.home, 'projects', 'alias'));
      for (const root of ['projects/other/in', 'projects/alias', 'projects/alias/dist', 'projects/site/dist/up', 'projects/site/dist/self', 'projects/site/dist/etc']) {
        assert.equal((await get(t, 'index.html', root)).status, 404, root);
        assert.equal((await t.api('POST', '/fs/preview', { path: root })).status, 404, root);
      }
      // A pipe must not hang the runner, and is no file.
      execFileSync('mkfifo', [join(d, 'pipe.txt')]);
      assert.equal((await get(t, 'pipe.txt')).status, 404);
    } finally { await t.close(); }
  });

  test('a link swapped while it is asked for never gives what lies outside', { skip: noLinks }, async () => {
    const { t, dir } = await site();
    try {
      const d = join(dir, 'dist');
      // Another process, as an AI's would be: the runner opens and checks in one go, so its own thread cannot get between.
      const swap = spawn(process.execPath, ['-e', `const fs = require('fs'); process.chdir(process.argv[1]);
        for (let i = 0; ; i++) { try { fs.unlinkSync('new'); } catch {} if (i % 2) fs.symlinkSync('../above.txt', 'new'); else fs.writeFileSync('new', 'GOOD'); fs.renameSync('new', 'swap.txt'); }`, d], { stdio: 'ignore' });
      await waitFor(() => existsSync(join(d, 'swap.txt')), 'the swapping');
      let served = 0;
      for (let i = 0; i < 1500; i++) {
        const r = await get(t, 'swap.txt');
        assert.ok(!text(r).includes('ABOVE'));
        if (r.status === 200) served++;
      }
      swap.kill('SIGKILL');
      await once(swap, 'exit');
      assert.ok(served > 0);
      const open = readdirSync('/proc/self/fd').length;
      for (let i = 0; i < 100; i++) { await get(t, 'swap.txt'); await get(t, 'sub'); await get(t, '.env'); await get(t, 'r.txt', 'projects/none'); }
      assert.ok(readdirSync('/proc/self/fd').length < open + 20, 'every descriptor is closed again');
      // The folder replaced by a link to another project after the preview was made.
      rmSync(d, { recursive: true });
      symlinkSync('../other', d);
      assert.equal((await get(t, 'index.html')).status, 404);
    } finally { await t.close(); }
  });

  test('types come from the name, by a fixed list', () => {
    for (const [n, type] of [['a.html', 'text/html; charset=utf-8'], ['A.HTML', 'text/html; charset=utf-8'], ['x/y.mjs', 'text/javascript; charset=utf-8'], ['a.svg', 'image/svg+xml; charset=utf-8'], ['a.wasm', 'application/wasm'], ['a.woff2', 'font/woff2'],
      ['a.html.bin', 'application/octet-stream'], ['html', 'application/octet-stream'], ['a.html/readme', 'application/octet-stream'], ['a.php', 'application/octet-stream'],
      ['a.constructor', 'application/octet-stream'], ['a.__proto__', 'application/octet-stream'], ['a.', 'application/octet-stream']]) assert.equal(previewType(n), type, n);
  });
});
