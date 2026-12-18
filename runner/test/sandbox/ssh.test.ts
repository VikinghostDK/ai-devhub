// Connected servers, for real: throwaway users on this machine's sshd are the targets.
// run-on-server.sh makes the keys (in ~/data/ssh, outside the box) and the target users.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sandboxArgs, bwrapLauncher, type SandboxOptions, type Launcher } from '../../src/sandbox.ts';
import { startTurnSsh, cleanLeftovers, AGENT_IN_BOX } from '../../src/ssh.ts';
import { withSsh } from '../../src/adapters/common.ts';
import { createClaudeAdapter } from '../../src/adapters/claude.ts';
import type { ServerAccess, TurnRequest } from '../../src/contract.ts';

const on = process.platform === 'linux' && process.env.AIWS_SSH_TEST === '1';
const skip = on ? false : 'needs the server set-up of run-on-server.sh';
const HOME = os.homedir();
const KEYS = path.join(HOME, 'data', 'ssh');
const STATE = path.join(HOME, 'state');
const PROJECT = path.join(HOME, 'projects', 'site');
const T_USER = process.env.AIWS_SSH_TARGET_USER ?? '', J_USER = process.env.AIWS_SSH_JUMP_USER ?? '';
const hostKey = () => fs.readFileSync(path.join(KEYS, 'hostkey'), 'utf8').trim();

const servers = (): ServerAccess[] => [
  { name: 'target', host: '127.0.0.1', port: 22, user: T_USER, jump: null, note: '', keyFile: path.join(KEYS, 'target'), hostKeys: [hostKey()] },
  { name: 'jumpbox', host: '127.0.0.1', port: 22, user: J_USER, jump: null, note: '', keyFile: path.join(KEYS, 'jumpbox'), hostKeys: [hostKey()] },
  { name: 'viajump', host: 'localhost', port: 22, user: T_USER, jump: 'jumpbox', note: '', keyFile: path.join(KEYS, 'target'), hostKeys: [hostKey()] },
];

const base = (): SandboxOptions => ({ cwd: PROJECT, writable: true, home: HOME, binds: [], env: {} });
const inBox = (o: SandboxOptions, cmd: string) => spawnSync('bwrap', sandboxArgs(['sh', '-c', cmd], o), { encoding: 'utf8', timeout: 60000 });
// turn: the turn's folder; each agent lives in <turn>/ssh-<random>/
const agents = (turn: string) => spawnSync('pgrep', ['-u', String(process.getuid!()), '-f', `ssh-agent -D -a ${turn}/ssh-`], { encoding: 'utf8' }).stdout.trim();
const sshDirs = (turn: string) => { try { return fs.readdirSync(turn).filter(x => x.startsWith('ssh-')); } catch { return []; } };

test('plain ssh, scp, rsync, sftp and git transport work; the key stays outside', { skip }, async () => {
  fs.mkdirSync(path.join(PROJECT, 'www'), { recursive: true });
  fs.writeFileSync(path.join(PROJECT, 'www', 'index.html'), '<p>hi</p>');
  fs.writeFileSync(path.join(PROJECT, 'www', 'app.js'), 'x');
  const ssh = await startTurnSsh(servers(), path.join(STATE, 'turns', 'ssh-1'), HOME);
  try {
    const r = inBox(withSsh(base(), ssh), `
      ssh target 'echo reached as $(whoami)'
      rsync -a www/ target:www-copy/ && ssh target 'ls www-copy | tr "\\n" " "'; echo
      scp -q www/app.js target:app.js && ssh target 'cat app.js'; echo
      echo 'ls' | sftp -q -b - target >/dev/null && echo sftp-ok
      GIT_TERMINAL_PROMPT=0 git ls-remote ssh://target/no-such-repo 2>&1 | grep -qi "repository\\|not found\\|No such" && echo git-ssh-ok
      echo "jump: $(ssh viajump whoami)"
      ssh -v viajump true 2>&1 | grep -o "Authenticated to localhost (via proxy)"
      ls -a ~/.ssh | tr "\\n" " "; echo
      cat ${path.join(KEYS, 'target')} 2>&1 | head -1
      find / -xdev \\( -name target -o -name jumpbox \\) -type f 2>/dev/null | head
      ssh-add -L | wc -l`);
    const out = r.stdout;
    assert.match(out, new RegExp(`reached as ${T_USER}`), out + r.stderr);
    assert.match(out, /app\.js index\.html/);
    assert.match(out, /^x$/m);
    assert.match(out, /sftp-ok/);
    assert.match(out, /git-ssh-ok/);
    assert.match(out, new RegExp("^jump: " + T_USER + "$", "m"), "the jump works");
    assert.match(out, /Authenticated to localhost \(via proxy\)/);
    assert.match(out, /\. \.\. config jumpbox\.pub known_hosts target\.pub viajump\.pub/);
    assert.match(out, /No such file or directory/, 'the private key path does not exist inside');
    assert.doesNotMatch(out, /BEGIN OPENSSH PRIVATE KEY/);
    assert.match(out, /^2$/m, 'the agent holds the two keys, nothing else');
  } finally { ssh.stop(); }
});

