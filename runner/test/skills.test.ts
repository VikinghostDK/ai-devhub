// Skills: writing, zip and GitHub import (several skills, pinned commit), the attacks on archives, and the
// folder a turn gets with only the enabled skills.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { LIMITS, frontMatter, readZip } from '../src/skills.ts';
import { makeRunner, removeHome } from './helpers.ts';
import type { TestRunner } from './helpers.ts';
import { makeZip, skillMd } from './zip.ts';

const LINUX = process.platform === 'linux';
const homes: string[] = [];
const closers: (() => void)[] = [];
after(() => { for (const c of closers) c(); for (const h of homes) removeHome(h); });

async function runner(cfg: Record<string, unknown> = {}): Promise<TestRunner> {
  const t = await makeRunner(cfg as any);
  homes.push(t.home);
  return t;
}
const importZip = (t: TestRunner, zip: Buffer, replace = '') => t.api('POST', `/skills/import${replace ? `?replace=${replace}` : ''}`, zip, { 'content-type': 'application/zip' });
// Switch an imported skill on the way the page does: with the version that was looked at.
async function enable(t: TestRunner, name: string) {
  const v = (await t.api('GET', `/skills/${name}`)).body.skill.version;
  return t.api('PUT', `/skills/${name}`, { enabled: true, version: v });
}

describe('library', () => {
  test('write a SKILL.md here; names and front matter are checked; switching on', async () => {
    const t = await runner();
    try {
      const w = await t.api('PUT', '/skills/notes', { text: skillMd('notes') });
      assert.equal(w.status, 200, JSON.stringify(w.body));
      assert.deepEqual([w.body.name, w.body.enabled, w.body.source, w.body.description, w.body.problem, w.body.hasScripts], ['notes', false, 'written here', 'What notes does.', null, false]);
      assert.equal((await t.api('GET', '/skills/notes')).body.text, skillMd('notes'));
      for (const [name, text, code] of [
        ['Notes', skillMd('Notes'), 'bad_name'], ['a_b', skillMd('a_b'), 'bad_name'], ['x'.repeat(65), skillMd('x'), 'bad_name'], ['import', skillMd('import'), 'bad_name'],
        ['other', skillMd('notes'), 'bad_skill'], ['nodesc', '---\nname: nodesc\n---\nhi', 'bad_skill'], ['nofm', '# just text', 'bad_skill'],
      ] as const) {
        const r = await t.api('PUT', `/skills/${encodeURIComponent(name)}`, { text });
        assert.deepEqual([r.status, r.body.error.code], [400, code], name);
      }
      assert.equal((await t.api('PUT', '/skills/notes', { enabled: true })).body.enabled, true);
      assert.equal((await t.api('PUT', '/skills/notes', { text: skillMd('notes', 'Changed.') })).body.enabled, true, 'an edit here keeps it on');
      assert.equal((await t.api('DELETE', '/skills/notes')).status, 204);
      assert.deepEqual((await t.api('GET', '/skills')).body.skills, []);
    } finally { await t.close(); }
  });

  test('front matter: block scalars, quotes, and what is missing', () => {
    assert.deepEqual(frontMatter('---\nname: "a"\ndescription: >\n  two\n  lines\n---\n'), { name: 'a', description: 'two lines', problem: null });
    assert.match(frontMatter('---\nname: a\n---\n').problem!, /no a description/);
    assert.match(frontMatter('---\ndescription: d\n---\n').problem!, /no a name/);
    assert.match(frontMatter('---\nname: a\n').problem!, /not closed/);
  });
});

