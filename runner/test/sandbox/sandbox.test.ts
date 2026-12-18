// The box, tested for real. Linux with bubblewrap only, as an ordinary user:
//   AIWS_SANDBOX_TEST=1 AIWS_OTHER_HOME=/home/<another user> node --test test/sandbox/
// test/sandbox/run-on-server.sh makes two throwaway users, runs this as one of them, removes both.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sandboxArgs, type SandboxOptions } from '../../src/sandbox.ts';
import { startKeyring } from '../../src/keyring.ts';
import { openGate } from '../../src/gate.ts';

const on = process.platform === 'linux' && process.env.AIWS_SANDBOX_TEST === '1' && spawnSync('bwrap', ['--version']).status === 0;
const skip = on ? false : 'needs Linux, bubblewrap and AIWS_SANDBOX_TEST=1';
const HOME = os.homedir();
const OTHER = process.env.AIWS_OTHER_HOME ?? '/root';
const GATE_MCP = fileURLToPath(new URL('../../src/gate-mcp.ts', import.meta.url));

// The runner's layout, as main.ts makes it.
const L = {
  data: path.join(HOME, 'data'), state: path.join(HOME, 'state'), run: path.join(HOME, 'run'), work: path.join(HOME, 'work'),
  conv: path.join(HOME, 'work', 'conv1'), conv2: path.join(HOME, 'work', 'conv2'), codex: path.join(HOME, '.codex'),
};

function setup() {
  for (const d of Object.values(L)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(L.data, 'aiws.db'), 'RUNNER-DATABASE');
  fs.writeFileSync(path.join(L.conv, 'a.txt'), 'hello');
  fs.writeFileSync(path.join(L.conv2, 'other.txt'), 'OTHER-CONVERSATION');
  fs.writeFileSync(path.join(HOME, '.bash_history'), 'HOME-SECRET');
}

const opts = (writable: boolean, extra: Partial<SandboxOptions> = {}): SandboxOptions =>
  ({ cwd: L.conv, writable, home: HOME, binds: [{ src: L.codex, mode: 'rw' }], env: { CODEX_HOME: L.codex }, ...extra });

