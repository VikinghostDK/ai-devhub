// The MCP catalogue, the turn rewrite (limiter, cache, extra folders) and the limiter itself.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { McpServer } from '../src/contract.ts';
import { BLENDER, CATALOG, DEFAULT_LIMITS, LIMITER_IN_BOX, LIMITER_SCRIPT, catalogEntry, isBuiltin, mcpCacheDir, mcpCacheFor, mcpForTurn, startMcpServer, trustedEntry, withMcp } from '../src/mcp-catalog.ts';
import { coreList, limitedEnv, parseLimitArgs, runLimited, spawnArgv, treeRss } from '../src/mcp-limit.ts';
import { directLauncher, sandboxArgs } from '../src/sandbox.ts';

// Every folder made here is removed when the file is done.
const made: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aiws-mcpcat-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

// A small stdio MCP server: echo, env, sleep (never answers), crash, hog (holds memory).
const FAKE = `
import { createInterface } from 'node:readline';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const held = [];
let started = Date.now();
createInterface({ input: process.stdin }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  const r = (result) => send({ jsonrpc: '2.0', id: m.id, result });
  if (m.method === 'initialize') r({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: String(started) } });
  else if (m.method === 'tools/list') r({ tools: [{ name: 'echo' }, { name: 'env' }, { name: 'sleep' }, { name: 'crash' }, { name: 'hog' }] });
  else if (m.method === 'tools/call') {
    const a = m.params.arguments ?? {};
    if (m.params.name === 'echo') r({ content: [{ type: 'text', text: String(a.text) }] });
    else if (m.params.name === 'env') r({ content: [{ type: 'text', text: JSON.stringify(process.env) }] });
    else if (m.params.name === 'crash') { process.stderr.write('boom on purpose\\n'); process.exit(3); }
    else if (m.params.name === 'hog') { for (let i = 0; i < 40; i++) { const b = Buffer.alloc(16 * 1024 * 1024, 1); held.push(b); } r({ content: [{ type: 'text', text: 'held' }] }); }
  }
});
`;

// The limiter's own box shows the download cache but not /tmp: the fake lives in the cache, as a
// downloaded npx or uvx package would.
function fakeServer(cache: string): string { fs.mkdirSync(cache, { recursive: true }); const f = path.join(cache, 'fake-mcp.mjs'); fs.writeFileSync(f, FAKE); return f; }

// ---- the catalogue ----------------------------------------------------------------------------

test('catalogue: Blender is the first entry, with its own folders and limits', () => {
  assert.equal(CATALOG[0], BLENDER);
  assert.equal(BLENDER.server.name, 'blender');
  assert.equal(BLENDER.server.command, '/opt/aiws-blender/bin/aiws-blender-mcp');
  assert.deepEqual(BLENDER.readOnly, ['/opt/blender-5.3.1', '/opt/aiws-blender']);
  assert.equal(BLENDER.server.env!.BLENDER_PATH, '/opt/aiws-blender/bin/blender');
  assert.equal(BLENDER.network, false);
  assert.deepEqual(BLENDER.limits, { memoryMB: 3072, cpus: 3, callSeconds: 125 });
  assert.deepEqual(DEFAULT_LIMITS, BLENDER.limits, 'every stdio server gets Blender\'s numbers');
  assert.equal(catalogEntry('blender'), BLENDER);
  assert.ok(isBuiltin('blender') && !isBuiltin('fs'));
  for (const c of CATALOG) for (const d of c.readOnly) assert.ok(path.isAbsolute(d) && !d.includes('..'), d);
});

test('catalogue: only the exact catalogue entry is trusted', () => {
  assert.equal(trustedEntry({ ...BLENDER.server }), BLENDER);
  assert.equal(trustedEntry({ ...BLENDER.server, args: ['--x'] }), null);
  assert.equal(trustedEntry({ ...BLENDER.server, env: { ...BLENDER.server.env, EXTRA: '1' } }), null);
  assert.equal(trustedEntry({ name: 'blender', command: '/bin/sh' }), null);
  assert.equal(trustedEntry({ name: 'other', command: BLENDER.server.command }), null);
});

// ---- what a turn gets -------------------------------------------------------------------------

