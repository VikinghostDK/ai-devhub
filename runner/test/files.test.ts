// The file manager, and the attacks from Task E: "..", absolute paths, links to the database or another
// home, a link swapped in between check and use, names with line breaks, HTML or SVG opened inline,
// a zip of a folder holding links, and uploading over an existing file.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, symlinkSync, writeFileSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { makeRunner, removeHome } from './helpers.ts';
import type { TestRunner } from './helpers.ts';

const LINUX = process.platform === 'linux';
const noLinks = !LINUX && 'file links need Linux here (Windows refuses them without admin); run on the server';
const hasZip = spawnSync('zip', ['-v']).status === 0;

const homes: string[] = [];
after(() => { for (const h of homes) removeHome(h); });

async function runner(): Promise<TestRunner> {
  const t = await makeRunner();
  homes.push(t.home);
  return t;
}

async function project(t: TestRunner, name = 'site'): Promise<string> {
  const r = await t.api('POST', '/projects', { name });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return join(t.home, 'projects', name);
}

const q = (p: string) => encodeURIComponent(p);
const up = (t: TestRunner, folder: string, name: string, body: string | Buffer, type = 'application/octet-stream') =>
  t.api('POST', `/fs/upload?path=${q(folder)}`, Buffer.from(body), { 'x-filename': encodeURIComponent(name), 'content-type': type });

