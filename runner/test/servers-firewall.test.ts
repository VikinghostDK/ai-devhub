// Firewall openings only for a confirmed, signed-in server and never this machine; a close counts only when the
// helper confirmed it; a server's account change switches bypass off; new args mean a new program.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ApiError } from '../src/files.ts';
import { makeRunner, removeHome, tempHome, waitFor } from './helpers.ts';
import type { TestRunner } from './helpers.ts';

const homes: string[] = [];
after(() => { for (const h of homes) removeHome(h); });

// A fake firewall helper: logs every call; refuses "close" while the flag file exists.
function fakeAllow(home: string): { cmd: string[]; log: () => string[]; failClose: (on: boolean) => void } {
  const script = join(home, 'fake-allow.mjs');
  const log = join(home, 'allow.log');
  const flag = join(home, 'fail-close');
  writeFileSync(script, `import fs from 'node:fs';
const a = process.argv.slice(2);
if (a[0] === 'close' && fs.existsSync(${JSON.stringify(flag)})) { process.stderr.write('refused: still present'); process.exit(3); }
fs.appendFileSync(${JSON.stringify(log)}, a.join(' ') + '\\n');`);
  return {
    cmd: [process.execPath, script],
    log: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []),
    failClose: (on) => { if (on) writeFileSync(flag, ''); else if (existsSync(flag)) removeHome(flag); },
  };
}

async function runner(home = tempHome(), allow = fakeAllow(home)) {
  homes.push(home);
  const t = await makeRunner({}, home) as TestRunner;
  // The engine is made by makeRunner; give its servers the fake helper, a fake DNS and a known "own" address.
  const sv: any = t.runner.engine.servers;
  sv.allowCmd = allow.cmd;
  sv.resolveHost = async (h: string) => ({ 'nas.lan': '192.168.77.5', 'ns.lan': '10.88.2.2', 'me.lan': '192.168.1.40' } as Record<string, string>)[h] ?? h;
  sv.ownAddresses = () => ['192.168.1.40'];
  return { t, sv, allow };
}

