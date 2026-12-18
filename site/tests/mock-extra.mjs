// MCP and skills routes of the contract, for the mock runner (in memory). The MCP OAuth "provider"
// is the mock OIDC server's /mcp-authorize (MOCK_MCP_AUTH), which sends the browser back with the state.
import crypto from 'node:crypto';

export function createExtra(authBase, log) {
  const mcp = new Map();
  const skills = new Map();
  const logins = new Map(); // state -> name
  const info = (name, s) => ({ name, enabled: s.enabled, kind: s.url ? 'url' : 'command', target: s.url || [s.command, ...(s.args || [])].join(' '),
    envNames: Object.keys(s.env || {}), headerNames: Object.keys(s.headers || {}), state: s.state || 'unchecked', detail: null, tools: s.tools || [] });
  const skill = (name, s) => ({ name, description: s.description, enabled: s.enabled, source: s.source, files: 1, size: s.text.length, hasScripts: false, updatedAt: Date.now(), problem: null });
  const json = (res, status, body) => { const t = JSON.stringify(body); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(t) }); res.end(t); };
  const fail = (res, status, code, message) => json(res, status, { error: { code, message } });

  async function handle(req, res, url, readBody, readRaw) {
    const p = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const m = req.method;
    if (p[0] === 'skills' && p[1] === 'import' && m === 'POST' && !/json/.test(req.headers['content-type'] || '')) {
      const bytes = await readRaw();
      log({ method: m, url: req.url, headers: req.headers, bodyBytes: bytes.length });
      if (bytes.subarray(0, 2).toString() !== 'PK') return fail(res, 400, 'not_zip', 'Not a zip.'), true;
      skills.set('zipped', { description: 'from a zip', enabled: false, source: 'upload', text: '# zipped' });
      return json(res, 200, { skills: [skill('zipped', skills.get('zipped'))] }), true;
    }
    if (p[0] !== 'mcp' && p[0] !== 'skills') return false;
    const body = ['POST', 'PUT', 'PATCH'].includes(m) ? await readBody() : null;
    log({ method: m, url: req.url, headers: req.headers, body });
    if (p[0] === 'mcp') {
      if (p.length === 1 && m === 'GET') return json(res, 200, { servers: [...mcp].map(([n, s]) => info(n, s)) }), true;
      if (p[1] === 'registry' && m === 'GET') return json(res, 200, { servers: [{ name: 'io.example/blender', title: 'Blender', description: 'Blender over MCP', version: '1.0', source: null, needs: [], server: { name: 'blender', command: 'uvx', args: ['blender-mcp'] } }]
        .filter((e) => (e.title + e.description).toLowerCase().includes((url.searchParams.get('q') || '').toLowerCase())) }), true;
      if (p[1] === 'import' && m === 'POST') {
        let parsed; try { parsed = JSON.parse(body.text).mcpServers; } catch { return fail(res, 400, 'bad_json', 'Not MCP JSON.'), true; }
        const out = [];
        for (const [n, s] of Object.entries(parsed)) { mcp.set(n, { ...s, enabled: false }); out.push(info(n, mcp.get(n))); }
        return json(res, 200, { servers: out }), true;
      }
      if (p[1] === 'login' && p[2] === 'finish' && m === 'POST') {
        const name = logins.get(body.state);
        if (!name || body.code !== 'mcp-code-' + body.state) return fail(res, 400, 'bad_state', 'Unknown state.'), true;
        logins.delete(body.state);
        mcp.get(name).state = 'ready';
        return json(res, 200, info(name, mcp.get(name))), true;
      }
      const name = p[1];
      if (p.length === 2 && m === 'PUT') {
        if (typeof body.enabled === 'boolean' && Object.keys(body).length === 1) { if (!mcp.has(name)) return fail(res, 404, 'not_found', 'No such server.'), true; mcp.get(name).enabled = body.enabled; }
        else mcp.set(name, { ...body, enabled: true });
        return json(res, 200, info(name, mcp.get(name))), true;
      }
      if (p.length === 2 && m === 'DELETE') { mcp.delete(name); res.writeHead(204); res.end(); return true; }
      if (!mcp.has(name)) return fail(res, 404, 'not_found', 'No such server.'), true;
      if (p[2] === 'check' && m === 'POST') { const s = mcp.get(name); s.state = s.url ? 'needs_login' : 'ready'; s.tools = [{ name: 'ping', description: 'pong' }]; return json(res, 200, info(name, s)), true; }
      if (p[2] === 'login' && m === 'POST') {
        const state = crypto.randomBytes(16).toString('hex');
        logins.set(state, name);
        return json(res, 200, { url: `${authBase}/mcp-authorize?state=${state}&redirect_uri=${encodeURIComponent(body.returnUrl)}` }), true;
      }
    }
    if (p[0] === 'skills') {
      if (p.length === 1 && m === 'GET') return json(res, 200, { skills: [...skills].map(([n, s]) => skill(n, s)) }), true;
      if (p[1] === 'import' && m === 'POST') {
        if (!/^https:\/\/github\.com\//.test(body.url || '')) return fail(res, 400, 'bad_url', 'Only public GitHub links.'), true;
        skills.set('fetched', { description: 'from a link', enabled: false, source: body.url, text: '# fetched' });
        return json(res, 200, { skills: [skill('fetched', skills.get('fetched'))] }), true;
      }
      const name = p[1];
      if (p[2] === 'file' && m === 'GET') {
        if (!skills.has(name)) return fail(res, 404, 'not_found', 'No such skill.'), true;
        const want = url.searchParams.get('path');
        return json(res, 200, want === 'SKILL.md' ? { text: skills.get(name).text, size: skills.get(name).text.length } : { text: null, size: 0 }), true;
      }
      if (m === 'PUT') {
        const s = skills.get(name) || { description: '', enabled: false, source: 'written here', text: '' };
        if (typeof body.enabled === 'boolean') s.enabled = body.enabled;
        if (typeof body.text === 'string') { s.text = body.text; s.description = (/description: (.*)/.exec(body.text) || [])[1] || ''; }
        skills.set(name, s);
        return json(res, 200, skill(name, s)), true;
      }
      if (!skills.has(name)) return fail(res, 404, 'not_found', 'No such skill.'), true;
      if (m === 'GET') return json(res, 200, { skill: skill(name, skills.get(name)), text: skills.get(name).text }), true;
      if (m === 'DELETE') { skills.delete(name); res.writeHead(204); res.end(); return true; }
    }
    return fail(res, 404, 'not_found', 'No such route.'), true;
  }
  return { handle };
}
