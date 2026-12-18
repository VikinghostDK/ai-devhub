// Runs one stdio MCP server under limits, inside the AI's box. Every stdio server an AI gets is started
// through this script (mcp-catalog.ts rewrites the command), for all three CLIs alike, so the limits do not
// depend on the CLI or on the server's own code:
//   memory     the summed resident memory of the server and everything it started; over the limit, the
//              whole tree is killed
//   time       per tools/call; over the limit, the whole tree is killed
//   cores      the server starts pinned to the first N cores it may use (a hint the server could undo;
//              the time limit is what holds)
//   OOM        this process and so the server get oom_score_adj 1000: if the category's memory cap is hit
//              anyway, the kernel kills the MCP server, not the runner or the CLI
// Killed or crashed, the server answers the calls still waiting with a plain message, and starts again on
// the next call (the CLI's initialize is replayed, its answer swallowed).
// On Linux the server runs in a box of its own, built inside the AI's box from scratch rather than from it:
// the system folders and its catalogue folders read-only, its download cache, the working folder with the
// turn's own write permission, an empty home and an empty /run and /tmp. So it never sees the CLI's home,
// the keyring bus, the approval gate, the SSH agent or ~/.ssh, or the skills mounted for the CLI. Its secrets
// are its own environment entries. When that box, or a promised network cut, cannot be made, the server is
// not started at all: every call is answered with the reason.
// Also: the environment is rebuilt from a short allowlist plus the names the server's entry sets, and the
// download caches of npx, uvx and pip point into the category's MCP cache.
//
// Standalone on purpose: it is mounted into the box alone, so it imports nothing but node: modules.
//   node mcp-limit.ts --name N --mem-mb 3072 --cpus 3 --call-s 125 [--cache DIR] [--keep-env A,B] [--no-net] [--ro DIR]… -- cmd args…
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface LimitOptions {
  name: string; memMb: number; cpus: number; callS: number;
  cache: string | null; keep: string[]; net: boolean; cmd: string[];
  ro?: string[];        // catalogue folders shown read-only (only exact catalogue entries get any)
  workdir?: boolean;    // catalogue entries only: an argument that is exactly WORKDIR_ARG becomes the working folder
}

// The working folder in a catalogue entry's arguments (mcp-craft.ts): replaced by the limiter, which runs in the
// folder, only when the runner passed --workdir-args for an exact catalogue entry. A person's server never gets it.
export const WORKDIR_ARG = '{workdir}';
export function fillWorkdir(cmd: string[], cwd: string): string[] { return cmd.map(a => a === WORKDIR_ARG ? cwd : a); }