const KEY = { key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl', fingerprint: 'SHA256:' + 'K'.repeat(43) };

test('a check opens the firewall only while it runs; it stays only once confirmed and signed in', async () => {
  const { t, sv, allow } = await runner();
  try {
    await t.api('POST', '/servers', { name: 'nas', host: 'nas.lan', user: 'u' });
    // Unreachable: opened for the check, closed again.
    sv.scan = async () => { throw new ApiError(502, 'no_host_key', 'no answer'); };
    assert.equal((await t.api('POST', '/servers/nas/check', {})).body.state, 'failed');
    assert.deepEqual(allow.log(), ['open test 192.168.77.5 22', 'close test 192.168.77.5 22']);
    // Read but not yet confirmed: closed again too.
    sv.scan = async () => KEY;
    assert.equal((await t.api('POST', '/servers/nas/check', {})).body.state, 'unconfirmed');
    assert.equal(allow.log().at(-1), 'close test 192.168.77.5 22');
    // Confirmed but the sign-in fails: closed.
    sv.signIn = async () => ({ ok: false, detail: 'refused' });
    assert.equal((await t.api('POST', '/servers/nas/check', { fingerprint: KEY.fingerprint })).body.state, 'failed');
    assert.equal(allow.log().at(-1), 'close test 192.168.77.5 22');
    // Confirmed and signed in: the opening stays.
    sv.signIn = async () => ({ ok: true, detail: null });
    const n = allow.log().length;
    assert.equal((await t.api('POST', '/servers/nas/check', {})).body.state, 'ready');
    assert.deepEqual(allow.log().slice(n), ['open test 192.168.77.5 22']);
    assert.equal(t.runner.store.getServer('nas')!.opened, '192.168.77.5:22');
    // Checked again and it fails now: the opening goes.
    sv.scan = async () => { throw new ApiError(502, 'no_host_key', 'gone'); };
    await t.api('POST', '/servers/nas/check', {});
    assert.equal(allow.log().at(-1), 'close test 192.168.77.5 22');
    assert.equal(t.runner.store.getServer('nas')!.opened, null);
  } finally { await t.close(); }
});

test('an address in 10.88.0.0/16 or of this machine is never opened, whatever the name resolves to', async () => {
  const { t, allow } = await runner();
  try {
    for (const [name, host] of [['ns', 'ns.lan'], ['me', 'me.lan'], ['lit', '10.88.0.1']]) {
      await t.api('POST', '/servers', { name, host, user: 'u' });
      const r = await t.api('POST', `/servers/${name}/check`, {});
      assert.equal(r.body.state, 'failed', name);
      assert.match(r.body.detail, /this machine or of its own networks/);
    }
    assert.deepEqual(allow.log(), []);
  } finally { await t.close(); }
});

test('an opening left by a crash in the middle of a check is closed at the next start', async () => {
  const home = tempHome();
  const first = await runner(home);
  try {
    await first.t.api('POST', '/servers', { name: 'nas', host: 'nas.lan', user: 'u' });
    const s = first.t.runner.store.getServer('nas')!;
    first.t.runner.store.putServer({ ...s, opening: '192.168.77.5:22' }); // as if the runner died during the check
  } finally { await first.t.close(); }
  const t = await makeRunner({ allowCmd: first.allow.cmd } as any, home);
  try {
    await t.runner.engine.servers.settled;
    assert.deepEqual(first.allow.log(), ['close test 192.168.77.5 22']);
    assert.equal(t.runner.store.getServer('nas')!.opening, null);
  } finally { await t.close(); }
});

test('a close the helper refused is kept and tried again until it is confirmed', async () => {
  const home = tempHome();
  const first = await runner(home);
  const { sv, allow } = first;
  try {
    await first.t.api('POST', '/servers', { name: 'nas', host: 'nas.lan', user: 'u' });
    sv.scan = async () => KEY;
    sv.signIn = async () => ({ ok: true, detail: null });
    await first.t.api('POST', '/servers/nas/check', { fingerprint: KEY.fingerprint });
    allow.failClose(true);
    assert.equal((await first.t.api('DELETE', '/servers/nas')).status, 204);
    assert.deepEqual(first.t.runner.store.pendingCloses(), ['192.168.77.5:22'], 'not counted as closed');
    await sv.retryPendingCloses();
    assert.deepEqual(first.t.runner.store.pendingCloses(), ['192.168.77.5:22'], 'still refused: still pending');
  } finally { await first.t.close(); }
  // The next start tries again; now the helper confirms it.
  allow.failClose(false);
  const t = await makeRunner({ allowCmd: allow.cmd } as any, home);
  try {
    await t.runner.engine.servers.settled;
    assert.deepEqual(t.runner.store.pendingCloses(), []);
    assert.equal(allow.log().at(-1), 'close test 192.168.77.5 22');
  } finally { await t.close(); }
});

test('changing a server\'s account switches bypass off where it can be reached; refused while a turn holds it', async () => {
  const { t } = await runner();
  try {
    await t.api('POST', '/servers', { name: 'hop', host: 'hop.example', user: 'j' });
    await t.api('POST', '/servers', { name: 'db', host: 'db.example', user: 'pg', jump: 'hop' });
    for (const n of ['hop', 'db']) { const s = t.runner.store.getServer(n)!; t.runner.store.putServer({ ...s, state: 'ready', hostKeys: [KEY.key] }); }
    const a = await t.conversation({ servers: ['db'], bypass: true, confirm: { bypass: true, servers: ['db', 'hop'] } });
    const b = await t.conversation({ servers: ['db'], bypass: true, confirm: { bypass: true, servers: ['db', 'hop'] } });
    const other = await t.conversation({ bypass: true });
    assert.equal(a.bypass, true);
    // A note changes nothing about the account.
    await t.api('PATCH', '/servers/hop', { note: 'just a note' });
    assert.equal((await t.api('GET', `/conversations/${a.id}`)).body.conversation.bypass, true);
    // The jump server's user changes: every conversation that can reach it loses bypass.
    assert.equal((await t.api('PATCH', '/servers/hop', { user: 'root' })).status, 200);
    for (const c of [a, b]) assert.equal((await t.api('GET', `/conversations/${c.id}`)).body.conversation.bypass, false, c.id);
    assert.equal((await t.api('GET', `/conversations/${other.id}`)).body.conversation.bypass, true, 'others are untouched');
    // While a turn holds it, no change at all.
    for (const n of ['hop', 'db']) { const s = t.runner.store.getServer(n)!; t.runner.store.putServer({ ...s, state: 'ready', hostKeys: [KEY.key] }); }
    await t.post(a.id, '{{hang}}');
    await waitFor(async () => (await t.api('GET', `/conversations/${a.id}`)).body.messages.at(-1)?.status === 'running', 'running');
    const r = await t.api('PATCH', '/servers/db', { port: 2222 });
    assert.deepEqual([r.status, r.body.error.code], [409, 'busy']);
    assert.equal(t.runner.store.getServer('db')!.port, 22);
    await t.api('POST', `/conversations/${a.id}/stop`);
    await t.idle(a.id);
  } finally { await t.close(); }
});

test('other args are another program: no saved values carried over', async () => {
  const { t } = await runner();
  try {
    await t.api('PUT', '/mcp/pkg', { command: 'aiws-test-no-such-program', args: ['pkg-one'], env: { TOKEN: 'sekrit-one' } });
    const file = join(t.home, 'data', 'mcp', 'pkg.secrets.json');
    assert.match(readFileSync(file, 'utf8'), /sekrit-one/);
    await t.api('PUT', '/mcp/pkg', { command: 'aiws-test-no-such-program', args: ['pkg-one'], env: { TOKEN: null } });
    assert.match(readFileSync(file, 'utf8'), /sekrit-one/, 'the same program keeps them');
    const r = await t.api('PUT', '/mcp/pkg', { command: 'aiws-test-no-such-program', args: ['pkg-two'], env: { TOKEN: null } });
    assert.equal(r.status, 400, 'nothing to keep for another program');
    await t.api('PUT', '/mcp/pkg', { command: 'aiws-test-no-such-program', args: ['pkg-two'] });
    assert.ok(!readFileSync(file, 'utf8').includes('sekrit-one'));
  } finally { await t.close(); }
});

test('neon-3: a server cannot be removed while its check runs, so the check always closes its opening', async () => {
  const { t, sv, allow } = await runner();
  try {
    await t.api('POST', '/servers', { name: 'nas', host: 'nas.lan', user: 'u' });
    let release: (() => void) | null = null;
    sv.scan = () => new Promise((_, reject) => { release = () => reject(new ApiError(502, 'no_host_key', 'no answer')); });
    const checking = t.api('POST', '/servers/nas/check', {});
    await waitFor(() => release !== null && allow.log().includes('open test 192.168.77.5 22'), 'the check, under way with its opening');
    const r = await t.api('DELETE', '/servers/nas');
    assert.deepEqual([r.status, r.body.error.code], [409, 'checking']);
    release!();
    await checking;
    assert.deepEqual(allow.log(), ['open test 192.168.77.5 22', 'close test 192.168.77.5 22']);
    assert.equal((await t.api('DELETE', '/servers/nas')).status, 204, 'once the check is done');
  } finally { await t.close(); }
});
