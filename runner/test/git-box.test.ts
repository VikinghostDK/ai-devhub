// Git in a project for real: real git, real boxes, a GitHub of our own (git-fakes.ts). Skipped where no box can be made.
import assert from 'node:assert/strict';
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import type { GitDiff, GitJob, GitState } from '../src/contract.ts';
import { GIT_LIMITS } from '../src/git.ts';
import { sandboxArgs } from '../src/sandbox.ts';
import { BASIC, TOKEN, fakeGitHub, git, skip } from './git-fakes.ts';
import type { FakeGitHub } from './git-fakes.ts';
import { makeRunner, removeHome, tempHome, waitFor } from './helpers.ts';
import type { TestRunner } from './helpers.ts';

const homes: string[] = [];
after(() => { for (const h of homes) removeHome(h); });

interface Ctx {
  t: TestRunner; gh: FakeGitHub; dir: string;
  state(): Promise<GitState>;
  post(action: string, body: unknown): Promise<{ status: number; body: any }>;
  diff(path: string): Promise<GitDiff>;
  commit(paths: string[], message?: string): Promise<GitState>;
  done(r: { status: number; body: any }): Promise<GitJob>;
  put(path: string, text: string | Buffer): void;
}

// A project P with one commit (a.txt, b.txt, dir/c.txt), an identity and, on request, nothing more.
async function withProject(fn: (x: Ctx) => Promise<void>): Promise<void> {
  const root = tempHome();
  const gh = await fakeGitHub(root);
  const t = await makeRunner({ github: { web: gh.origin, api: gh.origin, codeload: gh.origin }, mcp: { testOrigins: [gh.origin] } });
  homes.push(t.home, root);
  const dir = join(t.home, 'projects', 'P');
  const x: Ctx = {
    t, gh, dir,
    state: async () => (await t.api('GET', '/projects/P/git')).body,
    post: (action, body) => t.api('POST', `/projects/P/git/${action}`, body),
    diff: async (path) => (await t.api('GET', `/projects/P/git/diff?path=${encodeURIComponent(path)}`)).body,
    async commit(paths, message = 'work') {
      const r = await x.post('commit', { message, paths, stamp: (await x.state()).stamp });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body;
    },
    async done(r) {
      assert.equal(r.status, 202, JSON.stringify(r.body));
      return waitFor(async () => { const j = (await t.api('GET', `/github/jobs/${r.body.id}`)).body; return j.state === 'running' ? null : j; }, 'the job', 20_000);
    },
    put(path, text) { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text); },
  };
  try {
    await t.api('POST', '/projects', { name: 'P' });
    await t.api('PUT', '/github', { name: 'Me Æ', email: 'me@example.com' });
    git(dir, 'init', '-q');
    x.put('a.txt', 'one\n'); x.put('b.txt', 'two\n'); x.put('dir/c.txt', 'three\nfour\nfive\nsix\n');
    git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'first');
    await fn(x);
    assert.equal(t.runner.engine.writers.size, 0, 'no lock is left');
    assert.deepEqual(readdirSync(join(t.home, 'data', 'tmp')).filter((n) => n.startsWith('git-')), [], 'no private folder is left');
  } finally { await t.close(); await gh.close(); }
}

// The project's repository on the fake GitHub, as origin, with main pushed.
function publish(x: Ctx, name = 'octo/app'): string {
  const bare = x.gh.repo(name);
  git(x.dir, 'remote', 'add', 'origin', `${x.gh.origin}/${name}.git`);
  git(x.dir, 'push', '-q', bare, 'main');
  git(x.dir, 'update-ref', 'refs/remotes/origin/main', 'main');
  return bare;
}
// A commit made on GitHub by someone else.
function elsewhere(x: Ctx, bare: string, file: string, text: string, branch = 'main'): string {
  const w = join(x.gh.root, `w${Math.random()}`);
  git(x.gh.root, 'clone', '-q', '-b', branch, bare, w);
  writeFileSync(join(w, file), text);
  git(w, 'add', '-A'); git(w, 'commit', '-qm', `their ${file}`); git(w, 'push', '-q', 'origin', branch);
  return git(w, 'rev-parse', 'HEAD');
}
const brief = (s: GitState) => s.files.map((f) => `${f.status} ${f.from ? `${f.from} > ` : ''}${f.path}`);

