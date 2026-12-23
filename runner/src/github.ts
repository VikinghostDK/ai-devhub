// The person's GitHub connection of one tab: a token, the name and e-mail for commits, and pull requests.
// - The token lives in data/github.json (0600), which no box shows and the backup leaves out. It is never in a reply,
//   a log or an error; the page learns only the login it belongs to.
// - Only GitHub's own API address is asked, without redirects (safeFetch).
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { GitHubState } from './contract.ts';
import { ApiError } from './files.ts';
import { checkBranch, isRepoName, stale } from './git.ts';
import type { Git } from './git.ts';
import { readPrivate, writePrivate } from './mcp.ts';
import { safeFetch } from './mcp-oauth.ts';
import type { FetchResult, NetPolicy } from './mcp-oauth.ts';

export interface GitHubHosts { web: string; api: string }
export const GITHUB_HOSTS: GitHubHosts = { web: 'https://github.com', api: 'https://api.github.com' };

interface Person { name: string; email: string }
interface Stored {
  token: string | null; login: string | null; expiresAt: string | null;
  own: { name: string | null; email: string | null };   // what the person typed
  github: Person;                                        // what GitHub says, used where nothing was typed
}
const NOTHING: Stored = { token: null, login: null, expiresAt: null, own: { name: null, email: null }, github: { name: '', email: '' } };

// GitHub's own words, for a person: one line, no control characters, and never the token.
export function plain(text: unknown, token: string | null): string {
  let s = typeof text === 'string' ? text : '';
  if (token) s = s.split(token).join('…');
  return s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, 300);
}

export class GitHub {
  file: string;
  hosts: GitHubHosts;
  policy: NetPolicy;
  private changes = 0;

  constructor(o: { home: string; hosts?: GitHubHosts; testOrigins?: string[] }) {
    this.file = join(o.home, 'data', 'github.json');
    this.hosts = o.hosts ?? GITHUB_HOSTS;
    this.policy = { testOrigins: o.testOrigins };
  }

  private stored(): Stored { return readPrivate<Stored>(this.file) ?? structuredClone(NOTHING); }

  token(): string | null { return this.stored().token; }

  identity(): Person {
    const s = this.stored();
    return { name: s.own.name ?? s.github.name, email: s.own.email ?? s.github.email };
  }

  state(): GitHubState {
    const s = this.stored();
    return { connected: !!s.token, login: s.token ? s.login : null, ...this.identity(), expiresAt: s.token ? s.expiresAt : null };
  }

  // An empty name or e-mail means: the one from GitHub.
  async put(body: any): Promise<GitHubState> {
    const bad = (m: string) => new ApiError(400, 'bad_request', m);
    if (!body || typeof body !== 'object' || ['token', 'name', 'email'].some((k) => body[k] !== undefined && typeof body[k] !== 'string')) throw bad('Send {token?, name?, email?}.');
    const name = body.name?.trim();
    const email = body.email?.trim();
    if (name && (name.length > 200 || /[\u0000-\u001f\u007f<>]/.test(name) || !/[\p{L}\p{N}]/u.test(name) || !name.isWellFormed())) throw bad('That name cannot be used for commits.');
    if (email && (email.length > 254 || !/^[^\s<>@\u0000-\u001f\u007f]+@[^\s<>@\u0000-\u001f\u007f]+$/.test(email) || !email.isWellFormed())) throw bad('That is not an e-mail address.');
    let fresh: Partial<Stored> = {};
    if (body.token !== undefined) {
      const token = body.token.trim();
      const mine = ++this.changes;
      fresh = await this.check(token);
      // Forgotten or replaced while GitHub was asked: the later wish counts.
      if (mine !== this.changes) throw new ApiError(409, 'stale', 'The GitHub connection was changed meanwhile.');
    }
    const s = { ...this.stored(), ...fresh };
    if (name !== undefined) s.own.name = name || null;
    if (email !== undefined) s.own.email = email || null;
    writePrivate(this.file, s);
    return this.state();
  }

  forget(): void {
    this.changes++;
    const s = this.stored();
    if (s.own.name === null && s.own.email === null && !s.github.name) { rmSync(this.file, { force: true }); return; }
    writePrivate(this.file, { ...s, token: null, login: null, expiresAt: null });
  }

