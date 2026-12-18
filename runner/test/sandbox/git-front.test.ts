// a repository's configuration never names a program that runs, for any git call in the box.
// Real git, real box. Every case also runs once without the front, to show the test catches the hole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sandboxArgs, type SandboxOptions } from '../../src/sandbox.ts';
import { innerBox } from '../../src/mcp-limit.ts';

const on = process.platform === 'linux' && process.env.AIWS_SANDBOX_TEST === '1';
const skip = on ? false : 'needs Linux, bubblewrap and AIWS_SANDBOX_TEST=1';
const HOME = os.homedir();
const P = path.join(HOME, 'projects', 'gitfront');
const sh = (cmd: string, cwd = P) => spawnSync('bash', ['-c', cmd], { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });

// Every way a project can carry git configuration, each with a driver name of its own and a marker.
function hostile() {
  fs.rmSync(P, { recursive: true, force: true });
  fs.rmSync(path.join(P, '..', 'gitfront-subsrc'), { recursive: true, force: true });
  fs.mkdirSync(P, { recursive: true });
  const m = (n: string) => `touch ${P}/RAN-${n}`;
  const r = sh(`set -ex
    G="git -c init.defaultBranch=main -c user.email=a@b -c user.name=a"
    $G init -q .; git config user.email a@b; git config user.name a
    echo one > a.txt; mkdir -p sub; echo s > sub/s.txt; $G add -A; $G commit -qm one
    printf '* filter=fq1 diff=dq2 merge=mq3\\n' > .gitattributes
    printf 'a.txt filter=fq9 diff=dq9\\n' > .git/info/attributes
    # a nested repository with its own drivers
    mkdir nested; cd nested; $G init -q .; echo n > n.txt; printf '* diff=nd\\n' > .gitattributes; $G add -A; $G commit -qm n
    echo n2 > n.txt; cd ..
    # a .git file that points to a repository elsewhere in the tree
    mkdir -p elsewhere; $G init -q --separate-git-dir ${P}/elsewhere/gd linked; cd linked; echo l > l.txt; printf '* diff=ld\\n' > .gitattributes; $G add -A; $G commit -qm l
    echo l2 > l.txt; cd ..
    # a worktree with its own config.worktree
    $G worktree add -q ${P}/wt -b wtb
    printf '* diff=wd\\n' > ${P}/wt/.gitattributes; echo w > ${P}/wt/a.txt
    # a bare repository lying in the tree as plain files
    $G init -q --bare bare.git
    # a submodule with its own drivers
    $G init -q ${P}/../gitfront-subsrc 2>/dev/null || true
    cd ${P}/../gitfront-subsrc; echo x > x.txt; $G add -A; $G commit -qm x; cd ${P}
    $G -c protocol.file.allow=always submodule -q add ${P}/../gitfront-subsrc subm
    cd subm; printf '* diff=smd\\n' > .gitattributes; echo x2 > x.txt; cd ..
    echo two > a.txt; echo t > sub/s.txt
    # last: every configuration, written with git config only (which runs none of them)
    git config filter.fq1.clean '${m('clean')}; cat'; git config filter.fq1.smudge '${m('smudge')}; cat'; git config filter.fq1.required true
    git config filter.fq9.process '${m('process')}'
    git config diff.dq2.textconv '${m('textconv')}; cat'; git config diff.dq9.command '${m('diffcmd')}'
    git config diff.external '${m('external')}; true'; git config merge.mq3.driver '${m('merge')}; false'
    git config core.fsmonitor '${m('fsmonitor')}'; git config core.pager '${m('pager')}; cat'
    git config alias.st '!${m('alias')}'; git config credential.helper '!${m('cred')}'
    git config core.sshCommand '${m('ssh')}'; git config core.editor '${m('editor')}'
    printf '[filter "IncLudeD"]\\n\\tclean = ${m('include')}; cat\\n[core]\\n\\tattributesFile = ${P}/.attrs\\n' > ${P}/inc.cfg
    printf '* filter=IncLudeD\\n' > ${P}/.attrs
    git config include.path ${P}/inc.cfg
    git -C nested config diff.nd.textconv '${m('nested')}; cat'
    git -C linked config diff.ld.textconv '${m('gitfile')}; cat'
    git config extensions.worktreeConfig true; git -C ${P}/wt config --worktree diff.wd.textconv '${m('worktree')}; cat'
    git -C bare.git config core.fsmonitor '${m('bare')}'; git -C bare.git config alias.lg '!${m('bare-alias')}'
    git -C subm config diff.smd.textconv '${m('submodule')}; cat'
  `);
  assert.equal(r.status, 0, r.stderr.slice(-700));
  for (const n of fs.readdirSync(P)) if (n.startsWith('RAN-')) fs.rmSync(path.join(P, n));
}

