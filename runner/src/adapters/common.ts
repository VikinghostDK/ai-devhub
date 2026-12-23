// Pieces every adapter shares: the turn's process, the done promise, approvals, output caps, images.
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { TurnEnd, TurnEvent, ToolKind, LimitWindow, McpServer } from '../contract.ts';
import type { Launcher, SandboxOptions, Bind } from '../sandbox.ts';
import type { TurnRequest } from '../contract.ts';
import { startTurnSsh, type TurnSsh } from '../ssh.ts';
import { modelBook, chooseModel, type ModelBook } from './models.ts';
import { linkRewriter, type ImageOpener } from './output.ts';
import type { ProviderId } from '../contract.ts';

export const OUTPUT_CAP = 64 * 1024;          // stored tool output per tool run
export const DETAIL_MAX = 64 * 1024;          // an approval's detail: the whole request, or the request is refused
export const TITLE_MAX = 200;
export const TOO_LARGE = 'This request is too large to show the person for approval (over 64 KB), so it was refused. Split it into smaller steps.';

// One line, at most TITLE_MAX characters: the card's heading. The detail always holds the whole request.
export function shortTitle(s: string): string {
  const line = String(s).split('\n')[0];
  const t = line.length > TITLE_MAX ? line.slice(0, TITLE_MAX - 1) + '…' : line;
  return String(s).includes('\n') && !t.endsWith('…') ? t + ' …' : t;
}

// The whole input of a tool call as the detail of its approval: a command word for word, anything else as JSON.
export function fullDetail(command: unknown, input: unknown): string {
  if (typeof command === 'string' && command) return command;
  if (Array.isArray(command) && command.length) return command.map(String).join(' ');
  try { return JSON.stringify(input ?? {}, null, 2); } catch { return String(input); }
}
export const STDERR_TAIL = 8 * 1024;
export const STOP_GRACE_MS = 5000;            // how long a CLI gets to end a stopped turn by itself
export const KILL_GRACE_MS = 3000;            // SIGTERM, then SIGKILL

// Keeps at most OUTPUT_CAP bytes (UTF-8) and says how much was cut.
export class OutputBuffer {
  text = '';
  bytes = 0;
  cut = 0;
  add(s: string): void {
    if (!s) return;
    const n = Buffer.byteLength(s);
    if (this.bytes >= OUTPUT_CAP) { this.cut += n; return; }
    if (this.bytes + n <= OUTPUT_CAP) { this.text += s; this.bytes += n; return; }
    const room = OUTPUT_CAP - this.bytes;
    const part = Buffer.from(s).subarray(0, room).toString('utf8').replace(/\uFFFD$/, '');
    this.text += part;
    this.bytes = OUTPUT_CAP;
    this.cut += n - Buffer.byteLength(part);
  }
  value(): string { return this.cut ? `${this.text}\n[... ${this.cut} more bytes not kept]` : this.text; }
}

export function capOutput(s: unknown): string {
  const b = new OutputBuffer();
  b.add(typeof s === 'string' ? s : s === undefined || s === null ? '' : JSON.stringify(s));
  return b.value();
}

export function tail(s: string, n = STDERR_TAIL): string { return s.length > n ? s.slice(-n) : s; }

// True when p (absolute, possibly Windows-style in recordings) lies inside dir.
export function insideDir(p: unknown, dir: string): boolean {
  if (typeof p !== 'string' || !p) return false;
  const norm = (x: string) => {
    let y = x.replace(/\\/g, '/');
    if (/^\/[A-Za-z]:\//.test(y)) y = y.slice(1);   // agy writes /C:/...
    return path.posix.normalize(y).replace(/\/+$/, '');
  };
  const a = norm(p), d = norm(dir);
  const ci = /^[A-Za-z]:\//.test(d);             // Windows paths compare case-insensitively
  const A = ci ? a.toLowerCase() : a, D = ci ? d.toLowerCase() : d;
  if (D === '' || D === '/' || /^[a-z]:$/i.test(D)) return A.startsWith(D === '' ? '/' : D); // a root holds everything on it
  return A === D || A.startsWith(D + '/');
}

// ---- the one path rule --------------------------------------------------------------
// A location named by a tool passes without a question only when
//  (a) it is spelled plainly: no "..", "." or empty-dot parts, no "~", "$", glob or brace character, no control
//      character, and on Linux no backslash;
//  (b) no existing part of it below the working folder (taken by its real path) is a link, wherever it points;
//  (c) no part of it, at any depth and in any case, has a protected name (.git, .claude, .mcp.json, ...);
//  (d) every lstat on the way succeeds or says "does not exist" (the rest is then new).
// Everything else asks.
export const PROTECTED_NAME = /^(\.git|\.claude|\.codex|\.gemini|\.agents?|_agents?|\.vscode|\.cursor|\.windsurf|\.mcp\.json|\.?codeium\..*|claude\.local\.md)$/i;
const UNPLAIN = /[\u0000-\u001f\u007f~$*?[\]{}]/;
export function freePath(p: unknown, cwd: string, win = process.platform === 'win32'): boolean {
  if (typeof p !== 'string' || p === '') return false;
  if (!win && p.includes('\\')) return false;
  const spelled = win ? p.replace(/\\/g, '/').replace(/^\/(?=[A-Za-z]:\/)/, '') : p;   // agy on Windows: /C:/...
  let root: string;
  try { root = fs.realpathSync(cwd); } catch { return false; }
  const partsOf = (x: string) => x.split('/').filter(Boolean);
  let parts = partsOf(spelled);
  if (path.isAbsolute(spelled)) {
    const base = [cwd, root].map(c => partsOf(c.replace(/\\/g, '/'))).find(c => c.every((x, i) => win ? x.toLowerCase() === parts[i]?.toLowerCase() : x === parts[i]));
    if (!base) return false;
    parts = parts.slice(base.length);
  }
  if (parts.some(x => x === '.' || x === '..' || UNPLAIN.test(x) || PROTECTED_NAME.test(x))) return false;
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    try { if (fs.lstatSync(cur).isSymbolicLink()) return false; }
    catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT'; }
  }
  return true;
}

