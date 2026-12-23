// What an answer changed in its working folder, and undoing one file of it.
// - begin() reads the folder just before a writing turn starts, complete() compares it once the turn is over; the
//   engine calls both while the turn holds the folder's write lock. Work handed to members is part of the lead's turn.
// - Everything is bounded. What could not be read is left out and the review says "partial"; a file is never called
//   added or deleted when the other side was not read completely.
// - Links are never followed. Files that usually hold secrets are never stored, not even their names.
// - undo() takes only files a review lists, and only while the file is exactly what the turn left behind.
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants as C, copyFileSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, opendirSync, openSync, readSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import type { ChangeDetail, FileSummary, Review, ToolRun } from './contract.ts';
import { ApiError } from './files.ts';
import type { Dir, Files } from './files.ts';
import type { Store, StoredChange } from './store.ts';

export const CHANGE_LIMITS = {
  entries: 20_000,                    // names looked at per walk
  depth: 48,
  walkMs: 2_000,                      // one walk may hold up the runner no longer than this
  fileBytes: 512 * 1024,              // larger files are listed without their text
  snapshotBytes: 16 * 1024 * 1024,    // text read per walk
  reviewFiles: 300,
  reviewBytes: 8 * 1024 * 1024,       // text stored per review
  diffSteps: 4_000_000,               // work spent on counting lines, per review
  diffEdits: 2_000,                   // a diff with more changed lines gets no counts
  perConversation: 50,                // reviews kept
  total: 500,
  totalBytes: 128 * 1024 * 1024,
  maxAgeMs: 90 * 24 * 3600 * 1000,
};
export type ChangeLimits = typeof CHANGE_LIMITS;

// ---- what is left out ---------------------------------------------------------------------------
const GENERATED = new Set(['node_modules', 'bower_components', 'vendor', 'dist', 'build', 'target', 'coverage', 'venv', '.venv',
  '__pycache__', '.cache', '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache', '.gradle', '.terraform', '.tox',
  '.pytest_cache', '.mypy_cache', '.ruff_cache']);
const SECRET_DIR = new Set(['.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker', '.gcloud', 'secrets', '.secrets']);
const SECRET_FILE = [
  /^\.env(rc)?$/, /^\.env\.(?!(example|sample|template|dist)$)/, /\.env$/,
  /\.(pem|key|p12|pfx|p8|jks|keystore|kdbx?|ppk|ovpn|asc|gpg)$/, /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/,
  /^[._]netrc$/, /^\.(npmrc|pypirc|pgpass|htpasswd|git-credentials|my\.cnf|vault-token)$/,
  /^credentials?(\.(json|ya?ml|toml|ini|txt))?$/, /^\.?secrets?(\.[a-z0-9.]+)?$/, /^(service[-_]?account|client_secret).*\.json$/,
  /\.tfstate(\.backup)?$/, /\.tfvars(\.json)?$/, /^auth\.json$/,
];
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY/;
const OWN_TEMP = /^\.aiws-[0-9a-f-]{36}\.(tmp|old)$/;
const REMOTE_COMMAND = /(?:^|[^\w.-])(?:ssh|scp|sftp|rsync|sshfs|mosh)(?=$|[\s"'])/;

export function isSecretName(name: string, dir: boolean): boolean {
  const n = name.toLowerCase();
  return dir ? SECRET_DIR.has(n) : SECRET_FILE.some((r) => r.test(n));
}

// A turn may have worked elsewhere: it ran ssh or something like it, or used a tool of a connected MCP server.
export function looksRemote(tools: ToolRun[], hasServers: boolean): boolean {
  return tools.some((t) => t.status !== 'refused' && (t.kind === 'mcp'
    || (t.kind === 'command' && REMOTE_COMMAND.test(t.title))
    || (hasServers && t.kind === 'other' && t.title === 'helper agent')));
}

// ---- counting lines -----------------------------------------------------------------------------
const linesOf = (s: string): string[] => s.match(/[^\n]*\n|[^\n]+/g) ?? [];

// Myers' shortest edit, its length only: that and the two line counts give the additions and deletions.
export function countLines(before: string, after: string, budget: { steps: number }, maxEdits = CHANGE_LIMITS.diffEdits): { additions: number; deletions: number } | null {
  let a = linesOf(before);
  let b = linesOf(after);
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  a = a.slice(s, a.length - e);
  b = b.slice(s, b.length - e);
  if (!a.length || !b.length) return { additions: b.length, deletions: a.length };
  const max = Math.min(a.length + b.length, maxEdits);
  const at = max + 1;
  const v = new Int32Array(2 * max + 3);
  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[at + k - 1] < v[at + k + 1]) ? v[at + k + 1] : v[at + k - 1] + 1;
      let y = x - k;
      const from = x;
      while (x < a.length && y < b.length && a[x] === b[y]) { x++; y++; }
      v[at + k] = x;
      budget.steps -= 1 + x - from;
      if (x >= a.length && y >= b.length) {
        return { additions: (d + b.length - a.length) / 2, deletions: (d + a.length - b.length) / 2 };
      }
      if (budget.steps < 0) return null;
    }
  }
  return null;
}

