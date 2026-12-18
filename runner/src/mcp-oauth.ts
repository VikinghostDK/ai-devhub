// Outbound HTTP for MCP (registry, checks, OAuth) and the OAuth flow for remote MCP servers.
//
// The runner protects itself: only https, or http to a private address the firewall allows; never
// loopback, link-local (cloud metadata), unspecified or multicast addresses; the address that was checked
// is the one connected to (no DNS rebinding); no redirects to other hosts; size and time limits.
//
// OAuth follows the MCP authorization spec: protected resource metadata (RFC 9728, from the 401's
// WWW-Authenticate or the well-known paths), authorization server metadata (RFC 8414 / OpenID, with the
// issuer checked), a client ID metadata document when the server supports it and one is configured,
// otherwise dynamic client registration (RFC 7591), PKCE with S256 only, the resource indicator
// (RFC 8707) on every request, and a state that is single-use and bound to one server's login.
import { createHash, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { ApiError } from './files.ts';

// ---- the network policy -----------------------------------------------------------------------
export interface NetPolicy {
  allowPrivate?: (ip: string, port: number) => boolean; // private IPv4 addresses the firewall opened
  testOrigins?: string[];                                 // tests only: exact origins of local fakes
}

export interface FetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  maxBytes?: number;      // 1 MiB
  timeoutMs?: number;     // 15 s
  redirects?: number;     // same-origin redirects followed (0)
  stopWhen?: (body: Buffer) => boolean; // end early once enough has arrived (an SSE answer)
}

export interface FetchResult { status: number; headers: IncomingHttpHeaders; body: Buffer; url: string }

function v4Blocked(ip: string): 'loopback' | 'private' | 'reserved' | null {
  const [a, b] = ip.split('.').map(Number);
  if (a === 127) return 'loopback';
  if (a === 0 || a >= 224 || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)) return 'reserved';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private';
  return null;
}

function v6Blocked(ip: string): 'loopback' | 'private' | 'reserved' | null {
  const x = ip.toLowerCase();
  const mapped = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return v4Blocked(mapped[1]);
  // The URL parser writes [::ffff:127.0.0.1] as [::ffff:7f00:1]: decode that form too.
  const hex = x.match(/^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/) ?? x.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return v4Blocked(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (x === '::1') return 'loopback';
  if (x === '::' || x.startsWith('fe8') || x.startsWith('fe9') || x.startsWith('fea') || x.startsWith('feb') || x.startsWith('ff')) return 'reserved';
  if (x.startsWith('fc') || x.startsWith('fd')) return 'private';
  return null;
}

// Checks a URL and returns the one address to connect to.
export async function checkUrl(raw: string, policy: NetPolicy): Promise<{ url: URL; ip: string | null }> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new ApiError(400, 'bad_url', 'That is not a URL.'); }
  if (url.username || url.password) throw new ApiError(400, 'bad_url', 'URLs with a user name or password are not used.');
  if (policy.testOrigins?.includes(url.origin)) return { url, ip: null };
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ApiError(400, 'bad_url', 'Only https addresses are used.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (/^localhost$|\.localhost$/i.test(host)) throw new ApiError(400, 'blocked_url', 'Addresses on this machine are never fetched.');
  let addrs: { address: string; family: number }[];
  if (isIP(host)) addrs = [{ address: host, family: isIP(host) }];
  else {
    try { addrs = await lookup(host, { all: true }); } catch { throw new ApiError(502, 'dns', `${host} could not be resolved.`); }
  }
  if (!addrs.length) throw new ApiError(502, 'dns', `${host} could not be resolved.`);
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  for (const a of addrs) {
    const why = a.family === 4 ? v4Blocked(a.address) : v6Blocked(a.address);
    if (why === 'loopback' || why === 'reserved') throw new ApiError(400, 'blocked_url', `${url.host} points to an address that is never fetched (${a.address}).`);
    if (why === 'private' && !(a.family === 4 && policy.allowPrivate?.(a.address, port))) {
      throw new ApiError(400, 'blocked_url', `${url.host} is a home-network address that is not opened for this category.`);
    }
    if (!why && url.protocol === 'http:') throw new ApiError(400, 'bad_url', 'Only https is used for addresses on the internet.');
  }
  return { url, ip: addrs[0].address };
}