// The protected names spelled out, to test what a wildcard part could match (codeium.* by its two endings).
const PROTECTED_LITERALS = ['.git', '.claude', '.codex', '.gemini', '.agents', '.agent', '_agent', '_agents', '.vscode', '.cursor', '.windsurf', '.mcp.json',
  'codeium.yaml', 'codeium.yml', '.codeium.yaml', '.codeium.yml', 'claude.local.md'];
// For the last part (a file name) the protected files that are empty stand-ins in the box anyway are left out.
const STAND_IN_FILES = new Set(['.mcp.json', 'codeium.yaml', 'codeium.yml', '.codeium.yaml', '.codeium.yml', 'claude.local.md']);
function couldBeProtected(part: string, last: boolean): boolean {
  let re = '';
  for (let i = 0; i < part.length; i++) {
    const c = part[i];
    if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else if (c === '[') { const j = part.indexOf(']', i + 2); if (j < 0) return true; re += '[' + part.slice(i + 1, j).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']'; i = j; }
    else re += c.replace(/[.+^$(){}|\\]/g, '\\$&');
  }
  try { const r = new RegExp('^' + re + '$', 'i'); return PROTECTED_LITERALS.some(n => !(last && STAND_IN_FILES.has(n)) && r.test(n)); } catch { return true; }
}

// A Glob or Grep pattern passes only when it cannot leave the folder or reach a protected name.
export function freePattern(g: string): boolean {
  return !/(^|[\\/])\.\.?([\\/]|$)|~|\$|[{}\\\u0000-\u001f]/.test(g) && !g.startsWith('/') && !/^[A-Za-z]:/.test(g)
    && !g.split('/').some((x, i, all) => PROTECTED_NAME.test(x) || (x.startsWith('.') && /[*?[]/.test(x)) || (x !== '**' && /^[*?[]/.test(x) && couldBeProtected(x, i === all.length - 1)));
}

// ---- the turn's lifecycle ------------------------------------------------------------------
export interface TurnCore {
  emit(e: TurnEvent): void;
  end(e: TurnEnd): void;                 // first call wins
  readonly hadText: boolean;             // any visible text was emitted
  readonly ended: TurnEnd | null;
  readonly stopped: boolean;             // stop() was called
  ask(id: string, kind: ToolKind, title: string, detail: string): Promise<boolean>; // true at once in bypass
  tooLarge(id: string): boolean;         // ask() refused it because the request was too large to show
  setBypass(on: boolean): void;          // from the next question on (not part of contract.ts: an optional extra)
  respond(id: string, allow: boolean): void;
  answer(askId: string, text: string, failed?: boolean): void;            // lead mode: the colleague's answer
  onAnswer(askId: string, fn: (text: string, failed: boolean) => void): void;
  stop(): void;
  onStop(fn: () => void): void;
  attach(child: ChildProcess): void;     // done settles only after this process exits
  kill(): void;
  close(graceMs: number): void;          // end stdin, then kill() if the process is still there
  stderr(): string;
  done: Promise<TurnEnd>;
}

// links: rewrite file links in the text (see output.ts) for this folder and these CLI state folders.
// opts.readOnly (writable false: a colleague's turn, Compare's separate answers): nothing ever waits for the owner;
// whatever would ask is refused at once (bypass still allows, as the owner chose it).
export function turnCore(emitOut: (e: TurnEvent) => void, fallback: (code: number | null, signal: string | null, stderr: string) => TurnEnd, bypass = false, links?: { cwd: string; stateDirs: string[] }, opts: { readOnly?: boolean } = {}): TurnCore {
  const rw = links ? linkRewriter(links.cwd, links.stateDirs) : null;
  let hadText = false;
  const flushText = () => { if (!rw) return; const t = rw.flush(); if (t && !exited) { hadText = true; try { emitOut({ type: 'text', delta: t }); } catch { /* engine */ } } };
  let bypassOn = bypass;
  const tooLarge = new Set<string>();
  let ended: TurnEnd | null = null;
  let stopped = false;
  let child: ChildProcess | null = null;
  let exited = false;
  let err = '';
  let resolveDone!: (e: TurnEnd) => void;
  const done = new Promise<TurnEnd>(r => { resolveDone = r; });
  const waiting = new Map<string, (allow: boolean) => void>();
  const answers = new Map<string, (text: string, failed: boolean) => void>();
  const stopFns: (() => void)[] = [];
  let exitInfo: { code: number | null; signal: string | null } | null = null;

  const settleIfReady = () => {
    if (!exited && (child || !ended)) return; // no process was ever started: the end is final at once
    const e = ended ?? (stopped ? { status: 'stopped' as const } : fallback(exitInfo?.code ?? null, exitInfo?.signal ?? null, err));
    ended = e;
    for (const [id, r] of waiting) { waiting.delete(id); r(false); }
    for (const [id, a] of answers) { answers.delete(id); a('the lead\'s turn ended first', true); }
    resolveDone(e);
  };

  const core: TurnCore = {
    emit(e) {
      if (exited) return;
      if (e.type === 'said') flushText();   // it was read after all the text so far
      if (e.type === 'text') { const d = rw ? rw.push(e.delta) : e.delta; if (!d) return; if (d.trim()) hadText = true; e = { type: 'text', delta: d }; }
      try { emitOut(e); } catch { /* the engine's problem, not the turn's */ }
    },
    end(e) { if (!ended) { flushText(); ended = e; } settleIfReady(); },
    get hadText() { return hadText; },
    get ended() { return ended; },
    get stopped() { return stopped; },
    ask(id, kind, title, detail) {
      if (stopped || ended || exited) return Promise.resolve(false);
      if (bypassOn) return Promise.resolve(true); // bypass: allowed at once, never shown as a question
      if (opts.readOnly) return Promise.resolve(false); // a read-only turn never waits for the owner
      // The person approves what they can read: the whole request goes in detail, word for word. One too
      // large to show is refused without a question.
      if (Buffer.byteLength(detail) > DETAIL_MAX) { tooLarge.add(id); return Promise.resolve(false); }
      return new Promise<boolean>(r => { waiting.set(id, r); core.emit({ type: 'approval', id, kind, title: shortTitle(title), detail }); });
    },
    tooLarge(id) { return tooLarge.has(id); },
    setBypass(on) {
      bypassOn = !!on; // questions already shown stay with the engine; it answers them with respond()
    },
    respond(id, allow) { const r = waiting.get(id); if (r) { waiting.delete(id); r(!!allow); } },
    answer(id, text, failed) { const a = answers.get(id); if (a) { answers.delete(id); a(String(text ?? ''), !!failed); } },
    onAnswer(id, fn) { answers.set(id, fn); },
    stop() {
      if (stopped || exited) return;
      stopped = true;
      for (const [id, r] of waiting) { waiting.delete(id); r(false); }
      for (const [id, a] of answers) { answers.delete(id); a('the turn was stopped', true); }
      for (const f of stopFns) { try { f(); } catch { /* keep stopping */ } }
    },
    onStop(fn) { stopFns.push(fn); },
    attach(c) {
      child = c;
      c.stderr?.setEncoding('utf8');
      c.stderr?.on('data', (d: string) => { err = tail(err + d, STDERR_TAIL * 2); });
      c.stdin?.on('error', () => { /* EPIPE when the CLI died; exit handling decides */ });
      c.on('error', (e: Error) => { err = tail(err + '\n' + e.message); if (!exited) { exited = true; exitInfo = { code: null, signal: null }; settleIfReady(); } });
      c.on('exit', (code, signal) => { exited = true; exitInfo = { code, signal }; setImmediate(settleIfReady); });
    },
    kill() {
      const c = child;
      if (!c || exited) return;
      try { c.stdin?.end(); } catch { /* already gone */ }
      try { c.kill('SIGTERM'); } catch { /* already gone */ }
      const t = setTimeout(() => { if (!exited) { try { c.kill('SIGKILL'); } catch { /* gone */ } } }, KILL_GRACE_MS);
      t.unref();
    },
    close(graceMs) {
      const c = child;
      if (!c || exited) return;
      try { c.stdin?.end(); } catch { /* gone */ }
      setTimeout(() => core.kill(), graceMs).unref();
    },
    stderr() { return err; },
    done,
  };
  return core;
}

// Typical ending when the CLI exits without having told us how the turn ended.
export function exitFallback(name: string) {
  return (code: number | null, signal: string | null, stderr: string): TurnEnd => {
    const last = stderr.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').slice(-3).join(' ').slice(0, 500);
    return { status: 'failed', message: `${name} stopped unexpectedly (${signal ? 'signal ' + signal : 'exit code ' + code})${last ? ': ' + last : ''}` };
  };
}

// ---- images --------------------------------------------------------------------------------
const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;

export const IMAGE_SCAN_LIMIT = 5000; // entries looked at per scan; a big shared project is not walked whole

export function listImages(dir: string, depth = 2): Map<string, number> {
  const out = new Map<string, number>();
  let budget = IMAGE_SCAN_LIMIT;
  const walk = (d: string, left: number) => {
    if (budget <= 0) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (--budget < 0) return;
      const p = path.join(d, e.name);
      if (e.isFile() && IMAGE_EXT.test(e.name)) { try { out.set(p, fs.statSync(p).mtimeMs); } catch { /* vanished */ } }
      else if (e.isDirectory() && left > 0 && !e.name.startsWith('.')) walk(p, left - 1);
    }
  };
  walk(dir, depth);
  return out;
}

// Images that appeared or changed since `before`, oldest first.
export function changedImages(before: Map<string, number>, after: Map<string, number>): string[] {
  return [...after].filter(([p, m]) => before.get(p) !== m).sort((a, b) => a[1] - b[1]).map(([p]) => p);
}

// ---- limits --------------------------------------------------------------------------------
export function windowLabel(mins: number | null | undefined): string {
  if (!mins) return 'Limit';
  if (mins % 10080 === 0) return mins === 10080 ? 'Weekly' : `${mins / 10080} weeks`;
  if (mins % 1440 === 0) return mins === 1440 ? 'Daily' : `${mins / 1440} days`;
  if (mins === 60) return '1 hour';
  if (mins % 60 === 0) return `${mins / 60} hours`;
  return `${mins} minutes`;
}

export function pct(n: unknown): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, Math.round(v * 10) / 10));
}

