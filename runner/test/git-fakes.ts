// A local GitHub for the tests: git's own smart HTTP over bare repositories in a folder, and the few API routes used.
// Nothing here ever reaches the real one.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

export const TOKEN = 'github_pat_FAKE-0123456789-for-tests';
export const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
const BACKEND = '/usr/lib/git-core/git-http-backend';

// Whether this machine can make the boxes git runs in.
export const boxes = process.platform === 'linux' && existsSync(BACKEND)
  && spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', 'true']).status === 0;
export const skip = boxes ? false : 'needs Linux, bubblewrap and git';

export interface FakeGitHub {
  origin: string; root: string;
  requests: { method: string; url: string; auth: string | null; body: any }[];
  user: Record<string, unknown>; expiration: string | null;
  isPrivate: Set<string>;
  readOnly: boolean;                                    // the token may not push
  pull: { status: number; body: unknown };              // the answer to a new pull request
  onUser: (() => Promise<void>) | null;
  slow: (() => Promise<void>) | null;                   // runs before git's part answers
  redirect: string | null;
  repo(name: string): string;                           // makes owner/name, gives its folder
  close(): Promise<void>;
}

export async function fakeGitHub(root: string): Promise<FakeGitHub> {
  const read = async (req: IncomingMessage) => { const c: Buffer[] = []; for await (const d of req) c.push(d as Buffer); return Buffer.concat(c); };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    const auth = req.headers.authorization ?? null;
    const json = (status: number, body: unknown, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
    const git = url.pathname.match(/^\/([^/]+\/[^/]+)\.git(\/.*)$/);
    if (git) {
      gh.requests.push({ method: req.method!, url: req.url!, auth, body: null });
      if (gh.slow) await gh.slow();
      if (gh.redirect) { res.writeHead(301, { location: gh.redirect + req.url }); res.end(); return; }
      const push = url.pathname.endsWith('git-receive-pack') || url.searchParams.get('service') === 'git-receive-pack';
      const known = auth === `Basic ${BASIC}`;
      if ((auth && !known) || (!known && (push || gh.isPrivate.has(git[1]) || !existsSync(join(root, `${git[1]}.git`))))) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="GitHub"' }); res.end(); return;
      }
      if (push && gh.readOnly) { res.writeHead(403); res.end(); return; }
      if (!existsSync(join(root, `${git[1]}.git`))) { res.writeHead(404); res.end(); return; }
      const c = spawn(BACKEND, [], { env: {
        GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers['content-type'] ?? '', REMOTE_USER: known ? 'tester' : '', PATH: '/usr/bin:/bin', HOME: root,
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*',
        ...(req.headers['git-protocol'] ? { GIT_PROTOCOL: String(req.headers['git-protocol']) } : {}),
        ...(req.headers['content-encoding'] ? { HTTP_CONTENT_ENCODING: String(req.headers['content-encoding']) } : {}),
        ...(req.headers['content-length'] ? { CONTENT_LENGTH: String(req.headers['content-length']) } : {}),
      } });
      c.stdin.on('error', () => {});
      c.stdin.end(await read(req));
      let head = Buffer.alloc(0);
      let sent = false;
      c.stdout.on('data', (d: Buffer) => {
        if (sent) { res.write(d); return; }
        head = Buffer.concat([head, d]);
        const end = head.indexOf('\r\n\r\n');
        if (end < 0) return;
        sent = true;
        const h: Record<string, string> = {};
        for (const l of head.toString('latin1', 0, end).split('\r\n')) h[l.slice(0, l.indexOf(':')).toLowerCase()] = l.slice(l.indexOf(':') + 1).trim();
        const status = Number(h.status?.split(' ')[0] ?? 200);
        delete h.status;
        res.writeHead(status, h);
        res.write(head.subarray(end + 4));
      });
      c.on('close', () => { if (!sent) res.writeHead(500); res.end(); });
      return;
    }
    const raw = (await read(req)).toString('utf8');
    gh.requests.push({ method: req.method!, url: req.url!, auth, body: raw ? JSON.parse(raw) : null });
    if (auth !== `Bearer ${TOKEN}`) return json(401, { message: 'Bad credentials' });
    if (url.pathname === '/user') {
      if (gh.onUser) await gh.onUser();
      return json(200, gh.user, gh.expiration ? { 'github-authentication-token-expiration': gh.expiration } : {});
    }
    if (/^\/repos\/[^/]+\/[^/]+\/pulls$/.test(url.pathname)) return json(gh.pull.status, gh.pull.body);
    json(404, { message: 'Not Found' });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const gh: FakeGitHub = {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, root, requests: [],
    user: { login: 'octo', id: 42, name: 'Octo Cat', email: null }, expiration: '2027-01-31 08:00:00 UTC',
    isPrivate: new Set(), readOnly: false, pull: { status: 201, body: { number: 7, html_url: 'https://elsewhere.example/7' } }, onUser: null, slow: null, redirect: null,
    repo(name) {
      const dir = join(root, `${name}.git`);
      mkdirSync(dir, { recursive: true });
      const r = spawnSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', '--bare', dir]);
      if (r.status !== 0) throw new Error(String(r.stderr));
      return dir;
    },
    close: () => new Promise((ok) => { server.close(() => ok()); server.closeAllConnections(); }),
  };
  return gh;
}

// Plain git for setting things up and checking them, apart from the code under test.
export function git(dir: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=Setup', '-c', 'user.email=setup@example.com', '-c', 'init.defaultBranch=main', '-c', 'safe.directory=*', '-c', 'protocol.file.allow=always', ...args], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trimEnd();
}
