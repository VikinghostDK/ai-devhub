// node --test site/tests/js/mcp-skills.test.mjs — mcp.js and skills.js against a fake client API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMcp } from '../../public/js/mcp.js';
import { createSkills } from '../../public/js/skills.js';

function fakeClient(routes) {
  const calls = [];
  const state = { category: 'work', csrf: 'tok' };
  return {
    calls, state,
    categoryPath: (p) => `/api/${state.category}${p}`,
    async api(method, path, body, extra) {
      calls.push({ method, path, body, extra });
      const h = routes[`${method} ${path.split('?')[0]}`];
      if (!h) { const e = new Error('no route ' + path); e.status = 404; throw e; }
      const [status, data] = typeof h === 'function' ? h(path, body, extra) : h;
      if (status >= 400) { const e = new Error(data?.error?.message || 'x'); e.status = status; e.code = data?.error?.code; throw e; }
      return data;
    },
  };
}
const info = (name, extra = {}) => ({ name, enabled: true, kind: 'command', target: 'npx x', envNames: [], headerNames: [], state: 'unchecked', detail: null, tools: [], ...extra });
const timers = () => { const q = []; return { q, setTimeout(fn) { q.push(fn); return q.length; }, clearTimeout() {} }; };
const tick = () => new Promise((r) => setTimeout(r, 0));

test('MCP: list, registry search (debounced), add from the registry, import, check, switch, delete', async () => {
  const reg = { name: 'io.example/blender', title: 'Blender', description: '', version: '1', source: null, needs: ['BLENDER_HOST'], server: { name: 'blender', command: 'uvx', args: ['blender-mcp'] } };
  const c = fakeClient({
    'GET /api/work/mcp': [200, { servers: [info('github', { kind: 'url' })] }],
    'GET /api/work/mcp/registry': [200, { servers: [reg] }],
    'PUT /api/work/mcp/blender': (p, b) => [200, info('blender', { target: b.command })],
    'PUT /api/work/mcp/github': (p, b) => [200, info('github', { enabled: b.enabled })],
    'POST /api/work/mcp/import': [200, { servers: [info('a'), info('b')] }],
    'POST /api/work/mcp/blender/check': [200, info('blender', { state: 'ready', tools: [{ name: 'render', description: '' }] })],
    'DELETE /api/work/mcp/a': [204, null],
  });
  const t = timers();
  const m = createMcp(c, { timers: t });
  await m.load();
  assert.deepEqual(m.state.servers.map((s) => s.name), ['github']);
  m.searchRegistry('blen');
  m.searchRegistry('blender');
  t.q.pop()();
  await tick();
  assert.equal(c.calls.at(-1).path, '/api/work/mcp/registry?q=blender');
  assert.equal(m.state.registry.results[0].title, 'Blender');
  assert.deepEqual(m.needs(reg), [{ kind: 'env', name: 'BLENDER_HOST', label: 'BLENDER_HOST' }], 'what the owner must fill in');
  await m.addFromRegistry(reg, { BLENDER_HOST: 'localhost' });
  assert.deepEqual(c.calls.at(-1).body, { name: 'blender', command: 'uvx', args: ['blender-mcp'], env: { BLENDER_HOST: 'localhost' } });
  await m.importText('{"mcpServers":{}}');
  assert.deepEqual(c.calls.at(-1).body, { text: '{"mcpServers":{}}' });
  await m.check('blender');
  assert.equal(m.state.servers.find((s) => s.name === 'blender').state, 'ready');
  await m.setEnabled('github', false);
  assert.deepEqual(c.calls.at(-1).body, { enabled: false });
  await m.remove('a');
  assert.ok(!m.state.servers.some((s) => s.name === 'a'));
});

test('MCP sign-in: the site picks the return address; the page opens the URL and watches for the result', async () => {
  let state = 'needs_login';
  const c = fakeClient({
    'GET /api/work/mcp': () => [200, { servers: [info('gh', { kind: 'url', state })] }],
    'POST /api/work/mcp/gh/login': [200, { url: 'https://auth.example/authorize?state=abc' }],
  });
  const t = timers();
  const opened = [];
  const m = createMcp(c, { timers: t, openWindow: (u) => opened.push(u) });
  await m.load();
  await m.login('gh');
  assert.deepEqual(c.calls.at(-1).body, {}, 'no returnUrl from the browser: the site sets its own');
  assert.deepEqual(opened, ['https://auth.example/authorize?state=abc']);
  assert.equal(m.state.waitingFor, 'gh');
  t.q.shift()();
  await tick();
  assert.equal(m.state.waitingFor, 'gh', 'still waiting');
  state = 'ready';
  t.q.shift()();
  await tick(); await tick();
  assert.equal(m.state.waitingFor, null);
  assert.equal(m.state.servers[0].state, 'ready');
});