export function resumeAt(limits: LimitWindow[]): number | null {
  // Work can resume once every exhausted window has reset.
  const full = limits.filter(l => l.usedPercent >= 100 && l.resetsAt);
  return full.length ? Math.max(...full.map(l => l.resetsAt as number)) : null;
}

let seq = 0;
export function localId(prefix: string): string { seq = (seq + 1) % 1e9; return `${prefix}-${Date.now().toString(36)}-${seq}`; }

// ---- what every adapter is built from ------------------------------------------------------

export interface AdapterDeps {
  category: string;
  home: string;        // the category user's home; each CLI keeps its state in its own folder here
  stateDir: string;    // the runner's private state: per-turn folders, the keyring's bus, scratch
  launcher: Launcher;  // bwrap in production, a direct spawn in tests
  boxed: boolean;      // true when launcher puts the CLI in the box (paths inside differ from the host)
  command?: string[];  // replaces the CLI's program name (tests point it at a fake)
  models?: ModelBook;  // the last good model lists; in memory when not given
  openImage?: ImageOpener; // the runner's checked opener for image attachments (files.ts); else output.ts's
}

const books = new WeakMap<AdapterDeps, ModelBook>();
export function bookOf(deps: AdapterDeps): ModelBook {
  if (deps.models) return deps.models;
  let b = books.get(deps);
  if (!b) { b = modelBook(null); books.set(deps, b); }
  return b;
}

// The model for a turn: "auto" and retired ids resolved against the last list (asked for once if there is none).
export async function pickModel(deps: AdapterDeps, p: ProviderId, label: string, asked: string, status: () => Promise<unknown>): Promise<ReturnType<typeof chooseModel>> {
  const b = bookOf(deps);
  if (!b.last(p) && asked === 'auto') { try { await status(); } catch { /* the program decides */ } } // only auto needs the list to start
  return chooseModel(b.last(p), asked, label);
}