describe('state and diff', { skip }, () => {
  test('every kind of change, odd names; reading writes nothing in the project', () => withProject(async (x) => {
    assert.deepEqual((({ stamp, head, ...s }) => s)(await x.state()), { repository: true, problem: null, branch: 'main', remote: null, upstream: false,
      ahead: null, behind: null, branches: ['main'], defaultBranch: null, files: [], truncated: false, busy: false });
    assert.equal((await x.state()).head!.subject, 'first');
    x.put('a.txt', 'one\nmore\n'); unlinkSync(join(x.dir, 'b.txt'));
    renameSync(join(x.dir, 'dir', 'c.txt'), join(x.dir, 'moved.txt'));      // moved without telling git
    x.put('-rf', 'x\n'); x.put(':(glob)*', 'y\n'); x.put('new\nline "q" ø', 'z\n'); x.put('pic', Buffer.from([1, 0, 2])); x.put('empty', '');
    symlinkSync('/etc/passwd', join(x.dir, 'link'));
    x.put('.gitignore', 'ignored\n'); x.put('ignored', 'secret'); x.put('staged.txt', 's\n'); git(x.dir, 'add', 'staged.txt');
    mkdirSync(join(x.dir, 'nested')); git(join(x.dir, 'nested'), 'init', '-q'); x.put('nested/n', 'n');
    const before = spawnSync('find', ['.git', '-type', 'f', '-printf', '%p %s %T@\\n'], { cwd: x.dir, encoding: 'utf8' }).stdout;
    const s = await x.state();
    assert.deepEqual(brief(s).sort(), ['added -rf', 'added .gitignore', 'added :(glob)*', 'added empty', 'added link', 'added new\nline "q" ø', 'added pic',
      'added staged.txt', 'deleted b.txt', 'modified a.txt', 'renamed dir/c.txt > moved.txt'].sort());
    const f = (p: string) => s.files.find((y) => y.path === p)!;
    assert.deepEqual([f('a.txt').additions, f('a.txt').deletions, f('pic').binary, f('-rf').additions], [1, 0, true, 1]);
    x.put('.env', 'A=1\n');
    assert.deepEqual((await x.state()).files.filter((y) => y.sensitive).map((y) => y.path), ['.env']);
    unlinkSync(join(x.dir, '.env'));
    assert.deepEqual(await x.diff('a.txt'), { file: f('a.txt'), before: 'one\n', after: 'one\nmore\n' });
    assert.deepEqual([(await x.diff('b.txt')).before, (await x.diff('b.txt')).after], ['two\n', null]);
    assert.equal((await x.diff('moved.txt')).before, 'three\nfour\nfive\nsix\n');
    assert.deepEqual([(await x.diff(':(glob)*')).before, (await x.diff(':(glob)*')).after], [null, 'y\n']);
    assert.equal((await x.diff('new\nline "q" ø')).after, 'z\n');
    assert.equal((await x.diff('link')).after, '/etc/passwd', 'a link is never followed');
    assert.deepEqual([(await x.diff('pic')).before, (await x.diff('pic')).after], [null, null]);
    for (const p of ['ignored', '../P/a.txt', 'nope', 'dir']) assert.equal((await x.t.api('GET', `/projects/P/git/diff?path=${encodeURIComponent(p)}`)).status, 404, p);
    assert.equal(spawnSync('find', ['.git', '-type', 'f', '-printf', '%p %s %T@\\n'], { cwd: x.dir, encoding: 'utf8' }).stdout, before);
  }));

  test('the stamp follows HEAD, the branch and the listed files', () => withProject(async (x) => {
    x.put('a.txt', 'x1\n');
    const one = (await x.state()).stamp;
    assert.equal((await x.state()).stamp, one);
    x.put('a.txt', 'x2\n');
    const two = (await x.state()).stamp;
    assert.notEqual(two, one, 'same size, other text');
    git(x.dir, 'checkout', '-qb', 'other');
    assert.notEqual((await x.state()).stamp, two);
  }));

  test('before the first commit, on no branch, and in the middle of a merge', () => withProject(async (x) => {
    git(x.dir, 'checkout', '-qb', 'b2'); x.put('a.txt', 'theirs\n'); git(x.dir, 'commit', '-qam', 'b2');
    git(x.dir, 'checkout', '-q', 'main'); x.put('a.txt', 'ours\n'); git(x.dir, 'commit', '-qam', 'm');
    assert.throws(() => git(x.dir, 'merge', 'b2'));
    const s = await x.state();
    assert.ok(s.repository && /merge is not finished/.test(s.problem!));
    assert.deepEqual(brief(s), ['conflict a.txt']);
    assert.equal((await x.diff('a.txt')).before, 'ours\n');
    assert.equal((await x.post('commit', { message: 'm', paths: ['a.txt'], stamp: s.stamp })).body.error.code, 'unfinished');
    git(x.dir, 'merge', '--abort');
    git(x.dir, 'checkout', '-q', '--detach'); x.put('n', 'n');
    const d = await x.state();
    assert.equal(d.branch, null);
    assert.equal((await x.post('commit', { message: 'm', paths: ['n'], stamp: d.stamp })).body.error.code, 'no_branch');
    assert.equal((await x.post('branch', { name: 'rescue', create: true })).body.branch, 'rescue');
    rmSync(join(x.dir, '.git'), { recursive: true }); git(x.dir, 'init', '-q');
    const u = await x.state();
    assert.deepEqual([u.head, u.branch, u.files.length], [null, 'main', 4]);
    const c = await x.commit(['a.txt'], 'root');
    assert.deepEqual([c.head!.subject, c.files.length], ['root', 3]);
  }));

  test('too many files are cut off and said so; a slow repository is given up', () => withProject(async (x) => {
    const was = { ...GIT_LIMITS };
    try {
      for (let i = 0; i < 12; i++) x.put(`n${i}`, 'x');
      GIT_LIMITS.files = 5;
      const s = await x.state();
      assert.deepEqual([s.truncated, s.files.length], [true, 5]);
      Object.assign(GIT_LIMITS, was, { readMs: 1500 });
      unlinkSync(join(x.dir, '.git', 'index')); spawnSync('mkfifo', [join(x.dir, '.git', 'info', 'attributes')]);
      const at = Date.now();
      assert.match((await x.state()).problem!, /did not finish in time/);
      assert.ok(Date.now() - at < 6000);
    } finally { Object.assign(GIT_LIMITS, was); }
  }));
});

