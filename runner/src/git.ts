// Git in a project, for the person: its state, one file's changes, branches and commits. An AI gets nothing from this.
// - The project's .git was written by AIs and counts as hostile: git runs only in a box without network that shows
//   nothing but the project (box/git-local.sh), through the git front. There is no way around the box: where it cannot
//   be made (a development machine that is not Linux), git is simply not available.
// - A .git that is a file or a link, or a repository with its work tree or its parts elsewhere, is refused.
// - Reading takes no lock and writes nothing in the project. Writing holds the folder's write lock (engine.ts).
// - Everything is bounded: time, output, number of files.
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, readFileSync, readSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { GitDiff, GitFile, GitState } from './contract.ts';
import { ApiError } from './files.ts';
import type { Dir, Files } from './files.ts';
import { isSecretName } from './changes.ts';
import { bwrapLauncher } from './sandbox.ts';
import type { Bind } from './sandbox.ts';

export const GIT_LIMITS = {
  files: 2_000,                       // changed files listed, and paths in one commit
  textBytes: 2 * 1024 * 1024,         // one side of a diff
  outBytes: 64 * 1024 * 1024,         // what one box may answer
  message: 10_000,
  readMs: 30_000,
  writeMs: 45_000,
};
const LOCAL = readFileSync(fileURLToPath(new URL('box/git-local.sh', import.meta.url)), 'utf8');
export const NEW_REPO_IN_BOX = '/run/aiws/new';
export const SHA = /^[0-9a-f]{40}$/;
const ZERO = '0'.repeat(40);

// ---- names --------------------------------------------------------------------------------------
const OWNER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

// "owner/name" and nothing else.
export function isRepoName(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const p = v.split('/');
  return p.length === 2 && OWNER.test(p[0]) && REPO.test(p[1]) && p[1] !== '.' && p[1] !== '..' && !/\.git$/i.test(p[1]);
}

// The repository a link or a remote's address names, or null. Whatever else the address holds (a password) is dropped.
export function repoOf(v: unknown, web: string, ssh = true): string | null {
  if (typeof v !== 'string' || v.length > 500) return null;
  const at = v.trim().match(/^(?:ssh:\/\/)?git@github\.com[:/](.+)$/i);
  let path: string | null = at && ssh ? at[1] : null;
  if (path === null) {
    let u: URL;
    try { u = new URL(v.trim()); } catch { return null; }
    if (u.origin !== new URL(web).origin || u.search || u.hash) return null;
    path = u.pathname.slice(1);
  }
  const name = path.replace(/\/$/, '').replace(/\.git$/i, '');
  return isRepoName(name) ? name : null;
}

