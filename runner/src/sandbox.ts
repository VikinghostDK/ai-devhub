// bubblewrap arguments for one vendor CLI process.
// The box shows: read-only system folders, an empty /home, /run and /tmp, the CLI's own state folder,
// the conversation's folder (writable or read-only) and nothing else of the host. Network is shared;
// every other namespace is new. The environment is cleared and rebuilt from an allowlist.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export interface Bind {
  src: string;            // host path
  dest?: string;          // path inside the box; defaults to src
  mode: 'ro' | 'rw';
  optional?: boolean;     // skip silently when src does not exist
}

export interface SandboxOptions {
  cwd: string;            // the conversation's folder; mounted at the same path
  writable: boolean;      // false: cwd is mounted read-only
  home: string;           // HOME inside the box (an empty folder unless a bind fills it)
  binds: Bind[];          // the CLI's state folder, sockets, helper scripts
  env: Record<string, string>; // set after the allowlist; caller decides what goes in
  gitFront?: string | null; // folder with git-front and plain-diff; default: made once per runner on Linux when git exists
  net?: boolean;          // false: no network at all, not even this machine's (default: shared)
  envFromProcess?: boolean; // the box takes bwrap's own environment (bwrapLauncher sets it) instead of --setenv, which any user of the
                          // machine could read in the process list
  over?: Bind[];
  cover?: Bind[];          // read-only empty stand-ins put last over what a link in the project ends at (projectShield)          // read-only stand-ins put over parts of cwd, after it (a project's own settings folders)
}

// Variables copied from the runner's own environment when present. Nothing else crosses.
export const ENV_ALLOW = ['LANG', 'LC_ALL', 'TZ', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'];

export const SANDBOX_PATH = '/usr/local/bin:/usr/bin:/bin';

// System folders shown read-only. /etc is needed for DNS, TLS roots, passwd lookups.
const SYSTEM_RO = ['/usr', '/etc'];
export const AIWS_ETC = '/etc/aiws';
// /run/systemd/resolve: resolv.conf may point here on systemd-resolved hosts.
// /opt/ai-cli: the vendors' programs, side by side per version (server/update-cli.sh); /usr/local/bin links into it.
const OPTIONAL_RO = ['/run/systemd/resolve', '/opt/ai-cli'];
// Git in the box goes through a front (src/box/git-front.sh) that keeps a repository's configuration from
// naming a program that runs. The real git stays reachable for it at GIT_REAL only.
export const GIT_DIR_IN_BOX = '/run/aiws/git';
const GIT_TARGETS = ['/usr/bin/git', '/usr/lib/git-core/git'];
let gitFrontMade: string | null = null;
let gitFrontHome: string | null = null;
// The runner keeps the front in its own state folder (never reaped like /tmp); tests and tools fall back to tmp.
export function setGitFrontHome(dir: string): void {
  gitFrontHome = dir; gitFrontMade = null;
  // Fronts an older runner left in /tmp (one per start): ours only, by owner.
  try {
    const me = process.getuid?.();
    for (const n of fs.readdirSync(os.tmpdir())) {
      if (!n.startsWith('aiws-git-')) continue;
      const p = path.join(os.tmpdir(), n);
      try { const st = fs.lstatSync(p); if (st.isDirectory() && (me === undefined || st.uid === me)) fs.rmSync(p, { recursive: true, force: true }); } catch { /* gone */ }
    }
  } catch { /* no tmp */ }
}
export function gitFrontDir(): string {
  if (gitFrontMade && fs.existsSync(path.join(gitFrontMade, 'git')) && fs.existsSync(path.join(gitFrontMade, 'plain-diff'))) return gitFrontMade;
  const here = path.dirname(fileURLToPath(import.meta.url));
  let d: string;
  if (gitFrontHome) { d = path.join(gitFrontHome, 'git-front'); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); }
  else d = fs.mkdtempSync(path.join(os.tmpdir(), 'aiws-git-'));
  fs.chmodSync(d, 0o755);
  fs.writeFileSync(path.join(d, 'git'), fs.readFileSync(path.join(here, 'box', 'git-front.sh')), { mode: 0o755 });
  fs.writeFileSync(path.join(d, 'plain-diff'), fs.readFileSync(path.join(here, 'box', 'plain-diff.sh')), { mode: 0o755 });
  return (gitFrontMade = d);
}
export function gitFrontArgs(dir: string, exists: (p: string) => boolean): string[] {
  const a = ['--ro-bind', '/usr/bin/git', GIT_DIR_IN_BOX + '/git', '--ro-bind', path.join(dir, 'plain-diff'), GIT_DIR_IN_BOX + '/plain-diff'];
  for (const t of GIT_TARGETS) if (exists(t)) a.push('--ro-bind', path.join(dir, 'git'), t);
  return a;
}
const USR_LINKS: [string, string][] = [['usr/bin', '/bin'], ['usr/sbin', '/sbin'], ['usr/lib', '/lib'], ['usr/lib64', '/lib64'], ['usr/lib32', '/lib32']];