test('skills: list, read, write, enable, import from a link or a zip (raw body), delete', async () => {
  const sk = (name, extra = {}) => ({ name, description: '', enabled: false, source: 'upload', files: 1, size: 1, hasScripts: false, updatedAt: 1, problem: null, ...extra });
  const c = fakeClient({
    'GET /api/work/skills': [200, { skills: [sk('notes')] }],
    'GET /api/work/skills/notes': [200, { skill: sk('notes'), text: '---\nname: notes\n---' }],
    'PUT /api/work/skills/notes': (p, b) => [200, sk('notes', b.enabled !== undefined ? { enabled: b.enabled } : {})],
    'PUT /api/work/skills/new-one': [200, sk('new-one', { source: 'written here' })],
    'POST /api/work/skills/import': (p, b, extra) => [200, { skills: [sk(extra && extra.raw ? 'zipped' : 'linked')] }],
    'DELETE /api/work/skills/notes': [204, null],
  });
  const s = createSkills(c);
  await s.load();
  await s.open('notes');
  assert.equal(s.state.open.text, '---\nname: notes\n---');
  s.edit('---\nname: notes\ndescription: x\n---');
  assert.equal(s.state.open.dirty, true);
  await s.save();
  assert.deepEqual(c.calls.at(-1).body, { text: '---\nname: notes\ndescription: x\n---' });
  await s.create('new-one', 'text');
  assert.ok(s.state.skills.some((x) => x.name === 'new-one'));
  await s.setEnabled('notes', true);
  assert.equal(s.state.skills.find((x) => x.name === 'notes').enabled, true);
  await s.importUrl('https://github.com/example/skills');
  assert.deepEqual(c.calls.at(-1).body, { url: 'https://github.com/example/skills' });
  const zip = { name: 's.zip', size: 10, type: 'application/zip' };
  await s.importZip(zip);
  const z = c.calls.at(-1);
  assert.equal(z.body, undefined);
  assert.equal(z.extra.raw, zip);
  assert.equal(z.extra.headers['Content-Type'], 'application/zip');
  await assert.rejects(() => s.create('Bad Name!', 'x'), /name/);
  await s.remove('notes');
  assert.ok(!s.state.skills.some((x) => x.name === 'notes'));
});

test('registry needs: env names, "header X", "argument y", "address part z"; placeholders are filled in', async () => {
  const c = fakeClient({ 'PUT /api/work/mcp/pg': (p, b) => [200, info('pg')], 'PUT /api/work/mcp/web': (p, b) => [200, info('web')] });
  const m = createMcp(c, { timers: timers() });
  const entry = { name: 'x/pg', title: 'Postgres', description: '', version: '1', source: null, needs: ['PGPASSWORD', 'argument database url'],
    server: { name: 'pg', command: 'npx', args: ['-y', 'pg-mcp', '<database url>'] } };
  assert.deepEqual(m.needs(entry), [{ kind: 'env', name: 'PGPASSWORD', label: 'PGPASSWORD' }, { kind: 'argument', name: 'database url', label: 'database url' }]);
  await m.addFromRegistry(entry, { PGPASSWORD: 's3', 'database url': 'postgres://db/app' });
  assert.deepEqual(c.calls.at(-1).body, { name: 'pg', command: 'npx', args: ['-y', 'pg-mcp', 'postgres://db/app'], env: { PGPASSWORD: 's3' } });
  const web = { name: 'x/web', title: 'Web', description: '', version: '1', source: null, needs: ['header Authorization', 'address part tenant'],
    server: { name: 'web', url: 'https://<tenant>.mcp.example/sse' } };
  await m.addFromRegistry(web, { Authorization: 'Bearer t', tenant: 'acme' });
  assert.deepEqual(c.calls.at(-1).body, { name: 'web', url: 'https://acme.mcp.example/sse', headers: { Authorization: 'Bearer t' } });
  await assert.rejects(() => m.addFromRegistry(entry, { PGPASSWORD: 'x' }), /database url/, 'a required value is missing');
});