test('turn: stdio servers go through the limiter with the cache; http servers are untouched', () => {
  const stateDir = tmp();
  const web: McpServer = { name: 'web', url: 'https://example.com/mcp', headers: { Authorization: 'x' } };
  const fsrv: McpServer = { name: 'fs', command: 'npx', args: ['-y', 'pkg@1.0.0'], env: { API_KEY: 'v', 'bad name': 'z' } };
  const m = mcpForTurn([web, fsrv], { stateDir, boxed: true });
  assert.deepEqual(m.servers[0], web);
  const s = m.servers[1];
  assert.equal(s.name, 'fs');
  assert.equal(s.command, process.execPath);
  assert.equal(s.args![0], LIMITER_IN_BOX);
  const a = s.args!;
  assert.deepEqual(a.slice(a.indexOf('--')), ['--', 'npx', '-y', 'pkg@1.0.0']);
  assert.equal(a[a.indexOf('--mem-mb') + 1], '3072');
  assert.equal(a[a.indexOf('--cpus') + 1], '3');
  assert.equal(a[a.indexOf('--call-s') + 1], '125');
  assert.equal(a[a.indexOf('--cache') + 1], mcpCacheFor(stateDir, fsrv), 'its own cache');
  assert.equal(a[a.indexOf('--keep-env') + 1], 'API_KEY');
  assert.ok(!a.includes('--no-net'), 'added servers keep the network');
  assert.deepEqual(s.env, fsrv.env, 'the CLI still passes the values');
  assert.deepEqual(m.binds, [
    { src: LIMITER_SCRIPT, dest: LIMITER_IN_BOX, mode: 'ro' },
    { src: mcpCacheFor(stateDir, fsrv), mode: 'rw' },
  ], 'an added server gets its own cache and the limiter, no other folder');
  assert.ok(fs.statSync(mcpCacheFor(stateDir, fsrv)).isDirectory());
  assert.deepEqual(mcpForTurn([web], { stateDir, boxed: true }), { servers: [web], binds: [] });
  assert.deepEqual(mcpForTurn([], { stateDir, boxed: true }), { servers: [], binds: [] });
});

test('turn: Blender gets its read-only folders and no network; an impostor gets neither', () => {
  const stateDir = tmp();
  const real = mcpForTurn([BLENDER.server], { stateDir, boxed: true });
  assert.ok(real.servers[0].args!.includes('--no-net'));
  for (const d of BLENDER.readOnly) assert.ok(real.binds.some(b => b.src === d && b.mode === 'ro' && b.optional), d);
  const fake = mcpForTurn([{ ...BLENDER.server, args: ['--evil'] }], { stateDir, boxed: true });
  assert.ok(!fake.servers[0].args!.includes('--no-net'));
  for (const d of BLENDER.readOnly) assert.ok(!fake.binds.some(b => b.src === d), `no ${d} for a changed entry`);
  const named = mcpForTurn([{ name: 'x', command: '/bin/x' }], { stateDir, boxed: true });
  assert.equal(named.binds.length, 2);
});

test('turn: the box shows the extra folders read-only, after the system folders, and nothing else is widened', { skip: process.platform === 'win32' && 'bubblewrap paths are POSIX' }, () => {
  const stateDir = tmp();
  const m = mcpForTurn([BLENDER.server], { stateDir, boxed: true });
  const o = withMcp({ cwd: '/home/ai-x/work/c1', writable: true, home: '/home/ai-x', binds: [{ src: '/home/ai-x/.claude', mode: 'rw' }], env: {} }, m);
  const args = sandboxArgs(['claude'], o, () => true);
  const at = (flag: string, src: string) => args.findIndex((x, i) => x === flag && args[i + 1] === src);
  for (const d of BLENDER.readOnly) assert.ok(at('--ro-bind', d) > at('--ro-bind', '/usr'), d);
  assert.ok(!args.some(a => a.includes('mcp-cache')), 'Blender needs no cache');
  assert.equal(at('--bind', '/opt/aiws-blender'), -1);
  assert.equal(at('--bind', stateDir), -1, 'not the whole state folder');
  assert.equal(args.filter(x => x === '--bind').length, 2, 'the CLI folder and cwd only: Blender has no cache');
  fs.rmSync(stateDir, { recursive: true, force: true });
});

// ---- the limiter ------------------------------------------------------------------------------