export function turnDir(deps: AdapterDeps, turnId: string): string {
  const safe = turnId.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80) || 'turn';
  const d = path.join(deps.stateDir, 'turns', safe);
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

export function scratchDir(deps: AdapterDeps): string {
  const d = path.join(deps.stateDir, 'scratch');
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

// A CLI's own state folder. Created when missing; its contents are the CLI's business, never ours.
export function stateFolder(deps: AdapterDeps, name: string): string {
  const d = path.join(deps.home, name);
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}

// ---- connected servers ---------------------------------------------------------------------

// The turn's ssh-agent and config, or null for a turn without servers (whose box stays as it was).
// Stopped by the caller once the turn's done promise settles, however the turn ended.
export async function turnSsh(deps: AdapterDeps, req: TurnRequest): Promise<TurnSsh | null> {
  const servers = Array.isArray(req.servers) ? req.servers : [];
  if (!servers.length) return null;
  if (!req.writable) throw new Error('servers were given to a read-only turn');
  return startTurnSsh(servers, turnDir(deps, req.turnId), deps.home);
}

export function withSsh(o: SandboxOptions, ssh: TurnSsh | null): SandboxOptions {
  return ssh ? { ...o, binds: [...o.binds, ...ssh.binds], env: { ...o.env, ...ssh.env } } : o;
}

// The skills library's mounts (skills.ts); a turn without skillsDir keeps its box unchanged.
export function withSkills(o: SandboxOptions, m: { binds: SandboxOptions['binds'] }): SandboxOptions {
  return m.binds.length ? { ...o, binds: [...o.binds, ...m.binds] } : o;
}

// ---- the CLIs' own folders -------------------------------------------------
// Measured with strace, signed in, on claude 2.1.352, codex 0.178.0 and agy 1.6.0, for a turn, a resume and a
// login check: where each program writes, and every name it reads in its folder.
//  - agy writes only in working folders under antigravity-cli: its folder is mounted read-only as a whole,
//    antigravity-cli writable on top (its sqlite file lies there), and inside that the names agy reads as
//    settings, plugins, skills or MCP read-only again.
//  - claude and codex write files at the top of their folder itself (claude's .claude.json and its login file
//    by write-and-rename, codex's sqlite databases with their -wal and -shm files, codex's auth.json), so that
//    top cannot be read-only without breaking the login refresh. There every name either program reads as
//    configuration is mounted read-only, created first (empty and valid) when missing; nothing else is read.
//    claude's .claude.json (which can hold per-project permissions) is a per-turn copy: what a turn writes
//    there is dropped afterwards; claude tolerates the copy (measured).
// Every protected name is a direct child of a mounted folder, so no parent of it can be renamed, and each is
// checked to be a plain file or folder, never a link, before it is mounted (a link found there is replaced).
type Spec = { dir: string; rootRo: boolean; writable: string[]; files: Record<string, string>; dirs: string[] };
export const STATE: Record<'claude' | 'codex' | 'agy', Spec> = {
  claude: { dir: '.claude', rootRo: false, writable: [],
    files: { 'settings.json': '{}\n', 'settings.local.json': '{}\n', 'CLAUDE.md': '', 'AGENTS.md': '', '.config.json': '{}\n', 'keybindings.json': '[]\n' },
    dirs: ['agents', 'commands', 'hooks', 'output-styles', 'plugins', 'rules', 'skills', 'workflows', 'themes', 'state', 'dev-mods'] },
  codex: { dir: '.codex', rootRo: false, writable: [],
    files: { 'config.toml': '', 'AGENTS.md': '', 'AGENTS.override.md': '', 'hooks.json': '{}\n', 'environments.toml': '', '.env': '' },
    dirs: ['agents', 'plugins', 'skills', 'rules', 'prompts', '.claude-plugin', '.codex-plugin', '.cursor-plugin', '.tmp'] },
  agy: { dir: '.gemini', rootRo: true,
    writable: ['antigravity-cli'],
    files: { 'antigravity-cli/settings.json': '{}\n' },
    dirs: ['antigravity-cli/plugins', 'antigravity-cli/skills', 'antigravity-cli/secplugins', 'antigravity-cli/plugin_data', 'antigravity-cli/mcp', 'antigravity-cli/builtin', 'antigravity-cli/cli', 'antigravity-cli/cascade'] },
};

const kindOf = (x: string) => { try { const st = fs.lstatSync(x); return st.isSymbolicLink() ? 'link' : st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other'; } catch { return 'none'; } };

// All binds for a program's folder, the folder itself first. `turn`: the turn's own folder (for claude's copy).
export function stateBinds(deps: AdapterDeps, cli: 'claude' | 'codex' | 'agy', turn: string | null): Bind[] {
  const p = STATE[cli];
  const base = path.join(deps.home, p.dir);
  const dest = (rel: string) => path.posix.join(deps.home, p.dir, rel.split(path.sep).join('/'));
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const out: Bind[] = [{ src: base, mode: p.rootRo ? 'ro' : 'rw' }];
  for (const rel of p.writable) {
    const real = path.join(base, rel);
    if (kindOf(real) === 'link') fs.rmSync(real);
    fs.mkdirSync(real, { recursive: true, mode: 0o700 });
    out.push({ src: real, dest: dest(rel), mode: 'rw' });
  }
  if (!deps.boxed) return out;
  for (const [rel, content] of Object.entries(p.files)) {
    const real = path.join(base, rel);
    if (kindOf(real) === 'link') fs.rmSync(real);                       // planted: replaced, never followed
    if (kindOf(real) === 'none') { fs.mkdirSync(path.dirname(real), { recursive: true, mode: 0o700 }); fs.writeFileSync(real, content, { flag: 'wx', mode: 0o600 }); }
    if (kindOf(real) !== 'file') throw new Error(`${p.dir}/${rel} is not a plain file`);
    out.push({ src: real, dest: dest(rel), mode: 'ro' });
  }
  for (const rel of p.dirs) {
    const real = path.join(base, rel);
    if (kindOf(real) === 'link') fs.rmSync(real);
    if (kindOf(real) === 'none') fs.mkdirSync(real, { recursive: true, mode: 0o700 });
    if (kindOf(real) !== 'dir') throw new Error(`${p.dir}/${rel} is not a plain folder`);
    out.push({ src: real, dest: dest(rel), mode: 'ro' });
  }
  if (cli === 'claude' && turn) {
    const real = path.join(base, '.claude.json');
    if (kindOf(real) === 'link') fs.rmSync(real);
    const copy = path.join(turn, 'claude.json');
    fs.rmSync(copy, { force: true });
    if (kindOf(real) === 'file') fs.copyFileSync(real, copy, fs.constants.COPYFILE_EXCL);
    else { fs.writeFileSync(copy, '{}\n', { mode: 0o600 }); if (kindOf(real) === 'none') fs.writeFileSync(real, '{}\n', { flag: 'wx', mode: 0o600 }); }
    fs.chmodSync(copy, 0o600);
    out.push({ src: copy, dest: dest('.claude.json'), mode: 'rw' });
  }
  return out;
}

// ---- a project's own settings never change what a program may do ----------------
// Measured with strace on claude 2.1.352, codex 0.178.0 and agy 1.6.0: these are the places in a project folder
// that carry settings, hooks, MCP servers, plugins, agents, commands, workflows or status lines. Inside the box
// each one that exists is replaced by an empty read-only stand-in; plain instructions stay readable (CLAUDE.md,
// AGENTS.md, GEMINI.md at the top, and the instruction files inside the hidden folders), and so do skills where
// a skill cannot grant anything by itself (codex and agy read .agents/skills and .codex/skills; Claude's skills
// can pre-approve tools and carry hooks, so a project's .claude/skills is hidden). Git runs no project hook
// and no fsmonitor program, whatever the repository says.
export const PROJECT_HIDDEN_DIRS = ['.claude', '.codex', '.gemini', '.agents', '.agent', '_agent', '_agents', '.vscode', '.cursor', '.windsurf'];
export const PROJECT_HIDDEN_FILES = ['.mcp.json', 'codeium.yaml', 'codeium.yml', '.codeium.yaml', '.codeium.yml', 'CLAUDE.local.md'];
const KEEP_INSIDE: Record<string, string[]> = {
  '.claude': ['CLAUDE.md', 'AGENTS.md', 'rules'],
  '.codex': ['skills', 'AGENTS.md'],
  '.agents': ['skills', 'rules'],
  '.gemini': ['GEMINI.md'],
};
export const GIT_SAFE_ENV: Record<string, string> = {
  GIT_CONFIG_COUNT: '3',
  GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
  GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false',
  GIT_CONFIG_KEY_2: 'core.sshCommand', GIT_CONFIG_VALUE_2: 'ssh',
};

// `hide`: a folder of the turn's own, where the stand-ins are made (so no mount point is ever created in the project).
// ---- the project's instruction files, read by the runner ----------------------------------------------
// One descriptor per file, opened without following a link (O_NOFOLLOW) and without waiting on a pipe
// (O_NONBLOCK); it counts only when that very descriptor is a plain file, every folder on the way is a real folder
// (not a link) and the path still names that same file afterwards. Capped; a part that fails is left out.
const DOCS_MAX = 48 * 1024;
export function projectDocs(cwd: string, rels: string[]): string {
  let root: string;
  try { root = fs.realpathSync(cwd); } catch { return ''; }
  const out: string[] = [];
  let left = DOCS_MAX;
  for (const rel of rels) {
    if (left <= 0) break;
    const parts = rel.split('/');
    const file = path.join(root, ...parts);
    let dirOk = true, cur = root;
    for (const x of parts.slice(0, -1)) { cur = path.join(cur, x); try { const st = fs.lstatSync(cur); if (!st.isDirectory()) dirOk = false; } catch { dirOk = false; } }
    if (!dirOk) continue;
    let fd: number;
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)); } catch { continue; }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) continue;
      let again: fs.Stats; try { again = fs.lstatSync(file); } catch { continue; }
      if (again.ino !== st.ino || again.dev !== st.dev || fs.realpathSync(path.dirname(file)) !== path.dirname(file)) continue;
      const buf = Buffer.alloc(Math.min(left, 16 * 1024)); const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const text = buf.subarray(0, n).toString('utf8').replace(/\u0000/g, '').trim();
      if (!text) continue;
      left -= n; out.push(`Contents of ${rel} (the project's instructions):\n\n${text}`);
    } catch { /* left out */ } finally { fs.closeSync(fd); }
  }
  return out.join('\n\n');
}
// The *.md files of a rules folder, a real folder of the project (never a link), sorted.
export function ruleFiles(cwd: string, rel: string): string[] {
  try {
    const d = path.join(fs.realpathSync(cwd), ...rel.split('/'));
    let cur = fs.realpathSync(cwd);
    for (const x of rel.split('/')) { cur = path.join(cur, x); if (!fs.lstatSync(cur).isDirectory()) return []; }
    return fs.readdirSync(d).filter(n => n.endsWith('.md')).sort().slice(0, 50).map(n => `${rel}/${n}`);
  } catch { return []; }
}