test('refused: a server not in the list, a wrong host key; nothing asked interactively', { skip }, async () => {
  const s = servers();
  const wrong = spawnSync('sh', ['-c', `d=$(mktemp -d); ssh-keygen -q -t ed25519 -N '' -f $d/k && cat $d/k.pub; rm -rf $d`], { encoding: 'utf8' }).stdout.trim();
  const list = [s[0], { ...s[0], name: 'liar', hostKeys: [wrong] }];
  const ssh = await startTurnSsh(list, path.join(STATE, 'turns', 'ssh-2'), HOME);
  try {
    const r = inBox(withSsh(base(), ssh), `
      ssh ${T_USER}@127.0.0.1 true 2>&1 | tail -1
      ssh localhost true 2>&1 | tail -1
      ssh other true 2>&1 | tail -1
      ssh liar true 2>&1 | tail -1
      ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null ${J_USER}@127.0.0.1 true 2>&1 | tail -1`);
    const lines = r.stdout.trim().split('\n');
    assert.match(lines[0], /Host key verification failed/, 'by address: not pinned');
    assert.match(lines[1], /Host key verification failed/, 'localhost: not pinned');
    assert.match(lines[2], /Could not resolve hostname other/);
    assert.match(lines[3], /Host key verification failed/, 'a wrong pinned key is refused');
    assert.match(lines[4], /Permission denied/, 'even with checking turned off, no key is offered to a server not in the list');
  } finally { ssh.stop(); }
});

