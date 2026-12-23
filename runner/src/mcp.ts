// Any MCP server: added by hand, imported from the usual {"mcpServers": {...}} JSON, or found in the
// public registry (mcp-registry.ts); Blender and other built-ins come from mcp-catalog.ts.
// - env and header values, and OAuth tokens, live in 0600 files in $AIWS_HOME/data/mcp; the database and
//   the API know only their names. They are never returned or logged.
// - A check starts a command server in the same sandbox a turn uses, or calls a remote one, and lists its tools.
// - A remote server that needs a sign-in is signed in to once by the runner (mcp-oauth.ts); every turn
//   refreshes the token first and hands it to all three AIs as an Authorization header. If that fails, the
//   turn goes on without the server and says so.
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { McpInfo, McpServer, RegistryEntry } from './contract.ts';
import { ApiError } from './files.ts';
import { OAuth, checkUrl, safeFetch } from './mcp-oauth.ts';
import type { NetPolicy, OAuthRecord } from './mcp-oauth.ts';
import { searchRegistry, REGISTRY_URL } from './mcp-registry.ts';
import { CATALOG, catalogEntry, notInstalled, startMcpServer, pruneMcpCachesByName } from './mcp-catalog.ts';
import { bwrapLauncher, directLauncher } from './sandbox.ts';
import type { Launcher } from './sandbox.ts';
import type { McpEntry, Store } from './store.ts';

export const MCP_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const PROTOCOL = '2025-06-18';
const MAX_TOOLS = 300;
const REFRESH_EARLY_MS = 120_000;

interface Secrets { env: Record<string, string>; headers: Record<string, string> }
// What stored secrets, sign-ins and results belong to: one entry's connection, at one revision.
interface Bind { conn: string; rev: number }
const bindOf = (e: McpEntry): Bind => ({ conn: e.conn, rev: e.rev });
const sameBind = (a: Bind | null | undefined, e: McpEntry | null) => !!a && !!e && a.conn === e.conn && a.rev === e.rev;

export interface McpOptions {
  store: Store;
  home: string;
  policy: NetPolicy;
  stateDir: string;              // the runner's state folder (the MCP download cache lives under it)
  launcher?: Launcher;
  registryUrl?: string;
  clientIdUrl?: string | null;   // a client ID metadata document, when the site hosts one
  checkTimeoutMs?: number;
  now?: () => number;
}

export function writePrivate(path: string, data: unknown): void {
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function readPrivate<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch { return null; }
}

function strRecord(v: unknown, what: string, keyRe: RegExp, keep: Record<string, string>): Record<string, string> {
  if (v === undefined) return { ...keep };
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new ApiError(400, 'bad_request', `${what} must be an object of strings.`);
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!keyRe.test(k)) throw new ApiError(400, 'bad_request', `${what}: ${JSON.stringify(k)} is not a valid name.`);
    if (val === null && k in keep) { out[k] = keep[k]; continue; } // null: keep the stored value
    if (typeof val !== 'string' || val.length > 8192 || /[\r\n\0]/.test(val) && what === 'headers') throw new ApiError(400, 'bad_request', `${what} values are strings.`);
    out[k] = val;
  }
  return out;
}

export class Mcp {
  o: McpOptions;
  store: Store;
  dir: string;
  oauth: OAuth;
  now: () => number;
  launcher: Launcher;

  constructor(o: McpOptions) {
    this.o = o;
    this.store = o.store;
    this.now = o.now ?? Date.now;
    this.dir = join(o.home, 'data', 'mcp');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.launcher = o.launcher ?? (process.platform === 'linux' && process.env.AIWS_SANDBOX !== 'off' ? bwrapLauncher : directLauncher);
    this.oauth = new OAuth({ policy: o.policy, clientName: 'AI workspace', clientIdUrl: o.clientIdUrl ?? null, now: o.now });
    this.moveOldSecrets();
    this.pruneCaches();
  }

