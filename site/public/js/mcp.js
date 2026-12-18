// MCP connections for one category: list, search the public registry, add, import, check, sign in
// with OAuth, switch on and off, delete. No looks live here. Contract: the /mcp routes in contract.ts.
// The OAuth return address is always the site's own /mcp/callback; the site binds the state to this
// session and category, and the provider sends the browser back there, in the popup or the same tab.

export const MCP_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
export const MCP_RESERVED = ['registry', 'import', 'login'];

/** RegistryEntry.needs, read: env names as they are, "header X", "argument y", "address part z". */
export function parseNeeds(needs) {
  return (needs || []).map((n) => {
    const m = /^(header|argument|address part) (.+)$/.exec(String(n));
    if (!m) return { kind: 'env', name: String(n), label: String(n) };
    return { kind: m[1] === 'address part' ? 'address' : m[1], name: m[2], label: m[2] };
  });
}

// Things that look like secrets. Command lines and URLs are shown in the list, so these belong in
// an environment value (or a header), which the list never shows.
const SECRET_PATTERNS = [
  /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{20,})\b/,
  /(token|secret|password|passwd|api[-_]?key|apikey|access[-_]?key|auth)[^\s=:]*[=:]\s*\S{6,}/i,
  /[?&](token|key|secret|access_token|api_key|apikey|password)=[^&\s]{6,}/i,
  /\bBearer\s+\S{8,}/i,
];
const SECRET_FLAG = /^--?(token|secret|password|passwd|api[-_]?key|apikey|access[-_]?key|auth[-_]?token)$/i;