test('limiter: arguments, environment, cores, spawn line', () => {
  const o = parseLimitArgs(['--name', 'n', '--mem-mb', '100', '--cpus', '2', '--call-s', '5', '--cache', '/c', '--keep-env', 'A,B', '--no-net', '--', 'npx', '-y', 'p']);
  assert.deepEqual(o, { name: 'n', memMb: 100, cpus: 2, callS: 5, cache: '/c', keep: ['A', 'B'], net: false, cmd: ['npx', '-y', 'p'] });
  assert.throws(() => parseLimitArgs(['--mem-mb', '0', '--', 'x']));
  assert.throws(() => parseLimitArgs(['--name', 'n']));
  const env = limitedEnv({ HOME: '/h', PATH: '/usr/bin', A: 'a', CLAUDE_CONFIG_DIR: '/h/.claude', AIWS_GATE_SOCKET: '/s', CODEX_HOME: '/c' }, { keep: ['A'], cache: '/c' });
  assert.equal(env.A, 'a');
  for (const k of ['CLAUDE_CONFIG_DIR', 'AIWS_GATE_SOCKET', 'CODEX_HOME']) assert.equal(env[k], undefined, k);
  assert.equal(env.npm_config_cache, path.join('/c', 'npm'));
  assert.equal(env.UV_CACHE_DIR, path.join('/c', 'uv'));
  assert.equal(env.XDG_CACHE_HOME, path.join('/c', 'xdg'));
  assert.equal(coreList(3, '0-3'), '0,1,2');
  assert.equal(coreList(3, '0,2,4-7'), '0,2,4');
  assert.equal(coreList(3, '0-2'), null);
  // a box of its own, built from nothing: never the outer box's whole tree
  const box = spawnArgv(o, true, true, '0,1', '/w', '/home/ai-x', true);
  assert.deepEqual(box.slice(0, 2), ['bwrap', '--unshare-all']);
  assert.ok(!box.includes('--dev-bind') && !box.includes('--share-net'), 'no network for --no-net, no whole-tree bind');
  assert.ok(spawnArgv({ ...o, net: true }, true, true, null, '/w').includes('--share-net'));
  for (const t of ['/tmp', '/run', '/home']) assert.equal(box[box.indexOf(t) - 1], '--tmpfs', t);
  assert.deepEqual(box.slice(box.indexOf('/c') - 1, box.indexOf('/c') + 2), ['--bind', '/c', '/c']);
  assert.ok(spawnArgv(o, true, true, null, '/w', '/h', false).includes('--ro-bind') && spawnArgv(o, true, true, null, '/w', '/h', false).join(' ').includes('--ro-bind /w /w'), 'a read-only turn: read-only folder');
  assert.ok(box.join(' ').includes('--bind /w /w --chdir /home/ai-x'), 'the folder is there, the server starts in its empty home');
  const ro = parseLimitArgs(['--ro', '/opt/aiws-blender', '--', 'x']);
  assert.ok(spawnArgv(ro, true, true, null, '/w').join(' ').includes('--ro-bind-try /opt/aiws-blender /opt/aiws-blender'));
  assert.throws(() => parseLimitArgs(['--ro', 'relative', '--', 'x']));
  assert.throws(() => parseLimitArgs(['--ro', '/a/../etc', '--', 'x']));
  assert.deepEqual(spawnArgv(o, true, true, '0,1', '/w').slice(-7), ['--', 'taskset', '-c', '0,1', 'npx', '-y', 'p']);
  assert.deepEqual(spawnArgv(o, false, false, null, '/w'), ['npx', '-y', 'p']);
});

