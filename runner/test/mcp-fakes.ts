// Local fakes for the MCP tests: the public registry, a remote MCP server with its OAuth authorization
// server, and a "secret" service on this machine that nothing may ever reach.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Fake { server: Server; origin: string; hits: string[]; close(): Promise<void> }

async function listen(handler: (req: IncomingMessage, res: ServerResponse, body: string, f: Fake) => void): Promise<Fake> {
  const f: Fake = { server: null as any, origin: '', hits: [], close: () => new Promise((r) => f.server.close(() => r())) };
  f.server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { f.hits.push(`${req.method} ${req.url}`); handler(req, res, body, f); });
  });
  await new Promise<void>((r) => f.server.listen(0, '127.0.0.1', () => r()));
  f.origin = `http://127.0.0.1:${(f.server.address() as AddressInfo).port}`;
  f.server.unref();
  return f;
}

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

export function registry(entries: unknown[]): Promise<Fake> {
  return listen((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname !== '/v0/servers') return json(res, 404, {});
    const q = (u.searchParams.get('search') ?? '').toLowerCase();
    json(res, 200, { servers: entries.filter((e: any) => JSON.stringify(e).toLowerCase().includes(q)), metadata: { count: entries.length } });
  });
}

export function secretService(): Promise<Fake> {
  return listen((_req, res) => json(res, 200, { secret: 'LOCAL-SECRET' }));
}

export interface AuthServer extends Fake {
  codes: Map<string, { challenge: string; clientId: string; redirect: string; resource: string; used: boolean }>;
  tokenCalls: string[];          // codes and refresh tokens presented at /token
  issued: string[];              // access tokens handed out
  expiresIn: number;
  refuseRefresh: boolean;
  meta: Record<string, unknown>; // overrides for the metadata document (attacks)
  tokenDelayMs: number;          // the token endpoint answers this much later
  token(res: ServerResponse, body: string): void;
  authorize(url: string): Promise<{ code: string; state: string }>;
}

export async function authServer(): Promise<AuthServer> {
  const a = await listen((req, res, body, f) => {
    const s = f as AuthServer;
    const u = new URL(req.url ?? '/', s.origin);
    if (u.pathname === '/.well-known/oauth-authorization-server') {
      return json(res, 200, {
        issuer: s.origin, authorization_endpoint: `${s.origin}/authorize`, token_endpoint: `${s.origin}/token`,
        registration_endpoint: `${s.origin}/register`, code_challenge_methods_supported: ['S256'], response_types_supported: ['code'], ...s.meta,
      });
    }
    if (u.pathname === '/register' && req.method === 'POST') {
      const j = JSON.parse(body);
      return json(res, 201, { client_id: `client-${s.origin.split(':').pop()}`, redirect_uris: j.redirect_uris, token_endpoint_auth_method: 'none' });
    }
    if (u.pathname === '/authorize') {
      const p = u.searchParams;
      const code = 'code-' + randomBytes(8).toString('hex');
      s.codes.set(code, { challenge: p.get('code_challenge')!, clientId: p.get('client_id')!, redirect: p.get('redirect_uri')!, resource: p.get('resource')!, used: false });
      res.writeHead(302, { location: `${p.get('redirect_uri')}?code=${code}&state=${p.get('state')}&iss=${encodeURIComponent(s.origin)}` });
      return res.end();
    }
    if (u.pathname === '/token' && req.method === 'POST') {
      setTimeout(() => s.token(res, body), s.tokenDelayMs);
      return;
    }
    json(res, 404, {});
  }) as AuthServer;
  a.token = (res: ServerResponse, body: string) => {
    const s = a;
    {
      const p = new URLSearchParams(body);
      const give = () => {
        const tok = 'tok-' + randomBytes(8).toString('hex');
        s.issued.push(tok);
        return json(res, 200, { access_token: tok, token_type: 'Bearer', expires_in: s.expiresIn, refresh_token: 'ref-' + randomBytes(8).toString('hex') });
      };
      if (p.get('grant_type') === 'refresh_token') {
        s.tokenCalls.push(p.get('refresh_token') ?? '');
        return s.refuseRefresh ? json(res, 400, { error: 'invalid_grant' }) : give();
      }
      const code = p.get('code') ?? '';
      s.tokenCalls.push(code);
      const c = s.codes.get(code);
      const challenge = createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url');
      if (!c || c.used || c.challenge !== challenge || c.clientId !== p.get('client_id') || c.redirect !== p.get('redirect_uri') || c.resource !== p.get('resource')) {
        if (c) c.used = true;
        return json(res, 400, { error: 'invalid_grant' });
      }
      c.used = true;
      return give();
    }
  };
  a.codes = new Map();
  a.tokenCalls = [];
  a.issued = [];
  a.expiresIn = 3600;
  a.refuseRefresh = false;
  a.meta = {};
  a.tokenDelayMs = 0;
  // What the person's browser does: follow /authorize and read the code from the redirect.
  a.authorize = async (url: string) => {
    const r = await fetch(url, { redirect: 'manual' });
    const loc = new URL(r.headers.get('location')!);
    return { code: loc.searchParams.get('code')!, state: loc.searchParams.get('state')! };
  };
  return a;
}

export interface McpRemote extends Fake { prm: Record<string, unknown>; valid: () => string[] }

// A streamable-HTTP MCP server that wants a bearer token from `as`; tools/list answers as SSE.
export async function mcpRemote(as: AuthServer): Promise<McpRemote> {
  const m = await listen((req, res, body, f) => {
    const s = f as McpRemote;
    const u = new URL(req.url ?? '/', s.origin);
    if (u.pathname === '/.well-known/oauth-protected-resource/mcp' || u.pathname === '/.well-known/oauth-protected-resource') {
      return json(res, 200, { resource: `${s.origin}/mcp`, authorization_servers: [as.origin], ...s.prm });
    }
    if (u.pathname !== '/mcp') return json(res, 404, {});
    const auth = String(req.headers.authorization ?? '');
    if (!s.valid().some((t) => auth === `Bearer ${t}`)) {
      return json(res, 401, { error: 'unauthorized' }, { 'www-authenticate': `Bearer resource_metadata="${s.origin}/.well-known/oauth-protected-resource/mcp"` });
    }
    const msg = JSON.parse(body);
    if (msg.method === 'initialize') return json(res, 200, { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } }, { 'mcp-session-id': 'sess-1' });
    if (msg.method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
    if (msg.method === 'tools/list') {
      if (req.headers['mcp-session-id'] !== 'sess-1') return json(res, 400, { error: 'no session' });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'search_docs', description: 'searches' }] } })}\n\n`);
      return; // the stream stays open, as a real server's may: the client must stop on its answer
    }
    json(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no' } });
  }) as McpRemote;
  m.prm = {};
  m.valid = () => as.issued;
  return m;
}