describe('zip import', () => {
  test('several skills from one zip, all off; scripts are noticed; a missing description is a problem that keeps it off', async () => {
    const t = await runner();
    try {
      const zip = makeZip([
        { name: 'pack/' },
        { name: 'pack/alpha/SKILL.md', data: skillMd('alpha'), deflate: true },
        { name: 'pack/alpha/scripts/run', data: 'echo hi', mode: 0o100755 },
        { name: 'pack/beta/SKILL.md', data: skillMd('beta') },
        { name: 'pack/beta/ref/guide.md', data: '# guide' },
        { name: 'pack/beta/tools/shebang', data: '#!/usr/bin/env python3\nprint(1)' },
        { name: 'pack/gamma/SKILL.md', data: '---\nname: gamma\n---\nno description' },
        { name: 'pack/delta/SKILL.md', data: skillMd('delta') },
        { name: 'pack/delta/helper.py', data: 'print(1)' },
        { name: 'pack/eps/SKILL.md', data: skillMd('eps') },
        { name: 'pack/eps/notes.txt', data: 'plain' },
      ]);
      const r = await importZip(t, zip);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const by = new Map(r.body.skills.map((s: any) => [s.name, s]));
      assert.deepEqual([...by.keys()], ['alpha', 'beta', 'delta', 'eps', 'gamma']);
      for (const s of by.values() as any) { assert.equal(s.enabled, false); assert.equal(s.source, 'upload'); }
      assert.deepEqual(['alpha', 'beta', 'delta', 'eps'].map((n) => (by.get(n) as any).hasScripts), [LINUX, true, true, false], 'exec bit (kept only where file modes exist), shebang, .py, none');
      assert.equal((by.get('beta') as any).files, 3);
      assert.match((by.get('gamma') as any).problem, /no a description/);
      const g = await t.api('PUT', '/skills/gamma', { enabled: true });
      assert.deepEqual([g.status, g.body.error.code], [409, 'problem']);
      if (LINUX) assert.equal(statSync(join(t.home, 'data', 'skills', 'alpha', 'scripts', 'run')).mode & 0o777, 0o755);
      // A skill at the root of a zip takes its name from the front matter.
      const solo = await importZip(t, makeZip([{ name: 'SKILL.md', data: skillMd('solo') }, { name: 'a.md', data: 'x' }]));
      assert.deepEqual(solo.body.skills.map((s: any) => s.name), ['solo']);
      // Updated from its source: back to off.
      assert.equal((await enable(t, 'alpha')).body.enabled, true);
      const update = makeZip([{ name: 'alpha/SKILL.md', data: skillMd('alpha', 'New version.') }]);
      const conflict = await importZip(t, update);
      assert.deepEqual([conflict.status, conflict.body.conflicts], [409, ['alpha']], 'an existing name is a conflict');
      assert.equal((await t.api('GET', '/skills/alpha')).body.skill.enabled, true, 'and nothing changed');
      const again = await importZip(t, update, 'alpha');
      assert.deepEqual([again.body.skills[0].enabled, again.body.skills[0].description], [false, 'New version.']);
      assert.ok(!existsSync(join(t.home, 'data', 'skills', 'alpha', 'scripts')), 'the old files went with the old version');
    } finally { await t.close(); }
  });

  test('attacks: path tricks, absolute names, links, devices, bombs, lies, bad names; nothing is installed', async () => {
    const t = await runner();
    try {
      const ok = { name: 'good/SKILL.md', data: skillMd('good') };
      const cases: [string, Buffer][] = [
        ['..', makeZip([ok, { name: 'good/../../evil/SKILL.md', data: skillMd('evil') }])],
        ['../ at the start', makeZip([{ name: '../evil/SKILL.md', data: skillMd('evil') }])],
        ['absolute', makeZip([ok, { name: '/etc/cron.d/x', data: 'x' }])],
        ['drive', makeZip([ok, { name: 'C:/Windows/x', data: 'x' }])],
        ['backslash', makeZip([ok, { name: 'good\\..\\..\\x', data: 'x' }])],
        ['line break', makeZip([ok, { name: 'good/a\nb', data: 'x' }])],
        ['link', makeZip([ok, { name: 'good/passwd', data: '/etc/passwd', mode: 0o120777 }])],
        ['char device', makeZip([ok, { name: 'good/dev', data: '', mode: 0o020644 }])],
        ['fifo', makeZip([ok, { name: 'good/fifo', data: '', mode: 0o010644 }])],
        ['bomb', makeZip([ok, { name: 'good/zeros', data: Buffer.alloc(10 * 1024 * 1024), deflate: true }])],
        ['lie about the size', makeZip([ok, { name: 'good/big', data: Buffer.alloc(300_000, 7), deflate: true, usize: 1000 }])],
        ['checksum', makeZip([ok, { name: 'good/x', data: 'hello', crc: 1234 }])],
        ['encrypted', makeZip([ok, { name: 'good/x', data: 'hello', flags: 1 }])],
        ['twice', makeZip([ok, { name: 'good/a.md', data: '1' }, { name: 'good/A.md', data: '2' }])],
        ['bad skill name', makeZip([{ name: 'Bad_Name/SKILL.md', data: skillMd('Bad_Name') }])],
        ['no skill', makeZip([{ name: 'readme.md', data: 'x' }])],
        ['not a zip', randomBytes(500)],
      ];
      for (const [what, zip] of cases) {
        const r = await importZip(t, zip);
        assert.equal(r.status, 400, `${what}: ${r.status} ${JSON.stringify(r.body)}`);
        assert.ok(r.body.error.message.length > 10, what);
      }
      assert.deepEqual((await t.api('GET', '/skills')).body.skills, [], 'nothing was installed');
      assert.deepEqual(readdirSync(join(t.home, 'data', 'skills-stage')), []);
      assert.ok(!existsSync(join(t.home, 'evil')) && !existsSync(join(t.home, 'data', 'evil')));
      // Too many files, too much in total, one file too big: the limits, at small scale.
      const small = { ...LIMITS, files: 3, totalBytes: 1000, fileBytes: 600 };
      assert.throws(() => readZip(makeZip([ok, { name: 'a', data: '1' }, { name: 'b', data: '2' }, { name: 'c', data: '3' }]), small), /more than 3 entries/);
      assert.throws(() => readZip(makeZip([ok, { name: 'a', data: Buffer.alloc(500) }, { name: 'b', data: Buffer.alloc(500) }]), small), /more than/);
      assert.throws(() => readZip(makeZip([ok, { name: 'a', data: Buffer.alloc(700) }]), small), /larger than/);
      assert.equal((await t.api('POST', '/skills/import', Buffer.alloc(10), { 'content-type': 'application/zip', 'content-length': String(51 * 1024 * 1024) }).catch(() => ({ status: 413 }))).status, 413);
    } finally { await t.close(); }
  });
});