test('editing a server keeps stored env and header values unless changed (null = keep)', async () => {
  const c = fakeClient({ 'GET /api/work/mcp': [200, { servers: [info('gh', { kind: 'url', target: 'https://mcp.example', envNames: ['A'], headerNames: ['Authorization'] })] }],
    'PUT /api/work/mcp/gh': (p, b) => [200, info('gh')] });
  const m = createMcp(c, { timers: timers() });
  await m.load();
  await m.update('gh', { url: 'https://mcp.example/v2', headers: { 'X-New': 'v' } });
  assert.deepEqual(c.calls.at(-1).body, { name: 'gh', url: 'https://mcp.example/v2', env: { A: null }, headers: { Authorization: null, 'X-New': 'v' } });
});

test('reserved names are refused, and a secret on the command line gets a hint first', async () => {
  const c = fakeClient({ 'PUT /api/work/mcp/tool': (p, b) => [200, info('tool')], 'POST /api/work/mcp/import': [200, { servers: [] }] });
  const m = createMcp(c, { timers: timers() });
  for (const bad of ['registry', 'import', 'login', 'Bad Name']) await assert.rejects(() => m.add({ name: bad, command: 'x' }), /name/);
  for (const srv of [{ name: 'tool', command: 'npx', args: ['--token', 'ghp_' + 'a'.repeat(36)] }, { name: 'tool', command: 'x', args: ['--api-key=sk-' + 'b'.repeat(40)] },
    { name: 'tool', url: 'https://mcp.example/?access_token=abcdefabcdefabcdefabcdef' }, { name: 'tool', command: 'x', args: ['--password', 'hunter2hunter2'] }]) {
    assert.match(m.secretHint(srv) || '', /environment/, JSON.stringify(srv));
  }
  assert.equal(m.secretHint({ name: 'tool', command: 'npx', args: ['-y', '@scope/server', '--port', '3000'] }), null);
  const n = c.calls.length;
  assert.equal(await m.add({ name: 'tool', command: 'x', args: ['--token', 'ghp_' + 'a'.repeat(36)] }), null);
  assert.match(m.state.hint, /environment/);
  assert.equal(c.calls.length, n, 'nothing sent before the owner decides');
  assert.ok(await m.add({ name: 'tool', command: 'x', args: ['--token', 'ghp_' + 'a'.repeat(36)] }, { despiteHint: true }));
  assert.equal(await m.importText('{"mcpServers":{"t":{"command":"x","args":["--token","ghp_' + 'c'.repeat(36) + '"]}}}'), false);
  assert.match(m.state.hint, /t:/);
  assert.equal(await m.importText('{"mcpServers":{"t":{"command":"x","env":{"TOKEN":"ghp_' + 'c'.repeat(36) + '"}}}}'), true, 'in env it is fine');
});

test('the registry before typing: asks without q, and stays quiet when the runner refuses', async () => {
  const c = fakeClient({ 'GET /api/work/mcp/registry': (p) => (p.includes('?') ? [200, { servers: [] }] : [400, { error: { code: 'bad_request', message: 'q must be 1 to 100 characters.' } }]) });
  const m = createMcp(c, { timers: timers() });
  await m.browseRegistry();
  assert.equal(c.calls.at(-1).path, '/api/work/mcp/registry');
  assert.deepEqual(m.state.registry.results, []);
  assert.equal(m.state.error, null, 'no error shown for a list the runner does not offer yet');
  const c2 = fakeClient({ 'GET /api/work/mcp/registry': [200, { servers: [{ name: 'a', title: 'A', description: '', version: '1', source: null, needs: [], server: { name: 'a', command: 'x' } }] }] });
  const m2 = createMcp(c2, { timers: timers() });
  await m2.browseRegistry();
  assert.equal(m2.state.registry.results.length, 1);
});

test('skills cannot be named import', async () => {
  const s = createSkills(fakeClient({}));
  await assert.rejects(() => s.create('import', 'x'), /name/);
});

test('a skill zip is always sent as application/zip, whatever the browser calls it', async () => {
  const src = await import('node:fs').then((fs) => ['../../public/js/skills.js', '../../public/app/js/skillsview.js'].map((f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8')));
  for (const s of src) {
    assert.match(s, /'Content-Type'\]? ?[:=] ?'application\/zip'/);
    assert.doesNotMatch(s, /\.type \|\| 'application\/zip'/);
  }
});