// ---- snapshots ----------------------------------------------------------------------------------
interface FileState { dev: number; ino: number; size: number; mtime: number; ctime: number; mode: number }
interface Entry { state: FileState; text: string | null; hash: string | null } // hash: a binary file's; both null: not read
interface Snapshot {
  folder: string;                                         // the working folder itself (device and inode)
  at: number;
  entries: Map<string, Entry>;
  hidden: Map<string, { sig: string; quiet: boolean }>;   // left out on purpose; quiet: generated folders
  truncated: boolean;                                     // not everything was seen
  odd: boolean;                                           // names that cannot be shown were skipped
}

export interface PendingReview {
  key: string;
  before: Snapshot | null;                                // null: the folder could not be read
  touched: Map<string, { name: string | null; mtime: number | undefined }>; // changed by a member; name null: by several
  unsure: boolean;                                        // the members' lists were cut off
}

const stateOf = (st: Stats): FileState => ({ dev: st.dev, ino: st.ino, size: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs, mode: st.mode & 0o777 });
const sigOf = (st: Stats): string => `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
const sameStat = (a: FileState, b: FileState): boolean => a.size === b.size && a.mtime === b.mtime && a.ctime === b.ctime;
const wasRead = (e: Entry): boolean => e.text !== null || e.hash !== null;

function sameContent(a: Entry, b: Entry): boolean {
  if (wasRead(a) && wasRead(b)) return a.text === b.text && a.hash === b.hash;
  return sameStat(a.state, b.state);
}

const stale = (message: string) => new ApiError(409, 'stale', message);
const errCode = (err: unknown): string => String((err as NodeJS.ErrnoException)?.code ?? (err as Error)?.name ?? 'error');

export class Changes {
  files: Files;
  store: Store;
  now: () => number;
  limits: ChangeLimits = { ...CHANGE_LIMITS };

  constructor(files: Files, store: Store, now: () => number) {
    this.files = files;
    this.store = store;
    this.now = now;
  }

  // ---- capture ------------------------------------------------------------------------------------
  // Never throws: a turn runs the same whether or not its folder could be read.
  begin(key: string): PendingReview {
    const p: PendingReview = { key, before: null, touched: new Map(), unsure: false };
    try { p.before = this.snapshot(key, null); } catch (err) { console.error(`the folder could not be read for a review: ${errCode(err)}`); }
    return p;
  }

  // What a member changed, from the engine's own lists. A file that others changed as well belongs to no one member.
  noteWork(p: PendingReview, name: string | null, before: Map<string, number>, after: Map<string, number>, complete: boolean): void {
    if (!complete) p.unsure = true;
    for (const path of new Set([...before.keys(), ...after.keys()])) {
      const mtime = after.get(path);
      if (before.get(path) === mtime) continue;
      const prev = p.touched.get(path);
      const expected = prev ? prev.mtime : p.before?.entries.get(path)?.state.mtime;
      const alone = before.get(path) === expected && (!prev || prev.name === name);
      p.touched.set(path, { name: alone ? name : null, mtime });
    }
  }

  // An attachment that came into the folder while the answer ran is not the answer's change. Never throws.
  placed(p: PendingReview, name: string): void {
    if (!p.before) return;
    let root: Dir | null = null;
    try {
      root = this.openRoot(p.key);
      const st = lstatSync(`${root.path}/${name}`);
      const entry = isSecretName(name, false) ? null : this.read(root, name, this.limits.fileBytes) ?? { state: stateOf(st), text: null, hash: null };
      if (!entry || (entry.text !== null && PRIVATE_KEY.test(entry.text))) p.before.hidden.set(name, { sig: sigOf(st), quiet: false });
      else p.before.entries.set(name, entry);
    } catch (err) { console.error(`an attachment could not be read for a review: ${errCode(err)}`); } finally { if (root) this.files.close(root); }
  }

  // Never throws. Nothing changed and nothing remote: no review.
  complete(p: PendingReview, o: { conversationId: string; messageId: string; member: string | null; remote: boolean }): void {
    try {
      let found: { files: StoredChange[]; partial: boolean; notable: boolean; folder: string; branch: string | null } | null = null;
      try { found = this.compare(p, o.member); } catch (err) { console.error(`the changes of an answer could not be read: ${errCode(err)}`); }
      if (!o.remote && !found?.files.length && !found?.notable) return;
      this.store.insertReview({
        messageId: o.messageId, conversationId: o.conversationId, folder: found?.folder ?? '', branch: found?.branch ?? null,
        partial: found?.partial ?? true, remote: o.remote, createdAt: this.now(), files: found?.files ?? [],
      });
      this.prune();
    } catch (err) { console.error(`the changes of an answer could not be stored: ${errCode(err)}`); }
  }

  prune(): void {
    this.store.pruneReviews({ before: this.now() - this.limits.maxAgeMs, perConversation: this.limits.perConversation, total: this.limits.total, bytes: this.limits.totalBytes });
  }

  private openRoot(key: string): Dir {
    const d = this.files.openDir(key.split('/'));
    if (d.rel !== key) { this.files.close(d); throw stale('The working folder was replaced by a link.'); }
    return d;
  }

  private folderId(d: Dir): string {
    const st = d.fd !== null ? fstatSync(d.fd) : lstatSync(d.path);
    return `${st.dev}:${st.ino}`;
  }

  private snapshot(key: string, prev: Snapshot | null): Snapshot {
    const root = this.openRoot(key);
    const s: Snapshot = { folder: '', at: Date.now(), entries: new Map(), hidden: new Map(), truncated: false, odd: false };
    const end = Date.now() + this.limits.walkMs;
    let left = this.limits.entries;
    let bytes = this.limits.snapshotBytes;
    let halted = false;
    const visit = (d: Dir, rel: string, depth: number): void => {
      const list = opendirSync(d.path);
      try {
        for (let e = list.readSync(); e && !halted; e = list.readSync()) {
          if (--left < 0 || Date.now() > end) { halted = s.truncated = true; return; }
          const name = e.name;
          if (name === '.git' || OWN_TEMP.test(name)) continue;
          const path = rel + name;
          // A path the site would refuse, or a name that is not UTF-8.
          if (/[\u0000-\u001f\u007f\\\ufffd]/.test(name) || Buffer.byteLength(path) > 1024) { s.odd = true; continue; }
          const st = lstatSync(`${d.path}/${name}`, { throwIfNoEntry: false });
          if (!st) continue;
          const folder = st.isDirectory();
          const generated = folder && GENERATED.has(name.toLowerCase());
          if (generated || (!folder && !st.isFile()) || isSecretName(name, folder)) {
            s.hidden.set(path, { sig: sigOf(st), quiet: generated });
            continue;
          }
          if (folder) {
            if (depth >= this.limits.depth) { s.truncated = true; continue; }
            let sub: Dir | null = null;
            try {
              sub = this.files.openChildDir(d, name);
              visit(sub, `${path}/`, depth + 1);
            } catch { s.truncated = true; } finally { this.files.close(sub); }
            continue;
          }
          // Unchanged since the first walk: not read again. A change within the clock's own grain is.
          const old = prev?.entries.get(path);
          const now = stateOf(st);
          if (old && old.state.ino === now.ino && sameStat(old.state, now) && now.ctime < prev!.at - 50) { s.entries.set(path, old); continue; }
          const entry = this.read(d, name, Math.min(this.limits.fileBytes, bytes)) ?? { state: now, text: null, hash: null };
          if (entry.text !== null && PRIVATE_KEY.test(entry.text)) { s.hidden.set(path, { sig: sigOf(st), quiet: false }); continue; }
          if (wasRead(entry)) bytes -= entry.state.size;
          s.entries.set(path, entry);
        }
      } finally { list.closeSync(); }
    };
    try {
      s.folder = this.folderId(root);
      visit(root, '', 0);
      return s;
    } finally { this.files.close(root); }
  }

  // One file through a checked descriptor. null: it cannot be opened. Without text when it is large, has a second
  // name (a hard link) or changed while it was read.
  private read(d: Dir, name: string, maxBytes: number): Entry | null {
    let fd: number;
    try { fd = this.files.openIn(d, name, false).fd; } catch { return null; }
    try {
      const st = fstatSync(fd);
      const entry: Entry = { state: stateOf(st), text: null, hash: null };
      if (st.nlink !== 1 || st.size > maxBytes) return entry;
      const buf = Buffer.alloc(st.size);
      let got = 0;
      while (got < buf.length) {
        const n = readSync(fd, buf, got, buf.length - got, got);
        if (!n) break;
        got += n;
      }
      const again = fstatSync(fd);
      if (got !== st.size || !sameStat(entry.state, stateOf(again))) { entry.state = stateOf(again); return entry; }
      if (!buf.includes(0)) {
        try { entry.text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf); } catch { /* not text */ }
      }
      if (entry.text === null) entry.hash = createHash('sha256').update(buf).digest('hex');
      return entry;
    } catch { return null; } finally { closeSync(fd); }
  }

  // The branch from a plain .git/HEAD, without running Git; anything unusual gives null.
  private branch(key: string): string | null {
    let root: Dir | null = null;
    let git: Dir | null = null;
    try {
      root = this.openRoot(key);
      git = this.files.openChildDir(root, '.git');
      const head = this.read(git, 'HEAD', 1024)?.text;
      const name = head?.match(/^ref: refs\/heads\/([^\s\u0000-\u001f\u007f]{1,200})\r?\n?$/)?.[1];
      return name ?? null;
    } catch { return null; } finally { this.files.close(git); this.files.close(root); }
  }

  private compare(p: PendingReview, lead: string | null): { files: StoredChange[]; partial: boolean; notable: boolean; folder: string; branch: string | null } | null {
    const before = p.before;
    if (!before) return null;
    const after = this.snapshot(p.key, before);
    if (after.folder !== before.folder) return null;
    let partial = before.truncated || after.truncated || before.odd || after.odd;
    let notable = false;  // something left out on purpose changed: said, but never named
    for (const path of new Set([...before.hidden.keys(), ...after.hidden.keys()])) {
      const b = before.hidden.get(path);
      const a = after.hidden.get(path);
      if (b?.sig === a?.sig) continue;
      partial = true;
      if (!(b ?? a)!.quiet && !before.truncated && !after.truncated) notable = true;
    }
    const files: StoredChange[] = [];
    const steps = { steps: this.limits.diffSteps };
    let room = this.limits.reviewBytes;
    for (const path of [...new Set([...before.entries.keys(), ...after.entries.keys()])].sort()) {
      if (before.hidden.has(path) || after.hidden.has(path)) continue;
      const b = before.entries.get(path);
      const a = after.entries.get(path);
      if (b && a && (a === b || sameContent(b, a))) continue;
      // Not seen is not the same as not there.
      if ((!b && before.truncated) || (!a && after.truncated)) { partial = true; continue; }
      if (files.length >= this.limits.reviewFiles) { partial = true; break; }
      const binary = !!(a?.hash || b?.hash);
      let texts = !binary && (!b || b.text !== null) && (!a || a.text !== null);
      const size = texts ? Buffer.byteLength(b?.text ?? '') + Buffer.byteLength(a?.text ?? '') : 0;
      if (size > room) texts = false;
      if (texts) room -= size; else if (!binary) partial = true;
      const counts = texts ? countLines(b?.text ?? '', a?.text ?? '', steps, this.limits.diffEdits) : null;
      const t = p.touched.get(path);
      files.push({
        path, status: !b ? 'added' : !a ? 'deleted' : 'modified', binary, restored: false,
        member: t ? (t.mtime === a?.state.mtime ? t.name : null) : p.unsure ? null : lead,
        additions: counts?.additions ?? null, deletions: counts?.deletions ?? null,
        before: texts ? b?.text ?? null : null, after: texts ? a?.text ?? null : null,
        mode: b?.state.mode ?? null, state: a ? JSON.stringify(a.state) : null,
      });
    }
    return { files, partial, notable, folder: after.folder, branch: this.branch(p.key) };
  }

  // ---- reading reviews ----------------------------------------------------------------------------
  private summary(f: FileSummary): FileSummary {
    return {
      path: f.path, status: f.status, member: f.member, additions: f.additions, deletions: f.deletions, binary: f.binary, restored: f.restored,
    };
  }

  list(conversationId: string): { reviews: Review[] } {
    return {
      reviews: this.store.listReviews(conversationId).map((r) => ({
        messageId: r.messageId, branch: r.branch, partial: r.partial, remote: r.remote, files: r.files.map((f) => this.summary(f)),
      })),
    };
  }

  // The path only picks a row; what is opened later is the path the runner itself stored.
  private row(conversationId: string, messageId: string, path: unknown): { file: StoredChange; folder: string } {
    if (typeof path !== 'string' || !path) throw new ApiError(400, 'bad_path', 'path must name a file of this review.');
    const r = this.store.getChange(conversationId, messageId, path);
    if (!r) throw new ApiError(404, 'not_found', 'That file is not in this review.');
    return r;
  }

  // blocked: why nothing in this conversation can be undone now (an AI works there, the project is in the trash).
  detail(conversationId: string, messageId: string, path: unknown, key: string, blocked: string | null): ChangeDetail {
    const { file, folder } = this.row(conversationId, messageId, path);
    let reason = blocked;
    if (!reason) {
      try { this.files.close(this.locate(key, folder, file).dir); } catch (err) {
        reason = err instanceof ApiError ? err.message : 'The file cannot be read right now.';
      }
    }
    return {
      file: this.summary(file), before: file.before, after: file.after, canUndo: !reason, reason,
      token: reason ? null : this.token(messageId, folder, file),
    };
  }

  private token(messageId: string, folder: string, f: StoredChange): string {
    return createHash('sha256').update(JSON.stringify([messageId, folder, f.path, f.status, f.mode, f.state, f.before, f.after])).digest('hex');
  }

  // ---- undo ---------------------------------------------------------------------------------------
  // Opens the file's folder and checks that the file is still exactly as the turn left it. The caller closes dir.
  private locate(key: string, folder: string, f: StoredChange): { dir: Dir; name: string } {
    if (f.restored) throw stale('This change was already undone.');
    if (f.binary) throw stale('Binary files cannot be undone here.');
    if ((f.status !== 'added' && f.before === null) || (f.status !== 'deleted' && f.after === null)) {
      throw stale('This file was too large or could not be read, so its contents were not kept.');
    }
    const parts = f.path.split('/');
    const name = parts.pop()!;
    let dir: Dir | null = null;
    try {
      dir = this.openRoot(key);
      if (this.folderId(dir) !== folder) throw stale('The working folder is not the one this answer worked in.');
      for (const part of parts) {
        let next: Dir;
        try { next = this.files.openChildDir(dir, part); } catch { throw stale('The folder this file was in is gone or was replaced.'); }
        this.files.close(dir);
        dir = next;
      }
      if (f.status === 'deleted') {
        if (lstatSync(`${dir.path}/${name}`, { throwIfNoEntry: false })) throw stale('There is a file with this name again.');
      } else if (!this.unchanged(dir, name, f, true)) throw stale('The file changed after this answer, so it is left as it is.');
      return { dir, name };
    } catch (err) {
      this.files.close(dir);
      if (err instanceof ApiError && err.status !== 409) throw stale('The working folder cannot be opened.');
      throw err;
    }
  }

  // ctime: false right after a rename, which changes that time itself.
  private unchanged(dir: Dir, name: string, f: StoredChange, ctime: boolean): boolean {
    const st = lstatSync(`${dir.path}/${name}`, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.nlink !== 1) return false;
    const was = JSON.parse(f.state!) as FileState;
    if (st.size !== was.size) return false;
    const now = this.read(dir, name, was.size);
    if (!now || now.text === null || now.text !== f.after) return false;
    const s = now.state;
    return s.dev === was.dev && s.ino === was.ino && s.mtime === was.mtime && s.mode === was.mode && (!ctime || s.ctime === was.ctime);
  }

  // The caller has checked that no AI works in the folder. Synchronous from the check to the end.
  undo(conversationId: string, messageId: string, body: any, key: string): { ok: true } {
    if (typeof body?.path !== 'string' || typeof body?.token !== 'string') throw new ApiError(400, 'bad_request', 'Send {path, token}.');
    const { file, folder } = this.row(conversationId, messageId, body.path);
    const { dir, name } = this.locate(key, folder, file);
    try {
      if (body.token !== this.token(messageId, folder, file)) throw stale('This preview is out of date. Open the file again.');
      this.restore(dir, name, file);
      this.store.setChangeRestored(messageId, file.path);
      this.handBack(dir, name, folder, messageId, file);
    } finally { this.files.close(dir); }
    return { ok: true };
  }

  // The file now is what an earlier answer left behind, but as a new file on disk. That answer's review learns to
  // know it again, so answers can be undone one after the other. Only the very same contents and permissions count.
  private handBack(dir: Dir, name: string, folder: string, messageId: string, f: StoredChange): void {
    if (f.before === null) return;
    try {
      const now = this.read(dir, name, this.limits.fileBytes);
      if (!now || now.text !== f.before) return;
      for (const c of this.store.earlierChanges(messageId, folder, f.path, f.before)) {
        if ((JSON.parse(c.state) as FileState).mode === now.state.mode) this.store.setChangeState(c.messageId, f.path, JSON.stringify(now.state));
      }
    } catch (err) { console.error(`an earlier review could not be updated after an undo: ${errCode(err)}`); }
  }

  // Never overwrites: the current file first moves aside and is checked once more there, and the earlier one goes in
  // only under a free name. Whatever goes wrong, the file moved aside goes back.
  private restore(dir: Dir, name: string, f: StoredChange): void {
    const id = randomUUID();
    const target = `${dir.path}/${name}`;
    const tmp = `${dir.path}/.aiws-${id}.tmp`;
    const aside = `${dir.path}/.aiws-${id}.old`;
    let moved = false;
    try {
      if (f.before !== null) {
        const fd = openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | (C.O_NOFOLLOW ?? 0), 0o600);
        try { writeFileSync(fd, f.before); fchmodSync(fd, f.mode ?? 0o644); fsyncSync(fd); } finally { closeSync(fd); }
      }
      if (f.status !== 'deleted') {
        try { renameSync(target, aside); } catch (err) { throw errCode(err) === 'ENOENT' ? stale('The file is gone.') : err; }
        moved = true;
        if (!this.unchanged(dir, `.aiws-${id}.old`, f, false)) throw stale('The file changed just now, so it is left as it is.');
      }
      if (f.before !== null) this.putNew(tmp, target);
      else { unlinkSync(aside); moved = false; }
    } catch (err) {
      if (moved) this.putBack(aside, target);
      throw err;
    } finally {
      try { unlinkSync(tmp); } catch { /* never made */ }
    }
    if (moved) { try { unlinkSync(aside); } catch (err) { console.error(`a file moved aside could not be removed: ${errCode(err)}`); } }
  }

  private putNew(from: string, to: string): void {
    try {
      try { linkSync(from, to); } catch (err) {
        if (errCode(err) !== 'EPERM' && errCode(err) !== 'ENOTSUP') throw err;
        copyFileSync(from, to, C.COPYFILE_EXCL); // a file system without hard links
      }
    } catch (err) { throw errCode(err) === 'EEXIST' ? stale('There is a file with this name again.') : err; }
  }

  private putBack(aside: string, target: string): void {
    try {
      if (lstatSync(target, { throwIfNoEntry: false })) throw new Error('taken');
      const st = lstatSync(aside);
      if (st.isFile()) { this.putNew(aside, target); unlinkSync(aside); } else renameSync(aside, target);
    } catch (err) { console.error(`a file moved aside stays under its temporary name (.aiws-….old): ${errCode(err)}`); }
  }
}
