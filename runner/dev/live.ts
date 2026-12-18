// Live check of the real adapters, run by hand. Uses the plan's allowance: keep prompts tiny.
//   node dev/live.ts status
//   node dev/live.ts run <claude|chatgpt|gemini> "<prompt>" [--model M] [--effort E] [--resume ID]
//        [--ro] [--cwd DIR] [--yes | --no] [--stop-after MS] [--image] [--bypass] [--mcp-json JSON]
//        [--colleagues claude,gemini --answer-after S --answer TEXT | --answer-fail TEXT]  (lead mode: a stand-in answers each ask)
// Runs as the current user with its home (or --home DIR); --state DIR moves the runner's own folders.
// The box is used unless AIWS_SANDBOX=off.
// Approvals are asked on the terminal unless --yes or --no answers them all.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { createAdapters } from '../src/adapters/index.ts';
import type { ProviderId, TurnEvent } from '../src/contract.ts';

const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const has = (n: string) => args.includes(n);
const home = path.resolve(flag('--home') ?? os.homedir());
const own = path.resolve(flag('--state') ?? home); // where the runner's folders go (default: the home, as on the server)
const cfg = { category: 'live', home, dataDir: path.join(own, 'data'), stateDir: path.join(own, 'state'), runDir: path.join(own, 'run') };
for (const d of [cfg.dataDir, cfg.stateDir, cfg.runDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
const adapters = createAdapters(cfg);
const show = (x: unknown) => JSON.stringify(x, null, 2);

// limits: each adapter's light limits() next to what status() reports; --during: also while a short turn of the
// same AI runs (smallest models), to show the two do not get in each other's way.
if (args[0] === 'limits') {
  const small: Record<ProviderId, string> = { claude: 'claude-haiku-5-5', chatgpt: 'gpt-6-luna', gemini: 'gemini-4-hydrogen' };
  for (const a of adapters) {
    const t0 = Date.now();
    const light = await a.limits!().then(l => l, e => `error: ${e.message}`);
    const t1 = Date.now();
    const st = await a.status();
    console.log(`== ${a.id}: limits() ${t1 - t0} ms: ${JSON.stringify(light)}\n   status() ${Date.now() - t1} ms: signedIn=${st.signedIn} ${JSON.stringify(st.limits)}`);
    if (has('--during')) {
      const dir = path.join(own, 'work', `limits-${a.id}-${Date.now()}`); fs.mkdirSync(dir, { recursive: true });
      const h = a.run({ turnId: `lim-${Date.now()}`, cwd: dir, writable: true, model: small[a.id], effort: null, nativeSessionId: null, instructions: '', prompt: 'Reply with the single word: ok', attachments: [], mcp: [], bypass: false, colleagues: [], skillsDir: null, servers: [] }, () => {});
      await new Promise(r => setTimeout(r, 1500));
      const during = await a.limits!().then(l => l.length + ' windows', e => `error: ${e.message}`);
      const end = await h.done;
      console.log(`   during a turn: limits() ${during}; the turn: ${JSON.stringify(end)}`);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  process.exit(0);
}

if (args[0] === 'status') {
  for (const a of adapters) console.log(show(await a.status()));
  process.exit(0);
}

if (args[0] !== 'run' || !args[1] || !args[2]) {
  console.error('usage: node dev/live.ts status | run <claude|chatgpt|gemini> "<prompt>" [--model M] [--effort E] [--resume ID] [--ro] [--cwd DIR] [--yes|--no] [--stop-after MS] [--image]');
  process.exit(2);
}

const id = args[1] as ProviderId;
const adapter = adapters.find(a => a.id === id);
if (!adapter) { console.error(`unknown provider ${id}`); process.exit(2); }
const cwd = path.resolve(flag('--cwd') ?? path.join(own, 'work', `live-${Date.now()}`));
fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
const defaults: Record<ProviderId, string> = { claude: 'auto', chatgpt: 'auto', gemini: 'auto' }; // pass --model for a cheaper one
const prompt = has('--image') ? `${args[2]}\n\nMake exactly one image and save it in the current folder.` : args[2];
const rl = has('--yes') || has('--no') ? null : readline.createInterface({ input: process.stdin, output: process.stderr });

console.error(`cwd ${cwd}`);
const started = Date.now();
const h = adapter.run({
  turnId: `live-${Date.now()}`, cwd, writable: !has('--ro'), model: flag('--model') ?? defaults[id], effort: flag('--effort') ?? null,
  nativeSessionId: flag('--resume') ?? null, instructions: 'You are being tested by the workspace owner. Keep answers short.',
  prompt, attachments: [], mcp: flag('--mcp-json') ? JSON.parse(flag('--mcp-json')!) : [], bypass: has('--bypass'), skillsDir: null, servers: [], colleagues: (flag('--colleagues') ?? '').split(',').filter(Boolean) as any,
}, (e: TurnEvent) => {
  const t = ((Date.now() - started) / 1000).toFixed(1).padStart(6);
  if (e.type === 'text' || e.type === 'thinking') { process.stdout.write(e.type === 'thinking' ? `\x1b[2m${e.delta}\x1b[0m` : e.delta); return; }
  console.log(`\n${t}s ${e.type} ${JSON.stringify(e).slice(0, 600)}`);
  if (e.type === 'ask') {
    const after = Number(flag('--answer-after') ?? '5') * 1000;
    setTimeout(() => { console.log(`\n${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s answering ${e.id}`); flag('--answer-fail') ? h.answer(e.id, flag('--answer-fail')!, true) : h.answer(e.id, flag('--answer') ?? 'The stand-in colleague says: looks fine.'); }, after);
  }
  if (e.type === 'approval') {
    if (has('--yes') || has('--no')) { h.respond(e.id, has('--yes')); return; }
    rl!.question(`allow ${e.kind} "${e.title}"? [y/N] `).then(a => h.respond(e.id, /^y/i.test(a.trim())));
  }
});
const stopAfter = flag('--stop-after');
if (stopAfter) setTimeout(() => { console.error(`\n-- stop() after ${stopAfter} ms`); h.stop(); }, Number(stopAfter));
process.on('SIGINT', () => { console.error('\n-- stop()'); h.stop(); });
const end = await h.done;
console.log(`\nend ${show(end)}  (${((Date.now() - started) / 1000).toFixed(1)} s)`);
rl?.close();
process.exit(0);
