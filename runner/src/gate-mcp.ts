// Claude's --permission-prompt-tool: a stdio MCP server that runs inside the box. Each tool call
// is one question, passed to the runner over the turn's socket (AIWS_GATE_SOCKET); the runner's
// reply becomes the answer Claude Code expects: one text block holding
//   {"behavior":"allow"}   or   {"behavior":"deny","message":"..."}
// No imports beyond node:net and node:readline, so it runs from a single bound file.
import net from 'node:net';
import readline from 'node:readline';

const SOCKET = process.env.AIWS_GATE_SOCKET || '/run/aiws/gate.sock';
const TOOL = 'approve';

const send = (m: Record<string, unknown>) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const text = (o: Record<string, unknown>) => ({ content: [{ type: 'text', text: JSON.stringify(o) }] });
const deny = (message: string) => text({ behavior: 'deny', message });

let conn: net.Socket | null = null;
let seq = 0;
const waiting = new Map<number, (r: any) => void>();

function socket(): Promise<net.Socket> {
  if (conn && !conn.destroyed) return Promise.resolve(conn);
  return new Promise((resolve, reject) => {
    const c = net.createConnection(SOCKET);
    c.setEncoding('utf8');
    let buf = '';
    c.on('data', (d: string) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        try { const m = JSON.parse(line); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } } catch { /* ignore */ }
      }
    });
    const fail = () => { conn = null; for (const [id, w] of waiting) { waiting.delete(id); w({ behavior: 'deny', message: 'The approval channel closed.' }); } };
    c.on('close', fail);
    c.on('error', e => { fail(); reject(e); });
    c.on('connect', () => { conn = c; resolve(c); });
  });
}

async function ask(args: any): Promise<unknown> {
  const toolName = args?.tool_name ?? args?.toolName;
  const input = args?.input ?? args?.tool_input ?? {};
  const toolUseId = args?.tool_use_id ?? args?.toolUseId ?? null;
  if (typeof toolName !== 'string') return deny('Malformed permission request.');
  let c: net.Socket;
  try { c = await socket(); } catch { return deny('The approval channel is not available.'); }
  const id = ++seq;
  const answer: any = await new Promise(r => { waiting.set(id, r); c.write(JSON.stringify({ id, tool_name: toolName, input, tool_use_id: toolUseId }) + '\n'); });
  return answer?.behavior === 'allow' ? text({ behavior: 'allow' }) : deny(String(answer?.message || 'The user declined this action.'));
}

readline.createInterface({ input: process.stdin }).on('line', async line => {
  let m: any;
  try { m = JSON.parse(line); } catch { return; }
  if (!m || typeof m.method !== 'string') return;
  const id = m.id;
  const isReq = typeof id === 'number' || typeof id === 'string';
  switch (m.method) {
    case 'initialize':
      send({ id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'aiws-gate', version: '1' } } });
      return;
    case 'ping': if (isReq) send({ id, result: {} }); return;
    case 'tools/list':
      send({ id, result: { tools: [{
        name: TOOL,
        description: 'Asks the person running this workspace whether a tool call may run.',
        inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } }, required: ['tool_name', 'input'] },
      }] } });
      return;
    case 'tools/call':
      if (m.params?.name !== TOOL) { send({ id, error: { code: -32602, message: `unknown tool ${m.params?.name}` } }); return; }
      send({ id, result: await ask(m.params?.arguments) });
      return;
    default:
      if (isReq) send({ id, error: { code: -32601, message: `${m.method} not supported` } });
  }
});
process.stdin.on('end', () => process.exit(0));
