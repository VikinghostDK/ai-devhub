// Claude's approval channel, runner side. One unix socket per turn, in a folder only the runner
// can enter, bound into that turn's box. gate-mcp.ts (inside the box) sends questions over it; the
// runner answers them after asking the person. The socket carries questions in and answers out:
// nothing that arrives on it is ever taken as an answer.
//
//   in:  {"id":1,"tool_name":"Bash","input":{...},"tool_use_id":"toolu_..."}\n
//   out: {"id":1,"behavior":"allow"}\n   or   {"id":1,"behavior":"deny","message":"..."}\n
import net from 'node:net';
import fs from 'node:fs';

export const GATE_MAX_LINE = 16 * 1024 * 1024;
export const GATE_MAX_OPEN = 64;            // questions waiting at once, per turn

export interface GateAsk { toolName: string; input: Record<string, unknown>; toolUseId: string | null }
export interface GateAnswer { allow: boolean; message?: string }
export interface Gate { socketPath: string; close(): void }

export function openGate(socketPath: string, onAsk: (ask: GateAsk) => Promise<GateAnswer>): Promise<Gate> {
  try { fs.unlinkSync(socketPath); } catch { /* not there */ }
  const conns = new Set<net.Socket>();
  let open = 0;
  const server = net.createServer(sock => {
    conns.add(sock);
    sock.on('close', () => conns.delete(sock));
    sock.on('error', () => sock.destroy());
    sock.setEncoding('utf8');
    let buf = '';
    const reply = (m: Record<string, unknown>) => { if (!sock.destroyed) sock.write(JSON.stringify(m) + '\n'); };
    sock.on('data', (chunk: string) => {
      buf += chunk;
      if (buf.length > GATE_MAX_LINE) { sock.destroy(); return; }
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        let m: any;
        try { m = JSON.parse(line); } catch { continue; }
        if (!m || typeof m !== 'object' || (typeof m.id !== 'number' && typeof m.id !== 'string')) continue;
        if (typeof m.tool_name !== 'string') { reply({ id: m.id, behavior: 'deny', message: 'Malformed approval request.' }); continue; }
        if (open >= GATE_MAX_OPEN) { reply({ id: m.id, behavior: 'deny', message: 'Too many approval requests at once.' }); continue; }
        open++;
        const input = m.input && typeof m.input === 'object' && !Array.isArray(m.input) ? m.input : {};
        Promise.resolve().then(() => onAsk({ toolName: m.tool_name, input, toolUseId: typeof m.tool_use_id === 'string' ? m.tool_use_id : null }))
          .then(a => a, () => ({ allow: false, message: 'The approval could not be asked.' }))
          .then(a => { open--; reply(a.allow ? { id: m.id, behavior: 'allow' } : { id: m.id, behavior: 'deny', message: a.message || 'The user declined this action.' }); });
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      try { fs.chmodSync(socketPath, 0o600); } catch { /* the folder is 0700 anyway */ }
      resolve({
        socketPath,
        close() {
          for (const c of conns) c.destroy();
          server.close();
          try { fs.unlinkSync(socketPath); } catch { /* gone */ }
        },
      });
    });
  });
}