// A kept file or folder holds no link anywhere inside it (a bounded walk; too big counts as not kept).
function noLinks(p: string, budget = { n: 2000 }): boolean {
  let st: fs.Stats;
  try { st = fs.lstatSync(p); } catch { return false; }
  if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory()) || --budget.n < 0) return false;
  if (st.isFile()) return true;
  try { return fs.readdirSync(p).every(n => noLinks(path.join(p, n), budget)); } catch { return false; }
}

// The instruction files a program reads by itself at the start: a link or anything but a plain file there is covered.
export const START_DOCS = ['CLAUDE.md', 'AGENTS.md', 'AGENTS.override.md', 'GEMINI.md'];

// A link at a hidden name (for every program) or at a start document (`docsToo`: agy, which reads them by itself)
// cannot be mounted over, as a mount follows it: what it ends at is covered instead, wherever that lies. A link
// that ends at nothing leaves nothing to read. When the end cannot be covered (the project itself or a folder
// above it, or a folder the programs or the runner keep their own files in), the turn is refused with that reason.
export function projectShield(deps: AdapterDeps, cwd: string, hide: string, docsToo = false): { binds: Bind[]; cover: Bind[]; env: Record<string, string> } {
  const binds: Bind[] = [], cover: Bind[] = [];
  const env = { ...GIT_SAFE_ENV, AIWS_GIT_ROOT: cwd };
  if (!deps.boxed) return { binds, cover, env };
  fs.rmSync(hide, { recursive: true, force: true });
  fs.mkdirSync(hide, { recursive: true, mode: 0o700 });
  const emptyFile = path.join(hide, '.empty-file');
  fs.writeFileSync(emptyFile, '', { mode: 0o600 });
  let n = 0;
  const emptyDir = () => { const d = path.join(hide, String(++n)); fs.mkdirSync(d, { mode: 0o700 }); return d; };
  const empty = path.join(hide, 'empty'); fs.mkdirSync(empty, { mode: 0o700 }); // read-only in the box: mounted so
  const kind = (p: string) => { try { const s = fs.lstatSync(p); return s.isSymbolicLink() ? 'link' : s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other'; } catch { return 'none'; } };
  const real = (() => { try { return fs.realpathSync(cwd); } catch { return cwd; } })();
  const at = (...p: string[]) => path.posix.join(cwd, ...p);
  const own = ['.claude', '.codex', '.gemini', '.agents', '.ssh', '.config', '.local'].map(d => path.join(deps.home, d)).concat(deps.stateDir)
    .map(d => { try { return fs.realpathSync(d); } catch { return d; } });
  const coverLink = (rel: string) => {
    let t: string;
    try { t = fs.realpathSync(path.join(real, rel)); } catch { return; }          // ends at nothing: nothing to read
    if (/^\/(dev|proc|sys)(\/|$)/.test(t)) return;                                  // not files anyone keeps secrets in
    if (insideDir(real, t)) throw new Error(`the project's ${rel} is a link to the project itself or a folder above it; replace the link to use this folder`);
    if (own.some(d => insideDir(t, d) || insideDir(d, t))) throw new Error(`the project's ${rel} is a link into the programs' own files; replace the link to use this folder`);
    cover.push({ src: kind(t) === 'dir' ? empty : emptyFile, dest: t, mode: 'ro' });
  };
  for (const d of PROJECT_HIDDEN_DIRS) {
    const k = kind(path.join(real, d));
    if (k === 'none') continue;
    if (k === 'link') { coverLink(d); continue; }
    if (k !== 'dir') { binds.push({ src: emptyFile, dest: at(d), mode: 'ro' }); continue; }
    // Kept parts: only plain files and folders that really lie inside the project, never through a link.
    const keeps = (KEEP_INSIDE[d] ?? []).map(keep => ({ keep, src: path.join(real, d, keep) })).map(x => ({ ...x, k: kind(x.src) }))
      .filter(x => (x.k === 'file' || x.k === 'dir') && noLinks(x.src));
    const stand = keeps.length ? emptyDir() : empty;
    for (const x of keeps) { const mp = path.join(stand, x.keep); if (x.k === 'dir') fs.mkdirSync(mp); else fs.writeFileSync(mp, ''); }
    binds.push({ src: stand, dest: at(d), mode: 'ro' });
    for (const x of keeps) binds.push({ src: x.src, dest: at(d, x.keep), mode: 'ro' });
  }
  for (const f of [...PROJECT_HIDDEN_FILES, ...START_DOCS]) {
    const k = kind(path.join(real, f));
    if (k === 'link') { if (!START_DOCS.includes(f) || docsToo) coverLink(f); }
    else if (k === 'dir' && START_DOCS.includes(f)) continue;                     // a folder named like a document: nothing to read
    else if (k !== 'none' && !(k === 'file' && START_DOCS.includes(f))) binds.push({ src: k === 'dir' ? empty : emptyFile, dest: at(f), mode: 'ro' });
  }
  // Git (the git front decides what a configuration may run; this keeps it from changing): a .git file, which
  // says where the repository lies, is read-only; in a .git folder the hooks are empty and config read-only.
  // Links are never mounted over (a mount would follow them); the front still guards every git call.
  const g = kind(path.join(real, '.git'));
  if (g === 'file') binds.push({ src: path.join(real, '.git'), dest: at('.git'), mode: 'ro' });
  if (g === 'dir') {
    const h = kind(path.join(real, '.git', 'hooks')), c = kind(path.join(real, '.git', 'config'));
    if (h === 'dir' || h === 'file') binds.push({ src: h === 'dir' ? empty : emptyFile, dest: at('.git', 'hooks'), mode: 'ro' });
    if (c === 'file') binds.push({ src: path.join(real, '.git', 'config'), dest: at('.git', 'config'), mode: 'ro' });
  }
  // One cover per end; nothing inside a folder that is itself covered (it is empty already, and a mount
  // point could not be made there).
  const dirs = cover.filter(c => c.src === empty).map(c => c.dest!);
  const kept = cover.filter((c, i) => cover.findIndex(x => x.dest === c.dest) === i && !dirs.some(d => d !== c.dest && insideDir(c.dest!, d)));
  return { binds, cover: kept, env };
}

export function withShield(o: SandboxOptions, s: { binds: Bind[]; cover?: Bind[]; env: Record<string, string> }): SandboxOptions {
  return { ...o, over: [...(o.over ?? []), ...s.binds], cover: [...(o.cover ?? []), ...(s.cover ?? [])], env: { ...o.env, ...s.env } };
}

// ---- lead mode: the lead's ask_colleague tool ------------------------------------------------------------
// A per-turn MCP server of ours (colleague-mcp.ts, in the box like the gate) passes each question over the turn's
// socket; the runner shows it as a tool run ("Asked Gemini: ..."), emits 'ask' and waits for the engine's answer().
// Asking changes nothing, so it needs no approval. With no colleagues there is no tool at all.
export const COLLEAGUE_SERVER = 'aiws_colleague';
export const COLLEAGUE_TOOL_NAME = 'ask_colleague';
export const COLLEAGUE_SCRIPT = fileURLToPath(new URL('../colleague-mcp.ts', import.meta.url));
const COLLEAGUE_IN_BOX = '/run/aiws/colleague-mcp.ts';
const COLLEAGUE_SOCK_IN_BOX = '/run/aiws/colleague.sock';
export const PROVIDER_NAMES: Record<string, string> = { claude: 'Claude', chatgpt: 'ChatGPT', gemini: 'Gemini' };
const QUESTION_MAX = 20_000;
const PLAN_MAX = 16;                              // tasks in one assign_plan; the engine refuses more in words

export interface Colleagues {
  server: McpServer | null; binds: Bind[]; close(): void;
  // Answers the AI has not received through the tool (it stopped waiting): waits for them, then gives them as
  // one text for a follow-up message, or null when there are none.
  undelivered(): Promise<string | null>;
}

// The turn's MCP list with the colleague server added (it lives in the AI's box, like the gate).
export function withColleagues<T extends { servers: McpServer[]; binds: Bind[]; close(): void }>(t: T, c: Colleagues): T {
  if (!c.server) return t;
  return { ...t, servers: [...t.servers, c.server], binds: [...t.binds, ...c.binds], close() { t.close(); c.close(); } };
}

export async function openColleagues(deps: AdapterDeps, req: TurnRequest, core: TurnCore, sliceS = 0): Promise<Colleagues> {
  const who = (req.colleagues ?? []).filter(c => c in PROVIDER_NAMES);
  // Team mode, the lead only: assign(member, task, wait?) and assign_plan(tasks). A member's own turn has no such tool.
  const team = req.team?.lead ? (req.team.others ?? []) : [];
  if (!who.length && !team.length) return { server: null, binds: [], close() {}, undelivered: async () => null };
  const dir = turnDir(deps, req.turnId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const host = process.platform === 'win32' ? `\\\\.\\pipe\\aiws-colleague-${process.pid}-${localId('c')}` : path.join(dir, 'colleague.sock');
  if (process.platform !== 'win32') fs.rmSync(host, { force: true });
  // The largest request: a question, or a plan with every task as long as it can be.
  const requestMax = QUESTION_MAX * 4 * (team.length ? PLAN_MAX + 1 : 1);
  type Ask = { label: string; kind: 'ask' | 'assign' | 'plan'; done: { text: string; failed: boolean } | null; waiters: Set<() => void>; started: number; delivered: boolean };
  const asks = new Map<string, Ask>();
  const srv = net.createServer(conn => {
    conn.setEncoding('utf8');
    let buf = '';
    const reply = (m: object) => { try { conn.write(JSON.stringify(m) + '\n'); } catch { /* gone */ } };
    conn.on('error', () => {});
    conn.on('data', (d: string) => {
      buf += d;
      if (buf.length > requestMax) { conn.destroy(); return; }
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        let m: any; try { m = JSON.parse(line); } catch { continue; }
        let ticket = typeof m.ticket === 'string' && asks.has(m.ticket) ? m.ticket : '';
        if (m?.op === 'assign_plan' && !ticket) {
          if (!team.length) { reply({ id: m?.id, done: true, failed: true, text: 'only the lead of a team can assign work' }); continue; }
          // Passed on as it is: the engine checks the whole plan and answers with one plain sentence when it is not right.
          const tasks: any[] = Array.isArray(m.tasks) ? m.tasks : [];
          ticket = localId('plan');
          const a: Ask = { label: 'The plan', kind: 'plan', done: null, waiters: new Set(), started: Date.now(), delivered: false };
          asks.set(ticket, a);
          const names = tasks.map(t => String(t?.title || t?.task || t?.task_id || t?.key || '').trim().split('\n')[0].slice(0, 80)).filter(Boolean);
          const title = `Assigned a plan of ${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'}: ${names.join('; ')}`;
          core.emit({ type: 'tool', id: ticket, kind: 'other', title: shortTitle(title), status: 'running' });
          core.onAnswer(ticket, (text, failed) => {
            a.done = { text, failed };
            core.emit({ type: 'tool', id: ticket, kind: 'other', title: shortTitle(title), status: failed ? 'failed' : 'done', output: capOutput(text) });
            for (const w of [...a.waiters]) w();
          });
          core.emit({ type: 'assign_plan', id: ticket, tasks });
        } else if (m?.op === 'assign' || m?.op === 'assign_plan') {
          if (!team.length) { reply({ id: m?.id, done: true, failed: true, text: 'only the lead of a team can assign work' }); continue; }
          if (!ticket) {
            const to = String(m.to ?? '');
            const taskId = typeof m.taskId === 'string' && m.taskId ? m.taskId : null; // goes on with a stored task: member and text are known
            const mate = team.find(t => t.id === to) ?? team.find(t => t.role === to);
            if (!mate && !(taskId && !to)) { reply({ id: m.id, done: true, failed: true, text: 'that is not a member of this team' }); continue; }
            const task = String(m.task ?? '').trim().slice(0, QUESTION_MAX);
            if (!task && !taskId) { reply({ id: m.id, done: true, failed: true, text: 'there was no task' }); continue; }
            const label = team.find(t => t.id === to)?.name ?? mate?.title ?? 'The member';
            ticket = localId('assign');
            const a: Ask = { label, kind: 'assign', done: null, waiters: new Set(), started: Date.now(), delivered: false };
            asks.set(ticket, a);
            const title = taskId ? `Continued ${mate ? `with ${label}` : 'a task'}: ${taskId}` : `Assigned ${label}: ${task.replace(/\s+/g, ' ')}`;
            core.emit({ type: 'tool', id: ticket, kind: 'other', title: shortTitle(title), status: 'running' });
            core.onAnswer(ticket, (text, failed) => {
              a.done = { text, failed };
              core.emit({ type: 'tool', id: ticket, kind: 'other', title: shortTitle(title), status: failed ? 'failed' : 'done', output: capOutput(text) });
              for (const w of [...a.waiters]) w();
            });
            const more = Object.fromEntries((['title', 'reviewer'] as const).flatMap(k => (typeof m[k] === 'string' && m[k].trim() ? [[k, m[k].trim().slice(0, 500)]] : [])));
            core.emit({ type: 'assign', id: ticket, to, task, wait: m.wait !== false, ...more, ...(taskId ? { taskId } : {}) });
          }
        } else if (!ticket) {
          const to = String(m?.who ?? '');
          if (!who.includes(to as any)) { reply({ id: m?.id, done: true, failed: true, text: 'that is not a colleague in this turn' }); continue; }
          const question = String(m.question ?? '').trim().slice(0, QUESTION_MAX);
          if (!question) { reply({ id: m.id, done: true, failed: true, text: 'there was no question' }); continue; }
          ticket = localId('ask');
          const a: Ask = { label: PROVIDER_NAMES[to], kind: 'ask', done: null, waiters: new Set(), started: Date.now(), delivered: false };
          asks.set(ticket, a);
          const title = `Asked ${PROVIDER_NAMES[to]}: ${question.replace(/\s+/g, ' ')}`;
          core.emit({ type: 'tool', id: ticket, kind: 'other', title: shortTitle(title), status: 'running' });
          core.onAnswer(ticket, (text, failed) => {
            a.done = { text, failed };
            core.emit({ type: 'tool', id: ticket, kind: 'other', title: shortTitle(title), status: failed ? 'failed' : 'done', output: capOutput(text) });
            for (const w of [...a.waiters]) w();
          });
          core.emit({ type: 'ask', id: ticket, to: to as any, question });
        }
        const a = asks.get(ticket)!;
        const id = m.id;
        const send = () => { a.delivered = true; reply({ id, ticket, label: a.label, kind: a.kind, done: true, text: a.done!.text, failed: a.done!.failed }); };
        if (a.done) { send(); continue; }
        let timer: NodeJS.Timeout | null = null;
        const w = () => { if (timer) clearTimeout(timer); a.waiters.delete(w); send(); };
        a.waiters.add(w);
        const waitMs = Number(m.waitMs) || 0;
        if (waitMs > 0) timer = setTimeout(() => { a.waiters.delete(w); reply({ id, ticket, label: a.label, kind: a.kind, done: false, elapsedS: Math.round((Date.now() - a.started) / 1000) }); }, waitMs);
      }
    });
  });
  await new Promise<void>((resolve, reject) => { srv.once('error', reject); srv.listen(host, () => { srv.off('error', reject); resolve(); }); });
  if (process.platform !== 'win32') { try { fs.chmodSync(host, 0o600); } catch { /* the folder is 0700 */ } }
  const inBox = deps.boxed ? COLLEAGUE_SOCK_IN_BOX : host;
  const server: McpServer = {
    name: COLLEAGUE_SERVER,
    command: deps.boxed ? 'node' : process.execPath,
    args: [deps.boxed ? COLLEAGUE_IN_BOX : COLLEAGUE_SCRIPT],
    env: { AIWS_COLLEAGUE_SOCKET: inBox, AIWS_COLLEAGUES: who.join(','), ...(team.length ? { AIWS_TEAM: JSON.stringify(team.map(t => ({ id: t.id, name: t.name, role: t.role, title: t.title, brief: t.brief, writes: t.writes, ai: t.ai }))) } : {}), ...(sliceS > 0 ? { AIWS_COLLEAGUE_SLICE_S: String(sliceS) } : {}) },
  };
  const binds: Bind[] = deps.boxed ? [{ src: COLLEAGUE_SCRIPT, dest: COLLEAGUE_IN_BOX, mode: 'ro' }, { src: host, dest: COLLEAGUE_SOCK_IN_BOX, mode: 'rw' }] : [];
  const undelivered = async (): Promise<string | null> => {
    const open = [...asks.values()].filter(a => !a.delivered);
    if (!open.length) return null;
    await Promise.all(open.map(a => a.done ? null : new Promise<void>(r => a.waiters.add(() => r()))));
    for (const a of open) a.delivered = true;
    return open.map(a => a.kind === 'plan' ? a.done!.text : a.kind === 'assign'
      ? (a.done!.failed ? `${a.label} could not do the task: ${a.done!.text}.` : `${a.label} finished the task.\n\n${a.done!.text}`)
      : (a.done!.failed ? `${a.label} could not answer: ${a.done!.text}.` : `${a.label} answers:\n\n${a.done!.text}`)).join('\n\n');
  };
  return { server, binds, close() { srv.close(); if (process.platform !== 'win32') fs.rmSync(host, { force: true }); }, undelivered };
}

// ---- the vendor programs' own sign-in and sign-out (signin.ts drives them) --------------------------------
// The box is a turn's box (same network, same home layout), but with the program's own folder writable as a whole:
// only the vendor's login program runs in it, never an AI.
export interface AccountAccess {
  login: string[];                       // the program's own sign-in command
  logout: string[];                      // the program's own sign-out command
  launch(cmd: string[], pty: boolean): ChildProcess;
}

// A pseudo-terminal without new dependencies: util-linux `script`. Echo off (typed codes are never printed back),
// a wide line so links are never broken, and the command exec'd so a kill reaches it.
export function ptyCommand(cmd: string[]): string[] {
  const q = (a: string) => `'${a.replace(/'/g, `'\\''`)}'`;
  return ['script', '-qfec', `stty -echo cols 1000 rows 50 2>/dev/null; exec ${cmd.map(q).join(' ')}`, '/dev/null'];
}

export function accountBox(deps: AdapterDeps, folder: string, env: Record<string, string>, extra: Bind[] = []): SandboxOptions {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  return { cwd: scratchDir(deps), writable: false, home: deps.home, binds: [{ src: folder, mode: 'rw' }, ...extra], env: { SHELL: '/bin/sh', TERM: 'xterm-256color', ...env } };
}

// Team mode: the instructions a member's turn starts with, the role brief beside the room's own; each adapter puts
// them where its program reads standing instructions (never into the project's or the program's own files).
export function standingInstructions(req: TurnRequest): string {
  const t = req.team;
  const role = t && t.brief ? `You are ${t.self.name} in a team${t.lead ? ', and you lead it' : ''}. Your role: ${t.brief}` : '';
  return [req.instructions, role].filter(Boolean).join('\n\n');
}