// Git's own rules for branch names, and none that looks like an option.
export function isBranchName(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && Buffer.byteLength(v) <= 200 && v.isWellFormed() && v !== '@' && v !== 'HEAD'
    && !/[\u0000-\u0020\u007f~^:?*[\\]/.test(v) && !v.includes('..') && !v.includes('@{') && !v.startsWith('-') && !v.endsWith('.')
    && v.split('/').every((p) => p && !p.startsWith('.') && !p.endsWith('.lock'));
}

export function checkBranch(v: unknown, what = 'branch'): string {
  if (!isBranchName(v)) throw new ApiError(400, 'bad_branch', `${what} is not a name Git takes for a branch.`);
  return v;
}

export const stale = (message = 'The project changed since you looked. Check it again.') => new ApiError(409, 'stale', message);

// ---- running a box ------------------------------------------------------------------------------
export interface BoxRun { code: number | null; out: Buffer; err: string; timedOut: boolean; tooMuch: boolean }
export interface BoxOptions {
  script: string; args: string[]; cwd: string; writable: boolean; net: boolean; front: boolean;
  binds?: Bind[]; env?: Record<string, string>; input?: Buffer; timeoutMs: number; children: Set<ChildProcess>;
}

export function runBox(o: BoxOptions): Promise<BoxRun> {
  if (process.platform !== 'linux') return Promise.reject(new ApiError(503, 'no_git', 'Git works only on the Linux server.'));
  return new Promise((resolve, reject) => {
    const child = bwrapLauncher(['bash', '-c', o.script, 'git-box', ...o.args], {
      cwd: o.cwd, writable: o.writable, home: '/home/git', binds: o.binds ?? [], net: o.net, envFromProcess: true,
      ...(o.front ? {} : { gitFront: null }),
      env: { LC_ALL: 'C.UTF-8', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...(o.front ? { AIWS_GIT_ROOT: o.cwd } : {}), ...o.env },
    });
    o.children.add(child);
    const chunks: Buffer[] = [];
    let size = 0;
    let err = '';
    const r = { timedOut: false, tooMuch: false };
    const timer = setTimeout(() => { r.timedOut = true; child.kill('SIGKILL'); }, o.timeoutMs);
    const done = () => { clearTimeout(timer); o.children.delete(child); };
    child.stdout!.on('data', (c: Buffer) => {
      size += c.length;
      if (size > GIT_LIMITS.outBytes) { r.tooMuch = true; child.kill('SIGKILL'); } else chunks.push(c);
    });
    child.stderr!.setEncoding('utf8').on('data', (s: string) => { err = (err + s).slice(-32_768); });
    child.stdin!.on('error', () => { /* it ended before it read everything */ });
    child.on('error', () => { done(); reject(new ApiError(503, 'no_git', 'Git is not available on this server.')); });
    child.on('close', (code) => { done(); resolve({ code, out: Buffer.concat(chunks), err, ...r }); });
    child.stdin!.end(o.input);
  });
}

// ---- reading the state --------------------------------------------------------------------------
interface Section { code: number; data: Buffer }
interface RawFile { oldOid: string; oldMode: string; newMode: string; untracked: boolean }
export interface GitRead {
  state: GitState;
  raw: Map<string, RawFile>;
  branches: Map<string, string>;      // local branches and their commits
  tracked: Map<string, string>;       // origin's, as last seen
  upstreamSha: string | null;
}

function sections(buf: Buffer): Map<string, Section> {
  const out = new Map<string, Section>();
  for (let at = 0; at < buf.length;) {
    const nl = buf.indexOf(10, at);
    const m = nl < 0 ? null : buf.toString('latin1', at, nl).match(/^([a-z]+) (\d+) (\d+)$/);
    if (!m) break;
    const end = nl + 1 + Number(m[3]);
    out.set(m[1], { code: Number(m[2]), data: buf.subarray(nl + 1, end) });
    at = end;
  }
  return out;
}

// NUL-terminated names; a last one that was cut off is dropped. null stands for a name that is not UTF-8.
function names(buf: Buffer | undefined): (string | null)[] {
  const out: (string | null)[] = [];
  const dec = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for (let at = 0; buf && at < buf.length;) {
    const end = buf.indexOf(0, at);
    if (end < 0) break;
    try { out.push(dec.decode(buf.subarray(at, end))); } catch { out.push(null); }
    at = end + 1;
  }
  return out;
}

const emptyState = (busy: boolean): GitState => ({
  repository: false, problem: null, branch: null, head: null, remote: null, upstream: false, ahead: null, behind: null,
  branches: [], defaultBranch: null, files: [], truncated: false, busy, stamp: '',
});

const UNFINISHED: Record<string, string> = {
  MERGE_HEAD: 'A merge', CHERRY_PICK_HEAD: 'A cherry-pick', REVERT_HEAD: 'A revert', 'rebase-merge': 'A rebase', 'rebase-apply': 'A rebase',
};

// Whether a name usually holds passwords or keys, by the rules of the review: the page does not choose such a file by itself.
export const isSensitive = (path: string) => path.split('/').some((n, i, all) => isSecretName(n, i < all.length - 1));

export function parseState(buf: Buffer, web: string, limit = GIT_LIMITS.files): GitRead {
  const s = sections(buf);
  const text = (n: string) => { const x = s.get(n); return x && x.code === 0 ? x.data.toString('utf8').trim() : ''; };
  const read: GitRead = { state: { ...emptyState(false), repository: true }, raw: new Map(), branches: new Map(), tracked: new Map(), upstreamSha: null };
  const st = read.state;
  const refuse = (why: string): GitRead => ({ ...read, state: { ...emptyState(false), problem: why } });
  if (!s.has('format') || s.get('format')!.code !== 0) return refuse('Git cannot read this repository.');
  if (text('format') !== 'sha1') return refuse('This repository uses a format GitHub does not take (SHA-256).');
  const config = names(s.get('config')?.data).map((x) => (x ?? '').split(/\n([^]*)/));
  const setting = (k: string) => config.filter((c) => c[0] === k).map((c) => c[1] ?? 'true');
  if (/^(true|yes|on|[1-9]\d*)$/i.test(setting('core.bare').at(-1) ?? '')) return refuse('This is a bare repository: it has no files to work on.');
  if (setting('core.worktree').length) return refuse('This repository keeps its files in another folder, so it cannot be used here.');
  const head = text('head');
  if (head && !head.startsWith('refs/heads/')) return refuse('Git cannot read this repository.');

  st.branch = head ? head.slice('refs/heads/'.length) : null;
  st.remote = repoOf(setting('remote.origin.url')[0], web);
  for (const line of text('refs').split('\n')) {
    const m = line.match(/^([0-9a-f]{40}) refs\/(heads|remotes\/origin)\/(\S+) ?(\S*)$/);
    if (!m) continue;
    if (m[2] !== 'heads' && m[3] === 'HEAD') { if (m[4].startsWith('refs/remotes/origin/')) st.defaultBranch = m[4].slice('refs/remotes/origin/'.length); continue; }
    if (isBranchName(m[3])) (m[2] === 'heads' ? read.branches : read.tracked).set(m[3], m[1]);
  }
  const [tip, at, subject = ''] = text('log').split('\0');
  if (SHA.test(tip)) {
    st.head = { sha: tip, subject: subject.slice(0, 300), at: Number(at) * 1000 || 0 };
    if (st.branch) read.branches.set(st.branch, tip);
  }
  const up = text('count').match(/^([0-9a-f]{40})(?: (\d+)\s+(\d+))?/);
  if (up) {
    read.upstreamSha = up[1];
    st.upstream = true;
    if (up[2]) { st.behind = Number(up[2]); st.ahead = Number(up[3]); }
  }
  // Local branches first, then those only origin has: switching to one of these makes it here.
  st.branches = [...new Set([...(st.branch ? [st.branch] : []), ...[...read.branches.keys()].sort(), ...[...read.tracked.keys()].sort()])];
  const unfinished = text('unfinished');
  if (unfinished) st.problem = `${UNFINISHED[unfinished] ?? 'Something'} is not finished here. Finish it or call it off first; an AI can do that.`;

  // The changed files.
  const fresh = names(s.get('new')?.data);
  const untracked = new Set(fresh);
  const conflicts = new Set(names(s.get('unmerged')?.data).map((x) => x?.split('\t').slice(1).join('\t')));
  const tokens = names(s.get('raw')?.data);
  if (!s.has('raw') || s.get('raw')!.code !== 0) st.problem ??= 'Git could not read what changed here.';
  const files = new Map<string, GitFile>();
  st.truncated = fresh.length > limit;
  for (let i = 0; i + 1 < tokens.length;) {
    const m = tokens[i]?.match(/^:(\d{6}) (\d{6}) ([0-9a-f]{40}) [0-9a-f]{40} ([A-Z])\d*$/);
    if (!m) { st.truncated = true; break; }
    const moved = m[4] === 'R' || m[4] === 'C';
    const from = moved ? tokens[i + 1] : null;
    const path = tokens[i + (moved ? 2 : 1)];
    i += moved ? 3 : 2;
    if (path === null || path === undefined || (moved && from === null)) { st.truncated = true; continue; } // a name JSON cannot carry
    if (m[1] === '160000' || m[2] === '160000') continue;                          // a submodule
    if (files.size >= limit) { st.truncated = true; break; }
    const status = m[4] === 'U' || conflicts.has(path) ? 'conflict' : m[4] === 'A' ? 'added' : m[4] === 'D' ? 'deleted' : m[4] === 'R' ? 'renamed' : 'modified';
    if (files.get(path)?.status === 'conflict') { // git names it twice, HEAD's side the second time
      if (m[3] !== ZERO) read.raw.get(path)!.oldOid = m[3];
      continue;
    }
    files.set(path, { path, from: status === 'renamed' ? from ?? null : null, status, additions: null, deletions: null, binary: false, sensitive: status !== 'deleted' && isSensitive(path) });
    read.raw.set(path, { oldMode: m[1], newMode: m[2], oldOid: m[3], untracked: untracked.has(path) });
  }
  const counts = s.get('counts')?.code === 0 ? names(s.get('counts')!.data) : [];
  for (let i = 0; i < counts.length;) {
    const m = counts[i]?.match(/^(\d+|-)\t(\d+|-)\t([^]*)$/);
    if (!m) { i++; continue; }
    const path = m[3] || counts[i + 2];
    i += m[3] ? 1 : 3;
    const f = path ? files.get(path) : undefined;
    if (!f) continue;
    if (m[1] === '-') f.binary = true;
    else { f.additions = Number(m[1]); f.deletions = Number(m[2]); }
  }
  st.files = [...files.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  st.stamp = createHash('sha256').update(JSON.stringify([head, tip, unfinished, st.files, [...read.raw]])).update(s.get('stat')?.data ?? '').digest('hex');
  return read;
}

// ---- one tab's projects -------------------------------------------------------------------------
export interface GitOptions {
  files: Files;
  web: string;                               // https://github.com
  hold: (project: string) => () => void;     // takes the folder's write lock or throws 409 busy; gives back its release
  busy: (project: string) => boolean;
  identity: () => { name: string; email: string };
}

interface LocalOptions { writable?: boolean; input?: Buffer; binds?: Bind[]; env?: Record<string, string>; timeoutMs?: number }

const REASONS: Record<number, [string, string]> = {
  10: ['filtered', 'One of these files is kept with Git LFS or another filter, which cannot be committed here.'],
  11: ['stale', 'There is nothing to commit in these files.'],
  12: ['locked', 'Another Git command has this repository locked, or one was cut off (a file ending in .lock in .git).'],
  13: ['would_overwrite', 'That would overwrite work that is not committed. Commit it first.'],
  17: ['conflict', 'One of these files lies behind a link, so it cannot be committed.'],
};

export class Git {
  o: GitOptions;
  children = new Set<ChildProcess>();
  private reading = new Map<string, Promise<GitRead>>();
  private pending = new Set<Promise<BoxRun>>();

  constructor(o: GitOptions) { this.o = o; }

  async close(): Promise<void> {
    for (const c of this.children) c.kill('SIGKILL');
    await Promise.allSettled([...this.pending]);
  }

  requireProject(name: string): void {
    if (!this.o.files.projectExists(name)) throw new ApiError(404, 'not_found', 'No such project.');
  }

  dir(name: string): string { return this.o.files.absRoot(`projects/${name}`); }

  // Looks at .git without running anything. null: there is none; a string: why it is not used.
  private look(name: string): { problem: string | null } | null {
    const f = this.o.files;
    let root: Dir | null = null;
    let git: Dir | null = null;
    try {
      root = f.openDir(['projects', name]);
      if (!lstatSync(`${root.path}/.git`, { throwIfNoEntry: false })) return null;
      try { git = f.openChildDir(root, '.git'); } catch {
        return { problem: 'This project\'s .git is a link or a file that points to a repository somewhere else, so it cannot be used here.' };
      }
      if (!readdirSync(git.path).length) return null;   // an empty folder is no repository
      const at = (n: string) => lstatSync(`${git!.path}/${n}`, { throwIfNoEntry: false });
      if (at('commondir')) return { problem: 'This is an extra work tree of a repository somewhere else, so it cannot be used here.' };
      if (!at('HEAD')?.isFile() || !at('objects')?.isDirectory() || !at('refs')?.isDirectory()) return { problem: 'Git cannot read this repository.' };
      return { problem: null };
    } finally { f.close(git); f.close(root); }
  }

  // Commits a shallow clone ends at: the runner's own repository needs to know them (git-net.ts). '' for a whole one.
  shallow(name: string): string {
    const f = this.o.files;
    let root: Dir | null = null;
    let git: Dir | null = null;
    try {
      root = f.openDir(['projects', name]);
      git = f.openChildDir(root, '.git');
      if (!lstatSync(`${git.path}/shallow`, { throwIfNoEntry: false })) return '';
      const o = f.openIn(git, 'shallow', false);
      try {
        const text = o.size <= 1024 * 1024 ? readFileSync(o.fd, 'utf8') : 'x';
        if (!/^([0-9a-f]{40}\n)*$/.test(text)) throw new ApiError(409, 'conflict', 'Git cannot read this repository.');
        return text;
      } finally { closeSync(o.fd); }
    } finally { f.close(git); f.close(root); }
  }

  async local(name: string, args: string[], o: LocalOptions = {}): Promise<BoxRun> {
    return this.boxed(this.dir(name), args, o, () => { if (o.writable) this.unlock(name); });
  }

  // cutOff: called when the box was stopped before it was done.
  async boxed(cwd: string, args: string[], o: LocalOptions = {}, cutOff = () => {}): Promise<BoxRun> {
    const run = runBox({
      script: LOCAL, args, cwd, writable: o.writable ?? false, net: false, front: true, binds: o.binds, env: o.env, input: o.input,
      timeoutMs: o.timeoutMs ?? (o.writable ? GIT_LIMITS.writeMs : GIT_LIMITS.readMs), children: this.children,
    }).then((r) => { if (r.code === null) cutOff(); return r; });
    this.pending.add(run);
    const r = await run.finally(() => this.pending.delete(run));
    if (r.timedOut || r.tooMuch) throw new ApiError(504, 'too_slow', 'Git did not finish in time. The repository may be too large to handle here.');
    return r;
  }

  // A git stopped halfway leaves its locks. They are its own: with one there before, it would not have started.
  private unlock(name: string): void {
    const f = this.o.files;
    let root: Dir | null = null;
    let git: Dir | null = null;
    try {
      root = f.openDir(['projects', name]);
      git = f.openChildDir(root, '.git');
      for (const n of ['index.lock', 'HEAD.lock']) rmSync(`${git.path}/${n}`, { force: true });
    } catch { /* gone */ } finally { f.close(git); f.close(root); }
  }

  // Turns the exit code of a writing command into a refusal in plain words.
  static refusal(r: BoxRun): ApiError {
    const known = REASONS[r.code ?? -1];
    if (known) return new ApiError(409, ...known);
    return new ApiError(409, 'git', 'Git refused to do that in this project.');
  }

  private async readNow(name: string): Promise<GitRead> {
    const blank: GitRead = { state: emptyState(false), raw: new Map(), branches: new Map(), tracked: new Map(), upstreamSha: null };
    const found = this.look(name);
    if (!found) return blank;
    if (found.problem) return { ...blank, state: { ...blank.state, problem: found.problem } };
    try {
      return parseState((await this.local(name, ['state', String(GIT_LIMITS.files)])).out, this.o.web);
    } catch (err) {
      if (err instanceof ApiError) return { ...blank, state: { ...blank.state, problem: err.message } };
      throw err;
    }
  }

  // Several pages asking at once share one look.
  read(name: string): Promise<GitRead> {
    this.requireProject(name);
    let p = this.reading.get(name);
    if (!p) {
      p = this.readNow(name).finally(() => { if (this.reading.get(name) === p) this.reading.delete(name); });
      this.reading.set(name, p);
    }
    return p;
  }

  async state(name: string): Promise<GitState> {
    const r = await this.read(name);
    return { ...r.state, busy: this.o.busy(name) };
  }

  // For writing, with the lock held: a look of its own, and only a repository that is in order.
  async readForWork(name: string): Promise<GitRead> {
    const r = await this.readNow(name);
    if (!r.state.repository) throw new ApiError(409, 'no_repository', r.state.problem ?? 'This project is not a Git repository.');
    if (r.state.problem) throw new ApiError(409, 'unfinished', r.state.problem);
    return r;
  }

  private async holding<T>(name: string, fn: () => Promise<T>): Promise<T> {
    this.requireProject(name);
    const release = this.o.hold(name);
    try { return await fn(); } finally { this.reading.delete(name); release(); }
  }

  // ---- one file -----------------------------------------------------------------------------------
  async diff(name: string, path: unknown): Promise<GitDiff> {
    if (typeof path !== 'string' || !path) throw new ApiError(400, 'bad_path', 'path must name a changed file.');
    const r = await this.read(name);
    const file = r.state.files.find((f) => f.path === path);
    if (!file) throw new ApiError(404, 'not_found', 'That file has no changes now.');
    const raw = r.raw.get(path)!;
    let before: Buffer | null = null;
    if (!file.binary && raw.oldOid !== ZERO) before = (await this.local(name, ['blob', raw.oldOid, String(GIT_LIMITS.textBytes + 1)])).out;
    const after = file.binary || file.status === 'deleted' ? null : this.workFile(name, path);
    const a = before && textOf(before);
    const b = after && textOf(after);
    // One side that cannot be shown: neither is, so that it never looks like an addition or a deletion.
    const hide = (before !== null && a === null) || (after !== null && b === null) || (after === null && file.status !== 'deleted' && !file.binary);
    return { file, before: hide ? null : a, after: hide ? null : b };
  }

  // The file as it is on disk; a link gives where it leads, as Git keeps it, and is never followed.
  private workFile(name: string, path: string): Buffer | null {
    const f = this.o.files;
    let d: Dir | null = null;
    try {
      d = f.openDir(['projects', name]);
      const parts = path.split('/');
      const last = parts.pop()!;
      for (const p of parts) { const next = f.openChildDir(d, p); f.close(d); d = next; }
      if (lstatSync(`${d.path}/${last}`, { throwIfNoEntry: false })?.isSymbolicLink()) return Buffer.from(readlinkSync(`${d.path}/${last}`));
      const { fd } = f.openIn(d, last, false);
      try {
        const size = fstatSync(fd).size;
        if (size > GIT_LIMITS.textBytes) return null;
        const buf = Buffer.alloc(size);
        let got = 0;
        while (got < size) { const n = readSync(fd, buf, got, size - got, got); if (!n) break; got += n; }
        return buf.subarray(0, got);
      } finally { closeSync(fd); }
    } catch { return null; } finally { f.close(d); }
  }

  // ---- branches -----------------------------------------------------------------------------------
  async branch(name: string, body: any): Promise<GitState> {
    const branch = checkBranch(body?.name, 'That');
    if (typeof body.create !== 'boolean') throw new ApiError(400, 'bad_request', 'Send {name, create:boolean}.');
    await this.holding(name, async () => {
      const r = await this.readForWork(name);
      const here = r.branches.has(branch);
      if (body.create && (here || branch === r.state.branch)) throw new ApiError(409, 'exists', `There is already a branch called ${branch}.`);
      if (!body.create && !here && !r.tracked.has(branch)) throw new ApiError(404, 'no_branch', `There is no branch called ${branch}.`);
      if (branch === r.state.branch) return;
      const done = await this.local(name, ['branch', body.create ? 'create' : here ? 'switch' : 'remote', branch], { writable: true });
      if (done.code !== 0) throw Git.refusal(done);
    });
    return this.state(name);
  }

  // ---- commits ------------------------------------------------------------------------------------
  // Exactly the files named, as they are on disk now. What else is staged is not in the commit and stays staged.
  async commit(name: string, body: any): Promise<GitState> {
    const bad = (m: string) => new ApiError(400, 'bad_request', m);
    if (typeof body?.message !== 'string' || typeof body.stamp !== 'string' || !Array.isArray(body.paths)) throw bad('Send {message, paths, stamp}.');
    const message = body.message.toWellFormed().replace(/\r\n?/g, '\n').trim();
    if (!message || message.includes('\0')) throw bad('A commit needs a message.');
    if (message.length > GIT_LIMITS.message) throw bad(`The message can be at most ${GIT_LIMITS.message} characters.`);
    if (!body.paths.length || body.paths.length > GIT_LIMITS.files || body.paths.some((p: unknown) => typeof p !== 'string')) throw bad(`Choose 1 to ${GIT_LIMITS.files} files.`);
    const who = this.o.identity();
    if (!who.name || !who.email) throw new ApiError(409, 'no_identity', 'Commits need a name and an e-mail address. Set them under GitHub in the tab\'s connections.');
    await this.holding(name, async () => {
      const r = await this.readForWork(name);
      if (r.state.stamp !== body.stamp) throw stale();
      if (!r.state.branch) throw new ApiError(409, 'no_branch', 'This project is not on a branch. Make one first.');
      const take = new Set<string>();
      const drop = new Set<string>();
      for (const p of new Set<string>(body.paths)) {
        const f = r.state.files.find((x) => x.path === p);
        if (!f) throw new ApiError(400, 'bad_path', 'One of these files has no changes.');
        if (f.status === 'conflict') throw new ApiError(409, 'conflict', 'One of these files still has a conflict. Solve it first; an AI can do that.');
        if (f.status === 'deleted') drop.add(p); else take.add(p);
        if (f.from) drop.add(f.from);
      }
      const list = (s: Set<string>) => Buffer.from([...s].map((p) => `${p}\0`).join(''));
      const text = Buffer.from(`${message}\n`);
      const add = list(take);
      const done = await this.local(name, ['commit', r.state.branch, r.state.head?.sha ?? ZERO, String(text.length), String(add.length)], {
        writable: true, input: Buffer.concat([text, add, list(drop)]),
        env: { GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email },
      });
      if (done.code !== 0) throw Git.refusal(done);
    });
    return this.state(name);
  }
}

function textOf(b: Buffer): string | null {
  if (b.length > GIT_LIMITS.textBytes || b.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b); } catch { return null; }
}
