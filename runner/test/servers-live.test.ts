// Live: the runner as a throwaway user reaches a throwaway user over real ssh, on port 22 and on a
// second sshd on 2222, directly and through a jump server, with a fake firewall helper.
// The sshds run in their own network namespace, reached over a veth pair at 10.77.250.2: a private
// address that is not one of this machine's own (those are refused).
// Runs only as root on Linux with AIWS_SSH_LIVE=1. Everything it makes (two users, a namespace, two
// sshds, keys) is removed afterwards.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { call, waitFor } from './helpers.ts';

const IP = '10.77.250.2';
const NS = 'aiwslive';
const skip = !(process.platform === 'linux' && process.getuid?.() === 0 && process.env.AIWS_SSH_LIVE === '1')
  && 'live ssh test: root on Linux with AIWS_SSH_LIVE=1';
const SRC = 'aiwslsrc';
const DST = 'aiwsldst';
const SRC_HOME = `/home/${SRC}`;
const WORK = `/root/aiws-live-sshd`;
const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');
let runner: ChildProcess | null = null;
let sshd: ChildProcess | null = null;   // the one on 2222, restarted with a new host key
let sshd22: ChildProcess | null = null;
let base = '';
let output = '';

function sh(cmd: string, args: string[]): string {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}
const fp = (pub: string) => sh('ssh-keygen', ['-lf', pub]).split(' ')[1];
const allowLog = () => (existsSync(`${SRC_HOME}/allow.log`) ? readFileSync(`${SRC_HOME}/allow.log`, 'utf8').trim().split('\n').filter(Boolean) : []);

function nsSshd(port: number, key: string): ChildProcess {
  return spawn('ip', ['netns', 'exec', NS, '/usr/sbin/sshd', '-D', '-e', '-p', String(port), '-h', key, '-o', `PidFile=${WORK}/pid${port}`,
    '-o', 'PasswordAuthentication=no', '-o', `AllowUsers=${DST}`], { stdio: 'ignore' });
}
function startSshd(): void { sshd = nsSshd(2222, `${WORK}/host_ed25519`); }
async function stopSshd(): Promise<void> {
  if (sshd && sshd.exitCode === null) { sshd.kill(); await new Promise((r) => sshd!.on('exit', r)); }
  sshd = null;
}
async function waitPort(port: number): Promise<void> {
  await waitFor(() => spawnSync('ip', ['netns', 'exec', NS, 'ss', '-ltn', `sport = :${port}`], { encoding: 'utf8' }).stdout.includes(`:${port}`), `port ${port}`);
}

function cleanup(): void {
  if (runner && runner.exitCode === null) runner.kill('SIGKILL');
  for (const p of [sshd, sshd22]) if (p && p.exitCode === null) p.kill('SIGKILL');
  spawnSync('ip', ['netns', 'pids', NS], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).forEach((pid) => spawnSync('kill', ['-KILL', pid]));
  spawnSync('ip', ['netns', 'del', NS], { stdio: 'ignore' });
  spawnSync('ip', ['link', 'del', 'aiwsl0'], { stdio: 'ignore' });
  for (const u of [SRC, DST]) spawnSync('pkill', ['-KILL', '-u', u]);
  for (const u of [SRC, DST]) spawnSync('userdel', ['-r', u], { stdio: 'ignore' });
  rmSync(WORK, { recursive: true, force: true });
}

before(async () => {
  if (skip) return;
  cleanup();
  for (const u of [SRC, DST]) sh('useradd', ['-m', '-s', '/bin/bash', u]);
  mkdirSync(WORK, { mode: 0o700 });
  sh('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', `${WORK}/host_ed25519`]);
  sh('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', `${WORK}/host22`]);
  sh('ip', ['netns', 'add', NS]);
  sh('ip', ['link', 'add', 'aiwsl0', 'type', 'veth', 'peer', 'name', 'aiwsl1']);
  sh('ip', ['link', 'set', 'aiwsl1', 'netns', NS]);
  sh('ip', ['addr', 'add', '10.77.250.1/30', 'dev', 'aiwsl0']);
  sh('ip', ['link', 'set', 'aiwsl0', 'up']);
  for (const a of [['addr', 'add', `${IP}/30`, 'dev', 'aiwsl1'], ['link', 'set', 'aiwsl1', 'up'], ['link', 'set', 'lo', 'up']]) sh('ip', ['netns', 'exec', NS, 'ip', ...a]);
  sshd22 = nsSshd(22, `${WORK}/host22`);
  startSshd();
  await waitPort(22);
  await waitPort(2222);
  // A fake firewall helper with the real one's interface: logs, and refuses another category.
  writeFileSync(`${SRC_HOME}/fake-allow`, '#!/bin/sh\n[ "$2" = live ] || exit 3\necho "$@" >> ' + `${SRC_HOME}/allow.log\n`, { mode: 0o755 });
  sh('chown', [`${SRC}:${SRC}`, `${SRC_HOME}/fake-allow`]);
  runner = spawn('runuser', ['-u', SRC, '--', 'env', '-i', 'PATH=/usr/bin:/bin', `HOME=${SRC_HOME}`, 'AIWS_CATEGORY=live',
    `AIWS_HOME=${SRC_HOME}/aiws`, 'AIWS_PORT=0', 'AIWS_FAKE=1', `AIWS_ALLOW_CMD=${JSON.stringify([`${SRC_HOME}/fake-allow`])}`,
    process.execPath, MAIN], { stdio: ['ignore', 'pipe', 'pipe'] });
  runner.stdout!.on('data', (d) => { output += d; });
  runner.stderr!.on('data', (d) => { output += d; });
  base = JSON.parse(await waitFor(() => output.split('\n').find((l) => l.startsWith('{"listening"')), 'runner', 10_000)).listening;
});