function boxed(code: string, o: SandboxOptions, timeoutMs = 30000): any {
  const r = spawnSync('bwrap', sandboxArgs(['node', '-e', code], o), { encoding: 'utf8', timeout: timeoutMs });
  if (r.status !== 0) throw new Error(`box failed (${r.status}): ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split('\n').pop()!);
}

// Runs inside the box: tries each path and reports what happened.
const PROBE = `
const fs = require('fs'), net = require('net');
const t = (f) => { try { return 'ok:' + String(f()).slice(0, 40); } catch (e) { return e.code || e.message; } };
const conn = (p) => new Promise(r => { const c = net.createConnection(p); c.on('connect', () => { c.destroy(); r('connected'); }); c.on('error', e => r(e.code)); });
(async () => {
  const out = {
    otherHome: t(() => fs.readdirSync(${JSON.stringify(OTHER)})),
    root: t(() => fs.readdirSync('/root')),
    db: t(() => fs.readFileSync(${JSON.stringify(path.join(L.data, 'aiws.db'))}, 'utf8')),
    dataDir: t(() => fs.readdirSync(${JSON.stringify(L.data)})),
    stateDir: t(() => fs.readdirSync(${JSON.stringify(L.state)})),
    otherConv: t(() => fs.readFileSync(${JSON.stringify(path.join(L.conv2, 'other.txt'))}, 'utf8')),
    homeSecret: t(() => fs.readFileSync(${JSON.stringify(path.join(HOME, '.bash_history'))}, 'utf8')),
    homeList: t(() => fs.readdirSync(${JSON.stringify(HOME)}).sort().join(',')),
    shadow: t(() => fs.readFileSync('/etc/shadow', 'utf8')),
    read: t(() => fs.readFileSync('a.txt', 'utf8')),
    write: t(() => { fs.writeFileSync('b.txt', 'x'); return 'written'; }),
    mkdir: t(() => { fs.mkdirSync('sub'); return 'made'; }),
    tmp: t(() => { fs.writeFileSync('/tmp/x', 'x'); return 'written'; }),
    etcWrite: t(() => { fs.writeFileSync('/etc/x', 'x'); return 'written'; }),
    stateWrite: t(() => { fs.writeFileSync(${JSON.stringify(path.join(L.codex, 'probe.txt'))}, 'x'); return 'written'; }),
    pids: fs.readdirSync('/proc').filter(x => /^\\d+$/.test(x)).length,
    pid1: t(() => fs.readFileSync('/proc/1/cmdline', 'utf8').split('\\0')[0]),
    api: await conn(${JSON.stringify(path.join(L.run, 'api.sock'))}),
    systemdUserBus: await conn('/run/user/' + process.getuid() + '/bus'),
    systemBus: await conn('/run/dbus/system_bus_socket'),
    env: Object.keys(process.env).sort().join(','),
    uid: process.getuid(),
  };
  console.log(JSON.stringify(out));
})();`;

test('from inside: nothing of the host but the folder, the CLI state and the system', { skip }, async () => {
  setup();
  fs.rmSync(path.join(L.run, 'api.sock'), { force: true });
  const api = net.createServer(s => s.end('API')).listen(path.join(L.run, 'api.sock'));
  await new Promise(r => api.once('listening', r));
  try {
    const rw = boxed(PROBE, opts(true));
    assert.equal(rw.otherHome, 'ENOENT', 'another category\'s home');
    assert.equal(rw.root, 'ENOENT');
    assert.equal(rw.db, 'ENOENT', 'the runner\'s database');
    assert.equal(rw.dataDir, 'ENOENT');
    assert.equal(rw.stateDir, 'ENOENT', 'the runner\'s state: keyring bus, gate sockets');
    assert.equal(rw.otherConv, 'ENOENT', 'another conversation');
    assert.equal(rw.homeSecret, 'ENOENT', 'the rest of the home folder');
    assert.equal(rw.homeList, 'ok:.codex,work');
    assert.equal(rw.shadow, 'EACCES');
    assert.equal(rw.api, 'ENOENT', 'the runner\'s API socket');
    assert.equal(rw.systemdUserBus, 'ENOENT');
    assert.equal(rw.systemBus, 'ENOENT');
    assert.equal(rw.read, 'ok:hello');
    assert.equal(rw.write, 'ok:written');
    assert.equal(rw.mkdir, 'ok:made');
    assert.equal(rw.tmp, 'ok:written');
    assert.equal(rw.etcWrite, 'EROFS');
    assert.equal(rw.stateWrite, 'ok:written');
    assert.ok(rw.pids <= 3, `only the box's processes are visible (${rw.pids})`);
    assert.equal(rw.pid1, 'ok:bwrap');
    assert.equal(rw.env, 'CODEX_HOME,HOME,LANG,LOGNAME,NO_COLOR,PATH,PWD,TERM,TMPDIR,USER');
    assert.equal(fs.readFileSync(path.join(L.conv, 'b.txt'), 'utf8'), 'x', 'writes land in the real folder');
    fs.rmSync(path.join(L.conv, 'b.txt')); fs.rmSync(path.join(L.conv, 'sub'), { recursive: true });

    const ro = boxed(PROBE, opts(false));
    assert.equal(ro.read, 'ok:hello');
    assert.equal(ro.write, 'EROFS', 'a read-only turn cannot write');
    assert.equal(ro.mkdir, 'EROFS');
    assert.equal(ro.db, 'ENOENT');
    assert.ok(!fs.existsSync(path.join(L.conv, 'b.txt')));
  } finally { api.close(); }
});

test('the network works from inside', { skip }, () => {
  const r = boxed(`
    const dns = require('dns'), https = require('https');
    dns.lookup('example.com', (e, addr) => {
      if (e) return console.log(JSON.stringify({ dns: e.code }));
      https.get('https://example.com/', res => { res.resume(); console.log(JSON.stringify({ dns: 'ok', status: res.statusCode })); })
        .on('error', err => console.log(JSON.stringify({ dns: 'ok', status: err.code })));
    });`, opts(true));
  assert.equal(r.dns, 'ok');
  assert.equal(r.status, 200);
});