export async function safeFetch(raw: string, o: FetchOptions, policy: NetPolicy): Promise<FetchResult> {
  const maxBytes = o.maxBytes ?? 1024 * 1024;
  const timeoutMs = o.timeoutMs ?? 15_000;
  let target = raw;
  for (let hop = 0; ; hop++) {
    const { url, ip } = await checkUrl(target, policy);
    const res = await new Promise<FetchResult>((resolve, reject) => {
      const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
        method: o.method ?? 'GET',
        headers: { 'user-agent': 'aiws-runner', ...(o.body !== undefined ? { 'content-length': String(Buffer.byteLength(o.body)) } : {}), ...o.headers },
        // Connect to the address that was checked, not to whatever DNS says a moment later.
        ...(ip ? { lookup: (_h: string, opts: any, cb: any) => (opts?.all ? cb(null, [{ address: ip, family: isIP(ip) }]) : cb(null, ip, isIP(ip))) } : {}),
      }, (r) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let done = false;
        const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve({ status: r.statusCode ?? 0, headers: r.headers, body: Buffer.concat(chunks), url: url.href }); };
        r.on('data', (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) { done = true; clearTimeout(timer); req.destroy(); reject(new ApiError(502, 'too_large', `${url.host} sent more than ${maxBytes} bytes.`)); return; }
          chunks.push(c);
          if (o.stopWhen && o.stopWhen(Buffer.concat(chunks))) { finish(); req.destroy(); }
        });
        r.on('end', finish);
        r.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); reject(e); } });
      });
      const timer = setTimeout(() => { req.destroy(); reject(new ApiError(504, 'timeout', `${url.host} did not answer in time.`)); }, timeoutMs);
      req.on('error', (e) => { clearTimeout(timer); reject(e instanceof ApiError ? e : new ApiError(502, 'unreachable', `${url.host} could not be reached: ${(e as Error).message}`)); });
      if (o.body !== undefined) req.write(o.body);
      req.end();
    });
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      const next = new URL(String(res.headers.location), url);
      if (next.origin !== url.origin) throw new ApiError(502, 'redirect', `${url.host} redirected to another host (${next.host}); that is not followed.`);
      if (hop >= (o.redirects ?? 0)) throw new ApiError(502, 'redirect', `${url.host} redirected; that is not followed here.`);
      target = next.href;
      continue;
    }
    return res;
  }
}

export function jsonOf(r: FetchResult, what: string): any {
  try { return JSON.parse(r.body.toString('utf8')); } catch { throw new ApiError(502, 'bad_json', `${what} is not JSON.`); }
}

// ---- OAuth ------------------------------------------------------------------------------------
export interface OAuthClient { clientId: string; clientSecret: string | null; authMethod: string }
export interface OAuthTokens { accessToken: string; refreshToken: string | null; expiresAt: number | null; scope: string | null }
export interface OAuthRecord {
  resource: string; issuer: string; authorizationEndpoint: string; tokenEndpoint: string; scope: string | null;
  redirectUri: string; client: OAuthClient; tokens: OAuthTokens | null;
}
export interface PendingLogin { name: string; serverUrl: string; record: OAuthRecord; verifier: string; createdAt: number; bind: unknown }

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function canonicalResource(raw: string): string {
  const u = new URL(raw);
  u.hash = '';
  u.search = '';
  let s = u.href;
  if (s.endsWith('/') && u.pathname !== '/') s = s.slice(0, -1);
  if (u.pathname === '/') s = u.origin;
  return s;
}

// resource_metadata="…" and scope="…" from a WWW-Authenticate header.
export function bearerParams(h: string | string[] | undefined): Record<string, string> {
  const s = Array.isArray(h) ? h.join(', ') : (h ?? '');
  const out: Record<string, string> = {};
  for (const m of s.matchAll(/([a-z_]+)="([^"]*)"/gi)) out[m[1].toLowerCase()] = m[2];
  return out;
}

export interface OAuthOptions { policy: NetPolicy; clientName: string; clientIdUrl?: string | null; now?: () => number }

export class OAuth {
  o: OAuthOptions;
  now: () => number;
  pending = new Map<string, PendingLogin>();