after(() => { if (!skip) cleanup(); });

function authorize(publicKey: string): void {
  const dir = `/home/${DST}/.ssh`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = `${dir}/authorized_keys`;
  writeFileSync(f, (existsSync(f) ? readFileSync(f, 'utf8') : '') + publicKey + '\n', { mode: 0o600 });
  sh('chown', ['-R', `${DST}:${DST}`, dir]);
}

test('add, read the host key, confirm it, sign in; port 22 and 2222; the opening stays only once ready', { skip }, async () => {
  const main = await call(base, 'POST', '/servers', { name: 'main', host: IP, user: DST, note: 'The box itself.\nBe gentle.' });
  assert.equal(main.status, 200);
  authorize(main.body.publicKey);
  const keyFile = `${SRC_HOME}/aiws/data/ssh/main`;
  assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  assert.equal(statSync(keyFile).uid, Number(sh('id', ['-u', SRC]).trim()));

  let r = await call(base, 'POST', '/servers/main/check', {});
  assert.equal(r.body.state, 'unconfirmed', JSON.stringify(r.body));
  assert.equal(r.body.fingerprint, fp(`${WORK}/host22.pub`));
  assert.equal(r.body.offered, null, 'not while unconfirmed');
  assert.deepEqual(allowLog(), [`open live ${IP} 22`, `close live ${IP} 22`], 'opened for the check only');
  const wrong = 'SHA256:' + 'A'.repeat(43);
  r = await call(base, 'POST', '/servers/main/check', { fingerprint: wrong });
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'fingerprint_mismatch');
  assert.equal(allowLog().at(-1), `close live ${IP} 22`);
  r = await call(base, 'POST', '/servers/main/check', { fingerprint: fp(`${WORK}/host22.pub`) });
  assert.equal(r.body.state, 'ready', JSON.stringify(r.body));
  assert.equal(allowLog().at(-1), `open live ${IP} 22`, 'confirmed and signed in: it stays');

  const alt = await call(base, 'POST', '/servers', { name: 'alt', host: IP, port: 2222, user: DST });
  authorize(alt.body.publicKey);
  r = await call(base, 'POST', '/servers/alt/check', {});
  assert.equal(r.body.fingerprint, fp(`${WORK}/host_ed25519.pub`), 'the key of the sshd on 2222');
  r = await call(base, 'POST', '/servers/alt/check', { fingerprint: r.body.fingerprint });
  assert.equal(r.body.state, 'ready', JSON.stringify(r.body));
  assert.deepEqual(allowLog().slice(-3), [`open live ${IP} 2222`, `close live ${IP} 2222`, `open live ${IP} 2222`]);
});

