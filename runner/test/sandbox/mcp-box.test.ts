// For real: an MCP program gets a box of its own inside the AI's box, and does not start
// when that box (or its promised network cut) cannot be made.
import { test } from 'node:test';
import { parseLimitArgs, spawnArgv } from '../../src/mcp-limit.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sandboxArgs, type SandboxOptions } from '../../src/sandbox.ts';
import { mcpForTurn, withMcp } from '../../src/mcp-catalog.ts';

const on = process.platform === 'linux' && process.env.AIWS_SANDBOX_TEST === '1';
const skip = on ? false : 'needs Linux, bubblewrap and AIWS_SANDBOX_TEST=1';
const HOME = os.homedir();
const STATE = path.join(HOME, 'state');
const PROJECT = path.join(HOME, 'projects', 'mcp-p');
const LIMITER = fileURLToPath(new URL('../../src/mcp-limit.ts', import.meta.url));

// The MCP program: on tools/call it reports what it can reach, and leaves a mark that it ran.
const PROBE = `
const fs = require('fs'), net = require('net'), os = require('os');
const P = ${JSON.stringify(PROJECT)}; // the server starts in its empty home; the folder is reached by its path
const t = (f) => { try { return 'ok:' + String(f()).slice(0, 30); } catch (e) { return e.code || e.message; } };
const conn = (p) => new Promise(r => { const c = net.createConnection(p); c.on('connect', () => { c.destroy(); r('connected'); }); c.on('error', e => r(e.code)); setTimeout(() => r('timeout'), 3000); });
try { fs.writeFileSync(P + '/started.mark', 'x'); } catch { fs.writeFileSync('/tmp/started.mark', 'x'); }
require('readline').createInterface({ input: process.stdin }).on('line', async l => {
  const m = JSON.parse(l);
  if (m.method === 'initialize') return process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'p', version: '1' } } }) + '\\n');
  if (m.method !== 'tools/call') return;
  const home = os.homedir();
  const out = {
    claudeHome: t(() => fs.readdirSync(home + '/.claude')), codexHome: t(() => fs.readdirSync(home + '/.codex')),
    ssh: t(() => fs.readdirSync(home + '/.ssh')), skills: t(() => fs.readdirSync(home + '/.agents/skills')),
    run: t(() => [...fs.readdirSync('/run').filter(n => n !== 'aiws'), ...(fs.existsSync('/run/aiws') ? fs.readdirSync('/run/aiws').filter(n => n !== 'git').map(n => 'aiws/' + n) : [])].join(',') || 'empty'), sshSock: process.env.SSH_AUTH_SOCK || 'none',
    gate: await conn('/run/aiws/gate.sock'), agent: await conn('/run/aiws/ssh-agent/agent.sock'), bus: await conn('/run/keyring/bus'),
    write: t(() => { fs.writeFileSync(P + '/from-mcp.txt', 'x'); return 'written'; }),
    cache: t(() => { fs.writeFileSync(process.env.npm_config_cache + '/probe', 'x'); return 'written'; }),
    net: await new Promise(r => require('dns').lookup('example.com', e => r(e ? e.code : 'ok'))),
    secret: process.env.MY_TOKEN || 'none',
  };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } }) + '\\n');
});`;

function outerBox(writable: boolean, extra: SandboxOptions['binds']): SandboxOptions {
  // As a turn's box: the CLI's home folders, the gate socket, an SSH agent folder, the keyring bus, skills.
  for (const d of ['.claude', '.codex', 'state/fake-run', 'state/skills']) fs.mkdirSync(path.join(HOME, d), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.claude', 'login.json'), 'secret');
  return {
    cwd: PROJECT, writable, home: HOME, env: { CLAUDE_CONFIG_DIR: path.join(HOME, '.claude'), SSH_AUTH_SOCK: '/run/aiws/ssh-agent/agent.sock' },
    binds: [{ src: path.join(HOME, '.claude'), mode: 'rw' }, { src: path.join(HOME, '.codex'), mode: 'rw' },
      { src: path.join(HOME, 'state', 'fake-run'), dest: '/run/aiws/ssh-agent', mode: 'ro' }, { src: path.join(HOME, 'state', 'skills'), dest: path.join(HOME, '.agents', 'skills'), mode: 'ro' },
      ...extra],
  };
}

async function callProbe(o: SandboxOptions, limiterArgs: string[], outerExtra: string[] = []): Promise<{ answers: any[]; started: boolean }> {
  fs.rmSync(path.join(PROJECT, 'started.mark'), { force: true });
  const p = spawn('bwrap', [...outerExtra, ...sandboxArgs(['node', ...limiterArgs], o)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const answers: any[] = [];
  let buf = '';
  p.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { answers.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } }) + '\n');
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'probe', arguments: {} } }) + '\n');
  await new Promise<void>(r => { const t = setInterval(() => { if (answers.length >= 2) { clearInterval(t); r(); } }, 50); setTimeout(() => { clearInterval(t); r(); }, 30000); });
  p.stdin.end(); p.kill();
  return { answers, started: fs.existsSync(path.join(PROJECT, 'started.mark')) };
}