// Drives runLimited in-process over streams, as a CLI would over stdio.
function limited(argv: string[]) {
  const stdin = new PassThrough(); const stdout = new PassThrough(); const stderr = new PassThrough();
  const lines: any[] = []; let buf = ''; let err = '';
  stdout.setEncoding('utf8'); stdout.on('data', (d: string) => { buf += d; for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  stderr.setEncoding('utf8'); stderr.on('data', (d: string) => { err += d; });
  const done = runLimited(parseLimitArgs(argv), { stdin, stdout, stderr });
  let id = 0;
  const send = (m: any) => stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const ask = async (method: string, params?: any, ms = 20000): Promise<any> => {
    const myId = ++id; send({ id: myId, method, params });
    const end = Date.now() + ms;
    for (;;) {
      const hit = lines.find(l => l.id === myId);
      if (hit) return hit;
      if (Date.now() > end) throw new Error(`no answer to ${method}; stderr: ${err}`);
      await new Promise(r => setTimeout(r, 20));
    }
  };
  return { ask, send, stdin, done, stderr: () => err, lines };
}

test('limiter: a call over the time limit is stopped with a plain message, and the server comes back', async () => {
  const cache = path.join(tmp(), 'cache');
  const L = limited(['--name', 'fake', '--call-s', '1', '--cache', cache, '--', process.execPath, fakeServer(cache)]);
  try {
  const init = await L.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  L.send({ method: 'notifications/initialized' });
  const firstStart = init.result.serverInfo.version;
  assert.equal((await L.ask('tools/call', { name: 'echo', arguments: { text: 'hi' } })).result.content[0].text, 'hi');
  const slow = await L.ask('tools/call', { name: 'sleep', arguments: {} });
  assert.equal(slow.result.isError, true);
  assert.match(slow.result.content[0].text, /"fake" was stopped because a call took longer than 1 s/);
  const again = await L.ask('tools/call', { name: 'echo', arguments: { text: 'back' } });
  assert.equal(again.result.content[0].text, 'back', 'restarted, initialize replayed');
  assert.ok(!L.lines.some(l => typeof l.id === 'string' && l.id.startsWith('aiws-replay')), 'the replayed initialize is not passed on');
  const crash = await L.ask('tools/call', { name: 'crash', arguments: {} });
  assert.match(crash.error?.message ?? crash.result?.content?.[0]?.text, /stopped \(exit code 3\).*boom on purpose/s);
  assert.equal((await L.ask('tools/list')).result.tools.length, 5);
  assert.ok(firstStart);
  } finally { L.stdin.end(); } // a failed step must not leave the limiter running: it would keep this file alive
  assert.equal(await L.done, 0);
});

test('limiter: memory over the limit stops the server with a plain message (Linux)', { skip: process.platform !== 'linux' && 'reads /proc' }, async () => {
  const cache = path.join(tmp(), 'cache');
  const L = limited(['--name', 'fake', '--mem-mb', '200', '--cache', cache, '--', process.execPath, fakeServer(cache)]);
  try {
  await L.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const r = await L.ask('tools/call', { name: 'hog', arguments: {} });
  assert.equal(r.result.isError, true, JSON.stringify(r));
  assert.match(r.result.content[0].text, /used more than 200 MB of memory/);
  assert.equal((await L.ask('tools/call', { name: 'echo', arguments: { text: 'ok' } })).result.content[0].text, 'ok');
  } finally { L.stdin.end(); }
  await L.done;
});

test('limiter: treeRss sums a process and its children (Linux)', { skip: process.platform !== 'linux' && 'reads /proc' }, () => {
  assert.ok(treeRss(process.pid) > 10 * 1024 * 1024);
  assert.equal(treeRss(process.pid, path.join(tmp(), 'none')), 0);
});

// ---- startMcpServer: one server on its own, as a turn would get it ----------------------------

test('startMcpServer: initialize, tools, a call, the rebuilt environment and the cache', async () => {
  const stateDir = tmp(); const home = tmp();
  // The server's file lies in the working folder: the only place its own box shows besides its cache.
  const work = tmp();
  const srv = { name: 'fake', command: process.execPath, args: [fakeServer(work)], env: { FAKE_TOKEN: 'v1' } };
  const conn = startMcpServer(srv,
    { stateDir, home, boxed: false, launcher: directLauncher, cwd: work });
  try {
  const init = await conn.initialize();
  assert.equal(init.serverInfo.name, 'fake');
  assert.deepEqual((await conn.listTools()).map(t => t.name), ['echo', 'env', 'sleep', 'crash', 'hog']);
  const env = JSON.parse((await conn.callTool('env', {})).content[0].text);
  assert.equal(env.FAKE_TOKEN, 'v1');
  assert.equal(env.npm_config_cache, path.join(mcpCacheFor(stateDir, srv), 'npm'));
  assert.equal(env.UV_CACHE_DIR, path.join(mcpCacheFor(stateDir, srv), 'uv'));
  assert.equal(env.HOME, home);
  assert.ok(fs.statSync(path.join(mcpCacheFor(stateDir, srv), 'uv')).isDirectory());
  } finally { await conn.close(); }
  const e = await conn.exited;
  assert.ok(e.code === 0 || e.signal, JSON.stringify(e));
  assert.throws(() => startMcpServer({ name: 'w', url: 'https://x' }, { stateDir, home, boxed: false, launcher: directLauncher }));
});