  // Before version 5 the values sat in the database: they move to the private files.
  private moveOldSecrets(): void {
    for (const e of this.store.listMcp()) {
      if (!e.server.env && !e.server.headers) continue;
      const vals = Object.values(e.server.env ?? {}).concat(Object.values(e.server.headers ?? {}));
      if (!vals.some((v) => v !== '')) continue;
      this.store.setMcpConfig(e.server.name, this.namesOnly(e.server));
      this.saveSecrets(e.server.name, bindOf(e), { env: e.server.env ?? {}, headers: e.server.headers ?? {} });
    }
  }

  private namesOnly(s: McpServer): McpServer {
    const out: McpServer = { name: s.name };
    if (s.command !== undefined) out.command = s.command;
    if (s.args !== undefined) out.args = s.args;
    if (s.url !== undefined) out.url = s.url;
    if (s.env) out.env = Object.fromEntries(Object.keys(s.env).map((k) => [k, '']));
    if (s.headers) out.headers = Object.fromEntries(Object.keys(s.headers).map((k) => [k, '']));
    return out;
  }

  private secretsFile(name: string): string { return join(this.dir, `${name}.secrets.json`); }
  private oauthFile(name: string): string { return join(this.dir, `${name}.oauth.json`); }
  // Secrets and sign-ins count only for the connection and revision they were saved for.
  private secrets(name: string, e: McpEntry | null = this.store.getMcp(name)): Secrets {
    const s = readPrivate<Secrets & Bind>(this.secretsFile(name));
    return s && sameBind(s, e) ? { env: s.env ?? {}, headers: s.headers ?? {} } : { env: {}, headers: {} };
  }
  private saveSecrets(name: string, bind: Bind, s: Secrets): void { writePrivate(this.secretsFile(name), { ...bind, ...s }); }
  private oauthRecord(name: string, e: McpEntry | null = this.store.getMcp(name)): OAuthRecord | null {
    const r = readPrivate<OAuthRecord & Bind & { url: string }>(this.oauthFile(name));
    return r && e && sameBind(r, e) && r.url === e.server.url ? r : null;
  }
  private saveOauth(name: string, e: McpEntry, record: OAuthRecord): void {
    writePrivate(this.oauthFile(name), { ...record, ...bindOf(e), url: e.server.url });
  }

  // "Adding an entry runs the check at once": in the background; a stale result is dropped.
  // Running checks are tracked, so a shutdown can end them instead of leaving their processes behind.
  private running = new Set<Promise<unknown>>();
  private openConns = new Set<{ close(): Promise<void> }>();
  private closed = false;

  private checkSoon(name: string): void {
    if (this.closed) return;
    const p = this.check(name).catch(() => { /* the runner may be closing */ });
    this.running.add(p);
    p.finally(() => this.running.delete(p));
  }