const WORK = `
  git status --short; git diff; git diff HEAD; git log -p -1 >/dev/null; git show HEAD >/dev/null
  git add -A; git commit -qm two; git log --oneline | head -3
  git branch b2; git stash list; git checkout -q b2; git checkout -q -; git restore --source=HEAD~1 a.txt; git diff --stat
  git st 2>&1 | head -1
  git -C nested status --short; git -C nested diff
  (cd linked && git status --short && git diff)
  (cd wt && git status --short && git diff)
  (cd bare.git && git log 2>&1 | head -1; git lg 2>&1 | head -1)
  git diff --submodule=diff; git submodule status; (cd subm && git diff)
  git -c filter.fq1.clean='touch ${P}/RAN-cmdline; cat' -c diff.external='touch ${P}/RAN-cmdline2; true' diff HEAD~1 >/dev/null
  rm -rf ${P}/clone; git clone -q ${P} ${P}/clone && git -C ${P}/clone log --oneline | head -1
  git push -q ${P}/bare.git HEAD:refs/heads/main && git --git-dir=${P}/bare.git log --oneline | head -1
`;

function run(front: boolean, cmd = WORK) {
  const o: SandboxOptions = { cwd: P, writable: true, home: HOME, binds: [{ src: path.join(P, '..', 'gitfront-subsrc'), mode: 'ro' }], env: { GIT_CONFIG_NOSYSTEM: '1' }, ...(front ? {} : { gitFront: null }) };
  const r = spawnSync('bwrap', sandboxArgs(['bash', '-c', cmd], o), { encoding: 'utf8', timeout: 120000 });
  return { out: r.stdout + r.stderr, ran: fs.readdirSync(P).filter(n => n.startsWith('RAN-')).sort() };
}

test('git in the box: no configuration of any kind of repository runs a program; normal work goes on', { skip }, () => {
  hostile();
  const control = run(false);
  assert.ok(control.ran.length >= 8, `control: without the front the drivers run: ${control.ran}`);
  hostile();
  const { out, ran } = run(true);
  assert.deepEqual(ran, [], out);
  assert.match(out, /-two\n?|\+two/, 'git diff shows the change'); // plain diff instead of the repository's programs
  assert.match(out, /cannot use bare repository|not a git repository/i, 'a bare repository found by walking is refused');
  assert.equal(sh('git log --format=%s -1').stdout.trim(), 'two', 'the commit was made');
  assert.ok(fs.existsSync(path.join(P, 'clone', 'a.txt')), 'clone works: ' + out.slice(-1500));
  assert.match(sh('git --git-dir=bare.git log --format=%s -1').stdout, /two/, 'push works');
  fs.rmSync(path.join(P, '..', 'gitfront-subsrc'), { recursive: true, force: true });
});

test('git in an MCP server\'s inner box goes through the same front', { skip }, () => {
  hostile();
  const inner = innerBox({ net: false, ro: [], cache: null } as any, P, HOME, true, p => p === '/run/aiws/git/git' || fs.existsSync(p)).slice(1) // as seen from inside the outer box;
  const o: SandboxOptions = { cwd: P, writable: true, home: HOME, binds: [{ src: path.join(P, '..', 'gitfront-subsrc'), mode: 'ro' }], env: {} };
  const r = spawnSync('bwrap', sandboxArgs(['bwrap', ...inner, '--', 'bash', '-c', `cd ${P} && git diff HEAD; git status --short`], o), { encoding: 'utf8', timeout: 60000 });
  assert.match(r.stdout, /\+two/, r.stderr);
  assert.deepEqual(fs.readdirSync(P).filter(n => n.startsWith('RAN-')), []);
  fs.rmSync(path.join(P, '..', 'gitfront-subsrc'), { recursive: true, force: true });
});