test('a changed host key fails with a clear detail; only the new fingerprint sent back pins it', { skip }, async () => {
  const before = (await call(base, 'GET', '/servers')).body.servers.find((s: any) => s.name === 'alt');
  await stopSshd();
  rmSync(`${WORK}/host_ed25519`);
  rmSync(`${WORK}/host_ed25519.pub`);
  sh('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', `${WORK}/host_ed25519`]);
  startSshd();
  await waitPort(2222);
  const newFp = fp(`${WORK}/host_ed25519.pub`);
  for (const body of [{}, { fingerprint: before.fingerprint }, { fingerprint: 'SHA256:' + 'B'.repeat(43) }]) {
    const r = await call(base, 'POST', '/servers/alt/check', body);
    assert.equal(r.body.state, 'failed', JSON.stringify(body));
    assert.match(r.body.detail, /host key changed/);
    assert.match(r.body.detail, new RegExp(newFp.replace(/[+/]/g, '\\$&')));
    assert.equal(r.body.fingerprint, before.fingerprint, 'the pinned key stays');
    assert.equal(r.body.offered, newFp, 'what the server shows now, beside it');
    assert.equal(allowLog().at(-1), `close live ${IP} 2222`, 'a failed check leaves nothing open');
  }
  const listed = (await call(base, 'GET', '/servers')).body.servers.find((x: any) => x.name === 'alt');
  assert.deepEqual([listed.fingerprint, listed.offered], [before.fingerprint, newFp]);
  const yes = await call(base, 'POST', '/servers/alt/check', { fingerprint: listed.offered });
  assert.equal(yes.body.state, 'ready', JSON.stringify(yes.body));
  assert.equal(yes.body.fingerprint, newFp, 'the owner\'s explicit yes pins the new key');
  assert.equal(yes.body.offered, null);
  assert.equal(allowLog().at(-1), `open live ${IP} 2222`);
  const again = await call(base, 'POST', '/servers/alt/check', {});
  assert.equal(again.body.state, 'ready', 'and it stays pinned');
});

test('through a jump server: the key is read by the jump, and signing in goes through it', { skip }, async () => {
  const inner = await call(base, 'POST', '/servers', { name: 'inner', host: '127.0.0.1', user: DST, jump: 'main' });
  authorize(inner.body.publicKey);
  let r = await call(base, 'POST', '/servers/inner/check', {});
  assert.equal(r.body.state, 'unconfirmed', JSON.stringify(r.body));
  assert.equal(r.body.fingerprint, fp(`${WORK}/host22.pub`), 'read by the jump server, inside its network');
  r = await call(base, 'POST', '/servers/inner/check', { fingerprint: r.body.fingerprint });
  assert.equal(r.body.state, 'ready', JSON.stringify(r.body));
  assert.equal(allowLog().filter((l) => l.includes('127.0.0.1')).length, 0, 'nothing is opened for an address behind a jump');
});

test('a turn gets the connected servers as ssh.ts expects them, and the note in the instructions', { skip }, async () => {
  const c = (await call(base, 'POST', '/conversations', { servers: ['inner'] })).body;
  await call(base, 'POST', `/conversations/${c.id}/messages`, { text: '{{req}}' });
  const snap = await waitFor(async () => {
    const s = (await call(base, 'GET', `/conversations/${c.id}`)).body;
    return s.messages[1]?.status === 'done' ? s : null;
  }, 'turn');
  const req = JSON.parse(snap.messages[1].text);
  assert.deepEqual(req.servers.map((s: any) => s.name).sort(), ['inner', 'main']);
  for (const s of req.servers) {
    assert.ok(s.hostKeys.length >= 1);
    for (const k of s.hostKeys) assert.match(k, /^ssh-ed25519 [A-Za-z0-9+/]+=*$/, 'only "type base64"');
    assert.equal(s.keyFile, `${SRC_HOME}/aiws/data/ssh/${s.name}`);
  }
  assert.match(req.instructions, /- inner: aiwsldst@127\.0\.0\.1, port 22, reached through main\./);
  assert.ok(!JSON.stringify(snap).includes('PRIVATE KEY'));
});

test('delete closes the firewall only when no other server uses that address and port', { skip }, async () => {
  const twin = await call(base, 'POST', '/servers', { name: 'twin', host: IP, user: DST });
  authorize(twin.body.publicKey);
  const r = await call(base, 'POST', '/servers/twin/check', {});
  await call(base, 'POST', '/servers/twin/check', { fingerprint: r.body.fingerprint });
  const n = allowLog().length;
  assert.equal((await call(base, 'DELETE', '/servers/twin')).status, 204);
  assert.equal(allowLog().length, n, 'main still uses it');
  assert.equal((await call(base, 'DELETE', '/servers/main')).status, 409, 'inner goes through main');
  assert.equal((await call(base, 'DELETE', '/servers/inner')).status, 204);
  assert.equal((await call(base, 'DELETE', '/servers/main')).status, 204);
  assert.equal(allowLog().at(-1), `close live ${IP} 22`);
  assert.equal((await call(base, 'DELETE', '/servers/alt')).status, 204);
  assert.equal(allowLog().at(-1), `close live ${IP} 2222`);
  assert.ok(!existsSync(`${SRC_HOME}/aiws/data/ssh/main`), 'the key is gone');
  assert.ok(!output.includes('PRIVATE KEY'), 'no key in the runner\'s output');
});
