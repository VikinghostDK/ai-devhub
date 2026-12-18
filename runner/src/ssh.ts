// Connected servers for one turn. The private keys never enter the box: an ssh-agent made for the
// turn, outside the box, holds only the keys of the servers given to the turn. The box gets
//   ~/.ssh                   read-only: a generated config, known_hosts with exactly the pinned keys,
//                            and the public halves (to pick the right agent key per server)
//   /etc/ssh/ssh_config     read-only: the same config, in place of the system one
//   /run/aiws/ssh-agent/     read-only: the agent's socket (SSH_AUTH_SOCK and IdentityAgent)
// so that plain `ssh <name>`, scp, rsync, sftp and git over ssh work for the CLIs and every child
// process. ssh reads ~/.ssh/config from the passwd home, which is the same path inside the box.
// The agent is killed when the turn ends; a runner that died leaves a pid file, cleaned at start.
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ServerAccess } from './contract.ts';
import type { Bind } from './sandbox.ts';

export const AGENT_IN_BOX = '/run/aiws/ssh-agent';
export const AGENT_SOCK_IN_BOX = `${AGENT_IN_BOX}/agent.sock`;

export interface TurnSsh { binds: Bind[]; env: Record<string, string>; stop(): void }

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const USER = /^[a-z_][a-z0-9_.-]{0,31}$/i;
const HOSTNAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const IPV6 = /^[0-9A-Fa-f:]{2,39}$/;
const KEY_TYPES = new Set(['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa', 'sk-ssh-ed25519@openssh.com', 'sk-ecdsa-sha2-nistp256@openssh.com']);
const B64 = /^[A-Za-z0-9+/]{16,}={0,3}$/;

// "type base64" or a known_hosts line "host type base64 [comment]" -> "type base64", or null.
export function hostKeyBody(line: unknown): string | null {
  if (typeof line !== 'string' || /[\r\n\0]/.test(line)) return null;
  const parts = line.trim().split(/\s+/);
  const i = KEY_TYPES.has(parts[0]) ? 0 : KEY_TYPES.has(parts[1]) ? 1 : -1;
  if (i < 0 || !B64.test(parts[i + 1] ?? '')) return null;
  return `${parts[i]} ${parts[i + 1]}`;
}

// Everything that ends up in the config is checked here, whatever the engine already checked.
export function checkServers(servers: unknown): string | null {
  if (!Array.isArray(servers)) return 'servers is not a list';
  const names = new Set<string>();
  for (const s of servers as ServerAccess[]) {
    if (!s || typeof s !== 'object') return 'a server entry is not an object';
    if (typeof s.name !== 'string' || !NAME.test(s.name)) return `bad server name ${JSON.stringify(s.name)}`;
    if (names.has(s.name)) return `server ${s.name} is listed twice`;
    names.add(s.name);
    if (typeof s.host !== 'string' || s.host.startsWith('-') || !(HOSTNAME.test(s.host) || (IPV6.test(s.host) && s.host.includes(':')))) return `bad host for ${s.name}`;
    if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) return `bad port for ${s.name}`;
    if (typeof s.user !== 'string' || !USER.test(s.user) || s.user.startsWith('-')) return `bad user for ${s.name}`;
    if (typeof s.keyFile !== 'string' || !path.posix.isAbsolute(s.keyFile) || /[\r\n\0]/.test(s.keyFile)) return `bad key file for ${s.name}`;
    if (!Array.isArray(s.hostKeys) || !s.hostKeys.length || s.hostKeys.some(k => !hostKeyBody(k))) return `bad or missing host keys for ${s.name}`;
  }
  for (const s of servers as ServerAccess[]) {
    if (s.jump === null || s.jump === undefined) continue;
    if (typeof s.jump !== 'string' || !names.has(s.jump) || s.jump === s.name) return `the jump server of ${s.name} is not connected to this turn`;
    // no loops
    const seen = new Set([s.name]);
    let j: string | null = s.jump;
    while (j) { if (seen.has(j)) return `the jump servers of ${s.name} go round in a circle`; seen.add(j); j = (servers as ServerAccess[]).find(x => x.name === j)?.jump ?? null; }
  }
  return null;
}

export function sshConfig(servers: ServerAccess[], sshDir: string): string {
  const lines = ['# Made by the AI workspace for one turn. Read-only.'];
  for (const s of servers) {
    lines.push('', `Host ${s.name}`, `  HostName ${s.host}`, `  Port ${s.port}`, `  User ${s.user}`, `  HostKeyAlias ${s.name}`,
      `  IdentityFile ${sshDir}/${s.name}.pub`);
    if (s.jump) lines.push(`  ProxyJump ${s.jump}`);
  }
  lines.push('', 'Host *',
    `  IdentityAgent ${AGENT_SOCK_IN_BOX}`,
    '  IdentitiesOnly yes',
    `  UserKnownHostsFile ${sshDir}/known_hosts`,
    '  GlobalKnownHostsFile /dev/null',
    '  StrictHostKeyChecking yes',
    '  CheckHostIP no',
    '  UpdateHostKeys no',
    '  HashKnownHosts no',
    '  ForwardAgent no',
    '  ForwardX11 no',
    '  ControlMaster no',
    '  ControlPath none',
    '  PermitLocalCommand no',
    '  BatchMode yes',
    '  ConnectTimeout 15',
    '  ServerAliveInterval 30',
    '  ServerAliveCountMax 4',
    '');
  return lines.join('\n');
}

