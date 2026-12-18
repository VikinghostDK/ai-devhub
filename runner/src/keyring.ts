// One private D-Bus with only gnome-keyring on it, per runner. agy keeps its Google login in a
// Secret Service keyring; the sandbox gets this bus's socket and nothing else. Never the systemd
// user bus: anything that can talk to systemd can start programs outside the box.
//
// The bus config has no service directories, so nothing can be started by D-Bus activation, and
// only the keyring may own names. Our code never asks the keyring for anything.
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface Keyring {
  readonly busPath: string;           // host path of the bus socket
  ensure(): Promise<string>;          // starts (or restarts) the bus and the keyring; returns busPath
  stop(): Promise<void>;
  killNow(): void;                    // synchronous, for process exit
}

export interface KeyringOptions {
  home: string;                       // the category user's home; gnome-keyring keeps its files under it
  stateDir: string;                   // the bus lives in <stateDir>/keyring
  dbusDaemon?: string;
  keyringDaemon?: string;
  dbusSend?: string;
}

export function busConfig(socket: string): string {
  const esc = socket.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:path=${esc}</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="false"/>
    <allow receive_sender="*"/>
    <deny own="*"/>
    <allow own="org.freedesktop.secrets"/>
    <allow own="org.gnome.keyring"/>
    <allow own_prefix="org.gnome.keyring"/>
    <allow user="*"/>
  </policy>
</busconfig>
`;
}

function waitFor(check: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const until = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const tick = async () => {
      let ok = false;
      try { ok = await check(); } catch { ok = false; }
      if (ok) return resolve();
      if (Date.now() > until) return reject(new Error(`${what} did not come up`));
      setTimeout(tick, 100);
    };
    tick();
  });
}

export function startKeyring(o: KeyringOptions): Keyring {
  const dir = path.join(o.stateDir, 'keyring');
  const busPath = path.join(dir, 'bus');
  const runtime = path.join(dir, 'runtime');
  const address = `unix:path=${busPath}`;
  let bus: ChildProcess | null = null;
  let keyring: ChildProcess | null = null;
  let starting: Promise<string> | null = null;

  const alive = (c: ChildProcess | null) => !!c && c.exitCode === null && c.signalCode === null;
  const env = () => ({ PATH: '/usr/local/bin:/usr/bin:/bin', HOME: o.home, LANG: 'C.UTF-8', DBUS_SESSION_BUS_ADDRESS: address, XDG_RUNTIME_DIR: runtime });

  const hasOwner = () => new Promise<boolean>(resolve => {
    execFile(o.dbusSend ?? 'dbus-send', [`--bus=${address}`, '--print-reply', '--dest=org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus.NameHasOwner', 'string:org.freedesktop.secrets'],
      { env: env(), timeout: 2000 }, (err, stdout) => resolve(!err && /boolean true/.test(String(stdout))));
  });

  async function start(): Promise<string> {
    fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    if (!alive(bus)) {
      try { fs.unlinkSync(busPath); } catch { /* not there */ }
      const conf = path.join(dir, 'bus.conf');
      fs.writeFileSync(conf, busConfig(busPath), { mode: 0o600 });
      bus = spawn(o.dbusDaemon ?? 'dbus-daemon', ['--nofork', '--nopidfile', `--config-file=${conf}`], { env: env(), stdio: ['ignore', 'ignore', 'pipe'] });
      bus.stderr?.resume();
      bus.on('error', () => { /* seen as not alive */ });
      await waitFor(async () => fs.existsSync(busPath), 5000, 'the private D-Bus');
      keyring = null;
    }
    if (!alive(keyring) || !(await hasOwner())) {
      if (alive(keyring)) keyring!.kill('SIGTERM');
      // --unlock reads the login keyring's password from stdin: empty, as dev/probe/keyring.sh proved.
      keyring = spawn(o.keyringDaemon ?? 'gnome-keyring-daemon', ['--foreground', '--unlock', '--components=secrets'], { env: env(), stdio: ['pipe', 'ignore', 'pipe'] });
      keyring.stderr?.resume();
      keyring.on('error', () => { /* seen as not alive */ });
      keyring.stdin?.on('error', () => {});
      keyring.stdin?.end('\n');
      await waitFor(hasOwner, 8000, 'gnome-keyring');
    }
    return busPath;
  }

  return {
    busPath,
    ensure() {
      if (alive(bus) && alive(keyring)) return Promise.resolve(busPath);
      if (!starting) starting = start().finally(() => { starting = null; });
      return starting;
    },
    killNow() { for (const c of [keyring, bus]) if (alive(c)) { try { c!.kill('SIGTERM'); } catch { /* gone */ } } },
    async stop() {
      for (const c of [keyring, bus]) {
        if (!alive(c)) continue;
        await new Promise<void>(r => { c!.once('exit', () => r()); c!.kill('SIGTERM'); setTimeout(() => { try { c!.kill('SIGKILL'); } catch { /* gone */ } r(); }, 2000).unref(); });
      }
      try { fs.unlinkSync(busPath); } catch { /* gone */ }
    },
  };
}
