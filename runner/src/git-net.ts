// Clone, push and pull: git over the network, as jobs the page asks about.
// - The token never meets a project's configuration. Every job makes a fresh bare repository of its own under data/tmp;
//   git runs there, in a box with the network (box/git-net.sh), with an address made here from "owner/name". Of a project
//   it sees only the objects, read-only. The token is in that process's environment and nowhere else.
// - What git or GitHub print is never passed on: it is mapped to a sentence of ours.
// - What a pull brought goes into the project in a second box, without network and without the token (git.ts).
// - A clone is finished in private and becomes a project in one step; a failed one leaves nothing.
import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GitJob } from './contract.ts';
import { ApiError } from './files.ts';
import type { Files } from './files.ts';
import { Git, NEW_REPO_IN_BOX, SHA, checkBranch, isBranchName, isRepoName, repoOf, runBox, stale } from './git.ts';
import { notConnected } from './github.ts';
import type { GitHub } from './github.ts';

export const NET_LIMITS = {
  jobMs: 10 * 60_000,                 // one push or pull over the network
  cloneMs: 20 * 60_000,
  unpackMs: 5 * 60_000,
  packKb: 2 * 1024 * 1024,            // 2 GB: the largest download
  treeFiles: 200_000,                 // what a clone may unpack to
  treeBytes: 4 * 1024 ** 3,
  freeBytes: 2 * 1024 ** 3,           // a job stops when the disk has less left than this
  running: 3,
  keepMs: 3_600_000,
  kept: 200,
};
export type NetLimits = typeof NET_LIMITS;
const NET = readFileSync(fileURLToPath(new URL('box/git-net.sh', import.meta.url)), 'utf8');

class Failed extends Error {}

