// MCP servers: the built-in catalogue, and how any stdio server is put into the AI's box.
//
// Built-in entries come only from CATALOG below. Only they may show extra host folders in the box
// (read-only), and only when the server a turn gets is exactly the catalogue's own entry. A server a
// person adds never gets extra folders, and cannot take a built-in name (the engine refuses it).
//
// Every stdio server, built-in or added, is started through mcp-limit.ts with the same limits as
// Blender (memory, time per call, cores), its own pid namespace, a rebuilt environment, and the category's
// download cache for npx, uvx and pip: $AIWS_HOME/state/mcp-cache, the one writable folder MCP adds to
// the box. HTTP servers are passed on unchanged.
//
// startMcpServer() starts one configured stdio server the way a turn would, for "check" and tool lists.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import type { McpServer } from './contract.ts';
import type { Bind, Launcher, SandboxOptions } from './sandbox.ts';
import { rpcPeer, type RpcPeer } from './adapters/rpc.ts';
import { CRAFT } from './mcp-craft.ts';

export interface McpLimits {
  memoryMB: number;     // resident memory of the server and all it starts
  cpus: number;         // cores it is pinned to when it starts
  callSeconds: number;  // per tools/call
}

export interface CatalogEntry {
  server: McpServer;    // what the CLIs are given (before the limiter wraps it)
  title: string;
  description: string;
  readOnly: string[];   // extra host folders shown read-only in the box, at the same path
  network: boolean;     // false: the server runs without network
  workdir?: boolean;    // its arguments may name the working folder as WORKDIR_ARG (filled in by the limiter)
  optional?: boolean;   // installed separately (the Craft apps): shown as not installed, and left out of turns, while missing
  limits: McpLimits;
}

export const BLENDER_VERSION = '5.3.1';

export const BLENDER: CatalogEntry = {
  server: {
    name: 'blender',
    command: '/opt/aiws-blender/bin/aiws-blender-mcp',
    args: [],
    env: {
      BLENDER_PATH: '/opt/aiws-blender/bin/blender',
      // The add-on's TCP port, which this server never uses: port 1 cannot be opened by an unprivileged
      // process, so no other category can pretend to be Blender here.
      BLENDER_MCP_HOST: '127.0.0.1', BLENDER_MCP_PORT: '1',
    },
  },
  title: 'Blender',
  description: `Blender ${BLENDER_VERSION} without a window: model, edit .blend files in the working folder, render small previews. One job at a time on this server.`,
  readOnly: [`/opt/blender-${BLENDER_VERSION}`, '/opt/aiws-blender'],
  network: false,
  // 125 s per call: blender-mcp gives Blender 120 s, and the Blender wrapper stops a job at 110 s.
  limits: { memoryMB: 3072, cpus: 3, callSeconds: 125 },
  optional: true, // installed only with --with-blender
};

export const CATALOG: readonly CatalogEntry[] = [BLENDER, ...CRAFT];

// Every stdio server gets Blender's numbers unless its catalogue entry says otherwise.
export const DEFAULT_LIMITS: McpLimits = BLENDER.limits;

export function catalogEntry(name: string): CatalogEntry | null {
  return CATALOG.find(e => e.server.name === name) ?? null;
}

export function isBuiltin(name: string): boolean { return catalogEntry(name) !== null; }

// A catalogue entry whose program is not installed on this server (an absolute command that is not there).
// Tests stand in for what is installed on the machine.
let installedCheck: (path: string) => boolean = fs.existsSync;
export function setInstalledCheck(fn: ((path: string) => boolean) | null): void { installedCheck = fn ?? fs.existsSync; }
export function notInstalled(name: string): boolean {
  const e = catalogEntry(name);
  const c = e?.server.command;
  return !!e?.optional && !!c && c.startsWith('/') && !installedCheck(c);
}

function same(a: McpServer, b: McpServer): boolean {
  const norm = (s: McpServer) => JSON.stringify([s.name, s.command ?? null, s.args ?? [], Object.entries(s.env ?? {}).sort(), s.url ?? null]);
  return norm(a) === norm(b);
}

// The catalogue entry a server really is, or null for a server a person added.
export function trustedEntry(s: McpServer): CatalogEntry | null {
  const c = catalogEntry(s.name);
  return c && same(c.server, s) ? c : null;
}

// ---- into the box --------------------------------------------------------------------------

export const LIMITER_SCRIPT = fileURLToPath(new URL('./mcp-limit.ts', import.meta.url));
export const LIMITER_IN_BOX = '/run/aiws/mcp-limit.ts';

