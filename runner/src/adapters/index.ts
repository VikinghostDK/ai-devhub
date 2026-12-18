// The three adapters for one category's runner.
//
// Production: every CLI runs in bubblewrap (sandbox.ts) as the category's user, with its own state
// folder under `home`: ~/.claude (CLAUDE_CONFIG_DIR), ~/.codex (CODEX_HOME), ~/.gemini, and agy's
// keyring reached through the runner's private D-Bus at <stateDir>/keyring/bus. `ai-login` must
// sign in with the same settings, or the turns will not find the login.
// AIWS_SANDBOX=off runs the CLIs without the box (developer laptop only).
import fs from 'node:fs';
import path from 'node:path';
import type { Adapter, TurnEnd, TurnHandle } from '../contract.ts';
import { bwrapLauncher, directLauncher, setGitFrontHome } from '../sandbox.ts';
import { startKeyring, type Keyring } from '../keyring.ts';
import { createClaudeAdapter } from './claude.ts';
import { createCodexAdapter } from './codex.ts';
import { createAgyAdapter } from './agy.ts';
import { insideDir, type AdapterDeps } from './common.ts';
import { cleanLeftovers } from '../ssh.ts';
import { modelBook } from './models.ts';

import type { ImageOpener } from './output.ts';

export interface AdaptersConfig {
  category: string; home: string; dataDir: string; stateDir: string; runDir: string;
  openImage?: ImageOpener; // the runner's checked opener for image attachments (files.ts readImageAttachment)
}

const keyrings: Keyring[] = [];
process.once('exit', () => { for (const k of keyrings) k.killNow(); });

// The folder a turn may see must not be, or contain, the runner's own folders or the CLIs' homes.
export function unsafeCwd(cwd: string, cfg: AdaptersConfig): string | null {
  if (!path.isAbsolute(cwd)) return 'the folder is not an absolute path';
  const protectedDirs = [cfg.dataDir, cfg.stateDir, cfg.runDir];
  for (const d of protectedDirs) if (insideDir(cwd, d) || insideDir(d, cwd)) return `the folder overlaps ${d}`;
  if (insideDir(cfg.home, cwd)) return 'the folder contains the home folder';
  for (const name of ['.claude', '.codex', '.gemini', '.local', '.config', '.ssh']) if (insideDir(cwd, path.join(cfg.home, name))) return `the folder is inside ~/${name}`;
  try { if (fs.realpathSync(cwd) !== path.resolve(cwd)) return 'the folder is reached through a symbolic link'; } catch { return 'the folder does not exist'; }
  return null;
}

// What the nightly program update (server/update-cli.sh) last did, when it needs to be seen.
export const CLI_STATUS = process.env.AIWS_CLI_STATUS || '/var/lib/aiws/cli-status.json';
const PROGRAM: Record<string, string> = { claude: 'claude', chatgpt: 'codex', gemini: 'agy' };
export function programNote(provider: string, file = CLI_STATUS): string | null {
  let all: any;
  try { all = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  const e = all?.[PROGRAM[provider]];
  if (!e || typeof e !== 'object' || !['failed', 'waiting', 'rolled_back'].includes(e.result)) return null;
  return `Program ${PROGRAM[provider]} ${e.current ?? '?'}: ${String(e.message ?? e.result).slice(0, 300)}`;
}
function withProgramNote<T extends { id: string; detail: string | null }>(st: T): T {
  const note = programNote(st.id);
  return note ? { ...st, detail: st.detail ? `${st.detail} · ${note}` : note } : st;
}

function guarded(a: Adapter, cfg: AdaptersConfig): Adapter {
  return {
    id: a.id,
    status: async () => withProgramNote(await a.status()),
    ...(a.limits ? { limits: () => a.limits!() } : {}),
    ...((a as any).account ? { account: () => (a as any).account() } : {}),
    run(req, emit): TurnHandle {
      const why = unsafeCwd(req.cwd, cfg) ?? (req.attachments.find(f => !insideDir(f, req.cwd)) ? 'an attachment lies outside the folder' : null);
      if (!why) return a.run(req, emit);
      const end: TurnEnd = { status: 'failed', message: `Refused to start: ${why}` };
      return { respond() {}, answer() {}, stop() {}, setBypass() {}, done: Promise.resolve(end) } as TurnHandle;
    },
  };
}

export function createAdapters(cfg: AdaptersConfig): Adapter[] {
  const boxed = process.env.AIWS_SANDBOX !== 'off';
  fs.mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
  cleanLeftovers(cfg.stateDir); // ssh-agents of turns a dead runner left behind
  setGitFrontHome(cfg.stateDir);
  const deps: AdapterDeps = { category: cfg.category, home: cfg.home, stateDir: cfg.stateDir, launcher: boxed ? bwrapLauncher : directLauncher, boxed,
    models: modelBook(path.join(cfg.stateDir, 'models.json')), openImage: cfg.openImage }; // last good model lists, first-seen dates
  // AIWS_KEYRING_BUS: use a bus that is already running (a second process beside a live runner, such as
  // dev/live.ts or ai-login) instead of starting one; starting one would replace the runner's socket.
  const shared = process.env.AIWS_KEYRING_BUS;
  const keyring: Keyring | null = shared
    ? { busPath: shared, ensure: async () => shared, stop: async () => {}, killNow() {} }
    : process.platform === 'linux' ? startKeyring({ home: cfg.home, stateDir: cfg.stateDir }) : null;
  if (keyring) keyrings.push(keyring);
  const list = [createClaudeAdapter(deps), createCodexAdapter(deps), createAgyAdapter({ ...deps, keyring })];
  // Once a day the lists are asked again, so "auto" and new models follow the vendors without a restart.
  setInterval(() => { for (const a of list) a.status().catch(() => {}); }, 24 * 3600 * 1000).unref();
  return list.map(a => guarded(a, cfg));
}