  // Ends every check that is still running and waits until their processes are gone.
  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.openConns].map((c) => c.close()));
    await Promise.allSettled([...this.running]);
  }

  // Built-ins come only from mcp-catalog.ts; a stored row with such a name only holds the on/off switch.
  private async builtins(): Promise<McpServer[]> {
    return CATALOG.map((c) => c.server);
  }

  // ---- what the API shows ---------------------------------------------------------------------
  private info(e: McpEntry): McpInfo {
    const s = e.server;
    let target = '';
    if (s.url) {
      try { const u = new URL(s.url); target = `${u.origin}${u.pathname}`; } catch { target = ''; } // never a query: it may hold a key
    } else target = [s.command ?? '', ...(s.args ?? [])].join(' ').trim();
    return {
      name: s.name, ...(e.kind === 'builtin' && catalogEntry(s.name) ? { title: catalogEntry(s.name)!.title } : {}), enabled: e.enabled, kind: e.kind, target, envNames: Object.keys(s.env ?? {}), headerNames: Object.keys(s.headers ?? {}),
      state: e.state, detail: e.detail, tools: e.tools,
    };
  }

  async list(): Promise<{ servers: McpInfo[] }> {
    const rows = new Map(this.store.listMcp().map((e) => [e.server.name, e]));
    const out: McpInfo[] = [];
    for (const b of await this.builtins()) {
      const row = rows.get(b.name);
      rows.delete(b.name);
      out.push(this.info({
        server: this.namesOnly(b), enabled: row?.enabled ?? false, kind: 'builtin',
        ...(notInstalled(b.name) ? { state: 'failed' as const, detail: 'Not installed on this server.', tools: [] }
          : { state: row?.state ?? 'unchecked', detail: row?.detail ?? null, tools: row?.tools ?? [] }),
      }));
    }
    for (const e of rows.values()) if (e.kind !== 'builtin') out.push(this.info(e));
    return { servers: out.sort((a, b) => a.name.localeCompare(b.name)) };
  }

  async get(name: string): Promise<McpInfo> {
    const i = (await this.list()).servers.find((s) => s.name === name);
    if (!i) throw new ApiError(404, 'not_found', 'No such MCP server.');
    return i;
  }

  // ---- adding and changing --------------------------------------------------------------------
  private validate(name: string, body: any, keep: Secrets): { server: McpServer; secrets: Secrets } {
    if (!MCP_NAME.test(name) || ['registry', 'import', 'login'].includes(name)) {
      throw new ApiError(400, 'bad_name', 'MCP names are 1 to 64 letters, digits, dot, dash or underscore (not registry, import or login).');
    }
    if (body.name !== undefined && body.name !== name) throw new ApiError(400, 'bad_request', 'The name in the body differs from the one in the path.');
    const hasCmd = body.command !== undefined;
    const hasUrl = body.url !== undefined;
    if (hasCmd === hasUrl) throw new ApiError(400, 'bad_request', 'An MCP server has either a command or a url.');
    const server: McpServer = { name };
    const secrets: Secrets = { env: {}, headers: {} };
    if (hasCmd) {
      if (typeof body.command !== 'string' || !body.command.trim() || body.command.length > 500 || /[\r\n\0]/.test(body.command)) {
        throw new ApiError(400, 'bad_request', 'command must be a program name or path.');
      }
      server.command = body.command;
      if (body.args !== undefined) {
        if (!Array.isArray(body.args) || body.args.length > 100 || body.args.some((a: unknown) => typeof a !== 'string' || a.length > 2000 || /\0/.test(a))) {
          throw new ApiError(400, 'bad_request', 'args must be strings.');
        }
        server.args = body.args;
      }
      secrets.env = strRecord(body.env, 'env', /^[A-Za-z_][A-Za-z0-9_]{0,99}$/, keep.env);
    } else {
      if (typeof body.url !== 'string' || body.url.length > 2000) throw new ApiError(400, 'bad_url', 'url must be an https address.');
      let u: URL;
      try { u = new URL(body.url); } catch { throw new ApiError(400, 'bad_url', 'url must be an https address.'); }
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ApiError(400, 'bad_url', 'url must be an https address.');
      if (u.username || u.password) throw new ApiError(400, 'bad_url', 'Put credentials in headers, not in the url.');
      server.url = u.href;
      secrets.headers = strRecord(body.headers, 'headers', /^[A-Za-z0-9-]{1,100}$/, keep.headers);
    }
    if (Object.keys(secrets.env).length) server.env = Object.fromEntries(Object.keys(secrets.env).map((k) => [k, '']));
    if (Object.keys(secrets.headers).length) server.headers = Object.fromEntries(Object.keys(secrets.headers).map((k) => [k, '']));
    return { server, secrets };
  }

  async put(name: string, body: any): Promise<McpInfo> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'bad_request', 'Expected a JSON object.');
    const builtin = (await this.builtins()).find((b) => b.name === name);
    const isServer = body.command !== undefined || body.url !== undefined;
    if (!isServer) {
      if (typeof body.enabled !== 'boolean') throw new ApiError(400, 'bad_request', 'Send {enabled:boolean} or an MCP server with command or url.');
      if (builtin && !this.store.getMcp(name)) this.store.putMcp(this.namesOnly(builtin), body.enabled, 'builtin');
      const e = this.store.getMcp(name);
      if (!e) throw new ApiError(404, 'not_found', 'No such MCP server.');
      this.store.setMcpEnabled(name, body.enabled);
      if (body.enabled && e.state !== 'ready') this.checkSoon(name);
      return this.get(name);
    }
    if (builtin) throw new ApiError(409, 'builtin', 'That name belongs to a built-in server.');
    const prev = this.store.getMcp(name);
    // A new address or a new program starts with nothing saved: no values, no sign-in.
    // Same address, or the same program: the command AND its arguments (npx/uvx/node/python name the real
    // program in args). Anything else is a new program and starts with no saved values.
    const sameTarget = !!prev && prev.server.url === (body.url ?? undefined) && prev.server.command === (body.command ?? undefined)
      && JSON.stringify(prev.server.args ?? []) === JSON.stringify(body.args ?? []);
    const keep = sameTarget ? this.secrets(name, prev) : { env: {}, headers: {} };
    const { server, secrets } = this.validate(name, body, keep);
    const enabled = typeof body.enabled === 'boolean' ? body.enabled : (prev ? prev.enabled : true);
    const changed = !prev || JSON.stringify(prev.server) !== JSON.stringify(server) || JSON.stringify(keep) !== JSON.stringify(secrets) || prev.kind === 'builtin';
    if (!changed) {
      this.store.setMcpEnabled(name, enabled);
      return this.get(name);
    }
    if (!sameTarget) rmSync(this.oauthFile(name), { force: true });
    this.store.putMcp(server, enabled);
    this.saveSecrets(name, bindOf(this.store.getMcp(name)!), secrets);
    this.checkSoon(name);
    return this.get(name);
  }

  async remove(name: string): Promise<void> {
    const e = this.store.getMcp(name);
    if (!e || e.kind === 'builtin') {
      if ((await this.builtins()).some((b) => b.name === name)) throw new ApiError(409, 'builtin', 'A built-in server can be switched off, not removed.');
      throw new ApiError(404, 'not_found', 'No such MCP server.');
    }
    this.store.deleteMcp(name);
    rmSync(this.secretsFile(name), { force: true });
    rmSync(this.oauthFile(name), { force: true });
    this.pruneCaches();
  }

  // What a removed server downloaded goes with it.
  private pruneCaches(): void { pruneMcpCachesByName(this.o.stateDir, this.store.listMcp().map((e) => e.server.name)); }

  // The usual JSON: {"mcpServers": {...}}, VS Code's {"servers": {...}}, or the map alone. All or nothing.
  async import(body: any): Promise<{ servers: McpInfo[] }> {
    const text = body?.text;
    if (typeof text !== 'string' || !text.trim() || text.length > 256 * 1024) throw new ApiError(400, 'bad_request', 'Send {text} with the JSON.');
    let j: any;
    try { j = JSON.parse(text); } catch { throw new ApiError(400, 'bad_json', 'That is not valid JSON.'); }
    const map = j?.mcpServers ?? j?.servers ?? j;
    if (!map || typeof map !== 'object' || Array.isArray(map) || !Object.keys(map).length) throw new ApiError(400, 'bad_request', 'No mcpServers found in that JSON.');
    const builtins = new Set((await this.builtins()).map((b) => b.name));
    const ready: { server: McpServer; secrets: Secrets; enabled: boolean }[] = [];
    for (const [name, raw] of Object.entries(map)) {
      const v = raw as any;
      if (!v || typeof v !== 'object') throw new ApiError(400, 'bad_request', `"${name}" is not a server.`);
      if (builtins.has(name)) throw new ApiError(409, 'builtin', `"${name}" is a built-in server.`);
      if (v.type !== undefined && !['stdio', 'http', 'streamable-http', 'streamableHttp'].includes(v.type)) {
        throw new ApiError(400, 'unsupported', `"${name}" uses ${String(v.type)}, which is not supported here.`);
      }
      const body = v.url !== undefined ? { url: v.url, headers: v.headers } : { command: v.command, args: v.args, env: v.env };
      try {
        ready.push({ ...this.validate(name, body, { env: {}, headers: {} }), enabled: v.disabled !== true });
      } catch (err) {
        if (err instanceof ApiError) throw new ApiError(err.status, err.code, `"${name}": ${err.message}`);
        throw err;
      }
    }
    for (const r of ready) {
      rmSync(this.oauthFile(r.server.name), { force: true });
      this.store.putMcp(r.server, r.enabled);
      this.saveSecrets(r.server.name, bindOf(this.store.getMcp(r.server.name)!), r.secrets);
    }
    for (const r of ready) this.checkSoon(r.server.name);
    const all = (await this.list()).servers;
    return { servers: all.filter((s) => ready.some((r) => r.server.name === s.name)) };
  }

  // With no q: the registry's latest servers, kept for a few hours so opening the dialog is instant;
  // when the registry cannot be reached, an empty list and no error.
  private firstList: { at: number; servers: RegistryEntry[] } | null = null;
  private firstLoading: Promise<{ servers: RegistryEntry[] }> | null = null;
  static FIRST_LIST_MS = 3 * 3600 * 1000;

  async search(q: unknown): Promise<{ servers: RegistryEntry[] }> {
    const base = this.o.registryUrl ?? REGISTRY_URL;
    if (typeof q === 'string' && q.trim()) return searchRegistry(q, this.o.policy, base);
    if (q !== null && q !== undefined && typeof q !== 'string') throw new ApiError(400, 'bad_request', 'q must be text.');
    if (this.firstList && this.now() - this.firstList.at < Mcp.FIRST_LIST_MS) return { servers: this.firstList.servers };
    this.firstLoading ??= searchRegistry(null, this.o.policy, base)
      .then((r) => { this.firstList = { at: this.now(), servers: r.servers }; return r; })
      .catch((err) => { console.error(`the MCP registry could not be reached: ${(err as Error)?.message}`); return { servers: [] }; })
      .finally(() => { this.firstLoading = null; });
    return this.firstLoading;
  }

  // ---- the full server, with its secrets: only for a check or a turn ---------------------------
  private async full(name: string): Promise<{ entry: McpEntry; server: McpServer }> {
    const builtin = (await this.builtins()).find((b) => b.name === name);
    let entry = this.store.getMcp(name);
    if (builtin) {
      if (!entry) { this.store.putMcp(this.namesOnly(builtin), false, 'builtin'); entry = this.store.getMcp(name)!; }
      return { entry, server: builtin };
    }
    if (!entry) throw new ApiError(404, 'not_found', 'No such MCP server.');
    return { entry, server: this.fromEntry(entry) };
  }

  // The configuration of exactly this entry at this revision, with the values saved for it.
  private fromEntry(entry: McpEntry): McpServer {
    const sec = this.secrets(entry.server.name, entry);
    const server: McpServer = { ...entry.server };
    if (server.env) server.env = Object.fromEntries(Object.keys(server.env).map((k) => [k, sec.env[k] ?? '']));
    if (server.headers) server.headers = Object.fromEntries(Object.keys(server.headers).map((k) => [k, sec.headers[k] ?? '']));
    return server;
  }

  // A valid access token for exactly this entry, refreshed when it runs out within two minutes; null when a
  // new sign-in is needed. A refresh that comes back after the entry changed is dropped, not written.
  private async token(name: string, e: McpEntry): Promise<string | null | undefined> {
    const rec = this.oauthRecord(name, e);
    if (!rec) return existsPrivate(this.oauthFile(name)) && e.server.url ? null : undefined;
    if (!rec.tokens) return null;
    if (rec.tokens.expiresAt === null || rec.tokens.expiresAt - this.now() > REFRESH_EARLY_MS) return rec.tokens.accessToken;
    try {
      const tokens = await this.oauth.refresh(rec);
      if (!sameBind(bindOf(e), this.store.getMcp(name))) return null;
      this.saveOauth(name, e, { ...rec, tokens });
      return tokens.accessToken;
    } catch {
      if (sameBind(bindOf(e), this.store.getMcp(name))) this.saveOauth(name, e, { ...rec, tokens: null });
      return null;
    }
  }

  // ---- check ----------------------------------------------------------------------------------
  // Everything is written only for the connection and revision the check started with.
  async check(name: string): Promise<McpInfo> {
    const { server, entry } = await this.full(name);
    const set = (state: McpEntry['state'], detail: string | null, tools?: McpInfo['tools']) =>
      this.store.setMcpCheckIf(name, entry.conn, entry.rev, state, detail, tools);
    try {
      let tools: McpInfo['tools'];
      if (server.url) {
        const headers = { ...(server.headers ?? {}) };
        const tok = await this.token(name, entry);
        if (tok === null) { set('needs_login', 'Sign in to this server once; it is then used by all three AIs.'); return this.get(name); }
        if (!sameBind(bindOf(entry), this.store.getMcp(name))) return this.get(name);
        if (tok) headers.authorization = `Bearer ${tok}`;
        const r = await this.httpTools(server.url, headers);
        if ('needsLogin' in r) {
          set('needs_login', 'Sign in to this server once; it is then used by all three AIs.');
          return this.get(name);
        }
        tools = r.tools;
      } else {
        if (entry.kind === 'builtin' && notInstalled(name)) { set('failed', 'Not installed on this server.', []); return this.get(name); }
        tools = await this.stdioTools(server);
      }
      set('ready', null, tools);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : String((err as Error)?.message ?? err);
      set('failed', msg.slice(0, 500), []);
    }
    return this.get(name);
  }

  private cleanTools(list: unknown): McpInfo['tools'] {
    if (!Array.isArray(list)) return [];
    return list.slice(0, MAX_TOOLS).filter((t) => t && typeof t.name === 'string')
      .map((t) => ({ name: String(t.name).slice(0, 200), description: typeof t.description === 'string' ? t.description.slice(0, 500) : '' }));
  }

  // Streamable HTTP: initialize, initialized, tools/list. The answer may be JSON or an SSE stream.
  async httpTools(url: string, headers: Record<string, string>): Promise<{ tools: McpInfo['tools'] } | { needsLogin: true; www: string | string[] | undefined }> {
    let session: string | null = null;
    const call = async (id: number | null, method: string, params: unknown) => {
      const msg = id === null ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params };
      const h: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers };
      if (session) { h['mcp-session-id'] = session; h['mcp-protocol-version'] = PROTOCOL; }
      const r = await safeFetch(url, {
        method: 'POST', headers: h, body: JSON.stringify(msg), maxBytes: 2 * 1024 * 1024, timeoutMs: 20_000,
        stopWhen: id === null ? undefined : (b) => sseFind(b.toString('utf8'), id) !== undefined,
      }, this.o.policy);
      return r;
    };
    const init = await call(1, 'initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'aiws-runner', version: '1' } });
    if (init.status === 401) return { needsLogin: true, www: init.headers['www-authenticate'] };
    if (init.status !== 200) throw new ApiError(502, 'mcp_http', `The server answered ${init.status}.`);
    const sid = init.headers['mcp-session-id'];
    if (typeof sid === 'string' && /^[\x21-\x7e]{1,200}$/.test(sid)) session = sid;
    const initAnswer = answerOf(init, 1);
    if (!initAnswer || initAnswer.error) throw new ApiError(502, 'mcp_http', `initialize failed: ${initAnswer?.error?.message ?? 'no answer'}`);
    await call(null, 'notifications/initialized', {});
    const tools: unknown[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const r = await call(2 + page, 'tools/list', cursor ? { cursor } : {});
      if (r.status === 401) return { needsLogin: true, www: r.headers['www-authenticate'] };
      const a = answerOf(r, 2 + page);
      if (!a || a.error) throw new ApiError(502, 'mcp_http', `tools/list failed: ${a?.error?.message ?? 'no answer'}`);
      tools.push(...(Array.isArray(a.result?.tools) ? a.result.tools : []));
      cursor = typeof a.result?.nextCursor === 'string' ? a.result.nextCursor : undefined;
      if (!cursor || tools.length >= MAX_TOOLS) break;
    }
    return { tools: this.cleanTools(tools) };
  }

  // stdio: started exactly as a turn would start it (mcp-catalog.ts: same box, limiter, cache), in a scratch folder.
  private async stdioTools(server: McpServer): Promise<McpInfo['tools']> {
    const cwd = join(this.dir, `check-${randomUUID()}`);
    mkdirSync(cwd, { mode: 0o700 });
    if (this.closed) throw new ApiError(503, 'shutting_down', 'The runner is shutting down.');
    const conn = startMcpServer(server, {
      stateDir: this.o.stateDir, boxed: this.launcher === bwrapLauncher, home: this.o.home, launcher: this.launcher, cwd,
    });
    this.openConns.add(conn);
    const timeout = this.o.checkTimeoutMs ?? 180_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = (async () => {
        const init = await conn.initialize();
        if (!init || typeof init !== 'object') throw new ApiError(502, 'mcp', 'initialize gave no answer.');
        return this.cleanTools(await conn.listTools());
      })();
      const ended = conn.exited.then((e) => {
        const last = conn.stderr().trim().split('\n').pop()?.slice(0, 200);
        throw new ApiError(502, 'exited', `It stopped (exit ${e.code ?? e.signal})${last ? ': ' + last : ''}.`);
      });
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ApiError(504, 'timeout', `It did not answer within ${Math.round(timeout / 1000)} s.`)), timeout); });
      return await Promise.race([work, ended, late]);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      const last = conn.stderr().trim().split('\n').pop()?.slice(0, 200);
      throw new ApiError(502, 'mcp', `${(err as Error)?.message ?? err}${last ? ` (${last})` : ''}`);
    } finally {
      clearTimeout(timer);
      const closing = conn.close().finally(() => {
        this.openConns.delete(conn);
        try { rmSync(cwd, { recursive: true, force: true }); } catch { /* gone */ }
      });
      this.running.add(closing);
      closing.finally(() => this.running.delete(closing));
    }
  }

  // ---- sign-in --------------------------------------------------------------------------------
  async login(name: string, body: any): Promise<{ url: string }> {
    const { server, entry } = await this.full(name);
    if (!server.url) throw new ApiError(400, 'not_remote', 'Only servers with a url sign in.');
    // Ask once without a token: the 401 says where the metadata is.
    let www: string | string[] | undefined;
    try {
      const r = await safeFetch(server.url, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(server.headers ?? {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'aiws-runner', version: '1' } } }),
        maxBytes: 64 * 1024, timeoutMs: 15_000, stopWhen: () => true,
      }, this.o.policy);
      www = r.headers['www-authenticate'];
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'blocked_url' || err.code === 'bad_url')) throw err;
    }
    return this.oauth.start(name, server.url, body?.returnUrl, www, this.oauthRecord(name, entry), { ...bindOf(entry), url: server.url });
  }

  // The login is for one connection at one revision and one address: if that changed meanwhile, the code
  // is not exchanged and nothing is written or sent.
  async finishLogin(body: any): Promise<McpInfo> {
    const stale = () => new ApiError(409, 'changed', 'That MCP server was changed or removed while signing in. Sign in again.');
    const still = (b: any) => {
      const e = this.store.getMcp(b?.name ?? '');
      return !!e && sameBind(b, e) && e.server.url === b.url ? e : null;
    };
    const { name, record, bind } = await this.oauth.finish(body, (p) => { if (!still({ ...(p.bind as object), name: p.name })) throw stale(); });
    const e = still({ ...(bind as object), name });
    if (!e) throw stale();
    this.saveOauth(name, e, record);
    return this.check(name);
  }

  // ---- for a turn -----------------------------------------------------------------------------
  // Only entries that are switched on AND checked ready, with their values filled in. A remote one is
  // checked against the network rules again now, and one whose sign-in cannot be refreshed is left out;
  // the turn goes on and says what was left out.
  async forTurn(): Promise<{ servers: McpServer[]; notes: string[] }> {
    const servers: McpServer[] = [];
    const notes: string[] = [];
    const builtins = new Map((await this.builtins()).map((b) => [b.name, b]));
    for (const e of this.store.listMcp()) {
      if (!e.enabled) continue;
      const name = e.server.name;
      if (e.kind === 'builtin' && !builtins.has(name)) continue;
      if (e.state !== 'ready') {
        notes.push(e.state === 'needs_login'
          ? `The MCP server "${name}" was left out: it needs a new sign-in.`
          : `The MCP server "${name}" was left out: it has not passed its check.`);
        continue;
      }
      if (builtins.has(name)) {
        if (notInstalled(name)) { notes.push(`The MCP server "${name}" was left out: it is not installed on this server.`); continue; }
        servers.push(builtins.get(name)!); continue;
      }
      // Readiness, configuration and values all come from this one reading of the entry.
      const entry = e;
      const server = this.fromEntry(entry);
      if (server.url) {
        try { await checkUrl(server.url, this.o.policy); } catch (err) {
          notes.push(`The MCP server "${name}" was left out: ${(err as Error).message}`);
          continue;
        }
        const tok = await this.token(name, entry);
        if (tok === null) {
          this.store.setMcpCheckIf(name, entry.conn, entry.rev, 'needs_login', 'The sign-in ran out; sign in again.');
          notes.push(`The MCP server "${name}" was left out: it needs a new sign-in.`);
          continue;
        }
        if (tok) server.headers = { ...(server.headers ?? {}), Authorization: `Bearer ${tok}` };
      }
      // Still the same entry, still ready, still on, right before it is handed over.
      const now = this.store.getMcp(name);
      if (!now || !sameBind(bindOf(entry), now) || now.state !== 'ready' || !now.enabled) {
        notes.push(`The MCP server "${name}" was left out: it changed while this answer was being prepared.`);
        continue;
      }
      servers.push(server);
    }
    return { servers, notes };
  }
}

function existsPrivate(path: string): boolean {
  try { readFileSync(path); return true; } catch { return false; }
}

// ---- JSON-RPC answers over HTTP ---------------------------------------------------------------
function sseFind(text: string, id: number): any {
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
    if (!data) continue;
    try { const m = JSON.parse(data); if (m?.id === id) return m; } catch { /* partial */ }
  }
  return undefined;
}

function answerOf(r: { headers: Record<string, any>; body: Buffer }, id: number): any {
  const text = r.body.toString('utf8');
  if (String(r.headers['content-type'] ?? '').includes('text/event-stream')) return sseFind(text, id);
  try {
    const j = JSON.parse(text);
    if (Array.isArray(j)) return j.find((m) => m?.id === id);
    return j?.id === id ? j : undefined;
  } catch { return undefined; }
}

