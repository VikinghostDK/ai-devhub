// A fake `claude -p --input-format stream-json --output-format stream-json`.
//   node fake-claude.ts <scenario.ndjson> <log.ndjson> [claude's own arguments...]
// Steps:  {"dir":">","type":"user"}       wait for a stdin line of that type (control_request for stop)
//                                            a user line with a uuid is repeated when it is read (--replay-user-messages)
//         {"dir":"<","m":{...}}           print it
// cancel_async_message is answered by itself: cancelled when the line was not read yet.
//         {"dir":"gate","tool_name","input","tool_use_id"}  ask the real gate-mcp server named in --mcp-config
//         err / raw / rawpart / sleep / exit / hang as in fake-rpc.ts
// The log gets {"argv":[...]}, every stdin line, and {"gate":<the answer text>}.
import fs from 'node:fs';
import readline from 'node:readline';
import { spawn, type ChildProcess } from 'node:child_process';

const [scenario, logFile, ...args] = process.argv.slice(2);
const steps = fs.readFileSync(scenario, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const log = (m: unknown) => fs.appendFileSync(logFile, JSON.stringify(m) + '\n');
log({ argv: args });

const queue: any[] = [];
let wake: (() => void) | null = null;
let closed = false;
readline.createInterface({ input: process.stdin }).on('line', l => { let m: any; try { m = JSON.parse(l); } catch { return; } log(m);
  if (m.request?.subtype === 'cancel_async_message') {
    const i = queue.findIndex(q => q.uuid === m.request.message_uuid);
    if (i >= 0) queue.splice(i, 1);
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { cancelled: i >= 0, message_uuid: m.request.message_uuid } } }) + '\n');
    return;
  }
  queue.push(m); wake?.(); }).on('close', () => { closed = true; wake?.(); });
const next = async () => { while (!queue.length) { if (closed) process.exit(0); await new Promise<void>(r => { wake = r; }); wake = null; } return queue.shift(); };

// Read at start, as claude does: the runner empties the file once claude says it has started.
const rawCfg = args[args.indexOf('--mcp-config') + 1] ?? '{}';
const MCP_CONFIG = JSON.parse(rawCfg.trim().startsWith('{') ? rawCfg : fs.readFileSync(rawCfg, 'utf8'));
log({ mcpConfig: MCP_CONFIG });
let gate: { p: ChildProcess; ask(m: unknown): Promise<any> } | null = null;
function startGate() {
  const cfg = MCP_CONFIG.mcpServers.aiws_gate;
  const p = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map<number, (m: any) => void>();
  readline.createInterface({ input: p.stdout! }).on('line', l => { const m = JSON.parse(l); waiting.get(m.id)?.(m); waiting.delete(m.id); });
  let id = 0;
  const ask = (m: any) => new Promise<any>(r => { const i = ++id; waiting.set(i, r); p.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: i, ...m }) + '\n'); });
  return { p, ask };
}

for (const s of steps) {
  switch (s.dir) {
    case '>': for (;;) {
      if (s.type === 'control_request') { // user lines stay unread
        const i = queue.findIndex(q => q.type === s.type);
        if (i >= 0) { queue.splice(i, 1); break; }
        if (closed) process.exit(0);
        await new Promise<void>(r => { wake = r; }); wake = null;
        continue;
      }
      const m = await next();
      if (m.type === 'user' && m.uuid) process.stdout.write(JSON.stringify({ type: 'user', uuid: m.uuid, message: m.message, isReplay: true }) + '\n');
      if (!s.type || m.type === s.type) break;
    } break;
    case '<': process.stdout.write(JSON.stringify(s.m) + '\n'); break;
    case 'gate': {
      if (!gate) {
        gate = startGate();
        await gate.ask({ method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '0' } } });
        gate.p.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
        const list = await gate.ask({ method: 'tools/list' });
        log({ tools: list.result.tools.map((t: any) => t.name) });
      }
      const r = await gate.ask({ method: 'tools/call', params: { name: 'approve', arguments: { tool_name: s.tool_name, input: s.input, tool_use_id: s.tool_use_id } } });
      log({ gate: r.result?.content?.[0]?.text ?? r.error });
      break;
    }
    case 'err': process.stderr.write(s.text); break;
    case 'raw': process.stdout.write(s.l + '\n'); break;
    case 'rawpart': process.stdout.write(s.l); break;
    case 'sleep': await new Promise(r => setTimeout(r, s.ms)); break;
    case 'exit': gate?.p.kill(); process.stdout.write('', () => process.exit(s.code ?? 0)); await new Promise(() => {}); break;
    case 'hang': await new Promise(() => {}); break;
  }
}
for (;;) { await next(); }