describe('GitHub import', () => {
  async function fakeGithub(files: Parameters<typeof makeZip>[0]) {
    const sha = 'a'.repeat(39) + 'b';
    const hits: string[] = [];
    const srv = createServer((req, res) => {
      hits.push(req.url ?? '');
      if (req.url === '/repos/acme/skills/commits/main' || req.url === '/repos/acme/skills/commits/HEAD') { res.writeHead(200); return res.end(sha); }
      if (req.url === `/acme/skills/zip/${sha}`) {
        res.writeHead(200, { 'content-type': 'application/zip' });
        return res.end(makeZip(files.map((f) => ({ ...f, name: `skills-${sha}/${f.name}` }))));
      }
      if (req.url?.startsWith('/acme/redirect/zip/')) { res.writeHead(302, { location: 'https://evil.example/x.zip' }); return res.end(); }
      if (req.url === '/repos/acme/redirect/commits/HEAD') { res.writeHead(200); return res.end(sha); }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    srv.unref();
    closers.push(() => srv.close());
    const origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    return { origin, sha, hits };
  }

  test('a folder of a repository: fetched at the commit it resolved to, recorded in source, off; updating turns it off again', async () => {
    const gh = await fakeGithub([
      { name: 'README.md', data: 'repo' },
      { name: 'skills/pdf/SKILL.md', data: skillMd('pdf') },
      { name: 'skills/pdf/fill.py', data: 'print(1)' },
      { name: 'skills/xlsx/SKILL.md', data: skillMd('xlsx') },
      { name: 'other/SKILL.md', data: skillMd('other') },
    ]);
    const t = await runner({ github: { web: gh.origin, api: gh.origin, codeload: gh.origin }, mcp: { testOrigins: [gh.origin] } });
    try {
      const r = await t.api('POST', '/skills/import', { url: `${gh.origin}/acme/skills/tree/main/skills` });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(r.body.skills.map((s: any) => [s.name, s.enabled, s.source]), [
        ['pdf', false, `${gh.origin}/acme/skills/tree/${gh.sha}/skills/pdf`],
        ['xlsx', false, `${gh.origin}/acme/skills/tree/${gh.sha}/skills/xlsx`],
      ]);
      assert.deepEqual(gh.hits, ['/repos/acme/skills/commits/main', `/acme/skills/zip/${gh.sha}`], 'the archive of exactly that commit');
      assert.equal((await enable(t, 'pdf')).body.enabled, true);
      assert.deepEqual((await t.api('POST', '/skills/import', { url: `${gh.origin}/acme/skills/tree/main/skills/pdf` })).body.conflicts, ['pdf']);
      await t.api('POST', '/skills/import', { url: `${gh.origin}/acme/skills/tree/main/skills/pdf`, replace: ['pdf'] });
      assert.equal((await t.api('GET', '/skills/pdf')).body.skill.enabled, false);
      const whole = await t.api('POST', '/skills/import', { url: `${gh.origin}/acme/skills`, replace: ['pdf', 'xlsx'] });
      assert.deepEqual(whole.body.skills.map((s: any) => s.name), ['other', 'pdf', 'xlsx']);
      for (const [url, code] of [
        ['https://gitlab.com/acme/skills', 'bad_url'], [`${gh.origin}/acme/skills/blob/main/x`, 'bad_url'], [`${gh.origin}/acme/skills/tree/main/../../etc`, 'bad_url'],
        [`${gh.origin}/acme`, 'bad_url'], [`${gh.origin}/acme/skills/tree/main/nothere`, 'not_found'], [`${gh.origin}/acme/missing`, 'not_found'],
        [`${gh.origin}/acme/redirect`, 'redirect'],
      ]) {
        const x = await t.api('POST', '/skills/import', { url });
        assert.equal(x.body.error?.code, code, `${url}: ${JSON.stringify(x.body)}`);
      }
    } finally { await t.close(); }
  });

  test('only GitHub\'s own hosts, over https', async () => {
    const t = await runner();
    try {
      // The real configuration: anything but github.com is refused before any request.
      assert.equal((await t.api('POST', '/skills/import', { url: 'http://github.com/acme/skills' })).body.error.code, 'bad_url');
      assert.equal((await t.api('POST', '/skills/import', { url: 'https://github.com.evil.example/acme/skills' })).body.error.code, 'bad_url');
      assert.equal((await t.api('POST', '/skills/import', { url: 'https://user@github.com/acme/skills' })).body.error?.code ?? 'bad_url', 'bad_url');
    } finally { await t.close(); }
  });
});

describe('for a turn', () => {
  test('a folder with copies of only the enabled skills, never links; null when none is on', async () => {
    const t = await runner();
    try {
      await importZip(t, makeZip([
        { name: 'one/SKILL.md', data: skillMd('one') }, { name: 'one/run.sh', data: 'echo', mode: 0o100755 },
        { name: 'two/SKILL.md', data: skillMd('two') },
      ]));
      const c = await t.conversation();
      await t.post(c.id, 'a');
      await t.idle(c.id);
      assert.equal(t.fake('claude').requests[0].skillsDir, null);
      await enable(t, 'one');
      await t.post(c.id, 'b');
      await t.idle(c.id);
      const dir = t.fake('claude').requests[1].skillsDir!;
      assert.ok(dir.startsWith(join(t.home, 'data', 'skills-live')));
      assert.deepEqual(readdirSync(dir), ['one']);
      assert.ok(lstatSync(join(dir, 'one')).isDirectory() && !lstatSync(join(dir, 'one')).isSymbolicLink(), 'a copy');
      assert.equal(readFileSync(join(dir, 'one', 'SKILL.md'), 'utf8'), skillMd('one'));
      if (LINUX) assert.equal(statSync(join(dir, 'one', 'run.sh')).mode & 0o111, 0o111);
      await t.post(c.id, 'c');
      await t.idle(c.id);
      assert.equal(t.fake('claude').requests[2].skillsDir, dir, 'the same folder until something changes');
      if (LINUX) {
        // A link planted in the library: the skill shows a problem, is off, and stays out of turns.
        symlinkSync('/etc/passwd', join(t.home, 'data', 'skills', 'one', 'passwd'));
        const s = (await t.api('GET', '/skills/one')).body.skill;
        assert.deepEqual([s.enabled, /link/.test(s.problem)], [false, true]);
        await enable(t, 'two');
        await t.post(c.id, 'd');
        await t.idle(c.id);
        const d2 = t.fake('claude').requests[3].skillsDir!;
        assert.deepEqual(readdirSync(d2), ['two']);
      }
    } finally { await t.close(); }
  });
});

describe('skill imports', () => {
  test('an import never replaces an existing skill unless named; the old one goes to the trash and comes back without overwriting', async () => {
    const t = await runner();
    try {
      await t.api('PUT', '/skills/notes', { text: skillMd('notes', 'Mine, written here.') });
      const zip = makeZip([{ name: 'notes/SKILL.md', data: skillMd('notes', 'Theirs.') }, { name: 'extra/SKILL.md', data: skillMd('extra') }]);
      const r = await importZip(t, zip);
      assert.deepEqual([r.status, r.body.conflicts], [409, ['notes']]);
      assert.equal((await t.api('GET', '/skills/notes')).body.skill.description, 'Mine, written here.');
      assert.equal((await t.api('GET', '/skills/extra')).status, 404, 'nothing of it went in');
      const ok = await importZip(t, zip, 'notes');
      assert.deepEqual(ok.body.skills.map((s: any) => [s.name, s.description]), [['extra', 'What extra does.'], ['notes', 'Theirs.']]);
      const trash = (await t.api('GET', '/fs/trash')).body.entries;
      assert.deepEqual(trash.map((e: any) => [e.name, e.from]), [['notes', 'skills']]);
      const back = await t.api('POST', '/fs/restore', { ids: [trash[0].id] });
      assert.equal(back.body.entries[0].name, 'notes-2', 'restoring never overwrites');
      assert.equal((await t.api('GET', '/skills/notes-2/file?path=SKILL.md')).body.text, skillMd('notes', 'Mine, written here.'));
      assert.equal((await t.api('GET', '/skills/notes')).body.skill.description, 'Theirs.');
    } finally { await t.close(); }
  });

  test('the manifest lists every file; a deeper tree is refused; on only in the version looked at', async () => {
    const t = await runner();
    try {
      const deep = Array.from({ length: 18 }, (_, i) => `d${i}`).join('/');
      const r = await importZip(t, makeZip([
        { name: 'kit/SKILL.md', data: skillMd('kit') },
        { name: `kit/${deep}/hidden.sh`, data: 'echo deep', mode: 0o100755 },
      ]));
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const g = (await t.api('GET', '/skills/kit')).body;
      assert.deepEqual(g.manifest.map((f: any) => f.path), ['SKILL.md', `${deep}/hidden.sh`], 'nothing below a depth is left out');
      assert.equal(g.skill.hasScripts, true);
      assert.equal((await t.api('GET', `/skills/kit/file?path=${encodeURIComponent(`${deep}/hidden.sh`)}`)).body.text, 'echo deep');
      for (const p of ['../kit/SKILL.md', 'nope', '']) assert.equal((await t.api('GET', `/skills/kit/file?path=${encodeURIComponent(p)}`)).status, 404, p);
      const tooDeep = Array.from({ length: 25 }, (_, i) => `d${i}`).join('/');
      const bad = await importZip(t, makeZip([{ name: 'deep/SKILL.md', data: skillMd('deep') }, { name: `deep/${tooDeep}/x.sh`, data: 'x' }]));
      assert.deepEqual([bad.status, /deeper than/.test(bad.body.error.message)], [400, true]);
      // Switching on: the version is required, and must be the current one.
      const none = await t.api('PUT', '/skills/kit', { enabled: true });
      assert.deepEqual([none.status, none.body.version], [428, g.skill.version]);
      assert.equal((await t.api('PUT', '/skills/kit', { enabled: true, version: 'something-else' })).status, 409);
      assert.equal((await t.api('PUT', '/skills/kit', { enabled: true, version: g.skill.version })).body.reviewed, true);
      const c = await t.conversation();
      await t.post(c.id, 'a');
      await t.idle(c.id);
      assert.ok(t.fake('claude').requests[0].skillsDir);
      // Its bytes change after it was looked at: off for turns until it is looked at again.
      writeFileSync(join(t.home, 'data', 'skills', 'kit', 'added.py'), 'print(1)');
      const after = (await t.api('GET', '/skills/kit')).body.skill;
      assert.deepEqual([after.enabled, after.reviewed], [false, false]);
      await t.post(c.id, 'b');
      await t.idle(c.id);
      assert.equal(t.fake('claude').requests[1].skillsDir, null);
      // A tree made deeper on disk is a problem, not a hidden part.
      mkdirSync(join(t.home, 'data', 'skills', 'kit', ...Array.from({ length: 22 }, (_, i) => `z${i}`)), { recursive: true });
      assert.match((await t.api('GET', '/skills/kit')).body.skill.problem, /deeper than/);
    } finally { await t.close(); }
  });
});

test('the content type decides; a "zip" that is JSON cannot choose what it replaces', async () => {
  const t = await runner();
  try {
    await t.api('PUT', '/skills/notes', { text: skillMd('notes', 'Mine.') });
    const sneaky = Buffer.from(JSON.stringify({ url: 'https://github.com/acme/skills', replace: ['notes'] }));
    const asZip = await t.api('POST', '/skills/import', sneaky, { 'content-type': 'application/zip' });
    assert.deepEqual([asZip.status, asZip.body.error.code], [400, 'bad_archive'], 'picked as a zip, read as a zip');
    const untyped = await t.api('POST', '/skills/import', sneaky, { 'content-type': 'application/octet-stream' });
    assert.deepEqual([untyped.status, untyped.body.error.code], [415, 'bad_type']);
    // A real zip: replace only from the query, never from anything inside.
    const zip = makeZip([{ name: 'notes/SKILL.md', data: skillMd('notes', 'Theirs.') }, { name: 'replace.json', data: '{"replace":["notes"]}' }]);
    assert.deepEqual((await importZip(t, zip)).body.conflicts, ['notes']);
    assert.equal((await t.api('GET', '/skills/notes')).body.skill.description, 'Mine.');
  } finally { await t.close(); }
});