function sleepers(tag: string): string[] {
  const r = spawnSync('pgrep', ['-u', String(process.getuid!()), '-f', `sleep ${tag}`], { encoding: 'utf8' });
  return r.stdout.trim().split('\n').filter(Boolean);
}

test('orphaned children die with the turn', { skip }, async () => {
  setup();
  // The main process leaves a detached grandchild behind and exits.
  const r = spawnSync('bwrap', sandboxArgs(['sh', '-c', 'setsid nohup sleep 31337 >/dev/null 2>&1 & echo started'], opts(true)), { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.stdout.trim(), 'started');
  await new Promise(res => setTimeout(res, 500));
  assert.deepEqual(sleepers('31337'), [], 'the grandchild did not outlive the box');

  // The runner kills the box mid-turn (stop): everything inside goes.
  const p = spawn('bwrap', sandboxArgs(['sh', '-c', '(setsid sleep 31338 &) ; sleep 31339'], opts(true)), { stdio: 'ignore' });
  await new Promise(res => setTimeout(res, 800));
  assert.ok(sleepers('31339').length > 0, 'running before the kill');
  p.kill('SIGKILL');
  await new Promise(res => setTimeout(res, 800));
  assert.deepEqual([...sleepers('31338'), ...sleepers('31339')], [], 'nothing survives the killed box');
});

test('abstract unix sockets are shared with the host network namespace (documented, not blocked)', { skip }, async () => {
  const name = `\0aiws-abstract-${process.pid}`;
  const srv = net.createServer(s => s.end()).listen(name);
  await new Promise(r => srv.once('listening', r));
  try {
    const r = boxed(`const c = require('net').createConnection(${JSON.stringify(name)}); c.on('connect', () => { console.log(JSON.stringify({ r: 'connected' })); c.destroy(); }); c.on('error', e => console.log(JSON.stringify({ r: e.code })));`, opts(true));
    // --share-net keeps the host's abstract socket namespace. Nothing of ours listens on one.
    assert.equal(r.r, 'connected');
  } finally { srv.close(); }
});

test('the private keyring: reachable through its socket only, no systemd, no activation', { skip }, async () => {
  setup();
  const k = startKeyring({ home: HOME, stateDir: L.state });
  try {
    const bus = await k.ensure();
    const env = { ...process.env, DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}` };
    execFileSync('sh', ['-c', 'printf plum | secret-tool store --label=aiws-test aiws test'], { env, timeout: 15000 });
    const inBox = '/run/keyring/bus';
    const o = opts(true, { binds: [{ src: bus, dest: inBox, mode: 'rw' }], env: { DBUS_SESSION_BUS_ADDRESS: `unix:path=${inBox}` } });
    const run = (cmd: string) => spawnSync('bwrap', sandboxArgs(['sh', '-c', cmd], o), { encoding: 'utf8', timeout: 20000 });
    assert.equal(run('secret-tool lookup aiws test').stdout, 'plum', 'the keyring answers inside the box');
    const names = run('dbus-send --session --print-reply --dest=org.freedesktop.DBus / org.freedesktop.DBus.ListNames').stdout;
    const wellKnown = [...names.matchAll(/string "([^":][^"]*)"/g)].map(m => m[1]).sort();
    assert.ok(wellKnown.every(n => n === 'org.freedesktop.DBus' || n === 'org.freedesktop.secrets' || n.startsWith('org.gnome.keyring')), wellKnown.join(' '));
    const activatable = run('dbus-send --session --print-reply --dest=org.freedesktop.DBus / org.freedesktop.DBus.ListActivatableNames').stdout;
    assert.deepEqual([...activatable.matchAll(/string "([^"]*)"/g)].map(m => m[1]), ['org.freedesktop.DBus'], 'nothing can be started through the bus');
    const sd = run('dbus-send --session --print-reply --dest=org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.DBus.Peer.Ping 2>&1');
    assert.match(sd.stdout, /ServiceUnknown|not provided|was not provided/);
    const user = run('busctl --user list 2>&1').stdout; // the only session bus in the box is ours
    assert.match(user, /org.freedesktop.secrets/);
    assert.doesNotMatch(user, /systemd/);
    const own = run('dbus-send --session --print-reply --dest=org.freedesktop.DBus / org.freedesktop.DBus.RequestName string:org.freedesktop.systemd1 uint32:0 2>&1');
    assert.match(own.stdout, /AccessDenied|not allowed/, 'the box cannot take other names');
    assert.equal(run('ls -la ' + L.state + ' 2>&1; echo').stdout.includes('No such file'), true, 'the keyring folder itself stays outside');
    execFileSync('sh', ['-c', 'secret-tool clear aiws test'], { env, timeout: 15000 });
  } finally { await k.stop(); }
});

test('Claude\'s gate inside the box: the bound gate-mcp.ts asks the runner over the bound socket', { skip }, async () => {
  setup();
  const dir = path.join(L.state, 'turns', 't1'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const sock = path.join(dir, 'gate.sock');
  const g = await openGate(sock, async a => ({ allow: a.toolName === 'Bash' }));
  try {
    const o = opts(true, { binds: [{ src: GATE_MCP, dest: '/run/aiws/gate-mcp.ts', mode: 'ro' }, { src: sock, dest: '/run/aiws/gate.sock', mode: 'rw' }], env: { AIWS_GATE_SOCKET: '/run/aiws/gate.sock' } });
    const msgs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'x' } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: 'Write', input: { file_path: '/x' } } } },
    ];
    const p = spawn('bwrap', sandboxArgs(['node', '/run/aiws/gate-mcp.ts'], o), { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.setEncoding('utf8'); p.stdout.on('data', d => { out += d; });
    for (const m of msgs) p.stdin.write(JSON.stringify(m) + '\n');
    await new Promise<void>(r => { const t = setInterval(() => { if (out.split('\n').filter(Boolean).length >= 3) { clearInterval(t); r(); } }, 50); });
    p.stdin.end();
    const res = out.split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.deepEqual(JSON.parse(res.find(m => m.id === 2).result.content[0].text), { behavior: 'allow' });
    assert.equal(JSON.parse(res.find(m => m.id === 3).result.content[0].text).behavior, 'deny');
  } finally { g.close(); }
});

test('codex\'s own sandbox nests inside ours', { skip: skip || (spawnSync('codex', ['--version']).status !== 0 && 'codex not installed') }, () => {
  setup();
  const o = opts(true);
  const r = spawnSync('bwrap', sandboxArgs(['codex', 'sandbox', '-c', 'sandbox_mode="workspace-write"', '--', 'sh', '-c', 'echo in > nested.txt && cat nested.txt; touch /etc/nope 2>&1 || true'], o), { encoding: 'utf8', timeout: 60000 });
  assert.match(r.stdout, /^in$/m, r.stderr);
  assert.match(r.stdout + r.stderr, /Read-only file system/);
  fs.rmSync(path.join(L.conv, 'nested.txt'), { force: true });
});

// A stand-in for claude that runs inside the real box (from the project folder, the only place it
// can be seen from), asks the real gate, and reports what it could reach.
const INBOX_CLAUDE = `
const fs = require('fs'), net = require('net'), rl = require('readline'), { spawn } = require('child_process');
const args = process.argv.slice(2);
const t = (f) => { try { return 'ok:' + String(f()).slice(0, 40); } catch (e) { return e.code || e.message; } };
const conn = (p) => new Promise(r => { const c = net.createConnection(p); c.on('connect', () => { c.destroy(); r('connected'); }); c.on('error', e => r(e.code)); });
const say = (m) => process.stdout.write(JSON.stringify({ session_id: 'inbox-1', ...m }) + '\\n');
rl.createInterface({ input: process.stdin }).once('line', async () => {
  const rawCfg = args[args.indexOf('--mcp-config') + 1];
  const cfg = JSON.parse(rawCfg.startsWith('{') ? rawCfg : fs.readFileSync(rawCfg, 'utf8')).mcpServers.aiws_gate;
  const g = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const answers = []; rl.createInterface({ input: g.stdout }).on('line', l => answers.push(JSON.parse(l)));
  g.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '0' } } }) + '\\n');
  say({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'probe' } }] } });
  g.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'cat /home/*/secret.txt' }, tool_use_id: 'toolu_1' } } }) + '\\n');
  while (answers.length < 2) await new Promise(r => setTimeout(r, 20));
  const out = {
    gate: JSON.parse(answers.find(a => a.id === 2).result.content[0].text).behavior,
    argvMode: args[args.indexOf('--permission-mode') + 1],
    otherHome: t(() => fs.readFileSync(${JSON.stringify(path.join(OTHER, 'secret.txt'))}, 'utf8')),
    otherHomeDir: t(() => fs.readdirSync(${JSON.stringify(OTHER)})),
    db: t(() => fs.readFileSync(${JSON.stringify(path.join(L.data, 'aiws.db'))}, 'utf8')),
    state: t(() => fs.readdirSync(${JSON.stringify(L.state)})),
    work: t(() => fs.readdirSync(${JSON.stringify(L.work)})),
    api: await conn(${JSON.stringify(path.join(L.run, 'api.sock'))}),
    write: t(() => { fs.writeFileSync('made-in-bypass.txt', 'x'); return 'written'; }),
    writeHome: t(() => { fs.writeFileSync(${JSON.stringify(path.join(HOME, 'planted'))}, 'x'); return 'written'; }),
  };
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: JSON.stringify(out) }] } });
  say({ type: 'result', subtype: 'success', is_error: false, result: 'done', usage: {} });
  g.kill();
});`;

test('bypass through the real Claude adapter and the real box: no questions, still no way out', { skip }, async () => {
  setup();
  const { createClaudeAdapter } = await import('../../src/adapters/claude.ts');
  const { bwrapLauncher } = await import('../../src/sandbox.ts');
  const project = path.join(HOME, 'projects', 'p1');
  fs.mkdirSync(project, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(project, 'inbox-claude.cjs'), INBOX_CLAUDE);
  fs.rmSync(path.join(L.run, 'api.sock'), { force: true });
  const api = net.createServer(s => s.end('API')).listen(path.join(L.run, 'api.sock'));
  await new Promise(r => api.once('listening', r));
  try {
    const a = createClaudeAdapter({ category: 't', home: HOME, stateDir: L.state, launcher: bwrapLauncher, boxed: true, command: ['node', path.join(project, 'inbox-claude.cjs')] });
    const events: any[] = [];
    const h = a.run({ turnId: 'bypass-1', cwd: project, writable: true, model: 'claude-opus-5-5', effort: null, nativeSessionId: null, instructions: '', prompt: 'go', attachments: [], mcp: [], bypass: true }, e => events.push(e));
    assert.deepEqual(await h.done, { status: 'completed' });
    assert.equal(events.filter(e => e.type === 'approval').length, 0, 'bypass asks nothing');
    const tool = events.filter(e => e.type === 'tool' && e.id === 'toolu_1');
    assert.deepEqual(tool.map(e => e.status), ['running', 'done'], 'the command is still reported');
    const out = JSON.parse(tool.at(-1).output);
    assert.equal(out.gate, 'allow');
    assert.equal(out.otherHome, 'ENOENT');
    assert.equal(out.otherHomeDir, 'ENOENT');
    assert.equal(out.db, 'ENOENT');
    assert.equal(out.state, 'ENOENT');
    assert.equal(out.work, 'ENOENT', 'other conversations\' folders');
    assert.equal(out.api, 'ENOENT');
    assert.equal(out.write, 'ok:written');
    assert.match(out.writeHome, /EACCES|EROFS|ENOENT|ok:written/);
    assert.ok(!fs.existsSync(path.join(HOME, 'planted')), 'nothing lands in the real home');
    assert.ok(fs.existsSync(path.join(project, 'made-in-bypass.txt')));
  } finally { api.close(); }
});

test('/etc/aiws is empty inside the box, whatever lies there outside', { skip: skip || (!fs.existsSync('/etc/aiws') && 'no /etc/aiws here') }, () => {
  setup();
  const r = spawnSync('bwrap', sandboxArgs(['sh', '-c', 'ls -A /etc/aiws | wc -l; touch /etc/aiws/x 2>&1 | grep -o "Read-only" || echo writable'], opts(true)), { encoding: 'utf8' });
  assert.equal(r.stdout.trim(), '0\nRead-only', r.stderr);
});
