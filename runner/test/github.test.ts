// The GitHub connection, names and links, and how git's answers are read. No box needed: runs everywhere.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { isBranchName, isRepoName, parseState, repoOf } from '../src/git.ts';
import { netProblem } from '../src/git-net.ts';
import { sandboxArgs } from '../src/sandbox.ts';
import { TOKEN, fakeGitHub } from './git-fakes.ts';
import type { FakeGitHub } from './git-fakes.ts';
import { makeRunner, removeHome, tempHome } from './helpers.ts';
import type { TestRunner } from './helpers.ts';

const homes: string[] = [];
after(() => { for (const h of homes) removeHome(h); });

async function withRunner(fn: (t: TestRunner, gh: FakeGitHub) => Promise<void>): Promise<void> {
  const root = tempHome();
  const gh = await fakeGitHub(root);
  const t = await makeRunner({ github: { web: gh.origin, api: gh.origin, codeload: gh.origin }, mcp: { testOrigins: [gh.origin] } });
  homes.push(t.home, root);
  try { await fn(t, gh); } finally { await t.close(); await gh.close(); }
}

describe('names', () => {
  test('owner/name: strict', () => {
    for (const s of ['o/r', 'octo-org/some.repo_1', 'user_corp/x', 'o/.github']) assert.ok(isRepoName(s), s);
    for (const s of ['o', 'o/', '/r', 'o/r/x', '../r', 'o/..', 'o/.', '-o/r', 'o/r.git', 'o/r r', 'o/r\n', 'o/r?x', 'o@x/r', 'o/%2e', null, 7]) assert.ok(!isRepoName(s), String(s));
  });

  test('links and remote addresses: only GitHub, only the name', () => {
    const web = 'https://github.com';
    for (const s of ['https://github.com/o/r', 'https://github.com/o/r.git', 'https://github.com/o/r/', 'git@github.com:o/r.git', 'ssh://git@github.com/o/r',
      `https://x:${TOKEN}@github.com/o/r.git`]) assert.equal(repoOf(s, web), 'o/r', s);
    for (const s of ['https://github.com.evil.example/o/r', 'https://evil.example/o/r', 'http://github.com/o/r', 'https://github.com/o/r/tree/main', 'https://github.com/o',
      'ext::sh -c x', '/etc/passwd', 'file:///x/o/r', 'git@evil.example:o/r', 'https://github.com/o/r?x=1', '', null]) assert.equal(repoOf(s, web), null, String(s));
    assert.equal(repoOf('git@github.com:o/r.git', web, false), null);
  });

  test('branch names', () => {
    for (const s of ['main', 'feature/x-1', 'ø/æ', 'a.b', 'fix#1', 'quo"te']) assert.ok(isBranchName(s), s);
    for (const s of ['', '-x', '--orphan', 'a b', 'a..b', 'a/', '/a', 'a//b', '.a', 'a/.b', 'a.lock', 'a.lock/b', 'a~1', 'a^', 'a:b', 'a?', 'a*', 'a[', 'a\\b', '@', 'a@{1}', 'HEAD', 'a.',
      'a\nb', 'x'.repeat(201), '\ud800', null]) assert.ok(!isBranchName(s), JSON.stringify(s));
  });
});

test('git\'s complaints become sentences of ours, whatever the text holds', () => {
  const say = (s: string, o = {}) => netProblem(`${s} ${TOKEN}`, { token: true, branch: 'main', push: true, ...o });
  assert.match(say('! [rejected] main -> main (fetch first)'), /Update from GitHub first/);
  assert.match(say('remote: error: GH006: Protected branch update failed'), /protected/);
  assert.match(say('remote: Permission to o/r.git denied to octo.\nfatal: unable to access: The requested URL returned error: 403'), /Contents: read and write/);
  assert.match(say('fatal: Authentication failed for x'), /expired/);
  assert.match(say('fatal: could not read Username for x: terminal prompts disabled', { token: false }), /no such public repository/);
  assert.match(say('refusing to allow a Personal Access Token to create or update workflow `x` without `workflow` scope'), /workflow files/);
  assert.match(say('fatal: unable to access x: Could not resolve host'), /could not be reached/);
  for (const s of ['anything', '[remote rejected]', 'redirect', 'SSL', 'index-pack']) assert.doesNotMatch(say(s), /FAKE|github_pat/);
});