export interface McpBoxContext {
  stateDir: string;     // the runner's state folder; the cache is <stateDir>/mcp-cache
  boxed: boolean;       // true when the launcher is bubblewrap (paths inside the box differ)
}

export function mcpCacheDir(stateDir: string): string { return path.join(stateDir, 'mcp-cache'); }

// every stdio entry has a download cache of its own, never shared with another entry or with the AI's
// commands. Its name comes from the entry itself (its name, and a digest of command, arguments, environment and,
// when the runner passes it, its connection id): a changed or replaced entry gets a fresh, empty cache, and the
// old revisions of the same name are removed when the new one is used. pruneMcpCaches() removes the caches of
// entries that no longer exist.
const safeName = (n: string) => n.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 48) || 'mcp';
export function mcpCacheFor(stateDir: string, s: McpServer & { conn?: string; rev?: number }): string {
  const digest = createHash('sha256').update(JSON.stringify([s.conn ?? null, s.rev ?? null, s.name, s.command ?? null, s.args ?? [], Object.entries(s.env ?? {}).sort()])).digest('hex').slice(0, 16);
  return path.join(mcpCacheDir(stateDir), `${safeName(s.name)}--${digest}`);
}
// "x--y--<digest>" belongs to "x--y", never to "x".
const ownerOf = (dir: string) => dir.slice(0, Math.max(0, dir.lastIndexOf('--')));
// Removes every cache whose entry is gone, by name: at start, and when an entry is removed.
export function pruneMcpCachesByName(stateDir: string, names: string[]): void {
  const keep = new Set(names.map(safeName));
  try { for (const d of fs.readdirSync(mcpCacheDir(stateDir))) if (!keep.has(ownerOf(d))) fs.rmSync(path.join(mcpCacheDir(stateDir), d), { recursive: true, force: true }); } catch { /* none */ }
}
function dropOldRevisions(stateDir: string, keep: string): void {
  const base = path.basename(keep);
  try { for (const d of fs.readdirSync(mcpCacheDir(stateDir))) if (ownerOf(d) === ownerOf(base) && d !== base) fs.rmSync(path.join(mcpCacheDir(stateDir), d), { recursive: true, force: true }); } catch { /* none yet */ }
}
export function pruneMcpCaches(stateDir: string, live: McpServer[]): void {
  const keep = new Set(live.filter(s => !s.url && s.command).map(s => path.basename(mcpCacheFor(stateDir, s))));
  try { for (const d of fs.readdirSync(mcpCacheDir(stateDir))) if (!keep.has(d)) fs.rmSync(path.join(mcpCacheDir(stateDir), d), { recursive: true, force: true }); } catch { /* none */ }
}

export interface McpForTurn { servers: McpServer[]; binds: Bind[] }

// The servers as the CLI must be given them (stdio ones wrapped in the limiter), and what the box must show.
export function mcpForTurn(list: McpServer[], ctx: McpBoxContext): McpForTurn {
  const stdio = list.filter(s => !s.url && s.command);
  if (!stdio.length) return { servers: list, binds: [] };
  const limiter = ctx.boxed ? LIMITER_IN_BOX : LIMITER_SCRIPT;
  const binds: Bind[] = [];
  if (ctx.boxed) binds.push({ src: LIMITER_SCRIPT, dest: LIMITER_IN_BOX, mode: 'ro' });
  const extra = new Set<string>();
  const servers = list.map((s): McpServer => {
    if (s.url || !s.command) return s;
    const entry = trustedEntry(s);
    const lim = entry?.limits ?? DEFAULT_LIMITS;
    for (const d of entry?.readOnly ?? []) extra.add(d);
    const keep = Object.keys(s.env ?? {}).filter(k => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k));
    // A catalogue entry without network (Blender) downloads nothing, so it gets no cache at all.
    const cache = entry && !entry.network ? null : mcpCacheFor(ctx.stateDir, s);
    if (cache) {
      try { fs.mkdirSync(cache, { recursive: true, mode: 0o700 }); } catch { /* bwrap then reports the missing folder */ }
      dropOldRevisions(ctx.stateDir, cache);
      binds.push({ src: cache, mode: 'rw' });
    }
    const out: McpServer = {
      name: s.name,
      command: process.execPath,
      args: [limiter, '--name', s.name, '--mem-mb', String(lim.memoryMB), '--cpus', String(lim.cpus), '--call-s', String(lim.callSeconds),
        ...(cache ? ['--cache', cache] : []), ...(keep.length ? ['--keep-env', keep.join(',')] : []), ...(entry && !entry.network ? ['--no-net'] : []), ...(entry?.workdir ? ['--workdir-args'] : []),
        ...(entry?.readOnly ?? []).flatMap(d => ['--ro', d]), // the server's own box shows only these extra folders
        '--', s.command, ...(s.args ?? [])],
    };
    if (s.env) out.env = s.env;
    return out;
  });
  // Optional: a catalogue entry whose files are not installed must not stop the CLI from starting.
  for (const d of extra) binds.push({ src: d, mode: 'ro', optional: true });
  return { servers, binds };
}

