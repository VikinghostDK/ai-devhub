// Other servers the AIs can work on. Every field ends up in an ssh config, so each is checked
// against a strict pattern; the owner's note goes only into the AI's instructions, never into a config.
// One ed25519 key per server in $AIWS_HOME/data/ssh/<name> (0600). It is never returned, logged or
// put in the sandbox: the adapters hand it to an ssh-agent made for the turn.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import type { Server, ServerAccess } from './contract.ts';
import { ApiError } from './files.ts';
import type { Store, StoredServer } from './store.ts';

export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
export const HOST_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);
export const USER_RE = /^[a-z_][a-z0-9_.-]{0,31}$/i;
const FP_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
const KEY_TYPES = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'];
const NOTE_MAX = 2000;
export const DEFAULT_ALLOW = ['sudo', '-n', '/usr/local/sbin/aiws-allow'];

export function isPrivateV4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function fingerprintOf(keyB64: string): string {
  return 'SHA256:' + createHash('sha256').update(Buffer.from(keyB64, 'base64')).digest('base64').replace(/=+$/, '');
}

function checkName(v: unknown): string {
  if (typeof v !== 'string' || !NAME_RE.test(v)) throw new ApiError(400, 'bad_name', 'Server names are 1 to 32 of a-z, 0-9 and "-", not starting with "-".');
  return v;
}
function checkHost(v: unknown): string {
  if (typeof v !== 'string' || v.length > 253 || !(isIPv4(v) || (HOST_RE.test(v) && !/^\d+(\.\d+)*$/.test(v)))) {
    throw new ApiError(400, 'bad_host', 'The host must be a host name or an IPv4 address.');
  }
  return v.toLowerCase();
}
function checkPort(v: unknown): number {
  if (v === undefined || v === null) return 22;
  if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 65535) throw new ApiError(400, 'bad_port', 'The port must be 1 to 65535.');
  return v as number;
}
function checkUser(v: unknown): string {
  if (typeof v !== 'string' || !USER_RE.test(v)) throw new ApiError(400, 'bad_user', 'The user must be a plain user name.');
  return v;
}
function checkNote(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string' || v.length > NOTE_MAX) throw new ApiError(400, 'bad_note', `The note is text of up to ${NOTE_MAX} characters.`);
  return v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').toWellFormed();
}

