// A fake JSON-RPC CLI that replays a recording (the recordings in fixtures/).
//   node fake-rpc.ts <scenario.ndjson> [log.ndjson]
// Steps:  {"dir":">","m":{...}}  wait for the client to send this method (or answer this id)
//         {"dir":"<","m":{...}}  send it; a response's id is mapped onto the client's real request id
//         {"dir":"err","text"}   write to stderr
//         {"dir":"raw","l"}      write a raw line;  {"dir":"rawpart","l"} without the newline
//         {"dir":"sleep","ms"}   {"dir":"exit","code"}   {"dir":"hang"} never answer again
// A client request for another method than expected gets {} back, so adapters may ask more than the recording did.
import fs from 'node:fs';
import readline from 'node:readline';

const steps = fs.readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const logFile = process.argv[3];
const ids = new Map<unknown, unknown>(); // recorded request id -> the client's id
const queue: any[] = [];
let wake: (() => void) | null = null;
let stdinClosed = false;
let jsonrpc = false;

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', l => {
  let m: any; try { m = JSON.parse(l); } catch { return; }
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(m) + '\n');
  queue.push(m);
  wake?.();
});
rl.on('close', () => { stdinClosed = true; wake?.(); });

const out = (m: unknown) => process.stdout.write(JSON.stringify(m) + '\n');
const next = async (): Promise<any> => {
  while (!queue.length) {
    if (stdinClosed) process.exit(0);
    await new Promise<void>(r => { wake = r; });
    wake = null;
  }
  return queue.shift();
};

// Messages that arrived before the step that wants them (order between the client's answers and its
// own requests is not fixed). Unexpected requests are answered with {} at once and kept here too.
const early: any[] = [];
const answerEmpty = (m: any) => out(jsonrpc ? { jsonrpc: '2.0', id: m.id, result: {} } : { id: m.id, result: {} });
const matches = (m: any, want: any) => want.method ? m.method === want.method : (!m.method && m.id === want.id);

async function expect(want: any): Promise<void> {
  const i = early.findIndex(m => matches(m, want));
  if (i >= 0) { const [m] = early.splice(i, 1); if (want.method && want.id !== undefined && m.id !== undefined) ids.set(want.id, m.id); return; }
  for (;;) {
    const m = await next();
    if (matches(m, want)) { if (want.method && want.id !== undefined && m.id !== undefined) ids.set(want.id, m.id); return; }
    if (m.method && m.id !== undefined) answerEmpty(m);
    early.push(m);
  }
}

for (const s of steps) {
  if (s.m?.jsonrpc) jsonrpc = true;
  switch (s.dir) {
    case '>': await expect(s.m); break;
    case '<': {
      const m = { ...s.m };
      if (m.id !== undefined && !m.method && ids.has(m.id)) m.id = ids.get(m.id);
      out(m);
      break;
    }
    case 'err': process.stderr.write(s.text); break;
    case 'raw': process.stdout.write(s.l + '\n'); break;
    case 'rawpart': process.stdout.write(s.l); break;
    case 'sleep': await new Promise(r => setTimeout(r, s.ms)); break;
    case 'exit': process.stdout.write('', () => process.exit(s.code ?? 0)); await new Promise(() => {}); break;
    case 'hang': await new Promise(() => {}); break;
    default: break;
  }
}
// The real CLIs stay up until their input closes.
for (;;) await next();
