// node aiws-keyring-run.mjs <home> -- <command...>   (run as the category's user, by ai-login)
// Runs a command with the category's private keyring, using the runner's own keyring.ts so the bus
// config and the keyring files are exactly the ones the turns use. If the runner's bus is already up
// (the runner is running), that bus is used: a second keyring on the same files is never started.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { startKeyring } from '/opt/aiws/runner/src/keyring.ts';

const [home, sep, ...cmd] = process.argv.slice(2);
if (!home || sep !== '--' || !cmd.length) { console.error('usage: aiws-keyring-run.mjs <home> -- <command...>'); process.exit(2); }
const stateDir = path.join(home, 'state');
const busPath = path.join(stateDir, 'keyring', 'bus');

function busAlive() {
  return new Promise((resolve) => {
    if (!existsSync(busPath)) return resolve(false);
    const p = spawn('dbus-send', [`--bus=unix:path=${busPath}`, '--print-reply', '--dest=org.freedesktop.DBus', '/org/freedesktop/DBus',
      'org.freedesktop.DBus.NameHasOwner', 'string:org.freedesktop.secrets'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('exit', (code) => resolve(code === 0 && /boolean true/.test(out)));
    p.on('error', () => resolve(false));
  });
}

let keyring = null;
if (await busAlive()) {
  console.error('ai-login: using the running runner\'s keyring');
} else {
  keyring = startKeyring({ home, stateDir });
  await keyring.ensure();
  console.error('ai-login: started the category\'s keyring (the runner is not running)');
}
const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: `unix:path=${busPath}` } });
const code = await new Promise((resolve) => { child.on('exit', (c, sig) => resolve(sig ? 1 : c ?? 1)); child.on('error', () => resolve(127)); });
if (keyring) await keyring.stop();
process.exit(code);
