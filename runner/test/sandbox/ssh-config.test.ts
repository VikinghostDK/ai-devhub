import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkServers, sshConfig, knownHosts, hostKeyBody } from '../../src/ssh.ts';
import type { ServerAccess } from '../../src/contract.ts';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const s = (o: Partial<ServerAccess> = {}): ServerAccess => ({ name: 'web', host: 'web.example.com', port: 22, user: 'deploy', jump: null, note: 'the web box', keyFile: '/home/ai-x/data/ssh/web', hostKeys: [KEY], ...o });

test('valid servers pass; a jump must be in the list, no loops', () => {
  assert.equal(checkServers([s(), s({ name: 'db', host: '192.168.1.20', jump: 'web' }), s({ name: 'v6', host: 'fd00::1' })]), null);
  assert.match(checkServers([s({ jump: 'gate' })])!, /jump/);
  assert.match(checkServers([s({ name: 'a', jump: 'b' }), s({ name: 'b', jump: 'a' })])!, /circle/);
  assert.match(checkServers([s(), s()])!, /twice/);
});

test('values that try to inject ssh options or config lines are refused', () => {
  const bad: Partial<ServerAccess>[] = [
    { name: 'web\n  ProxyCommand sh -c id' }, { name: '*' }, { name: 'Web' }, { name: '-oProxyCommand=x' }, { name: '' },
    { host: 'example.com\nProxyCommand x' }, { host: '-oProxyCommand=id' }, { host: 'a b' }, { host: 'host%h' }, { host: 'x;id' },
    { user: 'root\n  LocalCommand id' }, { user: '-l' }, { user: 'a b' },
    { port: 0 }, { port: 70000 }, { port: 22.5 }, { port: '22' as unknown as number },
    { keyFile: 'relative/key' }, { keyFile: '/k\nIdentityFile /etc/shadow' },
    { hostKeys: [] }, { hostKeys: ['not a key'] }, { hostKeys: [KEY + '\n@revoked * ' + KEY] }, { hostKeys: ['ssh-ed25519 AAAA bad*chars'] },
  ];
  for (const b of bad) assert.ok(checkServers([s(b)]), JSON.stringify(b));
  assert.ok(checkServers('nope'));
});

test('the config: one block per server, safe defaults for all hosts', () => {
  const cfg = sshConfig([s(), s({ name: 'db', host: '10.0.0.5', port: 2222, user: 'app', jump: 'web' })], '/home/ai-x/.ssh');
  assert.match(cfg, /Host web\n  HostName web\.example\.com\n  Port 22\n  User deploy\n  HostKeyAlias web\n  IdentityFile \/home\/ai-x\/\.ssh\/web\.pub\n/);
  assert.match(cfg, /Host db\n[\s\S]*  ProxyJump web\n/);
  for (const line of ['IdentityAgent /run/aiws/ssh-agent/agent.sock', 'IdentitiesOnly yes', 'StrictHostKeyChecking yes', 'GlobalKnownHostsFile /dev/null', 'ForwardAgent no', 'ControlMaster no', 'ControlPath none', 'BatchMode yes', 'ConnectTimeout 15', 'ServerAliveInterval 30', 'PermitLocalCommand no', 'UpdateHostKeys no'])
    assert.ok(cfg.includes(`  ${line}\n`), line);
  assert.ok(!/note|the web box/.test(cfg), 'the note never reaches the config');
});

test('known_hosts holds exactly the pinned keys, under the server name', () => {
  assert.equal(knownHosts([s({ hostKeys: [KEY, `[web.example.com]:22 ${KEY} comment`] })]), `web ${KEY}\nweb ${KEY}\n`);
  assert.equal(hostKeyBody('ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY='), 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY=');
  assert.equal(hostKeyBody(42), null);
});
