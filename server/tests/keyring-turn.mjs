// Run as ai-<category>: looks up the ai-login test secret from inside the box a Gemini turn gets —
// the runner's own bwrapLauncher, the ~/.gemini bind and the private bus at /run/keyring/bus, as in
// runner/src/adapters/agy.ts. Prints the secret, or fails.
import fs from 'node:fs';
import path from 'node:path';
import { bwrapLauncher } from '/opt/aiws/runner/src/sandbox.ts';

const home = process.env.HOME;
const bus = path.join(home, 'state', 'keyring', 'bus');
const cwd = fs.mkdtempSync(path.join(home, 'state', 'turn-'));
const p = bwrapLauncher(['secret-tool', 'lookup', 'aiws', 'login-test'], {
  cwd, writable: false, home,
  binds: [{ src: path.join(home, '.gemini'), mode: 'rw' }, { src: bus, dest: '/run/keyring/bus', mode: 'rw' }],
  env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/keyring/bus' },
});
p.stdin.end();
let out = '', err = '';
p.stdout.on('data', (d) => (out += d));
p.stderr.on('data', (d) => (err += d));
const code = await new Promise((r) => p.on('exit', r));
fs.rmSync(cwd, { recursive: true, force: true });
if (code !== 0 || !out.trim()) { console.error(`lookup failed (${code}): ${err.trim()}`); process.exit(1); }
console.log(out.trim());