export function sandboxEnv(o: Pick<SandboxOptions, 'home' | 'env'>, from: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ENV_ALLOW) { const v = from[k]; if (typeof v === 'string' && v !== '') env[k] = v; }
  if (!env.LANG) env.LANG = 'C.UTF-8';
  env.PATH = SANDBOX_PATH;
  env.HOME = o.home;
  env.TMPDIR = '/tmp';
  env.TERM = 'dumb';
  env.NO_COLOR = '1';
  const user = path.posix.basename(o.home);
  env.USER = user; env.LOGNAME = user;
  for (const [k, v] of Object.entries(o.env)) env[k] = v;
  return env;
}

// bubblewrap is Linux-only: paths are POSIX paths, whatever platform the tests run on.
function abs(p: string, what: string): string {
  if (!path.posix.isAbsolute(p)) throw new Error(`${what} must be an absolute path: ${p}`);
  return path.posix.normalize(p).replace(/(.)\/+$/, '$1');
}

// Returns the arguments for bwrap (without the program name). `cmd` is the command to run inside.
export function sandboxArgs(cmd: string[], o: SandboxOptions, exists: (p: string) => boolean = fs.existsSync): string[] {
  if (!cmd.length) throw new Error('empty command');
  const cwd = abs(o.cwd, 'cwd');
  const home = abs(o.home, 'home');
  const a: string[] = [
    '--unshare-all', ...(o.net === false ? [] : ['--share-net']), '--die-with-parent', '--new-session',
    '--cap-drop', 'ALL',
  ];
  for (const d of SYSTEM_RO) a.push('--ro-bind', d, d);
  // The install's own settings never show in a box, whatever their modes outside: an empty read-only folder.
  if (exists(AIWS_ETC)) a.push('--tmpfs', AIWS_ETC, '--remount-ro', AIWS_ETC);
  for (const [target, link] of USR_LINKS) if (exists('/' + target)) a.push('--symlink', target, link);
  for (const d of OPTIONAL_RO) a.push('--ro-bind-try', d, d);
  a.push('--proc', '/proc', '--dev', '/dev',
    '--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', '/home', '--tmpfs', '/var/tmp',
    '--dir', home);
  const front = o.gitFront !== undefined ? o.gitFront : (process.platform === 'linux' && exists('/usr/bin/git') ? gitFrontDir() : null);
  if (front) a.push(...gitFrontArgs(front, exists));
  for (const b of o.binds) {
    const src = abs(b.src, 'bind source');
    const dest = abs(b.dest ?? b.src, 'bind target');
    if (b.optional && !exists(src)) continue;
    a.push(b.mode === 'rw' ? '--bind' : '--ro-bind', src, dest);
  }
  // Last, so nothing above can shadow or widen it.
  a.push(o.writable ? '--bind' : '--ro-bind', cwd, cwd);
  // Only read-only stand-ins, only inside cwd: they can hide parts of it, never widen anything.
  for (const b of o.over ?? []) {
    const dest = abs(b.dest ?? b.src, 'over target');
    if (b.mode !== 'ro' || !(dest.startsWith(cwd + '/'))) throw new Error('an over-mount must be read-only and inside the folder');
    a.push('--ro-bind', abs(b.src, 'over source'), dest);
  }
  for (const b of o.cover ?? []) {
    if (b.mode !== 'ro') throw new Error('a cover must be read-only');
    a.push('--ro-bind', abs(b.src, 'cover source'), abs(b.dest ?? b.src, 'cover target'));
  }
  a.push('--chdir', cwd);
  if (!o.envFromProcess) {
    a.push('--clearenv');
    for (const [k, v] of Object.entries(sandboxEnv(o))) a.push('--setenv', k, v);
  }
  a.push('--', ...cmd);
  return a;
}

export interface Launcher {
  // Starts `cmd` with stdio pipes. Real runs wrap it in bwrap; tests may run it directly.
  (cmd: string[], o: SandboxOptions): ChildProcess;
}

export const bwrapLauncher: Launcher = (cmd, o) =>
  spawn(process.env.AIWS_BWRAP || 'bwrap', sandboxArgs(cmd, o), { stdio: ['pipe', 'pipe', 'pipe'], env: o.envFromProcess ? sandboxEnv(o) : {} });

// For tests and the developer laptop: no box, same environment rules.
export const directLauncher: Launcher = (cmd, o) => {
  const env = sandboxEnv(o);
  if (process.platform === 'win32') for (const k of ['SystemRoot', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'ComSpec', 'ProgramData', 'ProgramFiles']) if (process.env[k]) env[k] = process.env[k]!;
  // Windows dev laptops: vendor CLIs are .cmd shims, which only start through the shell.
  const shell = process.platform === 'win32' && !/[\\/]/.test(cmd[0]);
  return spawn(cmd[0], cmd.slice(1), { cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], env, shell });
};
