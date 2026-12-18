// stdio MCP servers run outside the AI's box with a cache of their own;
// the AI's box gets a relay and no cache, no environment, no secrets; Claude's configuration is a file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openTurnMcp, RELAY_SCRIPT } from '../../src/mcp-turn.ts';
import { mcpCacheFor, pruneMcpCaches } from '../../src/mcp-catalog.ts';
import { directLauncher, type Launcher, type SandboxOptions } from '../../src/sandbox.ts';
import { createClaudeAdapter } from '../../src/adapters/claude.ts';
import { createCodexAdapter } from '../../src/adapters/codex.ts';
import { env, request, start, timeout } from './harness.ts';

const FAKE = fileURLToPath(new URL('../fake-mcp-stdio.ts', import.meta.url));

test('the AI\'s box gets a relay only: no MCP cache, no command, no environment secret', async () => {
  const e = env();
  let o: SandboxOptions | null = null;
  const launcher: Launcher = (cmd, x) => { if (!o) o = x; return spawn(process.execPath, ['-e', 'process.exit(3)'], { stdio: ['pipe', 'pipe', 'pipe'] }); };
  const req = request(e.cwd, { mcp: [{ name: 'tool', command: 'npx', args: ['-y', 'some-mcp'], env: { API_TOKEN: 'tok-SECRET-123' } }] });
  await createCodexAdapter({ ...e.deps('x', 'x'), launcher, boxed: true }).run(req, () => {}).done;
  const box = JSON.stringify(o);
  assert.ok(!box.includes('mcp-cache'), 'no MCP cache in the AI\'s box');
  assert.ok(!box.includes('tok-SECRET-123'), 'no MCP secret in the AI\'s box');
  assert.ok(!box.includes('npx'), 'not the server\'s command either');
  assert.ok(box.includes('/run/aiws/mcp-relay.ts'));
});

test('a stdio server answers through the relay, started by the runner with its own environment', async () => {
  const e = env();
  // The server's file lies in the working folder: on Linux its own box shows nothing else of ours.
  const local = path.join(e.cwd, 'fake-mcp.ts'); fs.copyFileSync(FAKE, local);
  const t = await openTurnMcp([{ name: 'fake', command: process.execPath, args: [local], env: { FAKE_GREETING: 'hello-from-its-own-env' } }],
    { stateDir: e.stateDir, home: e.home, launcher: directLauncher, boxed: false, turnDir: path.join(e.stateDir, 'turns', 't'), cwd: e.cwd, writable: true });
  try {
    const s = t.servers[0];
    assert.equal(s.env, undefined);
    assert.deepEqual(s.args?.[0], RELAY_SCRIPT);
    const p = spawn(s.command!, s.args!, { stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    const lines: any[] = [];
    p.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { try { lines.push(JSON.parse(buf.slice(0, i))); } catch { /* not ours */ } buf = buf.slice(i + 1); } });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    await timeout(new Promise<void>(r => { const i = setInterval(() => { if (lines.some(l => l.id === 2)) { clearInterval(i); r(); } }, 20); }), 20000);
    assert.match(lines.find(l => l.id === 2).result.tools[0].description, /hello-from-its-own-env/);
    p.kill();
  } finally { t.close(); }
});

test('a cache per entry: another entry, a changed entry and a removed entry never share one', () => {
  const e = env();
  const a = { name: 'a', command: 'npx', args: ['-y', 'pkg-a'] }, b = { name: 'b', command: 'npx', args: ['-y', 'pkg-b'] };
  assert.notEqual(mcpCacheFor(e.stateDir, a), mcpCacheFor(e.stateDir, b));
  assert.notEqual(mcpCacheFor(e.stateDir, a), mcpCacheFor(e.stateDir, { ...a, env: { K: '1' } }), 'changed: a fresh cache');
  assert.notEqual(mcpCacheFor(e.stateDir, a), mcpCacheFor(e.stateDir, { ...a, conn: 'c2' } as any), 'another connection: a fresh cache');
  for (const s of [a, b]) fs.mkdirSync(mcpCacheFor(e.stateDir, s), { recursive: true });
  pruneMcpCaches(e.stateDir, [b]);
  assert.ok(!fs.existsSync(mcpCacheFor(e.stateDir, a)), 'removed entry: its cache is gone');
  assert.ok(fs.existsSync(mcpCacheFor(e.stateDir, b)));
});

