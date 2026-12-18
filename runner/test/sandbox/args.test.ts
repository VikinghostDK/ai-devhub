import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sandboxArgs, sandboxEnv } from '../../src/sandbox.ts';

const base = { cwd: '/home/ai-x/work/c1', writable: true, home: '/home/ai-x', binds: [{ src: '/home/ai-x/.codex', mode: 'rw' as const }], env: { CODEX_HOME: '/home/ai-x/.codex' } };
const exists = (p: string) => p !== '/usr/lib32';
const pairs = (a: string[], flag: string) => a.flatMap((x, i) => x === flag ? [[a[i + 1], a[i + 2]]] : []);

test('namespaces, system folders, empty /home /run /tmp', () => {
  const a = sandboxArgs(['codex', 'app-server'], base, exists);
  for (const f of ['--unshare-all', '--share-net', '--die-with-parent', '--new-session', '--clearenv']) assert.ok(a.includes(f), f);
  assert.deepEqual(pairs(a, '--ro-bind').slice(0, 2), [['/usr', '/usr'], ['/etc', '/etc']]);
  for (const t of ['/tmp', '/run', '/home', '/var/tmp']) assert.equal(a[a.indexOf(t) - 1], '--tmpfs', t);
  assert.deepEqual(pairs(a, '--symlink').map(p => p[1]), ['/bin', '/sbin', '/lib', '/lib64']);
  assert.deepEqual(a.slice(-3), ['--', 'codex', 'app-server']);
});

test('the folder is bound last, writable or read-only, and becomes the working directory', () => {
  const rw = sandboxArgs(['x'], base, exists);
  const i = rw.lastIndexOf('--bind');
  assert.deepEqual(rw.slice(i, i + 5), ['--bind', base.cwd, base.cwd, '--chdir', base.cwd]);
  const ro = sandboxArgs(['x'], { ...base, writable: false }, exists);
  assert.ok(!pairs(ro, '--bind').some(p => p[0] === base.cwd), 'no writable bind of the folder');
  assert.ok(pairs(ro, '--ro-bind').some(p => p[0] === base.cwd));
  assert.ok(ro.indexOf('--ro-bind', ro.indexOf('/home/ai-x/.codex')) > ro.indexOf('/home/ai-x/.codex'), 'after the state folder');
});

test('state folder and extra binds; optional ones skipped when missing', () => {
  const a = sandboxArgs(['x'], { ...base, binds: [...base.binds, { src: '/srv/s.sock', dest: '/run/aiws/gate.sock', mode: 'rw' }, { src: '/nope', mode: 'ro', optional: true }] }, p => p !== '/nope');
  assert.deepEqual(pairs(a, '--bind').slice(0, 2), [['/home/ai-x/.codex', '/home/ai-x/.codex'], ['/srv/s.sock', '/run/aiws/gate.sock']]);
  assert.ok(!a.includes('/nope'));
  assert.throws(() => sandboxArgs(['x'], { ...base, cwd: 'relative' }), /absolute/);
  assert.throws(() => sandboxArgs([], base), /empty/);
});

test('environment: cleared, then only the allowlist and what the adapter sets', () => {
  const env = sandboxEnv(base, { PATH: '/evil', HOME: '/root', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/0/bus', SSH_AUTH_SOCK: '/tmp/ssh', HTTPS_PROXY: 'http://p:3128', AIWS_TOKEN: 'secret', LANG: 'da_DK.UTF-8' });
  assert.deepEqual(env, { LANG: 'da_DK.UTF-8', HTTPS_PROXY: 'http://p:3128', PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/home/ai-x', TMPDIR: '/tmp', TERM: 'dumb', NO_COLOR: '1', USER: 'ai-x', LOGNAME: 'ai-x', CODEX_HOME: '/home/ai-x/.codex' });
  const a = sandboxArgs(['x'], base, exists);
  const set = pairs(a, '--setenv').map(p => p[0]);
  assert.ok(!set.includes('DBUS_SESSION_BUS_ADDRESS') && !set.includes('SSH_AUTH_SOCK'));
});

test('the CLI install tree is visible read-only, nothing else of /opt', () => {
  const a = sandboxArgs(['x'], base, exists);
  assert.deepEqual(pairs(a, '--ro-bind-try'), [['/run/systemd/resolve', '/run/systemd/resolve'], ['/opt/ai-cli', '/opt/ai-cli']]);
  assert.ok(!a.some((x, i) => x === '/opt' || (x.startsWith('/opt/') && x !== '/opt/ai-cli')), 'no /opt/aiws, no other /opt');
});

test('the install\'s settings folder is an empty read-only folder in every box, when it exists', () => {
  const a = sandboxArgs(['x'], base, (p) => exists(p) || p === '/etc/aiws');
  const i = a.indexOf('/etc/aiws');
  assert.equal(a[i - 1], '--tmpfs');
  assert.deepEqual(a.slice(i + 1, i + 3), ['--remount-ro', '/etc/aiws']);
  assert.ok(a.indexOf('/etc') < i, 'after /etc itself');
  assert.ok(!sandboxArgs(['x'], base, (p) => exists(p) && p !== '/etc/aiws').includes('/etc/aiws'), 'no mount point is made where there is none');
});