  constructor(o: OAuthOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  private async getJson(url: string, what: string): Promise<any | null> {
    const r = await safeFetch(url, { headers: { accept: 'application/json' }, maxBytes: 256 * 1024, timeoutMs: 10_000 }, this.o.policy);
    if (r.status === 404 || r.status === 410) return null;
    if (r.status !== 200) throw new ApiError(502, 'oauth_metadata', `${what} answered ${r.status}.`);
    return jsonOf(r, what);
  }

  // Finds where to sign in for an MCP server.
  async discover(serverUrl: string, wwwAuthenticate?: string | string[]): Promise<{ resource: string; issuer: string; as: any; scope: string | null }> {
    const resourceWanted = canonicalResource(serverUrl);
    const u = new URL(serverUrl);
    const params = bearerParams(wwwAuthenticate);
    const candidates = params.resource_metadata ? [params.resource_metadata] : [];
    const path = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '');
    candidates.push(`${u.origin}/.well-known/oauth-protected-resource${path}`, `${u.origin}/.well-known/oauth-protected-resource`);
    let prm: any = null;
    for (const c of [...new Set(candidates)]) {
      prm = await this.getJson(c, 'The protected resource metadata');
      if (prm) break;
    }
    if (!prm || typeof prm !== 'object') throw new ApiError(502, 'oauth_metadata', 'The server does not say where to sign in.');
    const resource = typeof prm.resource === 'string' ? canonicalResource(prm.resource) : null;
    if (!resource || (resource !== resourceWanted && resource !== u.origin)) {
      throw new ApiError(502, 'oauth_metadata', `The server's metadata is for another resource (${prm.resource}).`);
    }
    const issuer = Array.isArray(prm.authorization_servers) ? prm.authorization_servers[0] : null;
    if (typeof issuer !== 'string') throw new ApiError(502, 'oauth_metadata', 'The server names no authorization server.');
    await checkUrl(issuer, this.o.policy);
    const is = new URL(issuer);
    const ipath = is.pathname === '/' ? '' : is.pathname.replace(/\/$/, '');
    const asUrls = ipath
      ? [`${is.origin}/.well-known/oauth-authorization-server${ipath}`, `${is.origin}/.well-known/openid-configuration${ipath}`, `${is.origin}${ipath}/.well-known/openid-configuration`]
      : [`${is.origin}/.well-known/oauth-authorization-server`, `${is.origin}/.well-known/openid-configuration`];
    let as: any = null;
    for (const a of asUrls) {
      as = await this.getJson(a, 'The authorization server metadata');
      if (as) break;
    }
    if (!as || typeof as !== 'object') throw new ApiError(502, 'oauth_metadata', 'The authorization server has no metadata.');
    // RFC 8414 3.3: the issuer in the document must be the one it was fetched for (mix-up defence).
    if (as.issuer !== issuer && as.issuer !== issuer.replace(/\/$/, '')) throw new ApiError(502, 'oauth_metadata', 'The authorization server metadata names another issuer.');
    for (const k of ['authorization_endpoint', 'token_endpoint']) {
      if (typeof as[k] !== 'string') throw new ApiError(502, 'oauth_metadata', `The authorization server has no ${k}.`);
      await checkUrl(as[k], this.o.policy);
    }
    if (as.registration_endpoint !== undefined) await checkUrl(String(as.registration_endpoint), this.o.policy);
    if (!Array.isArray(as.code_challenge_methods_supported) || !as.code_challenge_methods_supported.includes('S256')) {
      throw new ApiError(502, 'oauth_metadata', 'The authorization server does not support PKCE with S256, so it is not used.');
    }
    const scope = params.scope ?? (Array.isArray(prm.scopes_supported) ? prm.scopes_supported.join(' ') : null);
    return { resource: prm.resource, issuer, as, scope: scope || null };
  }