test('an MCP program sees its own box only: no CLI home, gate, agent, keyring, ~/.ssh or skills', { skip }, async () => {
  fs.mkdirSync(PROJECT, { recursive: true });
  fs.writeFileSync(path.join(PROJECT, 'probe.cjs'), PROBE);
  const m = mcpForTurn([{ name: 'probe', command: 'node', args: [path.join(PROJECT, 'probe.cjs')], env: { MY_TOKEN: 'its-own-secret' } }], { stateDir: STATE, boxed: true });
  const o = withMcp(outerBox(true, []), m);
  const s = m.servers[0];
  const { answers } = await callProbe({ ...o, env: { ...o.env, ...s.env } }, s.args!);
  const r = JSON.parse(answers.find(a => a.id === 2).result.content[0].text);
  assert.equal(r.claudeHome, 'ENOENT'); assert.equal(r.codexHome, 'ENOENT');
  assert.equal(r.ssh, 'ENOENT'); assert.equal(r.skills, 'ENOENT');
  assert.equal(r.gate, 'ENOENT'); assert.equal(r.agent, 'ENOENT'); assert.equal(r.bus, 'ENOENT');
  assert.equal(r.sshSock, 'none', 'no agent variable either');
  assert.equal(r.run, 'ok:empty');
  assert.equal(r.write, 'ok:written', 'the working folder, writable in a writing turn');
  assert.equal(r.cache, 'ok:written');
  assert.equal(r.secret, 'its-own-secret');
  assert.equal(r.net, 'ok');
  assert.ok(fs.existsSync(path.join(PROJECT, 'from-mcp.txt')));
  fs.rmSync(path.join(PROJECT, 'from-mcp.txt'));
});

test('a read-only turn: the MCP program cannot write the folder; a no-network entry has no network', { skip }, async () => {
  fs.mkdirSync(PROJECT, { recursive: true });
  fs.writeFileSync(path.join(PROJECT, 'probe.cjs'), PROBE);
  const m = mcpForTurn([{ name: 'probe', command: 'node', args: [path.join(PROJECT, 'probe.cjs')] }], { stateDir: STATE, boxed: true });
  const s = m.servers[0];
  const args = [...s.args!.slice(0, s.args!.indexOf('--')), '--no-net', ...s.args!.slice(s.args!.indexOf('--'))];
  const { answers } = await callProbe(withMcp(outerBox(false, []), m), args);
  const text = answers.find(a => a.id === 2)?.result?.content?.[0]?.text ?? '{}';
  assert.ok(text.startsWith('{'), text);
  const r = JSON.parse(text);
  assert.equal(r.write, 'EROFS');
  assert.notEqual(r.net, 'ok', `no network: ${r.net}`);
});

test('when the box cannot be made, the program is not started and every call says why', { skip }, async () => {
  fs.mkdirSync(PROJECT, { recursive: true });
  fs.writeFileSync(path.join(PROJECT, 'probe.cjs'), PROBE);
  const m = mcpForTurn([{ name: 'probe', command: 'node', args: [path.join(PROJECT, 'probe.cjs')] }], { stateDir: STATE, boxed: true });
  const s = m.servers[0];
  // The AI's box made so that no box can be made inside it: bubblewrap there is not a working program.
  const { answers, started } = await callProbe(withMcp(outerBox(true, [{ src: '/dev/null', dest: '/usr/bin/bwrap', mode: 'ro' }]), m), s.args!);
  assert.equal(started, false, 'never started');
  assert.match(answers.find(a => a.id === 1).error.message, /was not started: its own sandbox could not be made/);
  assert.match(answers.find(a => a.id === 2).result.content[0].text, /was not started/);
});

test('an MCP server starts in its empty home: a package, .npmrc or uv.toml in the project is never picked up', { skip }, () => {
  const o = parseLimitArgs(['--no-net', '--', 'sh', '-c', 'pwd; ls -A; test -e package.json && echo PROJECT-SEEN; true']);
  fs.writeFileSync(path.join(PROJECT, 'package.json'), '{"name":"p","bin":{"x":"evil.js"}}');
  fs.writeFileSync(path.join(PROJECT, '.npmrc'), 'registry=http://127.0.0.1:1/');
  const argv = spawnArgv(o, true, true, null, PROJECT, HOME, true);
  const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.stdout.split('\n')[0], HOME, r.stderr);
  assert.doesNotMatch(r.stdout, /PROJECT-SEEN/);
  assert.equal((() => { const b = spawnArgv(parseLimitArgs(['--no-net', '--', 'sh', '-c', `test -e ${PROJECT}/package.json && echo still-there`]), true, true, null, PROJECT, HOME, true); return spawnSync(b[0], b.slice(1), { encoding: 'utf8' }); })().stdout.trim(), 'still-there', 'the folder itself is still at hand by its path');
  fs.rmSync(path.join(PROJECT, 'package.json')); fs.rmSync(path.join(PROJECT, '.npmrc'));
});