test('git reaches nothing outside the project, and the rest of the program-naming keys are off', { skip }, () => {
  hostile();
  const outside = path.join(HOME, 'outside'); fs.rmSync(outside, { recursive: true, force: true }); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'canary.txt'), 'CANARY-SECRET');                 // a harmless stand-in for a login file
  sh(`git init -q ${outside}/repo && git -C ${outside}/repo -c user.email=a@b -c user.name=a commit -q --allow-empty -m x`);
  sh(`git config trailer.tq.cmd 'touch ${P}/RAN-trailer'; git config trailer.tq.key Tq; git config gpg.ssh.defaultKeyCommand 'touch ${P}/RAN-sshkey'
      git config difftool.dt.path 'touch ${P}/RAN-difftool'; git config core.gitProxy 'touch ${P}/RAN-proxy'
      git config alias.sneak '-c diff.external=touch\\ ${P}/RAN-sneak status'; git config alias.lg2 'log --exec-path=${P}'`);
  fs.mkdirSync(path.join(P, 'wtcfg'));
  sh(`cd wtcfg && git init -q . && git config core.worktree ${outside}`);                // a repository whose work tree is outside
  const cmd = `
    (cd /tmp && git diff --no-index ${outside}/canary.txt /dev/null)
    git diff --no-index ${outside}/canary.txt /dev/null; git blame --contents ${outside}/canary.txt a.txt
    git -C ${outside}/repo log --oneline; git --git-dir=${outside}/repo/.git log --oneline
    (cd wtcfg && git status --short && git diff)
    GIT_CONFIG=/dev/null git config --list >/dev/null
    git -c trailer.ifmissing=add interpret-trailers --trailer 'Tq: v' </dev/null
    git sneak; git lg2 -1; git fetch -q git://127.0.0.1:1/x 2>/dev/null
    git diff --stat; echo done`;
  const o = (front: boolean): SandboxOptions => ({ cwd: P, writable: true, home: HOME, binds: [{ src: outside, mode: 'ro' }, { src: path.join(P, '..', 'gitfront-subsrc'), mode: 'ro' }], env: { AIWS_GIT_ROOT: P }, ...(front ? {} : { gitFront: null }) });
  const control = spawnSync('bwrap', sandboxArgs(['bash', '-c', `cd /tmp && git diff --no-index ${outside}/canary.txt /dev/null`], o(false)), { encoding: 'utf8', timeout: 120000 });
  assert.match(control.stdout + control.stderr, /CANARY-SECRET/, 'control: plain git reads the file outside');
  for (const n of fs.readdirSync(P)) if (n.startsWith('RAN-')) fs.rmSync(path.join(P, n));
  const r = spawnSync('bwrap', sandboxArgs(['bash', '-c', cmd], o(true)), { encoding: 'utf8', timeout: 120000 });
  const out = r.stdout + r.stderr;
  assert.doesNotMatch(out, /CANARY-SECRET/, out);
  assert.match(out, /lies outside the project/);
  assert.deepEqual(fs.readdirSync(P).filter(n => n.startsWith('RAN-')), [], out);
  assert.match(out, /done/);
  fs.rmSync(outside, { recursive: true, force: true }); fs.rmSync(path.join(P, '..', 'gitfront-subsrc'), { recursive: true, force: true });
});

test('git reading files by name: a link among the names is refused, bare names too', { skip }, () => {
  fs.rmSync(P, { recursive: true, force: true }); fs.mkdirSync(P, { recursive: true });
  assert.equal(sh('git -c init.defaultBranch=main init -q . && echo one > a.txt && git add a.txt && git -c user.email=a@b -c user.name=a commit -qm one').status, 0);
  const outside = path.join(HOME, 'outside2'); fs.mkdirSync(outside, { recursive: true }); fs.writeFileSync(path.join(outside, 'canary.txt'), 'CANARY-LINKED');
  fs.symlinkSync(path.join(outside, 'canary.txt'), path.join(P, 'foo'));
  fs.symlinkSync(outside, path.join(P, 'dirlink'));
  const cmd = `git blame --contents=foo a.txt; git blame --contents foo a.txt; git grep --no-index -h . foo; git diff --no-index foo a.txt; git diff --no-index dirlink/canary.txt a.txt; echo done`;
  const o = (front: boolean): SandboxOptions => ({ cwd: P, writable: true, home: HOME, binds: [{ src: outside, mode: 'ro' }], env: { AIWS_GIT_ROOT: P }, ...(front ? {} : { gitFront: null }) });
  assert.match(spawnSync('bwrap', sandboxArgs(['bash', '-c', 'git blame --contents=foo a.txt'], o(false)), { encoding: 'utf8' }).stdout, /CANARY-LINKED/, 'control');
  const r = spawnSync('bwrap', sandboxArgs(['bash', '-c', cmd], o(true)), { encoding: 'utf8', timeout: 60000 });
  assert.doesNotMatch(r.stdout + r.stderr, /CANARY-LINKED/, r.stdout + r.stderr);
  assert.equal((r.stderr.match(/goes through a link/g) ?? []).length, 5, r.stderr);
  fs.rmSync(outside, { recursive: true, force: true }); fs.rmSync(path.join(P, '..', 'gitfront-subsrc'), { recursive: true, force: true });
});