export function knownHosts(servers: ServerAccess[]): string {
  return servers.flatMap(s => s.hostKeys.map(k => `${s.name} ${hostKeyBody(k)}`)).join('\n') + '\n';
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => execFile(cmd, args, { env, timeout: 15000 }, (e, out, err) => e ? reject(new Error(String(err || e.message).trim().slice(0, 300))) : resolve(String(out))));
}

const PIDFILE = 'agent.pid';

// Kills agents of turns that a dead runner left behind and removes their folders.
export function cleanLeftovers(stateDir: string): number {
  const turns = path.join(stateDir, 'turns');
  let n = 0;
  let list: string[] = [];
  try { list = fs.readdirSync(turns); } catch { return 0; }
  for (const t of list) {
    let subs: string[] = [];
    try { subs = fs.readdirSync(path.join(turns, t)).filter(x => /^ssh-[0-9a-f]{8}$/.test(x)); } catch { continue; }
    for (const sub of subs) {
    const dir = path.join(turns, t, sub);
    try {
      const pid = Number(fs.readFileSync(path.join(dir, 'agent', PIDFILE), 'utf8'));
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (pid > 1 && cmd.includes('ssh-agent') && cmd.includes(dir)) process.kill(pid, 'SIGKILL');
    } catch { /* gone already */ }
    fs.rmSync(dir, { recursive: true, force: true });
    n++;
    }
  }
  return n;
}

// Starts the turn's agent. `turnDir` is the runner-only folder of this turn; `home` the passwd home.
export async function startTurnSsh(servers: ServerAccess[], turnDir: string, home: string): Promise<TurnSsh> {
  const why = checkServers(servers);
  if (why) throw new Error(why);
  const root = path.join(turnDir, `ssh-${randomBytes(4).toString('hex')}`);
  const agentDir = path.join(root, 'agent');
  const cfgDir = path.join(root, 'config');
  fs.rmSync(root, { recursive: true, force: true });
  for (const d of [root, agentDir, cfgDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const sock = path.join(agentDir, 'agent.sock');
  const sshDirInBox = path.posix.join(home, '.ssh');
  const env = { PATH: '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8' };
  let agent: ChildProcess | null = null;
  const stop = () => {
    try { agent?.kill('SIGKILL'); } catch { /* gone */ }
    agent = null;
    fs.rmSync(root, { recursive: true, force: true });
  };
  try {
    agent = spawn('ssh-agent', ['-D', '-a', sock], { env, stdio: ['ignore', 'ignore', 'ignore'] });
    agent.on('error', () => {});
    fs.writeFileSync(path.join(agentDir, PIDFILE), String(agent.pid ?? ''), { mode: 0o600 });
    for (let i = 0; i < 100 && !fs.existsSync(sock); i++) await new Promise(r => setTimeout(r, 30));
    if (!fs.existsSync(sock)) throw new Error('ssh-agent did not start');
    const agentEnv = { ...env, SSH_AUTH_SOCK: sock };
    for (const s of servers) {
      // ssh-add and ssh-keygen read the key; our code only passes its path.
      await run('ssh-add', ['-q', s.keyFile], agentEnv);
      const pub = (await run('ssh-keygen', ['-y', '-f', s.keyFile], env)).trim();
      if (!hostKeyBody(pub)) throw new Error(`no public key for ${s.name}`);
      fs.writeFileSync(path.join(cfgDir, `${s.name}.pub`), pub + '\n', { mode: 0o600 });
    }
    fs.writeFileSync(path.join(cfgDir, 'config'), sshConfig(servers, sshDirInBox), { mode: 0o600 });
    fs.writeFileSync(path.join(cfgDir, 'known_hosts'), knownHosts(servers), { mode: 0o600 });
    fs.chmodSync(cfgDir, 0o700);
  } catch (e) { stop(); throw e; }
  return {
    // The config also replaces /etc/ssh/ssh_config: in the box root's files belong to nobody, and
    // ssh refuses the system file's Include of root-owned snippets ("Bad owner or permissions").
    binds: [{ src: cfgDir, dest: sshDirInBox, mode: 'ro' }, { src: path.join(cfgDir, 'config'), dest: '/etc/ssh/ssh_config', mode: 'ro' }, { src: agentDir, dest: AGENT_IN_BOX, mode: 'ro' }],
    env: { SSH_AUTH_SOCK: AGENT_SOCK_IN_BOX },
    stop,
  };
}
