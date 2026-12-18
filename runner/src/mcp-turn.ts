// The stdio MCP servers of one turn, started by the runner instead of inside the AI's box.
//
// For each stdio server the runner opens a unix socket in the turn's own folder; the CLI gets a server entry
// that runs mcp-relay.ts with that socket, and nothing else: no command, no environment, no secrets. Each
// connection starts the real server the way mcp-catalog.ts's startMcpServer does: a box built by the runner's
// launcher with the working folder (writable only when the turn is), that entry's own download cache, the
// limiter and the catalogue's folders; the limiter then builds the server's own inner box. So the AI's box
// never shows any MCP cache or any MCP secret, and an MCP server never shows the AI's box.
// HTTP servers are passed on unchanged.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import type { McpServer } from './contract.ts';
import type { Bind, Launcher, SandboxOptions } from './sandbox.ts';
import { mcpForTurn } from './mcp-catalog.ts';

export const RELAY_SCRIPT = fileURLToPath(new URL('./mcp-relay.ts', import.meta.url));
export const RELAY_IN_BOX = '/run/aiws/mcp-relay.ts';
const SOCKETS_IN_BOX = '/run/aiws/mcp';

export interface TurnMcpOptions {
  stateDir: string; home: string; launcher: Launcher; boxed: boolean;
  turnDir: string;      // the runner's folder for this turn: the sockets live here
  cwd: string; writable: boolean;
  shield?: { binds: Bind[]; cover?: Bind[]; env: Record<string, string> }; // the project shield of the AI's own box, the same here
}

export interface TurnMcp { servers: McpServer[]; binds: Bind[]; close(): void }

// Limits per turn: a program may reconnect, but cannot start servers without end.
export const MCP_CONNS_AT_ONCE = 2;   // per server socket
export const MCP_CONNS_PER_TURN = 16; // all servers of the turn together

export async function openTurnMcp(list: McpServer[], o: TurnMcpOptions): Promise<TurnMcp> {
  list = list.filter(s => !/^aiws/i.test(s.name)); // names of our own servers (the gate, the colleague tool) cannot be taken
  const stdio = list.filter(s => !s.url && s.command);
  if (!stdio.length) return { servers: list, binds: [], close() {} };
  const dir = path.join(o.turnDir, 'mcp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const listeners: net.Server[] = [];
  const children = new Set<ChildProcess>();
  const binds: Bind[] = [];
  if (o.boxed) binds.push({ src: RELAY_SCRIPT, dest: RELAY_IN_BOX, mode: 'ro' });
  const servers: McpServer[] = [];
  let i = 0;
  let started = 0;
  for (const s of list) {
    if (s.url || !s.command) { servers.push(s); continue; }
    const n = ++i;
    const host = process.platform === 'win32' ? `\\\\.\\pipe\\aiws-mcp-${process.pid}-${Date.now().toString(36)}-${n}` : path.join(dir, `${n}.sock`);
    const inBox = o.boxed ? `${SOCKETS_IN_BOX}/${n}.sock` : host;
    let open = 0;
    const srv = net.createServer(conn => {
      if (open >= MCP_CONNS_AT_ONCE || started >= MCP_CONNS_PER_TURN) { conn.destroy(); return; }
      open++; started++;
      conn.on('close', () => { open--; });
      const m = mcpForTurn([s], { stateDir: o.stateDir, boxed: o.boxed });
      const w = m.servers[0];
      const box: SandboxOptions = { cwd: o.cwd, writable: o.writable, home: o.home, binds: m.binds, env: { ...(w.env ?? {}), ...(o.shield?.env ?? {}) }, over: o.shield?.binds ?? [], cover: o.shield?.cover ?? [] };
      let child: ChildProcess;
      try { child = o.launcher([w.command!, ...(w.args ?? [])], box); } catch { conn.destroy(); return; }
      children.add(child);
      child.stderr?.resume();
      child.stdin?.on('error', () => {});
      child.on('error', () => conn.destroy());
      child.on('close', () => { children.delete(child); conn.end(); });
      conn.on('error', () => {});
      conn.pipe(child.stdin!);
      child.stdout!.pipe(conn);
      conn.on('close', () => { try { child.stdin?.end(); } catch { /* gone */ } setTimeout(() => { if (children.has(child)) child.kill('SIGKILL'); }, 3000).unref(); });
    });
    await new Promise<void>((resolve, reject) => { srv.once('error', reject); srv.listen(host, () => { srv.off('error', reject); resolve(); }); });
    if (process.platform !== 'win32') { try { fs.chmodSync(host, 0o600); } catch { /* the folder is 0700 */ } }
    listeners.push(srv);
    if (o.boxed) binds.push({ src: host, dest: inBox, mode: 'rw' });
    servers.push({ name: s.name, command: o.boxed ? 'node' : process.execPath, args: [o.boxed ? RELAY_IN_BOX : RELAY_SCRIPT, inBox] });
  }
  return {
    servers, binds,
    close() {
      for (const l of listeners) l.close();
      for (const c of children) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
