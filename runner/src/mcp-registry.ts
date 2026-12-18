// Search in the official MCP registry (registry.modelcontextprotocol.io, API v0: GET /v0/servers?search=&version=latest).
// Each entry becomes a McpServer we can run: an npm package through npx, a PyPI package through uvx (both
// stdio), or a remote streamable-HTTP address. Docker/OCI, NuGet, SSE and the rest are left out.
// What the person must fill in (required variables, headers, arguments, URL parts) is listed in `needs`;
// their values are never guessed.
import type { McpServer, RegistryEntry } from './contract.ts';
import { ApiError } from './files.ts';
import { jsonOf, safeFetch } from './mcp-oauth.ts';
import type { NetPolicy } from './mcp-oauth.ts';

export const REGISTRY_URL = 'https://registry.modelcontextprotocol.io';
const MAX_RESULTS = 30;
const SAFE_ARG = /^[A-Za-z0-9@._\/:=+,-][A-Za-z0-9@._\/:=+, -]*$/;

export function shortName(registryName: string): string {
  const last = registryName.split('/').pop() ?? registryName;
  const n = last.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 64);
  return n || 'server';
}

function str(v: unknown, max = 500): string { return typeof v === 'string' ? v.slice(0, max) : ''; }

interface Mapped { server: McpServer; needs: string[] }

function mapArgs(list: unknown, args: string[], needs: string[]): boolean {
  if (!Array.isArray(list)) return true;
  for (const a of list) {
    if (!a || typeof a !== 'object') continue;
    const value = typeof a.value === 'string' ? a.value : typeof a.default === 'string' ? a.default : null;
    const name = str(a.name, 100);
    if (value === null) {
      if (a.isRequired) {
        const hint = str(a.valueHint, 60) || name || 'value';
        if (a.type === 'named' && name) args.push(name);
        args.push(`<${hint}>`);
        needs.push(`argument ${name || hint}`);
      }
      continue;
    }
    if (!SAFE_ARG.test(value) || (name && !SAFE_ARG.test(name))) return false; // nothing odd reaches a command line
    if (a.type === 'named' && name) args.push(name.startsWith('-') ? name : `--${name}`, value);
    else args.push(value);
  }
  return true;
}

function mapEnv(list: unknown, env: Record<string, string>, needs: string[]): void {
  if (!Array.isArray(list)) return;
  for (const v of list) {
    const name = str(v?.name, 100);
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(name)) continue;
    if (typeof v.default === 'string' && !v.isSecret) env[name] = v.default;
    else if (v.isRequired || v.isSecret) needs.push(name);
  }
}

export function mapEntry(s: any): Mapped | null {
  const name = shortName(str(s?.name, 200));
  for (const p of Array.isArray(s?.packages) ? s.packages : []) {
    if (p?.transport?.type !== 'stdio') continue;
    const id = str(p.identifier, 200);
    const version = str(p.version, 60);
    const needs: string[] = [];
    const env: Record<string, string> = {};
    let command: string;
    const args: string[] = [];
    if (p.registryType === 'npm' && /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(id)) {
      command = 'npx';
      args.push('-y', version && /^[\w.+-]+$/.test(version) ? `${id}@${version}` : id);
    } else if (p.registryType === 'pypi' && /^[A-Za-z0-9][\w.-]*$/.test(id)) {
      command = 'uvx';
      args.push(version && /^[\w.+!-]+$/.test(version) ? `${id}==${version}` : id);
    } else continue;
    if (!mapArgs(p.packageArguments, args, needs)) continue;
    mapEnv(p.environmentVariables, env, needs);
    const server: McpServer = { name, command, args };
    if (Object.keys(env).length) server.env = env;
    return { server, needs };
  }
  for (const r of Array.isArray(s?.remotes) ? s.remotes : []) {
    if (r?.type !== 'streamable-http' || typeof r.url !== 'string' || !/^https:\/\//i.test(r.url)) continue;
    const needs: string[] = [];
    for (const m of r.url.matchAll(/\{([A-Za-z0-9_]+)\}/g)) needs.push(`address part ${m[1]}`);
    for (const h of Array.isArray(r.headers) ? r.headers : []) {
      const hn = str(h?.name, 100);
      if (/^[A-Za-z0-9-]{1,100}$/.test(hn) && (h.isRequired || h.isSecret)) needs.push(`header ${hn}`);
    }
    return { server: { name, url: r.url }, needs };
  }
  return null;
}

// q: a search; empty: the registry's latest servers (a first list before anything is typed).
export async function searchRegistry(q: unknown, policy: NetPolicy, base = REGISTRY_URL): Promise<{ servers: RegistryEntry[] }> {
  if (q !== null && q !== undefined && (typeof q !== 'string' || q.length > 100)) throw new ApiError(400, 'bad_request', 'q must be up to 100 characters.');
  const url = new URL('/v0/servers', base);
  if (typeof q === 'string' && q.trim()) url.searchParams.set('search', q.trim());
  url.searchParams.set('version', 'latest');
  url.searchParams.set('limit', '100');
  const r = await safeFetch(url.href, { headers: { accept: 'application/json' }, maxBytes: 4 * 1024 * 1024, timeoutMs: 15_000 }, policy);
  if (r.status !== 200) throw new ApiError(502, 'registry', `The MCP registry answered ${r.status}.`);
  const j = jsonOf(r, 'The MCP registry answer');
  const out: RegistryEntry[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(j?.servers) ? j.servers : []) {
    const s = item?.server ?? item;
    const official = item?._meta?.['io.modelcontextprotocol.registry/official'];
    if (official && (official.status === 'deleted' || official.isLatest === false)) continue;
    const mapped = mapEntry(s);
    if (!mapped || seen.has(str(s.name, 200))) continue;
    seen.add(str(s.name, 200));
    out.push({
      name: str(s.name, 200), title: str(s.title, 200) || str(s.name, 200), description: str(s.description, 1000),
      version: str(s.version, 60), source: str(s.repository?.url, 500) || str(s.websiteUrl, 500) || null,
      needs: mapped.needs, server: mapped.server,
    });
    if (out.length >= MAX_RESULTS) break;
  }
  return { servers: out };
}
