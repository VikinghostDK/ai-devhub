// Start and shutdown. One runner per category, run as that category's Linux user.
//   AIWS_CATEGORY  category name (required)
//   AIWS_HOME      the category's home; data in $AIWS_HOME/data, conversations in $AIWS_HOME/work/<id> (required)
//   AIWS_SOCKET    unix socket to listen on, or
//   AIWS_PORT      a TCP port on 127.0.0.1 (for development, e.g. on Windows; 0 picks one)
//   AIWS_RUN_DIR   per-turn sockets and other runtime files (default $AIWS_HOME/run)
//   AIWS_FAKE=1    use the scripted fake adapters instead of the real CLIs
//   AIWS_MCP_CLIENT_ID_URL  an https client ID metadata document for MCP OAuth (optional; else dynamic registration)
//   AIWS_TABS      the tab registry, or the runner's copy of it (default /etc/aiws/tabs.json)
//   AIWS_ALLOW_CMD the firewall helper as a JSON array (default ["sudo","-n","/usr/local/sbin/aiws-allow"])
import { chmodSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import type { Adapter } from './contract.ts';
import type { Launcher } from './sandbox.ts';
import { createApi } from './api.ts';
import { Engine } from './engine.ts';
import { createFakeAdapters } from './fake-adapter.ts';
import { readImageAttachment } from './files.ts';
import { Store } from './store.ts';

export interface RunnerConfig {
  category: string;
  home: string;
  socket?: string;
  port?: number;
  runDir?: string;
  fake?: boolean;
  allowCmd?: string[];           // the firewall helper; default sudo -n /usr/local/sbin/aiws-allow
  refreshMs?: number;            // how often the providers are asked again (a day)
  streamMaxMs?: number;          // the longest an event stream stays open (60 s)
  askTimeoutMs?: number;         // the longest a colleague may take to answer a lead (10 minutes)
  limitsRetryMs?: number[];      // retries for an AI without limits (1, 5, then every 30 minutes)
  limitsStaleMs?: number;        // limits older than this are read again (10 minutes)
  teamAssignMs?: number;         // team mode: one assignment at most (30 minutes)
  teamTotalMs?: number;          // team mode: all of one message's team work (2 hours)
  teamMaxAssigns?: number;       // team mode: assignments per message (16)
  firstRefreshDelayMs?: number;  // default: by the tab's number, see firstRefreshDelay
  github?: { web: string; api: string; codeload: string };
  mcp?: { launcher?: Launcher; registryUrl?: string; testOrigins?: string[]; clientIdUrl?: string | null };
  adapters?: Adapter[];          // tests hand in their own
  mergeMs?: number;
  keepaliveMs?: number;
  maxStreamBuffer?: number;
  streamStallMs?: number;
  maxStreamHard?: number;
  shutdownGraceMs?: number;
  maxTurns?: number;
}

export interface Runner {
  engine: Engine;
  store: Store;
  server: Server;
  address: string;               // "http://127.0.0.1:port" or the socket path
  stop(): Promise<void>;
}

export function configFromEnv(env: NodeJS.ProcessEnv): RunnerConfig {
  const category = env.AIWS_CATEGORY ?? '';
  const home = env.AIWS_HOME ?? '';
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(category)) throw new Error('AIWS_CATEGORY is missing or not a plain name');
  if (!home) throw new Error('AIWS_HOME is missing');
  if (!env.AIWS_SOCKET && env.AIWS_PORT === undefined) throw new Error('set AIWS_SOCKET or AIWS_PORT');
  return {
    category, home: resolve(home),
    socket: env.AIWS_SOCKET || undefined,
    port: env.AIWS_PORT !== undefined && !env.AIWS_SOCKET ? Number(env.AIWS_PORT) : undefined,
    runDir: env.AIWS_RUN_DIR || undefined,
    fake: env.AIWS_FAKE === '1',
    maxTurns: /^[1-9]\d?$/.test(env.AIWS_MAX_TURNS ?? '') ? Number(env.AIWS_MAX_TURNS) : undefined,
    allowCmd: env.AIWS_ALLOW_CMD ? parseCmd(env.AIWS_ALLOW_CMD) : undefined,
  };
}

function parseCmd(v: string): string[] {
  const a = JSON.parse(v);
  if (!Array.isArray(a) || !a.length || a.some((x) => typeof x !== 'string')) throw new Error('AIWS_ALLOW_CMD must be a JSON array of strings');
  return a;
}

// The first refresh, spread over 12 slots 4 s apart by the tab's network number n in the registry
// (n 1 at once, n 2 after 4 s, ...); a tab the registry does not name gets a stable slot from a hash of its id.
export function firstRefreshDelay(category: string, registry = '/etc/aiws/tabs.json'): number {
  let slot: number | null = null;
  try {
    const tabs = JSON.parse(readFileSync(registry, 'utf8'))?.tabs;
    const n = Array.isArray(tabs) ? tabs.find((t: { id?: unknown }) => t?.id === category)?.n : undefined;
    if (Number.isInteger(n) && n >= 1) slot = (n - 1) % 12;
  } catch { /* no registry, or not readable: the hash */ }
  if (slot === null) {
    let h = 0;
    for (const ch of category) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    slot = h % 12;
  }
  return slot * 4000;
}