export function parseLimitArgs(argv: string[]): LimitOptions {
  const o: LimitOptions = { name: 'mcp', memMb: 3072, cpus: 3, callS: 125, cache: null, keep: [], net: true, cmd: [] };
  const num = (v: string | undefined, what: string) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${what} needs a positive number`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { o.cmd = argv.slice(i + 1); break; }
    else if (a === '--name') o.name = argv[++i] ?? 'mcp';
    else if (a === '--mem-mb') o.memMb = num(argv[++i], a);
    else if (a === '--cpus') o.cpus = Math.floor(num(argv[++i], a));
    else if (a === '--call-s') o.callS = num(argv[++i], a);
    else if (a === '--cache') o.cache = argv[++i] ?? null;
    else if (a === '--keep-env') o.keep = (argv[++i] ?? '').split(',').filter(Boolean);
    else if (a === '--no-net') o.net = false;
    else if (a === '--workdir-args') o.workdir = true;
    else if (a === '--ro') { const d = argv[++i]; if (!d || !path.posix.isAbsolute(d) || d.split('/').includes('..')) throw new Error('--ro needs an absolute folder'); (o.ro ??= []).push(d); }
    else throw new Error(`unknown option ${a}`);
  }
  if (!o.cmd.length) throw new Error('no command after --');
  return o;
}

const ENV_BASE = ['HOME', 'PATH', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'USER', 'LOGNAME', 'TERM', 'NO_COLOR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'];

// The server's environment: the same whichever CLI started us, whatever that CLI added.
export function limitedEnv(from: NodeJS.ProcessEnv, o: Pick<LimitOptions, 'keep' | 'cache'>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of [...ENV_BASE, ...o.keep]) { const v = from[k]; if (typeof v === 'string') env[k] = v; }
  if (!env.PATH) env.PATH = '/usr/local/bin:/usr/bin:/bin';
  if (!env.LANG) env.LANG = 'C.UTF-8';
  if (process.platform === 'win32') for (const k of ['SystemRoot', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ComSpec']) if (from[k]) env[k] = from[k]!;
  if (o.cache) {
    const c = o.cache;
    Object.assign(env, {
      npm_config_cache: path.join(c, 'npm'), npm_config_yes: 'true', npm_config_update_notifier: 'false',
      npm_config_fund: 'false', npm_config_audit: 'false',
      UV_CACHE_DIR: path.join(c, 'uv'), UV_PYTHON_INSTALL_DIR: path.join(c, 'uv-python'), UV_TOOL_DIR: path.join(c, 'uv-tools'),
      UV_NO_PROGRESS: '1', PIP_CACHE_DIR: path.join(c, 'pip'), XDG_CACHE_HOME: path.join(c, 'xdg'),
    });
  }
  return env;
}

// The first `n` cores this process may use, as a taskset list; null when that is all of them anyway.
export function coreList(n: number, allowed: string | null): string | null {
  if (!allowed) return null;
  const cores: number[] = [];
  for (const part of allowed.trim().split(',')) {
    const [a, b] = part.split('-').map(Number);
    if (!Number.isInteger(a)) return null;
    for (let c = a; c <= (Number.isInteger(b) ? b : a); c++) cores.push(c);
  }
  return cores.length > n ? cores.slice(0, n).join(',') : null;
}

function allowedCores(): string | null {
  try { return /^Cpus_allowed_list:\s*(\S+)/m.exec(fs.readFileSync('/proc/self/status', 'utf8'))?.[1] ?? null; } catch { return null; }
}

// The server's own box (see the top). `writable` follows the working folder as the AI's box shows it.
export function innerBox(o: LimitOptions, cwd: string, home: string, writable: boolean, exists: (p: string) => boolean = fs.existsSync): string[] {
  const a = ['bwrap', '--unshare-all', ...(o.net ? ['--share-net'] : []), '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/etc', '/etc'];
  if (exists('/etc/aiws')) a.push('--tmpfs', '/etc/aiws', '--remount-ro', '/etc/aiws'); // as in sandbox.ts: never the install's settings
  for (const [t, l] of [['usr/bin', '/bin'], ['usr/sbin', '/sbin'], ['usr/lib', '/lib'], ['usr/lib64', '/lib64'], ['usr/lib32', '/lib32']]) if (exists('/' + t)) a.push('--symlink', t, l);
  a.push('--ro-bind-try', '/run/systemd/resolve', '/run/systemd/resolve', '--proc', '/proc', '--dev', '/dev',
    '--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', '/home', '--tmpfs', '/var/tmp', '--dir', home);
  // The git front of the outer box (its /usr carries the front; the real git it calls lives here).
  if (exists('/run/aiws/git/git')) a.push('--ro-bind', '/run/aiws/git', '/run/aiws/git');
  for (const d of o.ro ?? []) a.push('--ro-bind-try', d, d);
  if (o.cache) a.push('--bind', o.cache, o.cache);
  // The folder is there at its own path, but the server starts in its empty home: npx, uvx and the like then
  // never pick up a package, a .npmrc or a uv.toml the project carries, before anyone was asked.
  a.push(writable ? '--bind' : '--ro-bind', cwd, cwd, '--chdir', home);
  return a;
}

// Can that box be made here? Tried for real, with the same arguments.
function boxWorks(o: LimitOptions, cwd: string, home: string, writable: boolean, env: Record<string, string>): string | null {
  const r = spawnSync(innerBox(o, cwd, home, writable)[0], [...innerBox(o, cwd, home, writable).slice(1), '--', 'true'], { env, encoding: 'utf8', timeout: 10_000 });
  return r.status === 0 ? null : (String(r.stderr || r.error?.message || `exit ${r.status}`).trim().slice(0, 300));
}

// What actually gets spawned: on Linux, the server's own box; elsewhere (a developer laptop) the bare command.
export function spawnArgv(o: LimitOptions, linux: boolean, haveBox: boolean, cores: string | null, cwd: string, home = '/home', writable = true): string[] {
  const inner = [...(cores && linux ? ['taskset', '-c', cores] : []), ...o.cmd];
  if (!linux || !haveBox) return inner;
  return [...innerBox(o, cwd, home, writable), '--', ...inner];
}

// Resident memory of `root` and all its descendants, in bytes, from /proc. 0 when /proc is not there.
export function treeRss(root: number, procDir = '/proc'): number {
  let entries: string[];
  try { entries = fs.readdirSync(procDir); } catch { return 0; }
  const parent = new Map<number, number>();
  const rss = new Map<number, number>();
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    try {
      const stat = fs.readFileSync(`${procDir}/${e}/stat`, 'utf8');
      const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      parent.set(Number(e), Number(after[1]));
      rss.set(Number(e), Number(fs.readFileSync(`${procDir}/${e}/statm`, 'utf8').split(' ')[1]) * 4096);
    } catch { /* gone meanwhile */ }
  }
  let total = 0;
  for (const [pid, r] of rss) {
    for (let p: number | undefined = pid, hops = 0; p && hops < 64; p = parent.get(p), hops++) {
      if (p === root) { total += r; break; }
    }
  }
  return total;
}

type Msg = Record<string, any>;
const isReq = (m: Msg) => typeof m.method === 'string' && (typeof m.id === 'number' || typeof m.id === 'string');
const key = (id: unknown) => JSON.stringify(id);

export function runLimited(o: LimitOptions, io: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream } = process): Promise<number> {
  const linux = process.platform === 'linux';
  const env = limitedEnv(process.env, o);
  if (o.cache) for (const d of ['npm', 'uv', 'uv-python', 'uv-tools', 'pip', 'xdg']) { try { fs.mkdirSync(path.join(o.cache, d), { recursive: true, mode: 0o700 }); } catch { /* the server reports it */ } }
  if (linux) { try { fs.writeFileSync('/proc/self/oom_score_adj', '1000'); } catch { /* best effort */ } }
  const cwd = process.cwd();
  const home = env.HOME && path.posix.isAbsolute(env.HOME) ? env.HOME : '/home/mcp';
  let writable = true;
  try { fs.accessSync(cwd, fs.constants.W_OK); } catch { writable = false; }
  // no box (or no promised network cut), no server. The reason goes to every call.
  const boxError = linux ? boxWorks(o, cwd, home, writable, env) : null;
  const refusal = boxError ? `The MCP server "${o.name}" was not started: its own sandbox${o.net ? '' : ' without network'} could not be made here (${boxError}).` : null;
  if (refusal) io.stderr.write(`aiws-mcp-limit: ${refusal}\n`);
  if (o.workdir) o = { ...o, cmd: fillWorkdir(o.cmd, cwd) };
  const argv = spawnArgv(o, linux, !boxError, linux ? coreList(o.cpus, allowedCores()) : null, cwd, home, writable);

  let child: ChildProcess | null = null;
  let stopping: string | null = null;          // why we are killing the current child
  let ending = false;                          // the client went away
  let initReq: Msg | null = null;              // the client's initialize, replayed after a restart
  let initNote: Msg | null = null;
  let replayId: string | null = null;          // while set, client lines wait in `queue`
  let replays = 0;
  let queue: Msg[] = [];
  let stderrTail = '';
  const pending = new Map<string, { id: unknown; method: string; timer?: NodeJS.Timeout }>();
  let watch: NodeJS.Timeout | null = null;

  const out = (m: Msg) => { io.stdout.write(JSON.stringify(m) + '\n'); };
  const toChild = (m: Msg) => { try { child?.stdin?.write(JSON.stringify(m) + '\n'); } catch { /* exit handling covers it */ } };

  function failPending(text: string): void {
    for (const p of pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      if (p.method === 'tools/call') out({ jsonrpc: '2.0', id: p.id, result: { content: [{ type: 'text', text }], isError: true } });
      else out({ jsonrpc: '2.0', id: p.id, error: { code: -32000, message: text } });
    }
    pending.clear();
  }

  function kill(why: string): void {
    if (!child || stopping) return;
    stopping = why;
    io.stderr.write(`aiws-mcp-limit: ${why}\n`);
    try { if (!linux && process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* not a group */ }
    child.kill('SIGKILL');
  }

  function start(): void {
    stopping = null; stderrTail = '';
    const c = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], env, detached: !linux && process.platform !== 'win32', shell: process.platform === 'win32' && !/[\\/]/.test(argv[0]) });
    child = c;
    let buf = '';
    c.stdout!.setEncoding('utf8');
    c.stdout!.on('data', (chunk: string) => {
      buf += chunk;
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let m: Msg | null = null;
        try { m = JSON.parse(line); } catch { /* not ours to judge */ }
        if (m && replayId !== null && m.id === replayId) {
          replayId = null;
          if (initNote) toChild(initNote);
          const q = queue; queue = [];
          for (const x of q) fromClient(x);
          continue;
        }
        if (m && !('method' in m) && 'id' in m) { const p = pending.get(key(m.id)); if (p?.timer) clearTimeout(p.timer); pending.delete(key(m.id)); }
        io.stdout.write(line + '\n');
      }
    });
    c.stderr!.setEncoding('utf8');
    c.stderr!.on('data', (s: string) => { io.stderr.write(s); stderrTail = (stderrTail + s).slice(-1500); });
    c.stdin!.on('error', () => { /* exit handling covers it */ });
    c.on('error', (e) => { stderrTail += `\n${e.message}`; });
    c.on('close', (code, signal) => {
      if (child !== c) return;
      child = null;
      if (watch) { clearInterval(watch); watch = null; }
      const why = stopping ?? `The MCP server "${o.name}" stopped (${signal ? `signal ${signal}` : `exit code ${code}`})`
        + (signal === 'SIGKILL' ? ', most likely because the machine ran out of memory' : '')
        + `.${stderrTail.trim() ? ` Its last output: ${stderrTail.trim().slice(-600)}` : ''} It starts again on the next call.`;
      replayId = null;
      failPending(why);
      for (const m of queue) if (isReq(m)) out({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: why } });
      queue = [];
      if (ending) finish();
    });
    if (linux) watch = setInterval(() => {
      if (!c.pid || stopping) return;
      const used = treeRss(c.pid);
      if (used > o.memMb * 1024 * 1024) kill(`The MCP server "${o.name}" was stopped because it used more than ${o.memMb} MB of memory, the limit for one MCP server here. It starts again on the next call; try a smaller job.`);
    }, 200);
  }

  function fromClient(m: Msg): void {
    if (refusal) {
      if (isReq(m)) out(m.method === 'tools/call' ? { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: refusal }], isError: true } } : { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: refusal } });
      return;
    }
    if (replayId !== null) { queue.push(m); return; }
    if (!child) {
      start();
      if (initReq && !(isReq(m) && m.method === 'initialize')) {
        replayId = `aiws-replay-${++replays}`;
        toChild({ ...initReq, id: replayId });
        queue.push(m);
        return;
      }
    }
    if (isReq(m)) {
      if (m.method === 'initialize') initReq = m;
      const p: { id: unknown; method: string; timer?: NodeJS.Timeout } = { id: m.id, method: m.method };
      if (m.method === 'tools/call') p.timer = setTimeout(() => kill(`The MCP server "${o.name}" was stopped because a call took longer than ${o.callS} s, the limit per call here. It starts again on the next call.`), o.callS * 1000);
      pending.set(key(m.id), p);
    } else if (m.method === 'notifications/initialized') initNote = m;
    toChild(m);
  }

  let resolveDone!: (code: number) => void;
  const done = new Promise<number>(r => { resolveDone = r; });
  function finish(): void { if (watch) clearInterval(watch); resolveDone(0); }

  let inBuf = '';
  io.stdin.on('data', (chunk: string | Buffer) => {
    inBuf += chunk.toString();
    for (let nl = inBuf.indexOf('\n'); nl >= 0; nl = inBuf.indexOf('\n')) {
      const line = inBuf.slice(0, nl).trim(); inBuf = inBuf.slice(nl + 1);
      if (!line) continue;
      let m: Msg;
      try { m = JSON.parse(line); } catch { continue; }
      if (m && typeof m === 'object' && !Array.isArray(m)) fromClient(m);
    }
  });
  io.stdin.on('end', () => {
    ending = true;
    if (!child) return finish();
    try { child.stdin?.end(); } catch { /* gone */ }
    const c = child;
    setTimeout(() => { if (child === c) { stopping = 'the client went away'; c.kill('SIGKILL'); } }, 3000).unref();
  });
  return done;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let o: LimitOptions;
  try { o = parseLimitArgs(process.argv.slice(2)); } catch (e) { process.stderr.write(`aiws-mcp-limit: ${(e as Error).message}\n`); process.exit(2); }
  runLimited(o).then(code => process.exit(code));
}