test('Claude\'s MCP configuration with its tokens is a file, never on the command line, gone after start', async () => {
  const e = env();
  const s = e.scenario([{ dir: '>', type: 'user' }, { dir: '<', m: { type: 'system', subtype: 'init', session_id: 's', model: 'm' } },
    { dir: '<', m: { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's' } }]);
  const req = request(e.cwd, { mcp: [{ name: 'web', url: 'https://mcp.example', headers: { Authorization: 'Bearer SECRET-TOKEN' } }] });
  await timeout(start(createClaudeAdapter(e.deps('fake-claude.ts', s)), req).handle.done);
  const log = e.clientLog();
  const argv: string[] = log.find(m => m.argv).argv;
  assert.ok(!JSON.stringify(argv).includes('SECRET-TOKEN'), 'no token in the arguments');
  assert.equal(log.find(m => m.mcpConfig).mcpConfig.mcpServers.web.headers.Authorization, 'Bearer SECRET-TOKEN', 'Claude still got it');
  const file = argv[argv.indexOf('--mcp-config') + 1];
  assert.ok(!fs.existsSync(file), 'removed once Claude had started');
});

test('Blender, which needs no download, gets no cache at all', async () => {
  const { mcpForTurn, BLENDER } = await import('../../src/mcp-catalog.ts');
  const e = env();
  const m = mcpForTurn([BLENDER.server], { stateDir: e.stateDir, boxed: true });
  assert.ok(!m.binds.some(b => String(b.src).includes('mcp-cache')));
  assert.ok(!m.servers[0].args!.includes('--cache'));
  assert.ok(m.servers[0].args!.includes('--no-net'));
});

test('a server socket takes at most two connections at once and sixteen per turn', async () => {
  const { MCP_CONNS_AT_ONCE } = await import('../../src/mcp-turn.ts');
  const net = await import('node:net');
  const e = env();
  const local = path.join(e.cwd, 'fake-mcp.ts'); fs.copyFileSync(FAKE, local);
  const t = await openTurnMcp([{ name: 'fake', command: process.execPath, args: [local] }],
    { stateDir: e.stateDir, home: e.home, launcher: directLauncher, boxed: false, turnDir: path.join(e.stateDir, 'turns', 'cap'), cwd: e.cwd, writable: true });
  try {
    const sock = t.servers[0].args![1];
    const conns = await Promise.all(Array.from({ length: MCP_CONNS_AT_ONCE + 1 }, () => new Promise<{ closed: boolean }>(res => {
      const c = net.createConnection(sock); const st = { closed: false, c };
      c.on('close', () => { st.closed = true; }); c.on('error', () => {});
      setTimeout(() => res(st), 700);
    })));
    assert.equal(conns.filter(c => c.closed).length, 1, 'the one over the limit is closed at once');
    for (const c of conns as any[]) c.c.destroy();
  } finally { t.close(); }
});

test('when the MCP servers cannot be prepared, each program\'s turn ends cleanly with the reason', async () => {
  for (const [name, make] of [['claude', (d: any) => createClaudeAdapter(d)], ['codex', (d: any) => createCodexAdapter(d)], ['agy', async (d: any) => (await import('../../src/adapters/agy.ts')).createAgyAdapter({ ...d, keyring: null })]] as const) {
    const e = env();
    fs.mkdirSync(path.join(e.stateDir, 'turns', 't1'), { recursive: true });
    fs.writeFileSync(path.join(e.stateDir, 'turns', 't1', 'mcp'), 'a file where the socket folder goes');
    const a = await make({ ...e.deps('x', 'x'), launcher: (() => { throw new Error('must not start'); }) as any });
    const end = await timeout(a.run(request(e.cwd, { mcp: [{ name: 's', command: 'npx', args: ['x'] }] }), () => {}).done);
    assert.equal(end.status, 'failed', name);
    assert.match((end as any).message, /could not be prepared/, name);
  }
});
