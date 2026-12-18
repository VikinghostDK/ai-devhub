// Checks a candidate vendor program before server/update-cli.sh lets it take over.
//   node dev/cli-check.ts <claude|codex|agy> <absolute path of the candidate program>
// Run as an unprivileged throwaway user: everything runs inside the real box, signed out, with no
// model calls. Prints one JSON line {ok, version, checks:[{name, ok, detail}]}; exit 0 only when all pass.
// What is checked is what the adapters rely on: version, the handshake, the model list, and the
// protocol pieces the recordings in dev/probe and test/adapters/fixtures exercise.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { sandboxArgs, type Launcher } from '../src/sandbox.ts';

// the candidate is not trusted yet, so it runs with no network at all: its own empty network namespace
// (the same box as a turn, without --share-net). Nothing here needs the network: version, help, the
// handshake, the model list a signed-out program carries, the protocol schema.
const offline: Launcher = (cmd, o) => spawn(process.env.AIWS_BWRAP || 'bwrap', sandboxArgs(cmd, o).filter(a => a !== '--share-net'), { stdio: ['pipe', 'pipe', 'pipe'], env: {} });
import type { AdapterDeps } from '../src/adapters/common.ts';
import { createClaudeAdapter } from '../src/adapters/claude.ts';
import { createCodexAdapter } from '../src/adapters/codex.ts';
import { rpcPeer } from '../src/adapters/rpc.ts';

const [name, bin] = process.argv.slice(2);
if (!['claude', 'codex', 'agy'].includes(name) || !bin || !path.isAbsolute(bin)) { console.error('usage: cli-check.ts <claude|codex|agy> <absolute path>'); process.exit(2); }
const home = os.homedir();
const stateDir = path.join(home, 'state');
const work = path.join(home, 'work', 'check');
for (const d of [stateDir, work]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
for (const d of ['.codex', '.claude', '.gemini']) fs.mkdirSync(path.join(home, d), { recursive: true, mode: 0o700 });
const deps: AdapterDeps = { category: 'cli-check', home, stateDir, launcher: offline, boxed: true, command: [bin] };
const box = {
  cwd: work, writable: true, home,
  binds: [{ src: path.join(home, '.codex'), mode: 'rw' as const }, { src: path.join(home, '.claude'), mode: 'rw' as const }, { src: path.join(home, '.gemini'), mode: 'rw' as const }],
  env: { DISABLE_AUTOUPDATER: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true', CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude') },
};

const checks: { name: string; ok: boolean; detail: string }[] = [];
const check = async (what: string, f: () => Promise<string>) => {
  try { checks.push({ name: what, ok: true, detail: (await f()).slice(0, 300) }); }
  catch (e) { checks.push({ name: what, ok: false, detail: (e as Error).message.slice(0, 300) }); }
};
const inBox = (args: string[], ms = 60000) => new Promise<string>((resolve, reject) => {
  const p = offline([bin, ...args], box);
  let out = '';
  p.stdout!.on('data', d => { out += d; }); p.stderr!.on('data', d => { out += d; });
  p.stdin!.end();
  const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`${args.join(' ')} timed out`)); }, ms);
  p.on('exit', code => { clearTimeout(t); if (code === 0) resolve(out); else reject(new Error(`${args.join(' ')} exit ${code}: ${out.slice(-300)}`)); });
  p.on('error', reject);
});
const need = (text: string, words: string[], what: string) => { const miss = words.filter(w => !text.includes(w)); if (miss.length) throw new Error(`${what} lacks ${miss.join(', ')}`); };

let version = '';
await check('version', async () => { version = (/\d+\.\d+\.\d+/.exec(await inBox(['--version']))?.[0]) ?? ''; if (!version) throw new Error('no version'); return version; });

if (name === 'claude') {
  await check('flags', async () => {
    need(await inBox(['--help']), ['--input-format', '--output-format', '--include-partial-messages', '--mcp-config', '--strict-mcp-config', '--permission-mode', '--append-system-prompt', '--resume', '--effort', '--model'], 'claude --help');
    return 'all present';
  });
  await check('models from initialize, auth status', async () => {
    const st = await createClaudeAdapter(deps).status();
    if (st.models[0]?.id !== 'auto' || !st.models.some(m => m.resolves === null)) throw new Error(`model list: ${JSON.stringify(st.models).slice(0, 200)}`);
    if (st.detail?.startsWith('Claude could not be asked')) throw new Error(st.detail);
    return `${st.models.length} models`;
  });
}

if (name === 'codex') {
  await check('protocol', async () => {
    const out = path.join(work, 'schema');
    fs.rmSync(out, { recursive: true, force: true });
    await inBox(['app-server', 'generate-ts', '--out', out]);
    const text = (fs.readdirSync(out, { recursive: true }) as string[]).filter(f => f.endsWith('.ts')).map(f => fs.readFileSync(path.join(out, f), 'utf8')).join('\n');
    need(text, ['"initialize"', '"thread/start"', '"thread/resume"', '"turn/start"', '"turn/interrupt"', '"model/list"', '"account/read"', '"account/rateLimits/read"',
      '"item/commandExecution/requestApproval"', '"item/fileChange/requestApproval"', '"item/agentMessage/delta"', '"item/started"', '"item/completed"', '"turn/completed"',
      '"account/rateLimits/updated"', '"thread/tokenUsage/updated"', 'savedPath', 'sandboxPolicy', 'workspaceWrite', '"untrusted"'], 'app-server protocol');
    fs.rmSync(out, { recursive: true, force: true });
    return 'all present';
  });
  await check('handshake and model list', async () => {
    const st = await createCodexAdapter(deps).status();
    if (st.models[0]?.id !== 'auto') throw new Error(st.detail ?? 'no models');
    return `${st.models.length} models`;
  });
}

if (name === 'agy') {
  await check('acp handshake', async () => {
    const p = offline([bin, 'acp'], box);
    p.stderr!.resume();
    const rpc = rpcPeer(p.stdout!, p.stdin!, { jsonrpc: true, onNotification() {}, onRequest(id) { rpc.respondError(id, -32601, 'no'); } });
    try {
      const init = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'aiws-check', version: '1' } }, 30000);
      const caps = init?.agentCapabilities ?? {};
      if (!caps.loadSession || !caps.sessionCapabilities?.resume) throw new Error('no session resume/load');
      // Signed out, session/new answers "Authentication required"; signed in it answers with configOptions.
      try {
        const s = await rpc.request('session/new', { cwd: work, mcpServers: [] }, 30000);
        if (!Array.isArray(s?.configOptions)) throw new Error('no configOptions');
        return 'signed in, configOptions present';
      } catch (e) {
        if (/Authentication required/.test((e as Error).message)) return 'protocol 1, resume and load, signed out as expected';
        throw e;
      }
    } finally { p.stdin!.end(); p.kill('SIGTERM'); }
  });
  await check('subcommands', async () => { need(await inBox(['help']), ['acp', 'usage', 'login'], 'agy help'); return 'all present'; });
}

const ok = checks.every(c => c.ok);
console.log(JSON.stringify({ ok, name, version, checks }));
process.exit(ok ? 0 : 1);