test('the agent is gone when the turn ends: stop, crash of the CLI, SIGKILL of the box, a dead runner', { skip }, async () => {
  const turn = path.join(STATE, 'turns', 'ssh-3');
  const ssh = await startTurnSsh(servers().slice(0, 1), turn, HOME);
  const sock = path.join(turn, sshDirs(turn)[0], 'agent', 'agent.sock');
  assert.ok(fs.existsSync(sock));
  ssh.stop();
  await new Promise(r => setTimeout(r, 300));
  assert.equal(agents(turn), '');
  assert.deepEqual(sshDirs(turn), []);
  const after = spawnSync('ssh-add', ['-l'], { env: { PATH: '/usr/bin', SSH_AUTH_SOCK: sock }, encoding: 'utf8' });
  assert.notEqual(after.status, 0, 'the old socket cannot be used');
  assert.match(inBox(base(), `ls ${AGENT_IN_BOX} 2>&1; ls ~/.ssh 2>&1`).stdout, /No such file[\s\S]*No such file/, 'a box without servers has neither');

  // A real adapter: a stand-in CLI inside the box uses ssh, then crashes; once more with the box killed.
  fs.mkdirSync(PROJECT, { recursive: true });
  fs.writeFileSync(path.join(PROJECT, 'crash.cjs'), `
    const { execFileSync } = require('child_process');
    require('readline').createInterface({ input: process.stdin }).once('line', () => {
      const who = execFileSync('ssh', ['target', 'whoami']).toString().trim();
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-' + who }) + '\\n');
      if (process.argv.includes('--hang')) setInterval(() => {}, 1000); else process.kill(process.pid, 'SIGKILL');
    });`);
  for (const mode of ['crash', 'kill'] as const) {
    let child: ReturnType<Launcher> | null = null;
    const launcher: Launcher = (cmd, o) => (child = bwrapLauncher(mode === 'kill' ? [...cmd, '--hang'] : cmd, o));
    const a = createClaudeAdapter({ category: 't', home: HOME, stateDir: STATE, launcher, boxed: true, command: ['node', path.join(PROJECT, 'crash.cjs')] });
    const req: TurnRequest = { turnId: `ssh-${mode}`, cwd: PROJECT, writable: true, model: 'claude-opus-5-5', effort: null, nativeSessionId: null, instructions: '', prompt: 'go', attachments: [], mcp: [], bypass: false, servers: servers().slice(0, 1) };
    const events: any[] = [];
    const h = a.run(req, e => { events.push(e); if (mode === 'kill' && e.type === 'session') setTimeout(() => child!.kill('SIGKILL'), 100); });
    const end = await h.done;
    assert.equal(end.status, 'failed', mode);
    assert.deepEqual(events.find(e => e.type === 'session'), { type: 'session', nativeSessionId: `s-${T_USER}` }, 'ssh worked from the CLI');
    await new Promise(r => setTimeout(r, 300));
    const dir = path.join(STATE, 'turns', `ssh-${mode}`);
    assert.equal(agents(dir), '', `${mode}: agent gone`);
    assert.deepEqual(sshDirs(dir), [], `${mode}: folder gone`);
  }

  // A runner that died: the agent outlives it; the next start removes it.
  const left = path.join(STATE, 'turns', 'ssh-left');
  await startTurnSsh(servers().slice(0, 1), left, HOME); // never stopped
  assert.notEqual(agents(left), '');
  assert.ok(cleanLeftovers(STATE) >= 1);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(agents(left), '');
  assert.deepEqual(sshDirs(left), []);
});

test('bypass changes nothing in the box, also with servers', { skip }, async () => {
  const seen: string[][] = [];
  const launcher: Launcher = (cmd, o) => { seen.push(sandboxArgs(cmd, o).map(a => a.replace(/ssh-[0-9a-f]{8}/g, 'ssh-X'))); return spawn(process.execPath, ['-e', 'process.exit(3)'], { stdio: ['pipe', 'pipe', 'pipe'] }); };
  for (const bypass of [false, true]) {
    const a = createClaudeAdapter({ category: 't', home: HOME, stateDir: STATE, launcher, boxed: true });
    const end = await a.run({ turnId: 'ssh-bypass', cwd: PROJECT, writable: true, model: 'claude-opus-5-5', effort: null, nativeSessionId: null, instructions: '', prompt: 'go', attachments: [], mcp: [], bypass, servers: servers() }, () => {}).done;
    assert.notEqual(end.status, 'completed', JSON.stringify(end));
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0], seen[1]);
  assert.ok(seen[0].includes(AGENT_IN_BOX) && seen[0].includes(path.join(HOME, '.ssh')));
});

test('codex\'s own inner sandbox lets a command reach the agent and the network', { skip: skip || (spawnSync('codex', ['--version']).status !== 0 && 'no codex') }, async () => {
  const ssh = await startTurnSsh(servers().slice(0, 1), path.join(STATE, 'turns', 'ssh-codex'), HOME);
  try {
    fs.mkdirSync(path.join(HOME, '.codex'), { recursive: true });
    const o = withSsh({ ...base(), binds: [{ src: path.join(HOME, '.codex'), mode: 'rw' }], env: { CODEX_HOME: path.join(HOME, '.codex') } }, ssh);
    const r = inBox(o, `codex sandbox -c sandbox_mode='"workspace-write"' -c sandbox_workspace_write.network_access=true -- sh -c 'ssh target whoami; ssh-add -l | wc -l' 2>&1 | tail -3`);
    assert.match(r.stdout, new RegExp(`^${T_USER}$`, 'm'), r.stdout + r.stderr);
  } finally { ssh.stop(); }
});