test('reading a state: odd names, limits, and a repository that is not used', () => {
  const sec = (o: Record<string, string | Buffer | number>) => Buffer.concat(Object.entries(o).flatMap(([n, v]) => {
    const d = typeof v === 'number' ? Buffer.alloc(0) : Buffer.from(v as string);
    return [Buffer.from(`${n} ${typeof v === 'number' ? v : 0} ${d.length}\n`), d];
  }));
  const z = '0'.repeat(40);
  const a = 'a'.repeat(40);
  const raw = (st: string, ...p: (string | Buffer)[]) => Buffer.concat([Buffer.from(`:100644 100644 ${a} ${z} ${st}\0`), ...p.flatMap((x) => [Buffer.from(x as string), Buffer.from('\0')])]);
  const r = parseState(sec({
    format: 'sha1\n', head: 'refs/heads/main\n', log: `${a}\x001700000000\0Subject\n`, config: 1, unfinished: '',
    raw: Buffer.concat([raw('M', 'tab\tline\nname'), raw('R090', 'old', ':new'), raw('M', Buffer.from([0xff, 0x41])), raw('U', 'c'), raw('M', 'c')]),
    counts: '3\t1\ttab\tline\nname\x000\t0\t\0old\0:new\0-\t-\tc\0',
  }), 'https://github.com');
  assert.deepEqual(r.state.files.map((f) => [f.path, f.from, f.status, f.additions, f.binary]),
    [[':new', 'old', 'renamed', 0, false], ['c', null, 'conflict', null, true], ['tab\tline\nname', null, 'modified', 3, false]]);
  assert.equal(r.state.truncated, true, 'a name that is not UTF-8 is left out and said');
  assert.deepEqual(r.state.head, { sha: a, subject: 'Subject', at: 1_700_000_000_000 });
  assert.equal(parseState(sec({ format: 'sha1\n', raw: Buffer.concat([raw('M', 'a'), raw('M', 'b')]) }), 'https://github.com', 1).state.files.length, 1);
  for (const o of [{ format: 128 }, { format: 'sha256\n' }, { format: 'sha1\n', config: 'core.bare\ntrue\0' }, { format: 'sha1\n', config: 'core.worktree\n/elsewhere\0' }]) {
    const x = parseState(sec(o as any), 'https://github.com').state;
    assert.ok(!x.repository && x.problem, JSON.stringify(o));
  }
});

test('a box without network, and one that keeps its environment out of the process list', () => {
  const o = { cwd: '/w', writable: false, home: '/home/x', binds: [], env: { SECRET: 'hush' }, gitFront: null };
  const usual = sandboxArgs(['true'], o, () => false);
  assert.ok(usual.includes('--share-net') && usual.includes('hush') && usual.includes('--clearenv'));
  const args = sandboxArgs(['true'], { ...o, net: false, envFromProcess: true }, () => false);
  assert.ok(args.includes('--unshare-all') && !args.includes('--share-net') && !args.join(' ').includes('hush'));
});

test('the connection: checked first, never shown, identity kept', async () => {
  await withRunner(async (t, gh) => {
    const empty = { connected: false, login: null, name: '', email: '', expiresAt: null };
    assert.deepEqual((await t.api('GET', '/github')).body, empty);
    for (const token of ['', 'short', 'x'.repeat(30), 'with space'.repeat(4), `${TOKEN}\nX: y`]) {
      const r = await t.api('PUT', '/github', { token });
      assert.deepEqual([r.status, r.body.error.code], [400, 'bad_token']);
    }
    assert.ok(!existsSync(join(t.home, 'data', 'github.json')), 'nothing stored');

    const r = await t.api('PUT', '/github', { token: ` ${TOKEN}\n` });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { connected: true, login: 'octo', name: 'Octo Cat', email: '42+octo@users.noreply.github.com', expiresAt: '2027-01-31T08:00:00.000Z' });
    const file = join(t.home, 'data', 'github.json');
    if (process.platform === 'linux') assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.ok(readFileSync(file, 'utf8').includes(TOKEN));

    assert.equal((await t.api('PUT', '/github', { name: 'Me', email: 'me@example.com' })).body.name, 'Me');
    for (const b of [{ name: 'a<b' }, { name: '...' }, { name: 'a\nb' }, { email: 'nope' }, { email: 'a b@c' }, { token: 7 }, { name: null }]) assert.equal((await t.api('PUT', '/github', b)).status, 400, JSON.stringify(b));
    assert.equal((await t.api('PUT', '/github', { email: '' })).body.email, '42+octo@users.noreply.github.com', 'empty: GitHub\'s own again');

    assert.equal((await t.api('DELETE', '/github')).status, 204);
    assert.deepEqual((await t.api('GET', '/github')).body, { ...empty, name: 'Me', email: '42+octo@users.noreply.github.com' });
    assert.ok(!readFileSync(file, 'utf8').includes(TOKEN));

    // Forgotten while GitHub was still asked: it stays forgotten.
    gh.onUser = async () => { assert.equal((await t.api('DELETE', '/github')).status, 204); };
    assert.equal((await t.api('PUT', '/github', { token: TOKEN })).status, 409);
    assert.equal((await t.api('GET', '/github')).body.connected, false);
  });
});