// A value that goes into an ssh config: checked once more right before it is written.
function cfgValue(v: string, re = /^[A-Za-z0-9._:\-\[\]]+$/): string {
  if (!re.test(v)) throw new Error(`refusing to write ${JSON.stringify(v)} into an ssh config`);
  return v;
}
function cfgPath(p: string): string {
  if (/["%\r\n\0]/.test(p)) throw new Error('refusing a path with quotes, % or line breaks in an ssh config');
  return `"${p.replace(/\\/g, '/')}"`;
}

interface CmdResult { code: number | null; stdout: string; stderr: string }

function run(cmd: string, args: string[], timeoutMs = 30_000): Promise<CmdResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      resolve({ code: null, stdout: '', stderr: String((err as Error).message) });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (d) => { if (stdout.length < 1 << 20) stdout += d; });
    child.stderr!.on('data', (d) => { if (stderr.length < 1 << 16) stderr += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: null, stdout, stderr: stderr + String(err.message) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

function firstLine(s: string): string {
  return (s.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('**')) ?? '').slice(0, 200);
}

export interface ServersOptions {
  store: Store;
  home: string;
  category: string;
  allowCmd?: string[];                          // the root helper; tests use a fake
  resolve?: (host: string) => Promise<string>;  // host name -> IPv4
  ownAddresses?: () => string[];                // this machine's IPv4 addresses (default: from its interfaces)
  retryMs?: number;                             // how often pending closes are tried again (10 min)
  now?: () => number;
}

export class Servers {
  store: Store;
  category: string;
  sshDir: string;
  allowCmd: string[];
  resolveHost: (host: string) => Promise<string>;
  ownAddresses: () => string[];
  settled: Promise<void>;
  retryTimer: ReturnType<typeof setInterval>;
  now: () => number;
  private checking = new Set<string>();

  constructor(o: ServersOptions) {
    this.store = o.store;
    this.category = o.category;
    this.sshDir = join(o.home, 'data', 'ssh');
    this.allowCmd = o.allowCmd ?? DEFAULT_ALLOW;
    this.resolveHost = o.resolve ?? (async (h) => (isIPv4(h) ? h : (await lookup(h, { family: 4 })).address));
    this.ownAddresses = o.ownAddresses ?? (() => Object.values(networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4').map((i) => i!.address));
    this.now = o.now ?? Date.now;
    mkdirSync(this.sshDir, { recursive: true, mode: 0o700 });
    this.settled = this.settleAll().catch((err) => console.error(`settling firewall openings failed: ${(err as Error).message}`));
    this.retryTimer = setInterval(() => { this.retryPendingCloses().catch(() => {}); }, o.retryMs ?? 10 * 60 * 1000);
    this.retryTimer.unref();
  }

  close(): void { clearInterval(this.retryTimer); }

  keyFile(name: string): string { return join(this.sshDir, checkName(name)); }

  out(s: StoredServer): Server {
    return {
      name: s.name, host: s.host, port: s.port, user: s.user, jump: s.jump, note: s.note, publicKey: s.publicKey,
      fingerprint: s.fingerprint, state: s.state, detail: s.detail,
      // Only when a pinned key no longer matches: what the server shows now, beside the pinned one.
      offered: s.state === 'failed' && s.hostKeys.length > 0 && s.scanned ? s.scanned.fingerprint : null,
    };
  }

  list(): { servers: Server[] } {
    return { servers: this.store.listServers().map((s) => this.out(s)) };
  }

  private get(name: string): StoredServer {
    const s = typeof name === 'string' && NAME_RE.test(name) ? this.store.getServer(name) : null;
    if (!s) throw new ApiError(404, 'not_found', 'No such server.');
    return s;
  }

  private checkJump(name: string, v: unknown): string | null {
    if (v === undefined || v === null || v === '') return null;
    const jump = checkName(v);
    if (jump === name) throw new ApiError(400, 'bad_jump', 'A server cannot go through itself.');
    let cur: string | null = jump;
    for (let i = 0; cur; i++) {
      const s = this.store.getServer(cur);
      if (!s) throw new ApiError(400, 'bad_jump', `There is no server called "${cur}".`);
      if (s.jump === name || i > 8) throw new ApiError(400, 'bad_jump', 'Those servers would go through each other in a circle.');
      cur = s.jump;
    }
    return jump;
  }

  async create(body: any): Promise<Server> {
    const name = checkName(body?.name);
    const s: StoredServer = {
      name, host: checkHost(body?.host), port: checkPort(body?.port), user: checkUser(body?.user),
      jump: null, note: checkNote(body?.note), publicKey: '', fingerprint: null, hostKeys: [], scanned: null,
      state: 'new', detail: 'Add the public key on the server, then check it.', address: null, opened: null, createdAt: this.now(),
    };
    s.jump = this.checkJump(name, body?.jump);
    if (this.store.getServer(name)) throw new ApiError(409, 'exists', 'A server with that name exists.');
    s.publicKey = await this.makeKey(name);
    this.store.putServer(s);
    return this.out(s);
  }

  private async makeKey(name: string): Promise<string> {
    const file = this.keyFile(name);
    rmSync(file, { force: true });
    rmSync(file + '.pub', { force: true });
    const r = await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', `aiws-${cfgValue(this.category)}-${name}`, '-f', file]);
    if (r.code !== 0 || !existsSync(file)) throw new ApiError(500, 'keygen', `ssh-keygen failed: ${firstLine(r.stderr)}`);
    chmodSync(file, 0o600);
    return readFileSync(file + '.pub', 'utf8').trim();
  }

  async patch(name: string, body: any): Promise<Server> {
    const s = this.get(name);
    body = body ?? {};
    const next = { ...s };
    if (body.host !== undefined) next.host = checkHost(body.host);
    if (body.port !== undefined) next.port = checkPort(body.port);
    if (body.user !== undefined) next.user = checkUser(body.user);
    if (body.note !== undefined) next.note = checkNote(body.note);
    if (body.jump !== undefined) next.jump = this.checkJump(name, body.jump);
    const moved = next.host !== s.host || next.port !== s.port || next.jump !== s.jump;
    if (moved) {
      Object.assign(next, { hostKeys: [], fingerprint: null, scanned: null, address: null, opened: null, state: 'new', detail: 'The address changed; check it again.' });
    } else if (next.user !== s.user) {
      Object.assign(next, { state: 'new', detail: 'Check again to sign in as the new user.', scanned: null });
    }
    this.store.putServer(next);
    if (moved && s.opened) await this.closeIfUnused(s.opened);
    return this.out(next);
  }

  async remove(name: string): Promise<void> {
    const s = this.get(name);
    const via = this.store.listServers().find((o) => o.jump === name);
    if (via) throw new ApiError(409, 'in_use', `"${via.name}" goes through this server. Change that first.`);
    // A running check settles its own temporary opening; removing the row under it would leave that open.
    if (this.checking.has(name)) throw new ApiError(409, 'checking', 'This server is being checked. Remove it when the check is done.');
    this.store.deleteServer(name); // also disconnects it from every conversation
    if (s.opened) await this.closeIfUnused(s.opened);
    rmSync(this.keyFile(name), { force: true });
    rmSync(this.keyFile(name) + '.pub', { force: true });
  }

  // ---- the firewall -------------------------------------------------------------------------
  private async allow(action: 'open' | 'close', ipPort: string): Promise<void> {
    const [ip, port] = ipPort.split(':');
    if (!isPrivateV4(ip) || !/^\d{1,5}$/.test(port) || (action === 'open' && this.isOwn(ip))) throw new Error(`not an address that may be opened: ${ipPort}`);
    const [cmd, ...pre] = this.allowCmd;
    const r = await run(cmd, [...pre, action, this.category, ip, port], 20_000);
    if (r.code !== 0) throw new ApiError(502, 'firewall', `The firewall could not be ${action === 'open' ? 'opened' : 'closed'} for ${ip}:${port}: ${firstLine(r.stderr) || `exit ${r.code}`}`);
  }

  // An opening counts as closed only when the helper confirmed it. Until then it stays in pending_closes and
  // is tried again at start and on a timer. One that a server uses again is no longer to be closed.
  private async closeIfUnused(ipPort: string): Promise<void> {
    if (this.inUse(ipPort)) { this.store.donePendingClose(ipPort); return; }
    this.store.addPendingClose(ipPort, this.now());
    try {
      await this.allow('close', ipPort);
      this.store.donePendingClose(ipPort);
    } catch (err) {
      console.error(`the firewall opening ${ipPort} is not closed yet; it is tried again: ${(err as Error).message}`);
    }
  }

  private inUse(ipPort: string): boolean {
    return this.store.listServers().some((o) => o.opened === ipPort || o.opening === ipPort);
  }

  async retryPendingCloses(): Promise<void> {
    for (const ipPort of this.store.pendingCloses()) await this.closeIfUnused(ipPort);
  }

  // ---- ssh config for the runner's own checks -------------------------------------------------
  private knownHostsLines(s: StoredServer, keys: string[]): string[] {
    const host = s.address ?? s.host;
    const pattern = s.port === 22 ? host : `[${host}]:${s.port}`;
    return keys.map((k) => `${cfgValue(pattern)} ${cfgValue(k, /^[a-z0-9-]+ [A-Za-z0-9+/]+=*$/)}`);
  }

  private chain(s: StoredServer): StoredServer[] {
    const out = [s];
    let cur = s;
    while (cur.jump) {
      const j = this.store.getServer(cur.jump);
      if (!j || out.includes(j) || out.length > 8) break;
      out.push(j);
      cur = j;
    }
    return out;
  }

  private writeConfig(dir: string, servers: StoredServer[]): string {
    const cfg: string[] = [];
    const known: string[] = [];
    for (const s of servers) {
      cfg.push(`Host ${cfgValue(s.name, NAME_RE)}`,
        `  HostName ${cfgValue(s.address ?? s.host)}`,
        `  Port ${s.port}`,
        `  User ${cfgValue(s.user, USER_RE)}`,
        `  IdentityFile ${cfgPath(this.keyFile(s.name))}`,
        '  IdentitiesOnly yes', '  IdentityAgent none', '  ForwardAgent no', '  BatchMode yes',
        `  UserKnownHostsFile ${cfgPath(join(dir, 'known_hosts'))}`, `  GlobalKnownHostsFile ${cfgPath(join(dir, 'no_known_hosts'))}`,
        '  StrictHostKeyChecking yes', '  UpdateHostKeys no', '  ConnectTimeout 10', '  LogLevel ERROR');
      if (s.jump) cfg.push(`  ProxyJump ${cfgValue(s.jump, NAME_RE)}`);
      known.push(...this.knownHostsLines(s, s.hostKeys));
    }
    writeFileSync(join(dir, 'config'), cfg.join('\n') + '\n', { mode: 0o600 });
    writeFileSync(join(dir, 'known_hosts'), known.join('\n') + '\n', { mode: 0o600 });
    writeFileSync(join(dir, 'no_known_hosts'), '', { mode: 0o600 });
    return join(dir, 'config');
  }

  private async withConfig<T>(servers: StoredServer[], fn: (config: string) => Promise<T>): Promise<T> {
    const dir = join(this.sshDir, `run-${randomUUID()}`);
    mkdirSync(dir, { mode: 0o700 });
    try { return await fn(this.writeConfig(dir, servers)); } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  // ---- reading the host key, confirming it, signing in -----------------------------------------
  private parseScan(out: string): { key: string; fingerprint: string } | null {
    const keys = new Map<string, string>();
    for (const line of out.split('\n')) {
      const parts = line.trim().split(/\s+/);
      // Debian's ssh-keyscan prints "# host:port SSH-2.0-…" first; the host field is "[host]:port" off port 22.
      if (parts.length < 3 || parts[0].startsWith('#')) continue;
      const [, type, b64] = parts;
      if (KEY_TYPES.includes(type) && /^[A-Za-z0-9+/]+=*$/.test(b64) && !keys.has(type)) keys.set(type, b64);
    }
    for (const type of KEY_TYPES) {
      const b64 = keys.get(type);
      if (b64) return { key: `${type} ${b64}`, fingerprint: fingerprintOf(b64) };
    }
    return null;
  }

  private async scan(s: StoredServer, address: string): Promise<{ key: string; fingerprint: string }> {
    const keyscan = ['-T', '10', '-p', String(s.port), '-t', 'ed25519,ecdsa,rsa'];
    let r: CmdResult;
    if (s.jump) {
      const jump = this.store.getServer(s.jump)!;
      // The jump server reads the key; it is itself pinned, so its answer is trusted as far as it is.
      r = await this.withConfig(this.chain(jump), (config) =>
        run('ssh', ['-F', config, cfgValue(jump.name, NAME_RE), 'ssh-keyscan', ...keyscan, cfgValue(address)]));
    } else {
      r = await run('ssh-keyscan', [...keyscan, cfgValue(address)]);
    }
    const found = this.parseScan(r.stdout);
    if (!found) throw new ApiError(502, 'no_host_key', `Could not read the server's host key: ${firstLine(r.stderr) || 'no answer'}`);
    return found;
  }

  private async signIn(s: StoredServer): Promise<{ ok: boolean; detail: string | null }> {
    // "exit" ends a session in sh, bash, PowerShell and cmd alike; "true" does not exist on Windows.
    const r = await this.withConfig(this.chain(s), (config) => run('ssh', ['-F', config, cfgValue(s.name, NAME_RE), 'exit']));
    if (r.code === 0) return { ok: true, detail: null };
    if (/IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(r.stderr)) {
      return { ok: false, detail: 'The host key no longer matches the one that was confirmed. Nothing was updated. If the change is expected, check again and confirm the new fingerprint.' };
    }
    if (/Permission denied/i.test(r.stderr)) {
      return { ok: false, detail: `The server refused the key. Add this server's public key to ~${s.user}/.ssh/authorized_keys there, then check again.` };
    }
    return { ok: false, detail: `Signing in failed: ${firstLine(r.stderr) || `exit ${r.code}`}` };
  }

  async check(name: string, body: any): Promise<Server> {
    const s = this.get(name);
    const fp = body?.fingerprint;
    if (fp !== undefined && fp !== null && (typeof fp !== 'string' || !FP_RE.test(fp))) throw new ApiError(400, 'bad_fingerprint', 'A fingerprint looks like SHA256:… (43 characters).');
    if (this.checking.has(name)) throw new ApiError(409, 'checking', 'This server is being checked already.');
    this.checking.add(name);
    try {
      const jump = s.jump ? this.store.getServer(s.jump) : null;
      if (s.jump && jump?.state !== 'ready') throw new ApiError(409, 'jump_not_ready', `Check "${s.jump}" first.`);
      // Where to connect: a private address is resolved here, opened in the firewall and pinned.
      let address = s.host;
      if (!jump) {
        let ip: string;
        try { ip = await this.resolveHost(s.host); } catch { return this.fail(s, `The name ${s.host} could not be resolved.`); }
        // Never this machine or the categories' own networks, whatever a name resolves to.
        if (this.isOwn(ip)) return this.fail(s, `${s.host} is ${ip}, an address of this machine or of its own networks. It is never opened.`);
        if (isPrivateV4(ip)) {
          address = ip;
          const want = `${ip}:${s.port}`;
          if (s.opened !== want) {
            // Only for as long as this check runs: recorded first, so a crash or restart closes it.
            s.opening = want;
            this.store.putServer(s);
            await this.allow('open', want);
          }
        }
      }
      if (s.hostKeys.length && s.address && s.address !== address) {
        // The name now points elsewhere: the old confirmation does not carry over.
        Object.assign(s, { hostKeys: [], fingerprint: null, scanned: null });
      }
      s.address = address;
      let scanned: { key: string; fingerprint: string };
      try { scanned = await this.scan(s, address); } catch (err) {
        if (err instanceof ApiError) return this.fail(s, err.message);
        throw err;
      }
      if (s.hostKeys.length) {
        if (!s.hostKeys.includes(scanned.key)) {
          // Only the owner's explicit yes replaces a pinned key: the new fingerprint, sent back.
          if (fp !== scanned.fingerprint) {
            s.scanned = scanned; // shown as "offered"; sending it back is the owner's yes
            return this.fail(s, `The server's host key changed (it now shows ${scanned.fingerprint}). It was not updated. If the change is expected, check again with that fingerprint to accept it.`);
          }
          s.hostKeys = [scanned.key];
          s.fingerprint = scanned.fingerprint;
          s.scanned = null;
        }
        s.scanned = null;
      } else {
        s.scanned = scanned;
        s.fingerprint = scanned.fingerprint;
        if (!fp) {
          s.state = 'unconfirmed';
          s.detail = 'Compare this fingerprint with the one the server itself shows, then confirm it.';
          this.store.putServer(s);
          return this.out(s);
        }
        if (fp !== scanned.fingerprint) {
          s.state = 'unconfirmed';
          s.detail = 'The confirmed fingerprint is not the one the server shows now. Nothing was pinned.';
          this.store.putServer(s);
          throw new ApiError(409, 'fingerprint_mismatch', s.detail);
        }
        s.hostKeys = [scanned.key];
        s.scanned = null;
      }
      const r = await this.signIn(s);
      s.state = r.ok ? 'ready' : 'failed';
      s.detail = r.detail;
      this.store.putServer(s);
      return this.out(s);
    } finally {
      try { await this.settleOpening(name); } finally { this.checking.delete(name); }
    }
  }

  // After a check: an opening stays only when the server is ready (host key confirmed, sign-in worked).
  // Anything else closes what was opened for it, and what it had before.
  private async settleOpening(name: string): Promise<void> {
    const cur = this.store.getServer(name);
    if (!cur) return;
    const close: string[] = [];
    if (cur.state === 'ready') {
      if (cur.opening) {
        if (cur.opened && cur.opened !== cur.opening) close.push(cur.opened);
        cur.opened = cur.opening;
      } else if (cur.opened && !cur.jump && cur.address && cur.opened !== `${cur.address}:${cur.port}`) {
        close.push(cur.opened); // it moved to an address that needs no opening
        cur.opened = null;
      }
    } else {
      if (cur.opening) close.push(cur.opening);
      if (cur.opened) close.push(cur.opened);
      cur.opened = null;
    }
    cur.opening = null;
    this.store.putServer(cur);
    for (const o of new Set(close)) {
      try { await this.closeIfUnused(o); } catch (err) { console.error(`closing ${o} failed: ${(err as Error).message}`); }
    }
  }

  // At start: openings of checks a crash interrupted, and openings of servers that are not ready, are closed.
  async settleAll(): Promise<void> {
    for (const s of this.store.listServers()) {
      if (s.opening || (s.opened && s.state !== 'ready')) await this.settleOpening(s.name);
    }
    await this.retryPendingCloses();
  }

  isOwn(ip: string): boolean {
    if (!isIPv4(ip)) return true;
    const [a, b] = ip.split('.').map(Number);
    if (a === 127 || a === 0 || (a === 169 && b === 254) || (a === 10 && b === 88)) return true;
    return this.ownAddresses().includes(ip);
  }

  private fail(s: StoredServer, detail: string): Server {
    if (s.hostKeys.length && !detail.includes('host key changed')) s.scanned = null; // offered is for a changed key only
    s.state = 'failed';
    s.detail = detail;
    this.store.putServer(s);
    return this.out(s);
  }

  // ---- for a turn ---------------------------------------------------------------------------
  // The jump servers that connected servers go through, by name: the AI can sign in to them too.
  via(names: string[]): string[] {
    const out = new Set<string>();
    for (const n of names) {
      const s = this.store.getServer(n);
      if (!s) continue;
      for (const c of this.chain(s).slice(1)) if (!names.includes(c.name)) out.add(c.name);
    }
    return [...out].sort();
  }

  // Ready servers connected to the conversation, plus the servers they go through.
  access(names: string[]): { connected: StoredServer[]; access: ServerAccess[] } {
    const connected: StoredServer[] = [];
    const all = new Map<string, StoredServer>();
    for (const n of names) {
      const s = this.store.getServer(n);
      if (!s || s.state !== 'ready') continue;
      const chain = this.chain(s);
      if (chain.some((c) => c.state !== 'ready')) continue;
      connected.push(s);
      for (const c of chain) all.set(c.name, c);
    }
    const access = [...all.values()].map((s): ServerAccess => ({
      name: s.name, host: s.address ?? s.host, port: s.port, user: s.user, jump: s.jump, note: s.note,
      keyFile: this.keyFile(s.name), hostKeys: [...s.hostKeys], // "type base64"; the adapters pin them by HostKeyAlias
    }));
    return { connected, access };
  }

  // What the AI is told. The note is quoted as the owner's words.
  describe(connected: StoredServer[], access: ServerAccess[] = []): string {
    if (!connected.length) return '';
    const lines = [
      'Servers connected to this conversation. Reach them with `ssh <name>`, `scp` and `rsync`; the key is held for you and you never see it. What you run there acts on that server for real.',
    ];
    for (const s of connected) {
      lines.push(`- ${s.name}: ${s.user}@${s.address ?? s.host}, port ${s.port}${s.jump ? `, reached through ${s.jump}` : ''}.`);
      if (s.note.trim()) {
        lines.push('  The owner\'s note about it, in the owner\'s words:');
        for (const l of s.note.split('\n')) lines.push(`  > ${l}`);
      }
    }
    // The servers the others go through are accounts in their own right: named, never hidden.
    for (const a of access) {
      if (connected.some((s) => s.name === a.name)) continue;
      lines.push(`- ${a.name}: ${a.user}@${a.host}, port ${a.port}. The servers above go through it; you can sign in to it directly as well.`);
    }
    return lines.join('\n');
  }

  signature(connected: StoredServer[]): string {
    return JSON.stringify(connected.map((s) => [s.name, s.user, s.address ?? s.host, s.port, s.jump, s.note]));
  }
}