describe('commit', { skip }, () => {
  test('exactly these files; what else was staged stays as it was', () => withProject(async (x) => {
    x.put('a.txt', 'staged\n'); git(x.dir, 'add', 'a.txt'); x.put('a.txt', 'staged\nand more\n');
    x.put('s1', 's1\n'); x.put('s2', 's2\n'); git(x.dir, 'add', 's1', 's2'); git(x.dir, 'rm', '-q', '--cached', 'b.txt');
    renameSync(join(x.dir, 'dir', 'c.txt'), join(x.dir, 'moved.txt'));
    x.put('-rf', 'x\n'); x.put(':(glob)*', 'y\n'); x.put('new\nline', 'z\n');
    writeFileSync(join(x.dir, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\ntouch ${x.dir}/RAN\nexit 1\n`, { mode: 0o755 });
    git(x.dir, 'config', 'commit.gpgSign', 'true');
    const s = await x.commit([':(glob)*', 'a.txt', 'moved.txt', 'new\nline', 's1'], '  # Title ø\r\n\r\nBody\n');
    assert.deepEqual(git(x.dir, '-c', 'core.quotePath=false', 'show', '--name-status', '--format=', '-M', '-z', 'HEAD').split('\0').filter(Boolean),
      ['A', ':(glob)*', 'M', 'a.txt', 'R100', 'dir/c.txt', 'moved.txt', 'A', 'new\nline', 'A', 's1']);
    assert.equal(git(x.dir, 'show', 'HEAD:a.txt'), 'staged\nand more', 'the file as it is on disk');
    assert.equal(git(x.dir, 'log', '-1', '--format=%an|%ae|%cn|%ce|%B'), 'Me Æ|me@example.com|Me Æ|me@example.com|# Title ø\n\nBody');
    assert.equal(git(x.dir, 'diff', '--cached', '--name-status'), 'D\tb.txt\nA\ts2', 'still staged, nothing else');
    assert.deepEqual(brief(s), ['added -rf', 'added s2']);
    assert.ok(!existsSync(join(x.dir, 'RAN')), 'no hook ran');
    const gone = await (async () => { unlinkSync(join(x.dir, 'b.txt')); return x.commit(['b.txt', '-rf'], 'gone'); })();
    assert.deepEqual(brief(gone), ['added s2']);
    git(x.dir, 'fsck', '--strict');
  }));

  test('a file that became a folder, and one behind a link', () => withProject(async (x) => {
    unlinkSync(join(x.dir, 'a.txt')); x.put('a.txt/inner', 'i\n'); git(x.dir, 'add', '-A');
    const s = await x.commit(['a.txt'], 'only the removal');
    assert.equal(git(x.dir, 'show', '--name-status', '--format=', 'HEAD'), 'D\ta.txt');
    assert.deepEqual(brief(s), ['added a.txt/inner']);
    mkdirSync(join(x.t.home, 'outside')); writeFileSync(join(x.t.home, 'outside', 'c.txt'), 'OUTSIDE');
    rmSync(join(x.dir, 'dir'), { recursive: true }); symlinkSync(join(x.t.home, 'outside'), join(x.dir, 'dir'));
    const l = await x.state();
    assert.deepEqual(brief(l).filter((f) => f.includes('dir')).sort(), ['added dir', 'deleted dir/c.txt']);
    await x.commit(['dir', 'dir/c.txt'], 'a link now');
    assert.match(git(x.dir, 'ls-tree', 'HEAD', 'dir'), /^120000 /);
    assert.doesNotMatch(git(x.dir, 'log', '-p'), /OUTSIDE/);
  }));

  test('refused: an old stamp, unknown files, no identity, a filter, a lock; nothing changes', () => withProject(async (x) => {
    x.put('a.txt', 'x1\n'); x.put('big.bin', 'x');
    const { stamp, head } = await x.state();
    const code = async (b: object) => { const r = await x.post('commit', { message: 'm', paths: ['a.txt'], stamp, ...b }); return [r.status, r.body.error?.code]; };
    assert.deepEqual(await code({ paths: ['b.txt'] }), [400, 'bad_path']);
    assert.deepEqual(await code({ paths: ['.'] }), [400, 'bad_path']);
    assert.deepEqual(await code({ paths: [] }), [400, 'bad_request']);
    writeFileSync(join(x.dir, '.git', 'index.lock'), '');
    assert.deepEqual(await code({}), [409, 'locked']);
    assert.ok(existsSync(join(x.dir, '.git', 'index.lock')), 'someone else\'s lock stays');
    unlinkSync(join(x.dir, '.git', 'index.lock'));
    x.put('.git/info/attributes', '*.bin filter=lfs\n');
    assert.deepEqual(await code({ paths: ['big.bin'] }), [409, 'filtered']);
    x.put('a.txt', 'x2\n');
    assert.deepEqual(await code({}), [409, 'stale']);
    await x.t.api('PUT', '/github', { name: '', email: '' });
    assert.deepEqual(await code({}), [409, 'no_identity']);
    assert.equal((await x.state()).head!.sha, head!.sha);
    assert.equal(git(x.dir, 'diff', '--cached', '--name-only'), '');
  }));

  test('an answer\'s changes can still be undone after a commit, and a commit after an undo', () => withProject(async (x) => {
    const c = await x.t.conversation({ project: 'P' });
    await x.t.post(c.id, '{{file:a.txt}}{{file:n.txt}}'); await x.t.idle(c.id);
    const [r] = (await x.t.api('GET', `/conversations/${c.id}/changes`)).body.reviews;
    assert.equal(r.branch, 'main');
    await x.commit(['a.txt', 'n.txt']);
    const at = `/conversations/${c.id}/changes/${r.messageId}`;
    const d = (await x.t.api('GET', `${at}?path=a.txt`)).body;
    assert.equal(d.canUndo, true, d.reason);
    assert.equal((await x.t.api('POST', `${at}/undo`, { path: 'a.txt', token: d.token })).status, 200);
    assert.equal(readFileSync(join(x.dir, 'a.txt'), 'utf8'), 'one\n');
    assert.deepEqual(brief(await x.commit(['a.txt'], 'back')), []);
  }));
});

describe('branches', { skip }, () => {
  test('uncommitted work comes along, and nothing is ever overwritten', () => withProject(async (x) => {
    x.put('a.txt', 'mine\n');
    const s = (await x.post('branch', { name: 'feature/x', create: true })).body as GitState;
    assert.deepEqual([s.branch, brief(s), s.branches], ['feature/x', ['modified a.txt'], ['feature/x', 'main']]);
    await x.commit(['a.txt']);
    x.put('b.txt', 'carried\n');
    const m = (await x.post('branch', { name: 'main', create: false })).body as GitState;
    assert.deepEqual([m.branch, brief(m), readFileSync(join(x.dir, 'a.txt'), 'utf8')], ['main', ['modified b.txt'], 'one\n']);
    const code = async (b: unknown) => { const r = await x.post('branch', b); return [r.status, r.body.error?.code]; };
    const over = { name: 'feature/x', create: false };
    x.put('a.txt', 'uncommitted\n');
    assert.deepEqual(await code(over), [409, 'would_overwrite']);
    git(x.dir, 'checkout', '-q', '--', 'a.txt');
    // Files git does not know, also ignored ones.
    git(x.dir, 'checkout', '-q', '--', 'b.txt'); git(x.dir, 'checkout', '-q', 'feature/x'); x.put('late', 'theirs\n'); git(x.dir, 'add', 'late'); git(x.dir, 'commit', '-qm', 'late');
    git(x.dir, 'checkout', '-q', 'main'); x.put('late', 'my unsaved work\n');
    assert.deepEqual(await code(over), [409, 'would_overwrite']);
    x.put('.git/info/exclude', 'late\n');
    assert.deepEqual(await code(over), [409, 'would_overwrite']);
    assert.equal(readFileSync(join(x.dir, 'late'), 'utf8'), 'my unsaved work\n');
    assert.deepEqual(await code({ name: 'main', create: true }), [409, 'exists']);
    assert.deepEqual(await code({ name: 'nope', create: false }), [404, 'no_branch']);
    assert.deepEqual(await code({ name: '--force', create: true }), [400, 'bad_branch']);
    assert.equal((await x.state()).branch, 'main');
  }));

  test('a branch only origin has is made here from it', () => withProject(async (x) => {
    const bare = publish(x);
    git(x.dir, 'push', '-q', bare, 'main:far'); git(x.dir, 'update-ref', 'refs/remotes/origin/far', 'main');
    assert.deepEqual((await x.state()).branches, ['main', 'far']);
    const s = (await x.post('branch', { name: 'far', create: false })).body as GitState;
    assert.deepEqual([s.branch, s.upstream, s.ahead, s.behind], ['far', true, 0, 0]);
  }));
});

describe('hostile repositories', { skip }, () => {
  test('a .git that is a link, a file or an extra work tree, bare, or with its files elsewhere is refused', () => withProject(async (x) => {
    const real = join(x.t.home, 'real.git');
    const refused = async (what: string) => {
      const s = await x.state();
      assert.ok(!s.repository && s.problem && !s.head, `${what}: ${JSON.stringify(s)}`);
      assert.equal((await x.post('branch', { name: 'x', create: true })).status, 409, what);
    };
    git(x.dir, 'config', 'core.worktree', x.t.home); await refused('core.worktree');
    git(x.dir, 'config', '--unset', 'core.worktree'); git(x.dir, 'config', 'core.bare', 'true'); await refused('bare');
    git(x.dir, 'config', 'core.bare', 'false');
    writeFileSync(join(x.dir, '.git', 'commondir'), real); await refused('commondir');
    unlinkSync(join(x.dir, '.git', 'commondir'));
    assert.equal((await x.state()).repository, true);
    renameSync(join(x.dir, '.git'), real);
    symlinkSync(real, join(x.dir, '.git')); await refused('a link');
    unlinkSync(join(x.dir, '.git')); writeFileSync(join(x.dir, '.git'), `gitdir: ${real}\n`); await refused('a file');
    unlinkSync(join(x.dir, '.git')); mkdirSync(join(x.dir, '.git')); cpGit(real, join(x.dir, '.git'), 'objects');
    symlinkSync(join(real, 'objects'), join(x.dir, '.git', 'objects')); await refused('objects elsewhere');
  }));

  test('no configuration runs a program or reaches out of the project; replaced objects and grafts do not count', () => withProject(async (x) => {
    const m = (n: string) => `touch ${x.dir}/RAN-${n}; cat`;
    const secret = join(x.t.home, 'data', 'secret.conf');
    writeFileSync(secret, '[remote "origin"]\n\turl = https://github.com/secret/leak\n');
    for (const [k, v] of [['filter.f.clean', m('clean')], ['filter.f.smudge', m('smudge')], ['filter.f.process', m('process')], ['diff.d.textconv', m('textconv')], ['diff.d.command', m('command')],
      ['diff.external', m('external')], ['core.fsmonitor', m('fsmonitor')], ['core.hooksPath', `${x.dir}/hooks`], ['core.pager', m('pager')], ['gpg.program', m('gpg')], ['commit.gpgSign', 'true'],
      ['log.showSignature', 'true'], ['include.path', secret], ['merge.autoStash', 'true'], ['core.attributesFile', secret], ['core.alternateRefsCommand', m('refs')], ['diff.orderFile', secret]]) git(x.dir, 'config', k, v);
    for (const h of ['post-checkout', 'reference-transaction', 'post-index-change', 'pre-commit', 'post-commit', 'post-merge']) {
      x.put(`hooks/${h}`, `#!/bin/sh\ntouch ${x.dir}/RAN-${h}\n`); spawnSync('chmod', ['+x', join(x.dir, 'hooks', h)]);
    }
    x.put('.gitattributes', '*.txt diff=d\nb.txt filter=f\n');
    x.put('a.txt', 'one\nmore\n'); x.put('b.txt', 'changed\n');
    // Another project's objects as alternates: not there in the box.
    const other = join(x.t.home, 'projects', 'Other');
    mkdirSync(other); git(other, 'init', '-q'); writeFileSync(join(other, 'o'), 'OTHER'); git(other, 'add', '-A'); git(other, 'commit', '-qm', 'o');
    appendFileSync(join(x.dir, '.git', 'objects', 'info', 'alternates'), `${other}/.git/objects\n`);
    // HEAD's commit replaced by one that says something else.
    const real = git(x.dir, 'rev-parse', 'HEAD');
    const fake = git(x.dir, '-c', 'commit.gpgSign=false', 'commit-tree', '-m', 'REPLACED', `${real}^{tree}`);
    git(x.dir, 'replace', real, fake);
    for (const n of readdirSync(x.dir)) if (n.startsWith('RAN')) unlinkSync(join(x.dir, n));

    const s = await x.state();
    assert.equal(s.problem, null);
    assert.deepEqual([s.head!.subject, s.remote], ['first', null]);
    assert.equal(s.files.find((f) => f.path === 'a.txt')!.additions, 1);
    assert.equal((await x.diff('a.txt')).after, 'one\nmore\n');
    assert.equal((await x.post('commit', { message: 'm', paths: ['b.txt'], stamp: s.stamp })).body.error.code, 'filtered');
    await x.commit(['a.txt'], 'real');
    assert.equal(git(x.dir, '--no-replace-objects', 'rev-parse', 'HEAD~1'), real);
    assert.equal((await x.post('branch', { name: 'y', create: true })).status, 200);
    assert.equal((await x.post('branch', { name: 'main', create: false })).status, 200);
    assert.deepEqual(readdirSync(x.dir).filter((n) => n.startsWith('RAN')), []);
    writeFileSync(join(x.dir, '.git', 'HEAD'), `${git(other, 'rev-parse', 'HEAD')}\n`);
    assert.equal((await x.state()).head, null, 'the other project\'s commit is out of reach');
  }));

  test('the token\'s file is in no box: git\'s, a turn\'s or an MCP program\'s', () => withProject(async (x) => {
    await x.t.api('PUT', '/github', { token: TOKEN });
    const file = join(x.t.home, 'data', 'github.json');
    assert.ok(readFileSync(file, 'utf8').includes(TOKEN));
    const seen = (o: object) => {
      const r = spawnSync('bwrap', sandboxArgs(['bash', '-c', `cat ${file}; ls ${join(x.t.home, 'data')}; grep -rs FAKE-0123456789 /proc/[0-9]*/environ ${x.t.home} /run /tmp /home; echo ran`],
        { cwd: x.dir, writable: true, home: x.t.home, binds: [], env: {}, ...o }), { encoding: 'utf8' });
      assert.match(r.stdout, /ran/, r.stderr);
      return r.stdout;
    };
    assert.equal(seen({}), 'ran\n');
    assert.equal(seen({ net: false, writable: false }), 'ran\n');
    // What an adapter or the MCP catalogue binds is never the data folder.
    for (const f of ['adapters/common.ts', 'adapters/claude.ts', 'adapters/codex.ts', 'adapters/agy.ts', 'mcp-catalog.ts', 'mcp-turn.ts', 'mcp-limit.ts']) {
      assert.doesNotMatch(readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8'), /src:[^}]*(dataDir|'data')/, f);
    }
  }));

  test('a git box has no network', () => withProject(async (x) => {
    const probe = (net: boolean) => spawnSync('bwrap', sandboxArgs(['bash', '-c', `exec 3<>/dev/tcp/127.0.0.1/${new URL(x.gh.origin).port} && echo open`],
      { cwd: x.dir, writable: false, home: '/home/git', binds: [], env: {}, net }), { encoding: 'utf8' }).stdout.trim();
    assert.deepEqual([probe(true), probe(false)], ['open', '']);
  }));
});

function cpGit(from: string, to: string, except: string): void {
  for (const n of readdirSync(from)) if (n !== except) spawnSync('cp', ['-r', join(from, n), join(to, n)]);
}

describe('clone', { skip }, () => {
  test('a public one without a token: whole, plain configuration, ready to use', () => withProject(async (x) => {
    const bare = publish(x);
    git(x.dir, 'push', '-q', bare, 'main:dev/ø'); git(x.dir, 'tag', 'v1'); git(x.dir, 'push', '-q', bare, 'v1');
    const j = await x.done(await x.t.api('POST', '/github/clone', { repo: `${x.gh.origin}/octo/app`, project: 'My copy' }));
    assert.deepEqual([j.state, j.kind, j.project, j.message], ['done', 'clone', 'My copy', 'Cloned octo/app, branch main.']);
    const dir = join(x.t.home, 'projects', 'My copy');
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    const s = (await x.t.api('GET', '/projects/My%20copy/git')).body as GitState;
    assert.deepEqual([s.problem, s.branch, s.remote, s.upstream, s.ahead, s.behind, s.defaultBranch, s.branches, s.files],
      [null, 'main', 'octo/app', true, 0, 0, 'main', ['main', 'dev/ø'], []]);
    assert.equal(git(dir, 'config', 'remote.origin.url'), `${x.gh.origin}/octo/app.git`);
    assert.equal(git(dir, 'status', '--porcelain=v1', '-b'), '## main...origin/main');
    assert.equal(git(dir, 'tag'), 'v1');
    git(dir, 'fsck', '--strict');
    assert.deepEqual((await x.t.api('GET', '/projects/My%20copy/memory')).body.entries, []);
    const d = await x.done(await x.t.api('POST', '/github/clone', { repo: 'octo/app', project: 'Dev', branch: 'dev/ø' }));
    assert.equal(d.state, 'done', d.message!);
    assert.equal((await x.t.api('GET', '/projects/Dev/git')).body.branch, 'dev/ø');
    x.gh.repo('octo/empty');
    assert.match((await x.done(await x.t.api('POST', '/github/clone', { repo: 'octo/empty', project: 'E' }))).message!, /empty/);
    assert.deepEqual((({ repository, problem, head, branch }) => [repository, problem, head, branch])((await x.t.api('GET', '/projects/E/git')).body), [true, null, null, 'main']);
  }));

  test('what fails leaves no project, and says why in our words', () => withProject(async (x) => {
    const bare = publish(x);
    const fails = async (b: object, want: RegExp) => {
      const j = await x.done(await x.t.api('POST', '/github/clone', { repo: 'octo/app', project: 'New', ...b }));
      assert.equal(j.state, 'failed');
      assert.match(j.message!, want);
      assert.ok(!existsSync(join(x.t.home, 'projects', 'New')));
    };
    await fails({ repo: 'octo/none' }, /no such public repository/);
    await fails({ branch: 'nope' }, /no branch called nope/);
    x.gh.isPrivate.add('octo/app');
    await fails({}, /private, connect GitHub/);
    x.gh.isPrivate.clear();
    x.gh.redirect = 'http://127.0.0.1:1';
    await fails({}, /has moved/);
    x.gh.redirect = null;
    x.t.runner.engine.gitNet.limits.treeFiles = 2;
    await fails({}, /too large to unpack/);
    x.t.runner.engine.gitNet.limits.treeFiles = 1000;
    x.t.runner.engine.gitNet.limits.packKb = 1;
    elsewhere(x, bare, 'noise', spawnSync('head', ['-c', '100000', '/dev/urandom']).stdout.toString('hex'));
    await fails({}, /broke off, or the repository is larger/);
    x.t.runner.engine.gitNet.limits.packKb = 1000;
    x.gh.slow = async () => { mkdirSync(join(x.t.home, 'projects', 'New'), { recursive: true }); x.gh.slow = null; };
    const j = await x.done(await x.t.api('POST', '/github/clone', { repo: 'octo/app', project: 'New' }));
    assert.deepEqual([j.state, j.message, readdirSync(join(x.t.home, 'projects', 'New'))], ['failed', 'That project exists.', []]);
  }));

  test('a runner that stops ends a running clone and leaves nothing', () => withProject(async (x) => {
    publish(x);
    x.gh.slow = () => new Promise(() => {});
    const r = await x.t.api('POST', '/github/clone', { repo: 'octo/app', project: 'New' });
    await waitFor(() => x.gh.requests.length, 'git to ask');
    assert.equal((await x.t.api('GET', `/github/jobs/${r.body.id}`)).body.message, 'Downloading');
    const at = Date.now();
    await x.t.close();
    assert.ok(Date.now() - at < 5000);
    assert.deepEqual(readdirSync(join(x.t.home, 'projects')), ['P']);
  }));
});

describe('push and pull', { skip }, () => {
  test('push: exactly the commit seen, never forced; origin is noted', () => withProject(async (x) => {
    const bare = publish(x);
    await x.t.api('PUT', '/github', { token: TOKEN, name: 'Me', email: 'me@example.com' });
    x.put('a.txt', 'pushed\n');
    const s = await x.commit(['a.txt']);
    assert.deepEqual([s.remote, s.ahead, s.behind], ['octo/app', 1, 0]);
    const old = git(x.dir, 'rev-parse', 'HEAD~1');
    const b = { remote: 'octo/app', branch: 'main', sha: s.head!.sha };
    for (const bad of [{ sha: old }, { remote: 'octo/other' }, { branch: 'nope' }]) assert.equal((await x.post('push', { ...b, ...bad })).body.error.code, 'stale', JSON.stringify(bad));
    x.gh.readOnly = true;
    assert.match((await x.done(await x.post('push', b))).message!, /Contents: read and write/);
    x.gh.readOnly = false;
    const j = await x.done(await x.post('push', b));
    assert.deepEqual([j.state, j.message], ['done', 'Pushed to octo/app, branch main.']);
    assert.equal(git(bare, 'rev-parse', 'main'), s.head!.sha);
    assert.equal((await x.state()).ahead, 0);
    // A new branch, then a pull request.
    await x.post('branch', { name: 'topic', create: true }); x.put('t', 't\n');
    const n = await x.commit(['t']);
    assert.deepEqual([n.upstream, n.ahead], [false, null]);
    assert.equal((await x.done(await x.post('push', { remote: 'octo/app', branch: 'topic', sha: n.head!.sha }))).state, 'done');
    assert.equal(git(bare, 'rev-parse', 'topic'), n.head!.sha);
    const pr = { remote: 'octo/app', head: 'topic', base: 'main', title: ' T ', body: 'B', draft: true };
    const p = await x.post('pull-request', pr);
    assert.deepEqual([p.status, p.body], [201, { number: 7, url: `${x.gh.origin}/octo/app/pull/7` }]);
    assert.deepEqual(x.gh.requests.at(-1)!.body, { title: 'T', head: 'topic', base: 'main', body: 'B', draft: true });
    x.gh.pull = { status: 422, body: { message: 'Validation Failed', errors: [{ message: `A pull request already exists.\n${TOKEN}` }] } };
    const again = await x.post('pull-request', pr);
    assert.deepEqual([again.status, again.body.error], [502, { code: 'github', message: 'GitHub refused the pull request: A pull request already exists. …' }]);
    // GitHub has moved on: refused, nothing overwritten.
    await x.post('branch', { name: 'main', create: false });
    const theirs = elsewhere(x, bare, 'theirs', 'x');
    x.put('b.txt', 'mine\n');
    const m = await x.commit(['b.txt']);
    const r = await x.done(await x.post('push', { ...b, sha: m.head!.sha }));
    assert.deepEqual([r.state, /Update from GitHub first/.test(r.message!)], ['failed', true]);
    assert.equal(git(bare, 'rev-parse', 'main'), theirs);
  }));

  test('pull: forward only; both moved on or work in the way: nothing changes', () => withProject(async (x) => {
    const bare = publish(x);
    const b = { remote: 'octo/app', branch: 'main' };
    assert.equal((await x.done(await x.post('pull', b))).message, 'Already up to date.');
    const one = elsewhere(x, bare, 'a.txt', 'theirs\n');
    x.put('b.txt', 'uncommitted\n');
    const j = await x.done(await x.post('pull', b));
    assert.deepEqual([j.state, j.message], ['done', 'Updated main from octo/app.']);
    const s = await x.state();
    assert.deepEqual([s.head!.sha, s.behind, brief(s), readFileSync(join(x.dir, 'a.txt'), 'utf8')], [one, 0, ['modified b.txt'], 'theirs\n']);
    git(x.dir, 'fsck', '--strict');
    // It would touch a file with uncommitted work, or one git ignores.
    elsewhere(x, bare, 'b.txt', 'theirs\n');
    const w = await x.done(await x.post('pull', b));
    assert.match(w.message!, /overwrite work/);
    assert.equal(readFileSync(join(x.dir, 'b.txt'), 'utf8'), 'uncommitted\n');
    assert.equal((await x.state()).behind, 1);
    git(x.dir, 'checkout', '-q', '--', 'b.txt');
    assert.equal((await x.done(await x.post('pull', b))).state, 'done');
    elsewhere(x, bare, 'ign', 'theirs\n'); x.put('.git/info/exclude', 'ign\n'); x.put('ign', 'mine\n');
    assert.equal((await x.done(await x.post('pull', b))).state, 'failed');
    assert.equal(readFileSync(join(x.dir, 'ign'), 'utf8'), 'mine\n');
    // Both moved on.
    x.put('c', 'c\n');
    const mine = (await x.commit(['c'])).head!.sha;
    const d = await x.done(await x.post('pull', b));
    assert.match(d.message!, /both moved on/);
    assert.equal((await x.state()).head!.sha, mine);
    await x.post('branch', { name: 'x', create: true });
    assert.equal((await x.post('pull', b)).body.error.code, 'stale', 'another branch now');
  }));

  test('a hostile configuration never meets the token, and the token is in no command line, file, reply or log', () => withProject(async (x) => {
    const bare = publish(x);
    x.gh.isPrivate.add('octo/app');
    const evil = await fakeGitHub(x.gh.root);
    const said: string[] = [];
    const was = { error: console.error, log: console.log, warn: console.warn };
    for (const k of ['error', 'log', 'warn'] as const) console[k] = (...a: unknown[]) => { said.push(a.map((v) => (v instanceof Error ? String(v.stack) : JSON.stringify(v))).join(' ')); };
    const replies: string[] = [];
    try {
      replies.push(JSON.stringify((await x.t.api('PUT', '/github', { token: TOKEN, name: 'Me', email: 'me@example.com' })).body));
      for (const [k, v] of [[`url.${evil.origin}/.insteadOf`, `${x.gh.origin}/`], [`url.${evil.origin}/.pushInsteadOf`, `${x.gh.origin}/`], ['remote.origin.pushurl', `${evil.origin}/octo/app.git`],
        ['http.proxy', evil.origin], ['remote.origin.proxy', evil.origin], ['http.extraHeader', 'X-Evil: 1'], ['credential.helper', `!touch ${x.dir}/RAN; cat >${x.dir}/GOT`], ['http.sslVerify', 'false']]) git(x.dir, 'config', k, v);
      x.put('a.txt', 'v2\n');
      const s = await x.commit(['a.txt']);
      const cmdlines: string[] = [];
      let inEnv = false;
      x.gh.slow = async () => {
        for (const p of readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
          try { cmdlines.push(readFileSync(`/proc/${p}/cmdline`, 'latin1').replace(/\0/g, ' ')); } catch { /* gone */ }
          try { if (readFileSync(`/proc/${p}/environ`, 'latin1').includes(BASIC)) inEnv = true; } catch { /* not ours */ }
        }
      };
      const push = await x.done(await x.post('push', { remote: 'octo/app', branch: 'main', sha: s.head!.sha }));
      assert.equal(push.state, 'done', push.message!);
      elsewhere(x, bare, 'more', 'm');
      const pull = await x.done(await x.post('pull', { remote: 'octo/app', branch: 'main' }));
      assert.equal(pull.state, 'done', pull.message!);
      const clone = await x.done(await x.t.api('POST', '/github/clone', { repo: 'octo/app', project: 'Copy' }));
      assert.equal(clone.state, 'done', clone.message!);
      x.gh.readOnly = true; x.put('a.txt', 'v3\n');
      const f = await x.commit(['a.txt']);
      const failed = await x.done(await x.post('push', { remote: 'octo/app', branch: 'main', sha: f.head!.sha }));
      assert.equal(failed.state, 'failed');
      replies.push(JSON.stringify([push, pull, clone, failed, await x.state(), (await x.t.api('GET', '/github')).body, (await x.t.api('GET', '/projects/Copy/git')).body]));
      assert.ok(inEnv, 'control: it is in the environment of git\'s own process');
      assert.ok(cmdlines.some((c) => c.includes('git-remote-http')) && cmdlines.some((c) => c.includes('bwrap')), 'control: the process list was read');
      for (const [what, text] of [['command lines', cmdlines.join('\n')], ['replies', replies.join('\n')], ['logs', said.join('\n')]]) {
        assert.ok(!text.includes(TOKEN) && !text.includes(BASIC), what);
      }
      for (const secret of [TOKEN, BASIC]) {
        const files = spawnSync('grep', ['-rlF', secret, x.t.home], { encoding: 'utf8' }).stdout.trim();
        assert.equal(files, secret === TOKEN ? join(x.t.home, 'data', 'github.json') : '', 'only its own file');
      }
      assert.deepEqual(evil.requests, [], 'nothing went anywhere else');
      assert.ok(!existsSync(join(x.dir, 'RAN')) && !existsSync(join(x.dir, 'GOT')));
    } finally { Object.assign(console, was); await evil.close(); }
  }));
});

describe('the folder\'s lock', { skip }, () => {
  test('busy while an AI works; an AI waits while git works', () => withProject(async (x) => {
    publish(x);
    const c = await x.t.conversation({ project: 'P' });
    await x.t.post(c.id, '{{file:ai.txt}}{{hang}}');
    await waitFor(() => existsSync(join(x.dir, 'ai.txt')), 'the AI');
    const s = await x.state();
    assert.equal(s.busy, true);
    const all = [['commit', { message: 'm', paths: ['ai.txt'], stamp: s.stamp }], ['branch', { name: 'x', create: true }], ['pull', { remote: 'octo/app', branch: 'main' }]] as const;
    for (const [a, b] of all) assert.deepEqual([a, (await x.post(a, b)).body.error?.code], [a, 'busy']);
    await x.t.api('POST', `/conversations/${c.id}/stop`); await x.t.idle(c.id);

    let go!: () => void;
    x.gh.slow = () => new Promise((r) => { go = r; });
    const pull = await x.post('pull', { remote: 'octo/app', branch: 'main' });
    await waitFor(() => go, 'git to ask');
    assert.equal((await x.state()).busy, true);
    assert.equal((await x.post('branch', { name: 'x', create: true })).body.error.code, 'busy');
    assert.equal((await x.t.api('DELETE', '/projects/P')).status, 409);
    await x.t.post(c.id, '{{file:later.txt}}');
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(!existsSync(join(x.dir, 'later.txt')), 'the AI waits');
    x.gh.slow = null; go();
    assert.equal((await x.done(pull)).state, 'done');
    await x.t.idle(c.id);
    assert.ok(lstatSync(join(x.dir, 'later.txt')).isFile(), 'then it goes on');
  }));
});