export function createMcp(client, env = {}) {
  const timers = env.timers || { setTimeout: (f, ms) => globalThis.setTimeout(f, ms), clearTimeout: (t) => globalThis.clearTimeout(t) };
  const openWindow = env.openWindow || ((u) => globalThis.open(u, 'aiws-mcp', 'popup,width=560,height=720'));
  const state = { servers: [], loading: false, registry: { q: '', results: [], loading: false }, waitingFor: null, error: null, hint: null };
  const listeners = new Set();
  const changed = () => { for (const fn of listeners) fn(state); };
  const url = (p, q) => client.categoryPath(p) + (q ? '?' + new URLSearchParams(q) : '');
  const enc = encodeURIComponent;
  let searchTimer = null;

  async function call(method, p, body, q) {
    try { state.error = null; return await client.api(method, url(p, q), body); } catch (e) {
      if (e.code !== 'signed_out') { state.error = { code: e.code || 'error', message: e.message }; changed(); }
      throw e;
    }
  }
  const put = (info) => { const i = state.servers.findIndex((s) => s.name === info.name); state.servers = i >= 0 ? state.servers.map((s, k) => (k === i ? info : s)) : [...state.servers, info]; changed(); return info; };

  async function load() {
    state.loading = true; changed();
    try { state.servers = (await call('GET', '/mcp')).servers || []; } catch { /* in state.error */ } finally { state.loading = false; changed(); }
  }
  function searchRegistry(q) {
    state.registry = { ...state.registry, q: String(q || '') };
    changed();
    if (searchTimer) timers.clearTimeout(searchTimer);
    searchTimer = timers.setTimeout(async () => {
      const asked = state.registry.q;
      state.registry.loading = true; changed();
      try {
        const r = await call('GET', '/mcp/registry', undefined, { q: asked });
        if (state.registry.q === asked) state.registry = { q: asked, results: r.servers || [], loading: false };
      } catch { state.registry.loading = false; }
      changed();
    }, 300);
  }
  /** The registry before anything is typed. The runner answers an empty search with 400 for now; then the
   *  list just stays empty, and it fills in by itself once the runner offers a default list. */
  async function browseRegistry() {
    if (state.registry.q) return;
    try {
      const r = await client.api('GET', url('/mcp/registry'));
      if (!state.registry.q) { state.registry = { q: '', results: r.servers || [], loading: false }; changed(); }
    } catch { /* not offered yet */ }
  }
  /** What a registry entry needs before it can work: [{kind: env|header|argument|address, name, label}]. */
  const needs = (entry) => parseNeeds(entry.needs);

  /** A registry entry with the owner's values: env and headers set, "<hint>" placeholders in the
   *  arguments and the address filled in. Throws, naming it, when a required value is missing. */
  async function addFromRegistry(entry, values = {}, opts = {}) {
    const server = JSON.parse(JSON.stringify(entry.server));
    for (const n of needs(entry)) {
      const v = values[n.name];
      if (v === undefined || v === null || v === '') throw new Error(`${entry.title || entry.name} needs ${n.label}.`);
      if (n.kind === 'env') server.env = { ...(server.env || {}), [n.name]: String(v) };
      if (n.kind === 'header') server.headers = { ...(server.headers || {}), [n.name]: String(v) };
      if (n.kind === 'argument') server.args = (server.args || []).map((a) => a.split(`<${n.name}>`).join(String(v)));
      if (n.kind === 'address' && server.url) server.url = server.url.split(`<${n.name}>`).join(encodeURIComponent(String(v)));
    }
    const left = [...(server.args || []), server.url || ''].join(' ').match(/<[^<>\s][^<>]*>/);
    if (left) throw new Error(`${entry.title || entry.name} still needs ${left[0]}.`);
    return add(server, opts);
  }

  /** A hint when a command line or address holds something that looks like a secret; null when clean. */
  function secretHint(server) {
    const parts = [server.command || '', ...(server.args || []), server.url || ''];
    const flagged = parts.some((p, i) => SECRET_PATTERNS.some((re) => re.test(p)) || (SECRET_FLAG.test(p) && parts[i + 1] && parts[i + 1].length >= 6));
    return flagged ? `${server.name}: the command line or address seems to hold a secret, and those are shown in the list. Put it in an environment value (or a header) instead.` : null;
  }
  function checkName(name) {
    if (!MCP_NAME.test(String(name)) || MCP_RESERVED.includes(String(name))) throw new Error(`"${name}" cannot be an MCP server name.`);
  }

  /** Adds or replaces a server. A secret on the command line stops it with state.hint, unless despiteHint. */
  async function add(server, { despiteHint = false } = {}) {
    checkName(server.name);
    const hint = secretHint(server);
    if (hint && !despiteHint) { state.hint = hint; changed(); return null; }
    state.hint = null;
    try { return put(await call('PUT', '/mcp/' + enc(server.name), server)); } catch { return null; }
  }
  /** Changes a server: every stored env and header value it does not change is sent as null, which keeps it. */
  async function update(name, changes, opts = {}) {
    const cur = state.servers.find((s) => s.name === name) || { envNames: [], headerNames: [] };
    const keep = (names) => Object.fromEntries((names || []).map((n) => [n, null]));
    const server = { ...changes, name };
    const envs = { ...keep(cur.envNames), ...(changes.env || {}) };
    const headers = { ...keep(cur.headerNames), ...(changes.headers || {}) };
    if (Object.keys(envs).length) server.env = envs;
    if (Object.keys(headers).length) server.headers = headers;
    return add(server, opts);
  }
  async function importText(text, { despiteHint = false } = {}) {
    let parsed = null;
    try { parsed = JSON.parse(String(text)).mcpServers; } catch { /* the runner explains */ }
    if (parsed && typeof parsed === 'object' && !despiteHint) {
      const hints = Object.entries(parsed).map(([n, s]) => secretHint({ ...s, name: n })).filter(Boolean);
      if (hints.length) { state.hint = hints.join('\n'); changed(); return false; }
    }
    state.hint = null;
    try { for (const s of (await call('POST', '/mcp/import', { text: String(text) })).servers || []) put(s); return true; } catch { return false; }
  }
  async function check(name) { try { return put(await call('POST', '/mcp/' + enc(name) + '/check', {})); } catch { return null; } }
  async function setEnabled(name, on) { try { return put(await call('PUT', '/mcp/' + enc(name), { enabled: !!on })); } catch { return null; } }
  async function remove(name) {
    try { await call('DELETE', '/mcp/' + enc(name)); state.servers = state.servers.filter((s) => s.name !== name); changed(); return true; } catch { return false; }
  }

  /** Opens the provider's sign-in, then watches the list until the server is signed in (10 minutes). */
  async function login(name, { sameTab = false } = {}) {
    let r;
    try { r = await call('POST', '/mcp/' + enc(name) + '/login', {}); } catch { return false; }
    if (sameTab) { globalThis.location.assign(r.url); return true; }
    openWindow(r.url);
    state.waitingFor = name; changed();
    const until = Date.now() + 10 * 60_000;
    const poll = async () => {
      if (state.waitingFor !== name) return;
      try {
        const list = (await client.api('GET', url('/mcp'))).servers || [];
        state.servers = list;
        const s = list.find((x) => x.name === name);
        if (s && s.state !== 'needs_login') { state.waitingFor = null; changed(); return; }
      } catch { /* try again */ }
      changed();
      if (Date.now() < until) timers.setTimeout(poll, 3000); else { state.waitingFor = null; changed(); }
    };
    timers.setTimeout(poll, 3000);
    return true;
  }
  function stopWaiting() { state.waitingFor = null; changed(); }

  return {
    state, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    load, searchRegistry, browseRegistry, needs, addFromRegistry, add, update, secretHint, importText, check, setEnabled, remove, login, stopWaiting,
    dismissHint() { state.hint = null; changed(); },
    dismissError() { state.error = null; changed(); },
  };
}