test('requests that make no sense are refused before anything runs', async () => {
  await withRunner(async (t, gh) => {
    await t.api('POST', '/projects', { name: 'P' });
    const code = async (m: string, p: string, b?: unknown) => { const r = await t.api(m, p, b); return [r.status, r.body.error?.code]; };
    assert.deepEqual(await code('GET', '/projects/Nope/git'), [404, 'not_found']);
    assert.deepEqual((await t.api('GET', '/projects/P/git')).body, { repository: false, problem: null, branch: null, head: null, remote: null, upstream: false,
      ahead: null, behind: null, branches: [], defaultBranch: null, files: [], truncated: false, busy: false, stamp: '' });
    for (const b of [{}, { repo: 'o/r' }, { repo: 'o/r', project: '../x' }, { repo: 'https://evil.example/o/r', project: 'X' }, { repo: 'o/r', project: 'X', branch: '--upload-pack=x' }]) {
      assert.equal((await t.api('POST', '/github/clone', b)).status, 400, JSON.stringify(b));
    }
    assert.deepEqual(await code('POST', '/github/clone', { repo: 'o/r', project: 'P' }), [409, 'exists']);
    assert.deepEqual(await code('GET', '/github/jobs/x'), [404, 'not_found']);
    const sha = 'a'.repeat(40);
    assert.deepEqual(await code('POST', '/projects/P/git/push', { remote: 'o/r', branch: 'main', sha }), [409, 'not_connected']);
    assert.deepEqual(await code('POST', '/projects/P/git/push', { remote: 'o/r', branch: 'main', sha: 'HEAD' }), [400, 'bad_request']);
    assert.deepEqual(await code('POST', '/projects/P/git/pull', { remote: 'o/r', branch: '-x' }), [400, 'bad_branch']);
    assert.deepEqual(await code('POST', '/projects/P/git/pull', { remote: 'o/r', branch: 'main' }), [409, 'no_repository']);
    assert.deepEqual(await code('POST', '/projects/P/git/commit', { message: 'x', paths: ['a'], stamp: '' }), [409, 'no_identity']);
    assert.deepEqual(await code('POST', '/projects/P/git/commit', { message: ' ', paths: ['a'], stamp: '' }), [400, 'bad_request']);
    const pr = { remote: 'o/r', head: 'x', base: 'main', title: 'T', body: '', draft: false };
    assert.deepEqual(await code('POST', '/projects/P/git/pull-request', pr), [409, 'not_connected']);
    await t.api('PUT', '/github', { token: TOKEN });
    assert.deepEqual(await code('POST', '/projects/P/git/pull-request', pr), [409, 'stale']);
    assert.deepEqual(await code('POST', '/projects/P/git/pull-request', { ...pr, head: 'main' }), [400, 'bad_request']);
    assert.ok(!gh.requests.some((r) => r.url !== '/user'), 'GitHub heard of none of it');
    assert.equal(t.runner.engine.writers.size, 0, 'no lock is left');
    if (process.platform !== 'linux') {
      mkdirSync(join(t.home, 'projects', 'P', '.git'));
      assert.match((await t.api('GET', '/projects/P/git')).body.problem, /cannot read|Linux/);
    }
  });
});