  private async register(as: any, redirectUri: string): Promise<OAuthClient> {
    if (as.client_id_metadata_document_supported === true && this.o.clientIdUrl) {
      return { clientId: this.o.clientIdUrl, clientSecret: null, authMethod: 'none' };
    }
    if (typeof as.registration_endpoint !== 'string') {
      throw new ApiError(502, 'oauth_register', 'The authorization server offers no way to register this workspace.');
    }
    const r = await safeFetch(as.registration_endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, maxBytes: 64 * 1024,
      body: JSON.stringify({
        client_name: this.o.clientName, redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'], token_endpoint_auth_method: 'none',
      }),
    }, this.o.policy);
    if (r.status !== 201 && r.status !== 200) throw new ApiError(502, 'oauth_register', `Registering this workspace failed (${r.status}).`);
    const j = jsonOf(r, 'The registration answer');
    if (typeof j.client_id !== 'string' || !j.client_id) throw new ApiError(502, 'oauth_register', 'The registration answer has no client_id.');
    return { clientId: j.client_id, clientSecret: typeof j.client_secret === 'string' ? j.client_secret : null, authMethod: String(j.token_endpoint_auth_method ?? 'none') };
  }

  // bind: what this login belongs to (the entry's connection and revision); finish() hands it back for checking.
  async start(name: string, serverUrl: string, returnUrl: unknown, www?: string | string[], existing?: OAuthRecord | null, bind: unknown = null): Promise<{ url: string }> {
    if (typeof returnUrl !== 'string' || returnUrl.length > 2000) throw new ApiError(400, 'bad_return', 'returnUrl must be an https address.');
    let ru: URL;
    try { ru = new URL(returnUrl); } catch { throw new ApiError(400, 'bad_return', 'returnUrl must be an https address.'); }
    if (ru.protocol !== 'https:' && !this.o.policy.testOrigins?.includes(ru.origin)) throw new ApiError(400, 'bad_return', 'returnUrl must be an https address.');
    const d = await this.discover(serverUrl, www);
    const reuse = existing && existing.issuer === d.issuer && existing.redirectUri === returnUrl ? existing.client : null;
    const client = reuse ?? await this.register(d.as, returnUrl);
    const record: OAuthRecord = {
      resource: d.resource, issuer: d.issuer, authorizationEndpoint: d.as.authorization_endpoint, tokenEndpoint: d.as.token_endpoint,
      scope: d.scope, redirectUri: returnUrl, client, tokens: existing?.tokens ?? null,
    };
    const verifier = b64url(randomBytes(48));
    const state = b64url(randomBytes(32));
    for (const [k, p] of this.pending) if (this.now() - p.createdAt > 10 * 60_000) this.pending.delete(k);
    this.pending.set(state, { name, serverUrl, record, verifier, createdAt: this.now(), bind });
    const a = new URL(record.authorizationEndpoint);
    a.searchParams.set('response_type', 'code');
    a.searchParams.set('client_id', client.clientId);
    a.searchParams.set('redirect_uri', returnUrl);
    a.searchParams.set('code_challenge', b64url(createHash('sha256').update(verifier).digest()));
    a.searchParams.set('code_challenge_method', 'S256');
    a.searchParams.set('state', state);
    a.searchParams.set('resource', record.resource);
    if (record.scope) a.searchParams.set('scope', record.scope);
    return { url: a.href };
  }

  // The state is single-use and names exactly one server's login; the code goes only to that
  // login's token endpoint. An iss in the answer must be that login's issuer.
  // verify throws when what the login belongs to has changed meanwhile: then the code is not even exchanged.
  async finish(body: any, verify: (p: PendingLogin) => void = () => {}): Promise<{ name: string; record: OAuthRecord; bind: unknown }> {
    const state = body?.state;
    const code = body?.code;
    if (typeof state !== 'string' || typeof code !== 'string' || !code || code.length > 4096) throw new ApiError(400, 'bad_state', 'Send {state, code}.');
    const p = this.pending.get(state);
    this.pending.delete(state);
    if (!p || this.now() - p.createdAt > 10 * 60_000) throw new ApiError(400, 'bad_state', 'That sign-in is unknown, used already or too old. Start it again.');
    if (body.iss !== undefined && body.iss !== p.record.issuer) throw new ApiError(400, 'mix_up', 'The answer came from another authorization server. Nothing was sent.');
    verify(p);
    const tokens = await this.tokenRequest(p.record, { grant_type: 'authorization_code', code, redirect_uri: p.record.redirectUri, code_verifier: p.verifier });
    return { name: p.name, record: { ...p.record, tokens }, bind: p.bind };
  }

  async refresh(record: OAuthRecord): Promise<OAuthTokens> {
    if (!record.tokens?.refreshToken) throw new ApiError(401, 'needs_login', 'The sign-in has run out.');
    const t = await this.tokenRequest(record, { grant_type: 'refresh_token', refresh_token: record.tokens.refreshToken });
    return { ...t, refreshToken: t.refreshToken ?? record.tokens.refreshToken };
  }

  private async tokenRequest(record: OAuthRecord, params: Record<string, string>): Promise<OAuthTokens> {
    const form = new URLSearchParams({ ...params, client_id: record.client.clientId, resource: record.resource });
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    if (record.client.clientSecret) {
      if (record.client.authMethod === 'client_secret_post') form.set('client_secret', record.client.clientSecret);
      else headers.authorization = 'Basic ' + Buffer.from(`${encodeURIComponent(record.client.clientId)}:${encodeURIComponent(record.client.clientSecret)}`).toString('base64');
    }
    const r = await safeFetch(record.tokenEndpoint, { method: 'POST', headers, body: form.toString(), maxBytes: 64 * 1024 }, this.o.policy);
    const j = r.status === 200 ? jsonOf(r, 'The token answer') : null;
    if (!j || typeof j.access_token !== 'string' || !j.access_token || String(j.token_type ?? '').toLowerCase() !== 'bearer') {
      throw new ApiError(502, 'oauth_token', `The authorization server refused the sign-in (${r.status}).`);
    }
    const expires = Number(j.expires_in);
    return {
      accessToken: j.access_token, refreshToken: typeof j.refresh_token === 'string' ? j.refresh_token : null,
      expiresAt: Number.isFinite(expires) && expires > 0 ? this.now() + expires * 1000 : null, scope: typeof j.scope === 'string' ? j.scope : null,
    };
  }
}