describe('projects and listing', () => {
  test('create, list, refuse bad names; "" lists projects and conversation folders with titles', async () => {
    const t = await runner();
    try {
      await project(t, 'site');
      assert.equal((await t.api('POST', '/projects', { name: 'site' })).status, 409);
      for (const bad of ['', '..', '.hidden', 'a/b', 'a\\b', 'CON', 'x'.repeat(65), 'line\nbreak', 5]) {
        assert.equal((await t.api('POST', '/projects', { name: bad })).status, 400, JSON.stringify(bad));
      }
      const c = await t.conversation({ title: 'Own folder' });
      const p = await t.conversation({ project: 'site' });
      assert.equal(p.project, 'site');
      assert.equal(p.bypass, false);
      assert.ok(!existsSync(join(t.home, 'work', p.id)), 'a project conversation has no folder of its own');
      assert.equal((await t.api('POST', '/conversations', { project: 'nope' })).status, 400);
      const projects = (await t.api('GET', '/projects')).body.projects;
      assert.deepEqual(projects.map((x: any) => [x.name, x.conversations]), [['site', 1]]);
      const top = (await t.api('GET', '/fs?path=')).body;
      assert.deepEqual(top.entries.map((e: any) => [e.path, e.label]), [[`conversations/${c.id}`, 'Own folder'], ['projects/site', null]]);
      assert.equal((await t.api('GET', '/fs?path=conversations')).body.entries[0].label, 'Own folder');
    } finally { await t.close(); }
  });

  test('text: read, edit with a version, 409 when it changed, not text, too large', async () => {
    const t = await runner();
    try {
      const dir = await project(t);
      writeFileSync(join(dir, 'a.md'), '# hi\n');
      const r = await t.api('GET', '/fs/text?path=projects/site/a.md');
      assert.deepEqual([r.body.text, r.body.truncated], ['# hi\n', false]);
      const w = await t.api('PUT', '/fs/text?path=projects/site/a.md', { text: '# hej 😀\n', version: r.body.version });
      assert.equal(w.status, 200);
      assert.equal(readFileSync(join(dir, 'a.md'), 'utf8'), '# hej 😀\n');
      assert.equal((await t.api('PUT', '/fs/text?path=projects/site/a.md', { text: 'late', version: r.body.version })).body.error.code, 'changed');
      assert.equal((await t.api('PUT', '/fs/text?path=projects/site/new.txt', { text: 'new', version: null })).status, 200);
      assert.equal((await t.api('PUT', '/fs/text?path=projects/site/new.txt', { text: 'again', version: null })).body.error.code, 'exists');
      writeFileSync(join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 255]));
      assert.equal((await t.api('GET', '/fs/text?path=projects/site/bin.dat')).status, 415);
      writeFileSync(join(dir, 'big.txt'), 'x'.repeat(2 * 1024 * 1024 + 10));
      const big = await t.api('GET', '/fs/text?path=projects/site/big.txt');
      assert.equal(big.body.truncated, true);
      assert.equal(big.body.text.length, 2 * 1024 * 1024);
      assert.equal((await t.api('PUT', '/fs/text?path=projects/site/big.txt', { text: 'y', version: big.body.version })).status, 413);
      assert.ok(!readdirSync(dir).some((n) => n.endsWith('.tmp')), 'no temporary file is left');
    } finally { await t.close(); }
  });

  test('folders, upload of a folder, rename, move, copy, search, Range', async () => {
    const t = await runner();
    try {
      const dir = await project(t);
      assert.equal((await t.api('POST', '/fs/folder', { path: 'projects/site/docs' })).body.kind, 'folder');
      assert.equal((await t.api('POST', '/fs/folder', { path: 'projects/site/docs' })).status, 409);
      const u = await up(t, 'projects/site', 'photos/2026/cat.txt', 'meow');
      assert.equal(u.body.path, 'projects/site/photos/2026/cat.txt');
      assert.equal(readFileSync(join(dir, 'photos', '2026', 'cat.txt'), 'utf8'), 'meow');
      assert.equal((await t.api('POST', '/fs/move', { path: 'projects/site/photos/2026/cat.txt', name: 'kat.txt' })).body.entries[0].name, 'kat.txt');
      writeFileSync(join(dir, 'docs', 'kat.txt'), 'other');
      const mv = await t.api('POST', '/fs/move', { paths: ['projects/site/photos/2026/kat.txt'], to: 'projects/site/docs' });
      assert.equal(mv.body.entries[0].name, 'kat (2).txt', 'a move never replaces');
      assert.equal(readFileSync(join(dir, 'docs', 'kat.txt'), 'utf8'), 'other');
      assert.equal((await t.api('POST', '/fs/move', { paths: ['projects/site/docs'], to: 'projects/site/docs' })).body.error.code, 'into_itself');
      const cp = await t.api('POST', '/fs/copy', { paths: ['projects/site/docs'], to: 'projects/site/photos' });
      assert.equal(cp.status, 200);
      assert.equal(readFileSync(join(dir, 'photos', 'docs', 'kat (2).txt'), 'utf8'), 'meow');
      assert.equal((await t.api('POST', '/fs/copy', { paths: ['projects/site/photos'], to: 'projects/site/photos/docs' })).body.error.code, 'into_itself');
      const s = await t.api('GET', '/fs/search?q=KAT&path=projects/site');
      assert.deepEqual(s.body.entries.map((e: any) => e.path).sort(), ['projects/site/docs/kat (2).txt', 'projects/site/docs/kat.txt', 'projects/site/photos/docs/kat (2).txt', 'projects/site/photos/docs/kat.txt']);
      assert.equal(s.body.truncated, false);
      writeFileSync(join(dir, 'r.txt'), '0123456789');
      const part = await t.api('GET', '/fs/file?path=projects/site/r.txt', undefined, { range: 'bytes=2-5' });
      assert.equal(part.status, 206);
      assert.equal(part.body.toString(), '2345');
      assert.equal(part.headers['content-range'], 'bytes 2-5/10');
      assert.equal((await t.api('GET', '/fs/file?path=projects/site/r.txt', undefined, { range: 'bytes=-3' })).body.toString(), '789');
      assert.equal((await t.api('GET', '/fs/file?path=projects/site/r.txt', undefined, { range: 'bytes=20-' })).status, 416);
      // The area folders and the project folder itself are not moved or removed from here.
      assert.equal((await t.api('POST', '/fs/trash', { paths: ['projects/site'] })).body.error.code, 'area_root');
      assert.equal((await t.api('POST', '/fs/folder', { path: 'projects/new' })).body.error.code, 'area_root');
    } finally { await t.close(); }
  });

  test('trash and restore: restoring never overwrites; emptying removes for good', async () => {
    const t = await runner();
    try {
      const dir = await project(t);
      writeFileSync(join(dir, 'a.txt'), 'first');
      mkdirSync(join(dir, 'sub'));
      writeFileSync(join(dir, 'sub', 'b.txt'), 'bee');
      const tr = await t.api('POST', '/fs/trash', { paths: ['projects/site/a.txt', 'projects/site/sub'] });
      assert.deepEqual(tr.body.entries.map((e: any) => [e.name, e.from, e.kind]), [['a.txt', 'projects/site', 'file'], ['sub', 'projects/site', 'folder']]);
      assert.equal(tr.body.entries[1].size, 3);
      assert.ok(!existsSync(join(dir, 'a.txt')));
      writeFileSync(join(dir, 'a.txt'), 'second');
      const list = (await t.api('GET', '/fs/trash')).body.entries;
      assert.equal(list.length, 2);
      const r = await t.api('POST', '/fs/restore', { ids: [list.find((e: any) => e.name === 'a.txt').id] });
      assert.equal(r.body.entries[0].name, 'a (2).txt');
      assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'second');
      assert.equal(readFileSync(join(dir, 'a (2).txt'), 'utf8'), 'first');
      assert.equal((await t.api('DELETE', '/fs/trash')).status, 204);
      assert.deepEqual((await t.api('GET', '/fs/trash')).body.entries, []);
      assert.deepEqual(readdirSync(join(t.home, 'data', 'trash')), []);
    } finally { await t.close(); }
  });
});