// The version this process runs, read once at start: an update replaces the file under a running runner.
function ownVersion(): string | null {
  try {
    const v = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    return typeof v === 'string' ? v : null;
  } catch { return null; }
}

export async function startRunner(cfg: RunnerConfig): Promise<Runner> {
  const dataDir = join(cfg.home, 'data');
  const workDir = join(cfg.home, 'work');
  const projectsDir = join(cfg.home, 'projects');
  const stateDir = join(cfg.home, 'state');
  const runDir = cfg.runDir ?? join(cfg.home, 'run');
  for (const d of [dataDir, workDir, projectsDir, stateDir, runDir, join(dataDir, 'tmp'), join(dataDir, 'trash')]) mkdirSync(d, { recursive: true, mode: 0o700 });

  let adapters = cfg.adapters;
  if (!adapters) {
    if (cfg.fake) adapters = createFakeAdapters({ stateDir });
    else {
      const mod = await import('./adapters/index.ts');
      adapters = mod.createAdapters({
        category: cfg.category, home: cfg.home, dataDir, stateDir, runDir,
        openImage: (file: string, cwd: string) => readImageAttachment(cwd, file), // through checked descriptors only
      }) as Adapter[];
    }
  }

  const store = new Store(join(dataDir, 'aiws.db'));
  const engine = new Engine({
    store, adapters, category: cfg.category, home: cfg.home, imageRoots: [stateDir], allowCmd: cfg.allowCmd, askTimeoutMs: cfg.askTimeoutMs,
    limitsRetryMs: cfg.limitsRetryMs, limitsStaleMs: cfg.limitsStaleMs,
    teamAssignMs: cfg.teamAssignMs, teamTotalMs: cfg.teamTotalMs, teamMaxAssigns: cfg.teamMaxAssigns,
    mcpClientIdUrl: cfg.mcp?.clientIdUrl ?? (process.env.AIWS_MCP_CLIENT_ID_URL || null),
    registryUrl: cfg.mcp?.registryUrl ?? (process.env.AIWS_MCP_REGISTRY || undefined),
    mcpLauncher: cfg.mcp?.launcher, testOrigins: cfg.mcp?.testOrigins, github: cfg.github, mergeMs: cfg.mergeMs, maxTurns: cfg.maxTurns,
    shutdownGraceMs: cfg.shutdownGraceMs,
  });
  const handler = createApi(engine, { tmpDir: join(dataDir, 'tmp'), keepaliveMs: cfg.keepaliveMs,
    about: { version: ownVersion(), schema: store.schemaVersion(), started: Date.now() },
    maxStreamBuffer: cfg.maxStreamBuffer, streamStallMs: cfg.streamStallMs, maxStreamHard: cfg.maxStreamHard, streamMaxMs: cfg.streamMaxMs });
  const server = createServer(handler);
  server.requestTimeout = 0;     // a 50 MB upload over a slow line must not be cut at 5 minutes
  server.headersTimeout = 30_000;

  let address: string;
  if (cfg.socket) {
    try {
      if (lstatSync(cfg.socket).isSocket()) unlinkSync(cfg.socket); // left over from a crash
    } catch { /* not there */ }
    await new Promise<void>((ok, bad) => { server.once('error', bad); server.listen(cfg.socket, () => ok()); });
    chmodSync(cfg.socket, 0o660);
    address = cfg.socket;
  } else {
    await new Promise<void>((ok, bad) => { server.once('error', bad); server.listen(cfg.port ?? 0, '127.0.0.1', () => ok()); });
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  // The runners start together and each asks three programs: the first refresh is spread out by
  // tab, and an AI that still comes back without numbers is asked again (engine.retryEmptyLimits).
  const first = setTimeout(() => { engine.refresh().catch(() => {}); }, cfg.firstRefreshDelayMs ?? firstRefreshDelay(cfg.category, process.env.AIWS_TABS || undefined));
  first.unref();
  // The model lists once a day; it waits for a moment when no turn runs or waits.
  const daily = setInterval(() => {
    engine.refreshDue = true;
    engine.maybeRefresh();
    try { engine.sweepStaging(); } catch { /* next time */ }
  }, cfg.refreshMs ?? 24 * 3600 * 1000);
  const idle = setInterval(() => engine.maybeRefresh(), Math.min(cfg.refreshMs ?? 24 * 3600 * 1000, 10 * 60 * 1000));
  daily.unref();
  idle.unref();

  let stopping: Promise<void> | null = null;
  const stop = () => {
    if (!stopping) {
      stopping = (async () => {
        server.close();
        clearTimeout(first);
        clearInterval(daily);
        clearInterval(idle);
        await engine.shutdown();
        server.closeAllConnections();
        store.close();
        if (cfg.socket) { try { unlinkSync(cfg.socket); } catch { /* gone */ } }
      })();
    }
    return stopping;
  };
  return { engine, store, server, address, stop };
}

if (import.meta.main) {
  const cfg = configFromEnv(process.env);
  const runner = await startRunner(cfg);
  console.log(JSON.stringify({ listening: runner.address, category: cfg.category, fake: !!cfg.fake }));
  const onSignal = (sig: string) => {
    console.log(JSON.stringify({ signal: sig }));
    const hard = setTimeout(() => { console.error('shutdown took too long'); process.exit(1); }, 9_500);
    hard.unref();
    runner.stop().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
  };
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));
}