  private ask(path: string, token: string, body?: unknown): Promise<FetchResult> {
    return safeFetch(`${this.hosts.api}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), timeoutMs: 20_000,
    }, this.policy).catch(() => { throw new ApiError(502, 'github', 'GitHub could not be reached. Try again in a moment.'); });
  }

  private async check(token: string): Promise<Partial<Stored>> {
    const no = () => new ApiError(400, 'bad_token', 'GitHub does not accept this token. Check that all of it was copied and that it has not expired.');
    if (!/^[A-Za-z0-9_.-]{20,1000}$/.test(token)) throw no();
    const r = await this.ask('/user', token);
    if (r.status === 401) throw no();
    let u: any = null;
    try { u = JSON.parse(r.body.toString('utf8')); } catch { /* below */ }
    if (r.status !== 200 || typeof u?.login !== 'string' || !/^[A-Za-z0-9_-]{1,100}(\[bot\])?$/.test(u.login)) {
      throw new ApiError(502, 'github', `GitHub could not say whose token this is (it answered ${r.status}).`);
    }
    const expires = Date.parse(String(r.headers['github-authentication-token-expiration'] ?? '').replace(' UTC', 'Z').replace(' ', 'T'));
    const clean = (v: unknown) => plain(v, token).replace(/[<>]/g, '').trim();
    return {
      token, login: u.login, expiresAt: Number.isFinite(expires) ? new Date(expires).toISOString() : null,
      github: { name: clean(u.name) || u.login, email: clean(u.email) || `${Number.isSafeInteger(u.id) ? `${u.id}+` : ''}${u.login}@users.noreply.github.com` },
    };
  }

  // ---- pull requests ------------------------------------------------------------------------------
  async pullRequest(git: Git, project: string, body: any): Promise<{ number: number; url: string }> {
    if (!isRepoName(body?.remote)) throw new ApiError(400, 'bad_repo', 'remote must be "owner/name".');
    const head = checkBranch(body.head, 'head');
    const base = checkBranch(body.base, 'base');
    if (head === base) throw new ApiError(400, 'bad_request', 'A pull request goes from one branch to another one.');
    const title = typeof body.title === 'string' ? body.title.toWellFormed().trim() : '';
    if (!title || title.length > 256) throw new ApiError(400, 'bad_request', 'A pull request needs a title of at most 256 characters.');
    if (typeof body.body !== 'string' || body.body.length > 60_000) throw new ApiError(400, 'bad_request', 'The description can be at most 60,000 characters.');
    if (typeof body.draft !== 'boolean') throw new ApiError(400, 'bad_request', 'draft must be a boolean.');
    const token = this.token();
    git.requireProject(project);
    if (!token) throw notConnected();
    if ((await git.read(project)).state.remote !== body.remote) throw stale('The project\'s GitHub repository changed since you looked. Check it again.');
    const r = await this.ask(`/repos/${body.remote}/pulls`, token, { title, head, base, body: body.body.toWellFormed(), draft: body.draft });
    let a: any = null;
    try { a = JSON.parse(r.body.toString('utf8')); } catch { /* below */ }
    if (r.status === 201 && Number.isSafeInteger(a?.number)) return { number: a.number, url: `${this.hosts.web}/${body.remote}/pull/${a.number}` };
    throw new ApiError(502, 'github', this.why(r.status, a, token));
  }

  private why(status: number, a: any, token: string): string {
    if (status === 401) return 'GitHub no longer accepts the token. It may have expired: connect GitHub again.';
    if (status === 403) return 'The token may not open pull requests here. It needs "Pull requests: read and write" for this repository.';
    if (status === 404) return 'GitHub does not know this repository, or the token has no access to it.';
    if (status === 422) {
      const first = Array.isArray(a?.errors) ? a.errors.find((e: any) => e?.message || e?.field) : null;
      if (first?.field === 'head') return 'GitHub does not have this branch yet. Push it first.';
      if (first?.field === 'base') return 'GitHub has no such branch to merge into.';
      const said = plain(first?.message ?? a?.message, token);
      return `GitHub refused the pull request${said ? `: ${said}` : '.'}`;
    }
    return `GitHub could not open the pull request (it answered ${status}).`;
  }
}

export const notConnected = () => new ApiError(409, 'not_connected', 'Connect GitHub first, in the tab\'s connections.');