describe('attacks', () => {
  test('"..", absolute paths and other areas are 403', async () => {
    const t = await runner();
    try {
      await project(t);
      for (const p of ['..', '../data/aiws.db', 'projects/../data/aiws.db', 'projects/site/../../data/aiws.db', '/etc/passwd',
        'C:/Windows/win.ini', 'data/aiws.db', 'state', 'projects/site/./x', 'projects//site', '%2e%2e']) {
        for (const route of [`/fs?path=${q(p)}`, `/fs/file?path=${q(p)}`, `/fs/text?path=${q(p)}`]) {
          const r = await t.api('GET', route);
          assert.equal(r.status, 403, `${route} -> ${r.status}`);
        }
      }
      assert.equal((await up(t, '../data', 'x', 'y')).status, 403);
      assert.equal((await t.api('POST', '/fs/move', { paths: ['projects/site/x'], to: '../data' })).status, 403);
      assert.equal((await t.api('POST', '/fs/trash', { paths: ['../data/aiws.db'] })).status, 403);
      assert.ok(existsSync(join(t.home, 'data', 'aiws.db')));
    } finally { await t.close(); }
  });

  test('links to the database or another home are 403; copy, trash and empty never follow them', { skip: noLinks }, async () => {
    const t = await runner();
    const other = mkdtempSync(join(tmpdir(), 'aiws-otherhome-'));
    homes.push(other);
    try {
      const dir = await project(t);
      writeFileSync(join(other, 'secret.txt'), 'OTHER-HOME-SECRET');
      symlinkSync(join(t.home, 'data', 'aiws.db'), join(dir, 'db'));
      symlinkSync(join(other, 'secret.txt'), join(dir, 'secret.txt'));
      symlinkSync(other, join(dir, 'otherhome'));
      symlinkSync('../../data', join(dir, 'datadir'));
      for (const p of ['projects/site/db', 'projects/site/secret.txt', 'projects/site/otherhome/secret.txt', 'projects/site/datadir/aiws.db']) {
        assert.equal((await t.api('GET', `/fs/file?path=${q(p)}`)).status, 403, p);
        assert.equal((await t.api('GET', `/fs/text?path=${q(p)}`)).status, 403, p);
      }
      assert.equal((await t.api('GET', '/fs?path=projects/site/otherhome')).status, 403);
      assert.equal((await up(t, 'projects/site/otherhome', 'planted.txt', 'x')).status, 403);
      assert.ok(!existsSync(join(other, 'planted.txt')));
      assert.equal((await t.api('PUT', '/fs/text?path=projects/site/secret.txt', { text: 'x', version: 'v' })).body.error.code, 'link');
      const listing = (await t.api('GET', '/fs?path=projects/site')).body.entries;
      assert.deepEqual(listing.filter((e: any) => e.kind === 'link').map((e: any) => e.name).sort(), ['datadir', 'db', 'otherhome', 'secret.txt']);
      // Search does not walk into a linked folder.
      assert.deepEqual((await t.api('GET', '/fs/search?q=aiws&path=projects/site')).body.entries, []);
      // Copy copies the link, not what it points to.
      mkdirSync(join(dir, 'copies'));
      await t.api('POST', '/fs/copy', { paths: ['projects/site/secret.txt', 'projects/site/otherhome'], to: 'projects/site/copies' });
      assert.ok(lstatSync(join(dir, 'copies', 'secret.txt')).isSymbolicLink());
      assert.equal(readlinkSync(join(dir, 'copies', 'secret.txt')), join(other, 'secret.txt'));
      assert.ok(lstatSync(join(dir, 'copies', 'otherhome')).isSymbolicLink());
      // Trash moves the link itself, and emptying it leaves the target alone.
      await t.api('POST', '/fs/trash', { paths: ['projects/site/otherhome', 'projects/site/db'] });
      await t.api('DELETE', '/fs/trash');
      assert.equal(readFileSync(join(other, 'secret.txt'), 'utf8'), 'OTHER-HOME-SECRET');
      assert.ok(existsSync(join(t.home, 'data', 'aiws.db')));
      // A link inside the workspace is fine.
      writeFileSync(join(dir, 'real.txt'), 'inside');
      symlinkSync('real.txt', join(dir, 'alias.txt'));
      assert.equal((await t.api('GET', '/fs/file?path=projects/site/alias.txt')).body.toString(), 'inside');
    } finally { await t.close(); }
  });

  test('an attachment or image replaced by a link to the database is never served or copied', { skip: noLinks }, async () => {
    const t = await runner();
    try {
      await project(t);
      const c = await t.conversation({ project: 'site' });
      const f = await t.api('POST', `/conversations/${c.id}/files`, Buffer.from('notes'), { 'x-filename': 'notes.txt' });
      await t.post(c.id, 'here', { files: [f.body.id] }); // sent: now it lies in the project
      await t.idle(c.id);
      const path = join(t.home, 'projects', 'site', 'notes.txt');
      renameSync(path, path + '.gone');
      symlinkSync(join(t.home, 'data', 'aiws.db'), path);
      const r = await t.api('GET', `/files/${f.body.id}`);
      assert.equal(r.status, 404);
      // An adapter's image path that is a link to the database is refused.
      symlinkSync(join(t.home, 'data', 'aiws.db'), join(t.home, 'projects', 'site', 'evil.png'));
      await t.post(c.id, `{{imagepath:${join(t.home, 'projects', 'site', 'evil.png')}}}`);
      const snap = await t.idle(c.id);
      assert.deepEqual(snap.messages[3].files, []);
      // And one from outside the folder and the CLI state.
      await t.post(c.id, `{{imagepath:${join(t.home, 'data', 'aiws.db')}}}`);
      assert.deepEqual((await t.idle(c.id)).messages[5].files, []);
    } finally { await t.close(); }
  });

  test('a link swapped in between check and use cannot win', { skip: !LINUX && 'the descriptor trick is Linux only' }, async () => {
    const t = await runner();
    const outside = mkdtempSync(join(tmpdir(), 'aiws-outside-'));
    homes.push(outside);
    try {
      const dir = await project(t);
      mkdirSync(join(dir, 'sw'));
      writeFileSync(join(dir, 'sw', 'f.txt'), 'inside');
      writeFileSync(join(outside, 'f.txt'), 'OUTSIDE-SECRET');
      // Deterministic: open the folder, then swap it for a link; every use still lands in the original.
      const files = t.runner.engine.files;
      const d = files.openDir(['projects', 'site', 'sw']);
      renameSync(join(dir, 'sw'), join(dir, 'sw-real'));
      symlinkSync(outside, join(dir, 'sw'));
      const opened = files.openIn(d, 'f.txt', false);
      assert.equal(readFileSync(opened.fd, 'utf8'), 'inside');
      writeFileSync(`${d.path}/written.txt`, 'x', { flag: 'wx' });
      files.close(d);
      assert.ok(existsSync(join(dir, 'sw-real', 'written.txt')));
      assert.ok(!existsSync(join(outside, 'written.txt')));
      // Racing: a process swaps the folder and a link as fast as it can while we read and write.
      const swapper = spawn(process.execPath, ['-e', `
        const fs = require('fs'); const d = ${JSON.stringify(dir)};
        const end = Date.now() + 2500;
        while (Date.now() < end) {
          try { fs.renameSync(d + '/sw', d + '/sw-link'); fs.renameSync(d + '/sw-real', d + '/sw'); } catch {}
          try { fs.renameSync(d + '/sw', d + '/sw-real'); fs.renameSync(d + '/sw-link', d + '/sw'); } catch {}
        }`]);
      let reads = 0;
      let writes = 0;
      const t0 = Date.now();
      while (Date.now() - t0 < 2000) {
        const r = await t.api('GET', '/fs/file?path=projects/site/sw/f.txt');
        if (r.status === 200) { assert.equal(r.body.toString(), 'inside'); reads++; } else assert.ok([403, 404].includes(r.status), String(r.status));
        const u = await up(t, 'projects/site/sw', 'race.txt', 'r');
        if (u.status === 200) writes++; else assert.ok([403, 404].includes(u.status), `${u.status} ${JSON.stringify(u.body)}`);
      }
      await new Promise((r) => swapper.on('exit', r));
      assert.ok(reads > 0 && writes > 0, `${reads} reads and ${writes} writes went through`);
      assert.deepEqual(readdirSync(outside).sort(), ['f.txt'], 'nothing landed outside');
    } finally { await t.close(); }
  });

  test('names with line breaks are listed, served and never break a header; uploads clean them', { skip: !LINUX && 'Windows forbids such names' }, async () => {
    const t = await runner();
    try {
      const dir = await project(t);
      writeFileSync(join(dir, 'evil\nContent-Type: text-html\n.txt'), 'hi');
      const list = (await t.api('GET', '/fs?path=projects/site')).body.entries;
      assert.equal(list[0].name, 'evil\nContent-Type: text-html\n.txt');
      const r = await t.api('GET', `/fs/file?path=${q(list[0].path)}`);
      assert.equal(r.status, 200);
      assert.ok(!String(r.headers['content-disposition']).includes('\n'));
      assert.equal(r.headers['content-type'], 'text/plain; charset=utf-8');
      const u = await up(t, 'projects/site', 'a\r\nb.txt', 'x');
      assert.equal(u.body.name, 'a__b.txt');
    } finally { await t.close(); }
  });

  test('HTML, SVG and friends are never shown inline; raster images, text and PDF are', async () => {
    const t = await runner();
    try {
      const dir = await project(t);
      const cases: [string, string | Buffer, string, boolean][] = [
        ['page.html', '<script>alert(1)</script>', 'application/octet-stream', false],
        ['pic.svg', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', 'application/octet-stream', false],
        ['x.xhtml', '<html/>', 'application/octet-stream', false],
        ['fake.png', '<html><script>alert(1)</script>', 'application/octet-stream', false],
        ['app.js', 'alert(1)', 'application/octet-stream', false],
        ['real.png', Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), 'image/png', true],
        ['doc.pdf', '%PDF-1.7\n', 'application/pdf', true],
        ['notes.md', '# hi', 'text/plain; charset=utf-8', true],
      ];
      for (const [name, body, type, inline] of cases) {
        writeFileSync(join(dir, name), body);
        const r = await t.api('GET', `/fs/file?path=projects/site/${q(name)}`);
        assert.equal(r.headers['content-type'], type, name);
        assert.match(String(r.headers['content-disposition']), inline ? /^inline/ : /^attachment/, name);
        assert.equal(r.headers['x-content-type-options'], 'nosniff', name);
        if (type !== 'application/pdf') assert.match(String(r.headers['content-security-policy']), /sandbox/, name);
        else assert.match(String(r.headers['content-security-policy']), /default-src 'none'/);
      }
      const dl = await t.api('GET', '/fs/file?path=projects/site/real.png&download=1');
      assert.match(String(dl.headers['content-disposition']), /^attachment/);
    } finally { await t.close(); }
  });

  test('a FIFO planted by an AI does not hang the runner', { skip: !LINUX && 'Linux only' }, async () => {
    const t = await runner();
    try {
      const dir = await project(t);
      assert.equal(spawnSync('mkfifo', [join(dir, 'pipe.txt')]).status, 0);
      assert.equal((await t.api('GET', '/fs/file?path=projects/site/pipe.txt')).status, 400);
      assert.equal((await t.api('GET', '/fs/text?path=projects/site/pipe.txt')).status, 400);
      mkdirSync(join(dir, 'cp'));
      assert.equal((await t.api('POST', '/fs/copy', { paths: ['projects/site/pipe.txt'], to: 'projects/site/cp' })).status, 200);
      assert.deepEqual(readdirSync(join(dir, 'cp')), [], 'a FIFO is skipped, not opened');
    } finally { await t.close(); }
  });

  test('uploading over an existing file never replaces it, not even a dangling link', async () => {
    const t = await runner();
    try {
      const dir = await project(t);
      writeFileSync(join(dir, 'report.pdf'), 'ORIGINAL');
      const a = await up(t, 'projects/site', 'report.pdf', 'NEW');
      assert.equal(a.body.name, 'report (2).pdf');
      assert.equal(readFileSync(join(dir, 'report.pdf'), 'utf8'), 'ORIGINAL');
      assert.equal((await up(t, 'projects/site', 'report.pdf', 'NEWER')).body.name, 'report (3).pdf');
      if (LINUX) {
        symlinkSync('/nonexistent/target', join(dir, 'dangling.txt'));
        assert.equal((await up(t, 'projects/site', 'dangling.txt', 'x')).body.name, 'dangling (2).txt');
        assert.equal(readlinkSync(join(dir, 'dangling.txt')), '/nonexistent/target');
      }
      // Attachments sent in a project conversation follow the same rule.
      const c = await t.conversation({ project: 'site' });
      const f = await t.api('POST', `/conversations/${c.id}/files`, Buffer.from('ATTACHED'), { 'x-filename': 'report.pdf' });
      assert.equal((await t.api('GET', `/files/${f.body.id}`)).body.toString(), 'ATTACHED', 'served from staging meanwhile');
      await t.post(c.id, 'here', { files: [f.body.id] });
      const placed = (await t.idle(c.id)).messages[0].files[0];
      assert.equal(placed.name, 'report (4).pdf');
      assert.equal(readFileSync(join(dir, 'report.pdf'), 'utf8'), 'ORIGINAL');
      assert.equal(readFileSync(join(dir, 'report (4).pdf'), 'utf8'), 'ATTACHED');
      assert.equal((await t.api('GET', `/files/${f.body.id}`)).body.toString(), 'ATTACHED');
      // A folder upload into an existing folder reuses it; its files still never replace.
      mkdirSync(join(dir, 'pics'));
      writeFileSync(join(dir, 'pics', 'a.txt'), 'old');
      assert.equal((await up(t, 'projects/site', 'pics/a.txt', 'new')).body.path, 'projects/site/pics/a (2).txt');
      assert.equal(readFileSync(join(dir, 'pics', 'a.txt'), 'utf8'), 'old');
      assert.deepEqual(readdirSync(join(t.home, 'data', 'tmp')), [], 'no upload is left behind');
    } finally { await t.close(); }
  });

  test('a zip of a folder holding links keeps them as links and never takes what they point to', { skip: !hasZip && 'zip is not installed here' }, async () => {
    const t = await runner();
    const other = mkdtempSync(join(tmpdir(), 'aiws-zipout-'));
    homes.push(other);
    try {
      const dir = await project(t);
      mkdirSync(join(dir, 'pack', 'inner'), { recursive: true });
      writeFileSync(join(dir, 'pack', 'inner', 'ok.txt'), 'fine');
      writeFileSync(join(dir, 'pack', '-rf'), 'a name like an option');
      writeFileSync(join(other, 'secret.txt'), 'S'.repeat(5000));
      symlinkSync(join(other, 'secret.txt'), join(dir, 'pack', 'secret-link'));
      symlinkSync(other, join(dir, 'pack', 'dir-link'));
      symlinkSync(join(t.home, 'data', 'aiws.db'), join(dir, 'pack', 'db-link'));
      const r = await t.api('GET', '/fs/zip?path=projects/site/pack');
      assert.equal(r.status, 200);
      assert.equal(r.headers['content-type'], 'application/zip');
      const entries = centralDirectory(r.body);
      const byName = new Map(entries.map((e) => [e.name, e]));
      assert.deepEqual([...byName.keys()].sort(), ['pack/', 'pack/-rf', 'pack/db-link', 'pack/dir-link', 'pack/inner/', 'pack/inner/ok.txt', 'pack/secret-link']);
      for (const [n, target] of [['pack/secret-link', join(other, 'secret.txt')], ['pack/dir-link', other], ['pack/db-link', join(t.home, 'data', 'aiws.db')]]) {
        const e = byName.get(n)!;
        assert.equal((e.mode & 0o170000), 0o120000, `${n} is stored as a link`);
        assert.equal(e.size, Buffer.byteLength(target), `${n} holds only the link's target`);
      }
      assert.equal(byName.get('pack/inner/ok.txt')!.size, 4);
      assert.equal((await t.api('GET', '/fs/zip?path=projects/site/pack/dir-link')).status, 400, 'a linked folder is not zipped');
      const c = await t.conversation({ title: 'My chat' });
      writeFileSync(join(t.home, 'work', c.id, 'x.txt'), 'x');
      const cz = await t.api('GET', `/fs/zip?path=conversations/${c.id}`);
      assert.match(String(cz.headers['content-disposition']), /filename="My chat\.zip"/);
    } finally { await t.close(); }
  });
});

// Reads a zip's central directory: names, unix modes and uncompressed sizes.
function centralDirectory(buf: Buffer): { name: string; mode: number; size: number }[] {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'a zip');
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const ext = buf.readUInt32LE(p + 38);
    out.push({ name: buf.subarray(p + 46, p + 46 + nameLen).toString('utf8'), mode: ext >>> 16, size });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