// What went wrong, from git's stderr and stdout. Nothing of the text itself is ever passed on.
export function netProblem(text: string, o: { token: boolean; branch: string | null; push: boolean }): string {
  const has = (r: RegExp) => r.test(text);
  if (has(/GH001|exceeds GitHub's file size/i)) return 'GitHub refused the push: a file is larger than GitHub takes (100 MB).';
  if (has(/GH007/)) return 'GitHub refused the push: it would publish a private e-mail address. Use your GitHub noreply address for commits.';
  if (has(/GH013|rule violations/i)) return 'GitHub refused the push: a rule of the repository forbids it.';
  if (has(/GH006|protected branch/i)) return `GitHub refused the push: ${o.branch} is protected. Push to another branch and open a pull request.`;
  if (has(/without [`'"]?workflows?[`'"]? (scope|permission)/i)) return 'The token may not change workflow files. It needs "Workflows: read and write".';
  if (has(/\[rejected\]|non-fast-forward|fetch first/)) return `GitHub has commits on ${o.branch} that are not here. Update from GitHub first.`;
  if (has(/couldn't find remote ref|remote ref does not exist/i)) return `GitHub has no branch called ${o.branch}.`;
  if (has(/Authentication failed|could not read (Username|Password)|Invalid username or|error: 401/i)) {
    return o.token ? 'GitHub does not accept the token. It may have expired: connect GitHub again.'
      : 'There is no such public repository. If it is private, connect GitHub first.';
  }
  if (has(/error: 403|Permission to .* denied|Write access to repository not granted/i)) {
    return o.push ? 'The token may not push here. It needs "Contents: read and write" for this repository.' : 'The token has no access to this repository.';
  }
  if (has(/Repository not found|repository '.*' not found|error: 404/i)) return 'GitHub does not know this repository, or the token has no access to it.';
  if (has(/redirect|error: 30[1-8]/i)) return 'This repository has moved on GitHub. Use its current name.';
  if (has(/certificate|SSL/i)) return 'The connection to GitHub could not be verified, so nothing was sent.';
  if (has(/index-pack|early EOF|unexpected disconnect|File too large/i)) return 'The download broke off, or the repository is larger than 2 GB.';
  if (has(/unable to access|Could not resolve|Failed to connect|timed out|RPC failed/i)) return 'GitHub could not be reached. Try again in a moment.';
  if (has(/\[remote rejected\]/)) return 'GitHub refused the push.';
  return 'Git could not do that with GitHub.';
}

interface Job extends GitJob { endedAt: number | null }

export interface GitNetOptions { files: Files; git: Git; github: GitHub; hold: (project: string) => () => void; now?: () => number }

export class GitNet {
  o: GitNetOptions;
  limits: NetLimits = { ...NET_LIMITS };
  now: () => number;
  private jobs = new Map<string, Job>();
  private running = new Set<Promise<void>>();
  private children = new Set<ChildProcess>();
  private closed = false;

  constructor(o: GitNetOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    // Left over from a runner that was cut off.
    for (const n of readdirSync(o.files.tmpDir)) if (n.startsWith('git-')) rmSync(join(o.files.tmpDir, n), { recursive: true, force: true });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const c of this.children) c.kill('SIGKILL');
    await this.o.git.close();
    await Promise.all(this.running);
  }

  private view(j: Job): GitJob { const { endedAt: _e, ...out } = j; return { ...out }; }

  job(id: string): GitJob {
    this.sweep();
    const j = this.jobs.get(id);
    if (!j) throw new ApiError(404, 'not_found', 'No such job, or it ended more than an hour ago.');
    return this.view(j);
  }

  private sweep(): void {
    const ended = [...this.jobs.values()].filter((j) => j.endedAt !== null);
    const over = this.jobs.size - this.limits.kept;
    ended.forEach((j, i) => { if (i < over || this.now() - j.endedAt! > this.limits.keepMs) this.jobs.delete(j.id); });
  }

  private room(): void {
    if (this.closed) throw new ApiError(503, 'shutting_down', 'The runner is shutting down.');
    if (this.running.size >= this.limits.running) throw new ApiError(409, 'busy', 'Other work with GitHub is still running. Try again when it is done.');
  }

  // Starts work in a private folder of its own, which goes when the job ends. release: always called at the end.
  private start(kind: GitJob['kind'], project: string, release: () => void, work: (tmp: string, j: Job) => Promise<string | null>): GitJob {
    this.sweep();
    const j: Job = { id: randomUUID(), kind, state: 'running', project, message: null, endedAt: null };
    this.jobs.set(j.id, j);
    const tmp = join(this.o.files.tmpDir, `git-${j.id}`);
    const run = (async () => {
      let end: Pick<GitJob, 'state' | 'message'>;
      try {
        mkdirSync(tmp, { mode: 0o700 });
        end = { state: 'done', message: await work(tmp, j) };
      } catch (err) {
        const said = err instanceof Failed || err instanceof ApiError ? err.message : null;
        if (!said) console.error(`a ${kind} failed: ${(err as NodeJS.ErrnoException)?.code ?? (err as Error)?.name}`);
        end = { state: 'failed', message: this.closed ? 'The runner stopped while this was running.' : said ?? 'Something went wrong on the server.' };
      }
      await rm(tmp, { recursive: true, force: true }).catch(() => { /* the next start removes it */ });
      release();
      Object.assign(j, end, { endedAt: this.now() });
    })();
    this.running.add(run);
    void run.finally(() => this.running.delete(run));
    return this.view(j);
  }

  // ---- the network box ----------------------------------------------------------------------------
  // A bare repository written by hand: git reads no template and no configuration but this.
  private bare(dir: string, o: { shallow?: string; have?: (string | null)[] } = {}): string {
    for (const d of ['objects/info', 'objects/pack', 'refs/heads', 'refs/have']) mkdirSync(join(dir, d), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/none\n');
    writeFileSync(join(dir, 'config'), '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n');
    if (o.shallow) writeFileSync(join(dir, 'shallow'), o.shallow);
    // Commits the project already has, so that only newer ones are sent.
    (o.have ?? []).forEach((sha, i) => { if (sha) writeFileSync(join(dir, 'refs', 'have', String(i)), `${sha}\n`); });
    return dir;
  }

  private url(repo: string): string { return `${this.o.github.hosts.web}/${repo}.git`; }

  private netEnv(token: string | null): Record<string, string> {
    const web = this.o.github.hosts.web;
    const config: [string, string][] = [
      ['http.followRedirects', 'false'], ['http.sslVerify', 'true'], ['http.lowSpeedLimit', '1000'], ['http.lowSpeedTime', '60'],
      ['credential.helper', ''], ['core.askPass', ''], ['core.hooksPath', '/dev/null'], ['fetch.unpackLimit', '1'], ['transfer.unpackLimit', '1'],
      ['gc.auto', '0'], ['maintenance.auto', 'false'], ['pack.threads', '2'], ['submodule.recurse', 'false'],
    ];
    if (token) config.push([`http.${web}/.extraHeader`, `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`]);
    const env: Record<string, string> = {
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: new URL(web).protocol.slice(0, -1),
      GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null', MAX_KB: String(this.limits.packKb),
      GIT_CONFIG_COUNT: String(config.length),
    };
    config.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
    return env;
  }

  private async net(repo: string, args: string[], o: { token: string | null; objects: string | null; branch: string | null; timeoutMs: number }): Promise<string> {
    const local = { children: new Set<ChildProcess>() };
    let full = false;
    const watch = setInterval(() => {
      statfs(repo).then((s) => {
        if (s.bavail * s.bsize >= this.limits.freeBytes) return;
        full = true;
        for (const c of local.children) c.kill('SIGKILL');
      }, () => { /* gone */ });
    }, 1000);
    const both = { add: (c: ChildProcess) => { local.children.add(c); this.children.add(c); }, delete: (c: ChildProcess) => { local.children.delete(c); this.children.delete(c); } };
    try {
      if (this.closed) throw new Failed('The runner is shutting down.');
      const r = await runBox({
        script: NET, args, cwd: repo, writable: true, net: true, front: false, timeoutMs: o.timeoutMs, children: both as Set<ChildProcess>,
        binds: o.objects ? [{ src: o.objects, dest: '/run/aiws/objects', mode: 'ro' }] : [],
        env: { ...this.netEnv(o.token), ...(o.objects ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: '/run/aiws/objects' } : {}) },
      });
      if (full) throw new Failed('The server\'s disk is almost full, so this was stopped.');
      if (r.timedOut) throw new Failed('GitHub took too long, so this was stopped.');
      if (r.code !== 0) throw new Failed(netProblem(`${r.err}\n${r.out.toString('utf8')}`, { token: !!o.token, branch: o.branch, push: args[0] === 'push' }));
      return r.out.toString('utf8');
    } finally { clearInterval(watch); }
  }

  // ---- push and pull ------------------------------------------------------------------------------
  // The lock is taken and what the person saw is compared before the answer goes out; the job then keeps the lock.
  private async locked<T>(project: string, body: any, fn: (branch: string, read: Awaited<ReturnType<Git['readForWork']>>) => T): Promise<{ value: T; release: () => void }> {
    if (!isRepoName(body?.remote)) throw new ApiError(400, 'bad_repo', 'remote must be "owner/name".');
    const branch = checkBranch(body.branch);
    this.o.git.requireProject(project);
    this.room();
    const release = this.o.hold(project);
    try {
      const read = await this.o.git.readForWork(project);
      if (read.state.remote !== body.remote) throw stale('The project\'s GitHub repository changed since you looked. Check it again.');
      const value = fn(branch, read);
      this.room();
      return { value, release };
    } catch (err) { release(); throw err; }
  }

  private objects(project: string): string { return join(this.o.git.dir(project), '.git', 'objects'); }

  async push(project: string, body: any): Promise<GitJob> {
    if (typeof body?.sha !== 'string' || !SHA.test(body.sha)) throw new ApiError(400, 'bad_request', 'sha must be a whole commit id.');
    const sha: string = body.sha;
    const token = this.o.github.token();
    if (!token) throw notConnected();
    const { value: branch, release } = await this.locked(project, body, (b, read) => {
      if (read.branches.get(b) !== sha) throw stale('The branch changed since you looked. Check it again.');
      return b;
    });
    const remote: string = body.remote;
    return this.start('push', project, release, async (tmp) => {
      const repo = this.bare(join(tmp, 'repo.git'), { shallow: this.o.git.shallow(project) });
      await this.net(repo, ['push', this.url(remote), branch, sha], { token, objects: this.objects(project), branch, timeoutMs: this.limits.jobMs });
      const r = await this.o.git.local(project, ['track', branch, sha], { writable: true });
      return r.code === 0 ? `Pushed to ${remote}, branch ${branch}.` : `Pushed to ${remote}, branch ${branch}. The project could not note it, so it may still show commits to push.`;
    });
  }

  async pull(project: string, body: any): Promise<GitJob> {
    const { value: v, release } = await this.locked(project, body, (branch, read) => {
      if (read.state.branch !== branch) throw stale('The project is on another branch now. Check it again.');
      if (!read.state.head) throw new ApiError(409, 'no_commit', 'This branch has no commits yet, so there is nothing to update.');
      return { branch, have: [read.state.head.sha, read.upstreamSha] };
    });
    const remote: string = body.remote;
    const token = this.o.github.token();
    return this.start('pull', project, release, async (tmp) => {
      const { branch, have } = v;
      const repo = this.bare(join(tmp, 'repo.git'), { shallow: this.o.git.shallow(project), have });
      const out = await this.net(repo, ['fetch', this.url(remote), branch], { token, objects: this.objects(project), branch, timeoutMs: this.limits.jobMs });
      const sha = out.match(/^([0-9a-f]{40}) refs\/aiws\/new$/m)?.[1];
      if (!sha) throw new Failed('Git could not do that with GitHub.');
      const r = await this.o.git.local(project, ['pull', branch, sha], {
        writable: true, binds: [{ src: repo, dest: NEW_REPO_IN_BOX, mode: 'ro' }], timeoutMs: this.limits.unpackMs,
      });
      if (r.code === 15) return 'Already up to date.';
      if (r.code === 14) throw new Failed(`${branch} here and on GitHub have both moved on, so it cannot simply be updated. Nothing was changed; an AI can help to bring them together.`);
      if (r.code !== 0) throw Git.refusal(r);
      return `Updated ${branch} from ${remote}.`;
    });
  }

  // ---- clone --------------------------------------------------------------------------------------
  clone(body: any): GitJob {
    const web = this.o.github.hosts.web;
    const repo = isRepoName(body?.repo) ? body.repo : repoOf(typeof body?.repo === 'string' ? body.repo.replace(/^(?=github\.com\/)/i, 'https://') : null, web, false);
    if (!repo) throw new ApiError(400, 'bad_repo', 'Give the repository as owner/name or as a link to github.com.');
    const project = this.o.files.checkProjectName(body.project);
    const wanted = body.branch === undefined || body.branch === null || body.branch === '' ? null : checkBranch(body.branch);
    this.room();
    if (this.o.files.projectExists(project)) throw new ApiError(409, 'exists', 'That project exists.');
    const release = this.o.hold(project); // the name; the folder comes at the end
    const token = this.o.github.token();
    return this.start('clone', project, release, async (tmp, j) => {
      j.message = 'Downloading';
      const bare = this.bare(join(tmp, 'repo.git'));
      const out = await this.net(bare, ['clone', this.url(repo)], { token, objects: null, branch: wanted, timeoutMs: this.limits.cloneMs });
      const def = out.match(/^default refs\/heads\/(.+)$/m)?.[1] ?? null;
      const heads = new Map<string, string>();
      for (const m of out.matchAll(/^([0-9a-f]{40}) refs\/remotes\/origin\/(.+)$/gm)) if (isBranchName(m[2])) heads.set(m[2], m[1]);
      if (wanted && !heads.has(wanted)) throw new Failed(`${repo} has no branch called ${wanted}.`);
      const usual = def && heads.has(def) ? def : null;
      const branch = wanted ?? usual ?? (heads.has('main') ? 'main' : [...heads.keys()].sort()[0]) ?? 'main';

      j.message = 'Unpacking';
      const tree = join(tmp, 'tree');
      mkdirSync(tree, { mode: 0o700 });
      const dot = join(tree, '.git');
      renameSync(bare, dot);
      rmSync(join(dot, 'refs', 'have'), { recursive: true, force: true });
      const q = branch.replace(/"/g, '\\"');
      writeFileSync(join(dot, 'HEAD'), `ref: refs/heads/${branch}\n`);
      writeFileSync(join(dot, 'config'), '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n'
        + `[remote "origin"]\n\turl = ${this.url(repo)}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "${q}"]\n\tremote = origin\n\tmerge = "refs/heads/${q}"\n`);
      if (usual) {
        mkdirSync(join(dot, 'refs', 'remotes', 'origin'), { recursive: true });
        writeFileSync(join(dot, 'refs', 'remotes', 'origin', 'HEAD'), `ref: refs/remotes/origin/${usual}\n`);
      }
      const sha = heads.get(branch);
      if (sha) {
        const disk = await statfs(tmp);
        const most = Math.max(0, Math.min(this.limits.treeBytes, disk.bavail * disk.bsize - this.limits.freeBytes));
        const r = await this.o.git.boxed(tree, ['checkout', branch, sha, String(this.limits.treeFiles), String(most)], { writable: true, timeoutMs: this.limits.unpackMs });
        if (r.code === 16) throw new Failed('This repository is too large to unpack here (at most 200,000 files and 4 GB, and it must fit on the disk).');
        if (r.code !== 0) throw new Failed('Git could not unpack this repository.');
      }
      if (this.closed) throw new Failed('The runner is shutting down.');
      this.o.files.placeProject(project, tree);
      return sha ? `Cloned ${repo}, branch ${branch}.` : `Cloned ${repo}. It is empty.`;
    });
  }
}