export function withMcp(o: SandboxOptions, m: McpForTurn): SandboxOptions {
  return m.binds.length ? { ...o, binds: [...o.binds, ...m.binds] } : o;
}

// ---- one server on its own: "check", tool lists ----------------------------------------------

export interface McpConnection {
  rpc: RpcPeer;                                  // JSON-RPC to the server, through the limiter
  initialize(): Promise<any>;                    // initialize + notifications/initialized; returns the server's answer
  listTools(): Promise<any[]>;                   // tools/list, following cursors
  callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<any>;
  stderr(): string;                              // the last 8 KB the server (and the limiter) wrote there
  close(): Promise<void>;                        // ends stdin, then kills after 5 s; settles once it is gone
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export interface StartMcpOptions extends McpBoxContext {
  home: string;                                  // the category's home: HOME inside the box, as in a turn
  launcher: Launcher;                            // bwrapLauncher in production, as the adapters use
  cwd?: string;                                  // default: an empty folder <stateDir>/mcp-check
  writable?: boolean;                            // default true, as a writing turn
}

// Starts any configured stdio server in a box built like a turn's (same launcher, home, binds, limiter,
// environment rules), minus the CLI's own state folder. HTTP servers are not started here.
export function startMcpServer(server: McpServer, o: StartMcpOptions): McpConnection {
  if (server.url || !server.command) throw new Error('only stdio servers (with a command) can be started');
  const cwd = o.cwd ?? path.join(o.stateDir, 'mcp-check');
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const m = mcpForTurn([server], o);
  const s = m.servers[0];
  const box: SandboxOptions = { cwd, writable: o.writable ?? true, home: o.home, binds: m.binds, env: s.env ?? {} };
  const child: ChildProcess = o.launcher([s.command!, ...(s.args ?? [])], box);
  let tail = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (d: string) => { tail = (tail + d).slice(-8192); });
  child.stdin?.on('error', () => { /* exit settles it */ });
  const rpc = rpcPeer(child.stdout!, child.stdin!, {
    jsonrpc: true,
    onNotification() {},
    onRequest(id, method) {
      if (method === 'roots/list') rpc.respond(id, { roots: [{ uri: `file://${cwd}`, name: 'working folder' }] });
      else if (method === 'ping') rpc.respond(id, {});
      else rpc.respondError(id, -32601, `${method} is not supported here`);
    },
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.on('close', (code, signal) => { rpc.close('the MCP server exited'); resolve({ code, signal }); });
    child.on('error', (e) => { tail += `\n${e.message}`; rpc.close(e.message); resolve({ code: null, signal: null }); });
  });
  const conn: McpConnection = {
    rpc, exited,
    stderr: () => tail,
    async initialize() {
      const r = await rpc.request('initialize', { protocolVersion: '2025-06-18', capabilities: { roots: {} }, clientInfo: { name: 'aiws-check', version: '1' } }, 180_000);
      rpc.notify('notifications/initialized');
      return r;
    },
    async listTools() {
      const tools: any[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 50; i++) {
        const r = await rpc.request('tools/list', cursor ? { cursor } : {}, 60_000);
        tools.push(...(Array.isArray(r?.tools) ? r.tools : []));
        if (!r?.nextCursor) break;
        cursor = r.nextCursor;
      }
      return tools;
    },
    callTool(name, args, timeoutMs) { return rpc.request('tools/call', { name, arguments: args }, timeoutMs ?? (DEFAULT_LIMITS.callSeconds + 15) * 1000); },
    async close() {
      try { child.stdin?.end(); } catch { /* gone */ }
      const t = setTimeout(() => child.kill('SIGKILL'), 5000);
      await exited;
      clearTimeout(t);
    },
  };
  return conn;
}
